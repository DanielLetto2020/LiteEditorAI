import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AgyClient,
  composePrompt,
  extractJsonPayload,
  normalizeMetrics,
  resolveExecutionCwd,
} from './agy-client.mjs';
import { loadConfig } from './config.mjs';
import { trackProcessGroup, untrackProcessGroup } from './resource-scheduler.mjs';

export const AI_PROVIDERS = [
  { id: 'antigravity', label: 'Antigravity', icon: '🏛️', cli: 'agy', defaultModel: 'gemini-4-hydrogen-high' },
  { id: 'codex', label: 'OpenAI Codex', icon: '⚡', cli: 'codex', defaultModel: 'gpt-6-astra' },
  { id: 'claude', label: 'Claude Code', icon: '🟠', cli: 'claude', defaultModel: 'sonnet' },
];

const VALID_PROVIDERS = new Set(AI_PROVIDERS.map((p) => p.id));

const CODEX_CURATED_MODELS = [
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', family: 'Codex', effort: 'Default' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', family: 'Codex', effort: 'Default' },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', family: 'Codex', effort: 'Default' },
  { id: 'gpt-5.5', label: 'GPT-5.5', family: 'Codex', effort: 'Default' },
  { id: 'gpt-5.4', label: 'GPT-5.4', family: 'Codex', effort: 'Default' },
  { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', family: 'Codex', effort: 'Default' },
  { id: 'o3', label: 'o3', family: 'Reasoning', effort: 'Default' },
  { id: 'o4-mini', label: 'o4-mini', family: 'Reasoning', effort: 'Default' },
];

const CLAUDE_CURATED_MODELS = [
  { id: 'sonnet', label: 'Claude Sonnet (Latest)', family: 'Claude', effort: 'Default' },
  { id: 'opus', label: 'Claude Opus (Latest)', family: 'Claude', effort: 'Default' },
  { id: 'haiku', label: 'Claude Haiku (Latest)', family: 'Claude', effort: 'Default' },
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', family: 'Claude', effort: 'Default' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', family: 'Claude', effort: 'Default' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', family: 'Claude', effort: 'Default' },
  { id: 'claude-opus-4-5', label: 'Claude Opus 4.5', family: 'Claude', effort: 'Default' },
  { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', family: 'Claude', effort: 'Default' },
];

export function normalizeProviderId(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return VALID_PROVIDERS.has(clean) ? clean : '';
}

export function buildAugmentedEnv(baseEnv = process.env) {
  const srcEnv = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const home = os.homedir();
  const execDir = path.dirname(process.execPath);
  const localBin = path.join(home, '.local', 'bin');
  const pyenvRootDir = path.join(home, '.pyenv');
  const pyenvShims = path.join(pyenvRootDir, 'shims');
  const pyenvBin = path.join(pyenvRootDir, 'bin');
  const candidateExtra = [
    execDir,
    localBin,
    pyenvShims,
    pyenvBin,
    srcEnv.VIRTUAL_ENV ? path.join(srcEnv.VIRTUAL_ENV, 'bin') : '',
    srcEnv.CONDA_PREFIX ? path.join(srcEnv.CONDA_PREFIX, 'bin') : '',
    path.join(home, 'miniconda3', 'bin'),
    path.join(home, 'miniforge3', 'bin'),
    path.join(home, 'anaconda3', 'bin'),
    '/usr/local/cuda/bin',
  ];
  const extraDirs = candidateExtra.filter((dir, idx) => {
    if (!dir) return false;
    if (idx === 0) return true;
    try {
      return fs.existsSync(dir);
    } catch {
      return false;
    }
  });
  const curParts = String(srcEnv.PATH || '').split(path.delimiter).filter(Boolean);
  const nextParts = [...new Set([...extraDirs, ...curParts])];
  const nextEnv = {
    ...srcEnv,
    LC_ALL: 'C',
    PATH: nextParts.join(path.delimiter),
  };
  delete nextEnv.ELECTRON_RUN_AS_NODE;
  if (!nextEnv.PYENV_ROOT) {
    try {
      if (fs.existsSync(pyenvRootDir)) nextEnv.PYENV_ROOT = pyenvRootDir;
    } catch {
      // ignore fs error
    }
  }
  return nextEnv;
}

const execFileAsync = promisify(execFile);

async function isCliAvailableAsync(binName) {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    await execFileAsync(cmd, [binName], { env: buildAugmentedEnv(), timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

function readCodexConfigModels() {
  const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
  const discovered = [];
  let defaultModel = 'gpt-6-astra';
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = fs.readFileSync(cfgPath, 'utf8');
      const mDefault = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (mDefault && mDefault[1]) {
        defaultModel = mDefault[1].trim();
        discovered.push({ id: defaultModel, label: `${defaultModel} (По умолчанию)`, family: 'Codex', effort: 'Default' });
      }
      const nuxBlock = raw.match(/\[tui\.model_availability_nux\]([\s\S]*?)(?:\n\[|$)/);
      if (nuxBlock) {
        const keyRe = /^\s*"?([A-Za-z0-9._-]+)"?\s*=/gm;
        let match;
        while ((match = keyRe.exec(nuxBlock[1])) !== null) {
          const mid = match[1].trim();
          if (mid && !discovered.some((d) => d.id === mid)) {
            discovered.push({ id: mid, label: mid, family: 'Codex', effort: 'Default' });
          }
        }
      }
    }
  } catch {
    // ignore broken config.toml
  }
  const byId = new Map();
  for (const item of [...discovered, ...CODEX_CURATED_MODELS]) {
    if (!item?.id || byId.has(item.id)) continue;
    byId.set(item.id, item);
  }
  return { defaultModel, models: Array.from(byId.values()) };
}

function buildSpawnError(cliName, stderr, code, timedOut = false) {
  if (timedOut) {
    const err = new Error(`Таймаут CLI "${cliName}"`);
    err.statusCode = 504;
    return err;
  }
  const msg = String(stderr || '').trim().slice(-600);
  const err = new Error(`CLI "${cliName}" завершился с кодом ${code}${msg ? `: ${msg}` : ''}`);
  err.statusCode = 502;
  return err;
}

/**
 * Multi-subscription AI provider router wrapping protected AgyClient plus Codex and Claude Code CLIs.
 */
export class AiProviderRouter {
  constructor(options = {}) {
    this.agyClient = options.agyClient || new AgyClient();
    this.activeChildren = new Set();
    this._cliCache = null;
    this._cliCacheAt = 0;
  }

  async _checkCliAvailabilityAsync() {
    const now = Date.now();
    if (this._cliCache && now - this._cliCacheAt < 60_000) {
      return this._cliCache;
    }
    const entries = await Promise.all(
      AI_PROVIDERS.map(async (p) => [p.id, await isCliAvailableAsync(p.cli)])
    );
    const map = Object.fromEntries(entries);
    this._cliCache = map;
    this._cliCacheAt = now;
    return map;
  }

  getCachedModels(opts) {
    if (typeof this.agyClient.getCachedModels === 'function') {
      return this.agyClient.getCachedModels(opts);
    }
    return { cached: true, agyAvailable: true, models: [] };
  }

  async listModels(opts) {
    if (typeof this.agyClient.listModels === 'function') {
      return this.agyClient.listModels(opts);
    }
    return [];
  }

  async getProvidersCatalog() {
    const avail = await this._checkCliAvailabilityAsync();
    let agyModels = [];
    try {
      const snap = this.getCachedModels({ triggerRefresh: false });
      agyModels = Array.isArray(snap?.models) ? snap.models : [];
      if (!agyModels.length && avail.antigravity && typeof this.agyClient?.listModels === 'function') {
        const rawList = await Promise.race([
          this.agyClient.listModels(),
          new Promise((resolve) => setTimeout(() => resolve([]), 3500)),
        ]);
        agyModels = Array.isArray(rawList)
          ? rawList
          : Array.isArray(rawList?.models)
            ? rawList.models
            : [];
      }
    } catch {
      agyModels = [];
    }

    const codexInfo = readCodexConfigModels();
    const cfg = loadConfig();

    return {
      providers: [
        {
          id: 'antigravity',
          label: 'Antigravity',
          icon: '🏛️',
          available: Boolean(avail.antigravity),
          defaultModel: cfg.teamModel || 'gemini-4-hydrogen-high',
          models: agyModels.map((m) => ({
            id: m.id,
            label: m.label || m.id,
            family: m.family || '',
            effort: m.effort || 'Default',
          })),
        },
        {
          id: 'codex',
          label: 'OpenAI Codex',
          icon: '⚡',
          available: Boolean(avail.codex),
          defaultModel: codexInfo.defaultModel,
          models: codexInfo.models,
        },
        {
          id: 'claude',
          label: 'Claude Code',
          icon: '🟠',
          available: Boolean(avail.claude),
          defaultModel: 'sonnet',
          models: CLAUDE_CURATED_MODELS,
        },
      ],
    };
  }

  abortAll() {
    const ownChildren = Array.from(this.activeChildren);
    this.activeChildren.clear();
    for (const child of ownChildren) {
      const sendSig = (sigName) => {
        try {
          if (child?.pid && process.platform !== 'win32') {
            process.kill(-child.pid, sigName);
          } else {
            child?.kill?.(sigName);
          }
        } catch {
          // ignore dead process
        }
      };
      sendSig('SIGTERM');
      const forceTimer = setTimeout(() => sendSig('SIGKILL'), 1500);
      forceTimer.unref?.();
      child?.once?.('exit', () => clearTimeout(forceTimer));
    }
    return ownChildren.length + (this.agyClient?.abortAll?.() || 0);
  }

  async runPrompt(opts = {}) {
    const provider = normalizeProviderId(opts.provider) || 'antigravity';
    if (provider === 'antigravity') {
      return this.agyClient.runPrompt(opts);
    }
    if (provider === 'codex') {
      return this._runCodex(opts);
    }
    if (provider === 'claude') {
      return this._runClaude(opts);
    }
    return this.agyClient.runPrompt(opts);
  }

  _spawnWithStdin({ bin, args, cwd, stdinText, timeoutMs = 240000, signal = null, onStdoutLine = null, envOverrides = null }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('Операция прервана пользователем');
        err.name = 'AbortError';
        err.statusCode = 499;
        reject(err);
        return;
      }
      const MAX_STDOUT_CHARS = 2 * 1024 * 1024;
      const MAX_STDERR_CHARS = 128 * 1024;
      let stdout = '';
      let stderr = '';
      let lineBuf = '';
      let settled = false;
      let timedOut = false;
      let timer = null;
      let killTimer = null;

      const childEnv = {
        ...buildAugmentedEnv(),
        ...(envOverrides && typeof envOverrides === 'object' ? envOverrides : {}),
      };
      const child = spawn(bin, args, {
        cwd,
        env: childEnv,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (child?.pid) trackProcessGroup(child.pid);
      this.activeChildren.add(child);
      child.stdin?.on?.('error', () => {});

      const sendKill = (sigName) => {
        try {
          if (child.pid && process.platform !== 'win32') {
            process.kill(-child.pid, sigName);
          } else {
            child.kill(sigName);
          }
        } catch {
          // ignore
        }
      };

      const killTree = () => {
        sendKill('SIGTERM');
        if (!killTimer) {
          killTimer = setTimeout(() => {
            killTimer = null;
            sendKill('SIGKILL');
          }, 1500);
          killTimer.unref?.();
        }
      };

      let childExited = false;
      const markChildExited = () => {
        if (childExited) return;
        childExited = true;
        if (child?.pid) untrackProcessGroup(child.pid);
        this.activeChildren.delete(child);
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
      };

      const cleanup = ({ keepKillTimer = false } = {}) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          markChildExited();
        }
        if (timer) clearTimeout(timer);
        if (!keepKillTimer && killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        timer = null;
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      child.once?.('exit', markChildExited);
      child.once?.('close', markChildExited);
      child.once?.('error', markChildExited);

      const onAbort = () => {
        if (settled) return;
        settled = true;
        killTree();
        cleanup({ keepKillTimer: true });
        const err = new Error('Операция прервана пользователем');
        err.name = 'AbortError';
        err.statusCode = 499;
        reject(err);
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        timedOut = true;
        killTree();
        setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(buildSpawnError(bin, stderr, null, true));
        }, 1600).unref?.();
      }, Math.max(5000, Number(timeoutMs) || 240000));
      timer.unref?.();

      child.stdout.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        if (stdout.length < MAX_STDOUT_CHARS) {
          stdout += s.slice(0, MAX_STDOUT_CHARS - stdout.length);
        }
        if (onStdoutLine) {
          lineBuf += s;
          let idx;
          while ((idx = lineBuf.indexOf('\n')) !== -1) {
            const line = lineBuf.slice(0, idx).trim();
            lineBuf = lineBuf.slice(idx + 1);
            if (line) onStdoutLine(line);
          }
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderr.length < MAX_STDERR_CHARS) {
          stderr += chunk.toString('utf8').slice(0, MAX_STDERR_CHARS - stderr.length);
        }
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const e = new Error(`Не удалось запустить "${bin}": ${err.message}`);
        e.statusCode = 502;
        reject(e);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (onStdoutLine && lineBuf.trim()) {
          const tail = lineBuf.trim();
          lineBuf = '';
          onStdoutLine(tail);
        }
        if (timedOut || code !== 0) {
          let errDetail = stderr;
          if (!errDetail.trim() && stdout.trim()) {
            try {
              const parsed = JSON.parse(stdout.trim());
              if (parsed?.error || parsed?.message || parsed?.result) {
                errDetail = String(parsed.error || parsed.message || parsed.result);
              }
            } catch {
              errDetail = stdout.trim().slice(-400);
            }
          }
          reject(buildSpawnError(bin, errDetail, code, timedOut));
          return;
        }
        resolve({ stdout, stderr, code });
      });

      try {
        child.stdin.write(String(stdinText || ''));
        child.stdin.end();
      } catch {
        // ignore broken pipe on fast close
      }
    });
  }

  async _runCodex({
    model = '',
    prompt = '',
    systemPrompt = '',
    staticPrefix = '',
    scopeNote = '',
    allowTools = false,
    researchMode = false,
    workspaceDir = '',
    jsonMode = false,
    jsonSchema = null,
    timeoutMs = 240000,
    signal = null,
    onEvent = null,
    envOverrides = null,
  } = {}) {
    const started = Date.now();
    const cfg = loadConfig();
    const cwd = resolveExecutionCwd({ allowTools, researchMode, workspaceDir, cfg });
    if (!allowTools && cwd && !fs.existsSync(cwd)) {
      fs.mkdirSync(cwd, { recursive: true });
    }
    const fullPrompt = composePrompt({ systemPrompt, scopeNote, staticPrefix, prompt, jsonMode });
    const resolvedModel = String(model || '').trim() || readCodexConfigModels().defaultModel;
    const tmpOut = path.join(os.tmpdir(), `quorum-codex-${crypto.randomUUID()}.txt`);
    const tmpSchema =
      jsonSchema && typeof jsonSchema === 'object'
        ? path.join(os.tmpdir(), `quorum-codex-schema-${crypto.randomUUID()}.json`)
        : '';

    const args = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '--color',
      'never',
      '--sandbox',
      allowTools ? 'workspace-write' : 'read-only',
      '-C',
      cwd,
      '-o',
      tmpOut,
      '--json',
    ];
    if (tmpSchema) {
      args.push('--output-schema', tmpSchema);
    }
    if (resolvedModel) {
      args.push('-m', resolvedModel);
    }

    onEvent?.({ kind: 'init', text: `Codex (${resolvedModel}) запущен…` });

    let lastMsgText = '';
    let rawUsage = {};
    try {
      if (tmpSchema) {
        await fsp.writeFile(tmpSchema, JSON.stringify(jsonSchema), 'utf8');
      }
      await this._spawnWithStdin({
        bin: 'codex',
        args,
        cwd,
        stdinText: fullPrompt,
        timeoutMs,
        signal,
        envOverrides,
        onStdoutLine: (line) => {
          try {
            const ev = JSON.parse(line);
            if (ev?.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) {
              lastMsgText = String(ev.item.text);
              onEvent?.({ kind: 'responding', text: 'Формулирует ответ…' });
            } else if (ev?.type === 'item.started' && ev.item?.type) {
              onEvent?.({ kind: 'tool', text: `Codex: ${ev.item.type}` });
            } else if (ev?.type === 'turn.completed' && ev.usage) {
              rawUsage = ev.usage;
            }
          } catch {
            // ignore non-json line
          }
        },
      });

      let fileText = '';
      if (fs.existsSync(tmpOut)) {
        fileText = await fsp.readFile(tmpOut, 'utf8').catch(() => '');
      }
      const text = String(fileText || lastMsgText || '').trim();
      const parsedJson = jsonMode ? extractJsonPayload(text) : null;
      return {
        ok: true,
        provider: 'codex',
        text,
        parsedJson,
        model: resolvedModel,
        effort: 'codex',
        sessionId: null,
        conversationId: null,
        metrics: normalizeMetrics(
          {
            input_tokens: rawUsage.input_tokens || 0,
            output_tokens: rawUsage.output_tokens || 0,
            cache_read_tokens: rawUsage.cached_input_tokens || 0,
          },
          Date.now() - started,
          `codex:${resolvedModel}`,
          'codex'
        ),
      };
    } finally {
      await fsp.rm(tmpOut, { force: true }).catch(() => {});
      if (tmpSchema) {
        await fsp.rm(tmpSchema, { force: true }).catch(() => {});
      }
    }
  }

  async _runClaude({
    model = '',
    prompt = '',
    systemPrompt = '',
    staticPrefix = '',
    resumeConversationId = '',
    resumeOmitSystem = true,
    scopeNote = '',
    allowTools = false,
    researchMode = false,
    workspaceDir = '',
    jsonMode = false,
    jsonSchema = null,
    timeoutMs = 240000,
    signal = null,
    onEvent = null,
    envOverrides = null,
  } = {}) {
    const started = Date.now();
    const cfg = loadConfig();
    const cwd = resolveExecutionCwd({ allowTools, researchMode, workspaceDir, cfg });
    if (!allowTools && cwd && !fs.existsSync(cwd)) {
      fs.mkdirSync(cwd, { recursive: true });
    }
    const resolvedModel = String(model || '').trim() || 'sonnet';
    const rawResume = String(resumeConversationId || '').trim();
    const cleanResume =
      !allowTools && !researchMode && rawResume && /^[a-zA-Z0-9_.:-]+$/.test(rawResume) ? rawResume : '';

    const runOnce = async (useResumeId) => {
      const omitSys = Boolean(useResumeId && resumeOmitSystem);
      let sysCombined = omitSys
        ? ''
        : [staticPrefix ? `Контекст:\n${staticPrefix}` : '', systemPrompt].filter(Boolean).join('\n\n');
      let overflowStatic = '';
      if (!omitSys && sysCombined.length > 40_000) {
        overflowStatic = staticPrefix ? `Контекст:\n${staticPrefix}` : '';
        sysCombined = String(systemPrompt || '').slice(0, 40_000);
      }
      const bodyPrompt = [
        overflowStatic,
        scopeNote,
        `${String(prompt || '').trim()}${jsonMode ? '\n\n[Требование формата]: Верни ТОЛЬКО валидный JSON-объект без пояснительного текста до и после.' : ''}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const args = [
        '-p',
        '--output-format',
        'json',
        '--model',
        resolvedModel,
        '--permission-mode',
        allowTools ? 'acceptEdits' : 'plan',
      ];
      if (!allowTools) {
        args.push('--restricted');
      }
      if (useResumeId) {
        args.push('--resume', useResumeId);
      }
      if (jsonSchema && typeof jsonSchema === 'object') {
        args.push('--json-schema', JSON.stringify(jsonSchema));
      }
      if (sysCombined) {
        args.push('--system-prompt', sysCombined);
      }

      onEvent?.({ kind: 'init', text: `Claude Code (${resolvedModel}) запущен…` });

      return this._spawnWithStdin({
        bin: 'claude',
        args,
        cwd,
        stdinText: bodyPrompt,
        timeoutMs,
        signal,
        envOverrides,
      });
    };

    let stdout = '';
    try {
      ({ stdout } = await runOnce(cleanResume));
    } catch (err) {
      const msg = String(err?.message || '');
      const isAbort = err?.name === 'AbortError' || signal?.aborted;
      const isTimeout = err?.isTimeout || /таймаут/i.test(msg);
      const isRateLimit =
        err?.statusCode === 429 ||
        /(?:429|rate[_ -]?limit|resource[_ -]?exhausted|too many requests|quota)/i.test(msg);
      if (!cleanResume || isAbort || isTimeout || isRateLimit) {
        throw err;
      }
      ({ stdout } = await runOnce(''));
    }

    let text = String(stdout || '').trim();
    let structuredOutput = null;
    let rawUsage = {};
    let sessionId = null;
    try {
      const outer = JSON.parse(text);
      if (outer && typeof outer === 'object') {
        if (outer.is_error === true) {
          const e = new Error(String(outer.result || outer.error || 'Claude Code вернул ошибку'));
          e.statusCode = 502;
          throw e;
        }
        if (
          outer.structured_output &&
          typeof outer.structured_output === 'object' &&
          Object.keys(outer.structured_output).length > 0
        ) {
          structuredOutput = outer.structured_output;
        }
        if (typeof outer.result === 'string' && outer.result.trim()) {
          text = outer.result.trim();
        } else if (structuredOutput) {
          text = JSON.stringify(structuredOutput);
        }
        if (outer.usage && typeof outer.usage === 'object') rawUsage = outer.usage;
        if (outer.session_id) sessionId = String(outer.session_id);
      }
    } catch (parseErr) {
      if (parseErr?.statusCode === 502) throw parseErr;
      // plain text fallback
    }

    const parsedJson = jsonMode ? structuredOutput || extractJsonPayload(text) : null;
    return {
      ok: true,
      provider: 'claude',
      text,
      parsedJson,
      model: resolvedModel,
      effort: 'claude',
      sessionId,
      conversationId: sessionId,
      metrics: normalizeMetrics(
        {
          input_tokens: rawUsage.input_tokens || 0,
          output_tokens: rawUsage.output_tokens || 0,
          cache_read_tokens: rawUsage.cache_read_input_tokens || 0,
        },
        Date.now() - started,
        `claude:${resolvedModel}`,
        'claude'
      ),
    };
  }
}
