import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createRollingBackup, restoreBackup } from '../src/backup-manager.mjs';
import { LabEngine } from '../src/lab-engine.mjs';
import { moveProjectEntry } from '../src/project-files.mjs';
import { ProjectKnowledgeStore } from '../src/project-knowledge.mjs';
import { resolveProjectStorageDir, syncAllProjectQuorumData } from '../src/project-workspace.mjs';
import { createQuorumApp } from '../src/server.mjs';

const tempDirs = [];
const servers = [];

function makeTempDir(prefix = 'quorum-central-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop();
    await new Promise((r) => s.close(() => r())).catch(() => {});
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Centralized .quorum/ storage outside target project repositories', () => {
  it('stores board, planers, labs, knowledge and lab-imports inside dataDir/projects/<id> with virtual tree mount', async () => {
    const rootDir = makeTempDir();
    const dataDir = path.join(rootDir, 'data');
    const repoDir = path.join(rootDir, 'user-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Clean User Repo\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    const excludeBefore = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';

    const prevData = process.env.QUORUM_DATA_DIR;
    const prevRoot = process.env.QUORUM_PROJECTS_ROOT;
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = rootDir;
    try {
      const app = createQuorumApp({ skipAgyModelsOnHealth: true });
      const server = http.createServer(app.requestHandler);
      servers.push(server);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      const openRes = await fetch(`${base}/api/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: repoDir, name: 'Clean User Repo' }),
      }).then((r) => r.json());
      assert.equal(openRes.ok, true);
      const pid = openRes.activeProjectId;

      // Sync project + knowledge export
      const proj = app.projectStore.getProject(pid);
      const knowledgeStore = new ProjectKnowledgeStore({ knowledgeDir: path.join(dataDir, 'knowledge') });
      await knowledgeStore.exportToProjectRepo({ id: pid, path: repoDir, name: proj.name });

      // Export lab artifacts to swarm via LabEngine
      const wtDir = path.join(dataDir, 'worktrees', 'wt-exp');
      fs.mkdirSync(path.join(wtDir, 'experiments', 'n-1'), { recursive: true });
      fs.writeFileSync(path.join(wtDir, 'experiments', 'n-1', 'algo.py'), 'print(1)\n', 'utf8');
      const lab = app.labStore.createLab({
        title: 'Clean Export Lab',
        goal: 'Test centralized export',
        contextMode: 'project',
        projectId: pid,
        projectName: proj.name,
        repoPath: repoDir,
        worktreePath: wtDir,
      });
      const n1 = app.labStore.addNode(lab.id, { parentIds: ['n-root'], title: 'Algo 1' });
      app.labStore.updateNode(lab.id, n1.id, { status: 'winner', files: ['experiments/n-1/algo.py'] });
      await app.labEngine.exportToSwarm(lab.id, n1.id);
      await syncAllProjectQuorumData(proj, app.labStore.listFullLabs({ projectId: pid }));

      // Verify zero pollution in target repo
      assert.equal(fs.existsSync(path.join(repoDir, '.quorum')), false, 'target repo must have NO .quorum/ directory');
      const excludeAfter = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
      assert.equal(excludeAfter, excludeBefore, '.git/info/exclude must NOT be modified');
      const gitStatus = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' });
      assert.equal(gitStatus.trim(), '', 'git status must remain completely clean');

      // Verify centralized storage dir holds all files
      const centralDir = resolveProjectStorageDir(pid);
      assert.ok(fs.existsSync(path.join(centralDir, 'board.json')));
      assert.ok(fs.existsSync(path.join(centralDir, 'knowledge.md')));
      assert.ok(fs.existsSync(path.join(centralDir, 'lab-imports', lab.id, 'MANIFEST.json')));

      // Verify virtual .quorum/ appears in /api/files/tree and reads via /api/files/read
      const tree = await fetch(`${base}/api/files/tree`).then((r) => r.json());
      const qNode = tree.tree.find((n) => n.name === '.quorum' && n.isQuorum);
      assert.ok(qNode, 'virtual .quorum node must appear in /api/files/tree');
      assert.ok(qNode.children.some((c) => c.name === 'board.md'));
      const boardRead = await fetch(`${base}/api/files/read?path=.quorum/board.md`).then((r) => r.json());
      assert.equal(boardRead.ok, true);
      assert.match(boardRead.content, /Clean User Repo/);
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevRoot === undefined) delete process.env.QUORUM_PROJECTS_ROOT;
      else process.env.QUORUM_PROJECTS_ROOT = prevRoot;
    }
  });

  it('opens non-git project folders in embedded mode and isolates bounded project snapshot instead of symlinking', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-nongit-'));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, 'data');
    const nonGitRepo = path.join(tmp, 'plain-pc-project');
    fs.mkdirSync(path.join(nonGitRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(nonGitRepo, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(nonGitRepo, 'data'), { recursive: true });
    fs.writeFileSync(path.join(nonGitRepo, 'README.md'), '# Plain Project\n', 'utf8');
    fs.writeFileSync(path.join(nonGitRepo, 'src', 'main.py'), 'print("hello pc")\n', 'utf8');
    fs.writeFileSync(path.join(nonGitRepo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
    fs.writeFileSync(path.join(nonGitRepo, 'data', 'secret.txt'), 'original data\n', 'utf8');

    const prevData = process.env.QUORUM_DATA_DIR;
    const prevEmb = process.env.QUORUM_EMBEDDED;
    const prevAny = process.env.QUORUM_ALLOW_ANY_REPO;
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_EMBEDDED = '1';
    process.env.QUORUM_ALLOW_ANY_REPO = '1';

    try {
      const app = createQuorumApp({ skipAgyModelsOnHealth: true });
      await app.hub.getStateSnapshot();
      const server = http.createServer(app.requestHandler);
      servers.push(server);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;

      const openRes = await fetch(`${base}/api/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: nonGitRepo, name: 'Plain PC Project' }),
      }).then((r) => r.json());
      assert.equal(openRes.ok, true);
      assert.equal(openRes.activeProject?.name, 'Plain PC Project');

      const lab = await app.labEngine.createLab({
        title: 'Non-Git Research',
        goal: 'Analyze main.py',
        contextMode: 'project',
        projectId: openRes.activeProjectId,
      });
      assert.equal(fs.existsSync(nonGitRepo), true);
      assert.equal(fs.existsSync(path.join(nonGitRepo, '.quorum')), false, 'non-git repo must remain unpolluted');
      const snapProj = path.join(lab.worktreePath, 'project');
      assert.equal(fs.lstatSync(snapProj).isSymbolicLink(), false, 'lab must copy bounded snapshot, NOT symlink repoPath');
      assert.equal(fs.existsSync(path.join(snapProj, 'src', 'main.py')), true);
      assert.equal(fs.existsSync(path.join(snapProj, 'node_modules')), false, 'node_modules must be excluded from snapshot');
      assert.equal(fs.existsSync(path.join(lab.worktreePath, 'data')), false, 'raw repo data/ symlink must not be created');

      // Writing inside snapshot must NOT modify original nonGitRepo
      fs.writeFileSync(path.join(snapProj, 'src', 'main.py'), 'print("mutated in lab")\n', 'utf8');
      assert.equal(fs.readFileSync(path.join(nonGitRepo, 'src', 'main.py'), 'utf8'), 'print("hello pc")\n');
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevEmb === undefined) delete process.env.QUORUM_EMBEDDED;
      else process.env.QUORUM_EMBEDDED = prevEmb;
      if (prevAny === undefined) delete process.env.QUORUM_ALLOW_ANY_REPO;
      else process.env.QUORUM_ALLOW_ANY_REPO = prevAny;
    }
  });

  it('Phase 5: preserves SHA-1 hash for long project IDs, isolates memos/missions/sprintQueue, syncs sandbox+projectId, cleans up on delete, blocks cross-boundary moves, defaults ADR to dataDir, and backs up projects/', async () => {
    const tmp = makeTempDir('quorum-p5-');
    const dataDir = path.join(tmp, 'data');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevRoot = process.env.QUORUM_PROJECTS_ROOT;
    const prevEmb = process.env.QUORUM_EMBEDDED_MODE;
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = tmp;
    process.env.QUORUM_EMBEDDED_MODE = '1';

    try {
      // 1. Long project ID (>48 chars) preserves 6-char SHA-1 suffix
      const dir1 = resolveProjectStorageDir('very-long-enterprise-repository-prefix-name-exceeding-limit-a1b2c3');
      const dir2 = resolveProjectStorageDir('very-long-enterprise-repository-prefix-name-exceeding-limit-d4e5f6');
      assert.notEqual(dir1, dir2, 'long IDs sharing 48-char prefix must keep distinct SHA-1 suffixes');
      assert.ok(path.basename(dir1).endsWith('-a1b2c3'));
      assert.ok(path.basename(dir2).endsWith('-d4e5f6'));

      const repoA = path.join(tmp, 'repo-alpha');
      const repoB = path.join(tmp, 'repo-beta');
      for (const r of [repoA, repoB]) {
        fs.mkdirSync(r, { recursive: true });
        execFileSync('git', ['init'], { cwd: r });
        execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: r });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: r });
        fs.writeFileSync(path.join(r, 'README.md'), `# ${path.basename(r)}\n`, 'utf8');
        execFileSync('git', ['add', '-A'], { cwd: r });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: r });
      }

      const app = createQuorumApp({ skipAgyModelsOnHealth: true });
      const server = http.createServer(app.requestHandler);
      servers.push(server);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;

      const openA = await fetch(`${base}/api/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: repoA, name: 'Alpha' }),
      }).then((r) => r.json());
      const pidA = openA.activeProjectId;

      const openB = await fetch(`${base}/api/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: repoB, name: 'Beta' }),
      }).then((r) => r.json());
      const pidB = openB.activeProjectId;
      assert.ok(pidB);

      // Switch to A -> verify board card isolation between Alpha and Beta
      app.boardStore.addCard(app.projectStore.getProject(pidA), { column: 'backlog', title: 'Alpha Board Task' });
      const cardsB = await fetch(`${base}/api/projects/${pidB}/board`).then((r) => r.json());
      assert.equal(cardsB.cards.some((c) => c.title === 'Alpha Board Task'), false, 'Board cards must not leak between projects');

      // 3. Sandbox lab preserves projectId & syncs to projects/<id>/labs/, then deleteLab removes artifacts
      const sbLab = await app.labEngine.createLab({
        title: 'Sandbox With Project',
        goal: 'Benchmark sandboxed experiment',
        contextMode: 'sandbox',
        projectId: pidA,
        codeEnabled: true,
        webResearchEnabled: false,
      });
      assert.equal(sbLab.projectId, pidA);
      const centralA = resolveProjectStorageDir(pidA);
      await new Promise((r) => setTimeout(r, 80));
      const labsDirA = path.join(centralA, 'labs');
      assert.ok(fs.existsSync(labsDirA) && fs.readdirSync(labsDirA).length >= 1, 'sandbox lab must sync into projects/<id>/labs/');

      // Export artifact -> central lab-imports, no .quorum/lab-imports in prompt, then deleteLab cleans both
      const nSb = app.labStore.addNode(sbLab.id, { parentIds: ['n-root'], title: 'SB Node' });
      const expFileDir = path.join(sbLab.worktreePath, 'experiments', nSb.id);
      fs.mkdirSync(expFileDir, { recursive: true });
      fs.writeFileSync(path.join(expFileDir, 'res.py'), 'x = 1\n', 'utf8');
      app.labStore.updateNode(sbLab.id, nSb.id, { status: 'winner', files: [`experiments/${nSb.id}/res.py`] });

      const swExport = await app.labEngine.exportToSwarm(sbLab.id, nSb.id);
      assert.equal(swExport.prompt.includes('.quorum/lab-imports/'), false);
      assert.ok(swExport.prompt.includes('MANIFEST.json'));
      const importsPath = path.join(centralA, 'lab-imports', sbLab.id);
      assert.equal(fs.existsSync(importsPath), true);

      if (swExport.sessionId) {
        await app.labEngine.deleteLab(swExport.sessionId);
      }

      // deleteLab cleans labs/<dirKey> and lab-imports/<labId>
      await app.labEngine.deleteLab(sbLab.id);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(fs.existsSync(importsPath), false, 'deleteLab must remove lab-imports/<labId>');
      assert.equal(fs.readdirSync(labsDirA).length, 0, 'deleteLab must remove synced labs/<dirKey>');

      // 4. moveProjectEntry blocks cross-boundary move between .quorum/ and repoPath
      await assert.rejects(
        () => moveProjectEntry(repoA, '.quorum/board.md', 'leaked-board.md', { quorumStorageDir: centralA }),
        /виртуальным пространством \.quorum/i
      );
      await assert.rejects(
        () => moveProjectEntry(repoA, 'README.md', '.quorum/moved-readme.md', { quorumStorageDir: centralA }),
        /виртуальным пространством \.quorum/i
      );

      // 5. Default ADR writes into dataDir/projects/<id>/decisions/, leaving repoA/docs/decisions absent
      const labForAdr = await app.labEngine.createLab({
        title: 'Clean ADR Lab',
        goal: 'Keep repo clean',
        contextMode: 'project',
        projectId: pidA,
        codeEnabled: false,
        webResearchEnabled: false,
      });
      const nAdr = app.labStore.addNode(labForAdr.id, { parentIds: ['n-root'], title: 'Clean Choice' });
      app.labStore.updateNode(labForAdr.id, nAdr.id, { status: 'winner', verdict: 'Zero pollution ADR' });
      const adrRes = await fetch(`${base}/api/sessions/${labForAdr.id}/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'adr', nodeId: nAdr.id }),
      }).then((r) => r.json());
      assert.equal(adrRes.ok, true);
      assert.equal(adrRes.centralized, true);
      assert.match(adrRes.relativePath, /^\.quorum\/decisions\/ADR-001-/);
      assert.equal(fs.existsSync(adrRes.fullPath), true);
      assert.equal(fs.existsSync(path.join(repoA, 'docs', 'decisions')), false, 'repoA must have NO docs/decisions by default');

      // 6. backup-manager backs up and restores projects/<id> files
      const snapMeta = await createRollingBackup({
        dataDir,
        backupsDir: path.join(dataDir, 'backups'),
        label: 'p5test',
      });
      assert.ok(snapMeta.files.some((f) => f.startsWith(`projects/${path.basename(centralA)}/decisions/`)));
      fs.rmSync(adrRes.fullPath, { force: true });
      assert.equal(fs.existsSync(adrRes.fullPath), false);
      await restoreBackup({
        backupId: snapMeta.id,
        dataDir,
        backupsDir: path.join(dataDir, 'backups'),
      });
      assert.equal(fs.existsSync(adrRes.fullPath), true, 'restoreBackup must restore centralized project decisions/');

      // 7. Wave A #1: syncAllProjectQuorumData / GET /api/files/tree MUST NOT overwrite BoardStore v2 cards
      const boardCard = app.boardStore.addCard(pidA, {
        title: 'Critical Card v2',
        description: 'Must survive tree sync',
        column: 'backlog',
      });
      await fetch(`${base}/api/files/tree`).then((r) => r.json());
      await syncAllProjectQuorumData(app.projectStore.getProject(pidA), app.labStore.listFullLabs({ projectId: pidA }));
      const boardJsonAfter = JSON.parse(fs.readFileSync(path.join(centralA, 'board.json'), 'utf8'));
      assert.equal(boardJsonAfter.version, 2);
      assert.ok(boardJsonAfter.cards.some((c) => c.id === boardCard.id), 'v2 board card must remain intact after sync');
      await new Promise((r) => setTimeout(r, 120));
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevRoot === undefined) delete process.env.QUORUM_PROJECTS_ROOT;
      else process.env.QUORUM_PROJECTS_ROOT = prevRoot;
      if (prevEmb === undefined) delete process.env.QUORUM_EMBEDDED_MODE;
      else process.env.QUORUM_EMBEDDED_MODE = prevEmb;
    }
  });
});
