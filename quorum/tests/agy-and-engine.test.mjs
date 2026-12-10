import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { assertPathInside } from '../src/fs-utils.mjs';
import { formatDurationCompact, formatTokensCompact } from '../public/js/utils.js';
import {
  AgyClient,
  buildAgyRunArgs,
  composePrompt,
  describeStreamEvent,
  normalizeMetrics,
  resolveExecutionCwd,
  resolveModelAndEffort,
} from '../src/agy-client.mjs';
import { LabEngine } from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { QuorumHub } from '../src/quorum-hub.mjs';
import { sanitizeCommitTitle, sanitizeProjectSlug } from '../src/workspace-git.mjs';

describe('AgyClient & v3 engine security & helpers', () => {
  it('enforces strict worktree isolation and researchMode sandbox', () => {
    const cfg = {
      worktreesDir: '/tmp/quorum/worktrees',
      aiCwd: '/tmp/quorum/ai-cwd',
    };

    assert.throws(
      () => resolveExecutionCwd({ allowTools: true, researchMode: true, workspaceDir: '/tmp/quorum/worktrees/a', cfg }),
      (err) => err.statusCode === 400
    );

    assert.throws(
      () => resolveExecutionCwd({ allowTools: true, workspaceDir: '/tmp/quorum', cfg }),
      (err) => err.statusCode === 403
    );

    assert.throws(
      () => resolveExecutionCwd({ allowTools: true, workspaceDir: '/tmp/quorum/worktrees', cfg }),
      (err) => err.statusCode === 403
    );

    const okWt = resolveExecutionCwd({ allowTools: true, workspaceDir: '/tmp/quorum/worktrees/site/branch', cfg });
    assert.equal(okWt, path.resolve('/tmp/quorum/worktrees/site/branch'));

    const researchCwd = resolveExecutionCwd({
      allowTools: false,
      researchMode: true,
      workspaceDir: '/tmp/quorum/worktrees/site/branch',
      cfg,
    });
    assert.equal(researchCwd, path.resolve('/tmp/quorum/ai-cwd'));
  });

  it('orders prompt as Static First, Dynamic Last for prompt cache efficiency', () => {
    const out = composePrompt({
      systemPrompt: 'SYS_ROLE',
      scopeNote: 'SCOPE_NOTE',
      staticPrefix: 'STATIC_PROJECT_CONTEXT',
      prompt: 'USER_DYNAMIC_QUERY',
      jsonMode: true,
    });

    const iStatic = out.indexOf('STATIC_PROJECT_CONTEXT');
    const iSys = out.indexOf('SYS_ROLE');
    const iScope = out.indexOf('SCOPE_NOTE');
    const iUser = out.indexOf('USER_DYNAMIC_QUERY');
    assert.ok(iStatic >= 0 && iStatic < iSys && iSys < iScope && iScope < iUser);
  });

  it('normalizes token metrics and formats compact telemetry', () => {
    const m = normalizeMetrics(
      { input_tokens: 2000, output_tokens: 500, cache_read_tokens: 6000, total_tokens: 8500 },
      2450,
      'gemini-4-hydrogen-high',
      'low'
    );
    assert.equal(m.durationMs, 2450);
    assert.equal(m.cacheHitPct, 75);
    assert.equal(m.totalTokens, 8500);
    assert.equal(formatTokensCompact(m.totalTokens), '8.5k tok');
    assert.equal(formatDurationCompact(m.durationMs), '2.5с');
  });

  it('sanitizes commit titles without AI/model mentions', () => {
    const clean = sanitizeCommitTitle('Gemini Neon AI — fix button');
    assert.doesNotMatch(clean, /gemini|neon|\bai\b|—/i);
    assert.match(clean, /fix button/);
  });

  it('resolves model effort suffix without passing conflicting --effort CLI flag', () => {
    const models = [
      { id: 'gemini-4-hydrogen-high' },
      { id: 'gemini-4-hydrogen-low' },
      { id: 'gemini-4-neon-high' },
      { id: 'gemini-pro-orchestrator-neon' },
    ];
    assert.deepEqual(resolveModelAndEffort('gemini-4-hydrogen-high', 'low', models), {
      modelId: 'gemini-4-hydrogen-low',
      cliEffort: '',
      effectiveEffort: 'low',
    });
    assert.deepEqual(resolveModelAndEffort('gemini-4-neon-high', 'medium', models), {
      modelId: 'gemini-4-neon-high',
      cliEffort: '',
      effectiveEffort: 'high',
    });
    assert.deepEqual(resolveModelAndEffort('gemini-pro-orchestrator-neon', 'low', models), {
      modelId: 'gemini-pro-orchestrator-neon',
      cliEffort: 'low',
      effectiveEffort: 'low',
    });
  });

  it('describes agy stream-json events and normalizes project slugs', () => {
    assert.deepEqual(describeStreamEvent({ event: 'init', conversation_id: 'c1' }), {
      kind: 'init',
      text: 'Сессия агента запущена',
    });
    assert.deepEqual(
      describeStreamEvent({
        event: 'step_update',
        step_update: { step_type: 'tool_call', tool_name: 'read_file', file_path: '/repo/public/js/lab.js' },
      }),
      { kind: 'tool', text: 'Читает lab.js' }
    );
    assert.deepEqual(
      describeStreamEvent({
        event: 'step_update',
        step_update: { step_type: 'tool_call', tool_name: 'edit_file', args: { Path: '/repo/public/app.js' } },
      }),
      { kind: 'tool', text: 'Редактирует app.js' }
    );
    assert.deepEqual(
      describeStreamEvent({
        event: 'step_update',
        step_update: { step_type: 'tool_call', tool_name: 'run_command', command: 'make test' },
      }),
      { kind: 'tool', text: 'Запускает: make test' }
    );
    assert.deepEqual(
      describeStreamEvent({ event: 'step_update', step_update: { step_type: 'thinking' } }),
      { kind: 'thinking', text: 'Размышляет над задачей…' }
    );
    assert.deepEqual(
      describeStreamEvent({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'ok' } }),
      { kind: 'responding', text: 'Формулирует ответ…' }
    );
    assert.equal(describeStreamEvent(null), null);

    // sanitizeProjectSlug guards & normalization
    assert.equal(sanitizeProjectSlug('Nordic Coffee'), 'nordic-coffee');
    assert.equal(sanitizeProjectSlug('  my_site_2026  '), 'my_site_2026');
    assert.throws(() => sanitizeProjectSlug('../escape'), (e) => e.statusCode === 400);
    assert.throws(() => sanitizeProjectSlug('foo/bar'), (e) => e.statusCode === 400);
    assert.throws(() => sanitizeProjectSlug('   '), (e) => e.statusCode === 400);
  });

  it('implements AgyClient.abortAll(), deduplicates listModels, and guards restoreBackup during active runs', async () => {
    const agy = new AgyClient();
    const killed = [];
    const fakeChild = {
      exitCode: null,
      pid: 999999,
      kill: (sig) => killed.push(sig),
    };
    agy.activeChildren.add(fakeChild);
    const stopped = agy.abortAll();
    assert.equal(stopped, 1);
    assert.equal(agy.activeChildren.size, 0);
    assert.ok(killed.includes('SIGTERM'));

    // getCachedModels does not throw and uses cached models synchronously
    agy.modelsCache = { models: [{ id: 'gemini-4-neon-high', label: 'Neon' }], fetchedAt: new Date().toISOString() };
    agy.modelsCacheAt = Date.now();
    const cachedSnap = agy.getCachedModels({ triggerRefresh: false });
    assert.equal(cachedSnap.cached, true);
    assert.equal(cachedSnap.agyAvailable, true);
    assert.equal(cachedSnap.models.length, 1);

    // Deduplicate in-flight listModels promise (both callers receive the exact same payload instance)
    let resolveInFlight;
    const inflightPromise = new Promise((r) => {
      resolveInFlight = r;
    });
    const sharedPayload = { models: [{ id: 'gemini-4-hydrogen-high', label: 'Hydr' }], fetchedAt: 'now' };
    agy.modelsCache = null;
    agy.modelsCacheAt = 0;
    agy.modelsInFlight = inflightPromise;
    const p1 = agy.listModels(false);
    const p2 = agy.listModels(false);
    resolveInFlight(sharedPayload);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(r1, sharedPayload);
    assert.strictEqual(r2, sharedPayload);

    // Global idle guard on restoreBackup when LabEngine has active runs
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-lock-test-'));
    const prevData = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = tmp;
    try {
      const repoDir = path.join(tmp, 'repo');
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      const projectStore = new ProjectStore(tmp);
      projectStore.ensureProject({ repoPath: repoDir, name: 'LockProj' });
      const labStore = new LabStore(tmp);
      const labEngine = new LabEngine({ agyClient: agy, labStore, projectStore });
      labEngine.activeRuns.set('lab-1', { running: true, labId: 'lab-1' });
      const hub = new QuorumHub({ projectStore, labStore, sessionEngine: labEngine });

      await assert.rejects(() => hub.restoreBackup('snap-1'), (e) => e.statusCode === 409);
      labEngine.activeRuns.clear();
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('tracks thinkingTokens, validates config port bounds and path containment', () => {
    const m = normalizeMetrics(
      { input_tokens: 100, output_tokens: 50, thinking_tokens: 40, cache_read_tokens: 300 },
      500,
      'gemini-4-neon-high',
      'high'
    );
    assert.equal(m.thinkingTokens, 40);
    assert.equal(m.totalTokens, 190);

    // parsePort bounds in config.mjs (0 allowed for ephemeral embedded port)
    const prevPort = process.env.QUORUM_PORT;
    process.env.QUORUM_PORT = '99999';
    try {
      assert.equal(loadConfig().port, 5790);
      process.env.QUORUM_PORT = '0';
      assert.equal(loadConfig().port, 0);
    } finally {
      if (prevPort === undefined) delete process.env.QUORUM_PORT;
      else process.env.QUORUM_PORT = prevPort;
    }

    const fsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-fs-test-'));
    try {
      const root = path.join(fsTmp, 'root');
      const outside = path.join(fsTmp, 'outside.txt');
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(outside, 'secret', 'utf8');
      fs.symlinkSync(outside, path.join(root, 'escape.txt'));
      assert.throws(() => assertPathInside(path.join(fsTmp, 'root', '..', 'outside.txt'), root), (e) => e.statusCode === 403);
      assert.throws(() => assertPathInside(path.join(root, 'escape.txt'), root, { mustExist: true }), (e) => e.statusCode === 403);
    } finally {
      fs.rmSync(fsTmp, { recursive: true, force: true });
    }
  });

  it('Wave1 p.1: omits duplicated systemPrompt on --resume, attaches partialMetrics on abort, and supports external aiCwd', async () => {
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevAiCwd = process.env.QUORUM_AI_CWD;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-agy-w1-'));
    try {
      delete process.env.QUORUM_DATA_DIR;
      delete process.env.QUORUM_AI_CWD;
      const defaultCfg = loadConfig();
      assert.equal(
        defaultCfg.aiCwd.startsWith(defaultCfg.projectDir + path.sep),
        false,
        'default runtime aiCwd should live outside Quorum repo to avoid injecting Quorum AGENTS.md'
      );

      process.env.QUORUM_AI_CWD = path.join(tmp, 'custom-ai-cwd');
      assert.equal(loadConfig().aiCwd, path.resolve(path.join(tmp, 'custom-ai-cwd')));

      const client = new AgyClient();
      client.listModels = async () => ({
        models: [{ id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' }],
      });
      const spawnArgsList = [];
      client._execAgySpawn = async ({ args }) => {
        spawnArgsList.push(args);
        return { text: 'OK', conversationId: 'conv-w1-1', metrics: { totalTokens: 50, cacheHitPct: 80 } };
      };

      await client.runPrompt({
        model: 'gemini-4-hydrogen-medium',
        systemPrompt: 'SECRET_SYS_PROMPT_ONCE',
        staticPrefix: 'STATIC_PREFIX_ONCE',
        prompt: 'TURN_2_DELTA',
        resumeConversationId: 'conv-w1-1',
      });
      const printArg = spawnArgsList[0].find((a) => a.startsWith('--print=')) || '';
      assert.ok(printArg.includes('TURN_2_DELTA'));
      assert.equal(printArg.includes('SECRET_SYS_PROMPT_ONCE'), false, 'deltaPrompt must not repeat systemPrompt when resumeOmitSystem=true');
      assert.equal(spawnArgsList[0].includes('--disable-slash-commands'), true);

      // Simulate _execAgySpawn timeout/abort attaching partialMetrics when step_update usage arrived
      const fakeBinDir = path.join(tmp, 'bin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const fakeAgy = path.join(fakeBinDir, 'fake-agy');
      fs.writeFileSync(
        fakeAgy,
        `#!/usr/bin/env node
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-partial-1' }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', command: 'echo ok', usage: { input_tokens: 1200, output_tokens: 150, cache_read_tokens: 800, total_tokens: 1350 } } }));
setTimeout(() => {}, 10000);
`,
        'utf8'
      );
      fs.chmodSync(fakeAgy, 0o755);

      let partialErr = null;
      const realSpawnClient = new AgyClient();
      const partialAc = new AbortController();
      const fallbackAbort = setTimeout(() => partialAc.abort(), 3000);
      try {
        await realSpawnClient._execAgySpawn({
          cfg: { agyBin: fakeAgy, nodeBinDir: path.dirname(process.execPath) },
          args: [],
          runCwd: tmp,
          timeoutMs: 5000,
          stallTimeoutMs: 5000,
          signal: partialAc.signal,
          onEvent: (ev) => {
            if (ev?.kind === 'tool') {
              setImmediate(() => partialAc.abort());
            }
          },
          jsonMode: false,
          modelId: 'gemini-4-hydrogen-high',
          effectiveEffort: 'high',
          isResumed: false,
        });
      } catch (e) {
        partialErr = e;
      } finally {
        clearTimeout(fallbackAbort);
      }
      assert.ok(partialErr, 'timeout must reject');
      assert.ok(partialErr.partialMetrics, 'timed-out run must attach partialMetrics');
      assert.equal(partialErr.partialMetrics.totalTokens, 1350);
      assert.equal(partialErr.partialMetrics.inputTokens, 1200);
      assert.equal(partialErr.partialMetrics.cachedTokens, 800);

      // Verify runPrompt forwards stallTimeoutMs and stallTimeoutMs=0 disables premature stall kill
      const fakeSlowAgy = path.join(fakeBinDir, 'fake-slow-agy');
      fs.writeFileSync(
        fakeSlowAgy,
        `#!/usr/bin/env node
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-slow-1' }));
setTimeout(() => {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-slow-1', status: 'SUCCESS', response: 'slow-ok' } }));
}, 180);
`,
        'utf8'
      );
      fs.chmodSync(fakeSlowAgy, 0o755);
      const clientWithStub = new AgyClient();
      let seenSpawnArgs = null;
      const origSpawn = clientWithStub._execAgySpawn.bind(clientWithStub);
      clientWithStub.listModels = async () => ({
        models: [{ id: 'gemini-4-hydrogen-high', label: 'Hydrogen', family: 'Hydrogen', effort: 'High' }],
      });
      clientWithStub._execAgySpawn = async (opts) => {
        seenSpawnArgs = opts;
        return origSpawn({
          ...opts,
          cfg: { ...opts.cfg, agyBin: fakeSlowAgy },
        });
      };
      const slowRes = await clientWithStub.runPrompt({
        model: 'gemini-4-hydrogen-high',
        prompt: 'ping',
        timeoutMs: 1200,
        stallTimeoutMs: 0,
      });
      assert.equal(seenSpawnArgs.stallTimeoutMs, 0);
      assert.equal(slowRes.text, 'slow-ok');

      // Direct _execAgySpawn with stallTimeoutMs=0 must not trigger 75% stall kill even on short timeoutMs
      const fastRealClient = new AgyClient();
      const fakeStallZeroAgy = path.join(fakeBinDir, 'fake-stall-zero');
      fs.writeFileSync(
        fakeStallZeroAgy,
        `#!/usr/bin/env node
setTimeout(() => {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-sz', status: 'SUCCESS', response: 'no-stall' } }));
}, 900);
`,
        'utf8'
      );
      fs.chmodSync(fakeStallZeroAgy, 0o755);
      const szRes = await fastRealClient._execAgySpawn({
        cfg: { agyBin: fakeStallZeroAgy, nodeBinDir: path.dirname(process.execPath) },
        args: [],
        runCwd: tmp,
        timeoutMs: 1150,
        stallTimeoutMs: 0,
        signal: null,
        onEvent: null,
        jsonMode: false,
        modelId: 'gemini-4-hydrogen-high',
        effectiveEffort: 'high',
        isResumed: false,
      });
      assert.equal(szRes.text, 'no-stall');
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevAiCwd === undefined) delete process.env.QUORUM_AI_CWD;
      else process.env.QUORUM_AI_CWD = prevAiCwd;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('ignores empty structured_output: {} in AgyClient', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-kv-'));
    const fakeBinDir = path.join(tmp, 'bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    try {
      const fakeEmptyStructAgy = path.join(fakeBinDir, 'fake-empty-struct-agy');
      fs.writeFileSync(
        fakeEmptyStructAgy,
        `#!/usr/bin/env node
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-so-1',
    status: 'SUCCESS',
    structured_output: {},
    response: '{"reply":"Готово без сырого JSON"}'
  }
}));
`,
        'utf8'
      );
      fs.chmodSync(fakeEmptyStructAgy, 0o755);
      const agyClient = new AgyClient();
      const soRes = await agyClient._execAgySpawn({
        cfg: { agyBin: fakeEmptyStructAgy, nodeBinDir: path.dirname(process.execPath) },
        args: [],
        runCwd: tmp,
        timeoutMs: 2000,
        stallTimeoutMs: 0,
        signal: null,
        onEvent: null,
        jsonMode: true,
        modelId: 'gemini-4-hydrogen-low',
        effectiveEffort: 'low',
        isResumed: false,
      });
      assert.equal(soRes.parsedJson?.reply, 'Готово без сырого JSON');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('blocks --resume when allowTools=true or researchMode=true in buildAgyRunArgs (M140)', () => {
    const toolsArgs = buildAgyRunArgs({
      modelId: 'gemini-4-hydrogen-high',
      allowTools: true,
      researchMode: false,
      resumeConversationId: 'conv-tools-1',
      combinedPrompt: 'run tools',
    });
    assert.equal(toolsArgs.includes('--resume'), false, 'allowTools=true must never pass --resume');

    const researchArgs = buildAgyRunArgs({
      modelId: 'gemini-4-hydrogen-medium',
      allowTools: false,
      researchMode: true,
      resumeConversationId: 'conv-web-1',
      combinedPrompt: 'web search',
    });
    assert.equal(researchArgs.includes('--resume'), false, 'researchMode=true must never pass --resume');

    const chatArgs = buildAgyRunArgs({
      modelId: 'gemini-4-hydrogen-medium',
      allowTools: false,
      researchMode: false,
      resumeConversationId: 'conv-ok-1',
      combinedPrompt: 'review step',
    });
    assert.equal(chatArgs.includes('--resume'), true, 'allowTools=false & researchMode=false must include --resume');
    assert.equal(chatArgs.includes('conv-ok-1'), true);
  });
});
