import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { computeLabLayout, filterCollapsedSubtrees } from '../public/js/lab.js';
import {
  LabEngine,
  applyLabPruneNodes,
  assertLabProtectedCoreClean,
  compactLabReport,
  computeLabTelemetry,
  deriveLabStepModel,
  formatLabModelMeta,
  pruneOrphanQueuedNodes,
  rebuildLabSummaryData,
  resolveLabExperimentDir,
  selectNextLabNode,
  shouldPauseLabAfterCycle,
} from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { createQuorumApp } from '../src/server.mjs';
import { TalentPool } from '../src/talent-pool.mjs';

const tempDirs = [];
const activeServers = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-lab-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.QUORUM_DATA_DIR;
  delete process.env.QUORUM_WORKTREES_DIR;
  delete process.env.QUORUM_PROJECTS_ROOT;
  delete process.env.QUORUM_EMBEDDED_MODE;
  while (activeServers.length) {
    const srv = activeServers.pop();
    await new Promise((resolve) => srv.close(resolve));
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('LabStore, LabEngine, security guards & computeLabLayout', () => {
  it('enforces dead-branch freeze, hybrid parents, cycle limits, sandbox & Protected Core guards', async () => {
    const tmp = makeTempDir();
    const store = new LabStore(tmp);
    const lab = store.createLab({
      title: 'Archive Bench',
      goal: 'Найти лучший формат сжатия JSON логов',
      criteria: 'ratio >= 4x, decode < 50ms',
      cyclesPerBatch: 3,
      maxDepth: 4,
      maxNodes: 20,
    });
    assert.equal(lab.nodes.length, 1);
    assert.equal(lab.nodes[0].id, 'n-root');

    const h1 = store.addNode(lab.id, { parentIds: ['n-root'], title: 'Zstd + Dictionary', hypothesis: 'Обучить общий словарь' });
    const h2 = store.addNode(lab.id, { parentIds: ['n-root'], title: 'Brotli Level 9', hypothesis: 'Макс сжатие' });
    const h3 = store.addNode(lab.id, { parentIds: ['n-root'], title: 'Raw Gzip', hypothesis: 'Базовая линия' });

    // Помечаем h3 тупиком -> ни addNode от него, ни selectNextLabNode его не выберут
    store.updateNode(lab.id, h3.id, { status: 'dead', deadReason: 'Медленно на потоке' });
    assert.throws(
      () => store.addNode(lab.id, { parentIds: [h3.id], title: 'Gzip Fast', hypothesis: 'sub' }),
      /мёртвую/i
    );

    // M32: selectNextLabNode пропускает dead-узлы и берёт queued с высоким приоритетом
    store.updateNode(lab.id, h2.id, { priority: 'high' });
    const picked = selectNextLabNode(store.getLab(lab.id));
    assert.equal(picked.id, h2.id);

    // Если принудительно передан граф с dead-узлом и queued-потомком от dead-родителя — возвращает null
    const deadOnly = {
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
        { id: 'n-d', status: 'dead', depth: 1, parentIds: ['n-root'] },
        { id: 'n-d-child', status: 'queued', depth: 2, parentIds: ['n-d'] },
      ],
    };
    assert.equal(selectNextLabNode(deadOnly), null);

    // Гибридный узел от двух перспективных родителей
    store.updateNode(lab.id, h1.id, { status: 'promising' });
    store.updateNode(lab.id, h2.id, { status: 'promising' });
    const hyb = store.addNode(lab.id, {
      parentIds: [h1.id, h2.id],
      title: 'Hybrid Prefilter + Zstd',
      hypothesis: 'Комбинация префильтра и словаря',
    });
    assert.equal(hyb.depth, 2);
    assert.equal(
      store.getLab(lab.id).edges.filter((e) => e.to === hyb.id && e.kind === 'hybrid').length,
      2
    );

    // Проверка formatLabModelMeta (модель и effort для живой визуализации)
    const hyMeta = formatLabModelMeta('gemini-4-hydrogen-high');
    assert.equal(hyMeta.modelLabel, 'Gemini 4 Hydrogen');
    assert.equal(hyMeta.effort, 'High');
    assert.equal(hyMeta.badge, 'Hydrogen · High');
    assert.equal(formatLabModelMeta('gemini-4-neon-xhigh').badge, 'Neon · XHigh');

    // Проверка compactLabReport и deriveLabStepModel (голова + хвост с цифрами и effort routing)
    const longRep = `${'H'.repeat(300)} ${'M'.repeat(400)} FINAL_METRICS: 19ms 6.8x`;
    const compacted = compactLabReport(longRep, 260);
    assert.ok(compacted.startsWith('HHH'));
    assert.ok(compacted.includes('FINAL_METRICS: 19ms 6.8x'));
    assert.ok(compacted.includes('пропущено'));
    assert.equal(compactLabReport('short report', 260), 'short report');
    assert.equal(deriveLabStepModel('gemini-4-hydrogen-high', 'medium'), 'gemini-4-hydrogen-medium');
    assert.equal(deriveLabStepModel('gemini-4-neon-xhigh', 'medium'), 'gemini-4-neon-medium');

    // Проверка приоритета selectNextLabNode: pinnedByUser > priority high > depth 1 > priority normal > depth 2
    const prioTree = {
      nodes: [
        { id: 'n-root', status: 'root', depth: 0, parentIds: [] },
        { id: 'n-d2-high', status: 'queued', depth: 2, parentIds: ['n-root'], priority: 'high', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'n-d1-norm', status: 'queued', depth: 1, parentIds: ['n-root'], priority: 'normal', createdAt: '2026-01-01T00:01:00Z' },
      ],
    };
    assert.equal(selectNextLabNode(prioTree).id, 'n-d2-high');
    prioTree.nodes[2].pinnedByUser = true;
    assert.equal(selectNextLabNode(prioTree).id, 'n-d1-norm');

    // Проверка goalMode ('single' vs 'multi') и безопасного авто-прунинга очереди (applyLabPruneNodes)
    const multiLab = store.createLab({ title: 'Multi', goal: 'Пакет решений', contextMode: 'self' });
    assert.equal(multiLab.goalMode, 'multi');
    const m1 = store.addNode(multiLab.id, { parentIds: ['n-root'], title: 'Opt A' });
    const m2 = store.addNode(multiLab.id, { parentIds: ['n-root'], title: 'Opt B' });
    const m3Dup = store.addNode(multiLab.id, { parentIds: ['n-root'], title: 'Opt B dup' });
    store.updateNode(multiLab.id, m1.id, { status: 'winner', verdict: 'Win A' });
    store.updateNode(multiLab.id, m2.id, { status: 'winner', verdict: 'Win B' });
    assert.equal(
      store.getLab(multiLab.id).nodes.filter((n) => n.status === 'winner').length,
      2,
      'В режиме multi оба победителя должны сохраняться'
    );
    const pruned = applyLabPruneNodes(store, multiLab.id, ['n-root', m1.id, m3Dup.id], m2.id, 'Дубликат Opt B');
    assert.deepEqual(pruned, [m3Dup.id], 'Прунинг должен закрывать только queued-узлы');
    assert.equal(store.getLab(multiLab.id).nodes.find((n) => n.id === m3Dup.id).status, 'dead');
    assert.equal(store.getLab(multiLab.id).nodes.find((n) => n.id === m1.id).status, 'winner');

    // Пакетный экспорт всех победителей в Рой + выборочный экспорт по nodeIds
    const multiAppEngine = new LabEngine({ agyClient: { abortAll: () => {} }, labStore: store });
    const swarmAll = await multiAppEngine.exportToSwarm(multiLab.id, '', { allWinners: true });
    assert.ok(swarmAll.prompt.includes('Opt A') && swarmAll.prompt.includes('Opt B'));

    store.updateNode(multiLab.id, m1.id, { files: ['experiments/opt-a/bench.mjs'] });
    store.appendFeed(multiLab.id, { role: 'dev', text: 'bench', durationMs: 4200, tokens: 1500 });
    const telLab = store.getLab(multiLab.id);
    const tel = computeLabTelemetry(telLab);
    assert.equal(tel.totalTokens, 1500);
    assert.equal(tel.totalDurationMs, 4200);
    assert.equal(tel.agentCalls, 1);
    assert.equal(tel.uniqueFilesCount, 1);
    const rebuilt = rebuildLabSummaryData(telLab);
    assert.equal(rebuilt.telemetry.totalTokens, 1500);
    assert.ok(rebuilt.markdown.includes('Ресурсы и артефакты'));

    const swarmSelected = await multiAppEngine.exportToSwarm(multiLab.id, '', { nodeIds: [m1.id] });
    assert.ok(swarmSelected.prompt.includes('выбранных R&D-решений'));
    assert.ok(swarmSelected.prompt.includes('Opt A') && !swarmSelected.prompt.includes('Opt B'));

    // Проверка восстановления зависшего running-статуса при перезапуске LabStore
    store.updateNode(lab.id, h1.id, { status: 'running' });
    store.updateLab(lab.id, { status: 'running', activeNodeId: h1.id });
    const recoveredStore = new LabStore(tmp);
    const recoveredLab = recoveredStore.getLab(lab.id);
    assert.equal(recoveredLab.status, 'paused');
    assert.equal(recoveredLab.activeNodeId, null);
    assert.equal(recoveredLab.nodes.find((n) => n.id === h1.id).status, 'queued');

    // M33: проверка паузы строго по targetCycles
    assert.equal(shouldPauseLabAfterCycle(2, 3), false);
    assert.equal(shouldPauseLabAfterCycle(3, 3), true);
    assert.equal(shouldPauseLabAfterCycle(4, 3), true);

    // M34: проверка escape из worktree песочницы эксперимента
    const wtRoot = path.join(tmp, 'wt', 'lab-1');
    const safeExp = resolveLabExperimentDir(wtRoot, 'n-1-abcd');
    assert.ok(safeExp.startsWith(path.resolve(wtRoot, 'experiments') + path.sep));
    assert.throws(() => resolveLabExperimentDir(wtRoot, '../../outside'), /пределы/);
    assert.throws(() => resolveLabExperimentDir(wtRoot, '..'), /пределы/);
    assert.throws(() => resolveLabExperimentDir(wtRoot, '.'), /пределы/);

    // M35: Protected Core больше не используется после встраивания в LiteEditor
    assert.doesNotThrow(() => assertLabProtectedCoreClean('project', ['src/agy-client.mjs']));
    assert.deepEqual(assertLabProtectedCoreClean('sandbox', ['src/lab-engine.mjs']), { ok: true, violations: [] });

    // Проверка computeLabLayout: 0 перекрытий карточек на одном depth
    const layout = computeLabLayout(store.getLab(lab.id).nodes, store.getLab(lab.id).edges);
    assert.ok(layout.paths.length >= 4);
    const depth1Cards = store
      .getLab(lab.id)
      .nodes.filter((n) => n.depth === 1)
      .map((n) => layout.positions.get(n.id))
      .sort((a, b) => a.y - b.y);
    for (let i = 1; i < depth1Cards.length; i += 1) {
      assert.ok(
        depth1Cards[i].y >= depth1Cards[i - 1].y + depth1Cards[i - 1].h,
        'Карточки одного уровня не должны перекрываться'
      );
    }

    // Проверка адаптивной высоты: если верхняя карточка выросла (h=260), нижние смещаются и SVG-пути центрируются по высоте
    const tallLayout = computeLabLayout(store.getLab(lab.id).nodes, store.getLab(lab.id).edges, {
      nodeHeights: { [h1.id]: 260 },
    });
    const tallPos = tallLayout.positions.get(h1.id);
    assert.equal(tallPos.h, 260);
    const otherDepth1 = store
      .getLab(lab.id)
      .nodes.filter((n) => n.depth === 1 && n.id !== h1.id)
      .map((n) => tallLayout.positions.get(n.id))
      .sort((a, b) => a.y - b.y);
    for (const p of otherDepth1) {
      if (p.y > tallPos.y) {
        assert.ok(p.y >= tallPos.y + 260 + 24, 'Карточки под выросшей карточкой должны сдвигаться вниз без наложения');
      }
    }
    const edgeToTall = tallLayout.paths.find((p) => p.to === h1.id);
    assert.ok(edgeToTall.d.endsWith(`${tallPos.x} ${tallPos.y + 130}`), 'SVG-связь должна крепиться к центру выросшей карточки');
  });

  it('runs seed and evaluation cycles with mock agyClient, pauses at N cycles, concludes LAB_REPORT.md & integrates with HTTP API', async () => {
    const tmp = makeTempDir();
    process.env.QUORUM_DATA_DIR = tmp;
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');
    process.env.QUORUM_PROJECTS_ROOT = path.join(tmp, 'projects');
    fs.mkdirSync(process.env.QUORUM_WORKTREES_DIR, { recursive: true });
    fs.mkdirSync(process.env.QUORUM_PROJECTS_ROOT, { recursive: true });

    let promptSeq = 0;
    const mockAgy = {
      listModels: async () => ({
        models: [
          { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
          { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
        ],
      }),
      abortAll: () => {},
      runPrompt: async ({ model, effort, jsonSchema, allowTools, workspaceDir, onEvent }) => {
        promptSeq += 1;
        onEvent?.({ kind: 'step', text: allowTools ? 'Запускает бенчмарк сжатия' : 'Анализирует гипотезу' });
        if (allowTools) {
          assert.ok(workspaceDir.startsWith(process.env.QUORUM_WORKTREES_DIR));
          return {
            text: 'Бенчмарк выполнен: сжатие 6.8x, скорость 19ms.',
            model,
            effort,
            metrics: { durationMs: 1400, totalTokens: 420, cacheHitPct: 65 },
          };
        }
        if (jsonSchema && jsonSchema.properties?.hypotheses) {
          return {
            text: JSON.stringify({
              hypotheses: [
                { title: 'Zstd Словарь', hypothesis: 'Словарь JSON ключей', authorRole: 'architect', priority: 'high' },
                { title: 'NDJSON LZ4', hypothesis: 'Быстрое потоковое сжатие', authorRole: 'ux', priority: 'normal' },
              ],
              executive: 'Посеяны 2 стартовые гипотезы.',
              nextSuggestions: ['Проверить Zstd Словарь первым'],
            }),
            model,
            effort,
            metrics: { durationMs: 900, totalTokens: 310, cacheHitPct: 50 },
          };
        }
        if (jsonSchema && jsonSchema.properties?.spawnChildren) {
          return {
            text: JSON.stringify({
              status: 'winner',
              verdict: 'Отличный баланс 6.8x за 19мс.',
              metrics: [
                { label: 'Сжатие', value: '6.8x' },
                { label: 'Скорость', value: '19ms' },
              ],
              spawnChildren: [
                { title: 'Zstd Level 6 + Chunking', hypothesis: 'Блочное обучение словаря', edgeKind: 'deepen', priority: 'high' },
              ],
              executive: 'Лидирует Zstd Словарь (6.8x, 19ms).',
              nextSuggestions: ['Проверить Zstd Level 6 + Chunking'],
            }),
            model,
            effort,
            metrics: { durationMs: 1100, totalTokens: 510, cacheHitPct: 70 },
          };
        }
        if (jsonSchema && jsonSchema.properties?.recommendedNodeId) {
          return {
            text: JSON.stringify({
              executive: 'Финальный победитель: Zstd Словарь с 6.8x сжатием.',
              nextSuggestions: ['Внедрить в прод через Рой'],
            }),
            model,
            effort,
            metrics: { durationMs: 600, totalTokens: 180, cacheHitPct: 80 },
          };
        }
        return {
          text: `QA/Spec reply #${promptSeq}`,
          model,
          effort,
          metrics: { durationMs: 500, totalTokens: 200, cacheHitPct: 40 },
        };
      },
    };

    const app = createQuorumApp({ agyClient: mockAgy, skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // Создаём проект чтобы проверить экспорт в Доску / Доку / Переговорку
    await fetch(`${base}/api/projects/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'LabHost', description: 'Host repo', template: 'blank' }),
    });

    // Создаём лабораторию в sandbox на 2 витка
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'JSON Compression Lab',
        goal: 'Найти лучший способ архивации JSON логов',
        criteria: 'распаковка < 50мс',
        contextMode: 'sandbox',
        cyclesPerBatch: 2,
        codeEnabled: true,
        webResearchEnabled: false,
        autoStart: false,
      }),
    });
    assert.equal(created.status, 201);
    const labId = (await created.json()).session.id;

    // Запуск на 2 витка -> виток 1 seed, виток 2 проверка Zstd Словарь -> автопауза
    const runRes = await fetch(`${base}/api/sessions/${labId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cycles: 2, directive: 'Без C++ нативных модулей' }),
    });
    assert.equal(runRes.status, 202);

    let labAfter = null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      const d = await fetch(`${base}/api/sessions/${labId}`).then((r) => r.json());
      if (d.session.status === 'paused' && d.session.completedCycles === 2) {
        labAfter = d.session;
        break;
      }
    }
    assert.ok(labAfter, 'Лаборатория должна автоматически встать на паузу ровно после 2 витков');
    assert.equal(labAfter.completedCycles, 2);
    assert.equal(labAfter.targetCycles, 2);
    assert.ok(labAfter.nodes.some((n) => n.status === 'winner'));
    assert.ok(labAfter.summary.executive.includes('Zstd'));
    assert.ok(Array.isArray(labAfter.feed) && labAfter.feed.length >= 4);
    assert.ok(labAfter.feed.some((m) => m.kind === 'directive'));
    assert.ok(labAfter.feed.some((m) => m.modelLabel && m.effort && m.tokens > 0));

    // Подвешиваем пользовательский узел и заключаем итоги (conclude)
    const manualRes = await fetch(`${base}/api/sessions/${labId}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentIds: ['n-root'], title: 'Custom Binary Packing' }),
    });
    assert.equal(manualRes.status, 201);

    const concluded = await fetch(`${base}/api/sessions/${labId}/conclude`, {
      method: 'POST',
      body: '{}',
    }).then((r) => r.json());
    assert.equal(concluded.session.status, 'concluded');
    assert.equal(concluded.session.summary.isFinal, true);
    assert.ok(fs.existsSync(path.join(concluded.session.worktreePath, 'LAB_REPORT.md')));

    // Экспорт на Доску и в Переговорку
    const toBoard = await fetch(`${base}/api/sessions/${labId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'board' }),
    });
    assert.equal(toBoard.status, 201);
    const toSwarm = await fetch(`${base}/api/sessions/${labId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'swarm' }),
    }).then((r) => r.json());
    assert.equal(toSwarm.ok, true);
    assert.ok(toSwarm.prompt.includes('Zstd'));
    const toSwarmPicked = await fetch(`${base}/api/sessions/${labId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'swarm', nodeIds: [concluded.session.nodes[1]?.id].filter(Boolean) }),
    }).then((r) => r.json());
    assert.equal(toSwarmPicked.ok, true);

    // Смена goalMode через PATCH /api/sessions/:id
    const patchedLab = await fetch(`${base}/api/sessions/${labId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goalMode: 'multi' }),
    }).then((r) => r.json());
    assert.equal(patchedLab.session.goalMode, 'multi');

    // Чтение файла эксперимента через GET /api/sessions/:id/file и блокировка path traversal (403)
    const sampleExpRel = 'experiments/n-sample/demo.mjs';
    const sampleAbs = path.join(concluded.session.worktreePath, sampleExpRel);
    fs.mkdirSync(path.dirname(sampleAbs), { recursive: true });
    fs.writeFileSync(sampleAbs, 'console.log("ok-bench");\n', 'utf8');
    const fileOkRes = await fetch(`${base}/api/sessions/${labId}/file?path=${encodeURIComponent(sampleExpRel)}`);
    assert.equal(fileOkRes.status, 200);
    const fileOkJson = await fileOkRes.json();
    assert.match(fileOkJson.file.content, /ok-bench/);

    const traversalRes = await fetch(`${base}/api/sessions/${labId}/file?path=${encodeURIComponent('../../etc/passwd')}`);
    assert.equal(traversalRes.status, 403);

    // Graceful degradation при таймауте dev-шага: сохраняет файлы, пишет kind:'error' в feed и доводит до QA + вердикта
    const fallbackStore = new LabStore(tmp);
    const partialAgy = {
      abortAll: () => {},
      runPrompt: async ({ model, effort, jsonSchema, allowTools, workspaceDir, onEvent }) => {
        if (allowTools) {
          onEvent?.({ kind: 'tool', text: 'Пишет experiments/n-fail/proto.mjs' });
          const f = path.join(workspaceDir, 'experiments', 'n-fail', 'proto.mjs');
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, 'export const ratio = 4.2;\n', 'utf8');
          throw new Error('Вызов Antigravity превысил таймаут 360000ms');
        }
        if (jsonSchema && jsonSchema.properties?.spawnChildren) {
          return {
            text: JSON.stringify({
              status: 'promising',
              verdict: 'Прототип создан до таймаута, проверен по факту.',
              metrics: [{ label: 'Файлы', value: '1' }],
              executive: 'Узел выжил несмотря на таймаут dev.',
            }),
            model,
            effort,
            metrics: { durationMs: 300, totalTokens: 90, cacheHitPct: 50 },
          };
        }
        return { text: 'QA проверила уцелевший прототип', model, effort, metrics: { durationMs: 200, totalTokens: 60 } };
      },
    };
    const scoutCalls = [];
    const partialWeb = {
      research: async (opts) => {
        scoutCalls.push(opts);
        return {
          summary: 'EVT Tail Index для экстремальных скачков',
          findings: [{ title: 'arXiv:2401.0001', insight: 'Hill estimator снижает MaxDD', url: 'https://arxiv.org/abs/2401.0001' }],
          model: 'gemini-4-hydrogen-medium',
          metrics: { durationMs: 400, totalTokens: 150, cacheHitPct: 20 },
        };
      },
    };
    const partialEngine = new LabEngine({ agyClient: partialAgy, labStore: fallbackStore, webResearch: partialWeb });
    const partialLab = await partialEngine.createLab({
      title: 'Timeout Resilience',
      goal: 'Проверить выживаемость при таймауте dev',
      contextMode: 'sandbox',
      codeEnabled: true,
      webResearchEnabled: true,
      cyclesPerBatch: 1,
      autoStart: false,
    });
    const addedChild = fallbackStore.addNode(partialLab.id, {
      parentIds: ['n-root'],
      title: 'Partial Dev Node',
      hypothesis: 'proto test',
    });
    // Принудительно меняем ID на n-fail через update не нужно — _listNodeExperimentFiles сканирует addedChild.id;
    // проверим, что если allowTools создаст файл по workspaceDir + node.id — давайте зададим фиксированный pre-disk файл на addedChild.id
    const preFile = path.join(partialLab.worktreePath, 'experiments', addedChild.id, 'existing.mjs');
    fs.mkdirSync(path.dirname(preFile), { recursive: true });
    fs.writeFileSync(preFile, 'export const ok = true;\n', 'utf8');

    await partialEngine.startCycles(partialLab.id, { cycles: 1 });
    let partialDone = null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      const cur = partialEngine.getLab(partialLab.id);
      if (cur.status === 'paused' && cur.completedCycles === 1) {
        partialDone = cur;
        break;
      }
    }
    assert.ok(partialDone, 'Виток с таймаутом dev должен всё равно завершиться QA + Вердиктом и паузой');
    const updatedChild = partialDone.nodes.find((n) => n.id === addedChild.id);
    assert.equal(updatedChild.status, 'promising');
    assert.ok(updatedChild.files.some((f) => f.endsWith('existing.mjs')));
    assert.ok(partialDone.feed.some((m) => m.kind === 'error' && m.text.includes('таймаут')));
    assert.ok(scoutCalls.some((c) => c.mode === 'scientific'), 'Лаборатория должна вызывать webResearch.research в научном режиме');
    assert.ok(partialDone.feed.some((m) => m.role === 'scout' && m.text.includes('arxiv.org')), 'Находки научного разведчика должны попадать в feed');

    // Любой legacy contextMode='self' безопасно нормализуется в sandbox
    process.env.QUORUM_EMBEDDED_MODE = '1';
    const selfNormalized = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Legacy self lab', contextMode: 'self' }),
    });
    assert.equal(selfNormalized.status, 201);
    const selfNormData = await selfNormalized.json();
    assert.equal(selfNormData.session.contextMode, 'sandbox');
  });

  it('invokes enabled custom specialists and webscout in seed cycle while skipping disabled ones', async () => {
    const tmp = makeTempDir();
    const store = new LabStore(tmp);
    const pool = new TalentPool({ filePath: path.join(tmp, 'talent.json') });

    await pool.hireEmployee({
      name: 'Сетевой веб-ресерчер',
      roleId: 'webscout',
      alias: '@webscout',
      avatar: '🔎',
      specialty: 'Практический веб-поиск',
      withBackup: false,
      enabled: true,
    });
    await pool.hireEmployee({
      name: 'FMCG Аналитик',
      roleId: 'fmcg',
      alias: '@fmcg',
      avatar: '🛒',
      specialty: 'Ритейл полки',
      withBackup: false,
      enabled: true,
    });
    const disabled = await pool.hireEmployee({
      name: 'Отключённый критик',
      roleId: 'muted_role',
      alias: '@muted',
      avatar: '🔇',
      specialty: 'Не должен вызываться',
      withBackup: false,
      enabled: true,
    });
    await pool.updateEmployeeDna(disabled.employee.id, { enabled: false });

    const seenPrompts = [];
    const seenResearchModes = [];
    const engine = new LabEngine({
      agyClient: {
        abortAll: () => {},
        runPrompt: async ({ systemPrompt, prompt, jsonSchema, model, effort }) => {
          seenPrompts.push({ systemPrompt: String(systemPrompt || ''), prompt: String(prompt || '') });
          if (jsonSchema && jsonSchema.properties?.hypotheses) {
            return {
              text: JSON.stringify({
                hypotheses: [
                  { title: 'Гипотеза FMCG', hypothesis: 'Проверка трендов', authorRole: 'fmcg', priority: 'high' },
                ],
                executive: 'Готово',
                nextSuggestions: [],
              }),
              model,
              effort,
              metrics: { durationMs: 100, totalTokens: 50, cacheHitPct: 0 },
            };
          }
          return {
            text: 'Сигнал специалиста по данным',
            model,
            effort,
            metrics: { durationMs: 100, totalTokens: 40, cacheHitPct: 0 },
          };
        },
      },
      labStore: store,
      talentPool: pool,
      webResearch: {
        research: async ({ mode }) => {
          seenResearchModes.push(mode);
          return {
            summary: `Результаты ${mode}`,
            findings: [{ title: 'Источник', insight: 'Детали', url: 'https://example.org' }],
            model: 'test-model',
            metrics: { durationMs: 50, totalTokens: 30, cacheHitPct: 0 },
          };
        },
      },
    });

    const lab = store.createLab({
      title: 'Team Specialist Lab',
      goal: 'Тест подключения кастомных ролей',
      contextMode: 'sandbox',
      codeEnabled: false,
      webResearchEnabled: true,
      cyclesPerBatch: 1,
    });

    await engine.startCycles(lab.id, { cycles: 1 });
    let doneLab = null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      const cur = engine.getLab(lab.id);
      if (cur.status === 'paused' && cur.completedCycles === 1) {
        doneLab = cur;
        break;
      }
    }
    assert.ok(doneLab);
    assert.deepEqual(seenResearchModes.sort(), ['general', 'scientific']);
    assert.ok(doneLab.feed.some((e) => e.role === 'webscout'));
    assert.ok(doneLab.feed.some((e) => e.role === 'fmcg'));
    assert.ok(!doneLab.feed.some((e) => e.role === 'muted_role'));
    const createdNode = doneLab.nodes.find((n) => n.parentIds?.includes('n-root'));
    assert.equal(createdNode?.authorName, 'FMCG Аналитик');
    assert.ok(!seenPrompts.some((p) => p.prompt.includes('Не должен вызываться')));
  });

  it('salvages and executes experiment tests after developer agent timeout and auto-rebranches when queue empties', async () => {
    const tmp = makeTempDir();
    const store = new LabStore(tmp);
    const worktreePath = path.join(tmp, 'wt');
    fs.mkdirSync(worktreePath, { recursive: true });

    let rebranchCalled = 0;
    let sawSalvageInVerdict = false;

    const engine = new LabEngine({
      agyClient: {
        abortAll: () => {},
        runPrompt: async ({ allowTools, jsonSchema, prompt, model, effort }) => {
          if (allowTools) {
            throw new Error('Запрос превысил таймаут 480000ms');
          }
          if (jsonSchema && jsonSchema.properties?.hypotheses && 'done' in (jsonSchema.properties || {})) {
            rebranchCalled += 1;
            return {
              text: JSON.stringify({
                done: false,
                reason: 'Нужна ещё одна лёгкая проверка',
                hypotheses: [
                  {
                    parentId: 'n-root',
                    title: 'Дополнительная лёгкая ветвь',
                    hypothesis: 'Проверить устойчивость после авто-восстановления',
                    priority: 'high',
                  },
                ],
              }),
              model,
              effort,
              metrics: { durationMs: 80, totalTokens: 40, cacheHitPct: 0 },
            };
          }
          if (jsonSchema && jsonSchema.properties?.spawnChildren) {
            if (String(prompt || '').includes('АВТО-ПРОВЕРКА ФАЙЛОВ НА ДИСКЕ')) {
              sawSalvageInVerdict = true;
            }
            return {
              text: JSON.stringify({
                status: 'winner',
                verdict: 'Спасённый тест на диске реально прошёл.',
                metrics: [{ label: 'Salvage', value: 'PASS' }],
                spawnChildren: [],
                executive: 'Узел принят по результатам авто-проверки.',
              }),
              model,
              effort,
              metrics: { durationMs: 90, totalTokens: 50, cacheHitPct: 0 },
            };
          }
          return { text: 'OK', model, effort, metrics: { durationMs: 50, totalTokens: 20, cacheHitPct: 0 } };
        },
      },
      labStore: store,
    });

    const lab = store.createLab({
      title: 'Salvage & Rebranch Lab',
      goal: 'Проверка авто-спасения тестов и auto-rebranch',
      goalMode: 'multi',
      contextMode: 'sandbox',
      worktreePath,
      codeEnabled: true,
      webResearchEnabled: false,
      cyclesPerBatch: 2,
      maxDepth: 4,
      maxNodes: 20,
    });

    const node1 = store.addNode(lab.id, {
      parentIds: ['n-root'],
      title: 'Узел с таймаутом агента',
      hypothesis: 'Тест на диске уже готов',
    });
    const testPath = path.join(worktreePath, 'experiments', node1.id, 'salvage.test.mjs');
    fs.mkdirSync(path.dirname(testPath), { recursive: true });
    fs.writeFileSync(
      testPath,
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('salvaged pass', () => { assert.equal(2 + 2, 4); });\n",
      'utf8'
    );

    await engine.startCycles(lab.id, { cycles: 2 });
    let doneLab = null;
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      const cur = engine.getLab(lab.id);
      if (cur.status === 'paused' && cur.completedCycles === 2) {
        doneLab = cur;
        break;
      }
    }
    assert.ok(doneLab, 'Лаборатория должна пройти 2 витка с auto-salvage и auto-rebranch');
    assert.equal(sawSalvageInVerdict, true);
    assert.equal(rebranchCalled, 1);
    assert.equal(doneLab.nodes.find((n) => n.id === node1.id)?.status, 'winner');
    assert.ok(doneLab.feed.some((e) => String(e.stage || '').includes('Авто-проверка тестов на диске (PASS')));
    assert.ok(doneLab.nodes.some((n) => n.title === 'Дополнительная лёгкая ветвь'));
  });

  it('fixes exportToSwarm body/summary & artifact digest, exportToDocs updatedBy, and blocks symlink escape in readLabFile', async () => {
    const tmp = makeTempDir();
    process.env.QUORUM_DATA_DIR = tmp;
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    const wtDir = path.join(tmp, 'wt');
    const expDir = path.join(wtDir, 'experiments', 'n-1-win');
    fs.mkdirSync(expDir, { recursive: true });
    fs.writeFileSync(path.join(expDir, 'proto.mjs'), 'export const magicValue = 42;\n', 'utf8');

    const outsideSecret = path.join(tmp, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE', 'utf8');
    fs.symlinkSync(outsideSecret, path.join(expDir, 'leak.txt'));

    const projectStore = new ProjectStore(tmp);
    const proj = projectStore.ensureProject({ repoPath: repoDir, name: 'ExportProj' });
    const labStore = new LabStore(tmp);
    const patchedCalls = [];
    const labEngine = new LabEngine({
      agyClient: {},
      labStore,
      projectStore,
      knowledgeStore: {
        patch: async (_p, payload, meta) => {
          patchedCalls.push({ payload, meta });
          return { knowledge: { ok: true } };
        },
      },
    });

    const lab = labStore.createLab({
      title: 'Export Test Lab',
      goal: 'Проверить экспорт',
      goalMode: 'multi',
      contextMode: 'sandbox',
      projectId: proj.id,
      projectName: proj.name,
      repoPath: repoDir,
      worktreePath: wtDir,
    });
    const node = labStore.addNode(lab.id, {
      id: 'n-1-win',
      parentIds: ['n-root'],
      title: 'Победитель №1',
      hypothesis: 'Ускорить расчёт',
      status: 'winner',
      files: ['experiments/n-1-win/proto.mjs'],
      metrics: [{ label: 'Speed', value: '10ms' }],
    });
    labStore.updateNode(lab.id, node.id, { status: 'winner', files: ['experiments/n-1-win/proto.mjs'] });

    // Symlink escape in readLabFile must return 403
    await assert.rejects(
      () => labEngine.readLabFile(lab.id, 'experiments/n-1-win/leak.txt'),
      (e) => e.statusCode === 403
    );

    // Valid lab file reads cleanly
    const readOk = await labEngine.readLabFile(lab.id, 'experiments/n-1-win/proto.mjs');
    assert.match(readOk.content, /magicValue = 42/);

    // exportToSwarm creates a follow-up research session with goal + summary + artifact digest
    const exported = await labEngine.exportToSwarm(lab.id, node.id);
    assert.ok(exported.sessionId);
    const devSess = labStore.getLab(exported.sessionId);
    assert.ok(devSess && devSess.runType === 'research', 'exportToSwarm должен создать research-сессию в labStore');
    assert.ok(devSess.goal.includes('magicValue = 42'), 'exportToSwarm должен вложить код прототипа в goal новой сессии');
    assert.ok(devSess.goal.includes('Export Test Lab'), 'exportToSwarm должен включить заголовок лаборатории');

    // exportToDocs passes updatedBy
    await labEngine.exportToDocs(lab.id);
    assert.equal(patchedCalls.length, 1);
    assert.equal(patchedCalls[0].meta.updatedBy, 'Лаборатория');

    // pruneOrphanQueuedNodes marks queued children of dead parents as dead, leaves alive queued children alone
    const pDead = labStore.addNode(lab.id, { parentIds: ['n-root'], title: 'Will die parent' });
    const orphanChild = labStore.addNode(lab.id, { parentIds: [pDead.id], title: 'Orphan queued' });
    const aliveChild = labStore.addNode(lab.id, { parentIds: [node.id], title: 'Alive queued' });
    labStore.updateNode(lab.id, pDead.id, { status: 'dead' });
    const prunedIds = pruneOrphanQueuedNodes(labStore, lab.id);
    assert.ok(prunedIds.includes(orphanChild.id));
    assert.ok(!prunedIds.includes(aliveChild.id));
    const afterPruneNodes = labStore.getLab(lab.id).nodes;
    assert.equal(afterPruneNodes.find((n) => n.id === orphanChild.id).status, 'dead');
    assert.equal(afterPruneNodes.find((n) => n.id === aliveChild.id).status, 'queued');

    // readLabFile truncates files > 64KB cleanly via handle read
    fs.writeFileSync(path.join(wtDir, 'experiments', 'n-1-win', 'huge.log'), 'X'.repeat(70000), 'utf8');
    const bigRead = await labEngine.readLabFile(lab.id, 'experiments/n-1-win/huge.log');
    assert.equal(bigRead.truncated, true);
    assert.equal(bigRead.content.length, 65536);

    // LabStore caps: node.discussion <= 30, lab.userDirectives <= 40
    for (let i = 0; i < 36; i += 1) {
      labStore.updateNode(lab.id, node.id, { appendDiscussion: { role: 'qa', name: 'QA', text: `Msg ${i}` } });
    }
    assert.equal(labStore.getLab(lab.id).nodes.find((n) => n.id === node.id).discussion.length, 30);
    for (let i = 0; i < 45; i += 1) {
      labStore.appendDirective(lab.id, `Directive ${i}`);
    }
    assert.equal(labStore.getLab(lab.id).userDirectives.length, 40);

    // filterCollapsedSubtrees hides descendants of collapsed node and counts hidden subtree size
    const treeNodes = [
      { id: 'n-root', depth: 0, parentIds: [], status: 'root' },
      { id: 'a', depth: 1, parentIds: ['n-root'], status: 'promising', createdAt: '1' },
      { id: 'a1', depth: 2, parentIds: ['a'], status: 'queued', createdAt: '2' },
      { id: 'a2', depth: 3, parentIds: ['a1'], status: 'queued', createdAt: '3' },
      { id: 'b', depth: 1, parentIds: ['n-root'], status: 'queued', createdAt: '4' },
    ];
    const treeEdges = [
      { from: 'n-root', to: 'a' },
      { from: 'a', to: 'a1' },
      { from: 'a1', to: 'a2' },
      { from: 'n-root', to: 'b' },
    ];
    const filtered = filterCollapsedSubtrees(treeNodes, treeEdges, new Set(['a']));
    assert.deepEqual(filtered.visibleNodes.map((n) => n.id), ['n-root', 'a', 'b']);
    assert.equal(filtered.hiddenCountByNode.get('a'), 2);
    const layoutRes = computeLabLayout(treeNodes, treeEdges);
    assert.ok(layoutRes.positions.has('a2'));

    // Wave C #31 & #39: updateLabConfig keeps research runType; memory & node contracts
    const gitRepo = makeTempDir();
    execFileSync('git', ['init', '-b', 'main', gitRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', gitRepo, 'config', 'user.email', 'test@quorum.local'], { stdio: 'ignore' });
    execFileSync('git', ['-C', gitRepo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(gitRepo, 'README.md'), '# test\n', 'utf8');
    execFileSync('git', ['-C', gitRepo, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', gitRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });

    const officeProj = projectStore.ensureProject({ repoPath: gitRepo, name: 'SwitchProj' });
    const switchEngine = new LabEngine({
      labStore,
      agyClient: { abortAll: () => {}, runPrompt: async () => ({ text: '{}' }) },
      projectStore,
      broadcast: () => {},
    });
    const swLab = await switchEngine.createLab({
      projectId: officeProj.id,
      contextMode: 'project',
      runType: 'research',
      goal: 'Toggle before start',
      autoStart: false,
    });
    const updatedCfg = switchEngine.updateLabConfig(swLab.id, { goalMode: 'multi' });
    assert.equal(updatedCfg.runType, 'research');
    assert.equal(updatedCfg.goalMode, 'multi');
    assert.equal(updatedCfg.devConfig, null);

    const parentBranch = labStore.addNode(swLab.id, { parentIds: ['n-root'], title: 'Parent Branch' });
    const addedWithParent = switchEngine.addManualNode(swLab.id, {
      parentId: parentBranch.id,
      title: 'Manual Unpinned',
      pinnedByUser: false,
    });
    assert.deepEqual(addedWithParent.node.parentIds, [parentBranch.id]);
    assert.equal(addedWithParent.node.pinnedByUser, false);
    const renamedNode = switchEngine.updateNode(swLab.id, addedWithParent.node.id, { title: 'Renamed Title' });
    assert.equal(renamedNode.node.title, 'Renamed Title');

    switchEngine.updateLabMemory(swLab.id, {
      addBarriers: ['B1', 'B2'],
      addBuildingBlocks: ['W1'],
      addEnvQuirks: ['Q1'],
      addNotes: ['N1'],
    });
    const afterMemDel = switchEngine.updateLabMemory(swLab.id, {
      removeBarriers: ['B1'],
      removeBuildingBlocks: ['W1'],
      removeEnvQuirks: ['Q1'],
      removeNotes: ['N1'],
    });
    assert.deepEqual(afterMemDel.memory.provenBarriers, ['B2']);
    assert.deepEqual(afterMemDel.memory.workingBuildingBlocks, []);
    assert.deepEqual(afterMemDel.memory.envQuirks, []);
    assert.deepEqual(afterMemDel.memory.notes, []);
  });
});
