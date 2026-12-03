import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BoardStore, BOARD_COLUMNS_V2 } from '../src/board-store.mjs';
import { DepartmentStore } from '../src/department-store.mjs';
import { INCUBATOR_PROJECT_ID } from '../src/errors.mjs';
import { SessionStore } from '../src/lab-store.mjs';
import { hasTargetFilesConflict } from '../src/lab-profiles.mjs';
import { migrateQuorumDataV2ToV3 } from '../src/migrate-v3.mjs';
import { ProjectKnowledgeStore } from '../src/project-knowledge.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { EventBus, QuorumHub } from '../src/quorum-hub.mjs';
import { createGitBackupTag, getBranchDiff, resolveGitRoot, WorkspaceGitService } from '../src/workspace-git.mjs';

function withIsolatedEnv(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-v3-stores-'));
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

test('ProjectStore syncEditorProjects keeps activeProjectId unchanged, marks detached, ensures incubator', () =>
  withIsolatedEnv((tmpDir, dataDir) => {
    const repoA = path.join(tmpDir, 'projects', 'alpha');
    const repoB = path.join(tmpDir, 'projects', 'beta');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const pStore = new ProjectStore(dataDir);
    const projA = pStore.ensureProject({ repoPath: repoA, name: 'Alpha', activate: true });
    assert.equal(pStore.getActiveProject().id, projA.id);

    const sync1 = pStore.syncEditorProjects([
      { id: 'ed-1', name: 'Alpha', path: repoA },
      { id: 'ed-2', name: 'Beta', path: repoB },
    ]);
    assert.equal(sync1.activeProjectId, projA.id, 'syncEditorProjects must NOT switch activeProjectId');
    assert.ok(sync1.projects.some((p) => p.id === INCUBATOR_PROJECT_ID));
    const beta = sync1.projects.find((p) => path.resolve(p.repoPath) === path.resolve(repoB));
    assert.ok(beta);
    assert.equal(beta.liteEditorId, 'ed-2');
    assert.equal(beta.detachedFromEditor, false);

    // Удаление Beta из LiteEditor не удаляет историю, а ставит detachedFromEditor=true
    const sync2 = pStore.syncEditorProjects([{ id: 'ed-1', name: 'Alpha', path: repoA }]);
    assert.equal(sync2.activeProjectId, projA.id);
    const betaAfter = pStore.getProject(beta.id);
    assert.equal(betaAfter.detachedFromEditor, true);
  }));

test('BoardStore CRUD, deduplication, status lifecycle and board.md export', () =>
  withIsolatedEnv(async (_tmpDir, dataDir) => {
    assert.deepEqual(BOARD_COLUMNS_V2, ['backlog', 'in_progress', 'review', 'done', 'rejected']);
    const bStore = new BoardStore(dataDir);
    const project = { id: 'proj-board', name: 'Board App', repoPath: '/tmp/proj-board' };

    const card = bStore.addCard(project, {
      title: 'Implement OAuth login flow',
      body: 'Add PKCE OAuth login endpoint with refresh token rotation',
      runTypeHint: 'dev',
      priority: 'high',
      pinned: true,
    });
    assert.equal(card.column, 'backlog');

    const dup = bStore.addCardIfUnique(project, {
      title: 'Implement OAuth login flow PKCE',
      body: 'Add PKCE OAuth login endpoint with refresh token rotation',
    });
    assert.equal(dup, null, 'Near-duplicate card should be rejected by jaccardSimilarity');

    const distinct = bStore.addCardIfUnique(project, {
      title: 'Optimize WebGL canvas zoom',
      body: 'Use transform matrix batching for 60fps zoom/pan',
    });
    assert.ok(distinct?.id);

    bStore.markCardLaunched(project, card.id, { sessionId: 'sess-123', branchName: 'quorum/dev-oauth' });
    assert.equal(bStore.getCard(project, card.id).column, 'in_progress');

    bStore.moveCardToReview(project, card.id, {
      sessionId: 'sess-123',
      commitHash: 'abc1234',
      resultSummary: 'Passed auth tests',
    });
    assert.equal(bStore.getCard(project, card.id).column, 'review');

    bStore.acceptCard(project, card.id, { note: 'Merged to main', commitHash: 'def5678' });
    const accepted = bStore.getCard(project, card.id);
    assert.equal(accepted.column, 'done');
    assert.equal(accepted.execution.commitHash, 'def5678');
    assert.equal(
      bStore.addCardIfUnique(project, { title: 'Implement OAuth login flow', body: 'Completely different body after done' }),
      null,
      'Exact duplicate title should be rejected even after card moved to done'
    );

    bStore.rejectCard(project, distinct.id, { reason: 'Out of scope' });
    assert.equal(bStore.getCard(project, distinct.id).column, 'rejected');

    await new Promise((r) => setTimeout(r, 40));
    const { mdPath } = bStore._boardPaths(project);
    assert.ok(fs.existsSync(mdPath));
    assert.match(fs.readFileSync(mdPath, 'utf8'), /Implement OAuth login flow/);
  }));

test('WorkspaceGitService + QuorumHub + SessionStore v3 Gate-1 migration readability', () =>
  withIsolatedEnv(async (tmpDir, dataDir) => {
    const repoDir = path.join(tmpDir, 'projects', 'git-sample');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@quorum.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'index.js'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const rootInfo = await resolveGitRoot(repoDir);
    assert.equal(rootInfo.gitRoot, repoDir);

    const bus = new EventBus();
    const events = [];
    bus.subscribe((ev, payload) => events.push({ ev, payload }));

    const pStore = new ProjectStore(dataDir);
    const bStore = new BoardStore(dataDir);
    const sStore = new SessionStore(dataDir, { storageFile: 'sessions.json' });
    const wg = new WorkspaceGitService({ projectStore: pStore, boardStore: bStore, sessionStore: sStore, hub: bus });
    const hub = new QuorumHub({ projectStore: pStore, boardStore: bStore, sessionStore: sStore, workspaceGit: wg, bus });

    const opened = wg.openProject({ repoPath: repoDir, name: 'Git Sample', activate: true });
    const wt = await wg.ensureWorktree(opened.repoPath, 'quorum/dev-demo');
    assert.ok(fs.existsSync(wt.worktreePath));

    fs.writeFileSync(path.join(wt.worktreePath, 'index.js'), 'export const x = 2;\n');
    execFileSync('git', ['add', '.'], { cwd: wt.worktreePath });
    execFileSync('git', ['commit', '-m', 'update x'], { cwd: wt.worktreePath });

    const diff = await getBranchDiff(opened.repoPath, 'main', wt.branchName);
    assert.equal(diff.branchExists, true);
    assert.match(diff.diffText, /\+export const x = 2;/);

    const tag = await createGitBackupTag(repoDir, 'git-sample');
    assert.match(tag.tag, /^quorum\/backup-git-sample-/);
    assert.ok(tag.sha.length >= 7);

    const snap = await hub.getStateSnapshot();
    assert.equal(snap.version, 3);
    assert.equal(snap.activeProjectId, opened.id);
    assert.ok(events.some((e) => e.ev === 'project_updated'));

    // Гейт 1 на тестовом v2 каталоге: миграция и чтение всеми сторами v3
    const migDir = path.join(tmpDir, 'mig-v2');
    fs.mkdirSync(migDir, { recursive: true });
    fs.writeFileSync(
      path.join(migDir, 'office.json'),
      JSON.stringify({
        version: 2,
        activeProjectId: 'p-one',
        projects: {
          'p-one': {
            id: 'p-one',
            name: 'Project One',
            repoPath: repoDir,
            stickers: [{ id: 's-1', projectId: 'p-one', column: 'idea', title: 'Idea 1', body: 'Do thing' }],
            sessions: [],
          },
        },
      })
    );
    fs.writeFileSync(
      path.join(migDir, 'labs.json'),
      JSON.stringify({
        version: 1,
        labs: {
          'lab-999': {
            id: 'lab-999',
            projectId: 'p-one',
            title: 'Legacy Research Lab',
            goal: 'Test hypothesis',
            status: 'paused',
            nodes: [{ id: 'n-root', depth: 0, parentIds: [], title: 'Root', status: 'root' }],
          },
        },
      })
    );
    const migRes = migrateQuorumDataV2ToV3(migDir, { dryRun: false, archiveLegacy: true });
    assert.equal(migRes.projectsCount, 1);
    assert.equal(migRes.sessionsCount, 1);
    const mpStore = new ProjectStore(migDir);
    const mbStore = new BoardStore(migDir);
    const msStore = new SessionStore(migDir, { storageFile: 'sessions.json' });
    assert.equal(mpStore.getProject('p-one').name, 'Project One');
    assert.equal(mbStore.listCards('p-one').length, 1);
    const loadedSess = msStore.getLab('lab-999');
    assert.equal(loadedSess.runType, 'research');
    assert.equal(loadedSess.nodes.length, 1);

    // Wave B #27 & #28: BoardStore preserves criteria on legacy column 'idea', and fresh LabStore writes sessions.json
    const freshCard = mbStore.addCard('p-one', {
      column: 'idea',
      title: 'Legacy idea col with v2 criteria',
      criteria: 'Must keep criteria and departments',
      departmentIds: ['dept-core'],
    });
    assert.equal(freshCard.column, 'backlog');
    assert.equal(freshCard.criteria, 'Must keep criteria and departments');
    assert.deepEqual(freshCard.departmentIds, ['dept-core']);

    const freshDir = path.join(tmpDir, 'fresh-v3-only');
    fs.mkdirSync(freshDir, { recursive: true });
    const freshStore = new SessionStore(freshDir);
    freshStore.createLab({ title: 'Clean v3 session', goal: 'Use sessions.json by default' });
    assert.equal(fs.existsSync(path.join(freshDir, 'sessions.json')), true, 'new installs must default to sessions.json');
    assert.equal(fs.existsSync(path.join(freshDir, 'labs.json')), false);

    // Wave D #46c, #46e, #46g: pinned card protection, cloneLab running->queued, knowledge sanitize/corrupt backup, dept slug match/uniqueness
    const pinBoard = new BoardStore(freshDir);
    const pin1 = pinBoard.addCard('p-pin', { title: 'Pinned One', pinned: true });
    const pin2 = pinBoard.addCard('p-pin', { title: 'Pinned Two', pinned: true });
    for (let i = 0; i < 205; i += 1) {
      pinBoard.addCard('p-pin', { title: `Unpinned Item ${i}` });
    }
    const afterCap = pinBoard.listCards('p-pin');
    assert.ok(afterCap.length <= 200, 'board card list capped at <= 200');
    assert.ok(afterCap.some((c) => c.id === pin1.id), 'pinned card 1 preserved under cap');
    assert.ok(afterCap.some((c) => c.id === pin2.id), 'pinned card 2 preserved under cap');

    const srcSess = freshStore.createLab({ title: 'Source with running node', goal: 'Clone safety' });
    const runningNode = freshStore.addNode(srcSess.id, { parentIds: ['n-root'], title: 'Running step', status: 'running' });
    freshStore.updateNode(srcSess.id, runningNode.id, { status: 'running' });
    const clonedSess = freshStore.cloneLab(srcSess.id, { title: 'Cloned clean' });
    const clonedNode = clonedSess.nodes.find((n) => n.title === 'Running step');
    assert.equal(clonedNode?.status, 'queued', 'cloneLab must reset running nodes to queued');

    const kDir = path.join(freshDir, 'knowledge');
    fs.mkdirSync(kDir, { recursive: true });
    const kStore = new ProjectKnowledgeStore({ knowledgeDir: kDir });
    const kPath = kStore._filePath('../../evil/proj');
    assert.equal(path.dirname(kPath), path.resolve(kDir), '_filePath must neutralize traversal');
    fs.writeFileSync(kPath, '{broken json', 'utf8');
    await kStore.ensureProjectKnowledge({ id: '../../evil/proj', path: freshDir, name: 'Evil' });
    assert.ok(
      fs.readdirSync(kDir).some((f) => f.includes('.corrupt.')),
      'ProjectKnowledgeStore must backup corrupt JSON on parse failure'
    );

    const ds = new DepartmentStore({ filePath: path.join(freshDir, 'departments.json') });
    ds.ensureInitialized({ activeEmployees: [] });
    const depA = ds.createDepartment({ name: 'Alpha Team', slug: 'alpha' });
    const depB = ds.createDepartment({ name: 'Beta Team', slug: 'beta' });
    const updatedViaSlug = ds.updateDepartment('alpha', { mission: 'Via slug' });
    assert.equal(updatedViaSlug.id, depA.id);
    assert.equal(updatedViaSlug.mission, 'Via slug');
    assert.throws(
      () => ds.updateDepartment(depB.id, { slug: 'alpha' }),
      (err) => err?.statusCode === 409
    );
    const delViaSlug = ds.deleteDepartment('beta');
    assert.equal(delViaSlug.deletedId, depB.id);

    // M137: empty targetFiles always conflict; disjoint non-empty do not
    assert.equal(hasTargetFilesConflict({ targetFiles: [] }, { targetFiles: ['src/a.js'] }), true);
    assert.equal(hasTargetFilesConflict({ targetFiles: ['src/a.js'] }, { targetFiles: [] }), true);
    assert.equal(hasTargetFilesConflict({ targetFiles: ['src/a.js'] }, { targetFiles: ['src/b.js'] }), false);
    assert.equal(hasTargetFilesConflict({ targetFiles: ['src/a.js'] }, { targetFiles: ['src/a.js'] }), true);

    // Legacy Dev sessions persisted on disk are normalized to research on SessionStore load
    const legacyDir = path.join(tmpDir, 'legacy-dev-norm');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, 'sessions.json'),
      JSON.stringify({
        labs: {
          'sess-legacy-dev': {
            id: 'sess-legacy-dev',
            title: 'Old Dev Session',
            goal: 'Keep readable',
            runType: 'dev',
            devFlowVersion: 2,
            devFlow: { active: true },
            devConfig: { verifyCommand: 'npm test' },
            readyToMerge: true,
            nodes: [{ id: 'n-root', depth: 0, parentIds: [], title: 'Root', status: 'root' }],
          },
        },
      }),
      'utf8'
    );
    const normStore = new SessionStore(legacyDir);
    const normSess = normStore.getLab('sess-legacy-dev');
    assert.equal(normSess.runType, 'research');
    assert.equal(normSess.devConfig, null);
    assert.equal(normSess.readyToMerge, false);
    assert.equal('devFlow' in normSess, false);
    assert.equal('devFlowVersion' in normSess, false);
    const normSummary = normStore.summarizeLab(normSess);
    assert.equal(normSummary.runType, 'research');
    assert.equal(normSummary.readyToMerge, false);
    const clonedLegacy = normStore.cloneLab(normSess.id, { title: 'Cloned legacy' });
    assert.equal(clonedLegacy.runType, 'research');
    const deadChild = normStore.addNode(clonedLegacy.id, { parentIds: ['n-root'], title: 'Dead parent test' });
    normStore.updateNode(clonedLegacy.id, deadChild.id, { status: 'dead' });
    assert.throws(
      () => normStore.addNode(clonedLegacy.id, { parentIds: [deadChild.id], edgeKind: 'fix', title: 'Child of dead' }),
      /мёртв/i
    );
  }));
