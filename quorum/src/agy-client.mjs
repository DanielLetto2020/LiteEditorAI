import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig } from './config.mjs';
import { trackProcessGroup, untrackProcessGroup } from './resource-scheduler.mjs';

const execFileAsync = promisify(execFile);
const EFFORT_LABELS = new Set(['Low', 'Medium', 'High', 'XHigh', 'Max']);
const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function stripAnsiAndSpinners(raw) {
  return String(raw || '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r/g, '\n');
}

function parseModelLine(id, label) {
  const match = label.match(/^(.*)\s+\(([^)]+)\)$/);
  if (match && EFFORT_LABELS.has(match[2])) {
    return { id, label, family: match[1].trim(), effort: match[2] };
  }
  return { id, label, family: label.trim(), effort: 'Default' };
}

export function extractJsonPayload(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // try fenced block
  }
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // fall through
    }
  }
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(raw.slice(firstBrace, lastBrace + 1));
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Resolve execution working directory with strict sandbox isolation.
 * - allowTools && researchMode is forbidden (400)
 * - allowTools requires workspaceDir strictly inside cfg.worktreesDir (403)
 * - researchMode ALWAYS runs inside cfg.aiCwd (no access to repo files)
 */
export function resolveExecutionCwd({ allowTools = false, researchMode = false, workspaceDir = '', cfg = loadConfig() } = {}) {
  if (allowTools && researchMode) {
    const err = new Error('Одновременное включение allowTools и researchMode запрещено');
    err.statusCode = 400;
    throw err;
  }

  if (allowTools) {
    if (!String(workspaceDir || '').trim()) {
      const err = new Error('workspaceDir обязателен при allowTools=true');
      err.statusCode = 403;
      throw err;
    }
    const resolvedWorktree = path.resolve(String(workspaceDir));
    const allowedRoot = path.resolve(cfg.worktreesDir);
    if (resolvedWorktree === allowedRoot || !resolvedWorktree.startsWith(allowedRoot + path.sep)) {
      const err = new Error(`Доступ вне изолированного worktree запрещён: ${resolvedWorktree}`);
      err.statusCode = 403;
      throw err;
    }
    return resolvedWorktree;
  }

  return path.resolve(cfg.aiCwd);
}

/**
 * Assemble prompt following "Static First, Dynamic Last" ordering for maximum KV/prompt cache hit rate.
 */
export function composePrompt({
  systemPrompt = '',
  scopeNote = '',
  staticPrefix = '',
  prompt = '',
  jsonMode = false,
} = {}) {
  const jsonSuffix = jsonMode
    ? '\n\n[Требование формата]: Верни ТОЛЬКО валидный JSON-объект без пояснительного текста до и после.'
    : '';

  return [
    staticPrefix ? `Статический контекст проекта:\n${staticPrefix}` : '',
    systemPrompt ? `Системная инструкция:\n${systemPrompt}` : '',
    scopeNote,
    `${String(prompt || '').trim()}${jsonSuffix}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function normalizeMetrics(rawUsage, durationMs, model = '', effort = '') {
  const u = rawUsage && typeof rawUsage === 'object' ? rawUsage : {};
  const inputTokens = Number(u.input_tokens || 0);
  const outputTokens = Number(u.output_tokens || 0);
  const thinkingTokens = Number(u.thinking_tokens || 0);
  const cachedTokens = Number(u.cache_read_tokens || 0);
  const totalTokens = Number(u.total_tokens || inputTokens + outputTokens + thinkingTokens);
  const denom = inputTokens + cachedTokens;
  const cacheHitPct = denom > 0 ? Math.round((cachedTokens / denom) * 100) : 0;

  return {
    durationMs: Math.max(0, Math.round(Number(durationMs || 0))),
    inputTokens,
    outputTokens,
    thinkingTokens,
    cachedTokens,
    totalTokens,
    cacheHitPct,
    model: String(model || ''),
    effort: String(effort || ''),
  };
}

export function resolveModelAndEffort(requestedModel, requestedEffort = '', availableModels = []) {
  const modelStr = String(requestedModel || '').trim();
  const normEffort = ALLOWED_EFFORTS.has(String(requestedEffort || '').toLowerCase())
    ? String(requestedEffort).toLowerCase()
    : '';
  const suffixMatch = modelStr.match(/^(.*)-(low|medium|high|xhigh|max)$/i);
  if (suffixMatch) {
    const base = suffixMatch[1];
    const currentSuffix = suffixMatch[2].toLowerCase();
    if (normEffort && normEffort !== currentSuffix) {
      const candidate = `${base}-${normEffort}`;
      const hasCandidate = Array.isArray(availableModels) && availableModels.some((m) => m.id === candidate);
      if (hasCandidate) {
        return { modelId: candidate, cliEffort: '', effectiveEffort: normEffort };
      }
    }
    return { modelId: modelStr, cliEffort: '', effectiveEffort: currentSuffix };
  }
  return {
    modelId: modelStr,
    cliEffort: normEffort,
    effectiveEffort: normEffort || 'default',
  };
}

export function sanitizeResumeId(raw) {
  const clean = String(raw || '').trim();
  if (!clean || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{3,127}$/.test(clean)) {
    return '';
  }
  return clean;
}

export function buildAgyRunArgs({
  modelId,
  cliEffort = '',
  jsonSchema = null,
  allowTools = false,
  researchMode = false,
  resumeConversationId = '',
  combinedPrompt = '',
} = {}) {
  const canResume = !researchMode && !allowTools;
  const cleanResumeId = canResume ? sanitizeResumeId(resumeConversationId) : '';
  let printPayload = String(combinedPrompt || '');
  const MAX_PRINT_BYTES = 100 * 1024;
  if (Buffer.byteLength(printPayload, 'utf8') > MAX_PRINT_BYTES) {
    const marker = '\n...[truncated to avoid E2BIG]\n';
    const halfBytes = Math.floor((MAX_PRINT_BYTES - Buffer.byteLength(marker, 'utf8')) / 2);
    const buf = Buffer.from(printPayload, 'utf8');
    const head = buf.subarray(0, halfBytes).toString('utf8').replace(/\uFFFD+$/, '');
    const tail = buf.subarray(buf.length - halfBytes).toString('utf8').replace(/^\uFFFD+/, '');
    printPayload = `${head}${marker}${tail}`;
  }
  return [
    '--output-format',
    'stream-json',
    '--model',
    modelId,
    ...(cliEffort ? ['--effort', cliEffort] : []),
    '--disable-slash-commands',
    ...(cleanResumeId ? ['--resume', cleanResumeId] : []),
    ...(jsonSchema ? ['--json-schema', typeof jsonSchema === 'string' ? jsonSchema : JSON.stringify(jsonSchema)] : []),
    ...(allowTools ? ['--mode', 'accept-edits', '--dangerously-skip-permissions'] : []),
    ...(researchMode ? ['--mode', 'plan', '--dangerously-skip-permissions'] : []),
    `--print=${printPayload}`,
  ];
}

export function selectTurnUsage({ stepUsages = [], resultUsage = null, isResumed = false } = {}) {
  const steps = Array.isArray(stepUsages) ? stepUsages.filter((u) => u && typeof u === 'object') : [];
  if (isResumed && steps.length > 0) {
    const agg = {
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
    };
    for (const s of steps) {
      agg.input_tokens += Number(s.input_tokens || 0);
      agg.output_tokens += Number(s.output_tokens || 0);
      agg.thinking_tokens += Number(s.thinking_tokens || 0);
      agg.cache_read_tokens += Number(s.cache_read_tokens || 0);
      agg.total_tokens += Number(s.total_tokens || 0);
    }
    if (
      resultUsage &&
      typeof resultUsage === 'object' &&
      steps.length > 1 &&
      Number(resultUsage.total_tokens || 0) > 0 &&
      agg.total_tokens > Number(resultUsage.total_tokens || 0) * 1.4
    ) {
      return resultUsage;
    }
    return agg;
  }
  return resultUsage || (steps.length > 0 ? steps[steps.length - 1] : null) || null;
}

function extractStreamTarget(su) {
  const args = (su?.args && typeof su.args === 'object' ? su.args : null) ||
    (su?.input && typeof su.input === 'object' ? su.input : null) ||
    (su?.tool_input && typeof su.tool_input === 'object' ? su.tool_input : null) ||
    {};
  const raw =
    su?.file_path ||
    su?.path ||
    su?.target ||
    su?.command ||
    args.Path ||
    args.path ||
    args.file_path ||
    args.TargetFile ||
    args.CommandLine ||
    args.command ||
    args.Query ||
    args.query ||
    args.Url ||
    args.url ||
    '';
  return String(raw || '').replace(/\s+/g, ' ').trim();
}

function formatToolStepText(toolName, target = '') {
  const name = String(toolName || '').trim();
  const low = name.toLowerCase();
  const baseName = target ? path.basename(target.split(/\s+/)[0]) || target : '';

  if (/(read_file|view_file|read|open)/.test(low)) {
    return baseName ? `Читает ${baseName.slice(0, 48)}` : 'Читает файл…';
  }
  if (/(write_file|edit_file|replace_file|multi_replace|write|edit|patch)/.test(low)) {
    return baseName ? `Редактирует ${baseName.slice(0, 48)}` : 'Редактирует файл…';
  }
  if (/(run_command|bash|exec|shell|command)/.test(low)) {
    return target ? `Запускает: ${target.slice(0, 48)}` : 'Выполняет команду…';
  }
  if (/(grep|ripgrep|find_by_name|glob|list_dir|search_code)/.test(low)) {
    return target ? `Ищет по коду: ${target.slice(0, 40)}` : 'Ищет по коду…';
  }
  if (/(search_web|read_url|web|fetch)/.test(low)) {
    return target ? `Ищет в сети: ${target.slice(0, 40)}` : 'Ищет в сети…';
  }
  if (name) {
    return target ? `${name}: ${target.slice(0, 40)}` : `Инструмент: ${name}`;
  }
  return '';
}

export function describeStreamEvent(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.event === 'init') {
    return { kind: 'init', text: 'Сессия агента запущена' };
  }
  if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
    const su = obj.step_update;
    const st = String(su.step_type || su.type || '').toLowerCase();
    const toolName = su.tool_name || su.tool || su.name || su.tool_call?.name || su.tool_use?.name || '';
    const target = extractStreamTarget(su.tool_call || su.tool_use || su);

    if (toolName || /(tool|command|file_edit|file_read)/.test(st)) {
      const text = formatToolStepText(toolName || st, target);
      if (text) return { kind: 'tool', text };
    }
    if (/(think|thought|reason)/.test(st)) {
      return { kind: 'thinking', text: 'Размышляет над задачей…' };
    }
    if (st === 'agent_response') {
      return { kind: 'responding', text: 'Формулирует ответ…' };
    }
    const fallback = String(su.summary || su.title || '').replace(/\s+/g, ' ').trim();
    if (fallback) {
      return { kind: 'step', text: fallback.slice(0, 90) };
    }
  }
  return null;
}

/**
 * Antigravity CLI client for Quorum, strictly backed by the user's subscription.
 */
export class AgyClient {
  constructor() {
    this.modelsCache = null;
    this.modelsCacheAt = 0;
    this.modelsInFlight = null;
    this.activeChildren = new Set();
  }

  _killProcessTree(child) {
    if (!child || child.exitCode !== null || (child.signalCode !== null && child.signalCode !== undefined)) return;
    const pid = Number(child.pid);
    const sendSig = (sig) => {
      if (process.platform !== 'win32' && Number.isFinite(pid) && pid > 0) {
        try {
          process.kill(-pid, sig);
          return;
        } catch {
          // fallback to direct child kill
        }
      }
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };
    sendSig('SIGTERM');
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && (child.signalCode === null || child.signalCode === undefined)) {
        sendSig('SIGKILL');
      }
    }, 3000);
    forceTimer.unref?.();
    child.once?.('exit', () => clearTimeout(forceTimer));
  }

  abortAll() {
    const children = [...this.activeChildren];
    this.activeChildren.clear();
    for (const child of children) {
      this._killProcessTree(child);
    }
    return children.length;
  }

  getCachedModels({ triggerRefresh = false } = {}) {
    const now = Date.now();
    const fresh = Boolean(this.modelsCache && now - this.modelsCacheAt < 5 * 60 * 1000);
    if (triggerRefresh && !fresh && !this.modelsInFlight) {
      this.listModels(false).catch(() => {});
    }
    const models = Array.isArray(this.modelsCache?.models) ? this.modelsCache.models : [];
    return {
      models,
      fetchedAt: this.modelsCache?.fetchedAt || null,
      cached: Boolean(this.modelsCache),
      agyAvailable: models.length > 0,
    };
  }

  async listModels(force = false) {
    const now = Date.now();
    if (!force && this.modelsCache && now - this.modelsCacheAt < 5 * 60 * 1000) {
      return this.modelsCache;
    }
    if (!force && this.modelsInFlight) {
      return this.modelsInFlight;
    }

    const job = (async () => {
      const cfg = loadConfig();
      const env = {
        ...process.env,
        PATH: `${cfg.nodeBinDir}:${process.env.PATH || ''}`,
      };
      delete env.ELECTRON_RUN_AS_NODE;

      const { stdout, stderr } = await execFileAsync(cfg.agyBin, ['models'], {
        cwd: cfg.projectDir,
        env,
        timeout: 25000,
        maxBuffer: 1024 * 1024,
      });

      const cleaned = stripAnsiAndSpinners(`${stdout}\n${stderr}`);
      const models = [];
      const seen = new Set();

      for (const rawLine of cleaned.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.includes('Fetching available models')) continue;
        const m = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/);
        if (!m) continue;
        const id = m[1].trim();
        const label = m[2].trim();
        if (seen.has(id)) continue;
        seen.add(id);
        models.push(parseModelLine(id, label));
      }

      const payload = { models, fetchedAt: new Date().toISOString() };
      if (models.length > 0) {
        this.modelsCache = payload;
        this.modelsCacheAt = Date.now();
      }
      return payload;
    })();

    if (!force) {
      this.modelsInFlight = job;
    }
    try {
      return await job;
    } finally {
      if (this.modelsInFlight === job) {
        this.modelsInFlight = null;
      }
    }
  }

  async runPrompt({
    model = 'gemini-4-hydrogen-high',
    effort = '',
    systemPrompt = '',
    staticPrefix = '',
    prompt = '',
    jsonMode = false,
    jsonSchema = null,
    allowTools = false,
    researchMode = false,
    workspaceDir = '',
    resumeConversationId = '',
    resumeOmitSystem = true,
    timeoutMs = 210000,
    stallTimeoutMs = null,
    signal = null,
    onEvent = null,
    envOverrides = null,
    heartbeatWatchdog = null,
  }) {
    if (!String(prompt || '').trim()) {
      const err = new Error('prompt is required');
      err.statusCode = 400;
      throw err;
    }

    if (signal?.aborted) {
      const err = new Error('Итерация остановлена пользователем');
      err.name = 'AbortError';
      err.statusCode = 499;
      throw err;
    }

    const cfg = loadConfig();
    const runCwd = resolveExecutionCwd({ allowTools, researchMode, workspaceDir, cfg });
    if (allowTools && !fs.existsSync(runCwd)) {
      const err = new Error(`Worktree не найден: ${runCwd}`);
      err.statusCode = 400;
      throw err;
    }
    if (!allowTools) {
      fs.mkdirSync(runCwd, { recursive: true });
    }

    const modelsData = await this.listModels(false);
    if (signal?.aborted) {
      const err = new Error('Итерация остановлена пользователем');
      err.name = 'AbortError';
      err.statusCode = 499;
      throw err;
    }
    let found = modelsData.models.find((m) => m.id === model);
    if (!found) {
      const mSuffix = String(model || '').match(/^(.*)-(low|medium|high|xhigh|max)$/i);
      if (mSuffix) {
        const baseName = mSuffix[1];
        found =
          modelsData.models.find((m) => m.id === `${baseName}-high`) ||
          modelsData.models.find((m) => m.id === `${baseName}-medium`) ||
          modelsData.models.find((m) => m.id === baseName) ||
          null;
      }
    }
    if (!found) {
      const err = new Error(
        `Модель "${model}" недоступна в подписке Antigravity. Доступные: ${modelsData.models.map((m) => m.id).join(', ')}`
      );
      err.statusCode = 400;
      throw err;
    }
    const { modelId, cliEffort, effectiveEffort } = resolveModelAndEffort(found.id, effort, modelsData.models);

    const scopeNote = allowTools
      ? `ВАЖНО: ты работаешь в изолированной git-ветке (${runCwd}). Вноси изменения только внутри текущей директории и не трогай посторонние файлы.`
      : researchMode
        ? 'ВАЖНО: ты работаешь в режиме только-чтения веб-разведки. Используй search_web / read_url_content для поиска свежих практик и референсов, НЕ изменяй файлы и не запускай команды.'
        : 'ВАЖНО: не вызывай файловые, поисковые или shell-инструменты — все входные данные уже переданы в этом сообщении, сразу верни итоговый ответ.';

    const combinedPrompt = composePrompt({
      systemPrompt,
      scopeNote,
      staticPrefix,
      prompt,
      jsonMode: jsonMode && !jsonSchema,
    });

    const canResume = !researchMode && !allowTools;
    const cleanResumeId = canResume ? sanitizeResumeId(resumeConversationId) : '';
    const freshArgs = buildAgyRunArgs({
      modelId,
      cliEffort,
      jsonSchema,
      allowTools,
      researchMode,
      combinedPrompt,
    });

    if (cleanResumeId) {
      const deltaPrompt = composePrompt({
        systemPrompt: resumeOmitSystem ? '' : systemPrompt,
        scopeNote: resumeOmitSystem ? '' : scopeNote,
        prompt,
        jsonMode: jsonMode && !jsonSchema,
      });
      const resumeArgs = buildAgyRunArgs({
        modelId,
        cliEffort,
        jsonSchema,
        allowTools,
        researchMode,
        resumeConversationId: cleanResumeId,
        combinedPrompt: deltaPrompt,
      });
      try {
        return await this._execAgySpawn({
          cfg,
          args: resumeArgs,
          runCwd,
          timeoutMs,
          stallTimeoutMs,
          signal,
          onEvent,
          jsonMode,
          modelId,
          effectiveEffort,
          isResumed: true,
          envOverrides,
          heartbeatWatchdog,
        });
      } catch (err) {
        const msg = String(err?.message || '');
        const isRateLimit =
          err?.statusCode === 429 ||
          /(?:429|rate[_ -]?limit|resource[_ -]?exhausted|too many requests|quota)/i.test(msg);
        if (
          err?.name === 'AbortError' ||
          err?.statusCode === 499 ||
          isRateLimit ||
          signal?.aborted ||
          /(?:таймаут|завис|timeout)/i.test(msg)
        ) {
          throw err;
        }
        // Fallback to fresh prompt without --resume if resumed session ID is stale/unavailable
      }
    }

    return this._execAgySpawn({
      cfg,
      args: freshArgs,
      runCwd,
      timeoutMs,
      stallTimeoutMs,
      signal,
      onEvent,
      jsonMode,
      modelId,
      effectiveEffort,
      isResumed: false,
      envOverrides,
      heartbeatWatchdog,
    });
  }

  _execAgySpawn({
    cfg,
    args,
    runCwd,
    timeoutMs,
    stallTimeoutMs = null,
    signal,
    onEvent,
    jsonMode,
    modelId,
    effectiveEffort,
    isResumed = false,
    envOverrides = null,
    heartbeatWatchdog = null,
  }) {
    const env = {
      ...process.env,
      PATH: `${cfg.nodeBinDir}:${process.env.PATH || ''}`,
      ...(envOverrides && typeof envOverrides === 'object' ? envOverrides : {}),
    };
    delete env.ELECTRON_RUN_AS_NODE;

    const startedMs = Date.now();
    const MAX_STDERR_CHARS = 128 * 1024;
    const MAX_COLLECTED_CHARS = 2 * 1024 * 1024;
    const resolvedStallMs =
      stallTimeoutMs === 0
        ? 0
        : Number.isFinite(Number(stallTimeoutMs)) && Number(stallTimeoutMs) > 0
          ? Number(stallTimeoutMs)
          : Math.min(timeoutMs, Math.max(timeoutMs <= 60000 ? timeoutMs : 120000, Math.round(timeoutMs * 0.75)));

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('Итерация остановлена пользователем');
        err.name = 'AbortError';
        err.statusCode = 499;
        reject(err);
        return;
      }
      const child = spawn(cfg.agyBin, args, {
        cwd: runCwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (child?.pid) trackProcessGroup(child.pid);
      this.activeChildren.add(child);
      let childExited = false;
      const markChildExited = () => {
        if (childExited) return;
        childExited = true;
        if (child?.pid) untrackProcessGroup(child.pid);
        this.activeChildren.delete(child);
      };
      child.once?.('exit', markChildExited);
      child.once?.('close', markChildExited);
      child.once?.('error', markChildExited);

      let buf = '';
      let stderrText = '';
      let collectedText = '';
      let finalResponse = '';
      let structuredOutput = null;
      let convId = null;
      const stepUsages = [];
      let resultUsage = null;
      let settled = false;
      let timer = null;
      let stallTimer = null;
      let activeWatchdog = null;

      const cleanupTimers = () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          markChildExited();
        }
        if (timer) clearTimeout(timer);
        if (stallTimer) clearTimeout(stallTimer);
        activeWatchdog?.stop?.();
        signal?.removeEventListener('abort', onAbort);
      };

      const attachPartialMetrics = (err) => {
        if (!err || typeof err !== 'object') return err;
        if (stepUsages.length > 0 || resultUsage) {
          const durationMs = Date.now() - startedMs;
          const usage = selectTurnUsage({ stepUsages, resultUsage, isResumed });
          if (usage) {
            err.partialMetrics = normalizeMetrics(usage, durationMs, modelId, effectiveEffort);
          }
        }
        return err;
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        reject(attachPartialMetrics(err));
      };

      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        resolve(val);
      };

      const resetStallTimer = () => {
        if (settled) return;
        if (stallTimer) clearTimeout(stallTimer);
        if (resolvedStallMs > 0 && resolvedStallMs < timeoutMs) {
          stallTimer = setTimeout(() => {
            this._killProcessTree(child);
            finishReject(new Error(`Вызов Antigravity завис (нет активности ${resolvedStallMs}ms)`));
          }, resolvedStallMs);
          stallTimer.unref?.();
        }
      };

      const onAbort = () => {
        this._killProcessTree(child);
        const err = new Error('Итерация остановлена пользователем');
        err.name = 'AbortError';
        err.statusCode = 499;
        finishReject(err);
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      if (heartbeatWatchdog) {
        const onWatchdogKill = (kind, reason) => {
          this._killProcessTree(child);
          const msg = reason || `Вызов Antigravity остановлен watchdog (${kind || 'hang'})`;
          finishReject(new Error(msg));
        };
        activeWatchdog =
          typeof heartbeatWatchdog === 'function'
            ? heartbeatWatchdog(onWatchdogKill)
            : heartbeatWatchdog;
        activeWatchdog?.start?.();
      } else {
        timer = setTimeout(() => {
          this._killProcessTree(child);
          finishReject(new Error(`Вызов Antigravity превысил таймаут ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        resetStallTimer();
      }

      const startedEmitState = { lastAt: 0, lastText: '' };
      const emitStreamEvent = (obj) => {
        if (typeof onEvent !== 'function') return;
        const desc = describeStreamEvent(obj);
        if (!desc || !desc.text) return;
        const now = Date.now();
        const isSameText = desc.text === startedEmitState.lastText;
        if (desc.kind !== 'tool' && isSameText && now - startedEmitState.lastAt < 1500) {
          return;
        }
        startedEmitState.lastAt = now;
        startedEmitState.lastText = desc.text;
        try {
          onEvent(desc);
        } catch {
          // ignore observer errors
        }
      };

      const handleLine = (line) => {
        if (!line) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return;
        }
        emitStreamEvent(obj);
        if (obj.event === 'init' && obj.conversation_id) {
          convId = obj.conversation_id;
        } else if (obj.event === 'step_update' && obj.step_update) {
          const su = obj.step_update;
          if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
            if (collectedText.length < MAX_COLLECTED_CHARS) {
              collectedText += su.text_delta.slice(0, MAX_COLLECTED_CHARS - collectedText.length);
            }
          }
          if (su.usage && typeof su.usage === 'object') stepUsages.push(su.usage);
        } else if (obj.event === 'result' && obj.result) {
          if (obj.result.conversation_id) convId = obj.result.conversation_id;
          if (typeof obj.result.response === 'string') finalResponse = obj.result.response;
          if (
            obj.result.structured_output &&
            typeof obj.result.structured_output === 'object' &&
            Object.keys(obj.result.structured_output).length > 0
          ) {
            structuredOutput = obj.result.structured_output;
          }
          if (obj.result.usage) resultUsage = obj.result.usage;
          if (obj.result.status && obj.result.status !== 'SUCCESS') {
            this._killProcessTree(child);
            finishReject(new Error(obj.result.error || `agy завершился со статусом ${obj.result.status}`));
          }
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        resetStallTimer();
        activeWatchdog?.touch?.();
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          handleLine(line);
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        resetStallTimer();
        activeWatchdog?.touch?.();
        stderrText = (stderrText + chunk).slice(-MAX_STDERR_CHARS);
      });

      child.on('error', (err) => {
        markChildExited();
        finishReject(err);
      });

      child.on('close', (code) => {
        markChildExited();
        if (buf.trim()) handleLine(buf.trim());
        if (settled) return;
        if (code !== 0) {
          finishReject(new Error(stderrText.trim() || `agy завершился с кодом ${code}`));
          return;
        }
        const text = (finalResponse || collectedText).trim();
        const validStructured =
          structuredOutput && typeof structuredOutput === 'object' && Object.keys(structuredOutput).length > 0
            ? structuredOutput
            : null;
        const parsedJson = jsonMode ? validStructured || extractJsonPayload(text) : undefined;
        const durationMs = Date.now() - startedMs;
        const usage = selectTurnUsage({ stepUsages, resultUsage, isResumed });
        const metrics = normalizeMetrics(usage, durationMs, modelId, effectiveEffort);
        finishResolve({
          text,
          parsedJson,
          model: modelId,
          effort: effectiveEffort,
          conversationId: convId,
          usage,
          metrics,
        });
      });
    });
  }
}
