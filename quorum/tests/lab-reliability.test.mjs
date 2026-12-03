import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  LabEngine,
  compactLabLineage,
  execWithProcessGroupKill,
  formatSpecialistNotesBudget,
  isTransientLabError,
  requiresCpuOnlyExecution,
} from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';

const tempDirs = [];
const prevDataDir = process.env.QUORUM_DATA_DIR;
function makeTempDir(prefix = 'quorum-lab-rel-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
  else process.env.QUORUM_DATA_DIR = prevDataDir;
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Lab Reliability Audit Improvements (Items 1-10)', () => {
  it('1. detects CPU-only goals and passes CUDA_VISIBLE_DEVICES="" in salvage test runs', async () => {
    assert.equal(
      requiresCpuOnlyExecution({
        title: 'amiji-ai',
        goal: 'Строго на CPU с CUDA_VISIBLE_DEVICES="" (на GPU работает другой прогон)',
      }),
      true
    );
    assert.equal(requiresCpuOnlyExecution({ title: 'Web UI', goal: 'Refactor CSS buttons' }), false);

    const root = makeTempDir();
    process.env.QUORUM_DATA_DIR = root;
    const store = new LabStore(root);
    const engine = new LabEngine({
      agyClient: { runPrompt: async () => ({ text: '{}' }) },
      labStore: store,
    });
    const wt = path.join(root, 'wt');
    const expDir = path.join(wt, 'experiments', 'n-1-cpu');
    const envDump = path.join(expDir, 'env-check.json');
    fs.mkdirSync(expDir, { recursive: true });
    fs.writeFileSync(
      path.join(expDir, 'cuda_env.test.mjs'),
      `import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
test('sees empty CUDA_VISIBLE_DEVICES and OMP cap', () => {
  assert.equal(process.env.CUDA_VISIBLE_DEVICES, '');
  assert.equal(process.env.OMP_NUM_THREADS, '4');
  fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({
    cuda: process.env.CUDA_VISIBLE_DEVICES,
    omp: process.env.OMP_NUM_THREADS,
  }));
});
`,
      'utf8'
    );
    const salvage = await engine._salvageNodeExperimentTests(wt, 'n-1-cpu', [], '', { cpuOnly: true });
    assert.equal(salvage.ok, true);
    assert.deepEqual(salvage.testFiles, ['experiments/n-1-cpu/cuda_env.test.mjs']);
    const recorded = JSON.parse(fs.readFileSync(envDump, 'utf8'));
    assert.deepEqual(recorded, { cuda: '', omp: '4' });
  });

  it('2. execWithProcessGroupKill kills child process group on timeout', async () => {
    const markerFile = path.join(makeTempDir(), 'zombie.marker');
    await assert.rejects(
      () =>
        execWithProcessGroupKill(
          process.execPath,
          [
            '-e',
            `const { spawn } = require('node:child_process');
             spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").writeFileSync(${JSON.stringify(markerFile)}, "alive"), 600)'], { stdio: 'ignore' });
             setTimeout(() => {}, 5000);`,
          ],
          { timeout: 140 }
        ),
      (err) => err?.code === 'ETIMEDOUT' && err?.killed === true
    );
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(fs.existsSync(markerFile), false);
  });

  it('4. classifies transient errors properly and retries _runAgentStep with AbortError safety', async () => {
    assert.equal(isTransientLabError(new Error('HTTP 503 Service Unavailable')), true);
    assert.equal(isTransientLabError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
    assert.equal(isTransientLabError(new Error('Вызов Antigravity превысил таймаут 540000ms')), false);
    assert.equal(isTransientLabError(Object.assign(new Error('abort'), { name: 'AbortError' })), false);

    const root = makeTempDir();
    process.env.QUORUM_DATA_DIR = root;
    const store = new LabStore(root);
    let calls = 0;
    const engine = new LabEngine({
      agyClient: {
        runPrompt: async () => {
          calls += 1;
          if (calls <= 2) throw new Error(calls === 1 ? '503 overloaded' : 'socket hang up');
          return { text: 'recovered ok', metrics: { totalTokens: 42 } };
        },
      },
      labStore: store,
    });
    engine._retryDelaysMs = [10, 10];
    const lab = store.createLab({ title: 'Retry Lab', goal: 'Test retries' });

    const res = await engine._runAgentStep({
      lab,
      cycle: 1,
      stage: 'Test step',
      role: 'qa',
      roleName: 'QA',
      runArgs: { prompt: 'hi' },
    });
    assert.equal(calls, 3);
    assert.equal(res.text, 'recovered ok');
    assert.equal(store.getLab(lab.id).healthStats.totalRetries, 2);

    const abortErr = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    let abortCalls = 0;
    engine.agyClient.runPrompt = async () => {
      abortCalls += 1;
      throw abortErr;
    };
    await assert.rejects(
      () =>
        engine._runAgentStep({
          lab,
          cycle: 2,
          stage: 'Abort step',
          role: 'qa',
          roleName: 'QA',
          runArgs: { prompt: 'hi' },
        }),
      (e) => e.name === 'AbortError'
    );
    assert.equal(abortCalls, 1);

    // 12. non-developer stall error ("завис (нет активности ...)") retries once locally, while developer fails immediately for salvage
    const stallErr = new Error('Вызов Antigravity завис (нет активности 120000ms)');
    let leadCalls = 0;
    engine.agyClient.runPrompt = async () => {
      leadCalls += 1;
      if (leadCalls === 1) throw stallErr;
      return { text: 'lead recovered after single stall retry' };
    };
    const leadRes = await engine._runAgentStep({
      lab,
      cycle: 3,
      stage: 'Lead verdict',
      role: 'lead',
      roleName: 'Тимлид Neon',
      runArgs: { prompt: 'verdict' },
    });
    assert.equal(leadCalls, 2);
    assert.equal(leadRes.text, 'lead recovered after single stall retry');
    assert.equal(store.getLab(lab.id).healthStats.totalRetries, 3);

    let devCalls = 0;
    engine.agyClient.runPrompt = async () => {
      devCalls += 1;
      throw stallErr;
    };
    await assert.rejects(
      () =>
        engine._runAgentStep({
          lab,
          cycle: 4,
          stage: 'Dev prototype',
          role: 'developer',
          roleName: 'Разработчик',
          runArgs: { prompt: 'code' },
        }),
      /завис/
    );
    assert.equal(devCalls, 1);
  });

  it('5. _runLoop survives isolated node failure and stops in error after 3 consecutive cycle failures', async () => {
    const root = makeTempDir();
    process.env.QUORUM_DATA_DIR = root;
    const store = new LabStore(root);
    const engine = new LabEngine({
      agyClient: {
        runPrompt: async ({ role, jsonSchema }) => {
          if (jsonSchema && role !== 'repair') {
            return {
              parsedJson: {
                status: 'promising',
                verdict: 'ok',
                spawnChildren: [],
              },
              text: '{}',
            };
          }
          return { text: 'ok' };
        },
      },
      labStore: store,
    });
    engine._loopErrorCooldownMs = 10;

    // 5a: 1 transient failure in node 1, then node 1 succeeds on next try -> lab finishes cleanly paused
    const lab1 = store.createLab({
      title: 'Resilient Loop',
      goal: 'Recover from 1 cycle failure',
      codeEnabled: false,
      webResearchEnabled: false,
      cyclesPerBatch: 1,
      maxNodes: 20,
      maxDepth: 5,
    });
    const nodeA = store.addNode(lab1.id, { title: 'Hyp A', hypothesis: 'Test A' });
    let nodeCalls = 0;
    engine._runNodeCycle = async (l, n) => {
      nodeCalls += 1;
      store.updateNode(l.id, n.id, { status: 'running' });
      store.updateLab(l.id, { activeNodeId: n.id });
      if (nodeCalls === 1) throw new Error('unexpected runtime hiccup');
      store.updateNode(l.id, n.id, { status: 'promising', verdict: 'Recovered on retry' });
      store.updateLab(l.id, { completedCycles: Number(store.getLab(l.id).completedCycles || 0) + 1, activeNodeId: null });
    };
    store.updateLab(lab1.id, { status: 'running', targetCycles: 1 });
    await engine._runLoop(lab1.id, new AbortController().signal);
    const after1 = store.getLab(lab1.id);
    assert.equal(after1.status, 'paused');
    assert.equal(after1.completedCycles, 1);
    assert.equal(after1.healthStats.cycleErrors, 1);
    assert.equal(after1.nodes.find((n) => n.id === nodeA.id).errorRetries, 1);

    // 5b: 3 consecutive failures stop lab in status='error' and mark node dead at 3rd retry
    const lab2 = store.createLab({
      title: 'Failing Loop',
      goal: 'Stop after 3 consecutive cycle errors',
      codeEnabled: false,
      webResearchEnabled: false,
      cyclesPerBatch: 2,
      maxNodes: 20,
      maxDepth: 5,
    });
    const nodeB = store.addNode(lab2.id, { title: 'Hyp B', hypothesis: 'Broken B' });
    engine._runNodeCycle = async (l, n) => {
      store.updateNode(l.id, n.id, { status: 'running' });
      store.updateLab(l.id, { activeNodeId: n.id });
      throw new Error('persistent failure');
    };
    store.updateLab(lab2.id, { status: 'running', targetCycles: 2 });
    await engine._runLoop(lab2.id, new AbortController().signal);
    const after2 = store.getLab(lab2.id);
    assert.equal(after2.status, 'error');
    assert.equal(after2.healthStats.cycleErrors, 3);
    assert.equal(after2.nodes.find((n) => n.id === nodeB.id).status, 'dead');
  });

  it('6 & 7. distributes specialistNotes evenly across 8 reviewers, compacts lineage, and scales 60 cycles to maxNodes=150', async () => {
    const mockSpecs = Array.from({ length: 8 }, (_, idx) => ({
      emp: { name: `Spec ${idx + 1}`, alias: `@spec${idx + 1}` },
      text: `Finding-${idx + 1} ` + 'x'.repeat(900),
    }));
    const notes = formatSpecialistNotesBudget(mockSpecs, 4200);
    assert.ok(notes.includes('Finding-1'));
    assert.ok(notes.includes('Finding-8'));
    assert.ok(notes.includes('@spec8'));

    const longLineage = compactLabLineage(
      Array.from({ length: 12 }, (_, i) => ({ depth: i, title: `Node-${i}`, hypothesis: 'H'.repeat(500), verdict: 'V'.repeat(200) })),
      3200
    );
    assert.ok(longLineage.length <= 3250);
    assert.ok(longLineage.includes('[0:Node-0]'));
    assert.ok(longLineage.includes('[11:Node-11]'));

    const root = makeTempDir();
    process.env.QUORUM_DATA_DIR = root;
    const store = new LabStore(root);
    const engine = new LabEngine({
      agyClient: { runPrompt: async () => ({ text: '{}' }) },
      labStore: store,
    });
    const lab60 = await engine.createLab({
      title: '60-Cycle Lab',
      goal: 'Scale to 60 cycles without capping tree prematurely',
      contextMode: 'sandbox',
      cyclesPerBatch: 60,
    });
    assert.equal(lab60.cyclesPerBatch, 60);
    assert.equal(lab60.maxNodes, 150);
    assert.equal(lab60.maxDepth, 10);
  });

  it('8 & 9. prevents scheduleSave overwrite race via _writeSeq and tracks healthStats cleanly', async () => {
    const root = makeTempDir();
    process.env.QUORUM_DATA_DIR = root;
    const store = new LabStore(root);
    const lab = store.createLab({ title: 'Store Race', goal: 'Ensure latest write wins' });

    store.getLab(lab.id).lastError = 'stale-should-not-win';
    store.scheduleSave(); // captures seq before sync _save
    store.updateLab(lab.id, { lastError: 'fresh-final-state' }); // sync _save bumps _writeSeq
    await new Promise((r) => setTimeout(r, 200));
    await store._saveChain;

    const reloaded = new LabStore(root);
    assert.equal(reloaded.getLab(lab.id).lastError, 'fresh-final-state');

    const stats = reloaded.recordHealthStat(lab.id, {
      retryIncrement: 2,
      salvagePassIncrement: 1,
      cycleDurationMs: 1200,
    });
    reloaded.recordHealthStat(lab.id, { cycleDurationMs: 1800 });
    reloaded.flush();
    assert.equal(stats.totalRetries, 2);
    assert.equal(reloaded.getLab(lab.id).healthStats.avgCycleDurationMs, 1500);
    assert.equal(reloaded.getLab(lab.id).healthStats.salvagePasses, 1);
  });

  it('10. ResourceScheduler.acquire rejects cleanly when aborted mid-probe and leaves no stuck waiters', async () => {
    const { ResourceScheduler } = await import('../src/resource-scheduler.mjs');
    const sched = new ResourceScheduler();
    const ac = new AbortController();
    sched._readLiveMetrics = async () => {
      ac.abort();
      return { freeVramMb: 4096, freeRamMb: 16384, cpuCount: 8, loadAvg1m: 0.5, externalGpuMb: 0 };
    };
    await assert.rejects(() => sched.acquire({ type: 'gpu', signal: ac.signal }), { name: 'AbortError' });
    assert.equal(sched.gpuQueue.length, 0);
  });
});
