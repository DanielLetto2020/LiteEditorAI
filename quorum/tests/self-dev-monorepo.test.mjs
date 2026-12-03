import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveWorktreeGitContext } from '../src/fs-utils.mjs';
import { LabEngine, assertLabProtectedCoreClean } from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { createQuorumApp } from '../src/server.mjs';
import { TalentPool } from '../src/talent-pool.mjs';
import { WorkspaceGitService } from '../src/workspace-git.mjs';

const tempDirs = [];
function makeTmp(prefix = 'quorum-monorepo-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initMonorepo(rootDir) {
  const quorumDir = path.join(rootDir, 'quorum');
  fs.mkdirSync(path.join(quorumDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(quorumDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'main.js'), 'console.log("liteeditor-main");\n', 'utf8');
  fs.writeFileSync(path.join(quorumDir, 'package.json'), '{"name":"liteeditor-quorum","type":"module"}\n', 'utf8');
  fs.writeFileSync(path.join(quorumDir, 'src', 'server.mjs'), 'export const port = 5790;\n', 'utf8');
  fs.writeFileSync(path.join(quorumDir, 'src', 'agy-client.mjs'), 'export class AgyClient {}\n', 'utf8');

  const env = { ...process.env, LC_ALL: 'C' };
  execFileSync('git', ['-C', rootDir, 'init', '-b', 'main'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', rootDir, 'config', 'user.email', 'test@quorum.local'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', rootDir, 'config', 'user.name', 'Tester'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', rootDir, 'add', '-A'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', rootDir, 'commit', '-m', 'init monorepo'], { env, stdio: 'ignore' });
  return quorumDir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Self-Dev Monorepo & Packaged ReadOnly Guards', () => {
  it('1. resolves monorepo subdir git context, enforces Protected Core + subdir boundary, cleans up stray files and deletes full worktree', async () => {
    const tmp = makeTmp();
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevWt = process.env.QUORUM_WORKTREES_DIR;
    const prevAllow = process.env.QUORUM_ALLOW_ANY_REPO;
    const prevSelfRo = process.env.QUORUM_SELF_DEV_READONLY;
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');
    process.env.QUORUM_ALLOW_ANY_REPO = '1';
    process.env.QUORUM_SELF_DEV_READONLY = '0';

    try {
      const monoRoot = path.join(tmp, 'LiteEditor');
      const quorumSubdir = initMonorepo(monoRoot);

      const ctx = resolveWorktreeGitContext(quorumSubdir);
      assert.equal(ctx.isGit, true);
      assert.equal(ctx.gitRoot, monoRoot);
      assert.equal(ctx.relSubdir, 'quorum');

      // Protected Core + ../ escape assertions
      assert.throws(() => assertLabProtectedCoreClean('project', ['../main.js'], { isSelf: false }), /за пределами/i);
      assert.throws(() => assertLabProtectedCoreClean('project', ['src/agy-client.mjs'], { isSelf: true }), /Protected Core/i);
      assert.doesNotThrow(() => assertLabProtectedCoreClean('project', ['src/server.mjs'], { isSelf: true }));

      const projectStore = new ProjectStore(path.join(tmp, 'data'));
      const selfProj = projectStore.ensureProject({
        repoPath: quorumSubdir,
        name: 'Quorum (Саморазвитие)',
        branchName: 'quorum/self-evolve',
        isSelf: true,
      });

      const talentPool = new TalentPool({ filePath: path.join(tmp, 'data', 'talent.json') });
      const labStore = new LabStore(path.join(tmp, 'data'));
      const workspaceGit = new WorkspaceGitService({ projectStore, talentPool });

      // Agent intentionally mutates ../main.js (outside quorum/) inside the monorepo worktree
      const badAgy = {
        listModels: async () => ({ models: [] }),
        abortAll: () => 0,
        runPrompt: async ({ allowTools, workspaceDir, jsonSchema }) => {
          if (allowTools) {
            const wtCtx = resolveWorktreeGitContext(workspaceDir);
            fs.writeFileSync(path.join(wtCtx.gitRoot, 'main.js'), '// CORRUPTED OUTSIDE QUORUM\n', 'utf8');
            return { text: 'Edited outside', metrics: { totalTokens: 10 } };
          }
          if (jsonSchema) {
            return { text: '{}', parsedJson: { status: 'dead', verdict: 'Rejected' }, metrics: { totalTokens: 5 } };
          }
          return { text: 'OK', metrics: { totalTokens: 5 } };
        },
      };

      const labEngine = new LabEngine({ agyClient: badAgy, labStore, projectStore, workspaceGit, talentPool });

      const lab = await labEngine.createLab({
        title: 'Self Monorepo Lab',
        goal: 'Test boundary guard in monorepo',
        projectId: selfProj.id,
        contextMode: 'project',
        codeEnabled: true,
        webResearchEnabled: false,
        cyclesPerBatch: 1,
      });
      assert.equal(path.basename(lab.worktreePath), 'quorum');

      const node = labStore.addNode(lab.id, {
        parentIds: ['n-root'],
        title: 'Boundary Escape Node',
        hypothesis: 'Try writing ../main.js',
        status: 'queued',
      });
      await labEngine._runNodeCycle(labStore.getLab(lab.id), node, new AbortController().signal);

      const afterNode = labStore.getLab(lab.id).nodes.find((n) => n.id === node.id);
      assert.equal(afterNode.status, 'dead');
      assert.match(afterNode.deadReason, /за пределами|../i);

      // cleanupStrayFiles must have reverted ../main.js in the worktree git root
      const wtCtx = resolveWorktreeGitContext(lab.worktreePath);
      const wtMainContent = fs.readFileSync(path.join(wtCtx.gitRoot, 'main.js'), 'utf8');
      assert.match(wtMainContent, /liteeditor-main/);

      // deleteLab must remove the entire monorepo worktree root and leave git worktree list clean
      const wtGitRoot = wtCtx.gitRoot;
      await labEngine.deleteLab(lab.id);
      assert.equal(fs.existsSync(wtGitRoot), false, 'Entire monorepo worktree root must be deleted, not only /quorum subdir');
      const wtList = execFileSync('git', ['-C', monoRoot, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
      assert.equal(wtList.includes(wtGitRoot), false, 'git worktree list must have no stale entry after deleteLab');
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevWt === undefined) delete process.env.QUORUM_WORKTREES_DIR;
      else process.env.QUORUM_WORKTREES_DIR = prevWt;
      if (prevAllow === undefined) delete process.env.QUORUM_ALLOW_ANY_REPO;
      else process.env.QUORUM_ALLOW_ANY_REPO = prevAllow;
      if (prevSelfRo === undefined) delete process.env.QUORUM_SELF_DEV_READONLY;
      else process.env.QUORUM_SELF_DEV_READONLY = prevSelfRo;
    }
  });

  it('2. enforces selfDevReadOnly when QUORUM_SELF_DEV_READONLY=1 or packaged non-git resources/quorum', async () => {
    const tmp = makeTmp('quorum-ro-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevAllow = process.env.QUORUM_ALLOW_ANY_REPO;
    const prevSelf = process.env.QUORUM_SELF_REPO_DIR;
    const prevEmbed = process.env.QUORUM_EMBEDDED_MODE;
    const prevRo = process.env.QUORUM_SELF_DEV_READONLY;

    const fakePackagedQuorum = path.join(tmp, 'resources-quorum');
    fs.mkdirSync(path.join(fakePackagedQuorum, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fakePackagedQuorum, 'src', 'server.mjs'), '// packaged\n', 'utf8');

    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_ALLOW_ANY_REPO = '1';
    process.env.QUORUM_SELF_REPO_DIR = fakePackagedQuorum;
    process.env.QUORUM_EMBEDDED_MODE = '1';
    delete process.env.QUORUM_SELF_DEV_READONLY;

    const app = createQuorumApp({
      agyClient: { getCachedModels: () => ({ cached: true, agyAvailable: true, models: [] }), listModels: async () => [], abortAll: () => 0 },
      skipAgyModelsOnHealth: true,
    });
    const srv = http.createServer(app.requestHandler);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const opened = await fetch(`${base}/api/projects/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selfMode: true }),
      }).then((r) => r.json());
      assert.equal(opened.isSelfMode, true);
      assert.equal(opened.selfDevReadOnly, true);

      // Write to packaged source file must be rejected with 403
      const writeRes = await fetch(`${base}/api/files/write`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: opened.activeProject.id, path: 'src/server.mjs', content: '// hack' }),
      });
      assert.equal(writeRes.status, 403);

      // Wave A #2: path prefix bypass .quorumx/../src/server.mjs must also be rejected with 403
      const bypassRes = await fetch(`${base}/api/files/write`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: opened.activeProject.id, path: '.quorumx/../src/server.mjs', content: '// bypass' }),
      });
      assert.equal(bypassRes.status, 403);

      // Creating project-mode session on read-only packaged quorum must be rejected with 403
      const labRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Self Lab RO',
          goal: 'Should block',
          projectId: opened.activeProject.id,
          contextMode: 'project',
        }),
      });
      assert.equal(labRes.status, 403);
    } finally {
      app.closeSseClients();
      await new Promise((r) => srv.close(r));
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevAllow === undefined) delete process.env.QUORUM_ALLOW_ANY_REPO;
      else process.env.QUORUM_ALLOW_ANY_REPO = prevAllow;
      if (prevSelf === undefined) delete process.env.QUORUM_SELF_REPO_DIR;
      else process.env.QUORUM_SELF_REPO_DIR = prevSelf;
      if (prevEmbed === undefined) delete process.env.QUORUM_EMBEDDED_MODE;
      else process.env.QUORUM_EMBEDDED_MODE = prevEmbed;
      if (prevRo === undefined) delete process.env.QUORUM_SELF_DEV_READONLY;
      else process.env.QUORUM_SELF_DEV_READONLY = prevRo;
    }
  });

  it('3. Wave A #6: detects committed Protected Core edits via prevCommitSha diff and blocks assertLabProtectedCoreClean', async () => {
    const tmp = makeTmp('quorum-pcore-commit-');
    const prevData = process.env.QUORUM_DATA_DIR;
    const prevSelf = process.env.QUORUM_SELF_REPO_DIR;
    const prevAllow = process.env.QUORUM_ALLOW_ANY_REPO;
    const prevRo = process.env.QUORUM_SELF_DEV_READONLY;

    const monoRoot = path.join(tmp, 'mono');
    const quorumDir = initMonorepo(monoRoot);

    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_SELF_REPO_DIR = quorumDir;
    process.env.QUORUM_ALLOW_ANY_REPO = '1';
    delete process.env.QUORUM_SELF_DEV_READONLY;

    try {
      const dataDir = process.env.QUORUM_DATA_DIR;
      const projectStore = new ProjectStore(dataDir);
      const talentPool = new TalentPool(dataDir);
      const wsGit = new WorkspaceGitService({ projectStore, talentPool });
      await wsGit.openProject({ selfMode: true });
      const labStore = new LabStore(dataDir);
      const engine = new LabEngine({ labStore, officeStore: projectStore, workspaceGit: wsGit, talentPool });

      const baseSha = execFileSync('git', ['-C', monoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const wt = await wsGit.ensureWorktree(quorumDir, 'quorum/self-pcore-test');
      fs.writeFileSync(path.join(wt.worktreePath, 'src', 'agy-client.mjs'), '// agent committed violation\n', 'utf8');
      execFileSync('git', ['-C', wt.worktreePath, 'add', '-A'], { stdio: 'ignore' });
      execFileSync('git', ['-C', wt.worktreePath, 'commit', '-m', 'agent edit'], { stdio: 'ignore' });

      const changed = await engine._getWorktreeChangedFiles(wt.worktreePath, baseSha);
      assert.ok(changed.includes('src/agy-client.mjs'), '_getWorktreeChangedFiles must detect committed changes via prevCommitSha');
      assert.throws(() => assertLabProtectedCoreClean('self', changed, { isSelf: true }), (err) => err?.statusCode === 403);
    } finally {
      if (prevData === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevData;
      if (prevSelf === undefined) delete process.env.QUORUM_SELF_REPO_DIR;
      else process.env.QUORUM_SELF_REPO_DIR = prevSelf;
      if (prevAllow === undefined) delete process.env.QUORUM_ALLOW_ANY_REPO;
      else process.env.QUORUM_ALLOW_ANY_REPO = prevAllow;
      if (prevRo === undefined) delete process.env.QUORUM_SELF_DEV_READONLY;
      else process.env.QUORUM_SELF_DEV_READONLY = prevRo;
    }
  });
});
