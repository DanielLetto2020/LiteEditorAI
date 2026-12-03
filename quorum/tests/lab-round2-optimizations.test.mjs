import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const QUORUM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

import {
  evaluateBranchDiminishingReturns,
  evaluateFastScreenGate,
  resolvePhaseModelProfile,
  shouldSkipWebScoutForNode,
} from '../src/lab-accelerator.mjs';
import {
  LabEngine,
  deriveLabMetricSchema,
  rebuildLabSummaryData,
  selectTournamentCrossoverPair,
} from '../src/lab-engine.mjs';
import { buildProjectCodeIndex, dedupPromptBlocks } from '../src/lab-telegraph.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { ResourceScheduler } from '../src/resource-scheduler.mjs';
import {
  cleanScientificQuery,
  findFuzzyCachedResearch,
  normalizeQueryKey,
  setCachedResearch,
} from '../src/web-research.mjs';
import {
  extractNumericAnchors,
  extractPathAnchors,
  hasConflictingNumericAnchors,
  hasConflictingPathAnchors,
  isSemanticDuplicateNumSafe,
} from '../src/text-similarity.mjs';
import { applyKnowledgePatch, createEmptyKnowledge, formatProjectMemoryForPrompt } from '../src/project-knowledge.mjs';
import { BoardStore } from '../src/board-store.mjs';

test('0.1 resolvePhaseModelProfile не подменяет пустой baseModel чужих провайдеров моделью Antigravity', () => {
  const codexDev = resolvePhaseModelProfile('developer', {
    baseModel: '',
    teamModel: 'gemini-4-hydrogen-high',
    provider: 'codex',
    depth: 1,
  });
  assert.equal(codexDev.model, '');

  const claudeLead = resolvePhaseModelProfile('lead', {
    baseModel: '',
    teamModel: 'gemini-4-hydrogen-high',
    chairmanModel: 'gemini-4-neon-high',
    provider: 'claude',
    isWinnerCandidate: true,
  });
  assert.equal(claudeLead.model, '');

  const agyLead = resolvePhaseModelProfile('lead', {
    baseModel: '',
    teamModel: 'gemini-4-hydrogen-high',
    chairmanModel: 'gemini-4-neon-high',
    provider: 'antigravity',
    isWinnerCandidate: true,
  });
  assert.equal(agyLead.model, 'gemini-4-neon-high');
});

test('0.2 evaluateFastScreenGate учитывает baselineMatchedStep при частичном бюджете и envOverrides сохранён в Self-Repair', () => {
  const res = evaluateFastScreenGate(
    {
      raw: { val_bpb: 1.31 },
      hardLimitViolated: false,
    },
    {
      baselineMetrics: { val_bpb: 1.3 },
      stepBudgetRatio: 0.35,
      baselineMatchedStep: true,
      maxDegradationPct: 3.0,
    }
  );
  assert.equal(res.passed, true);

  const src = fs.readFileSync(path.join(QUORUM_ROOT, 'src/lab-engine.mjs'), 'utf8');
  assert.match(src, /Stage:\s*`Self-Repair|Self-Repair скрипта Фазы A/i);
  assert.match(src, /envOverrides:\s*extraEnv/);
  assert.match(src, /baselineMatchedStep:/);
});

test('0.3 ResourceScheduler адаптивный TTL повышает cacheHits и pendingVramMb блокирует TOCTOU OOM', async () => {
  let probeCount = 0;
  const sched = new ResourceScheduler({
    pollIntervalMs: 2500,
    liveCudaReserveMb: 768,
    probeGpu: async () => {
      probeCount += 1;
      return {
        available: true,
        gpus: [{ index: 0, name: 'RTX 2080 SUPER', utilPct: 12, usedMb: 2052, freeMb: 6140, totalMb: 8192 }],
      };
    },
    probeCpuRam: async () => ({ cpuCount: 8, load1: 0.2, cpuUtilPct: 10, freeRamMb: 16384, totalRamMb: 32768 }),
  });

  assert.equal(sched.snapshotCacheMs, 3000);
  await sched._readLiveMetrics(false);
  await sched._readLiveMetrics(false);
  assert.equal(probeCount, 1);
  assert.equal(sched.probeStats.cacheHits, 1);

  const lease1 = await sched.acquire({ type: 'gpu', ownerId: 'job-1', vramMb: 3500 });
  const check = sched._canStartGpu({ vramMb: 2500 }, await sched._readLiveMetrics(false), sched._thresholds());
  assert.equal(check.ok, false);
  lease1.release();
});

test('0.4 LabStore корректно сериализует scheduleSave + flush и сохраняет актуальные данные', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-store-r2-'));
  try {
    const store = new LabStore(tmpDir);
    const lab = store.createLab({
      title: 'Store race check',
      goal: 'goal',
      criteria: 'criteria',
      projectId: 'p1',
      targetCycles: 5,
    });
    store.updateNode(lab.id, 'n-root', { title: 'Root v2' });
    store.scheduleSave(20);
    await new Promise((r) => setTimeout(r, 40));
    store.updateNode(lab.id, 'n-root', { title: 'Root v3' });
    await store.flushAsync();

    const reloaded = new LabStore(tmpDir);
    const got = reloaded.getLab(lab.id);
    assert.equal(got.nodes[0].title, 'Root v3');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('0.5 cleanScientificQuery и findFuzzyCachedResearch находят русские похожие запросы с тегами узлов', () => {
  const cleaned = cleanScientificQuery('[n-2-0da7] "Оптимизация кэша VRAM на RTX 2080"');
  assert.equal(cleaned, 'Оптимизация кэша VRAM на RTX 2080');

  const key = `scientific::quorum::${normalizeQueryKey('Виток 3: [H2] Оптимизация кэша VRAM памяти на RTX 2080')}`;
  const cache = setCachedResearch(
    {},
    key,
    { summary: 'cached', findings: [] },
    Date.now(),
    300,
    ['оптимизац', 'кэш', 'vram', 'памят', 'rtx', '2080']
  );
  const hit = findFuzzyCachedResearch(cache, {
    mode: 'scientific',
    projectName: 'quorum',
    query: '[n-4-abcd] Оптимизация кэша VRAM памяти для RTX 2080',
  });
  assert.ok(hit);
  assert.equal(hit.summary, 'cached');
});

test('1.1 PerSlotResumePool выдаёт независимые слоты при параллельном доступе и инвалидирует слот при ошибке', async () => {
  const engine = new LabEngine({
    agyClient: null,
    labStore: { getLab: () => null },
  });
  const map = new Map([
    ['k1', { convId: 'conv-0', uses: 1, lastAt: Date.now(), lastCtxTokens: 1000 }],
    ['k1::slot1', { convId: 'conv-1', uses: 1, lastAt: Date.now(), lastCtxTokens: 1000 }],
  ]);
  const seenConvs = [];
  let releaseFirst;
  const p1 = engine._withExclusiveResume(map, 'k1', { maxUses: 4, maxCtxTokens: 100000 }, async (conv) => {
    seenConvs.push(conv);
    await new Promise((r) => {
      releaseFirst = r;
    });
    return { conversationId: conv };
  });
  const p2 = engine._withExclusiveResume(map, 'k1', { maxUses: 4, maxCtxTokens: 100000 }, async (conv) => {
    seenConvs.push(conv);
    return { conversationId: conv };
  });
  await p2;
  releaseFirst();
  await p1;
  assert.deepEqual(seenConvs.sort(), ['conv-0', 'conv-1']);

  await assert.rejects(
    engine._withExclusiveResume(map, 'k1', { maxUses: 4, maxCtxTokens: 100000 }, async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }),
    /aborted/
  );
  assert.equal(map.has('k1'), false);
});

test('1.2 dedupPromptBlocks удаляет дубли между baselineRegistryBlock, sharedIndex и Памятью независимо от маркеров', () => {
  const res = dedupPromptBlocks({
    baselineRegistryBlock: '- val_bpb=1.30 на RTX 2080 SUPER при резерве 768MB в src/resource-scheduler.mjs',
    sharedIndexText: '• [n-1-fac9] val_bpb=1.30 на RTX 2080 SUPER при резерве 768MB в src/resource-scheduler.mjs\n- Уникальный модуль _shared/fast.mjs',
    labMemoryBlock: '- [env] val_bpb=1.30 на RTX 2080 SUPER при резерве 768MB в src/resource-scheduler.mjs',
  });
  assert.ok(!res.sharedIndexText.includes('val_bpb=1.30'));
  assert.ok(res.sharedIndexText.includes('Уникальный модуль _shared/fast.mjs'));
  assert.equal(res.labMemoryBlock, '');
});

test('2.1 extractNumericAnchors игнорирует [n-...] и :L123, нормализует RU/EN единицы, а pathAnchors отличает пути', () => {
  const a = extractNumericAnchors('[n-1-fac9] лимит 512 МБ в src/resource-scheduler.mjs:L306');
  const b = extractNumericAnchors('лимит 512MB в src/resource-scheduler.mjs:L410');
  assert.equal(a.has('512mb'), true);
  assert.equal(a.has('306'), false);
  assert.equal(hasConflictingNumericAnchors('[n-1-fac9] лимит 512 МБ', '[n-2-abcd] лимит 512MB'), false);
  assert.equal(isSemanticDuplicateNumSafe('Оптимизация кэша 512 МБ [n-1-fac9]', 'Оптимизация кэша 512MB [n-2-abcd]'), true);

  const pa = extractPathAnchors('Фикс кэша в src/resource-scheduler.mjs:L306');
  const pb = extractPathAnchors('Фикс кэша в src/lab-store.mjs:L120');
  assert.equal(pa.has('src/resource-scheduler.mjs'), true);
  assert.equal(pb.has('src/lab-store.mjs'), true);
  assert.equal(hasConflictingPathAnchors('Фикс в src/resource-scheduler.mjs', 'Фикс в src/lab-store.mjs'), true);
});

test('2.2 applyKnowledgePatch не теряет важные цифры при >320 симв., а formatProjectMemoryForPrompt не дублирует Стек:', () => {
  const kn = createEmptyKnowledge('quorum-self', process.cwd(), 'Quorum');
  kn.stack = [{ file: 'package.json', label: 'Node.js / JS', details: 'Node.js / JS' }];
  const longNote = `${'В ходе эксперимента было установлено, что длинное вступление мешает чтению. '.repeat(5)} Ограничение: в src/resource-scheduler.mjs reserveMb>=1024MB без OOM.`;
  const patched = applyKnowledgePatch(kn, {
    addBarriers: [longNote],
    addEnvQuirks: ['Стек: Node.js ESM без внешних зависимостей'],
  });
  const saved = patched.knowledge.shelves.barriers[0].text;
  assert.ok(saved.length <= 320);
  assert.ok(saved.includes('1024MB'));
  assert.ok(saved.includes('src/resource-scheduler.mjs'));

  const promptMem = formatProjectMemoryForPrompt(patched.knowledge, {
    maxChars: 1600,
    query: 'src/resource-scheduler.mjs reserveMb OOM',
  });
  const stackOccurrences = promptMem.match(/Стек:/g) || [];
  assert.equal(stackOccurrences.length, 1);
  assert.ok(promptMem.includes('1024MB'));
});

test('2.3 rebuildLabSummaryData сохраняет files, BoardStore учитывает criteria/пути, exportToBoard возвращает совпавшую карточку', () => {
  const summary = rebuildLabSummaryData({
    title: 'Lab',
    goal: 'Goal',
    completedCycles: 1,
    nodes: [
      { id: 'n-root', status: 'root' },
      {
        id: 'n-1-aaaa',
        title: 'Leader',
        status: 'winner',
        verdict: 'Done',
        files: ['experiments/n-1-aaaa/run.mjs'],
        metrics: [],
      },
    ],
  });
  assert.deepEqual(summary.leaders[0].files, ['experiments/n-1-aaaa/run.mjs']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-board-r2-'));
  try {
    const board = new BoardStore({ dataDir: tmpDir });
    const proj = { id: 'p-test', repoPath: '' };
    const c1 = board.addCardIfUnique(proj, {
      title: 'Фикс кэша',
      body: 'Оптимизировать чтение метрик в проекте',
      criteria: 'Файл src/resource-scheduler.mjs, hit >= 50%',
      source: { kind: 'node', sessionId: 'lab-1' },
    });
    const c2 = board.addCardIfUnique(proj, {
      title: 'Фикс записи',
      body: 'Оптимизировать сохранение состояния в проекте',
      criteria: 'Файл src/lab-store.mjs, 0 гонок',
      source: { kind: 'node', sessionId: 'lab-2' },
    });
    assert.ok(c1 && c2 && c1.id !== c2.id);

    const engine = new LabEngine({
      agyClient: null,
      labStore: {
        getLab: () => ({
          id: 'lab-2',
          title: 'Фикс записи',
          goal: 'Goal 2',
          criteria: 'Файл src/lab-store.mjs, 0 гонок',
          projectId: 'p-test',
          nodes: [],
          summary: {
            executive: 'Фикс в src/lab-store.mjs',
            leaders: [],
          },
        }),
      },
      boardStore: board,
      projectStore: { getProject: () => proj },
      broadcast: () => {},
    });
    const exported = engine.exportToBoard('lab-2');
    assert.equal(exported.id, c2.id);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3.1 deriveLabMetricSchema отфильтровывает workers/n_seeds/max_chars и сохраняет val_bpb и top_1_acc', () => {
  const schema = deriveLabMetricSchema(
    'workers=4, n_seeds=3, max_chars<=320, val_bpb<=1.25, top_1_acc>=0.85, max_throughput>=120',
    ''
  );
  const keys = schema.map((s) => s.key);
  assert.equal(keys.includes('workers'), false);
  assert.equal(keys.includes('n_seeds'), false);
  assert.equal(keys.includes('max_chars'), false);
  assert.equal(keys.includes('val_bpb'), true);
  assert.equal(keys.includes('top_1_acc'), true);
  assert.equal(keys.includes('max_throughput'), true);
});

test('3.2 кроссовер по дельте при concurrency>1, защита гибридов, RU-метки и skip web-scout при 1 точном источнике', () => {
  const lab = {
    concurrency: 2,
    completedCycles: 7,
    lastCrossoverCycle: 1,
    nodes: [
      { id: 'n-1', depth: 1, status: 'winner', parentIds: ['n-root'], title: 'GPU scheduler cache', hypothesis: 'gpu cache' },
      { id: 'n-2', depth: 1, status: 'winner', parentIds: ['n-root'], title: 'Prompt telegraph memory', hypothesis: 'prompt memory' },
      { id: 'n-3', depth: 2, edgeKind: 'hybrid', status: 'winner', parentIds: ['n-1', 'n-2'], title: 'Hybrid' },
    ],
  };
  const pair = selectTournamentCrossoverPair(lab, { everyCycles: 6 });
  assert.ok(pair);

  const dr = evaluateBranchDiminishingReturns(
    {
      nodes: [
        { id: 'n-1', depth: 1, status: 'winner', parentIds: ['n-root'], metrics: [{ label: 'время', value: '100мс' }] },
        { id: 'n-2', depth: 2, status: 'winner', parentIds: ['n-1'], metrics: [{ label: 'время', value: '100мс' }] },
        { id: 'n-3', depth: 3, edgeKind: 'hybrid', status: 'queued', parentIds: ['n-1', 'n-2'] },
      ],
    },
    { id: 'n-3', depth: 3, edgeKind: 'hybrid', status: 'queued', parentIds: ['n-1', 'n-2'] }
  );
  assert.equal(dr.shouldStop, false);

  const webSkip = shouldSkipWebScoutForNode(
    {
      id: 'n-9',
      depth: 1,
      title: 'FlashAttention kv cache quantization',
      hypothesis: 'FlashAttention kv cache quantization benchmark',
    },
    {
      lab: { webResearchEnabled: true },
      verifiedSources: {
        sources: [
          {
            title: 'FlashAttention kv cache quantization',
            url: 'https://example.com/fa',
            insight: 'FlashAttention kv cache quantization benchmark results',
          },
        ],
      },
    }
  );
  assert.equal(webSkip.skip, true);
  assert.equal(webSkip.reason, 'topic_covered_by_session_cache');
});

test('3.3 buildProjectCodeIndex приоритизирует файлы из goalText в лимите <= 1500 симв. и кэшируется', () => {
  const root = QUORUM_ROOT;
  const idx = buildProjectCodeIndex(root, {
    relDirs: ['src'],
    maxChars: 1500,
    goalText: 'Проверить board-store.mjs addCardIfUnique и resource-scheduler.mjs',
  });
  assert.ok(idx.startsWith('CODE_INDEX:'));
  assert.ok(idx.length <= 1500);
  assert.ok(idx.includes('board-store.mjs'));
  assert.ok(idx.includes('resource-scheduler.mjs'));

  const idxCached = buildProjectCodeIndex(root, {
    relDirs: ['src'],
    maxChars: 1500,
    goalText: 'Проверить board-store.mjs addCardIfUnique и resource-scheduler.mjs',
  });
  assert.equal(idxCached, idx);
});
