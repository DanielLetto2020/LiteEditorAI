import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { BoardStore } from '../src/board-store.mjs';
import { shouldSkipWebScoutForNode } from '../src/lab-accelerator.mjs';
import {
  compactLabLineage,
  deriveLabMetricSchema,
  formatSpecialistNotesBudget,
  mergeLabMemory,
  recordResumeSession,
} from '../src/lab-engine.mjs';
import {
  buildIdeationBlacklist,
  buildProjectCodeIndex,
  compressTelegraph,
  dedupPromptBlocks,
  dedupSharedIndex,
  formatTelegraphBoardExport,
} from '../src/lab-telegraph.mjs';
import { ResourceScheduler } from '../src/resource-scheduler.mjs';
import {
  evaluateCalibratedFilter,
  hasConflictingNumericAnchors,
  isSemanticDuplicateNumSafe,
} from '../src/text-similarity.mjs';

const tempDirs = [];
function makeTmp(prefix = 'quorum-opt-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Quorum Optimizations (lab-e0d11e2c implementations)', () => {
  it('1. ResourceScheduler records probeStats.cacheHits > 0 on cached acquire and enforces liveFreeVram reserve', async () => {
    let gpuCalls = 0;
    const scheduler = new ResourceScheduler({
      pollIntervalMs: 15,
      snapshotCacheMs: 1000,
      liveCudaReserveMb: 512,
      probeGpu: async () => {
        gpuCalls += 1;
        return { available: true, gpus: [{ index: 0, name: 'RTX 2080S', utilPct: 10, usedMb: 2052, freeMb: 6140, totalMb: 8192 }] };
      },
      probeCpuRam: async () => ({ cpuCount: 12, load1: 0.5, cpuUtilPct: 10, freeRamMb: 50000, totalRamMb: 64000 }),
    });

    const cpu1 = await scheduler.acquire({ type: 'cpu', ownerId: 'lab-1' });
    const cpu2 = await scheduler.acquire({ type: 'cpu', ownerId: 'lab-2' });
    cpu1.release();
    cpu2.release();
    assert.ok(scheduler.probeStats.cacheHits >= 1, 'second CPU acquire within TTL must hit probe cache');

    // liveFreeVram 6140 - 512 reserve = 5628 MB effective free -> 5800 MB request must wait, 5400 MB passes
    let blockedGranted = false;
    const ac = new AbortController();
    const waitPromise = scheduler
      .acquire({ type: 'gpu', ownerId: 'gpu-big', vramMb: 5800, signal: ac.signal })
      .then(() => {
        blockedGranted = true;
      });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(blockedGranted, false);
    ac.abort();
    await assert.rejects(() => waitPromise, (e) => e?.name === 'AbortError');
    assert.ok(gpuCalls >= 1);
  });

  it('2. deriveLabMetricSchema ignores prose examples (cacheHits == 0, LEAD_RESUME_MAX_USES=10) while keeping real criteria', () => {
    const schema = deriveLabMetricSchema(
      '1) Все баги опираются на quorum/src/*.mjs. 2) accuracy >= 90%, p95_ms <= 200, nan == 0.',
      'Проверить нулевой cacheHits == 0 в probeStats, LEAD_RESUME_MAX_USES=10 -> 3, timeout=120000ms.'
    );
    const keys = schema.map((s) => s.key);
    assert.equal(keys.includes('cachehits'), false);
    assert.equal(keys.includes('lead_resume_max_uses'), false);
    assert.equal(keys.includes('timeout'), false);
    assert.ok(keys.includes('accuracy'));
    assert.ok(keys.includes('p95_ms'));
    assert.ok(keys.includes('nan'));
  });

  it('3. recordResumeSession keeps fresh fallback convId while deleting stale cache-miss same-conv sessions', () => {
    const map = new Map();
    recordResumeSession(
      map,
      'k1',
      { conversationId: 'conv-1', metrics: { inputTokens: 1000, cacheHitPct: 0 } },
      null,
      { usedConvId: '', nowMs: 1000 }
    );
    // Fallback to fresh conv-2 with cacheHitPct=0 must NOT wipe the new session
    recordResumeSession(
      map,
      'k1',
      { conversationId: 'conv-2', isResumed: false, metrics: { inputTokens: 1000, cacheHitPct: 0 } },
      map.get('k1'),
      { usedConvId: 'conv-1', nowMs: 2000 }
    );
    assert.equal(map.get('k1')?.convId, 'conv-2');
    assert.equal(map.get('k1')?.uses, 1);

    // Real same-conv cache miss (<15%) resets session
    recordResumeSession(
      map,
      'k1',
      { conversationId: 'conv-2', metrics: { inputTokens: 1000, cacheHitPct: 4 } },
      map.get('k1'),
      { usedConvId: 'conv-2', nowMs: 3000 }
    );
    assert.equal(map.has('k1'), false);
  });

  it('4. compactLabLineage and formatSpecialistNotesBudget preserve root, hardware anchors and tail Improvements', () => {
    const lineage = compactLabLineage(
      [
        { id: 'n-root', depth: 0, title: 'Root Goal' },
        { id: 'n-1', depth: 1, title: 'Branch 1', hypothesis: 'H1', verdict: 'VRAM limit 6140MB fp16 safe' },
        { id: 'n-2', depth: 2, title: 'Branch 2', hypothesis: 'H2'.repeat(180), verdict: 'OK' },
      ],
      360
    );
    assert.ok(lineage.startsWith('[0:Root Goal]'));
    assert.ok(lineage.length <= 360);

    const notes = formatSpecialistNotesBudget(
      [
        {
          emp: { name: 'QA', alias: '@qa' },
          text: `${'Детальный разбор метрик и рисков. '.repeat(25)}\nУлучшения: добавить тест PGID и кэш 1000ms.`,
        },
      ],
      420
    );
    assert.match(notes, /Улучшения:/);
    assert.match(notes, /PGID/);
  });

  it('5. Telegraph Memory/Board compression and number-safe deduplication avoid 50% false merges', () => {
    const raw =
      'В ходе эксперимента было установлено, что длинный --resume LEAD_RESUME_MAX_USES=10 раздувает контекст; при сжатии до 3 шагов экономия 21.47% в src/lab-engine.mjs; ограничение: нельзя терять envQuirks.';
    const compressed = compressTelegraph(raw, { tag: 'n-2', maxChars: 200 });
    assert.ok(compressed.length <= 200);
    assert.match(compressed, /21\.47%/);
    assert.match(compressed, /src\/lab-engine\.mjs/);
    assert.match(compressed, /\[n-2\]$/);

    assert.equal(
      hasConflictingNumericAnchors(
        'RTX 2080S free VRAM 6140 MB reserve 512 MB fp16',
        'RTX 2080S free VRAM 4096 MB reserve 512 MB fp16'
      ),
      true
    );
    assert.equal(
      isSemanticDuplicateNumSafe(
        'Лимит LEAD_RESUME_MAX_USES=10 снижает экономию до 4.77% в src/lab-engine.mjs',
        'Лимит LEAD_RESUME_MAX_USES=3 повышает экономию до 21.47% в src/lab-engine.mjs',
        0.5
      ),
      false
    );

    const store = new BoardStore(makeTmp('quorum-board-'));
    const proj = { id: 'p1', name: 'P1' };
    const c1 = store.addCardIfUnique(proj, { title: 'Ограничить batch=32 fp16', body: 'VRAM 5120 MB в src/lab-engine.mjs' });
    const c2 = store.addCardIfUnique(proj, { title: 'Ограничить batch=64 bf16', body: 'VRAM 7200 MB в src/lab-engine.mjs' });
    assert.ok(c1 && c2, 'different numeric/precision cards must not false-merge');

    const exported = formatTelegraphBoardExport(
      { title: 'Аудит Quorum', goal: 'Цель', criteria: 'Критерии >= 90%', memory: { provenBarriers: ['Лимит VRAM 6140MB'] } },
      {
        executive: 'Экономия -35.1% токенов.',
        leaders: [{ nodeId: 'n-7', status: 'winner', title: 'Гибрид', keyMetrics: [{ label: 'BillTok', value: '-35.1%' }] }],
      }
    );
    assert.ok(exported.body.length <= 2000 && exported.body.includes('-35.1%'));
    assert.match(exported.criteria, /90%/);

    const mergedMem = mergeLabMemory(null, { addNotes: [raw] });
    assert.ok(mergedMem.notes[0].length <= 260 && mergedMem.notes[0].includes('21.47%'));

    const deduped = dedupPromptBlocks({
      lineage: 'строка про дублирование в динамике\nуникальная строка 1',
      labMemoryBlock: 'строка про дублирование в динамике\nуникальная строка 2',
    });
    assert.equal(deduped.labMemoryBlock.includes('строка про дублирование'), false);
    assert.equal(deduped.labMemoryBlock.includes('уникальная строка 2'), true);

    const idxCompact = dedupSharedIndex(
      '# _shared/INDEX.md\n## Готовые модули (`_shared/`)\n- mod.py\n## Сохранённые Baseline-хэши\n- b1\n## Актуальные лидеры\n- w1',
      { hasBaselineBlock: true, hasLabMemory: true }
    );
    assert.match(idxCompact, /mod\.py/);
    assert.equal(idxCompact.includes('b1'), false);
  });

  it('6. buildProjectCodeIndex, buildIdeationBlacklist, calibrated hybrid filter and local-code web-scout skip', () => {
    const repo = makeTmp('quorum-idx-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'alpha.mjs'), 'export function runAlpha() {}\nexport const VAL = 1;\n', 'utf8');

    const codeIdx = buildProjectCodeIndex(repo, { relDirs: ['src'], maxChars: 1500 });
    assert.match(codeIdx, /src\/alpha\.mjs/);
    assert.match(codeIdx, /runAlpha/);

    const bl = buildIdeationBlacklist({
      deadNodes: [
        { title: 'Timeout branch', deadReason: 'Вызов превысил таймаут 120000ms' },
        { title: 'Плохая идея', deadReason: 'Ухудшила точность на 12% в src/alpha.mjs' },
      ],
    });
    assert.equal(bl.refs.length, 1, 'technical timeout must not be blacklisted');
    assert.match(bl.text, /Плохая идея/);

    // Numeric deepen & hybrid must pass evaluateCalibratedFilter
    const deepenPass = evaluateCalibratedFilter(
      {
        parentId: 'p1',
        title: 'Оптимизация кэша batch=64',
        hypothesis: 'Увеличить batch=64 и снизить latency на 15% через node --test',
        targetFiles: ['src/alpha.mjs'],
      },
      { existing: [{ id: 'p1', title: 'Оптимизация кэша batch=32', hypothesis: 'Тест batch=32 latency 10%' }] }
    );
    assert.equal(deepenPass.pass, true);

    const skipLocal = shouldSkipWebScoutForNode(
      { id: 'n-loc', title: 'Аудит src/lab-engine.mjs', hypothesis: 'Снизить токены в lab-engine.mjs', targetFiles: ['src/lab-engine.mjs'], depth: 1 },
      { lab: { webResearchEnabled: true } }
    );
    assert.equal(skipLocal.skip, true);
    assert.equal(skipLocal.reason, 'local_code_audit_no_web_needed');

    const keepCuda = shouldSkipWebScoutForNode(
      { id: 'n-gpu', title: 'CUDA kernel', hypothesis: 'Оптимизация triton в model.py', targetFiles: ['model.py'], depth: 1 },
      { lab: { webResearchEnabled: true } }
    );
    assert.equal(keepCuda.skip, false);
  });
});
