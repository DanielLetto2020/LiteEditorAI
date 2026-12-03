import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyStoppingRuleToQueuedBranches,
  resolvePhaseModelProfile,
} from '../src/lab-accelerator.mjs';
import {
  LabEngine,
  deriveLabMetricSchema,
  recordResumeSession,
  resolveResumeCandidate,
} from '../src/lab-engine.mjs';
import {
  buildIdeationBlacklist,
  buildProjectCodeIndex,
  formatTelegraphBoardExport,
} from '../src/lab-telegraph.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { ResourceScheduler } from '../src/resource-scheduler.mjs';
import { extractNumericAnchors, isSemanticDuplicateNumSafe } from '../src/text-similarity.mjs';
import { createEmptyKnowledge, formatProjectMemoryForPrompt } from '../src/project-knowledge.mjs';

const QUORUM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('0.1 ResourceScheduler: single-flight _inFlightForceProbe, lazy CUDA overhead и strict GPU блокирует CPU', async () => {
  let gpuProbeCalls = 0;
  let releaseGpuProbe;
  const sched = new ResourceScheduler({
    pollIntervalMs: 2500,
    liveCudaReserveMb: 768,
    cudaContextOverheadMb: 400,
    probeGpu: () =>
      new Promise((resolve) => {
        gpuProbeCalls += 1;
        if (gpuProbeCalls === 1) {
          releaseGpuProbe = () =>
            resolve({
              available: true,
              gpus: [{ index: 0, name: 'RTX 2080 SUPER', utilPct: 10, usedMb: 1200, freeMb: 6992, totalMb: 8192 }],
            });
          setTimeout(releaseGpuProbe, 15);
        } else {
          resolve({
            available: true,
            gpus: [{ index: 0, name: 'RTX 2080 SUPER', utilPct: 10, usedMb: 1200, freeMb: 6992, totalMb: 8192 }],
          });
        }
      }),
    probeCpuRam: async () => ({ cpuCount: 8, load1: 0.2, cpuUtilPct: 10, freeRamMb: 16384, totalRamMb: 32768 }),
  });

  // Заполняем не-force кэш сначала
  const warm = await sched._readLiveMetrics(false);
  assert.ok(warm.gpu.available);
  assert.equal(gpuProbeCalls, 1);

  // Два параллельных acquire({ type: 'gpu' }) обязаны вызвать force=true и скоалесцироваться в 1 _inFlightForceProbe
  const acq1 = sched.acquire({ type: 'gpu', ownerId: 'gpu-1', vramMb: 4000, strict: true });
  const pForce = sched._readLiveMetrics(true);
  const [lease1] = await Promise.all([acq1, pForce]);
  assert.equal(gpuProbeCalls, 2);
  assert.ok(sched.probeStats.coalesced >= 1);

  // Lazy CUDA check: activeReserved=4000 + req=4000 + overhead=400 = 8400 > 8192 totalMb
  const lazyCheck = sched._canStartGpu(
    { vramMb: 4000 },
    { gpu: { available: true, gpus: [{ index: 0, utilPct: 10, usedMb: 1200, freeMb: 6992, totalMb: 8192 }] } },
    sched._thresholds()
  );
  assert.equal(lazyCheck.ok, false);

  // Strict GPU-слот блокирует старт нового CPU-слота
  const cpuCheck = sched._canStartCpu({ strict: false }, await sched._readLiveMetrics(false), sched._thresholds());
  assert.equal(cpuCheck.ok, false);
  lease1.release();
});

test('0.2 LabStore.flushAsync сериализует записи через shouldCommit и не теряет финальное состояние', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-store-r3-'));
  try {
    const store = new LabStore(tmpDir);
    const lab = store.createLab({
      title: 'FlushAsync check',
      goal: 'goal',
      criteria: 'criteria',
      projectId: 'p1',
      targetCycles: 5,
    });
    store.updateNode(lab.id, 'n-root', { title: 'Step A' });
    store.scheduleSave(30);
    store.updateNode(lab.id, 'n-root', { title: 'Step B (Final)' });
    await store.flushAsync();

    const reloaded = new LabStore(tmpDir);
    assert.equal(reloaded.getLab(lab.id).nodes[0].title, 'Step B (Final)');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('0.3 resolveResumeCandidate сбрасывает кэш при смене inputHash/epoch и _withExclusiveResume передаёт slotKey', async () => {
  const map = new Map();
  recordResumeSession(
    map,
    'k1',
    { conversationId: 'conv-abc', metrics: { inputTokens: 500, outputTokens: 100, cacheHitPct: 80 } },
    null,
    { inputHash: 'hash-1', epoch: 1 }
  );
  assert.equal(resolveResumeCandidate(map, 'k1', { inputHash: 'hash-1', epoch: 1 }), 'conv-abc');
  assert.equal(resolveResumeCandidate(map, 'k1', { inputHash: 'hash-2', epoch: 1 }), '');
  assert.equal(resolveResumeCandidate(map, 'k1', { inputHash: 'hash-1', epoch: 2 }), '');

  const engine = new LabEngine({ agyClient: null, labStore: { getLab: () => null } });
  const gotSlotKeys = [];
  await engine._withExclusiveResume(map, 'lab-x::agy::neon', { inputHash: 'hash-1' }, async (_conv, slotKey) => {
    gotSlotKeys.push(slotKey);
    return { conversationId: 'conv-slot-0', metrics: { cacheHitPct: 90 } };
  });
  assert.equal(gotSlotKeys[0], 'lab-x::agy::neon');
});

test('0.4 deriveLabMetricSchema отфильтровывает 6+ техприсваиваний до items<6 и корректно парсит multiline метрики', () => {
  const crit = [
    'd_model=256, n_layer=6, n_head=8, cap=3, workers=4, batch_size=32, port=0',
    'ttft_p95_ms<=45, v2_tok_s>=120, val_bpb<=1.20',
  ].join('\n');
  const schema = deriveLabMetricSchema(crit, '');
  const keys = schema.map((s) => s.key);
  assert.equal(keys.includes('d_model'), false);
  assert.equal(keys.includes('cap'), false);
  assert.equal(keys.includes('ttft_p95_ms'), true);
  assert.equal(keys.includes('v2_tok_s'), true);
  assert.equal(keys.includes('val_bpb'), true);
});

test('1.1/1.2 fast_path_lead и panel_review подключены в lab-engine.mjs, а sharedStatic в seed не содержит seedDynamicCtx и <=28k', () => {
  const engineSrc = fs.readFileSync(path.join(QUORUM_ROOT, 'src/lab-engine.mjs'), 'utf8');
  assert.match(engineSrc, /resolvePhaseModelProfile\('panel_review'/);
  assert.match(engineSrc, /resolvePhaseModelProfile\('fast_path_lead'/);
  assert.match(engineSrc, /const seedDynamicCtx = \[seedCodeIndex, seedBlacklist\?\.text \|\| '', webBrief\]/);
  assert.match(engineSrc, /\.slice\(0,\s*28000\)/);

  const prof = resolvePhaseModelProfile('fast_path_lead', {
    baseModel: 'gemini-4-neon-high',
    teamModel: 'gemini-4-hydrogen-medium',
    chairmanModel: 'gemini-4-neon-high',
    provider: 'antigravity',
    deriveModelFn: (m, eff) => m.replace(/-(high|medium|low)$/i, `-${eff}`),
  });
  assert.equal(prof.effort, 'low');
  assert.equal(prof.model, 'gemini-4-hydrogen-low');
});

test('1.3 applyStoppingRuleToQueuedBranches не отсекает независимые branch-ветки 1-го уровня', () => {
  const updates = [];
  const fakeLab = {
    nodes: [
      { id: 'n-root', status: 'root', depth: 0 },
      { id: 'n-parent', status: 'winner', depth: 1, parentIds: ['n-root'], metrics: [{ label: 'val_bpb', value: '1.30' }] },
      { id: 'n-b1', status: 'queued', edgeKind: 'branch', depth: 1, parentIds: ['n-root'] },
    ],
  };
  const fakeStore = {
    getLab: () => fakeLab,
    updateNode: (_id, nodeId, patch) => updates.push({ nodeId, patch }),
  };
  const pruned = applyStoppingRuleToQueuedBranches(fakeStore, 'lab-1');
  assert.deepEqual(pruned, []);
  assert.equal(updates.length, 0);
});

test('2.1 extractNumericAnchors очищает диапазоны без L (:5585-5800) для корректной дедупликации', () => {
  const anchors = extractNumericAnchors('Роутинг fast_path_lead в src/lab-engine.mjs:5585-5800 даёт -44% Neon');
  assert.equal(anchors.has('5585'), false);
  assert.equal(anchors.has('5800'), false);
  assert.equal(anchors.has('-44%'), true);

  assert.equal(
    isSemanticDuplicateNumSafe(
      'Роутинг fast_path_lead в src/lab-engine.mjs:5585-5800 экономит 44% Neon',
      'Роутинг fast_path_lead в src/lab-engine.mjs:5810-5900 экономит 44% Neon'
    ),
    true
  );
});

test('2.2 formatProjectMemoryForPrompt не теряет невлезшие pinned-записи из обычных полок', () => {
  const kn = createEmptyKnowledge('p-pin', process.cwd(), 'PinTest');
  kn.shelves.rules.push(
    { id: 'r1', shelf: 'rules', text: 'Правило первое: проверка резерва 1024MB на RTX 2080 для стабильности.', pinned: true },
    { id: 'r2', shelf: 'rules', text: 'Правило второе (UNIQUE_OVERFLOW_TOKEN): обязательно сохранять envOverrides в Self-Repair.', pinned: true },
    { id: 'r3', shelf: 'rules', text: 'Правило третье (OVERFLOW_2): сериализовать _save через queue.', pinned: true }
  );
  // Маленький общий лимит -> pinnedCap = 180 симв. (влезет только r1, а r2 должен остаться доступен на полке rules!)
  const formatted = formatProjectMemoryForPrompt(kn, { maxChars: 650 });
  assert.ok(formatted.includes('Правило первое'));
  assert.ok(formatted.includes('UNIQUE_OVERFLOW_TOKEN'));
});

test('2.3 formatTelegraphBoardExport сохраняет хвост Ограничения и Артефакт при >2000 симв., а lab-engine использует compressTelegraph', () => {
  const longWhy = 'Очень подробный разбор результатов эксперимента и замеров '.repeat(12);
  const exported = formatTelegraphBoardExport(
    {
      title: 'Длинная лаборатория',
      memory: { provenBarriers: ['НЕЛЬЗЯ пускать GPU при freeMb < 1024MB [n-1]'] },
    },
    {
      executive: 'Итоговый отчёт по всем веткам',
      leaders: [
        { nodeId: 'n-1', status: 'winner', title: 'Leader 1', why: longWhy, files: ['experiments/n-1/metrics.json'], keyMetrics: [] },
        { nodeId: 'n-2', status: 'winner', title: 'Leader 2', why: longWhy, files: ['experiments/n-2/run.mjs'], keyMetrics: [] },
        { nodeId: 'n-3', status: 'winner', title: 'Leader 3', why: longWhy, files: ['experiments/n-3/sim.mjs'], keyMetrics: [] },
      ],
    }
  );
  assert.ok(exported.body.length <= 2000);
  assert.ok(exported.body.includes('Ограничения:'));
  assert.ok(exported.body.includes('1024MB'));
  assert.ok(exported.body.includes('Артефакт: experiments/n-1/metrics.json'));

  const engineSrc = fs.readFileSync(path.join(QUORUM_ROOT, 'src/lab-engine.mjs'), 'utf8');
  assert.doesNotMatch(engineSrc, /addBarriers\.push\(\s*`\[\$\{node\.id\}\]/);
  assert.doesNotMatch(engineSrc, /addBuildingBlocks\.push\(\s*`\[\$\{node\.id\}\]/);
});

test('3.1 buildProjectCodeIndex парсит методы ES6-классов (например acquire, addCardIfUnique) в лимите <= 1500 симв.', () => {
  const idx = buildProjectCodeIndex(QUORUM_ROOT, {
    relDirs: ['src'],
    maxChars: 1500,
    goalText: 'Аудит resource-scheduler.mjs acquire и board-store.mjs addCardIfUnique',
  });
  assert.ok(idx.length <= 1500);
  assert.ok(idx.includes('acquire'));
  assert.ok(idx.includes('addCardIfUnique'));
});

test('3.2 buildIdeationBlacklist включает projectBarriers и карточки Доски, а seed использует minVerifiability: 0.3', () => {
  const bl = buildIdeationBlacklist({
    deadNodes: [{ title: 'Dead 1', deadReason: 'не сработало' }],
    projectBarriers: ['Проектный барьер: запрещён polling без TTL в src/resource-scheduler.mjs'],
    boardCards: [
      { title: 'Отклонённая идея Доски', body: 'Дублирует cachedSnapshot логику', column: 'rejected' },
      { title: 'Активная идея', body: 'Не должна попасть в blacklist', column: 'backlog' },
    ],
  });
  assert.ok(bl.text.includes('Проектный барьер'));
  assert.ok(bl.text.includes('Отклонённая идея Доски'));
  assert.equal(bl.text.includes('Активная идея'), false);

  const engineSrc = fs.readFileSync(path.join(QUORUM_ROOT, 'src/lab-engine.mjs'), 'utf8');
  assert.match(engineSrc, /deadEnds:\s*seedDeadEnds,\s*existing:\s*seedExisting,[\s\S]*?minVerifiability:\s*0\.3/);
});
