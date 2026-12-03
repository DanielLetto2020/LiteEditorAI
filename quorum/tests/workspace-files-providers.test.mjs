import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AiProviderRouter, buildAugmentedEnv, normalizeProviderId } from '../src/ai-provider-router.mjs';
import { LabEngine, resolvePythonExecutable } from '../src/lab-engine.mjs';
import { listProjectTree, readProjectFile, writeProjectFile } from '../src/project-files.mjs';
import {
  readProjectQuorumBootstrap,
  syncAllProjectQuorumData,
  syncLabToProjectQuorum,
  syncProjectConfigAndBoard,
} from '../src/project-workspace.mjs';
import { createQuorumApp } from '../src/server.mjs';

const tempDirs = [];
const activeServers = [];

function makeTempDir(prefix = 'quorum-wfp-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(repoPath) {
  const env = { ...process.env, LC_ALL: 'C' };
  fs.mkdirSync(repoPath, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoPath], { env });
  execFileSync('git', ['-C', repoPath, 'config', 'user.email', 'test@quorum.local'], { env });
  execFileSync('git', ['-C', repoPath, 'config', 'user.name', 'Quorum Test'], { env });
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Demo Project\n', 'utf8');
  execFileSync('git', ['-C', repoPath, 'add', '-A'], { env });
  execFileSync('git', ['-C', repoPath, 'commit', '-m', 'chore: init'], { env });
}

afterEach(async () => {
  for (const srv of activeServers.splice(0)) {
    await new Promise((resolve) => srv.close(resolve));
  }
  await new Promise((r) => setTimeout(r, 30));
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  delete process.env.QUORUM_DATA_DIR;
  delete process.env.QUORUM_DEFAULT_REPO;
  delete process.env.QUORUM_ALLOWED_ROOTS;
  delete process.env.QUORUM_PROJECTS_ROOT;
});

describe('AI Providers, .quorum/ Project Workspace, and Project File Explorer', () => {
  it('routes antigravity prompts cleanly, catalogs subscriptions, and persists employee provider/model', async () => {
    const calls = [];
    const mockAgy = {
      getCachedModels: () => ({
        cached: true,
        agyAvailable: true,
        models: [
          { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', family: 'Gemini 4 Neon', effort: 'High' },
          { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', family: 'Gemini 4 Hydrogen', effort: 'High' },
        ],
      }),
      listModels: async () => [
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', family: 'Gemini 4 Neon', effort: 'High' },
        { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', family: 'Gemini 4 Hydrogen', effort: 'High' },
      ],
      runPrompt: async (opts) => {
        calls.push(opts);
        return {
          ok: true,
          text: JSON.stringify({ reply: 'Готово', questions: [], stickers: [] }),
          parsedJson: { reply: 'Готово', questions: [], stickers: [] },
          model: opts.model,
          metrics: { totalTokens: 12, durationMs: 25, cacheHitPct: 50 },
        };
      },
      abortAll: () => 0,
    };

    assert.equal(normalizeProviderId('codex'), 'codex');
    assert.equal(normalizeProviderId('CLAUDE'), 'claude');
    assert.equal(normalizeProviderId('unknown-x'), '');

    const router = new AiProviderRouter({ agyClient: mockAgy });
    const catalog = await router.getProvidersCatalog();
    assert.equal(catalog.providers.length, 3);
    assert.deepEqual(
      catalog.providers.map((p) => p.id),
      ['antigravity', 'codex', 'claude']
    );
    await router.runPrompt({ model: 'gemini-4-hydrogen-high', prompt: 'hi' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'gemini-4-hydrogen-high');

    const rootDir = makeTempDir('quorum-prov-root-');
    const repoPath = path.join(rootDir, 'demo-app');
    const dataDir = path.join(rootDir, 'data');
    initGitRepo(repoPath);

    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_DEFAULT_REPO = repoPath;
    process.env.QUORUM_ALLOWED_ROOTS = rootDir;
    process.env.QUORUM_PROJECTS_ROOT = rootDir;

    const app = createQuorumApp({ agyClient: mockAgy, skipAgyModelsOnHealth: true });
    await app.hub.getStateSnapshot();
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const provRes = await fetch(`${base}/api/providers`).then((r) => r.json());
    assert.equal(provRes.ok, true);
    assert.ok(provRes.providers.some((p) => p.id === 'codex' && Array.isArray(p.models) && p.models.length > 0));
    assert.ok(provRes.providers.some((p) => p.id === 'claude' && p.models.some((m) => m.id === 'sonnet')));

    const talent = await app.hub.getTalentState();
    const archEmp = talent.activeEmployees.find((e) => e.roleId === 'architect');
    assert.ok(archEmp);

    const patchRes = await fetch(`${base}/api/talent/${archEmp.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'antigravity', model: 'gemini-4-neon-high' }),
    }).then((r) => r.json());
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.employee.provider, 'antigravity');
    assert.equal(patchRes.employee.model, 'gemini-4-neon-high');

    const talentAfter = await app.hub.getTalentState();
    const archAfter = talentAfter.activeEmployees.find((e) => e.id === archEmp.id);
    assert.equal(archAfter.provider, 'antigravity');
    assert.equal(archAfter.model, 'gemini-4-neon-high');
  });

  it('maintains centralized .quorum/{config,board,planers,labs} without polluting repo or git status', async () => {
    const rootDir = makeTempDir('quorum-ws-');
    const dataDir = path.join(rootDir, 'quorum-data');
    const repoPath = path.join(rootDir, 'clean-repo');
    initGitRepo(repoPath);

    const prevDataDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = dataDir;
    try {
      const project = {
        id: 'proj-1',
        name: 'Clean Repo',
        repoPath,
        branchName: 'quorum/clean-repo',
        verifyCommand: 'node --test',
        defaultDepartmentId: 'dept-core',
        departmentIds: ['dept-core'],
        stickers: [{ id: 'stk-1', column: 'memory', title: 'Решение #1', body: 'Использовать ESM', pinned: true }],
        sessions: [
          {
            id: 'sess-aabb1122',
            number: 1,
            title: 'Архитектура старт',
            status: 'idle',
            updatedAt: new Date().toISOString(),
            messages: [
              { senderType: 'user', body: 'Обсудим схему .quorum/', time: '10:00:00' },
              { senderType: 'agent', roleLabel: 'Архитектор', model: 'gemini-4-hydrogen-high', body: 'Всё чисто', time: '10:00:05' },
            ],
          },
        ],
      };

      const qDir = await syncProjectConfigAndBoard(project);
      assert.equal(fs.existsSync(path.join(repoPath, '.quorum')), false, 'target repo must NOT have .quorum/');
      assert.ok(fs.existsSync(path.join(qDir, 'config.json')));
      assert.ok(fs.existsSync(path.join(qDir, 'board.json')));
      assert.ok(fs.existsSync(path.join(qDir, 'board.md')));

      // Sync lab session folder into centralized labs/<slug>/
      const labWt = makeTempDir('quorum-lab-wt-');
      fs.mkdirSync(path.join(labWt, 'experiments', 'n-1'), { recursive: true });
      fs.writeFileSync(path.join(labWt, 'experiments', 'n-1', 'bench.mjs'), 'console.log(42);\n', 'utf8');
      const lab = {
        id: 'lab-12345678',
        slug: 'speed-lab',
        title: 'Speed Lab',
        goal: 'x10 speedup',
        criteria: 'tests pass',
        contextMode: 'project',
        projectId: 'proj-1',
        repoPath,
        worktreePath: labWt,
        status: 'paused',
        completedCycles: 2,
        targetCycles: 10,
        departmentIds: ['dept-core'],
        nodes: [{ id: 'n-root', depth: 0, title: 'Root', status: 'root' }],
      };
      await syncAllProjectQuorumData(project, [lab]);
      const syncedLabDir = await syncLabToProjectQuorum(lab, repoPath);
      assert.ok(fs.existsSync(path.join(syncedLabDir, 'lab.json')));
      assert.ok(fs.existsSync(path.join(syncedLabDir, 'LAB_REPORT.md')));
      assert.ok(fs.existsSync(path.join(syncedLabDir, 'experiments', 'n-1', 'bench.mjs')));

      const boot = readProjectQuorumBootstrap(repoPath, 'proj-1');
      assert.equal(boot.config.name, 'Clean Repo');
      assert.equal(boot.stickers.length, 0);
      assert.equal(JSON.parse(fs.readFileSync(path.join(qDir, 'board.json'), 'utf8')).version, 2);

      // Git status & .git/info/exclude stay completely untouched!
      const gitStatus = execFileSync('git', ['-C', repoPath, 'status', '--porcelain'], { encoding: 'utf8' });
      assert.equal(gitStatus.trim(), '');
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
    }
  });

  it('serves Project File Explorer HTTP API and enforces security boundaries', async () => {
    const rootDir = makeTempDir('quorum-files-root-');
    const repoPath = path.join(rootDir, 'files-app');
    const dataDir = path.join(rootDir, 'data');
    initGitRepo(repoPath);

    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_DEFAULT_REPO = repoPath;
    process.env.QUORUM_ALLOWED_ROOTS = rootDir;
    process.env.QUORUM_PROJECTS_ROOT = rootDir;

    const app = createQuorumApp({ skipAgyModelsOnHealth: true });
    app.workspaceGit.openProject({ repoPath });
    await app.hub.getStateSnapshot();
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Tree includes .quorum/
    const treeRes = await fetch(`${base}/api/files/tree`).then((r) => r.json());
    assert.equal(treeRes.ok, true);
    assert.ok(treeRes.tree.some((n) => n.name === '.quorum' && n.isQuorum));

    // Write & Read
    const writeRes = await fetch(`${base}/api/files/write`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'src/hello.mjs', content: 'export const x = 7;\n' }),
    }).then((r) => r.json());
    assert.equal(writeRes.ok, true);

    const readRes = await fetch(`${base}/api/files/read?path=src/hello.mjs`).then((r) => r.json());
    assert.equal(readRes.ok, true);
    assert.equal(readRes.content, 'export const x = 7;\n');

    // Download raw
    const dlRes = await fetch(`${base}/api/files/raw?path=src/hello.mjs&download=1`);
    assert.equal(dlRes.status, 200);
    assert.ok((dlRes.headers.get('content-disposition') || '').includes('attachment'));
    assert.equal(await dlRes.text(), 'export const x = 7;\n');

    // Mkdir & Move
    const mkRes = await fetch(`${base}/api/files/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'archive' }),
    });
    assert.equal(mkRes.status, 201);

    const mvRes = await fetch(`${base}/api/files/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'src/hello.mjs', to: 'archive/hello.mjs' }),
    }).then((r) => r.json());
    assert.equal(mvRes.ok, true);

    // Upload base64
    const upRes = await fetch(`${base}/api/files/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dir: 'archive',
        files: [{ name: 'notes.txt', contentBase64: Buffer.from('Привет Quorum', 'utf8').toString('base64') }],
      }),
    });
    assert.equal(upRes.status, 201);
    const upRead = await readProjectFile(repoPath, 'archive/notes.txt');
    assert.equal(upRead.content, 'Привет Quorum');

    // Delete
    const delRes = await fetch(`${base}/api/files/delete?path=archive/notes.txt`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(delRes.ok, true);
    await assert.rejects(() => readProjectFile(repoPath, 'archive/notes.txt'), /не найден/i);

    // Security boundaries: path traversal, .git, virtual .quorum traversal
    const travRes = await fetch(`${base}/api/files/read?path=../../etc/passwd`);
    assert.equal(travRes.status, 403);
    const qTravRes = await fetch(`${base}/api/files/read?path=.quorum/../../etc/passwd`);
    assert.equal(qTravRes.status, 403);
    await assert.rejects(() => writeProjectFile(repoPath, '.git/config', 'bad'), /запрещ/i);

    // Explicit projectId scoping (normal project vs selfMode project)
    const firstPid = treeRes.projectId;
    const secondRepo = path.join(rootDir, 'second-app');
    initGitRepo(secondRepo);
    fs.writeFileSync(path.join(secondRepo, 'README.md'), '# Second Repo\n', 'utf8');
    const openSecond = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: secondRepo, name: 'Second' }),
    }).then((r) => r.json());
    const secondPid = openSecond.activeProjectId;
    assert.notEqual(secondPid, firstPid);

    // Query files of first project explicitly via projectId even though second project is active
    const firstTreeExplicit = await fetch(`${base}/api/files/tree?projectId=${encodeURIComponent(firstPid)}`).then((r) => r.json());
    assert.equal(firstTreeExplicit.ok, true);
    assert.equal(firstTreeExplicit.projectId, firstPid);
    const firstReadExplicit = await fetch(`${base}/api/files/read?path=archive/hello.mjs&projectId=${encodeURIComponent(firstPid)}`).then((r) => r.json());
    assert.equal(firstReadExplicit.ok, true);
    assert.equal(firstReadExplicit.content, 'export const x = 7;\n');
    assert.ok(firstReadExplicit.absPath, 'readProjectFile returns absPath for host editor jump');

    // Open selfMode & verify /api/files/tree reports isSelf=true cleanly
    process.env.QUORUM_SELF_REPO_DIR = repoPath;
    const selfOpen = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selfMode: true }),
    }).then((r) => r.json());
    assert.equal(selfOpen.activeProjectId, 'quorum-self');
    const selfTree = await fetch(`${base}/api/files/tree?projectId=quorum-self`).then((r) => r.json());
    assert.equal(selfTree.ok, true);
    assert.equal(selfTree.projectId, 'quorum-self');
    assert.equal(selfTree.isSelf, true);
  });

  it('supports soft pause, hard stop, and resume targetCycles in LabEngine', async () => {
    const rootDir = makeTempDir('quorum-lab-lifecycle-');
    const repoPath = path.join(rootDir, 'demo-app');
    const dataDir = path.join(rootDir, 'data');
    initGitRepo(repoPath);

    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_DEFAULT_REPO = repoPath;
    process.env.QUORUM_ALLOWED_ROOTS = rootDir;
    process.env.QUORUM_PROJECTS_ROOT = rootDir;

    const r1Prompts = [];
    let holdGate = false;
    const gateResolvers = [];
    const releaseGates = () => {
      holdGate = false;
      for (const r of gateResolvers.splice(0)) r();
    };
    const slowMockAgy = {
      getCachedModels: () => ({ cached: true, agyAvailable: true, models: [] }),
      listModels: async () => [],
      abortAll: () => 0,
      runPrompt: async (opts) => {
        if (String(opts.systemPrompt || '').includes('РАУНД 1')) {
          r1Prompts.push(opts.systemPrompt);
          return {
            ok: true,
            text: JSON.stringify({
              summary: 'Only architect opinion',
              good: [],
              bad: [],
              proposals: [],
              recommendChange: false,
              confidence: 0.9,
              blockers: [],
            }),
            parsedJson: {
              summary: 'Only architect opinion',
              good: [],
              bad: [],
              proposals: [],
              recommendChange: false,
              confidence: 0.9,
              blockers: [],
            },
            model: opts.model,
            metrics: { totalTokens: 10, durationMs: 10, cacheHitPct: 0 },
          };
        }
        if (String(opts.systemPrompt || '').includes('ПРЕДСЕДАТЕЛЬ') || String(opts.systemPrompt || '').includes('Председатель консилиума')) {
          return {
            ok: true,
            text: JSON.stringify({ decision: 'reject', verdictTitle: 'Отклонено', summary: 'Ок', acceptedTasks: [], rejectedIdeas: [], acceptanceCriteria: [] }),
            parsedJson: { decision: 'reject', verdictTitle: 'Отклонено', summary: 'Ок', acceptedTasks: [], rejectedIdeas: [], acceptanceCriteria: [] },
            model: opts.model,
            metrics: { totalTokens: 10, durationMs: 10, cacheHitPct: 0 },
          };
        }
        if (holdGate) {
          await new Promise((resolve, reject) => {
            if (opts.signal?.aborted) {
              const e = new Error('Aborted');
              e.name = 'AbortError';
              reject(e);
              return;
            }
            const onAb = () => {
              const e = new Error('Aborted');
              e.name = 'AbortError';
              reject(e);
            };
            opts.signal?.addEventListener('abort', onAb, { once: true });
            gateResolvers.push(() => {
              opts.signal?.removeEventListener('abort', onAb);
              resolve();
            });
          });
        }
        return {
          ok: true,
          text: JSON.stringify({
            hypotheses: [{ title: 'H1', hypothesis: 'Test H1', authorRole: 'architect', priority: 'high' }],
            executive: 'Seeded',
            nextSuggestions: [],
          }),
          parsedJson: {
            hypotheses: [{ title: 'H1', hypothesis: 'Test H1', authorRole: 'architect', priority: 'high' }],
            executive: 'Seeded',
            nextSuggestions: [],
          },
          model: opts.model,
          metrics: { totalTokens: 10, durationMs: 10, cacheHitPct: 0 },
        };
      },
    };

    const app = createQuorumApp({ agyClient: slowMockAgy, skipAgyModelsOnHealth: true });
    await app.hub.getStateSnapshot();
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Soft pause waits for current step, pauses before next step, and resume preserves targetCycles
    const lab = await app.labEngine.createLab({
      title: 'Pause Test',
      goal: 'Verify soft pause & resume',
      contextMode: 'sandbox',
      cyclesPerBatch: 3,
      codeEnabled: false,
      webResearchEnabled: false,
    });
    holdGate = true;
    await app.labEngine.startCycles(lab.id, { cycles: 3 });
    await new Promise((r) => setTimeout(r, 40));

    const pauseRes = await fetch(`${base}/api/sessions/${lab.id}/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'soft' }),
    }).then((r) => r.json());
    assert.equal(pauseRes.pausing, true);
    assert.equal(app.labEngine.getActiveRunStatus().pausing, true);

    releaseGates();
    await app.labEngine._waitLabLoopStop('', 4000);
    const pausedLab = app.labEngine.getLab(lab.id);
    assert.equal(pausedLab.status, 'paused');
    assert.equal(pausedLab.completedCycles, 1);
    assert.equal(pausedLab.targetCycles, 3);

    // Resume keeps targetCycles = 3 instead of adding +3
    holdGate = true;
    await app.labEngine.startCycles(lab.id, { resume: true });
    assert.equal(app.labEngine.getLab(lab.id).targetCycles, 3);
    await new Promise((r) => setTimeout(r, 30));

    // Hard stop endpoint aborts immediately
    const stopRes = await fetch(`${base}/api/sessions/${lab.id}/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => r.json());
    assert.equal(stopRes.paused, true);
    assert.equal(stopRes.mode, 'hard');
    releaseGates();
    await app.labEngine._waitLabLoopStop('', 4000);
    assert.equal(app.labEngine.getLab(lab.id).status, 'paused');
  });

  it('augments PATH for spawned tools and prioritizes worktree/repo venv in resolvePythonExecutable', () => {
    const augmented = buildAugmentedEnv({ PATH: '/usr/bin:/bin', CUSTOM_FLAG: '1' });
    const parts = augmented.PATH.split(path.delimiter);
    assert.equal(parts[0], path.dirname(process.execPath));
    assert.ok(parts.includes('/usr/bin'));
    assert.equal(augmented.CUSTOM_FLAG, '1');

    const root = makeTempDir('quorum-py-resolve-');
    const wt = path.join(root, 'wt');
    const repo = path.join(root, 'repo');
    const wtPy = path.join(wt, '.venv', 'bin', 'python3');
    const repoPy = path.join(repo, '.venv', 'bin', 'python3');
    fs.mkdirSync(path.dirname(wtPy), { recursive: true });
    fs.mkdirSync(path.dirname(repoPy), { recursive: true });
    fs.writeFileSync(wtPy, '#!/bin/sh\nexit 0\n', 'utf8');
    fs.writeFileSync(repoPy, '#!/bin/sh\nexit 0\n', 'utf8');

    assert.equal(resolvePythonExecutable(wt, repo), wtPy);
    fs.unlinkSync(wtPy);
    assert.equal(resolvePythonExecutable(wt, repo), repoPy);
  });
});
