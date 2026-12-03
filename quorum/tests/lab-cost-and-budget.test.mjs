import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AiProviderRouter } from '../src/ai-provider-router.mjs';
import {
  LabEngine,
  REVIEW_RESUME_MAX_USES,
  LEAD_RESUME_MAX_USES,
  RESUME_TTL_MS,
  bootstrapLabMemory,
  classifyDevFailureForReview,
  collectLabEnvProfile,
  consolidateMultiWinners,
  copyLabArtifactsToTarget,
  deriveLabMetricSchema,
  deriveLabStepModel,
  extractVerifiedNodeMetrics,
  formatEnvProfileForPrompt,
  formatLabMemoryForPrompt,
  formatVerifiedMetricsBlock,
  groupReviewersForPanel,
  isLabShellCommandEvent,
  isLabTestFile,
  isTechnicalSalvageError,
  mergeLabMemory,
  recordResumeSession,
  resolveEffectiveLabConcurrency,
  resolveLabDevTimeouts,
  resolveResumeCandidate,
  selectNextLabNode,
  selectTournamentCrossoverPair,
  shouldFastFailReview,
} from '../src/lab-engine.mjs';
import { buildLabLeaderboardRows, formatLabHealthPill } from '../public/js/lab.js';
import { LabStore } from '../src/lab-store.mjs';
import { WebResearchService, setCachedResearch } from '../src/web-research.mjs';

const tempDirs = [];
function makeTempDir(prefix = 'quorum-wave1-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Wave 1 TDD: Lab Token Optimization, Caching, Developer Soft-Cap & Budget Guard', () => {
  it('1. groups homogeneous reviewers into panel batches while isolating QA and heterogeneous models', () => {
    const reviewers = [
      { roleId: 'ml_arch', name: 'ML Arch', alias: '@ml_arch', provider: 'antigravity', model: 'gemini-4-hydrogen-medium', enabled: true },
      { roleId: 'phys_math', name: 'Phys Math', alias: '@phys_math', provider: 'antigravity', model: 'gemini-4-hydrogen-medium', enabled: true },
      { roleId: 'gpu_sys', name: 'GPU Sys', alias: '@gpu_sys', provider: 'antigravity', model: 'gemini-4-hydrogen-medium', enabled: true },
      { roleId: 'codex_rev', name: 'Codex Spec', alias: '@codex_rev', provider: 'codex', model: 'gpt-6-astra', enabled: true },
    ];
    const groups = groupReviewersForPanel(reviewers, (emp) => ({
      provider: emp.provider || 'antigravity',
      model: emp.model || 'gemini-4-hydrogen-medium',
    }));
    assert.equal(groups.length, 2);
    const agyGroup = groups.find((g) => g.provider === 'antigravity');
    const codexGroup = groups.find((g) => g.provider === 'codex');
    assert.equal(agyGroup.members.length, 3);
    assert.equal(codexGroup.members.length, 1);
  });

  it('2. merges QA into review panel on matching model, uses --resume for panel & lead with TTL/cache guard, and puts staticPrefix before systemPrompt in Claude', async () => {
    assert.equal(deriveLabStepModel('gemini-4-hydrogen-high', 'low'), 'gemini-4-hydrogen-low');

    // Verify _runClaude orders staticPrefix before systemPrompt for prompt caching
    const capturedClaudeArgs = [];
    const router = new AiProviderRouter({ agyClient: null });
    router._spawnWithStdin = async ({ args, stdinText }) => {
      capturedClaudeArgs.push({ args, stdinText });
      return { stdout: JSON.stringify({ result: 'ok', usage: { input_tokens: 10, output_tokens: 5 }, session_id: 's-1' }), stderr: '' };
    };
    await router._runClaude({
      model: 'sonnet',
      staticPrefix: 'STATIC_CACHE_PREFIX',
      systemPrompt: 'ROLE_INSTRUCTIONS',
      prompt: 'TASK_BODY',
      workspaceDir: makeTempDir(),
      allowTools: false,
    });
    const sysIdx = capturedClaudeArgs[0].args.indexOf('--system-prompt');
    const sysVal = sysIdx >= 0 ? capturedClaudeArgs[0].args[sysIdx + 1] : '';
    const stPos = sysVal.indexOf('STATIC_CACHE_PREFIX');
    const rolePos = sysVal.indexOf('ROLE_INSTRUCTIONS');
    assert.ok(stPos >= 0 && rolePos > stPos, 'staticPrefix must precede systemPrompt in Claude');

    // Verify LabEngine merges QA into review panel + uses TTL/model-keyed _reviewResumeMap & _leadResumeMap
    const root = makeTempDir();
    const store = new LabStore(root);
    const calls = [];
    const talentPool = {
      getState: async () => ({
        activeEmployees: [
          { roleId: 'lead', name: 'Lead', isChairman: true, enabled: true, model: 'gemini-4-neon-high' },
          { roleId: 'qa', name: 'QA', enabled: true, model: 'gemini-4-hydrogen-medium' },
          { roleId: 'ml_arch', name: 'ML Arch', alias: '@ml_arch', isCustom: true, enabled: true, specialty: 'ML' },
          { roleId: 'gpu_sys', name: 'GPU Sys', alias: '@gpu_sys', isCustom: true, enabled: true, specialty: 'GPU' },
        ],
      }),
    };
    const engine = new LabEngine({
      agyClient: {
        runPrompt: async (args) => {
          calls.push(args);
          if (args.jsonSchema?.properties?.reviews) {
            return {
              text: '{}',
              conversationId: `conv-panel-${calls.length}`,
              parsedJson: {
                reviews: [
                  { roleId: 'qa', critique: 'QA strict check ok', blindSpots: 'none', improvements: 'verify seed' },
                  { roleId: 'ml_arch', critique: 'ML ok', blindSpots: 'none', improvements: 'tight' },
                  { roleId: 'gpu_sys', critique: 'GPU ok', blindSpots: 'none', improvements: 'align' },
                ],
              },
              metrics: { totalTokens: 100, durationMs: 50, cacheHitPct: args.resumeConversationId ? 82 : 0 },
            };
          }
          if (args.jsonSchema?.properties?.status) {
            return {
              text: '{}',
              conversationId: `conv-lead-${calls.length}`,
              parsedJson: { status: 'promising', verdict: 'Solid', spawnChildren: [] },
              metrics: { totalTokens: 80, durationMs: 40, cacheHitPct: args.resumeConversationId ? 80 : 0 },
            };
          }
          return { text: 'QA note', metrics: { totalTokens: 60, durationMs: 30, cacheHitPct: 0 } };
        },
      },
      labStore: store,
      talentPool,
    });

    const lab = store.createLab({
      title: 'Cache & Panel Lab',
      goal: 'Verify caching and unified QA+panel batching',
      codeEnabled: false,
      webResearchEnabled: false,
      cyclesPerBatch: 10,
    });
    for (let i = 1; i <= 7; i += 1) {
      const n = store.addNode(lab.id, { title: `Hyp ${i}`, hypothesis: `Test ${i}` });
      await engine._runNodeCycle(store.getLab(lab.id), n, new AbortController().signal);
    }

    // Unified review panel merges QA + custom specialists into 1 stateless call per cycle (no --resume O(N^2) bloat)
    const panelCalls = calls.filter((c) => c.jsonSchema?.properties?.reviews);
    assert.equal(panelCalls.length, 7);
    assert.equal(calls.filter((c) => !c.jsonSchema).length, 0, 'QA must be merged into homogeneous review panel');
    assert.equal(Boolean(panelCalls[0].resumeConversationId), false);
    assert.equal(Boolean(panelCalls[1].resumeConversationId), false, 'review panel stays stateless on shared staticPrefix');
    assert.equal(Boolean(panelCalls[6].resumeConversationId), false, 'review panel stays stateless without --resume');
    assert.ok(calls.some((c) => String(c.staticPrefix || '').includes('Цель: Verify caching and unified QA+panel batching')));

    // Lead reuses resumeConversationId inside compact window (LEAD_RESUME_WINDOW_USES = 3) and rotates cleanly
    const leadCalls = calls.filter((c) => c.jsonSchema?.properties?.status);
    assert.equal(leadCalls.length, 7);
    assert.equal(Boolean(leadCalls[0].resumeConversationId), false);
    assert.ok(leadCalls[1].resumeConversationId);
    assert.ok(leadCalls[2].resumeConversationId, 'lead stays warm within 3-call window');
    assert.equal(Boolean(leadCalls[3].resumeConversationId), false, 'lead rotates after 3 calls to prevent O(N^2) cachedTokens bloat');

    // Feed has separate per-specialist + QA entries despite unified panel call
    const feedRoles = new Set((store.getLab(lab.id).feed || []).map((f) => f.role));
    assert.ok(feedRoles.has('ml_arch') && feedRoles.has('gpu_sys') && feedRoles.has('qa'));

    // Pure TTL & cache-miss guard tests on resolveResumeCandidate / recordResumeSession
    assert.ok(REVIEW_RESUME_MAX_USES >= 6 && LEAD_RESUME_MAX_USES >= 10 && RESUME_TTL_MS === 1800000);
    const map = new Map();
    recordResumeSession(map, 'k1', { conversationId: 'c1', metrics: { inputTokens: 20000, cacheHitPct: 0 } }, null, { usedConvId: '', nowMs: 1000 });
    assert.equal(resolveResumeCandidate(map, 'k1', { maxUses: 10, maxCtxTokens: 120000, nowMs: 2000 }), 'c1');
    assert.equal(resolveResumeCandidate(map, 'k1', { maxUses: 10, maxCtxTokens: 120000, nowMs: 1000 + RESUME_TTL_MS + 1 }), '', 'TTL guard must expire old resume');
    // Auto-reset if resumed call got cacheHitPct < 15%
    recordResumeSession(map, 'k1', { conversationId: 'c1', metrics: { inputTokens: 25000, cacheHitPct: 5 } }, map.get('k1'), { usedConvId: 'c1', nowMs: 2000 });
    assert.equal(map.has('k1'), false, 'cache miss on --resume must reset session');
  });

  it('3. applies 3-tier gate on failed developer runs (skip reviewers on empty timeout)', async () => {
    assert.equal(classifyDevFailureForReview([], null), 'empty');
    assert.equal(
      classifyDevFailureForReview(['experiments/n-1/a.py'], { ok: false, output: 'SyntaxError: invalid syntax' }),
      'crash_no_metrics'
    );
    assert.equal(
      classifyDevFailureForReview(['experiments/n-1/a.py'], { ok: true, output: 'Ran 2 tests OK' }),
      'has_metrics'
    );
    assert.equal(
      classifyDevFailureForReview(['experiments/n-1/a.py'], { ok: false, output: 'val_bpb=1.02 acc=0.81 FAIL AssertionError' }),
      'has_metrics'
    );

    const root = makeTempDir();
    const store = new LabStore(root);
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const stepRoles = [];
    const engine = new LabEngine({
      agyClient: {
        runPrompt: async (args) => {
          stepRoles.push(args.allowTools ? 'developer' : args.jsonSchema ? 'lead' : 'reviewer');
          if (args.allowTools) throw new Error('Вызов Antigravity превысил таймаут 540000ms');
          if (args.jsonSchema) {
            return {
              text: '{}',
              parsedJson: { status: 'dead', verdict: 'Timed out empty', deadReason: 'Empty', spawnChildren: [] },
              metrics: { totalTokens: 50, durationMs: 20 },
            };
          }
          return { text: 'review', metrics: { totalTokens: 50, durationMs: 20 } };
        },
      },
      labStore: store,
      talentPool: {
        getState: async () => ({
          activeEmployees: [
            { roleId: 'lead', name: 'Lead', isChairman: true, enabled: true, model: 'gemini-4-neon-high' },
            { roleId: 'executor', name: 'Dev', enabled: true, model: 'gemini-4-hydrogen-high' },
            { roleId: 'qa', name: 'QA', enabled: true, model: 'gemini-4-hydrogen-medium' },
            { roleId: 'ml_arch', name: 'ML', isCustom: true, enabled: true, specialty: 'ML' },
          ],
        }),
      },
    });
    const lab = store.createLab({
      title: 'Empty Gate Lab',
      goal: 'Skip reviewers on empty dev timeout',
      worktreePath: wt,
      codeEnabled: true,
      webResearchEnabled: false,
    });
    const node = store.addNode(lab.id, { title: 'Empty Node', hypothesis: 'Will fail empty' });
    await engine._runNodeCycle(store.getLab(lab.id), node, new AbortController().signal);
    assert.deepEqual(stepRoles, ['developer', 'lead']);
    const leadCall = store.getLab(lab.id).feed.find((f) => f.role === 'lead');
    assert.ok(leadCall.modelId.includes('low'), 'lead uses low effort for fast-path empty timeout verdict');
  });

  it('4. inherits parent webBrief on deepen/close nodes and performs fuzzy 300-entry WebResearchService cache lookup', async () => {
    const nextCache = Array.from({ length: 120 }).reduce(
      (acc, _, i) => setCachedResearch(acc, `scientific::p::q-${i}`, { summary: `s${i}`, findings: [] }, 1000 + i),
      {}
    );
    assert.equal(Object.keys(nextCache).length, 120, 'default WebResearchService maxEntries expanded beyond 80');

    let agyCalls = 0;
    const svc = new WebResearchService({
      agyClient: {
        runPrompt: async () => {
          agyCalls += 1;
          return {
            text: '{}',
            parsedJson: { summary: 'BitNet 1.58 quantization Hadamard transform findings', findings: [{ title: 'Paper', insight: 'x2.4' }] },
            metrics: { totalTokens: 500, durationMs: 100 },
          };
        },
      },
    });
    svc.cache = {};
    svc._save = () => {};
    await svc.research({
      query: 'BitNet 1.58 quantization Hadamard transform Orthogonal rotation speedup',
      projectName: 'unit-test-proj',
      mode: 'scientific',
    });
    const fuzzyHit = await svc.research({
      query: 'Hadamard transform BitNet 1.58 quantization rotation speedup orthogonal',
      projectName: 'unit-test-proj',
      mode: 'scientific',
    });
    assert.equal(agyCalls, 1, 'fuzzy Jaccard cache match avoids duplicate web-search call');
    assert.equal(fuzzyHit.cached, true);

    // Check LabEngine inherits parent webBrief on deepen depth >= 2 without extra webSearch call
    const labRoot = makeTempDir();
    const labStore = new LabStore(labRoot);
    let webScoutCalls = 0;
    const labEngine = new LabEngine({
      agyClient: {
        runPrompt: async () => ({
          text: '{}',
          parsedJson: { status: 'promising', verdict: 'Inherited ok', spawnChildren: [] },
          metrics: { totalTokens: 25, durationMs: 10 },
        }),
      },
      labStore,
      webResearch: {
        research: async () => {
          webScoutCalls += 1;
          return { summary: 'Fresh search', findings: [] };
        },
      },
    });
    const inheritLab = labStore.createLab({
      title: 'WebInherit',
      goal: 'Inherit parent webBrief',
      codeEnabled: false,
      webResearchEnabled: true,
    });
    const d1 = labStore.addNode(inheritLab.id, { title: 'Depth 1 Parent', hypothesis: 'Parent hyp' });
    labStore.updateNode(inheritLab.id, d1.id, { webBrief: 'PARENT_WEB_BRIEF_FACT_42' });
    const d2 = labStore.addNode(inheritLab.id, {
      parentIds: [d1.id],
      title: 'Depth 2 Deepen',
      hypothesis: 'Refined follow-up',
      edgeKind: 'deepen',
    });
    const capturedPrompts = [];
    labEngine.agyClient.runPrompt = async (args) => {
      capturedPrompts.push(String(args.prompt || '') + ' ' + String(args.staticPrefix || ''));
      return {
        text: '{}',
        parsedJson: { status: 'promising', verdict: 'ok', spawnChildren: [] },
        metrics: { totalTokens: 20, durationMs: 10 },
      };
    };
    await labEngine._runNodeCycle(labStore.getLab(inheritLab.id), d2, new AbortController().signal);
    assert.equal(webScoutCalls, 0, 'deepen at depth >= 2 inherits parent webBrief instead of re-searching');
    assert.ok(capturedPrompts.some((p) => p.includes('PARENT_WEB_BRIEF_FACT_42')));
  });

  it('5, 6 & 7. filters __pycache__, passes parent files, scales developer effort by depth, uses low on JSON repair, and runs developer soft-cap', async () => {
    const root = makeTempDir();
    const store = new LabStore(root);
    const wt = path.join(root, 'wt');
    const expDir = path.join(wt, 'experiments', 'n-1-p');
    fs.mkdirSync(path.join(expDir, '__pycache__'), { recursive: true });
    fs.mkdirSync(path.join(expDir, '.pytest_cache'), { recursive: true });
    fs.writeFileSync(path.join(expDir, 'proto.py'), 'print(1)\n');
    fs.writeFileSync(path.join(expDir, '__pycache__', 'proto.cpython-311.pyc'), 'bin');
    fs.writeFileSync(path.join(expDir, '.pytest_cache', 'README.md'), 'cache');

    const engine = new LabEngine({
      agyClient: { runPrompt: async () => ({ text: '{}' }) },
      labStore: store,
    });
    const cleanFiles = engine._listNodeExperimentFiles(wt, 'n-1-p');
    assert.deepEqual(cleanFiles, ['experiments/n-1-p/proto.py']);

    // Check Auto-Rebranch runs on medium effort instead of high
    let rebranchModel = '';
    engine.agyClient.runPrompt = async (args) => {
      rebranchModel = args.model;
      return { text: '{}', parsedJson: { hypotheses: [] }, metrics: { totalTokens: 20, durationMs: 10 } };
    };
    const lab = store.createLab({
      title: 'Opt Lab',
      goal: 'Test effort routing',
      worktreePath: wt,
      codeEnabled: true,
      webResearchEnabled: false,
    });
    const n1 = store.addNode(lab.id, { title: 'Parent Node', hypothesis: 'Parent hyp' });
    store.updateNode(lab.id, n1.id, { status: 'promising', files: cleanFiles });
    await engine._runAutoRebranch(store.getLab(lab.id), new AbortController().signal);
    assert.ok(rebranchModel.includes('medium'));

    // Check child deepen prompt receives parent files & medium effort
    const child = store.addNode(lab.id, { parentIds: [n1.id], title: 'Child Deepen', hypothesis: 'Refine prototype', edgeKind: 'deepen' });
    const capturedDevArgs = [];
    engine._devSoftCapMaxRuns = 3;
    engine.agyClient.runPrompt = async (args) => {
      if (args.allowTools) {
        capturedDevArgs.push(args);
        // Simulate 4 repeated command runs after files already exist on disk
        const childExp = path.join(wt, 'experiments', child.id);
        fs.mkdirSync(childExp, { recursive: true });
        fs.writeFileSync(path.join(childExp, 'child.test.mjs'), 'import test from "node:test"; test("ok", () => {});\n');
        for (let step = 0; step < 5; step += 1) {
          if (args.signal?.aborted) {
            const e = new Error('soft-cap abort');
            e.name = 'AbortError';
            throw e;
          }
          args.onEvent?.({ kind: 'tool', text: 'Выполняет команду…' });
          await new Promise((r) => setTimeout(r, 10));
        }
        return { text: 'done' };
      }
      return { text: '{}', parsedJson: { status: 'promising', verdict: 'ok', spawnChildren: [] }, metrics: { totalTokens: 30, durationMs: 10 } };
    };
    await engine._runNodeCycle(store.getLab(lab.id), child, new AbortController().signal);
    assert.ok(capturedDevArgs[0].model.includes('medium'), 'developer scales to medium effort at depth >= 2 (v2 efficiency)');
    assert.ok(capturedDevArgs[0].prompt.includes('experiments/n-1-p/proto.py'), 'devPrompt includes parent files');
    assert.equal(store.getLab(lab.id).healthStats.devTimeouts, 1, 'external soft-cap triggers salvage path cleanly');
  });

  it('13. accumulates lab.telemetryTotals past 160 feed trim and enforces maxTokens budget in _runLoop', async () => {
    const root = makeTempDir();
    const store = new LabStore(root);
    const lab = store.createLab({
      title: 'Telemetry & Budget',
      goal: 'Enforce maxTokens past feed trim',
      codeEnabled: false,
      webResearchEnabled: false,
      cyclesPerBatch: 10,
    });
    for (let i = 0; i < 170; i += 1) {
      store.appendFeed(lab.id, { cycle: 1, role: 'lead', text: `msg ${i}`, tokens: 100, durationMs: 50 });
    }
    const afterFeed = store.getLab(lab.id);
    assert.equal(afterFeed.feed.length, 160);
    assert.equal(afterFeed.telemetryTotals.totalTokens, 17000, 'cumulative tokens survive 160-entry trim');
    assert.equal(afterFeed.telemetryTotals.neonCalls, 170);

    // Budget guard stops loop immediately when usedTokens >= maxTokens
    store.updateLab(lab.id, { budget: { maxTokens: 5000 } });
    store.addNode(lab.id, { title: 'Should Not Run', hypothesis: 'Stop by budget' });
    let agentRan = false;
    const engine = new LabEngine({
      agyClient: {
        runPrompt: async () => {
          agentRan = true;
          return { text: '{}' };
        },
      },
      labStore: store,
    });
    store.updateLab(lab.id, { status: 'running', targetCycles: 5 });
    await engine._runLoop(lab.id, new AbortController().signal);
    assert.equal(agentRan, false);
    assert.equal(store.getLab(lab.id).status, 'paused');
    assert.ok(store.getLab(lab.id).feed.some((f) => String(f.text || '').includes('лимиту бюджета')));
  });

  it('14. counts only shell commands in dev soft-cap, waits for test files, and never logs fake user abort', async () => {
    assert.equal(isLabShellCommandEvent({ kind: 'tool', text: 'Читает filler_guard.py' }), false);
    assert.equal(isLabShellCommandEvent({ kind: 'tool', text: 'Редактирует pipeline.py' }), false);
    assert.equal(isLabShellCommandEvent({ kind: 'tool', text: 'Ищет по коду: foo' }), false);
    assert.equal(isLabShellCommandEvent({ kind: 'tool', text: 'Выполняет команду…' }), true);
    assert.equal(isLabShellCommandEvent({ kind: 'tool', text: 'Запускает: pytest -q' }), true);

    assert.equal(isLabTestFile('experiments/n-1/foo.test.mjs'), true);
    assert.equal(isLabTestFile('experiments/n-1/test_bar.py'), true);
    assert.equal(isLabTestFile('experiments/n-1/bar_test.py'), true);
    assert.equal(isLabTestFile('experiments/n-1/filler_guard.py'), false);

    const root = makeTempDir();
    const store = new LabStore(root);
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });

    const engine = new LabEngine({
      agyClient: { runPrompt: async () => ({ text: '{}' }) },
      labStore: store,
    });
    assert.ok(engine._devSoftCapMaxRuns >= 25, 'default _devSoftCapMaxRuns should be >= 25');

    // Case 1: 10 non-shell reads/edits + 3 shell runs with ONLY proto.py (no test file) must NOT abort
    const lab1 = store.createLab({
      title: 'No False Abort',
      goal: 'Guard softCap against premature abort',
      worktreePath: wt,
      codeEnabled: true,
      webResearchEnabled: false,
    });
    const nodeNoTests = store.addNode(lab1.id, { title: 'Only source file', hypothesis: 'Should finish cleanly' });
    engine._devSoftCapMaxRuns = 3;
    let abortedNoTests = false;
    engine.agyClient.runPrompt = async (args) => {
      if (args.allowTools) {
        const expDir = path.join(wt, 'experiments', nodeNoTests.id);
        fs.mkdirSync(expDir, { recursive: true });
        fs.writeFileSync(path.join(expDir, 'proto.py'), 'def ok(): return 1\n');
        for (let i = 0; i < 10; i += 1) {
          args.onEvent?.({ kind: 'tool', text: i % 2 === 0 ? 'Читает proto.py' : 'Редактирует proto.py' });
        }
        for (let i = 0; i < 3; i += 1) {
          args.onEvent?.({ kind: 'tool', text: 'Выполняет команду…' });
        }
        abortedNoTests = Boolean(args.signal?.aborted);
        return { text: 'ИТОГИ ЗАМЕРОВ: OK', metrics: { totalTokens: 25, durationMs: 10 } };
      }
      return { text: '{}', parsedJson: { status: 'promising', verdict: 'ok', spawnChildren: [] }, metrics: { totalTokens: 20, durationMs: 10 } };
    };
    await engine._runNodeCycle(store.getLab(lab1.id), nodeNoTests, new AbortController().signal);
    assert.equal(abortedNoTests, false, 'non-shell tools and runs without test files must not trigger soft-cap');
    assert.equal(Number(store.getLab(lab1.id).healthStats?.devTimeouts || 0), 0);

    // Case 2: failing test file + 3 shell runs aborts cleanly with honest step-limit reason (no "остановлена пользователем")
    const lab2 = store.createLab({
      title: 'Honest Limit Message',
      goal: 'Report command limit rather than fake user abort',
      worktreePath: wt,
      codeEnabled: true,
      webResearchEnabled: false,
    });
    const nodeWithFailingTest = store.addNode(lab2.id, { title: 'Failing Test SoftCap', hypothesis: 'Check error text' });
    engine._devSoftCapMaxRuns = 3;
    engine.agyClient.runPrompt = async (args) => {
      if (args.allowTools) {
        const expDir = path.join(wt, 'experiments', nodeWithFailingTest.id);
        fs.mkdirSync(expDir, { recursive: true });
        fs.writeFileSync(path.join(expDir, 'failing.test.mjs'), 'import assert from "node:assert/strict"; import { test } from "node:test"; test("fail", () => assert.equal(1, 2));\n');
        for (let i = 0; i < 4; i += 1) {
          if (args.signal?.aborted) {
            const e = new Error('Итерация остановлена пользователем');
            e.name = 'AbortError';
            throw e;
          }
          args.onEvent?.({ kind: 'tool', text: 'Выполняет команду…' });
          await new Promise((r) => setTimeout(r, 5));
        }
        return { text: 'done' };
      }
      return { text: '{}', parsedJson: { status: 'dead', verdict: 'failed', spawnChildren: [] }, metrics: { totalTokens: 20, durationMs: 10 } };
    };
    await engine._runNodeCycle(store.getLab(lab2.id), nodeWithFailingTest, new AbortController().signal);
    const updatedNode = store.getLab(lab2.id).nodes.find((n) => n.id === nodeWithFailingTest.id);
    const execLog = String(updatedNode?.execLog || '');
    assert.ok(!execLog.includes('Итерация остановлена пользователем'), 'must never leak misleading user-abort text on soft-cap');
    assert.ok(execLog.includes('лимиту шагов команд'), 'must mention command step limit in devReport');
  });

  it('15. excludes .tmp/cache dirs and collects root experiment files before subdirectories in _listNodeExperimentFiles', () => {
    const root = makeTempDir();
    const store = new LabStore(root);
    const wt = path.join(root, 'wt');
    const expDir = path.join(wt, 'experiments', 'n-tmp-test');
    fs.mkdirSync(path.join(expDir, '.tmp', 'cache'), { recursive: true });
    fs.mkdirSync(path.join(expDir, 'assets'), { recursive: true });
    for (let i = 1; i <= 35; i += 1) {
      const idx = String(i).padStart(2, '0');
      fs.writeFileSync(path.join(expDir, '.tmp', 'cache', `seg_${idx}.mkv`), 'tmp');
      fs.writeFileSync(path.join(expDir, 'assets', `clip_${idx}.dat`), 'asset');
    }
    fs.writeFileSync(path.join(expDir, 'compiler.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(expDir, 'bench.test.mjs'), 'export const t = 1;\n');

    const engine = new LabEngine({
      agyClient: { runPrompt: async () => ({ text: '{}' }) },
      labStore: store,
    });
    const files = engine._listNodeExperimentFiles(wt, 'n-tmp-test');
    assert.ok(files.includes('experiments/n-tmp-test/compiler.mjs'), 'root source file must not be crowded out by subdirs');
    assert.ok(files.includes('experiments/n-tmp-test/bench.test.mjs'), 'root test file must be visible for salvage & softCap');
    assert.ok(!files.some((f) => f.includes('/.tmp/') || f.includes('/cache/')), '.tmp and cache artifacts must be ignored');
  });

  it('16. Wave1: batches seed brainstorm, deduplicates depth=1 webscout, passes multi-parent hybrid files, adds grace soft-cap & self-repair, fixes exportToAdr & self export', async () => {
    const root = makeTempDir();
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const store = new LabStore(root);

    // Grace-budget: with _devSoftCapMaxRuns = 12, creating test file at call 11 grants +8 grace runs (aborts at 19, not 12)
    const graceEngine = new LabEngine({ agyClient: { runPrompt: async () => ({ text: '{}' }) }, labStore: store });
    graceEngine._devSoftCapMaxRuns = 12;
    const graceLab = store.createLab({
      title: 'Grace SoftCap',
      goal: 'Grant grace runs after test file creation',
      worktreePath: wt,
      codeEnabled: true,
      webResearchEnabled: false,
    });
    const graceNode = store.addNode(graceLab.id, { title: 'Grace Node', hypothesis: 'Needs test + fix runs' });
    let abortedAtCall = 0;
    graceEngine.agyClient.runPrompt = async (args) => {
      if (args.allowTools) {
        for (let i = 1; i <= 22; i += 1) {
          if (i === 11) {
            const expDir = path.join(wt, 'experiments', graceNode.id);
            fs.mkdirSync(expDir, { recursive: true });
            fs.writeFileSync(path.join(expDir, 'bench_check.mjs'), 'console.log("ok");\n');
            fs.writeFileSync(path.join(expDir, 'unit.test.mjs'), 'import test from "node:test"; test("x", () => {});\n');
          }
          args.onEvent?.({ kind: 'tool', text: 'Выполняет команду…' });
          if (args.signal?.aborted) {
            abortedAtCall = i;
            const e = new Error('soft-cap');
            e.name = 'AbortError';
            throw e;
          }
        }
        return { text: 'done' };
      }
      return { text: '{}', parsedJson: { status: 'promising', verdict: 'ok', spawnChildren: [] }, metrics: { totalTokens: 20, durationMs: 5 } };
    };
    await graceEngine._runNodeCycle(store.getLab(graceLab.id), graceNode, new AbortController().signal);
    assert.equal(abortedAtCall, 19, 'grace budget must allow 8 runs after test file appeared at call 11');

    // isTechnicalSalvageError distinguishes syntax/import runtime faults from pure metric AssertionError
    assert.equal(isTechnicalSalvageError('Traceback...\nRuntimeError: Missing ._orig_mod keys in load_state_dict'), true);
    assert.equal(isTechnicalSalvageError('ModuleNotFoundError: No module named foo'), true);
    assert.equal(isTechnicalSalvageError('AssertionError: val_bpb 2.15 expected < 2.00'), false);

    // Hybrid node receives files from BOTH parents, and depth=1 skips duplicate webscout when maxWebSim >= 0.35
    let webCalls = 0;
    const devPromptsSeen = [];
    const hybEngine = new LabEngine({
      agyClient: {
        runPrompt: async (args) => {
          if (args.allowTools) {
            devPromptsSeen.push(args.prompt);
            return { text: 'ИТОГИ ЗАМЕРОВ\nOK', metrics: { totalTokens: 40, durationMs: 10, inputTokens: 30, cachedTokens: 20, outputTokens: 10 } };
          }
          return { text: '{}', parsedJson: { status: 'promising', verdict: 'Hybrid ok', spawnChildren: [] }, metrics: { totalTokens: 20, durationMs: 5 } };
        },
      },
      labStore: store,
      webResearch: {
        research: async () => {
          webCalls += 1;
          return { summary: 'Fresh search', findings: [] };
        },
      },
    });
    const hybLab = store.createLab({
      title: 'Hybrid & WebGate',
      goal: 'Test dual parents and depth=1 web gate',
      worktreePath: wt,
      codeEnabled: true,
      webResearchEnabled: true,
    });
    const p1 = store.addNode(hybLab.id, {
      parentIds: ['n-root'],
      title: 'Ternary EWGS gradient calibration BitNet',
      hypothesis: 'Clip STE gradient in ternary linear',
      status: 'promising',
      files: ['experiments/p1/ewgs.py'],
      webBrief: 'BRIEF_EWGS_P1',
    });
    const p2 = store.addNode(hybLab.id, {
      parentIds: ['n-root'],
      title: 'Hadamard orthogonal activation scaling',
      hypothesis: 'Apply Walsh-Hadamard transform before quantization',
      status: 'promising',
      files: ['experiments/p2/hadamard.py'],
      webBrief: 'BRIEF_HADAMARD_P2',
    });
    store.updateNode(hybLab.id, p1.id, { status: 'promising', files: ['experiments/p1/ewgs.py'], webBrief: 'BRIEF_EWGS_P1' });
    store.updateNode(hybLab.id, p2.id, { status: 'promising', files: ['experiments/p2/hadamard.py'], webBrief: 'BRIEF_HADAMARD_P2' });

    // Depth=1 retry similar to p1 must hit similarity gate without calling webResearch
    const d1Retry = store.addNode(hybLab.id, {
      parentIds: ['n-root'],
      title: 'H1b Ternary EWGS gradient calibration BitNet warmup',
      hypothesis: 'Clip STE gradient in ternary linear with schedule',
    });
    await hybEngine._runNodeCycle(store.getLab(hybLab.id), d1Retry, new AbortController().signal);
    assert.equal(webCalls, 0, 'depth=1 similar retry must respect maxWebSim >= 0.35');
    assert.equal(devPromptsSeen[0].includes('Цель: Test dual parents and depth=1 web gate'), false, 'devPrompt must not duplicate ctxBlock');

    // Hybrid inherits files from BOTH parents
    const hybChild = store.addNode(hybLab.id, {
      parentIds: [p1.id, p2.id],
      title: 'Hybrid EWGS + Hadamard',
      hypothesis: 'Combine both mechanisms',
    });
    await hybEngine._runNodeCycle(store.getLab(hybLab.id), hybChild, new AbortController().signal);
    assert.ok(devPromptsSeen[1].includes(`Файлы родительской ветки "${p1.title}" (${p1.id}): experiments/p1/ewgs.py`));
    assert.ok(devPromptsSeen[1].includes(`Файлы родительской ветки "${p2.title}" (${p2.id}): experiments/p2/hadamard.py`));

    // ContextMode self normalizes to sandbox and exportToAdr uses verdict/metrics
    const { ProjectStore } = await import('../src/project-store.mjs');
    const projectStore = new ProjectStore(root);
    const selfEngine = new LabEngine({
      agyClient: { abortAll: () => {} },
      labStore: store,
      projectStore,
      knowledgeStore: { patch: async () => ({ knowledge: { ok: true } }) },
    });
    const prevData = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = root;
    try {
      // Test exportToAdr in isolated temp repo (does not pollute Quorum/docs/decisions)
      const adrRepo = path.join(root, 'adr-proj-repo');
      fs.mkdirSync(path.join(adrRepo, '.git'), { recursive: true });
      const adrProj = projectStore.ensureProject({ repoPath: adrRepo, name: 'AdrProj' });
      const adrLab = store.createLab({
        title: 'ADR CleanLab',
        goal: 'Verify ADR fields',
        projectId: adrProj.id,
        projectName: adrProj.name,
        repoPath: adrRepo,
        worktreePath: wt,
        codeEnabled: false,
        webResearchEnabled: false,
      });
      const adrWin = store.addNode(adrLab.id, { parentIds: ['n-root'], title: 'Unified Panel', hypothesis: 'Merge QA' });
      store.updateNode(adrLab.id, adrWin.id, { status: 'winner', verdict: 'REAL_VERDICT_WIN', metrics: [{ label: 'Cache', value: '82%' }] });
      const adr = await selfEngine.exportToAdr(adrLab.id, { nodeId: adrWin.id });
      const adrText = fs.readFileSync(adr.fullPath, 'utf8');
      assert.ok(adrText.includes('REAL_VERDICT_WIN'), 'exportToAdr must include real verdict instead of undefined resultSummary');
      assert.equal(adrText.includes('оценка 0'), false, 'exportToAdr must not emit hardcoded "оценка 0"');

      // Any legacy 'self' contextMode cleanly normalizes to 'sandbox' and exports cleanly without Protected Core
      const selfLab = await selfEngine.createLab({
        title: 'Sandbox Legacy Self',
        goal: 'Speed up panel',
        contextMode: 'self',
        codeEnabled: false,
        webResearchEnabled: false,
      });
      assert.equal(selfLab.contextMode, 'sandbox');
      const win = store.addNode(selfLab.id, { parentIds: ['n-root'], title: 'Sandbox Panel', hypothesis: 'Merge QA' });
      store.updateNode(selfLab.id, win.id, { status: 'winner', verdict: 'SANDBOX_WIN' });
      const sw = await selfEngine.exportToSwarm(selfLab.id, win.id);
      assert.ok(sw.sessionId);
      const sess = store.getLab(sw.sessionId);
      assert.equal(sess.runType, 'research');
      assert.ok(sess.goal.includes('SANDBOX_WIN'));
      const docs = await selfEngine.exportToDocs(adrLab.id);
      assert.equal(docs.ok, true);
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
    }
  });

  it('17. Wave2 pp.6,7,9: collects envProfile, parses QUORUM_METRICS & metrics.json, maintains lab.memory, applies UCB anti-burn, fast-fail gate, and GPU concurrency clamp', async () => {
    const root = makeTempDir();
    const expDir = path.join(root, 'wt', 'experiments', 'n-1');
    fs.mkdirSync(expDir, { recursive: true });

    // p.6 envProfile
    const envProfile = await collectLabEnvProfile(path.join(root, 'wt'), root);
    assert.ok(envProfile.nodeVersion.startsWith('v'));
    assert.ok(formatEnvProfileForPrompt(envProfile).includes('Node'));

    // p.7 schema & verified metrics (QUORUM_METRICS stdout + metrics.json + NaN hardLimit)
    const schema = deriveLabMetricSchema('val_loss <= 1.2, latency < 50ms, nan = 0');
    assert.ok(schema.some((m) => m.key.includes('val_loss') && m.direction === 'min'));
    const fromStdout = extractVerifiedNodeMetrics(
      expDir,
      'Training...\nQUORUM_METRICS: {"val_loss": 1.10, "latency": 42, "nan": 0}\nDone',
      schema,
      { val_loss: 1.30, latency: 60 }
    );
    assert.equal(fromStdout.verified, true);
    assert.equal(fromStdout.source, 'stdout');
    assert.equal(fromStdout.hardLimitViolated, false);
    assert.equal(fromStdout.beatsBaselineCount, 2);

    fs.writeFileSync(path.join(expDir, 'metrics.json'), JSON.stringify({ val_loss: 1.50, latency: 80, nan: 2 }));
    const fromFile = extractVerifiedNodeMetrics(expDir, '', schema, { val_loss: 1.30, latency: 60 });
    assert.equal(fromFile.verified, true);
    assert.equal(fromFile.source, 'file');
    assert.equal(fromFile.hardLimitViolated, true);
    assert.equal(fromFile.beatsBaselineCount, 0);
    assert.equal(fromFile.worseThanBaselineCount, 2);
    const nanWithoutSchema = extractVerifiedNodeMetrics(expDir, 'QUORUM_METRICS: {"nan": 3}', [], null);
    assert.equal(nanWithoutSchema.hardLimitViolated, true, 'NaN > 0 invariant applies even without explicit metricSchema');

    // p.9 Fast-Fail Gate
    assert.equal(shouldFastFailReview(fromFile, 'full'), true, 'hardLimit violation must trigger fast-fail skipping specialist panel');
    assert.equal(
      shouldFastFailReview({ hardLimitViolated: true, beatsBaselineCount: 2, worseThanBaselineCount: 0 }, 'full'),
      true,
      'hardLimit violation triggers fast-fail even when other metrics improve'
    );
    assert.equal(shouldFastFailReview(fromStdout, 'full'), false);

    // p.9 lab.memory bootstrap + merge + prompt formatting
    let mem = bootstrapLabMemory({
      envProfile: { hasGpu: true, gpuName: 'RTX 2080', torchCompileHint: 'avoid max_autotune' },
      nodes: [
        { id: 'n-1', status: 'dead', title: 'SO(n) continuous', deadReason: 'S5_OOD96 capped at 0.21' },
        { id: 'n-2', status: 'winner', title: 'Discrete Permuter', verdict: 'Hits 0.99 OOD', files: ['experiments/n-2/perm.py'] },
      ],
    });
    mem = mergeLabMemory(mem, { addBarriers: ['Continuous SO(n) <= 0.23'], addEnvQuirks: ['init_scale=64 for fp16'] });
    const memPrompt = formatLabMemoryForPrompt(mem);
    assert.match(memPrompt, /S5_OOD96|Continuous SO\(n\)/);
    assert.match(memPrompt, /Discrete Permuter/);
    assert.match(memPrompt, /init_scale=64/);

    // p.9 UCB anti-burn in selectNextLabNode: branch with >=3 dead siblings yields to healthy branch at same priority
    const ucbTree = {
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
        { id: 'n-burnt-p', status: 'promising', depth: 1, parentIds: ['n-root'] },
        { id: 'n-d1', status: 'dead', depth: 2, parentIds: ['n-burnt-p'] },
        { id: 'n-d2', status: 'dead', depth: 2, parentIds: ['n-burnt-p'] },
        { id: 'n-d3', status: 'dead', depth: 2, parentIds: ['n-burnt-p'] },
        { id: 'n-healthy-p', status: 'promising', depth: 1, parentIds: ['n-root'] },
        { id: 'n-q-burnt', status: 'queued', depth: 2, parentIds: ['n-burnt-p'], priority: 'normal', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'n-q-healthy', status: 'queued', depth: 2, parentIds: ['n-healthy-p'], priority: 'normal', createdAt: '2026-01-01T00:05:00Z' },
      ],
    };
    assert.equal(selectNextLabNode(ucbTree).id, 'n-q-healthy', 'UCB anti-burn must deprioritize sibling under >=3 dead siblings');

    // p.9 strict single-thread concurrency normalization
    assert.equal(resolveEffectiveLabConcurrency({ concurrency: 2, goal: 'CPU benchmark', envProfile: { hasGpu: false } }), 1);
    assert.equal(resolveEffectiveLabConcurrency({ concurrency: 2, goal: 'GPU BitNet CUDA', envProfile: { hasGpu: true } }), 1);
  });

  it('18. Wave3 p.10b: tournament crossover, multi-winner consolidation, safe artifact package export & leaderboard sorting', async () => {
    const root = makeTempDir();
    const prevData = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = root;
    try {
    const store = new LabStore(root);
    const { ProjectStore } = await import('../src/project-store.mjs');
    const projectStore = new ProjectStore(root);

    // selectTournamentCrossoverPair: requires cycles % 6 === 0, prefers distinct families, prevents duplicates
    assert.equal(
      selectTournamentCrossoverPair({
        completedCycles: 5,
        nodes: [
          { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
          { id: 'n-a', status: 'winner', depth: 1, parentIds: ['n-root'] },
          { id: 'n-b', status: 'promising', depth: 1, parentIds: ['n-root'] },
        ],
      }),
      null
    );

    const tcLab = {
      completedCycles: 6,
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
        { id: 'n-fam1', status: 'promising', depth: 1, parentIds: ['n-root'] },
        { id: 'n-fam2', status: 'promising', depth: 1, parentIds: ['n-root'] },
        { id: 'n-a', status: 'winner', depth: 2, parentIds: ['n-fam1'], verifiedMetrics: { verified: true, beatsBaselineCount: 2 } },
        { id: 'n-b', status: 'promising', depth: 2, parentIds: ['n-fam2'], verifiedMetrics: { verified: true, beatsBaselineCount: 1 } },
        { id: 'n-c', status: 'winner', depth: 2, parentIds: ['n-fam1'], verifiedMetrics: { verified: false, beatsBaselineCount: 0 } },
      ],
    };
    const picked = selectTournamentCrossoverPair(tcLab);
    assert.ok(picked, 'must pick a crossover pair at cycle 6');
    const pickedIds = new Set([picked.parentA.id, picked.parentB.id]);
    assert.ok(pickedIds.has('n-a') && pickedIds.has('n-b'), 'must prefer distinct root families');

    // Existing hybrid of [n-a, n-b] must prevent re-creating same pair
    const withExistingHybrid = {
      ...tcLab,
      nodes: [
        ...tcLab.nodes,
        { id: 'n-h1', status: 'queued', depth: 3, parentIds: ['n-b', 'n-a'], edgeKind: 'hybrid' },
      ],
    };
    const picked2 = selectTournamentCrossoverPair(withExistingHybrid);
    assert.ok(!picked2 || !(new Set([picked2.parentA.id, picked2.parentB.id]).has('n-a') && new Set([picked2.parentA.id, picked2.parentB.id]).has('n-b')));

    // consolidateMultiWinners marks earlier winner ancestor superseded in multi mode
    const multiLab = {
      goalMode: 'multi',
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
        { id: 'n-w1', status: 'winner', depth: 1, parentIds: ['n-root'] },
        { id: 'n-w2', status: 'winner', depth: 2, parentIds: ['n-w1'] },
        { id: 'n-ind', status: 'winner', depth: 1, parentIds: ['n-root'] },
      ],
    };
    const sup = consolidateMultiWinners(multiLab);
    assert.deepEqual(sup, [{ nodeId: 'n-w1', supersededBy: 'n-w2' }]);
    assert.deepEqual(consolidateMultiWinners({ ...multiLab, goalMode: 'single' }), []);

    // createCrossoverNode validation + package export copyLabArtifactsToTarget + exportToSwarm (>4 nodes)
    const wt = path.join(root, 'lab-wt');
    const targetRepo = path.join(root, 'target-repo');
    fs.mkdirSync(path.join(targetRepo, '.git'), { recursive: true });
    const proj = projectStore.ensureProject({ repoPath: targetRepo, name: 'TargetRepo' });
    const nodeIdsForExport = [];
    for (let i = 1; i <= 6; i += 1) {
      const nid = `n-${i}`;
      nodeIdsForExport.push(nid);
      const expDir = path.join(wt, 'experiments', nid);
      fs.mkdirSync(expDir, { recursive: true });
      fs.writeFileSync(path.join(expDir, `proto_${i}.py`), `def solve_${i}():\n    return ${i}\n`);
      fs.writeFileSync(path.join(expDir, `test_proto_${i}.py`), `import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(True)\n`);
      fs.writeFileSync(path.join(expDir, 'metrics.json'), JSON.stringify({ score: 80 + i }));
    }

    const pkgLab = store.createLab({
      title: 'Package Export Lab',
      goal: 'score >= 85',
      contextMode: 'project',
      goalMode: 'multi',
      projectId: proj.id,
      projectName: proj.name,
      repoPath: targetRepo,
      worktreePath: wt,
      codeEnabled: true,
      webResearchEnabled: false,
      concurrency: 2,
    });
    assert.equal(pkgLab.concurrency, 1);

    const eng = new LabEngine({ agyClient: { abortAll: () => {} }, labStore: store, projectStore });
    const liveNodes = [];
    for (const nid of nodeIdsForExport) {
      const added = store.addNode(pkgLab.id, { parentIds: ['n-root'], title: `Branch ${nid}`, hypothesis: `H ${nid}` });
      // Ensure experiment directory exists under actual node id as well
      const realExp = path.join(wt, 'experiments', added.id);
      fs.mkdirSync(realExp, { recursive: true });
      fs.writeFileSync(path.join(realExp, 'proto.py'), `# ${added.id}\ndef run(): return 1\n`);
      fs.writeFileSync(path.join(realExp, 'metrics.json'), JSON.stringify({ score: 90 }));
      store.updateNode(pkgLab.id, added.id, {
        status: nid === 'n-6' ? 'dead' : nid === 'n-1' ? 'winner' : 'promising',
        verdict: `VERDICT_${added.id}`,
        files: [`experiments/${added.id}/proto.py`, '../../etc/passwd'],
      });
      liveNodes.push(added.id);
    }

    // Traversal must be rejected by copyLabArtifactsToTarget
    const exportedSelection = liveNodes.slice(0, 5).map((id) => store.getLab(pkgLab.id).nodes.find((n) => n.id === id));
    exportedSelection[0].files = [`experiments/${exportedSelection[0].id}/proto.py`, '../../etc/passwd'];
    const copyRes = copyLabArtifactsToTarget(store.getLab(pkgLab.id), exportedSelection, targetRepo);
    assert.ok(copyRes.copiedFiles.length >= 5);
    assert.equal(copyRes.copiedFiles.some((f) => f.sourceRel.includes('etc/passwd')), false);
    assert.ok(fs.existsSync(path.join(targetRepo, copyRes.manifestRel)));

    // createCrossoverNode rejects dead parents and accepts alive validated parents
    const deadNodeId = liveNodes[5];
    assert.throws(() => eng.createCrossoverNode(pkgLab.id, liveNodes[0], deadNodeId), /проверенные живые узлы|dead/i);
    const crossRes = eng.createCrossoverNode(pkgLab.id, liveNodes[0], liveNodes[1]);
    assert.equal(crossRes.node.edgeKind, 'hybrid');
    assert.deepEqual(crossRes.node.parentIds, [liveNodes[0], liveNodes[1]]);

    // exportToSwarm copies package artifacts to centralized storage and lifts 4-node digest limit
    const swRes = await eng.exportToSwarm(pkgLab.id, '', { nodeIds: liveNodes.slice(0, 5) });
    assert.ok(swRes.prompt.includes('MANIFEST.json'));
    assert.ok(swRes.prompt.includes('lab-imports/'));
    assert.equal(swRes.prompt.includes('.quorum/lab-imports/'), false, 'prompt must not reference nonexistent .quorum/lab-imports in repo worktree');
    assert.ok(swRes.prompt.includes(`experiments/${liveNodes[4]}/proto.py`), 'digest must include 5th selected node');

    // buildLabLeaderboardRows & formatLabHealthPill (backwards-compat + ranking + cache denom + RU prose filtering)
    assert.equal(formatLabHealthPill({}), '');
    const hPill = formatLabHealthPill({
      healthStats: { devTimeouts: 2, salvagePasses: 3, salvageFails: 1 },
      telemetryTotals: { inputTokens: 400, cachedTokens: 600, totalTokens: 500 },
    });
    assert.match(hPill, /TO:\s*2/);
    assert.match(hPill, /3\/1/);
    assert.match(hPill, /60%/);

    const livePill = formatLabHealthPill({
      telemetryTotals: { inputTokens: 608132, cachedTokens: 4784899, totalTokens: 4184446 },
    });
    assert.match(livePill, /89%/);
    assert.doesNotMatch(livePill, /100%/);

    const ruSchema = deriveLabMetricSchema(
      'Разрыв dev-hidden строго < 15 п.п., VRAM <= 2 GB, время прогона <= 60s, задач = 30 dev, точность >= 85%, nan = 0'
    );
    const ruKeys = ruSchema.map((s) => s.key);
    assert.ok(ruKeys.includes('dev_hidden'));
    assert.ok(ruKeys.includes('vram'));
    assert.ok(ruKeys.includes('точность'));
    assert.ok(ruKeys.includes('nan'));
    assert.equal(ruKeys.includes('строго'), false);
    assert.equal(ruKeys.includes('прогона'), false);
    assert.equal(ruKeys.includes('задач'), false);

    const staleLb = buildLabLeaderboardRows({
      metricSchema: [
        { key: 'прогона', label: 'прогона', direction: 'min' },
        { key: 'задач', label: 'задач', direction: 'max' },
        { key: 'строго', label: 'строго', direction: 'min' },
      ],
      nodes: [
        {
          id: 'n-x',
          status: 'winner',
          title: 'Winner X',
          verifiedMetrics: {
            verified: true,
            items: [
              { key: 'hidden_acc', label: 'hidden_acc', value: '0.82', numValue: 0.82 },
              { key: 'dev_acc', label: 'dev_acc', value: '0.85', numValue: 0.85 },
            ],
          },
        },
      ],
    });
    const staleColKeys = staleLb.columns.map((c) => c.key);
    assert.ok(staleColKeys.includes('hidden_acc'));
    assert.ok(staleColKeys.includes('dev_acc'));
    assert.equal(staleColKeys.includes('прогона'), false);
    assert.equal(staleColKeys.includes('задач'), false);
    assert.equal(staleColKeys.includes('строго'), false);

    const lb = buildLabLeaderboardRows({
      metricSchema: [{ key: 'score', label: 'Score', direction: 'max', unit: '' }],
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, title: 'Root' },
        { id: 'n-sup', status: 'winner', supersededBy: 'n-act', title: 'Superseded Winner', verifiedMetrics: { verified: true, beatsBaselineCount: 3, items: [{ key: 'score', label: 'Score', value: '95', numValue: 95 }] } },
        { id: 'n-prom-unver', status: 'promising', title: 'Promising Unverified', metrics: [{ label: 'Score', value: '99' }] },
        { id: 'n-prom-ver', status: 'promising', title: 'Promising Verified', verifiedMetrics: { verified: true, beatsBaselineCount: 0, items: [{ key: 'score', label: 'Score', value: '88', numValue: 88 }] } },
        { id: 'n-act', status: 'winner', title: 'Active Winner', verifiedMetrics: { verified: true, beatsBaselineCount: 2, items: [{ key: 'score', label: 'Score', value: '97', numValue: 97 }] } },
      ],
    });
    assert.deepEqual(
      lb.rows.map((r) => r.nodeId),
      ['n-act', 'n-sup', 'n-prom-ver', 'n-prom-unver']
    );
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
    }
  });

  it('20. Multi-branch metrics.json extraction, hardware dev timeouts, and salvage with metrics.json', async () => {
    const root = makeTempDir('quorum-multibranch-');
    const expDirSummary = path.join(root, 'wt', 'experiments', 'n-36');
    fs.mkdirSync(expDirSummary, { recursive: true });

    // Case A: >45 keys + nested summary (like n-36-a08e)
    const multiSummaryJson = {
      T6_base_val_ppl_mean: 74.4,
      T6_base_val_ppl_std: 0.35,
      T6_base_wc_val_ppl_mean: 74.4,
      T6_base_wc_val_ppl_std: 0.35,
      T6_base_tok_ppl_delta_pct: 0.0,
      T6_base_wc_ppl_delta_pct: 0.0,
      T6_base_tok_per_sec_mean: 36781.1,
      T6_base_speedup_pct: 0.0,
      T6_base_elapsed_s_mean: 50.1215,
      T6_base_wc_steps_mean: 900.0,
      T6_base_peak_vram_mb_mean: 1094.0,
      T6_base_infer_bb_mb: 10.551,
      T6_base_bb_compress_x: 1.0,
      T6_base_copy_recall_mean: 0.2656,
      T6_base_abstain_gap_mean: 1.249,
      BitNet_Triton_Flash_6L_val_ppl_mean: 67.905,
      BitNet_Triton_Flash_6L_val_ppl_std: 0.975,
      BitNet_Triton_Flash_6L_wc_val_ppl_mean: 70.99,
      BitNet_Triton_Flash_6L_tok_ppl_delta_pct: -8.73,
      BitNet_Triton_Flash_6L_wc_ppl_delta_pct: -4.58,
      BitNet_Triton_Flash_6L_tok_per_sec_mean: 35132.95,
      BitNet_Triton_Flash_6L_speedup_pct: -4.48,
      BitNet_Triton_Flash_6L_infer_bb_mb: 1.091,
      BitNet_Triton_Flash_6L_bb_compress_x: 9.67,
      BitNet_Triton_Flash_6L_copy_recall_mean: 0.2422,
      BitNet_Triton_Flash_6L_abstain_gap_mean: 1.2593,
      Gstack_3to6_BitNet_Triton_Flash_val_ppl_mean: 65.47,
      Gstack_3to6_BitNet_Triton_Flash_val_ppl_std: 0.0,
      Gstack_3to6_BitNet_Triton_Flash_wc_val_ppl_mean: 62.47,
      Gstack_3to6_BitNet_Triton_Flash_tok_ppl_delta_pct: -12.0,
      Gstack_3to6_BitNet_Triton_Flash_wc_ppl_delta_pct: -16.03,
      Gstack_3to6_BitNet_Triton_Flash_tok_per_sec_mean: 40317.0,
      Gstack_3to6_BitNet_Triton_Flash_speedup_pct: 9.61,
      Gstack_3to6_BitNet_Triton_Flash_infer_bb_mb: 1.091,
      Gstack_3to6_BitNet_Triton_Flash_bb_compress_x: 9.67,
      Gstack_3to6_BitNet_Triton_Flash_copy_recall_mean: 0.2344,
      Gstack_3to6_BitNet_Triton_Flash_abstain_gap_mean: 1.4217,
      Hybrid_tok_ppl_vs_BitNet_pct: -3.59,
      Hybrid_wc_ppl_vs_BitNet_pct: -12.0,
      steps: 900,
      seeds: [42, 137],
      summary: {
        T6_base: { val_ppl_mean: 74.4, wc_val_ppl_mean: 74.4, tok_per_sec_mean: 36781.1, infer_bb_mb: 10.551, n_seeds: 2 },
        BitNet_Triton_Flash_6L: { val_ppl_mean: 67.905, wc_val_ppl_mean: 70.99, tok_per_sec_mean: 35132.95, infer_bb_mb: 1.091, bb_compress_x: 9.67, n_seeds: 2 },
        Gstack_3to6_BitNet_Triton_Flash: { val_ppl_mean: 65.47, wc_val_ppl_mean: 62.47, tok_per_sec_mean: 40317.0, speedup_pct: 9.61, infer_bb_mb: 1.091, bb_compress_x: 9.67, n_seeds: 1 },
      },
    };
    fs.writeFileSync(path.join(expDirSummary, 'metrics.json'), JSON.stringify(multiSummaryJson));
    const parsedA = extractVerifiedNodeMetrics(expDirSummary, '', [], null);
    assert.equal(parsedA.verified, true);
    assert.equal(parsedA.branchSummary.length, 3);
    assert.ok(parsedA.items.some((it) => it.key.includes('gstack_3to6_bitnet_triton_flash')));
    const blockA = formatVerifiedMetricsBlock(parsedA);
    assert.match(blockA, /T6_base/);
    assert.match(blockA, /BitNet_Triton_Flash_6L/);
    assert.match(blockA, /Gstack_3to6_BitNet_Triton_Flash/);
    assert.match(blockA, /65\.47/);
    assert.match(blockA, /67\.905/);
    assert.match(blockA, /74\.4/);
    assert.match(blockA, /steps=900/);
    assert.match(blockA, /seeds=\[42,\s*137\]/);

    // Case B: flat JSON with 5 branches and no summary + NaN at the very end
    const expDirFlat = path.join(root, 'wt', 'experiments', 'n-24');
    fs.mkdirSync(expDirFlat, { recursive: true });
    const flatBranches = [
      'T6_base',
      'BitNet_b158',
      'ALBERT_e64_FWHT_INT4_cp32',
      'ALBERT_e128_FWHT_INT4_cp32',
      'ALBERT_e128_FWHT_INT4_cp64',
    ];
    const flatJson = {};
    flatBranches.forEach((b, idx) => {
      flatJson[`${b}_val_loss_mean`] = 5.3 + idx * 0.05;
      flatJson[`${b}_val_ppl_mean`] = 195 + idx * 7;
      flatJson[`${b}_val_ppl_std`] = 1.2;
      flatJson[`${b}_total_mb`] = Number((26.6 / (idx + 1)).toFixed(3));
      flatJson[`${b}_compress_x`] = idx + 1;
      flatJson[`${b}_copy_recall_mean`] = Number((0.07 + idx * 0.02).toFixed(4));
      flatJson[`${b}_abstain_gap_mean`] = 1.5;
      flatJson[`${b}_tok_per_sec_mean`] = 34000 + idx * 1000;
    });
    flatJson.nan = 2;
    fs.writeFileSync(path.join(expDirFlat, 'metrics.json'), JSON.stringify(flatJson));
    const parsedB = extractVerifiedNodeMetrics(expDirFlat, '', [], null);
    assert.equal(parsedB.verified, true);
    assert.equal(parsedB.branchSummary.length, 5);
    assert.equal(parsedB.hardLimitViolated, true, 'NaN > 0 at tail of big JSON must trigger hardLimitViolated');
    assert.ok(parsedB.items.some((it) => it.key.includes('albert_e64_fwht_int4_cp32')));
    assert.ok(parsedB.items.some((it) => it.key.includes('albert_e128_fwht_int4_cp64')));
    const blockB = formatVerifiedMetricsBlock(parsedB);
    assert.match(blockB, /ALBERT_e64_FWHT_INT4_cp32/);
    assert.match(blockB, /ALBERT_e128_FWHT_INT4_cp64/);
    assert.match(blockB, /НАРУШЕНИЕ HARD LIMIT/);

    // Case C: resolveLabDevTimeouts for GPU/hardware vs CPU vs explicit config overrides
    const gpuLab = {
      title: 'BitNet b1.58 + G_stack 3->6',
      goal: 'RTX 2080 SUPER CUDA benchmark',
      envProfile: { hasGpu: true },
    };
    const gpuTo = resolveLabDevTimeouts(gpuLab, {}, { cpuOnly: false });
    assert.equal(gpuTo.isHeavyHardwareLab, true);
    assert.equal(gpuTo.devTimeoutMs, 3600000);
    assert.equal(gpuTo.devStallTimeoutMs, gpuTo.devTimeoutMs);
    assert.equal(gpuTo.salvageTimeoutMs, 600000);

    const perLabTo = resolveLabDevTimeouts(
      { ...gpuLab, devTimeoutMs: 5400000, salvageTimeoutMs: 900000 },
      {},
      { cpuOnly: false }
    );
    assert.equal(perLabTo.devTimeoutMs, 5400000);
    assert.equal(perLabTo.salvageTimeoutMs, 900000);

    const cpuTo = resolveLabDevTimeouts({ title: 'Pure JS logic', goal: 'Unit check', envProfile: { hasGpu: false } }, {}, { cpuOnly: true });
    assert.equal(cpuTo.isHeavyHardwareLab, false);
    assert.equal(cpuTo.devTimeoutMs, 720000);
    assert.ok(cpuTo.devStallTimeoutMs < cpuTo.devTimeoutMs);
    assert.equal(cpuTo.salvageTimeoutMs, 90000);

    const overrideTo = resolveLabDevTimeouts(
      gpuLab,
      { labDevTimeoutMs: 7200000, labDevStallTimeoutMs: 3600000, labSalvageTimeoutMs: 600000 },
      { cpuOnly: false }
    );
    assert.equal(overrideTo.devTimeoutMs, 7200000);
    assert.equal(overrideTo.devStallTimeoutMs, 3600000);
    assert.equal(overrideTo.salvageTimeoutMs, 600000);

    const defaultEngine = new LabEngine({ agyClient: { run: async () => ({ text: '' }) }, labStore: new LabStore(path.join(root, 'eng-data')) });
    assert.ok(defaultEngine._devSoftCapMaxRuns >= 30 && defaultEngine._devSoftCapMaxRuns <= 45, 'default _devSoftCapMaxRuns should match compact v2 cap (~35)');

    // Case D: LabEngine timeout salvage preserves full metrics.json summary even if no unit test ran
    const dataDir = path.join(root, 'data');
    const repoDir = path.join(root, 'repo');
    const wtDir = path.join(root, 'worktree');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    const store = new LabStore(dataDir);
    const lab = store.createLab({
      title: 'GPU BitNet Lab',
      goal: 'val_ppl <= 70',
      contextMode: 'project',
      repoPath: repoDir,
      worktreePath: wtDir,
      codeEnabled: true,
      webResearchEnabled: false,
      envProfile: { hasGpu: true },
    });
    const gpuNode = store.addNode(lab.id, {
      title: 'G_stack + BitNet',
      hypothesis: 'Better val_ppl',
    });
    const nodeExpDir = path.join(wtDir, 'experiments', gpuNode.id);
    fs.mkdirSync(nodeExpDir, { recursive: true });
    fs.writeFileSync(path.join(nodeExpDir, 'metrics.json'), JSON.stringify(multiSummaryJson));

    let qaPromptSeen = '';
    let leadPromptSeen = '';
    let devTimeoutSeen = 0;
    let devStallSeen = 0;
    const fakeAgy = {
      async runPrompt(args) {
        if (args.allowTools) {
          devTimeoutSeen = args.timeoutMs;
          devStallSeen = args.stallTimeoutMs;
          throw new Error('Вызов Antigravity превысил таймаут 1800000ms');
        }
        if (/QA\/Скептик/i.test(args.systemPrompt || '')) {
          qaPromptSeen = args.prompt || '';
          return { text: 'QA проверил все 3 ветки из metrics.json.', metrics: { totalTokens: 100 } };
        }
        if (args.jsonSchema) {
          leadPromptSeen = args.prompt || '';
          return {
            text: JSON.stringify({
              status: 'winner',
              verdict: 'Gstack_3to6_BitNet_Triton_Flash побеждает по metrics.json',
              metrics: [{ label: 'val_ppl', value: '65.47' }],
              spawnChildren: [],
            }),
            parsedJson: {
              status: 'winner',
              verdict: 'Gstack_3to6_BitNet_Triton_Flash побеждает по metrics.json',
              metrics: [{ label: 'val_ppl', value: '65.47' }],
              spawnChildren: [],
            },
            metrics: { totalTokens: 120 },
          };
        }
        return { text: 'ok', metrics: { totalTokens: 50 } };
      },
    };
    const engine = new LabEngine({
      labStore: store,
      agyClient: fakeAgy,
      webResearch: { search: async () => ({ text: '', cached: false }) },
      talentPool: {
        getState: async () => ({
          activeEmployees: [
            { roleId: 'lead', name: 'Lead', isChairman: true, enabled: true, model: 'gemini-4-neon-high' },
            { roleId: 'executor', name: 'Dev', enabled: true, model: 'gemini-4-hydrogen-high' },
            { roleId: 'qa', name: 'QA', enabled: true, model: 'gemini-4-hydrogen-medium' },
          ],
        }),
      },
    });
    await engine._runNodeCycle(store.getLab(lab.id), gpuNode, new AbortController().signal);
    assert.ok(devTimeoutSeen >= 1800000, 'GPU lab dev step must pass >=1800s timeout');
    assert.equal(devStallSeen, devTimeoutSeen, 'GPU lab dev step must disable premature stall kill');
    assert.match(qaPromptSeen, /Gstack_3to6_BitNet_Triton_Flash/, 'QA must receive all branches from metrics.json after timeout');
    assert.match(leadPromptSeen, /65\.47/, 'Lead must receive metrics.json branch numbers after timeout');
    assert.equal(store.getLab(lab.id).nodes.find((n) => n.id === gpuNode.id).status, 'winner');
  });
});
