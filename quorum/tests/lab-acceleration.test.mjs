import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyStoppingRuleToQueuedBranches,
  computeBaselineConfigHash,
  computeDepthDecayPenalty,
  createHeartbeatWatchdog,
  discoverGpuExperimentEntrypoint,
  enforceWinnerReproducibility,
  ensureSharedHarnessDir,
  evaluateBranchDiminishingReturns,
  evaluateFastPathReviewGate,
  evaluateFastScreenGate,
  execWithHeartbeatWatchdog,
  extractPrimaryMetricValue,
  formatBaselineRegistryForPrompt,
  loadBaselineRegistry,
  loadSeedCheckpoints,
  loadVerifiedSources,
  lookupBaselineEntry,
  mergeSeedCheckpointsIntoMetrics,
  readSharedIndexForPrompt,
  rebuildSharedIndex,
  recordBaselineEntry,
  recordVerifiedSources,
  resolveCanonicalBaselineKey,
  resolvePhaseModelProfile,
  saveBaselineRegistry,
  saveVerifiedSources,
  shouldSkipWebScoutForNode,
} from '../src/lab-accelerator.mjs';
import {
  LabEngine,
  RESUME_TTL_MS,
  compactLabLineage,
  deriveLabMetricSchema,
  formatLabMemoryForPrompt,
  isFatalAuthOrGeoError,
  isGpuLab,
  isTechnicalSalvageError,
  resolveEffectiveLabConcurrency,
  resolveEffectivePipelineConcurrency,
  selectNextLabNode,
} from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { formatProjectMemoryForPrompt } from '../src/project-knowledge.mjs';
import { ResourceScheduler } from '../src/resource-scheduler.mjs';
import { TalentPool } from '../src/talent-pool.mjs';
import { formatLabHealthPill } from '../public/js/lab.js';

const tempDirs = [];
function makeTmp(prefix = 'quorum-accel-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

async function waitUntil(pred, timeoutMs = 4000, stepMs = 15) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(pred());
}

describe('Lab Acceleration Engine (2.5-4x R&D speedup without loss of rigor)', () => {
  it('1. runs single-threaded v2 GPU lifecycle with direct GPU dev access and clean telemetry', async () => {
    const gpuLabCfg = { title: 'GPU BitNet', goal: 'CUDA optimization', computeProfile: 'gpu', concurrency: 2, codeEnabled: true };
    const cpuLabCfg = { title: 'CPU AST', goal: 'JS AST opt', computeProfile: 'cpu', concurrency: 2, codeEnabled: true };
    assert.equal(resolveEffectiveLabConcurrency(gpuLabCfg), 1, 'Strict single-thread GPU clamp (M109)');
    assert.equal(resolveEffectiveLabConcurrency(cpuLabCfg), 1, 'Strict single-thread CPU clamp (M109)');
    assert.equal(resolveEffectivePipelineConcurrency(gpuLabCfg), 1);
    assert.equal(resolveEffectivePipelineConcurrency(cpuLabCfg), 1);

    const tmp = makeTmp('quorum-pipe1-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');

    try {
      const labStore = new LabStore(path.join(tmp, 'data'));
      const talentPool = new TalentPool({ filePath: path.join(tmp, 'data', 'talent.json') });
      const scheduler = new ResourceScheduler({
        pollIntervalMs: 10,
        snapshotCacheMs: 0,
        gpuMaxSlots: 1,
        thinkMaxSlots: 4,
        probeGpu: async () => ({ available: true, gpus: [{ index: 0, name: 'RTX 2080S', utilPct: 5, usedMb: 500, freeMb: 7500, totalMb: 8192 }] }),
        probeCpuRam: async () => ({ cpuCount: 8, load1: 0.2, cpuUtilPct: 5, freeRamMb: 16000, totalRamMb: 32000 }),
      });

      let activeGpuExec = 0;
      let maxGpuExec = 0;
      const seenDevEnvs = [];

      const agyClient = {
        listModels: async () => ({ models: [] }),
        abortAll: () => 0,
        runPrompt: async ({ allowTools, jsonSchema, envOverrides }) => {
          if (jsonSchema?.properties?.verdict) {
            await new Promise((r) => setTimeout(r, 15));
            return {
              text: '{}',
              parsedJson: { verdict: 'promising', status: 'promising', summary: 'OK', metrics: [], spawnChildren: [] },
              metrics: { totalTokens: 10 },
            };
          }
          if (!allowTools) {
            await new Promise((r) => setTimeout(r, 15));
            return { text: 'qa ok', metrics: { totalTokens: 10 } };
          }
          seenDevEnvs.push(envOverrides || {});
          activeGpuExec += 1;
          maxGpuExec = Math.max(maxGpuExec, activeGpuExec);
          await new Promise((r) => setTimeout(r, 40));
          activeGpuExec -= 1;
          return { text: 'QUORUM_METRICS: {"val_bpb": 1.12, "seeds": [42, 137, 2025]}', metrics: { totalTokens: 15 } };
        },
      };

      const engine = new LabEngine({ agyClient, labStore, talentPool, resourceScheduler: scheduler });
      const lab = await engine.createLab({
        title: 'Single-GPU Direct v2 Lab',
        goal: 'Optimize Triton GPU kernel',
        contextMode: 'sandbox',
        codeEnabled: true,
        webResearchEnabled: false,
        concurrency: 3,
        computeProfile: 'gpu',
        cyclesPerBatch: 2,
      });
      assert.equal(lab.concurrency, 1);
      labStore.addNode(lab.id, { parentIds: ['n-root'], title: 'Track 1', hypothesis: 'Hyp 1', status: 'queued' });
      labStore.addNode(lab.id, { parentIds: ['n-root'], title: 'Track 2', hypothesis: 'Hyp 2', status: 'queued' });

      await engine.startCycles(lab.id, { cycles: 2 });
      assert.equal(await waitUntil(() => engine.activeRuns.size === 0 && labStore.getLab(lab.id).completedCycles >= 2, 6000), true);

      assert.equal(isGpuLab(labStore.getLab(lab.id)), true);
      assert.equal(maxGpuExec, 1, 'GPU execution phase must stay strictly 1 slot (gpuMaxSlots=1)');
      assert.equal(seenDevEnvs.length, 2);
      assert.equal(seenDevEnvs[0].CUDA_VISIBLE_DEVICES, undefined, 'Direct v2 dev step must have GPU access without CUDA_VISIBLE_DEVICES=""');
      assert.ok(seenDevEnvs[0].QUORUM_BASELINE_HASH, 'Canonical baseline hash must be passed to dev env');
      const hs = labStore.getLab(lab.id).healthStats;
      assert.ok(hs.totalGpuComputeMs > 0, 'records totalGpuComputeMs telemetry');
      assert.ok(hs.totalLlmWaitMs >= 0, 'records totalLlmWaitMs telemetry');
      assert.ok(hs.gpuComputeSharePct > 0 && hs.gpuComputeSharePct <= 100, 'computes gpuComputeSharePct');
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });

  it('2. caches baseline measurements in _shared/baseline_registry.json keyed by normalized config hash', () => {
    const wt = makeTmp('quorum-bl-');
    const codeFile = path.join(wt, 'baseline.py');
    fs.writeFileSync(codeFile, 'print("baseline v1")\n', 'utf8');

    const cfgA = { baselineCodePath: codeFile, dataset: 'fineweb', steps: 1000, seeds: [2025, 42, 137], gpuModel: 'RTX 2080S', precision: 'FP16' };
    const cfgSameDiffSeedOrder = { baselineCodePath: codeFile, dataset: 'fineweb', steps: 1000, seeds: [42, 137, 2025], gpuModel: 'rtx 2080s', precision: 'fp16' };
    const cfgDiffPrecision = { ...cfgA, precision: 'bf16' };
    const cfgDiffSteps = { ...cfgA, steps: 2000 };

    const hashA = computeBaselineConfigHash(cfgA);
    assert.equal(hashA, computeBaselineConfigHash(cfgSameDiffSeedOrder));
    assert.notEqual(hashA, computeBaselineConfigHash(cfgDiffPrecision), 'precision change must invalidate hash (M141)');
    assert.notEqual(hashA, computeBaselineConfigHash(cfgDiffSteps), 'steps change must invalidate hash');

    let reg = loadBaselineRegistry(wt);
    const rec = recordBaselineEntry(reg, {
      config: cfgA,
      metrics: { val_bpb: 1.24, tok_s: 36500 },
      seedFiles: ['seed_42.json', 'seed_137.json', 'seed_2025.json'],
      nodeId: 'n-1-base',
    });
    assert.equal(rec.isNew, true);
    saveBaselineRegistry(wt, rec.registry);

    const reloaded = loadBaselineRegistry(wt);
    const hit = lookupBaselineEntry(reloaded, cfgSameDiffSeedOrder);
    assert.ok(hit);
    assert.equal(hit.metrics.val_bpb, 1.24);
    assert.equal(lookupBaselineEntry(reloaded, cfgDiffPrecision), null);

    const promptBlock = formatBaselineRegistryForPrompt(reloaded);
    assert.match(promptBlock, /baseline_registry\.json/);
    assert.match(promptBlock, /val_bpb=1\.24/);
  });

  it('3. enforces Two-Stage Hypothesis Funnel (Phase A cutoff & Phase B full confirm) and strict winner gate', async () => {
    const failReg = evaluateFastScreenGate(
      { raw: { val_bpb: 1.32, tests_passed: true }, items: [{ key: 'val_bpb', numValue: 1.32 }], hardLimitViolated: false },
      { baselineMetrics: { val_bpb: 1.2 }, maxDegradationPct: 3.0 }
    );
    assert.equal(failReg.passed, false);
    assert.equal(failReg.failureKind, 'baseline_regression', 'regression > threshold must fail Phase A (M142)');

    const failNan = evaluateFastScreenGate({ raw: { val_bpb: 1.1 }, hardLimitViolated: true }, {});
    assert.equal(failNan.passed, false);
    assert.equal(failNan.failureKind, 'nan_or_hard_limit');

    const failVram = evaluateFastScreenGate({ raw: { peak_vram_mb: 9500 }, hardLimitViolated: false }, { maxVramMb: 8192 });
    assert.equal(failVram.passed, false);
    assert.equal(failVram.failureKind, 'budget_exceeded');

    const downgradedSingleSeed = enforceWinnerReproducibility(
      { status: 'winner', verdict: 'Fast screen looked good' },
      {
        isGpu: true,
        codeEnabled: true,
        phaseBCompleted: false,
        completedSeedsCount: 1,
        verifiedMetrics: { beatsBaselineCount: 1, meta: { seeds: [42] } },
        baselineMetrics: { val_bpb: 1.2 },
        reviewTier: 'full',
      }
    );
    assert.equal(downgradedSingleSeed.status, 'promising', 'winner must be downgraded without Phase B / 3 seeds (M143)');
    assert.equal(downgradedSingleSeed.downgraded, true);

    const validWinner = enforceWinnerReproducibility(
      { status: 'winner', verdict: 'Confirmed across 3 seeds' },
      {
        isGpu: true,
        codeEnabled: true,
        phaseBCompleted: true,
        completedSeedsCount: 3,
        verifiedMetrics: { beatsBaselineCount: 1, meta: { seeds: [42, 137, 2025] } },
        baselineMetrics: { val_bpb: 1.2 },
        reviewTier: 'full',
      }
    );
    assert.equal(validWinner.status, 'winner');
    assert.equal(validWinner.downgraded, false);

    // End-to-end Phase A cutoff vs Phase A -> Phase B in LabEngine using real Node experiment scripts
    const tmp = makeTmp('quorum-funnel-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');

    try {
      const store = new LabStore(path.join(tmp, 'data'));
      const wt = path.join(tmp, 'worktrees', 'wt-funnel');
      fs.mkdirSync(wt, { recursive: true });
      const scheduler = new ResourceScheduler({
        pollIntervalMs: 10,
        snapshotCacheMs: 0,
        gpuMaxSlots: 1,
        probeGpu: async () => ({ available: true, gpus: [{ index: 0, name: 'RTX', utilPct: 0, freeMb: 7500, totalMb: 8192 }] }),
        probeCpuRam: async () => ({ cpuCount: 4, load1: 0, cpuUtilPct: 10, freeRamMb: 16000, totalRamMb: 32000 }),
      });

      const phaseCalls = [];
      const devStaticPrefixes = [];
      const devPrompts = [];
      const qaStaticPrefixes = [];
      const specialistCalls = [];
      const engine = new LabEngine({
        labStore: store,
        resourceScheduler: scheduler,
        talentPool: {
          getState: async () => ({
            activeEmployees: [
              { roleId: 'lead', name: 'Lead', isChairman: true, enabled: true, model: 'gemini-4-neon-high' },
              { roleId: 'executor', name: 'Dev', enabled: true, model: 'gemini-4-hydrogen-high' },
              { roleId: 'qa', name: 'QA', enabled: true, model: 'gemini-4-hydrogen-medium' },
              { roleId: 'arch_spec', name: 'Specialist', isCustom: true, enabled: true, specialty: 'ML' },
            ],
          }),
        },
        agyClient: {
          listModels: async () => ({ models: [] }),
          abortAll: () => 0,
          runPrompt: async ({ allowTools, jsonSchema, prompt, staticPrefix, systemPrompt }) => {
            if (allowTools) {
              phaseCalls.push('dev');
              devStaticPrefixes.push(String(staticPrefix || ''));
              devPrompts.push(String(prompt || ''));
              return { text: 'Prepared run_experiment.mjs', metrics: { totalTokens: 10 } };
            }
            qaStaticPrefixes.push(String(staticPrefix || ''));
            if (jsonSchema?.properties?.reviews || /Specialist/.test(systemPrompt || '')) {
              specialistCalls.push(String(prompt || ''));
              if (jsonSchema?.properties?.reviews) {
                return {
                  text: '{}',
                  parsedJson: {
                    reviews: [
                      { roleId: 'qa', critique: '3 seeds verified', blindSpots: 'none', improvements: 'done' },
                      { roleId: 'arch_spec', critique: 'Strong gain vs baseline', blindSpots: 'none', improvements: 'done' },
                    ],
                  },
                  metrics: { totalTokens: 20 },
                };
              }
            }
            if (jsonSchema?.properties?.verdict) {
              const wantsWinner = /Good Candidate/.test(prompt || '');
              return {
                text: '{}',
                parsedJson: {
                  status: wantsWinner ? 'winner' : 'dead',
                  verdict: wantsWinner ? 'Confirmed improvement across 3 seeds' : 'Cut off in Phase A',
                  deadReason: wantsWinner ? '' : 'Phase A regression',
                  spawnChildren: [],
                },
                metrics: { totalTokens: 15 },
              };
            }
            return { text: 'QA checked', metrics: { totalTokens: 10 } };
          },
        },
      });

      const lab = store.createLab({
        title: 'Funnel GPU Lab',
        goal: 'Reduce val_bpb',
        criteria: 'val_bpb < 1.2 (direction min)',
        worktreePath: wt,
        codeEnabled: true,
        webResearchEnabled: false,
        computeProfile: 'gpu',
      });
      store.updateLab(lab.id, { baselineMetrics: { val_bpb: 1.2 } });

      // Node 1: fails Phase A -> must NOT run Phase B and must increment phaseAEarlyCutoffs
      const nBad = store.addNode(lab.id, { title: 'Bad Candidate', hypothesis: 'NaN / regression', status: 'queued' });
      const badExp = path.join(wt, 'experiments', nBad.id);
      fs.mkdirSync(badExp, { recursive: true });
      fs.writeFileSync(
        path.join(badExp, 'run_experiment.mjs'),
        `import fs from 'node:fs';
const phase = process.env.QUORUM_LAB_PHASE || 'fast_screen';
fs.appendFileSync('phases_ran.log', phase + '\\n');
fs.writeFileSync('seed_42.json', JSON.stringify({ seed: 42, val_bpb: 1.38, phase }));
`,
        'utf8'
      );

      // Node 2: passes Phase A -> runs Phase B across 3 seeds and reaches winner
      const nGood = store.addNode(lab.id, { title: 'Good Candidate', hypothesis: 'Lower val_bpb', status: 'queued' });
      const goodExp = path.join(wt, 'experiments', nGood.id);
      fs.mkdirSync(goodExp, { recursive: true });
      fs.writeFileSync(
        path.join(goodExp, 'run_experiment.mjs'),
        `import fs from 'node:fs';
const phase = process.env.QUORUM_LAB_PHASE || 'fast_screen';
fs.appendFileSync('phases_ran.log', phase + '\\n');
const seeds = String(process.env.QUORUM_SEEDS || '42').split(',').map((x) => Number(x.trim()));
for (const s of seeds) {
  fs.writeFileSync('seed_' + s + '.json', JSON.stringify({ seed: s, val_bpb: 1.11, phase, baseline_cache_hit: true }));
}
`,
        'utf8'
      );

      assert.equal(discoverGpuExperimentEntrypoint(badExp)?.kind, 'node');

      await engine._runNodeCycle(store.getLab(lab.id), nBad, new AbortController().signal);
      const badLog = fs.readFileSync(path.join(badExp, 'phases_ran.log'), 'utf8').trim().split('\n');
      assert.deepEqual(badLog, ['fast_screen'], 'Failed Phase A must skip Phase B completely');
      const badAfter = store.getLab(lab.id).nodes.find((n) => n.id === nBad.id);
      assert.equal(badAfter.status, 'dead');
      assert.equal(badAfter.fastPathReview, true);

      await engine._runNodeCycle(store.getLab(lab.id), nGood, new AbortController().signal);
      const goodLog = fs.readFileSync(path.join(goodExp, 'phases_ran.log'), 'utf8').trim().split('\n');
      assert.deepEqual(goodLog, ['fast_screen', 'full_confirm'], 'Passed Phase A must trigger Phase B automatically');
      const goodAfter = store.getLab(lab.id).nodes.find((n) => n.id === nGood.id);
      assert.equal(goodAfter.status, 'winner');
      assert.equal(goodAfter.phaseBCompleted, true);
      assert.equal(goodAfter.fastPathReview, false);

      const hs = store.getLab(lab.id).healthStats;
      assert.equal(hs.phaseAEarlyCutoffs, 1);
      assert.equal(hs.phaseBConfirmRuns, 1);
      assert.equal(hs.fastPathReviews, 1);
      assert.equal(hs.fullCouncilReviews, 1);
      assert.equal(hs.fastPathReviewPct, 50);
      assert.ok(hs.baselineCacheHits >= 1);
      assert.equal(specialistCalls.length, 1, 'Specialist council must skip Fast-Path failure and run only on Good Candidate');
      assert.match(devPrompts[0] || '', /_shared\/INDEX\.md/, 'Developer dynamic prompt must receive _shared/INDEX.md');
      assert.doesNotMatch(devStaticPrefixes[0] || '', /_shared\/INDEX\.md/, 'Developer staticPrefix must stay immutable without _shared/INDEX.md');
      assert.doesNotMatch(qaStaticPrefixes[0] || '', /_shared\/INDEX\.md/, 'Council prompt must NOT bloat with _shared/INDEX.md');
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });

  it('4. merges incremental seed checkpoints and uses GPU-aware heartbeat watchdog instead of blind timeout', async () => {
    const expDir = makeTmp('quorum-seeds-');
    fs.writeFileSync(path.join(expDir, 'seed_42.json'), JSON.stringify({ seed: 42, val_bpb: 1.14, phase: 'full_confirm' }));
    fs.writeFileSync(path.join(expDir, 'seed_137.json'), JSON.stringify({ seed: 137, val_bpb: 1.12, phase: 'full_confirm' }));
    const loaded = loadSeedCheckpoints(expDir);
    assert.deepEqual(loaded.seeds, [42, 137]);

    const merged = mergeSeedCheckpointsIntoMetrics(expDir);
    assert.equal(merged.completed_runs, 2);
    assert.equal(merged.val_bpb, 1.13);
    assert.ok(fs.existsSync(path.join(expDir, 'metrics.json')));

    // Watchdog Part A: active GPU beyond softTimeoutMs extends without killing (M144)
    let fakeNow = 1000;
    let kills = [];
    let extensions = [];
    const activeWd = createHeartbeatWatchdog({
      softTimeoutMs: 500,
      hardMaxTimeoutMs: 5000,
      hangWindowMs: 200,
      gpuIdleThresholdPct: 10,
      checkIntervalMs: 50,
      isGpu: true,
      probeGpuFn: async () => ({ available: true, gpus: [{ utilPct: 88 }] }),
      nowFn: () => fakeNow,
      onExtend: (e) => extensions.push(e),
      onKill: (kind, reason) => kills.push({ kind, reason }),
    });
    fakeNow = 1700; // past softTimeoutMs and hangWindowMs, but GPU util 88% >= 10%
    await activeWd.tick();
    await activeWd.tick();
    assert.equal(kills.length, 0, 'Active GPU process must NOT be killed by watchdog (M144)');
    assert.ok(extensions.length >= 1, 'Watchdog must extend deadline when GPU is active');
    activeWd.stop();

    // Watchdog Part B: silent log AND GPU util 0% kills early on real hang
    fakeNow = 1000;
    kills = [];
    const hangWd = createHeartbeatWatchdog({
      softTimeoutMs: 10000,
      hardMaxTimeoutMs: 20000,
      hangWindowMs: 200,
      gpuIdleThresholdPct: 10,
      checkIntervalMs: 50,
      isGpu: true,
      probeGpuFn: async () => ({ available: true, gpus: [{ utilPct: 0 }] }),
      nowFn: () => fakeNow,
      onKill: (kind, reason) => kills.push({ kind, reason }),
    });
    fakeNow = 1350;
    await hangWd.tick();
    assert.equal(kills.length, 0, 'Requires 2 consecutive idle GPU probes before declaring hang');
    await hangWd.tick();
    assert.equal(kills.length, 1);
    assert.equal(kills[0].kind, 'hang_detected');
    hangWd.stop();

    // Real child spawn killed early by hang watchdog via execWithHeartbeatWatchdog
    const hangRes = await execWithHeartbeatWatchdog(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      softTimeoutMs: 5000,
      hardMaxTimeoutMs: 10000,
      hangWindowMs: 40,
      checkIntervalMs: 25,
      isGpu: false,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.killedKind, 'hang_detected');
  });

  it('5 & 9. routes obvious failures via Fast-Path review (low) and preserves high profile for critical roles', () => {
    const gateFail = evaluateFastPathReviewGate({
      verifiedMetrics: { raw: { val_bpb: 1.35 }, items: [{ key: 'val_bpb', numValue: 1.35 }], beatsBaselineCount: 0 },
      baselineMetrics: { val_bpb: 1.2 },
      degradationThresholdPct: 3.0,
    });
    assert.equal(gateFail.fastPath, true);
    assert.equal(gateFail.maxSpawnChildren, 1);

    const gatePass = evaluateFastPathReviewGate({
      verifiedMetrics: { raw: { val_bpb: 1.1 }, items: [{ key: 'val_bpb', numValue: 1.1 }], beatsBaselineCount: 1 },
      baselineMetrics: { val_bpb: 1.2 },
      degradationThresholdPct: 3.0,
    });
    assert.equal(gatePass.fastPath, false);

    assert.equal(resolvePhaseModelProfile('developer', { baseModel: 'gemini-4-hydrogen-high' }).effort, 'high');
    assert.equal(resolvePhaseModelProfile('inventor', { baseModel: 'gemini-4-hydrogen-high' }).effort, 'high');
    assert.equal(resolvePhaseModelProfile('qa_winner', { baseModel: 'gemini-4-hydrogen-high' }).effort, 'high');
    assert.equal(resolvePhaseModelProfile('lead_hybrid', { chairmanModel: 'gemini-4-neon-high' }).effort, 'high');
    assert.equal(
      resolvePhaseModelProfile('fast_path_lead', {
        teamModel: 'gemini-4-hydrogen-high',
        deriveModelFn: (m, e) => m.replace(/high$/, e),
      }).model,
      'gemini-4-hydrogen-low'
    );
    assert.equal(
      resolvePhaseModelProfile('index_update', {
        teamModel: 'gemini-4-hydrogen-high',
        deriveModelFn: (m, e) => m.replace(/high$/, e),
      }).effort,
      'low'
    );
  });

  it('6. creates _shared/quorum_harness.py & auto-updates _shared/INDEX.md and keeps _shared safe in worktreeAudit', async () => {
    const wt = makeTmp('quorum-shared-');
    const lab = {
      title: 'Shared Index Test',
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, title: 'Root' },
        { id: 'n-win', status: 'winner', depth: 1, title: 'Sparse Flash', metrics: [{ label: 'val_bpb', value: '1.08' }], files: ['experiments/n-win/run.py'] },
        { id: 'n-dead', status: 'dead', depth: 1, title: 'Bad Idea', deadReason: 'OOM on 8GB' },
      ],
    };
    const { sharedDir } = ensureSharedHarnessDir(wt, lab);
    assert.ok(fs.existsSync(path.join(sharedDir, 'quorum_harness.py')));
    assert.ok(fs.existsSync(path.join(sharedDir, 'baseline_registry.json')));
    assert.ok(fs.existsSync(path.join(sharedDir, 'INDEX.md')));

    const idx = readSharedIndexForPrompt(wt);
    assert.match(idx, /quorum_harness\.py/);
    assert.match(idx, /Sparse Flash/);
    assert.match(idx, /Bad Idea/);

    rebuildSharedIndex(wt, {
      ...lab,
      nodes: [...lab.nodes, { id: 'n-prom', status: 'promising', depth: 2, title: 'Paged KV', metrics: [{ label: 'tok_s', value: '45000' }] }],
    });
    assert.match(readSharedIndexForPrompt(wt), /Paged KV/);
  });

  it('7. caches verified web sources in verified_sources.json and skips redundant WebScout (M145)', () => {
    const wt = makeTmp('quorum-websources-');
    let srcStore = loadVerifiedSources(wt);
    srcStore = recordVerifiedSources(srcStore, {
      findings: [
        { title: 'FlashAttention-2', url: 'https://arxiv.org/abs/2307.08691', insight: 'IO-aware tiling reduces HBM traffic' },
        { title: 'BitNet b1.58', url: 'https://arxiv.org/abs/2402.17764', insight: 'Ternary weights {-1,0,1} cut matmul cost' },
      ],
      nodeId: 'n-root',
    });
    saveVerifiedSources(wt, srcStore);
    const reloaded = loadVerifiedSources(wt);
    assert.equal(reloaded.sources.length, 2);

    const lab = { webResearchEnabled: true };
    const skipSamePaper = shouldSkipWebScoutForNode(
      { id: 'n-2', title: 'Apply arxiv:2307.08691 tiling', hypothesis: 'Use https://arxiv.org/abs/2307.08691 for kernel', depth: 1 },
      { lab, verifiedSources: reloaded }
    );
    assert.equal(skipSamePaper.skip, true, 'Known arXiv/URL must skip redundant WebScout (M145)');
    assert.equal(skipSamePaper.reason, 'sources_already_verified');
    assert.match(skipSamePaper.formattedBrief, /FlashAttention-2/);

    const needNewPaper = shouldSkipWebScoutForNode(
      { id: 'n-3', title: 'Check arxiv:2501.00001', hypothesis: 'Investigate new arXiv:2501.00001', depth: 1 },
      { lab, verifiedSources: reloaded }
    );
    assert.equal(needNewPaper.skip, false);

    const needOpenSearch = shouldSkipWebScoutForNode(
      { id: 'n-4', title: 'Open search', hypothesis: 'Найти статьи про ring attention формулу', depth: 1 },
      { lab, verifiedSources: reloaded }
    );
    assert.equal(needOpenSearch.skip, false);
  });

  it('8. prioritizes breadth-first root tracks, decays depth > 4, and prunes diminishing-returns chains while respecting pinnedByUser', () => {
    assert.equal(computeDepthDecayPenalty(4), 0);
    assert.ok(computeDepthDecayPenalty(6) > computeDepthDecayPenalty(5));

    const tree = {
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
        { id: 'n-deep-p', status: 'promising', depth: 5, parentIds: ['n-root'] },
        { id: 'n-q-deep', status: 'queued', depth: 6, parentIds: ['n-deep-p'], priority: 'high', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'n-q-root', status: 'queued', depth: 1, parentIds: ['n-root'], priority: 'normal', createdAt: '2026-01-01T00:02:00Z' },
      ],
    };
    assert.equal(selectNextLabNode(tree).id, 'n-q-root', 'Unexplored depth=1 root track must beat depth=6 high node');

    const root = makeTmp('quorum-stoprule-');
    const store = new LabStore(root);
    const lab = store.createLab({ title: 'Stopping Rule', goal: 'Minimize val_bpb', maxDepth: 8, codeEnabled: false });
    const d1 = store.addNode(lab.id, { parentIds: ['n-root'], title: 'D1', hypothesis: 'h1' });
    store.updateNode(lab.id, d1.id, { status: 'promising', metrics: [{ label: 'val_bpb', value: '1.000' }] });
    const d2 = store.addNode(lab.id, { parentIds: [d1.id], title: 'D2', hypothesis: 'h2' });
    store.updateNode(lab.id, d2.id, { status: 'promising', metrics: [{ label: 'val_bpb', value: '0.998' }] }); // +0.2% < 0.5%
    const d3 = store.addNode(lab.id, { parentIds: [d2.id], title: 'D3', hypothesis: 'h3' });
    store.updateNode(lab.id, d3.id, { status: 'promising', metrics: [{ label: 'val_bpb', value: '0.997' }] }); // +0.1% < 0.5%

    const d4Queued = store.addNode(lab.id, { parentIds: [d3.id], title: 'D4 Auto Prune', hypothesis: 'h4' });
    const d4Pinned = store.addNode(lab.id, { parentIds: [d3.id], title: 'D4 Pinned Override', hypothesis: 'h4p', pinnedByUser: true });

    const drCheck = evaluateBranchDiminishingReturns(store.getLab(lab.id), d4Queued, { noiseThresholdPct: 0.5 });
    assert.equal(drCheck.shouldStop, true, '2 consecutive sub-0.5% gains must trigger stopping rule (M146)');

    const pruned = applyStoppingRuleToQueuedBranches(store, lab.id, { noiseThresholdPct: 0.5 });
    assert.deepEqual(pruned, [d4Queued.id], 'Unpinned queued descendant must be pruned while pinnedByUser stays alive');
    assert.equal(store.getLab(lab.id).nodes.find((n) => n.id === d4Queued.id).status, 'dead');
    assert.equal(store.getLab(lab.id).nodes.find((n) => n.id === d4Pinned.id).status, 'queued');
  });

  it('UI telemetry: formatLabHealthPill renders GPU share, baseline hits, Phase A cutoffs, Fast-Path %, and cache hit cleanly', () => {
    const html = formatLabHealthPill({
      healthStats: {
        totalGpuComputeMs: 85000,
        totalLlmWaitMs: 15000,
        gpuComputeSharePct: 85,
        baselineCacheHits: 4,
        phaseAEarlyCutoffs: 3,
        fastPathReviews: 6,
        fullCouncilReviews: 4,
        fastPathReviewPct: 60,
        webScoutSkipped: 5,
      },
      telemetryTotals: { inputTokens: 200, cachedTokens: 800, totalTokens: 1200 },
    });
    assert.match(html, /GPU 85%/);
    assert.match(html, /BL:4/);
    assert.match(html, /ФазаA:3/);
    assert.match(html, /FastRev:60%/);
    assert.match(html, /Кэш:5/);
    assert.match(html, /кэш 80%/);
  });

  it('10. cleanly pauses lab on fatal auth/geo/VPN errors without killing queued nodes or running salvage (M147)', async () => {
    assert.equal(
      isFatalAuthOrGeoError(
        new Error('Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.')
      ),
      true
    );
    assert.equal(isFatalAuthOrGeoError(Object.assign(new Error('Unauthorized'), { statusCode: 401 })), true);
    assert.equal(isFatalAuthOrGeoError(Object.assign(new Error('Forbidden'), { status: 403 })), true);
    assert.equal(isFatalAuthOrGeoError(new Error('ETIMEDOUT network hiccup')), false);

    const tmp = makeTmp('quorum-geo-pause-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');

    try {
      const store = new LabStore(path.join(tmp, 'data'));
      let promptCalls = 0;
      let salvageCalled = false;
      const engine = new LabEngine({
        labStore: store,
        agyClient: {
          listModels: async () => ({ models: [] }),
          abortAll: () => 0,
          runPrompt: async () => {
            promptCalls += 1;
            throw new Error(
              'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.'
            );
          },
        },
      });
      engine._salvageNodeExperimentTests = async () => {
        salvageCalled = true;
        return { ok: true, testFiles: [], output: '' };
      };

      const lab = await engine.createLab({
        title: 'Geo Block Pause Test',
        goal: 'Should pause cleanly on geo/VPN outage',
        contextMode: 'sandbox',
        codeEnabled: true,
        webResearchEnabled: false,
        cyclesPerBatch: 1,
      });
      const node = store.addNode(lab.id, { parentIds: ['n-root'], title: 'Healthy Queued Node', hypothesis: 'Should stay queued', status: 'queued' });
      const expDir = path.join(store.getLab(lab.id).worktreePath, 'experiments', node.id);
      fs.mkdirSync(expDir, { recursive: true });
      fs.writeFileSync(path.join(expDir, 'test_dummy.py'), 'assert True\n', 'utf8');

      await engine.startCycles(lab.id, { cycles: 1 });
      assert.equal(await waitUntil(() => engine.activeRuns.size === 0, 5000), true);

      const finalLab = store.getLab(lab.id);
      assert.equal(finalLab.status, 'paused', 'Fatal auth/geo error must transition lab to clean paused status');
      assert.equal(finalLab.lastError, '', 'Clean auth/geo pause must not leave error banner');
      assert.equal(promptCalls, 1, 'Must stop immediately without retrying auth/geo failure or calling panel/lead');
      assert.equal(salvageCalled, false, 'Must skip disk salvage on auth/geo failure');
      const savedNode = finalLab.nodes.find((n) => n.id === node.id);
      assert.equal(savedNode.status, 'queued', 'Healthy node must return to queued instead of dead');
      assert.equal(savedNode.errorRetries, 0, 'Must not increment errorRetries on external auth/geo outage');
      assert.equal(savedNode.deadReason, '');
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });

  it('11. auto-heals saved error labs and dead nodes caused by auth/geo outage on LabStore load and resets errorRetries on requeue (M150)', () => {
    const tmp = makeTmp('quorum-heal-');
    const sessionsFile = path.join(tmp, 'sessions.json');
    fs.writeFileSync(
      sessionsFile,
      JSON.stringify({
        version: 1,
        sessions: {
          'lab-d9a232a3': {
            id: 'lab-d9a232a3',
            title: 'amiji-ai',
            goal: 'GPU opt',
            contextMode: 'project',
            concurrency: 3,
            status: 'error',
            lastError: 'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
            nodes: [
              { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
              {
                id: 'n-34-b528',
                status: 'dead',
                depth: 2,
                parentIds: ['n-root'],
                errorRetries: 3,
                deadReason: 'Повторяющиеся системные сбои при проверке (3/3): Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
              },
              {
                id: 'n-real-dead',
                status: 'dead',
                depth: 1,
                parentIds: ['n-root'],
                errorRetries: 0,
                deadReason: 'OOM on 8GB GPU during forward pass',
              },
            ],
            edges: [],
            feed: [],
            summary: {
              deadEnds: [
                { title: '', reason: 'Eligibility check failed' },
                { title: 'Real Dead', reason: 'OOM on 8GB GPU during forward pass' },
              ],
            },
          },
        },
      }),
      'utf8'
    );

    const store = new LabStore(tmp);
    const healed = store.getLab('lab-d9a232a3');
    assert.equal(healed.concurrency, 1);
    assert.equal(healed.status, 'paused', 'Saved auth/geo error lab must auto-heal to paused on load');
    assert.equal(healed.lastError, '');
    const restoredNode = healed.nodes.find((n) => n.id === 'n-34-b528');
    assert.equal(restoredNode.status, 'queued');
    assert.equal(restoredNode.errorRetries, 0);
    assert.equal(restoredNode.deadReason, '');
    assert.equal(healed.nodes.find((n) => n.id === 'n-real-dead').status, 'dead', 'Genuine scientific dead nodes stay dead');

    // Also verify manual updateNode(..., { status: "queued" }) clears errorRetries & deadReason (M150)
    const manual = store.addNode(healed.id, { parentIds: ['n-root'], title: 'Manual retry node', hypothesis: 'h' });
    store.updateNode(healed.id, manual.id, { status: 'dead', errorRetries: 3, deadReason: 'Temporary failure' });
    const requeued = store.updateNode(healed.id, manual.id, { status: 'queued' });
    assert.equal(requeued.status, 'queued');
    assert.equal(requeued.errorRetries, 0, 'Manual requeue must reset errorRetries (M150)');
    assert.equal(requeued.deadReason, '', 'Manual requeue must clear deadReason');
  });

  it('12. detects Python runtime exceptions in isTechnicalSalvageError, restores v2 medium effort for depth>=2, and formats canonical baseline hash (M148, M149)', () => {
    assert.equal(isTechnicalSalvageError('Traceback:\nTypeError: missing 1 required positional argument: vocab_size'), true);
    assert.equal(isTechnicalSalvageError('AttributeError: module has no attribute foo'), true);
    assert.equal(isTechnicalSalvageError('KeyError: "val_bpb"'), true);
    assert.equal(isTechnicalSalvageError('torch.OutOfMemoryError: CUDA out of memory'), true);
    assert.equal(isTechnicalSalvageError('AssertionError: expected val_bpb < 1.15'), false);

    // M149: v2 adaptive effort
    const derive = (m, e) => m.replace(/-(low|medium|high)$/i, `-${e}`);
    assert.equal(
      resolvePhaseModelProfile('developer', { baseModel: 'gemini-4-hydrogen-high', depth: 2, deriveModelFn: derive }).effort,
      'medium'
    );
    assert.equal(
      resolvePhaseModelProfile('developer', { baseModel: 'gemini-4-hydrogen-high', depth: 2, deriveModelFn: derive }).model,
      'gemini-4-hydrogen-medium'
    );
    assert.equal(
      resolvePhaseModelProfile('developer', { baseModel: 'gemini-4-hydrogen-high', depth: 1, deriveModelFn: derive }).effort,
      'high'
    );
    assert.equal(
      resolvePhaseModelProfile('developer', { baseModel: 'gemini-4-hydrogen-high', depth: 2, isHybrid: true, deriveModelFn: derive }).effort,
      'high'
    );
    assert.equal(
      resolvePhaseModelProfile('developer', { baseModel: 'gemini-4-hydrogen-high', depth: 3, pinnedByUser: true, deriveModelFn: derive }).effort,
      'high'
    );
    assert.equal(
      resolvePhaseModelProfile('developer', { baseModel: 'gemini-4-hydrogen-high', depth: 2, errorRetries: 1, deriveModelFn: derive }).effort,
      'high'
    );

    const keyFromEmpty = resolveCanonicalBaselineKey({ title: 'BitNet 1.2B', envProfile: { gpuName: 'RTX 2080S' } }, null);
    assert.ok(keyFromEmpty && keyFromEmpty.length >= 8);
    const keyFromReg = resolveCanonicalBaselineKey(
      { title: 'BitNet 1.2B' },
      { version: 1, entries: { canon_hash_3seeds: { hash: 'canon_hash_3seeds', config: { seeds: [42, 137, 2025] }, metrics: { val_bpb: 1.2 } } } }
    );
    assert.equal(keyFromReg, 'canon_hash_3seeds');
    const promptWithCanon = formatBaselineRegistryForPrompt(null, 1200, { canonicalKey: keyFromReg });
    assert.match(promptWithCanon, /QUORUM_BASELINE_HASH=canon_hash_3seeds/);
  });

  it('13. executes GPU script fallback after softCap when run_experiment exists without metrics.json and subtracts gpuQueueWaitMs from cycle telemetry', async () => {
    const tmp = makeTmp('quorum-softcap-gpu-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');

    try {
      const store = new LabStore(path.join(tmp, 'data'));
      const wt = path.join(tmp, 'worktrees', 'wt-softcap');
      fs.mkdirSync(wt, { recursive: true });
      const scheduler = new ResourceScheduler({
        pollIntervalMs: 10,
        snapshotCacheMs: 0,
        gpuMaxSlots: 1,
        probeGpu: async () => ({ available: true, gpus: [{ index: 0, name: 'RTX', utilPct: 0, freeMb: 7500, totalMb: 8192 }] }),
        probeCpuRam: async () => ({ cpuCount: 4, load1: 0, cpuUtilPct: 10, freeRamMb: 16000, totalRamMb: 32000 }),
      });

      // Hold GPU for 160ms so gpuQueueWaitMs is reliably >= 50ms even after lab setup
      const blockerLease = await scheduler.acquire({ type: 'gpu', ownerId: 'other-job', strict: true });
      const releaseTimer = setTimeout(() => blockerLease.release(), 160);

      const engine = new LabEngine({
        labStore: store,
        resourceScheduler: scheduler,
        agyClient: {
          listModels: async () => ({ models: [] }),
          abortAll: () => 0,
          runPrompt: async ({ allowTools, onEvent, signal, jsonSchema }) => {
            if (jsonSchema?.properties?.verdict) {
              return {
                text: '{}',
                parsedJson: { status: 'promising', verdict: 'Recovered metrics after softCap', spawnChildren: [] },
                metrics: { totalTokens: 10 },
              };
            }
            if (allowTools) {
              for (let step = 0; step < 5; step += 1) {
                if (signal?.aborted) {
                  const e = new Error('soft-cap abort');
                  e.name = 'AbortError';
                  throw e;
                }
                onEvent?.({ kind: 'tool', text: 'Выполняет команду…' });
                await new Promise((r) => setTimeout(r, 10));
              }
              return { text: 'done', metrics: { totalTokens: 5 } };
            }
            return { text: 'QA checked', metrics: { totalTokens: 5 } };
          },
        },
      });
      engine._devSoftCapMaxRuns = 2;

      const lab = store.createLab({
        title: 'SoftCap GPU Fallback',
        goal: 'Reduce val_bpb',
        worktreePath: wt,
        codeEnabled: true,
        webResearchEnabled: false,
        computeProfile: 'gpu',
      });
      store.updateLab(lab.id, { baselineMetrics: { val_bpb: 1.2 } });
      const node = store.addNode(lab.id, { title: 'SoftCap Node', hypothesis: 'Should still execute GPU script', status: 'queued' });
      const expDir = path.join(wt, 'experiments', node.id);
      fs.mkdirSync(expDir, { recursive: true });
      fs.writeFileSync(
        path.join(expDir, 'run_experiment.mjs'),
        `import fs from 'node:fs';
const seeds = String(process.env.QUORUM_SEEDS || '42').split(',').map((s) => Number(s.trim()));
for (const s of seeds) {
  fs.writeFileSync('seed_' + s + '.json', JSON.stringify({ seed: s, val_bpb: 1.13 }));
}
`,
        'utf8'
      );

      try {
        await engine._runNodeCycle(store.getLab(lab.id), node, new AbortController().signal);
      } finally {
        clearTimeout(releaseTimer);
        blockerLease?.release?.();
      }
      const after = store.getLab(lab.id);
      const updatedNode = after.nodes.find((n) => n.id === node.id);
      assert.equal(updatedNode.metricsVerified, true, 'GPU fallback must run script and verify metrics even after softCap');
      assert.equal(updatedNode.phaseBCompleted, true);
      assert.equal(after.healthStats.devTimeouts, 1, 'softCap must be triggered and recorded');
      assert.ok(after.healthStats.totalGpuQueueWaitMs >= 40, 'Records gpuQueueWaitMs separately');
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });

  it('14. allocates per-shelf quotas in formatLabMemoryForPrompt & formatProjectMemoryForPrompt and deduplicates compactLabLineage (M151, M152)', () => {
    const bigLabMem = {
      envQuirks: Array.from({ length: 10 }, (_, i) => `EnvQuirk_${i}_${'x'.repeat(150)}`),
      provenBarriers: ['UniqueBarrierMarker: Do not exceed 8GB VRAM'],
      workingBuildingBlocks: ['UniqueBlockMarker: Triton fused kernel wins'],
    };
    const labMemText = formatLabMemoryForPrompt(bigLabMem, 1800);
    assert.match(labMemText, /Особенности среды/);
    assert.match(labMemText, /UniqueBarrierMarker/, 'Proven barriers must NOT be starved by envQuirks (M151)');
    assert.match(labMemText, /UniqueBlockMarker/, 'Working blocks must NOT be starved by envQuirks (M151)');

    const bigKnowledge = {
      projectId: 'p-quota',
      projectName: 'QuotaProj',
      shelves: {
        rules: Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, text: `Rule_${i}_${'y'.repeat(320)}` })),
        environment: [{ id: 'e1', text: 'EnvShelfVisibleMarker: RTX 2080S 8GB' }],
        barriers: [{ id: 'b1', text: 'BarrierShelfVisibleMarker: Sync compile hangs' }],
        buildingBlocks: [{ id: 'w1', text: 'BlockShelfVisibleMarker: Shared harness works' }],
      },
    };
    const projMemText = formatProjectMemoryForPrompt(bigKnowledge, { maxChars: 1800 });
    assert.match(projMemText, /EnvShelfVisibleMarker/, 'Environment shelf must be preserved (M152)');
    assert.match(projMemText, /BarrierShelfVisibleMarker/, 'Barriers shelf must be preserved (M152)');
    assert.match(projMemText, /BlockShelfVisibleMarker/, 'BuildingBlocks shelf must be preserved (M152)');

    // Small maxChars + oversized first pinned rule must still reserve space for later shelves
    const tightLabMem = formatLabMemoryForPrompt(
      {
        envQuirks: ['Quirk_A_' + 'q'.repeat(120)],
        provenBarriers: ['TightBarrier_X'],
        workingBuildingBlocks: ['TightBlock_Y'],
      },
      240
    );
    assert.match(tightLabMem, /TightBarrier_X/, 'Tight maxChars must still preserve provenBarriers');
    assert.match(tightLabMem, /TightBlock_Y/, 'Tight maxChars must still preserve workingBuildingBlocks');

    const tightProjMem = formatProjectMemoryForPrompt(
      {
        projectId: 'p-tight',
        projectName: 'TightProj',
        shelves: {
          rules: [{ id: 'rp', text: 'OversizedPinnedRule_' + 'p'.repeat(500), pinned: true }],
          environment: [{ id: 'et', text: 'TightEnvMarker' }],
          barriers: [{ id: 'bt', text: 'TightBarrierMarker' }],
          buildingBlocks: [{ id: 'wt', text: 'TightBlockMarker' }],
        },
      },
      { maxChars: 420 }
    );
    assert.match(tightProjMem, /OversizedPinnedRule/, 'First pinned rule truncated rather than starving shelves');
    assert.match(tightProjMem, /TightBarrierMarker/, 'Tight maxChars + huge pinned rule must still preserve barriers');
    assert.match(tightProjMem, /TightBlockMarker/, 'Tight maxChars + huge pinned rule must still preserve buildingBlocks');

    const hugeGoal = 'G'.repeat(4000);
    const lineageText = compactLabLineage(
      [
        { id: 'n-root', depth: 0, title: 'Root Title', hypothesis: hugeGoal },
        { id: 'n-1', depth: 1, title: 'Child 1', hypothesis: 'h1', verdict: 'ok' },
      ],
      800
    );
    assert.ok(lineageText.length <= 800, 'compactLabLineage must strictly honor maxChars');
    assert.ok(!lineageText.includes('G'.repeat(50)), 'compactLabLineage must omit repeated root goal');
  });

  it('15. ignores baseline_* keys in extractPrimaryMetricValue, honors stepBudgetRatio in Phase A, filters seeds in schema, and recognizes n_seeds (M153, M154, M155)', async () => {
    const picked = extractPrimaryMetricValue(
      { baseline_val_bpb: 2.5, t6_mini_base_val_loss: 2.4, val_bpb: 1.95 },
      [{ key: 'val_bpb', direction: 'min' }]
    );
    assert.equal(picked?.key, 'val_bpb', 'Must ignore baseline_* and pick candidate metric (M153)');
    assert.equal(picked?.value, 1.95);

    // Phase A 35% step budget must NOT false-fail vs 100%-step baseline when no NaN/OOM/crash occurs (M155)
    const partialOk = evaluateFastScreenGate(
      { raw: { val_bpb: 1.38, tests_passed: true }, items: [{ key: 'val_bpb', numValue: 1.38 }], hardLimitViolated: false },
      { baselineMetrics: { val_bpb: 1.15 }, stepBudgetRatio: 0.35, maxDegradationPct: 3.0 }
    );
    assert.equal(partialOk.passed, true, '35%-step Phase A must not be compared directly against 100%-step baseline (M155)');

    // Still catches NaN/crash even when stepBudgetRatio < 0.85
    const partialNan = evaluateFastScreenGate(
      { raw: { val_bpb: Number.NaN }, hardLimitViolated: true },
      { baselineMetrics: { val_bpb: 1.15 }, stepBudgetRatio: 0.35 }
    );
    assert.equal(partialNan.passed, false);

    // n_seeds: 3 satisfies winner reproducibility check
    const winWithNSeeds = enforceWinnerReproducibility(
      { status: 'winner', verdict: 'Confirmed across n_seeds=3' },
      {
        isGpu: true,
        codeEnabled: true,
        phaseBCompleted: false,
        verifiedMetrics: { beatsBaselineCount: 1, raw: { n_seeds: 3, baseline_cache_hit: true } },
        reviewTier: 'full',
      }
    );
    assert.equal(winWithNSeeds.status, 'winner');

    // deriveLabMetricSchema ignores seeds=42 as hardLimit (M154)
    const schema = deriveLabMetricSchema('seeds=42 and val_bpb <= 1.15 and steps=1200');
    assert.equal(schema.some((s) => s.key === 'seeds' || s.key === 'steps'), false, 'seeds/steps must not pollute metricSchema (M154)');
    assert.equal(schema.some((s) => s.key === 'val_bpb'), true);

    // _syncBaselineFromMetrics parses flat t6_mini_base_* keys
    const tmp = makeTmp('quorum-flat-bl-');
    const store = new LabStore(tmp);
    const wt = path.join(tmp, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const eng = new LabEngine({ labStore: store, agyClient: { listModels: async () => ({ models: [] }), abortAll: () => 0 } });
    const lab = store.createLab({ title: 'Flat BL', goal: 'val_bpb < 1.2', worktreePath: wt });
    await eng._syncBaselineFromMetrics(lab, { id: 'n-1' }, { raw: { t6_mini_base_val_bpb: 1.22, t6_mini_base_tok_s: 34000 } });
    assert.equal(store.getLab(lab.id).baselineMetrics?.val_bpb, 1.22);
  });

  it('16. balances v2 priority in selectNextLabNode, hard-skips deepen/depth>3 WebScout, uses >=30m RESUME_TTL_MS, keeps winner panel merged & counts batch panel once', async () => {
    assert.ok(RESUME_TTL_MS >= 1_800_000);

    // Priority: depth=3 high beats depth=1 normal, while depth=6 high yields to depth=1 normal
    const tree = {
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
        { id: 'n-p1', status: 'promising', depth: 1, parentIds: ['n-root'] },
        { id: 'n-p2', status: 'promising', depth: 2, parentIds: ['n-p1'] },
        { id: 'n-d3-high', status: 'queued', depth: 3, parentIds: ['n-p2'], priority: 'high', createdAt: '2026-01-01T00:01:00Z' },
        { id: 'n-d1-norm', status: 'queued', depth: 1, parentIds: ['n-root'], priority: 'normal', createdAt: '2026-01-01T00:00:00Z' },
      ],
    };
    assert.equal(selectNextLabNode(tree).id, 'n-d3-high', 'High-priority leader child at depth=3 should outrank depth=1 normal');

    // Sync default 0.15% threshold between config.mjs, lab-accelerator.mjs and selectNextLabNode
    const drLabSmallGain = {
      metricSchema: [{ key: 'val_bpb', direction: 'min' }],
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
        { id: 'n-1', status: 'promising', depth: 1, parentIds: ['n-root'], metrics: [{ label: 'val_bpb', numValue: 1.0000 }] },
        { id: 'n-2', status: 'promising', depth: 2, parentIds: ['n-1'], metrics: [{ label: 'val_bpb', numValue: 0.9975 }] },
        { id: 'n-3', status: 'promising', depth: 3, parentIds: ['n-2'], metrics: [{ label: 'val_bpb', numValue: 0.9950 }] },
        { id: 'n-4-q', status: 'queued', depth: 4, parentIds: ['n-3'], createdAt: '2026-01-01T00:00:00Z' },
      ],
    };
    assert.equal(evaluateBranchDiminishingReturns(drLabSmallGain, drLabSmallGain.nodes[4]).shouldStop, false, '0.25% gain must continue under 0.15% default threshold');
    assert.equal(selectNextLabNode(drLabSmallGain)?.id, 'n-4-q', 'selectNextLabNode must sync with 0.15% default threshold');

    // Deepen/depth>3 WebScout hard skip even with explicit arXiv ref
    const skipDeepen = shouldSkipWebScoutForNode(
      { id: 'n-deep', title: 'Refine arxiv:2501.99999', hypothesis: 'Try arxiv:2501.99999 tuning', depth: 4 },
      { lab: { webResearchEnabled: true }, isDeepenNode: true }
    );
    assert.equal(skipDeepen.skip, true);

    // Unified QA+specialists panel even on isWinnerCandidate + agentCalls counted once per panel batch
    const tmp = makeTmp('quorum-panel-win-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'wt');
    try {
      const store = new LabStore(path.join(tmp, 'data'));
      const seenStatic = [];
      const seenSystem = [];
      const eng = new LabEngine({
        labStore: store,
        talentPool: {
          getState: async () => ({
            activeEmployees: [
              { roleId: 'lead', name: 'Lead', isChairman: true, enabled: true },
              { roleId: 'executor', name: 'Dev', enabled: true },
              { roleId: 'qa', name: 'QA', enabled: true },
              { roleId: 'ml_arch', name: 'Arch', isCustom: true, enabled: true, specialty: 'ML' },
              { roleId: 'gpu_sys', name: 'GPU', isCustom: true, enabled: true, specialty: 'CUDA' },
            ],
          }),
        },
        agyClient: {
          listModels: async () => ({ models: [] }),
          abortAll: () => 0,
          runPrompt: async ({ allowTools, jsonSchema, staticPrefix, systemPrompt }) => {
            seenStatic.push(String(staticPrefix || ''));
            seenSystem.push(String(systemPrompt || ''));
            if (allowTools) {
              return { text: 'QUORUM_METRICS: {"val_bpb": 1.05}', metrics: { totalTokens: 50, inputTokens: 40, outputTokens: 10 } };
            }
            if (jsonSchema?.properties?.reviews) {
              return {
                text: '{}',
                parsedJson: {
                  reviews: [
                    { roleId: 'qa', critique: 'QA ok' },
                    { roleId: 'ml_arch', critique: 'Arch ok' },
                    { roleId: 'gpu_sys', critique: 'GPU ok' },
                  ],
                },
                metrics: { totalTokens: 90, inputTokens: 60, cachedTokens: 20, outputTokens: 30, durationMs: 30 },
              };
            }
            return {
              text: '{}',
              parsedJson: { status: 'winner', verdict: 'Strong gain', spawnChildren: [] },
              metrics: { totalTokens: 40, inputTokens: 30, outputTokens: 10 },
            };
          },
        },
      });
      const lab = await eng.createLab({
        title: 'Unified Winner Panel',
        goal: 'Reduce val_bpb',
        contextMode: 'sandbox',
        codeEnabled: true,
        webResearchEnabled: false,
      });
      store.updateLab(lab.id, { baselineMetrics: { val_bpb: 1.2 } });
      const n1 = store.addNode(lab.id, { title: 'Winner Node', hypothesis: 'Beats baseline' });
      await eng._runNodeCycle(store.getLab(lab.id), n1, new AbortController().signal);
      const after = store.getLab(lab.id);
      assert.equal(after.telemetryTotals.agentCalls, 3, 'Dev(1) + Merged QA/Panel(1) + Lead(1) = 3 agentCalls');
      assert.ok(seenSystem.some((s) => s.includes('Участники панели:')), 'Panel membersDesc must live in systemPrompt for resume savings');
      assert.ok(seenStatic.every((s) => !s.includes('ПРОЕКТНАЯ ПАМЯТЬ') && !s.includes('_shared/INDEX.md')));
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
    }
  });
});
