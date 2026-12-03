import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BoardStore } from '../src/board-store.mjs';
import { LabEngine } from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import {
  MEMORY_SHELVES,
  MEMORY_SHELF_CAPS,
  ProjectKnowledgeStore,
  applyKnowledgePatch,
  createEmptyKnowledge,
  formatProjectMemoryForPrompt,
  mergeKnowledgeIntoAgentsMd,
  renderKnowledgeMarkdown,
} from '../src/project-knowledge.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { WorkspaceGitService } from '../src/workspace-git.mjs';

function withIsolatedWave3Env(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-wave3-'));
  const prev = {
    QUORUM_DATA_DIR: process.env.QUORUM_DATA_DIR,
    QUORUM_PROJECTS_ROOT: process.env.QUORUM_PROJECTS_ROOT,
    QUORUM_ALLOW_ANY_REPO: process.env.QUORUM_ALLOW_ANY_REPO,
  };
  process.env.QUORUM_DATA_DIR = path.join(tmpDir, 'data');
  process.env.QUORUM_PROJECTS_ROOT = path.join(tmpDir, 'projects');
  process.env.QUORUM_ALLOW_ANY_REPO = '1';
  fs.mkdirSync(process.env.QUORUM_DATA_DIR, { recursive: true });
  fs.mkdirSync(process.env.QUORUM_PROJECTS_ROOT, { recursive: true });

  const cleanup = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  try {
    const res = fn(tmpDir, process.env.QUORUM_DATA_DIR);
    if (res && typeof res.then === 'function') {
      return res.finally(cleanup);
    }
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

test('ProjectMemory v2: 4 shelves, semantic dedup (>=0.72), pinned cap protection, prompt formatting & AGENTS.md sync', () => {
  assert.deepEqual(MEMORY_SHELVES, ['rules', 'barriers', 'buildingBlocks', 'environment']);

  let kn = createEmptyKnowledge('proj-mem', '/tmp/proj-mem', 'Mem Demo');
  assert.equal(kn.version, 2);

  // Семантический анти-дубль и защита pinned от вытеснения
  const pinnedPatch = applyKnowledgePatch(kn, {
    add: [{ shelf: 'rules', text: 'Never bypass database transaction locks in worker scripts', pinned: true }],
  });
  assert.equal(pinnedPatch.changed, true);
  kn = pinnedPatch.knowledge;

  // Близкий по смыслу дубликат не должен добавиться (Jaccard >= 0.72)
  const nearDupPatch = applyKnowledgePatch(kn, {
    addRules: ['Never bypass database transaction locks inside worker scripts'],
  });
  assert.equal(nearDupPatch.knowledge.shelves.rules.length, 1);

  // Превышаем cap полки rules (24): закреплённая запись должна выжить!
  const manyRules = [];
  for (let i = 1; i <= MEMORY_SHELF_CAPS.rules + 6; i += 1) {
    manyRules.push(`Unique invariant rule number ${i} token_${i * 17}`);
  }
  kn = applyKnowledgePatch(kn, { addRules: manyRules }).knowledge;
  assert.equal(kn.shelves.rules.length, MEMORY_SHELF_CAPS.rules);
  assert.ok(
    kn.shelves.rules.some((r) => r.pinned && r.text.includes('Never bypass database')),
    'Pinned rule must never be evicted by shelf cap'
  );

  // Остальные полки и форматтер промпта
  kn = applyKnowledgePatch(kn, {
    addBarriers: ['Naive retry loop caused cascading timeout without backoff'],
    addBuildingBlocks: ['Atomic write queue prevents partial JSON writes'],
    addEnvQuirks: ['Use Node 20 test runner with isolated QUORUM_DATA_DIR'],
    add: [{ section: 'architecture', text: 'Modular store architecture with zero circular imports' }],
    keyFiles: ['src/store.js'],
  }).knowledge;

  assert.equal(kn.sections.architecture.length, 1);
  assert.ok(kn.shelves.buildingBlocks.some((b) => b.text.includes('Modular store architecture')));

  const promptRd = formatProjectMemoryForPrompt(kn, { maxChars: 1200 });
  assert.ok(promptRd.length <= 1200);
  assert.match(promptRd, /\[ЗАКРЕПЛЕНО\] Never bypass database/);
  assert.match(promptRd, /Ключевые файлы: src\/store\.js/);

  const md = renderKnowledgeMarkdown(kn);
  assert.match(md, /Правила и запреты/);
  const agentsMd = mergeKnowledgeIntoAgentsMd('# Project\n', md);
  assert.match(agentsMd, /QUORUM_KNOWLEDGE_START/);
  assert.match(agentsMd, /📌 Never bypass database/);
});

test('Wave 3 Integration: Memory auto-load + auto-populate + Board v2 launch/review/suggestions/GAP/accept/reject', () =>
  withIsolatedWave3Env(async (tmpDir, dataDir) => {
    const repoDir = path.join(tmpDir, 'projects', 'wave3-repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'w3', type: 'module' }));
    fs.writeFileSync(path.join(repoDir, 'src', 'app.js'), 'export const ok = true;\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@quorum.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir });
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const events = [];
    const projectStore = new ProjectStore(dataDir);
    const boardStore = new BoardStore(dataDir);
    const labStore = new LabStore(dataDir);
    const knowledgeStore = new ProjectKnowledgeStore({ knowledgeDir: path.join(dataDir, 'knowledge') });
    const workspaceGit = new WorkspaceGitService({ projectStore, boardStore, sessionStore: labStore, knowledgeStore });
    const proj = projectStore.ensureProject({ repoPath: repoDir, name: 'Wave3 App', activate: true });

    // 1. Засеваем Память проекта правилом до старта сессии
    await knowledgeStore.patch(
      { id: proj.id, path: proj.repoPath, name: proj.name },
      { add: [{ shelf: 'rules', text: 'Always preserve backward API compatibility', pinned: true }] }
    );

    // 2. Создаём карточку на Доске в backlog
    const card = boardStore.addCard(proj, {
      title: 'Add health check endpoint',
      body: 'Implement GET /health handler returning uptime',
      runTypeHint: 'research',
      priority: 'high',
    });

    const capturedPrompts = [];
    let leadCallIndex = 0;
    const talentPool = {
      getState: async () => ({
        activeEmployees: [
          { roleId: 'lead', name: 'Тимлид', isChairman: true, enabled: true, model: 'gemini-4-neon-high' },
          { roleId: 'executor', name: 'Разработчик', enabled: true, model: 'gemini-4-hydrogen-high' },
          { roleId: 'qa', name: 'QA', enabled: true, model: 'gemini-4-hydrogen-medium' },
        ],
      }),
    };

    const engine = new LabEngine({
      agyClient: {
        runPrompt: async (args) => {
          capturedPrompts.push(`${args.staticPrefix || ''}\n${args.prompt || ''}`);
          if (args.allowTools && args.workspaceDir) {
            fs.mkdirSync(path.join(args.workspaceDir, 'experiments', 'n-1'), { recursive: true });
            fs.writeFileSync(path.join(args.workspaceDir, 'experiments', 'n-1', 'health.mjs'), 'export const status = "ok";\n');
            return { text: 'Created experiments/n-1/health.mjs', metrics: { totalTokens: 60, durationMs: 20 } };
          }
          if (args.jsonSchema?.properties?.status) {
            leadCallIndex += 1;
            if (leadCallIndex === 1) {
              // Первый узел падает в dead с GAP и rules-патчем
              return {
                text: '{}',
                parsedJson: {
                  status: 'dead',
                  deadReason: 'Blocked by sync lock timeout\nGAP: Add configurable retry timeout option',
                  verdict: 'Dead approach; need configurable timeout.\nGAP: Add telemetry metrics endpoint',
                  executive: 'First attempt blocked',
                  nextSuggestions: [
                    'Support graceful shutdown hooks on SIGTERM',
                    'Add readiness probe for DB connection',
                    'Extra third suggestion beyond per-cycle cap of 2',
                  ],
                  memoryPatch: {
                    addRules: ['Use explicit abort signals in HTTP handlers'],
                  },
                  spawnChildren: [],
                },
                metrics: { totalTokens: 50, durationMs: 20 },
              };
            }
            // Второй узел становится winner
            return {
              text: '{}',
              parsedJson: {
                status: 'winner',
                verdict: 'Clean health check module in src/health.js',
                executive: 'Health endpoint ready for review',
                nextSuggestions: [
                  'Support graceful shutdown hooks on SIGTERM', // near-duplicate — должен быть отфильтрован!
                  'Document health payload format in OpenAPI spec',
                ],
                spawnChildren: [],
              },
              metrics: { totalTokens: 55, durationMs: 20 },
            };
          }
          return { text: 'QA checked diff cleanly', metrics: { totalTokens: 30, durationMs: 10 } };
        },
      },
      labStore,
      officeStore: projectStore,
      boardStore,
      knowledgeStore,
      workspaceGit,
      talentPool,
      broadcast: (ev, payload) => events.push({ ev, payload }),
    });

    // Запуск R&D сессии из карточки в 1 клик (обязательно project-контекст с worktree для обычного проекта)
    const launched = await engine.launchSessionFromBoardCard(proj.id, card.id, {});
    assert.equal(launched.card.column, 'in_progress');
    assert.equal(launched.session.sourceCardId, card.id);
    assert.equal(launched.session.contextMode, 'project');
    assert.equal(launched.session.repoPath, proj.repoPath);
    assert.ok(launched.session.branchName.startsWith('quorum/lab-'));
    assert.equal(boardStore.getCard(proj, card.id).execution.sessionId, launched.session.id);

    // Цикл 1 (dead): проверяем автоподгрузку Памяти в промпт + пополнение barriers/rules + <=2 авто-карточки в backlog
    const deadNode = labStore.addNode(launched.session.id, {
      parentIds: ['n-root'],
      edgeKind: 'milestone',
      title: 'Attempt 1',
      targetFiles: ['src/health.js'],
    });
    await engine._runNodeCycle(labStore.getLab(launched.session.id), deadNode, new AbortController().signal);

    assert.ok(
      capturedPrompts.some((p) => p.includes('ПРОЕКТНАЯ ПАМЯТЬ') && p.includes('Always preserve backward API compatibility')),
      'Project Memory v2 must be injected into agent prompt automatically'
    );

    const knAfterDead = await knowledgeStore.ensureProjectKnowledge({ id: proj.id, path: proj.repoPath, name: proj.name });
    assert.ok(knAfterDead.shelves.barriers.some((b) => b.text.includes('Blocked by sync lock timeout')));
    assert.ok(knAfterDead.shelves.rules.some((r) => r.text.includes('Use explicit abort signals')));

    let cardsNow = boardStore.listCards(proj);
    const autoAfterCycle1 = cardsNow.filter((c) => c.source?.sessionId === launched.session.id && c.column === 'backlog');
    assert.equal(autoAfterCycle1.length, 2, 'At most 2 auto-cards should be created per cycle');

    // Цикл 2 (winner): пополнение buildingBlocks и автопереход исходной карточки в review при завершении
    const winNode = labStore.addNode(launched.session.id, {
      parentIds: ['n-root'],
      edgeKind: 'branch',
      title: 'Attempt 2 clean',
      targetFiles: ['src/health.js'],
    });
    await engine._runNodeCycle(labStore.getLab(launched.session.id), winNode, new AbortController().signal);

    const knAfterWin = await knowledgeStore.ensureProjectKnowledge({ id: proj.id, path: proj.repoPath, name: proj.name });
    assert.ok(knAfterWin.shelves.buildingBlocks.some((b) => b.text.includes('Clean health check module')));

    // Проверяем knowledge.md в dataDir/projects/<slug>/
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(fs.existsSync(path.join(dataDir, 'projects', proj.id, 'knowledge.md')));

    // Итоговые авто-карточки в backlog с учётом анти-дубля и капов
    cardsNow = boardStore.listCards(proj);
    const autoCards = cardsNow.filter((c) => c.source?.sessionId === launched.session.id && c.column === 'backlog');
    assert.ok(autoCards.length >= 3 && autoCards.length <= 5);
    assert.ok(autoCards.some((c) => c.title.includes('OpenAPI spec')));

    // Завершение R&D сессии (concludeLab) переводит исходную карточку в review
    await engine.concludeLab(launched.session.id);
    const cardInReview = boardStore.getCard(proj, card.id);
    assert.equal(cardInReview.column, 'review', 'Source card must move to review on concludeLab');

    // Приёмка карточки в Готово
    const accRes = await engine.acceptBoardCard(proj.id, card.id, { note: 'Verified and accepted' });
    assert.equal(accRes.card.column, 'done');

    // Отклонение авто-карточки с записью причины в barriers
    const extraCard = autoCards[0];
    const rejRes = await engine.rejectBoardCard(proj.id, extraCard.id, { reason: 'Handled via separate middleware' });
    assert.equal(rejRes.card.column, 'rejected');
    const knFinal = await knowledgeStore.ensureProjectKnowledge({ id: proj.id, path: proj.repoPath, name: proj.name });
    assert.ok(knFinal.shelves.barriers.some((b) => b.text.includes('Handled via separate middleware')));
    assert.ok(events.some((e) => e.ev === 'board_updated'));
    assert.ok(events.some((e) => e.ev === 'knowledge_updated'));
  }));
