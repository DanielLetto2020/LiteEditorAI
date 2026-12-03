import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import { LabEngine, isGpuLab, resolveEffectivePipelineConcurrency } from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import {
  ResourceScheduler,
  checkTorchCompileSafety,
  installSidecarShutdownHook,
  probeCpuRamMetrics,
  probeGpuMetrics,
  reapProcessGroup,
} from '../src/resource-scheduler.mjs';
import { createQuorumApp } from '../src/server.mjs';
import { TalentPool } from '../src/talent-pool.mjs';

const tempDirs = [];
function makeTmp(prefix = 'quorum-rs-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

async function waitUntil(pred, timeoutMs = 2500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

describe('ResourceScheduler, GPU/CPU Queue, isGpuLab & Verify Runner', () => {
  let keepAlive = null;
  before(() => {
    keepAlive = setInterval(() => {}, 50);
  });
  after(() => {
    if (keepAlive) {
      clearInterval(keepAlive);
      keepAlive = null;
    }
  });

  it('1. waits in waiting_gpu when external process holds GPU/VRAM, then acquires when GPU becomes free', async () => {
    let gpuState = { utilPct: 96, usedMb: 7600, freeMb: 590, totalMb: 8192 };
    const scheduler = new ResourceScheduler({
      pollIntervalMs: 25,
      snapshotCacheMs: 0,
      gpuMinFreeVramMb: 2048,
      gpuMaxUtilPct: 80,
      probeGpu: async () => ({ available: true, gpus: [{ index: 0, name: 'RTX 2080S', ...gpuState }] }),
      probeCpuRam: async () => ({ cpuCount: 8, load1: 1.0, cpuUtilPct: 15, freeRamMb: 12000, totalRamMb: 32000 }),
    });

    const updates = [];
    let acquired = false;
    const ac = new AbortController();
    const leasePromise = scheduler
      .acquire({
        type: 'gpu',
        ownerId: 'lab-ext-wait',
        label: 'GPU Lab',
        signal: ac.signal,
        onQueueUpdate: (u) => updates.push(u),
      })
      .then((lease) => {
        acquired = true;
        return lease;
      });

    assert.equal(await waitUntil(() => updates.length >= 1), true);
    assert.equal(updates[0].state, 'waiting_gpu');
    assert.match(updates[0].reason, /внешним процессом|VRAM/i);
    assert.equal(acquired, false);

    // Even when utilization drops to 10%, low free VRAM (590 < 2048 MB) must keep waiting
    gpuState = { utilPct: 10, usedMb: 7600, freeMb: 590, totalMb: 8192 };
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(acquired, false, 'must stay queued while freeMb < gpuMinFreeVramMb even at low utilPct');

    // Free external VRAM -> queue drains and grants slot
    gpuState = { utilPct: 8, usedMb: 300, freeMb: 7892, totalMb: 8192 };
    const lease = await leasePromise;
    assert.equal(acquired, true);
    assert.equal(scheduler.activeGpu.size, 1);
    lease.release();
    assert.equal(scheduler.activeGpu.size, 0);
  });

  it('2. does NOT serialize CPU/JS labs on a GPU machine and enforces CUDA_VISIBLE_DEVICES="" in envOverrides', async () => {
    const tmp = makeTmp('quorum-cpu-par-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');

    try {
      // Even though host has RTX GPU (envProfile.hasGpu = true), normal JS/CSS labs must be CPU labs
      assert.equal(isGpuLab({ title: 'CSS Refactor', goal: 'Fix button padding', envProfile: { hasGpu: true } }), false);
      assert.equal(isGpuLab({ title: 'JS AST', goal: 'Parse modules', computeProfile: 'auto', envProfile: { hasGpu: true } }), false);
      assert.equal(isGpuLab({ title: 'ML', goal: 'Train model', computeProfile: 'gpu', envProfile: { hasGpu: false } }), true);
      assert.equal(isGpuLab({ title: 'CUDA', goal: 'Optimize CUDA kernel', computeProfile: 'cpu' }), false);

      const labStore = new LabStore(path.join(tmp, 'data'));
      const talentPool = new TalentPool({ filePath: path.join(tmp, 'data', 'talent.json') });
      const scheduler = new ResourceScheduler({
        pollIntervalMs: 20,
        snapshotCacheMs: 0,
        cpuMaxSlots: 3,
        probeGpu: async () => ({ available: true, gpus: [{ index: 0, name: 'RTX 2080S', utilPct: 99, usedMb: 7900, freeMb: 200, totalMb: 8192 }] }),
        probeCpuRam: async () => ({ cpuCount: 8, load1: 0.5, cpuUtilPct: 12, freeRamMb: 16000, totalRamMb: 32000 }),
      });

      const seenEnvOverrides = [];
      let activeDev = 0;
      let maxConcurrentCpuDev = 0;
      const resolvers = [];
      const agyClient = {
        listModels: async () => ({ models: [] }),
        abortAll: () => 0,
        runPrompt: ({ allowTools, jsonSchema, envOverrides, signal }) => {
          if (jsonSchema?.properties?.verdict) {
            return Promise.resolve({ text: '{}', parsedJson: { verdict: 'promising', summary: 'OK', nextNodes: [] }, metrics: { totalTokens: 5 } });
          }
          if (jsonSchema || !allowTools) {
            return Promise.resolve({ text: 'OK', parsedJson: { summary: 'QA ok', approved: true }, metrics: { totalTokens: 5 } });
          }
          seenEnvOverrides.push(envOverrides || null);
          activeDev += 1;
          maxConcurrentCpuDev = Math.max(maxConcurrentCpuDev, activeDev);
          return new Promise((resolve, reject) => {
            const onAb = () => {
              activeDev -= 1;
              const e = new Error('Aborted');
              e.name = 'AbortError';
              reject(e);
            };
            signal?.addEventListener('abort', onAb, { once: true });
            resolvers.push(() => {
              activeDev -= 1;
              resolve({ text: 'Done', metrics: { totalTokens: 10 } });
            });
          });
        },
      };

      const engine = new LabEngine({ agyClient, labStore, talentPool, resourceScheduler: scheduler });
      const mkLab = async (title) => {
        const l = await engine.createLab({ title, goal: 'Optimize pure JS bundler', contextMode: 'sandbox', codeEnabled: true, webResearchEnabled: false, cyclesPerBatch: 1 });
        labStore.updateLab(l.id, { envProfile: { hasGpu: true, gpuName: 'RTX 2080S', vramMb: 8192 } });
        labStore.addNode(l.id, { parentIds: ['n-root'], title: 'Node 1', hypothesis: 'Test', status: 'queued' });
        return l;
      };
      const lab1 = await mkLab('CPU Lab 1');
      const lab2 = await mkLab('CPU Lab 2');

      await engine.startCycles(lab1.id, { cycles: 1 });
      await engine.startCycles(lab2.id, { cycles: 1 });

      assert.equal(await waitUntil(() => maxConcurrentCpuDev === 2), true, '2 CPU labs must run in parallel even while GPU is 99% busy');
      assert.equal(seenEnvOverrides.length, 2);
      assert.equal(seenEnvOverrides[0]?.CUDA_VISIBLE_DEVICES, '');
      assert.equal(seenEnvOverrides[1]?.CUDA_VISIBLE_DEVICES, '');

      for (const r of resolvers.splice(0)) r();
      assert.equal(await waitUntil(() => engine.activeRuns.size === 0), true);
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });

  it('3. queues in waiting_cpu on high CPU/low RAM and removes cancelled waiters on AbortSignal', async () => {
    let cpuOverload = true;
    const scheduler = new ResourceScheduler({
      pollIntervalMs: 20,
      snapshotCacheMs: 0,
      cpuMaxSlots: 2,
      cpuMaxUtilPct: 85,
      minFreeRamMb: 2048,
      probeGpu: async () => ({ available: false, gpus: [] }),
      probeCpuRam: async () =>
        cpuOverload
          ? { cpuCount: 8, load1: 12.0, cpuUtilPct: 96, freeRamMb: 1024, totalRamMb: 16384 }
          : { cpuCount: 8, load1: 1.0, cpuUtilPct: 20, freeRamMb: 8192, totalRamMb: 16384 },
    });

    const eventsA = [];
    const acA = new AbortController();
    const acB = new AbortController();
    const pA = scheduler.acquire({ type: 'cpu', ownerId: 'a', label: 'A', signal: acA.signal, onQueueUpdate: (u) => eventsA.push(u) });
    const pB = scheduler.acquire({ type: 'cpu', ownerId: 'b', label: 'B', signal: acB.signal });

    assert.equal(await waitUntil(() => eventsA.length >= 1 && scheduler.cpuQueue.length === 2), true);
    assert.equal(eventsA[0].state, 'waiting_cpu');

    // Abort B while in queue
    acB.abort();
    await assert.rejects(() => pB, (e) => e.name === 'AbortError');
    assert.equal(scheduler.cpuQueue.length, 1);

    // Relieve CPU/RAM -> A proceeds
    cpuOverload = false;
    const leaseA = await pA;
    assert.equal(scheduler.activeCpu.size, 1);
    leaseA.release();
    assert.equal(scheduler.activeCpu.size, 0);
  });

  it('5. exposes GET /api/system/resources and parses nvidia-smi / CPU probes safely', async () => {
    const parsedGpu = await probeGpuMetrics({
      execFn: async () => ({ stdout: '0, RTX 2080 SUPER, 42, 3100, 5092, 8192\n' }),
    });
    assert.equal(parsedGpu.available, true);
    assert.equal(parsedGpu.gpus[0].freeMb, 5092);
    assert.equal(parsedGpu.gpus[0].utilPct, 42);
    const missingGpu = await probeGpuMetrics({
      execFn: async () => {
        throw new Error('ENOENT');
      },
    });
    assert.equal(missingGpu.available, false);
    const cpuSnap = await probeCpuRamMetrics();
    assert.ok(cpuSnap.cpuCount >= 1 && cpuSnap.totalRamMb >= 1);

    const tmp = makeTmp('quorum-rs-http-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevAllow = process.env.QUORUM_ALLOW_ANY_REPO;
    const prevDefault = process.env.QUORUM_DEFAULT_REPO;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_ALLOW_ANY_REPO = '1';
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    process.env.QUORUM_DEFAULT_REPO = repo;

    const app = createQuorumApp({
      agyClient: { getCachedModels: () => ({ cached: true, agyAvailable: true, models: [] }), listModels: async () => [], abortAll: () => 0 },
      skipAgyModelsOnHealth: true,
    });
    const srv = http.createServer(app.requestHandler);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const port = srv.address().port;
      const body = await fetch(`http://127.0.0.1:${port}/api/system/resources`).then((r) => r.json());
      assert.equal(body.ok, true);
      assert.ok(body.cpuRam && body.thresholds && body.active && body.queued);
    } finally {
      app.closeSseClients();
      await new Promise((r) => srv.close(r));
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevAllow === undefined) delete process.env.QUORUM_ALLOW_ANY_REPO;
      else process.env.QUORUM_ALLOW_ANY_REPO = prevAllow;
      if (prevDefault === undefined) delete process.env.QUORUM_DEFAULT_REPO;
      else process.env.QUORUM_DEFAULT_REPO = prevDefault;
    }
  });

  it('6. single-flight probe coalesces concurrent calls, caches within TTL, invalidates and fails open on timeout/error', async () => {
    let gpuProbeCalls = 0;
    let shouldHang = false;
    let shouldThrow = false;
    const scheduler = new ResourceScheduler({
      snapshotCacheMs: 300,
      probeTimeoutMs: 70,
      probeGpu: async () => {
        gpuProbeCalls += 1;
        if (shouldThrow) throw new Error('nvidia-smi crashed');
        if (shouldHang) {
          await new Promise((r) => setTimeout(r, 250));
        } else {
          await new Promise((r) => setTimeout(r, 20));
        }
        return { available: true, gpus: [{ index: 0, name: 'RTX 2080S', utilPct: 10, usedMb: 1846, freeMb: 6346, totalMb: 8192 }] };
      },
      probeCpuRam: async () => ({ cpuCount: 8, load1: 0.4, cpuUtilPct: 12, freeRamMb: 16000, totalRamMb: 32000 }),
    });

    // 10 parallel force probes -> 1 real call + 9 coalesced
    const batch = await Promise.all(Array.from({ length: 10 }, () => scheduler._readLiveMetrics(true)));
    assert.equal(gpuProbeCalls, 1);
    assert.equal(batch.length, 10);
    assert.equal(scheduler.probeStats.calls, 1);
    assert.equal(scheduler.probeStats.coalesced, 9);

    // Subsequent non-force probe hits TTL cache
    await scheduler._readLiveMetrics(false);
    assert.equal(gpuProbeCalls, 1);
    assert.equal(scheduler.probeStats.cacheHits, 1);

    // invalidateProbeCache forces a fresh call next time
    scheduler.invalidateProbeCache();
    await scheduler._readLiveMetrics(false);
    assert.equal(gpuProbeCalls, 2);

    // Fail-open on timeout
    shouldHang = true;
    const timedOut = await scheduler._readLiveMetrics(true);
    assert.equal(timedOut.fallback, true);
    assert.equal(scheduler.probeStats.timeouts, 1);

    // Fail-open on error
    shouldHang = false;
    shouldThrow = true;
    const errored = await scheduler._readLiveMetrics(true);
    assert.equal(errored.fallback, true);
    assert.equal(scheduler.probeStats.errors, 1);
  });

  it('7. splits VRAM budget (5200 MB fits 6346 free, 5600 waits) and runs reapProcessGroup GPU poll', async () => {
    let freeMb = 6346;
    let pollCount = 0;
    const scheduler = new ResourceScheduler({
      pollIntervalMs: 20,
      snapshotCacheMs: 300,
      liveCudaReserveMb: 896,
      probeGpu: async () => ({ available: true, gpus: [{ index: 0, name: 'RTX 2080S', utilPct: 5, usedMb: 8192 - freeMb, freeMb, totalMb: 8192 }] }),
      probeCpuRam: async () => ({ cpuCount: 8, load1: 0.2, cpuUtilPct: 8, freeRamMb: 16000, totalRamMb: 32000 }),
    });

    // 6346 - 896 = 5450 MB >= 5200 MB -> passes immediately
    const leaseFit = await scheduler.acquire({ type: 'gpu', ownerId: 'fit-5200', vramMb: 5200 });
    leaseFit.release();

    // 5600 MB > 5450 MB -> waits in queue until freeMb recovers
    let gotHeavy = false;
    const heavyPromise = scheduler.acquire({ type: 'gpu', ownerId: 'wait-5600', vramMb: 5600 }).then((l) => {
      gotHeavy = true;
      return l;
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(gotHeavy, false);

    // reapProcessGroup invalidates cache and polls GPU until VRAM recovers
    const killedPids = [];
    const reapRes = await reapProcessGroup(999999, {
      isGpu: true,
      scheduler,
      baselineFreeMb: 6600,
      timeoutMs: 200,
      pollMs: 20,
      killFn: (p, sig) => killedPids.push([p, sig]),
      probeGpuFn: async () => {
        pollCount += 1;
        freeMb = pollCount >= 2 ? 7200 : 6346;
        return { available: true, gpus: [{ freeMb }] };
      },
    });
    assert.ok(killedPids.length >= 1);
    assert.equal(reapRes.reaped, true);
    assert.ok(reapRes.polls >= 2);
    const heavyLease = await heavyPromise;
    assert.equal(gotHeavy, true);
    heavyLease.release();
  });

  it('8. manages decoupled Think pool with rate-limit backoff, aging priority and QueueTimeoutError without leaks', async () => {
    const scheduler = new ResourceScheduler({
      pollIntervalMs: 15,
      thinkMaxSlots: 3,
      agingStepMs: 30,
      agingMaxBoost: 5,
    });

    // Rate limit drops thinkWidth to min(2), 3 clean signals restore it back to 3
    assert.equal(scheduler.reportThinkSignal({ rateLimited: true }), 2);
    scheduler.reportThinkSignal({ clean: true });
    scheduler.reportThinkSignal({ clean: true });
    assert.equal(scheduler.reportThinkSignal({ clean: true }), 3);

    // Aging: fill think pool (3), enqueue low-prio earlier and let it age above high-prio
    const l1 = await scheduler.acquire({ type: 'think', ownerId: 't1' });
    const l2 = await scheduler.acquire({ type: 'think', ownerId: 't2' });
    const l3 = await scheduler.acquire({ type: 'think', ownerId: 't3' });

    const order = [];
    const lowPrio = scheduler.acquire({ type: 'think', ownerId: 'low', priority: 0 }).then((l) => {
      order.push('low');
      l.release();
    });
    await new Promise((r) => setTimeout(r, 80)); // low has aged +2 boost >= high(1)
    const highPrio = scheduler.acquire({ type: 'think', ownerId: 'high', priority: 1 }).then((l) => {
      order.push('high');
      l.release();
    });
    const timedOut = scheduler.acquire({ type: 'think', ownerId: 'timeout', priority: 0, queueTimeoutMs: 25 });
    await assert.rejects(() => timedOut, (e) => e.name === 'QueueTimeoutError');

    l1.release();
    l2.release();
    l3.release();
    await Promise.all([lowPrio, highPrio]);
    assert.deepEqual(order, ['low', 'high']);
    assert.equal(scheduler.activeThink.size, 0);
    assert.equal(scheduler.thinkQueue.length, 0);
  });

  it('9. enforces Turing CC 7.5 torch.compile safety and sidecar exit-only shutdown hook', () => {
    const unsafe = checkTorchCompileSafety('torch.compile(model, mode="max-autotune")', { arch: 'RTX 2080 SUPER' });
    assert.equal(unsafe.safe, false);
    assert.equal(unsafe.blocked, true);
    assert.equal(unsafe.isTuring, true);
    assert.equal(unsafe.checkOrigModPrefix, true);

    const bf16Res = checkTorchCompileSafety('torch.compile(m, mode="reduce-overhead") # bf16', { computeCapability: '7.5' });
    assert.equal(bf16Res.safe, true);
    assert.ok(bf16Res.warnings.some((w) => /fp16/i.test(w)));
    assert.ok(bf16Res.warnings.some((w) => /warmup/i.test(w)));

    const emitter = new EventEmitter();
    const pgids = new Set([424242]);
    const killed = [];
    const dispose = installSidecarShutdownHook({
      activePgids: pgids,
      target: emitter,
      killFn: (pid, sig) => killed.push([pid, sig]),
    });
    // Must ignore beforeExit (empty event loop must NOT kill running child groups)
    emitter.emit('beforeExit', 0);
    assert.equal(killed.length, 0);
    assert.equal(pgids.has(424242), true);

    // Must kill synchronously on real exit
    emitter.emit('exit', 0);
    assert.equal(killed.length, 1);
    assert.equal(killed[0][1], 'SIGKILL');
    assert.equal(pgids.size, 0);
    dispose();
  });

  it('10. LabStore keeps per-file save chain healthy after I/O error and syncs activeNodeIds <-> activeNodeId', async () => {
    const tmp = makeTmp('quorum-labstore-');
    let failCount = 0;
    const writes = [];
    const store = new LabStore(tmp, {
      writeFileAsync: async (file, content) => {
        if (writes.length === 0 && failCount === 0) {
          failCount += 1;
          throw new Error('EIO simulated');
        }
        writes.push({ file, size: content.length });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
      },
    });
    const lab = store.createLab({ title: 'Fault Test', goal: 'Persist safely' });
    store.updateLab(lab.id, { activeNodeIds: ['n-1', 'n-2'] });
    assert.equal(store.getLab(lab.id).activeNodeId, 'n-1');
    assert.deepEqual(store.summarizeLab(store.getLab(lab.id)).activeNodeIds, ['n-1', 'n-2']);

    store.updateLab(lab.id, { activeNodeId: 'n-solo' });
    assert.deepEqual(store.getLab(lab.id).activeNodeIds, ['n-solo']);

    // First scheduled save fails with EIO, retry succeeds on second write without poisoning the chain
    store.scheduleSave(15);
    assert.equal(await waitUntil(() => failCount === 1 && writes.length >= 1, 2000), true);
  });

  it('11. runs codeEnabled=true lab strictly single-threaded (concurrency=1) with GPU lease and clean activeNodeIds', async () => {
    const tmp = makeTmp('quorum-pipe-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');

    try {
      assert.equal(resolveEffectivePipelineConcurrency({ concurrency: 2, envProfile: { hasGpu: true } }), 1);

      const labStore = new LabStore(path.join(tmp, 'data'));
      const talentPool = new TalentPool({ filePath: path.join(tmp, 'data', 'talent.json') });
      const scheduler = new ResourceScheduler({
        pollIntervalMs: 15,
        snapshotCacheMs: 0,
        gpuMaxSlots: 1,
        thinkMaxSlots: 4,
        probeGpu: async () => ({ available: true, gpus: [{ index: 0, name: 'RTX 2080S', utilPct: 10, usedMb: 1200, freeMb: 6992, totalMb: 8192 }] }),
        probeCpuRam: async () => ({ cpuCount: 8, load1: 0.4, cpuUtilPct: 10, freeRamMb: 16000, totalRamMb: 32000 }),
      });

      let activeGpuDev = 0;
      let maxGpuDev = 0;
      const seenActiveSets = [];
      let engine = null;

      const agyClient = {
        listModels: async () => ({ models: [] }),
        abortAll: () => 0,
        runPrompt: async ({ allowTools, jsonSchema }) => {
          if (jsonSchema?.properties?.verdict) {
            await new Promise((r) => setTimeout(r, 20));
            return {
              text: '{}',
              parsedJson: { verdict: 'promising', status: 'promising', summary: 'OK', metrics: [], spawnChildren: [] },
              metrics: { totalTokens: 5 },
            };
          }
          if (jsonSchema || !allowTools) {
            await new Promise((r) => setTimeout(r, 20));
            return { text: 'OK', parsedJson: { summary: 'QA ok', approved: true }, metrics: { totalTokens: 5 } };
          }
          activeGpuDev += 1;
          maxGpuDev = Math.max(maxGpuDev, activeGpuDev);
          const snapIds = engine?.getActiveRunStatus()?.activeNodeIds || [];
          seenActiveSets.push(snapIds.length);
          await new Promise((r) => setTimeout(r, 35));
          activeGpuDev -= 1;
          return { text: 'ИТОГИ ЗАМЕРОВ\nPASS', metrics: { totalTokens: 10 } };
        },
      };

      engine = new LabEngine({ agyClient, labStore, talentPool, resourceScheduler: scheduler });
      const lab = await engine.createLab({
        title: 'GPU Single Thread',
        goal: 'Train CUDA model sequentially',
        contextMode: 'sandbox',
        codeEnabled: true,
        webResearchEnabled: false,
        concurrency: 2,
        computeProfile: 'gpu',
        cyclesPerBatch: 2,
      });
      assert.equal(lab.concurrency, 1);
      labStore.addNode(lab.id, { parentIds: ['n-root'], title: 'Hyp A', hypothesis: 'Test A', status: 'queued' });
      labStore.addNode(lab.id, { parentIds: ['n-root'], title: 'Hyp B', hypothesis: 'Test B', status: 'queued' });

      await engine.startCycles(lab.id, { cycles: 2 });
      assert.equal(await waitUntil(() => engine.activeRuns.size === 0 && labStore.getLab(lab.id).completedCycles >= 2, 5000), true);

      assert.equal(maxGpuDev, 1, 'GPU compute steps must remain strictly serialized');
      assert.ok(seenActiveSets.every((len) => len <= 1), 'Single-thread mode must execute strictly 1 active node at a time');
      assert.deepEqual(labStore.getLab(lab.id).activeNodeIds, []);
      assert.equal(labStore.getLab(lab.id).activeNodeId, null);
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });

  it('12. single-thread mode normalizes concurrency=4 to 1, resets running node on hard pause and honors strict CPU slot', async () => {
    const tmp = makeTmp('quorum-pool4-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');

    try {
      assert.equal(resolveEffectivePipelineConcurrency({ concurrency: 4 }), 1);

      const labStore = new LabStore(path.join(tmp, 'data'));
      const talentPool = new TalentPool({ filePath: path.join(tmp, 'data', 'talent.json') });
      const scheduler = new ResourceScheduler({
        pollIntervalMs: 10,
        snapshotCacheMs: 0,
        cpuMaxSlots: 4,
        thinkMaxSlots: 4,
        probeGpu: async () => ({ available: false, gpus: [] }),
        probeCpuRam: async () => ({ cpuCount: 12, load1: 0.4, cpuUtilPct: 10, freeRamMb: 32000, totalRamMb: 64000 }),
      });

      const pendingDevs = [];
      let activeDev = 0;
      let maxDev = 0;
      const agyClient = {
        listModels: async () => ({ models: [] }),
        abortAll: () => 0,
        runPrompt: ({ allowTools, jsonSchema, signal }) => {
          if (jsonSchema?.properties?.verdict) {
            return Promise.resolve({
              text: '{}',
              parsedJson: { verdict: 'promising', status: 'promising', summary: 'OK', metrics: [], spawnChildren: [] },
              metrics: { totalTokens: 5 },
            });
          }
          if (jsonSchema || !allowTools) {
            return Promise.resolve({ text: 'OK', parsedJson: { summary: 'QA ok', approved: true }, metrics: { totalTokens: 5 } });
          }
          activeDev += 1;
          maxDev = Math.max(maxDev, activeDev);
          return new Promise((resolve, reject) => {
            const onAb = () => {
              activeDev -= 1;
              const e = new Error('Aborted');
              e.name = 'AbortError';
              reject(e);
            };
            signal?.addEventListener('abort', onAb, { once: true });
            pendingDevs.push(() => {
              signal?.removeEventListener('abort', onAb);
              activeDev -= 1;
              resolve({ text: 'ИТОГИ ЗАМЕРОВ\nPASS', metrics: { totalTokens: 10 } });
            });
          });
        },
      };

      const engine = new LabEngine({ agyClient, labStore, talentPool, resourceScheduler: scheduler });

      // Subcase A: requesting concurrency=2 or live updating to 4 stays strictly concurrency=1
      const lab = await engine.createLab({
        title: 'Sequential 1-Thread',
        goal: 'Run cards strictly 1 by 1',
        contextMode: 'sandbox',
        codeEnabled: true,
        webResearchEnabled: false,
        concurrency: 2,
        computeProfile: 'cpu',
        cyclesPerBatch: 2,
      });
      assert.equal(lab.concurrency, 1);
      for (const name of ['C1', 'C2']) {
        labStore.addNode(lab.id, { parentIds: ['n-root'], title: name, hypothesis: `Test ${name}`, status: 'queued' });
      }

      await engine.startCycles(lab.id, { cycles: 2 });
      assert.equal(await waitUntil(() => pendingDevs.length === 1, 3000), true, 'Runs strictly 1 card at a time');
      assert.equal((engine.getActiveRunStatus(lab.id)?.activeNodeIds || []).length, 1);

      const updatedCfg = engine.updateLabConfig(lab.id, { concurrency: 4 });
      assert.equal(updatedCfg.concurrency, 1);

      const finishFirst = pendingDevs.shift();
      finishFirst();
      assert.equal(await waitUntil(() => pendingDevs.length === 1, 3000), true, 'Pulls 2nd card sequentially after 1st');
      pendingDevs.shift()();
      assert.equal(await waitUntil(() => engine.activeRuns.size === 0 && labStore.getLab(lab.id).completedCycles >= 2, 5000), true);
      assert.equal(maxDev, 1);

      // Subcase B: hard pause resets running node back to queued
      const labPause = await engine.createLab({
        title: 'Hard Pause Reset',
        goal: 'Reset running node on hard pause',
        contextMode: 'sandbox',
        codeEnabled: true,
        webResearchEnabled: false,
        concurrency: 3,
        computeProfile: 'cpu',
        cyclesPerBatch: 2,
      });
      for (const name of ['P1', 'P2']) {
        labStore.addNode(labPause.id, { parentIds: ['n-root'], title: name, hypothesis: `Test ${name}`, status: 'queued' });
      }
      await engine.startCycles(labPause.id, { cycles: 2 });
      assert.equal(await waitUntil(() => pendingDevs.length === 1, 3000), true);

      engine.pauseLab(labPause.id, { mode: 'hard' });
      assert.equal(await waitUntil(() => engine.activeRuns.size === 0 && labStore.getLab(labPause.id).status === 'paused', 3000), true);
      const afterPause = labStore.getLab(labPause.id);
      assert.equal((afterPause.nodes || []).filter((n) => n.status === 'running').length, 0, 'No card may remain in running state after hard pause');
      assert.deepEqual(afterPause.activeNodeIds, []);
      assert.equal(afterPause.activeNodeId, null);

      // Wave B #18: active strict CPU lease blocks new normal CPU tasks
      const schedStrict = new ResourceScheduler();
      const lStrict = await schedStrict.acquire({
        type: 'cpu',
        ownerId: 'bench-strict',
        strict: true,
        metricsOverride: { gpu: { available: false, gpus: [] }, cpuRam: { cpuUtilPct: 10, freeRamMb: 16000 } },
      });
      try {
        const blockCheck = schedStrict._canStartCpu(
          { strict: false },
          { cpuRam: { cpuUtilPct: 10, freeRamMb: 16000 } },
          { cpuMaxSlots: 4, cpuMaxUtilPct: 95, minFreeRamMb: 0 }
        );
        assert.equal(blockCheck.ok, false, 'normal CPU task must wait while strict CPU benchmark is running');
      } finally {
        lStrict.release();
      }

      // Wave D #47h: _drainQueues subtracts granted vramMb from local freeMb so one tick does not double-spend VRAM
      const gpuSched = new ResourceScheduler({
        pollIntervalMs: 1000,
        snapshotCacheMs: 0,
        liveCudaReserveMb: 0,
        gpuMaxSlots: 4,
        probeGpu: async () => ({
          available: true,
          gpus: [{ index: 0, name: 'RTX', utilPct: 5, usedMb: 2000, freeMb: 6000, totalMb: 8000 }],
        }),
        probeCpuRam: async () => ({ cpuCount: 8, load1: 0.2, cpuUtilPct: 5, freeRamMb: 16000, totalRamMb: 32000 }),
      });
      const granted = [];
      let res1;
      let res2;
      const p1 = new Promise((resolve) => { res1 = resolve; });
      const p2 = new Promise((resolve) => { res2 = resolve; });
      gpuSched.gpuQueue.push(
        { ownerId: 'g1', label: 'G1', vramMb: 4000, priority: 0, enqueuedAt: Date.now(), resolve: (l) => { granted.push('g1'); res1(l); } },
        { ownerId: 'g2', label: 'G2', vramMb: 4000, priority: 0, enqueuedAt: Date.now(), resolve: (l) => { granted.push('g2'); res2(l); } }
      );
      await gpuSched._drainQueues(true);
      assert.deepEqual(granted, ['g1'], 'single _drainQueues tick must grant only g1 (6000 - 4000 = 2000 < 4000)');
      assert.equal(gpuSched.gpuQueue.length, 1, 'g2 stays queued');
      const l1 = await p1;
      l1.release();
      const l2 = await p2;
      l2.release();
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });
});
