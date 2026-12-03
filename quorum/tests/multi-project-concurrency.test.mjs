import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, describe, it } from 'node:test';
import { LabEngine } from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { createQuorumApp } from '../src/server.mjs';
import { TalentPool } from '../src/talent-pool.mjs';

const tempDirs = [];
function makeTmp(prefix = 'quorum-mp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

after(() => {
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Multi-project concurrency & GPU semaphore', () => {
  it('runs 2 labs across 2 projects simultaneously and supports isolated pause/abort', async () => {
    const tmp = makeTmp();
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');

    try {
      const repoA = path.join(tmp, 'proj-a');
      const repoB = path.join(tmp, 'proj-b');
      initRepo(repoA);
      initRepo(repoB);

      const store = new ProjectStore(path.join(tmp, 'data'));
      const projA = store.ensureProject({ repoPath: repoA, name: 'Project A' });
      const projB = store.ensureProject({ repoPath: repoB, name: 'Project B' });
      const labStore = new LabStore(path.join(tmp, 'data'));
      const talentPool = new TalentPool({ filePath: path.join(tmp, 'data', 'talent.json') });

      const deferredPrompts = [];
      let activePromptCount = 0;
      let maxConcurrentPrompts = 0;

      const agyClient = {
        listModels: async () => ({ models: [] }),
        abortAll: () => {
          throw new Error('Global abortAll must not be called for targeted pause/abort');
        },
        runPrompt: ({ prompt = '', signal, jsonSchema }) => {
          activePromptCount += 1;
          maxConcurrentPrompts = Math.max(maxConcurrentPrompts, activePromptCount);
          return new Promise((resolve, reject) => {
            const finish = () => {
              activePromptCount -= 1;
              if (jsonSchema?.properties?.hypotheses) {
                resolve({
                  text: JSON.stringify({ hypotheses: [{ title: 'H1', hypothesis: 'Hyp 1', authorRole: 'architect' }] }),
                  parsedJson: { hypotheses: [{ title: 'H1', hypothesis: 'Hyp 1', authorRole: 'architect' }] },
                  metrics: { totalTokens: 20, durationMs: 10 },
                });
                return;
              }
              resolve({ text: 'Concurrent OK', metrics: { totalTokens: 15, durationMs: 10 } });
            };
            const onAbort = () => {
              activePromptCount -= 1;
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            deferredPrompts.push({ prompt, finish, onAbort, signal });
          });
        },
      };

      const labEngine = new LabEngine({
        agyClient,
        labStore,
        projectStore: store,
        talentPool,
      });

      const labA = await labEngine.createLab({
        title: 'Lab A',
        goal: 'Goal A without CUDA',
        projectId: projA.id,
        contextMode: 'sandbox',
        codeEnabled: false,
        webResearchEnabled: false,
        cyclesPerBatch: 1,
      });
      const labB = await labEngine.createLab({
        title: 'Lab B',
        goal: 'Goal B without CUDA',
        projectId: projB.id,
        contextMode: 'sandbox',
        codeEnabled: false,
        webResearchEnabled: false,
        cyclesPerBatch: 1,
      });

      await labEngine.startCycles(labA.id, { cycles: 1 });
      await labEngine.startCycles(labB.id, { cycles: 1 });

      for (let i = 0; i < 80 && maxConcurrentPrompts < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }

      assert.equal(labEngine.listActiveRuns().length, 2, 'Both labs must run in parallel');
      assert.ok(maxConcurrentPrompts >= 2, `Expected >=2 concurrent prompts, got ${maxConcurrentPrompts}`);

      const pauseA = labEngine.pauseLab(labA.id, { mode: 'hard' });
      assert.equal(pauseA.paused, true);
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(labEngine.activeRuns.has(labA.id), false);
      assert.equal(labEngine.activeRuns.has(labB.id), true, 'Lab B must stay active after pausing Lab A');

      let safety = 0;
      while (labEngine.activeRuns.size > 0 && safety < 20) {
        const pending = deferredPrompts.splice(0, deferredPrompts.length);
        for (const item of pending) {
          if (!item.signal?.aborted) item.finish();
        }
        await new Promise((r) => setTimeout(r, 25));
        safety += 1;
      }
      assert.equal(labEngine.activeRuns.size, 0);
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });

  it('gpuSemaphore serializes 2 GPU labs, lets CPU-only lab proceed immediately, and releases slot on abort', async () => {
    const tmp = makeTmp('quorum-gpu-sem-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');

    try {
      const labStore = new LabStore(path.join(tmp, 'data'));
      const talentPool = new TalentPool({ filePath: path.join(tmp, 'data', 'talent.json') });

      let activeGpuDevCalls = 0;
      let maxConcurrentGpuDevCalls = 0;
      let cpuDevStartedWhileGpuHeld = false;
      const devResolvers = new Map();

      const agyClient = {
        listModels: async () => ({ models: [] }),
        abortAll: () => {},
        runPrompt: ({ allowTools = false, workspaceDir = '', jsonSchema, envOverrides = null, signal }) => {
          if (jsonSchema?.properties?.verdict) {
            return Promise.resolve({
              text: '{}',
              parsedJson: { verdict: 'promising', summary: 'Reviewed', nextNodes: [] },
              metrics: { totalTokens: 15, durationMs: 5 },
            });
          }
          if (jsonSchema || !allowTools || envOverrides?.QUORUM_LAB_PHASE === 'code_prep') {
            return Promise.resolve({
              text: 'OK',
              parsedJson: { summary: 'QA ok', approved: true },
              metrics: { totalTokens: 10, durationMs: 5 },
            });
          }
          const dirName = path.basename(workspaceDir || '');
          const isGpuRun = dirName.includes('gpu');
          if (isGpuRun) {
            activeGpuDevCalls += 1;
            maxConcurrentGpuDevCalls = Math.max(maxConcurrentGpuDevCalls, activeGpuDevCalls);
          } else if (activeGpuDevCalls === 1) {
            cpuDevStartedWhileGpuHeld = true;
          }
          return new Promise((resolve, reject) => {
            const onAbort = () => {
              if (isGpuRun) activeGpuDevCalls = Math.max(0, activeGpuDevCalls - 1);
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            devResolvers.set(dirName, () => {
              if (isGpuRun) activeGpuDevCalls = Math.max(0, activeGpuDevCalls - 1);
              resolve({ text: 'QUORUM_METRICS: {"val_bpb": 1.2}', metrics: { totalTokens: 30, durationMs: 10 } });
            });
          });
        },
      };

      const labEngine = new LabEngine({ agyClient, labStore, talentPool });

      const makeSeededLab = async (title, goal) => {
        const lab = await labEngine.createLab({
          title,
          goal,
          contextMode: 'sandbox',
          codeEnabled: true,
          webResearchEnabled: false,
          cyclesPerBatch: 1,
        });
        labStore.addNode(lab.id, {
          parentIds: ['n-root'],
          title: 'Experiment 1',
          hypothesis: 'Run benchmark',
          status: 'queued',
        });
        return labStore.getLab(lab.id);
      };

      const gpu1 = await makeSeededLab('gpu-lab-1', 'Optimize CUDA Triton kernel VRAM latency');
      const gpu2 = await makeSeededLab('gpu-lab-2', 'Benchmark BitNet CUDA tensor kernels');
      const cpuOnly = await makeSeededLab('cpu-lab-3', 'Offline AST parser strictly CPU CUDA_VISIBLE_DEVICES=""');

      const waitUntil = async (pred, timeoutMs = 2000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (pred()) return true;
          await new Promise((r) => setTimeout(r, 15));
        }
        return false;
      };

      await labEngine.startCycles(gpu1.id, { cycles: 1 });
      assert.equal(
        await waitUntil(() => activeGpuDevCalls === 1),
        true,
        'gpu-lab-1 must acquire GPU semaphore and enter runPrompt'
      );

      await labEngine.startCycles(gpu2.id, { cycles: 1 });
      await labEngine.startCycles(cpuOnly.id, { cycles: 1 });
      assert.equal(
        await waitUntil(
          () => cpuDevStartedWhileGpuHeld && labEngine.getActiveRunStatus(gpu2.id).phaseKey === 'waiting_gpu'
        ),
        true,
        'gpu-lab-2 must wait on waiting_gpu while CPU-only lab runs'
      );

      assert.equal(maxConcurrentGpuDevCalls, 1, 'GPU semaphore must serialize concurrent GPU labs');
      assert.equal(labEngine.getActiveRunStatus(gpu2.id).phaseKey, 'waiting_gpu');
      assert.equal(cpuDevStartedWhileGpuHeld, true, 'CPU-only lab must execute immediately while GPU is busy');

      // Abort waiting GPU-2 while queued -> must not leak semaphore permits, and abort GPU-1 must release slot
      labEngine.abortActiveRun({ labId: gpu2.id });
      labEngine.abortActiveRun({ labId: gpu1.id });
      devResolvers.get(path.basename(cpuOnly.worktreePath))?.();

      for (let i = 0; i < 40 && labEngine.activeRuns.size > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(labEngine.activeRuns.size, 0);
      assert.equal(labEngine.gpuSemaphore.active, 0, 'GPU semaphore active count must be restored cleanly after abort');
      assert.equal(labEngine.gpuSemaphore.queue.length, 0, 'GPU semaphore queue must be empty');
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });

  it('HTTP /api/projects/open + /api/labs/:id preserve multi-project activeRuns', async () => {
    const tmp = makeTmp('quorum-mp-http-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    const prevAllow = process.env.QUORUM_ALLOW_ANY_REPO;
    const prevDefault = process.env.QUORUM_DEFAULT_REPO;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');
    process.env.QUORUM_ALLOW_ANY_REPO = '1';

    const repoA = path.join(tmp, 'proj-a');
    const repoB = path.join(tmp, 'proj-b');
    const repoC = path.join(tmp, 'proj-c');
    initRepo(repoA);
    initRepo(repoB);
    initRepo(repoC);
    process.env.QUORUM_DEFAULT_REPO = repoA;

    const held = [];
    const mockAgy = {
      getCachedModels: () => ({ cached: true, agyAvailable: true, models: [] }),
      listModels: async () => [],
      abortAll: () => 0,
      runPrompt: ({ signal, jsonSchema }) =>
        new Promise((resolve, reject) => {
          const onAb = () => {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            reject(e);
          };
          if (signal?.aborted) return onAb();
          signal?.addEventListener('abort', onAb, { once: true });
          held.push(() => {
            if (jsonSchema?.properties?.hypotheses) {
              resolve({ text: '{"hypotheses":[]}', parsedJson: { hypotheses: [] }, metrics: { totalTokens: 5 } });
            } else {
              resolve({ text: 'OK', metrics: { totalTokens: 5 } });
            }
          });
        }),
    };

    const app = createQuorumApp({ agyClient: mockAgy, skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const openA = await fetch(`${base}/api/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: repoA, name: 'Proj A' }),
      }).then((r) => r.json());
      const openB = await fetch(`${base}/api/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: repoB, name: 'Proj B' }),
      }).then((r) => r.json());
      const openC = await fetch(`${base}/api/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: repoC, name: 'Proj C' }),
      }).then((r) => r.json());

      const projAId = openA.activeProject.id;
      const projBId = openB.activeProject.id;
      const projCId = openC.activeProject.id;

      const labB = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Lab B', goal: 'Goal B CPU', projectId: projBId, contextMode: 'sandbox', codeEnabled: false, webResearchEnabled: false }),
      }).then((r) => r.json());
      const labC = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Lab C', goal: 'Goal C CPU', projectId: projCId, contextMode: 'sandbox', codeEnabled: false, webResearchEnabled: false }),
      }).then((r) => r.json());

      await fetch(`${base}/api/sessions/${labB.session.id}/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"cycles":1}' });
      await fetch(`${base}/api/sessions/${labC.session.id}/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"cycles":1}' });
      await new Promise((r) => setTimeout(r, 40));

      // Switch to Project A via projectId and verify activeRuns for B & C are preserved
      const switchedA = await fetch(`${base}/api/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: projAId }),
      }).then((r) => r.json());
      assert.equal(switchedA.activeProject.id, projAId);
      assert.ok(Array.isArray(switchedA.activeRuns));
      assert.equal(switchedA.activeRuns.length, 2, 'POST /api/projects/open must preserve all running labs in activeRuns');

      // GET /api/sessions/:id must return activeRun scoped to THAT exact labId
      const detC = await fetch(`${base}/api/sessions/${labC.session.id}`).then((r) => r.json());
      assert.equal(detC.activeRun.labId, labC.session.id);
      const detB = await fetch(`${base}/api/sessions/${labB.session.id}`).then((r) => r.json());
      assert.equal(detB.activeRun.labId, labB.session.id);

      // Clean abort all
      await fetch(`${base}/api/abort`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"all":true}' });
      for (let i = 0; i < 30 && app.labEngine.activeRuns.size > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(app.labEngine.activeRuns.size, 0);
    } finally {
      app.closeSseClients();
      await new Promise((r) => server.close(r));
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
      if (prevAllow === undefined) delete process.env.QUORUM_ALLOW_ANY_REPO;
      else process.env.QUORUM_ALLOW_ANY_REPO = prevAllow;
      if (prevDefault === undefined) delete process.env.QUORUM_DEFAULT_REPO;
      else process.env.QUORUM_DEFAULT_REPO = prevDefault;
    }
  });
});
