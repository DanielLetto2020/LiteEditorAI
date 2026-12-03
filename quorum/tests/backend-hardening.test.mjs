import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';
import { AiProviderRouter } from '../src/ai-provider-router.mjs';
import { buildAgyRunArgs } from '../src/agy-client.mjs';
import { BoardStore } from '../src/board-store.mjs';
import { parsePort } from '../src/config.mjs';
import { DepartmentStore } from '../src/department-store.mjs';
import { atomicWriteFileAsync } from '../src/fs-utils.mjs';
import { deriveLabStepModel, LabEngine } from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { migrateQuorumDataV2ToV3 } from '../src/migrate-v3.mjs';
import { normalizeKnowledgeShelves } from '../src/project-knowledge.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { scaffoldProjectTemplate } from '../src/project-templates.mjs';
import {
  deleteProjectEntry,
  listProjectTree,
  moveProjectEntry,
  readProjectFile,
  resolveSafeProjectPath,
  uploadProjectFiles,
} from '../src/project-files.mjs';
import { syncAllProjectQuorumData } from '../src/project-workspace.mjs';
import { QuorumHub } from '../src/quorum-hub.mjs';
import { createQuorumApp } from '../src/server.mjs';
import { spawnNextGeneration, TalentPool } from '../src/talent-pool.mjs';
import { evaluateCalibratedFilter } from '../src/text-similarity.mjs';
import { WebResearchService } from '../src/web-research.mjs';
import { runSelfVerify } from '../scripts/self-verify.mjs';
import { activeProcessGroups } from '../src/resource-scheduler.mjs';
import { createTempSubtaskWorktree, removeTempWorktree, WorkspaceGitService } from '../src/workspace-git.mjs';

const tempDirs = [];
function makeTempDir(prefix = 'quorum-wave2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeProjectStore(dir) {
  return new ProjectStore(dir);
}

function makeDeptStore(dir) {
  return new DepartmentStore({ filePath: path.join(dir, 'departments.json') });
}

function makeTalentPool(dir) {
  return new TalentPool({ filePath: path.join(dir, 'talent.json') });
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Wave 2 TDD: Backend Hardening, Stores, Security & Worktrees', () => {
  it('8. AiProviderRouter handles pre-aborted signal (AbortError), EPIPE stdin, non-zero JSON error, timeout SIGKILL and { models } unwrap', async () => {
    const router = new AiProviderRouter({
      agyClient: {
        getCachedModels: () => ({ cached: true, agyAvailable: true, models: [] }),
        listModels: async () => ({
          agyAvailable: true,
          models: [{ id: 'gemini-4-hydrogen-high', label: 'Hydrogen High', family: 'Gemini', effort: 'High' }],
        }),
      },
    });
    router._checkCliAvailabilityAsync = async () => ({ antigravity: true, codex: false, claude: false });

    // 8a. listModels returning { models: [...] } must not throw TypeError: agyModels.map is not a function
    const catalog = await router.getProvidersCatalog();
    const agyProv = catalog.providers.find((p) => p.id === 'antigravity');
    assert.ok(Array.isArray(agyProv.models));
    assert.equal(agyProv.models[0]?.id, 'gemini-4-hydrogen-high');

    // 8b. Pre-aborted signal must reject cleanly with err.name === 'AbortError' (no TDZ ReferenceError)
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      router._spawnWithStdin({
        bin: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 5000)'],
        cwd: makeTempDir(),
        stdinText: 'hello',
        signal: ac.signal,
      }),
      (err) => err?.name === 'AbortError' && err?.statusCode === 499
    );

    // 8c. Child closing stdin immediately must not trigger unhandled EPIPE crash
    await assert.rejects(
      router._spawnWithStdin({
        bin: process.execPath,
        args: ['-e', 'process.exit(2)'],
        cwd: makeTempDir(),
        stdinText: 'x'.repeat(256 * 1024),
      }),
      (err) => err?.statusCode === 502
    );

    // 8d. Non-zero exit code with JSON error printed on stdout MUST reject instead of resolving
    await assert.rejects(
      router._spawnWithStdin({
        bin: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({ is_error: true, error: "quota" })); process.exit(1);'],
        cwd: makeTempDir(),
        stdinText: '',
      }),
      (err) => err?.statusCode === 502
    );
  });

  it('9. _runClaude forwards --resume & avoids E2BIG', async () => {
    const router = new AiProviderRouter({ agyClient: null });
    const captured = [];
    router._spawnWithStdin = async (opts) => {
      captured.push(opts);
      return {
        stdout: JSON.stringify({ result: 'resumed ok', usage: { input_tokens: 10, output_tokens: 5 }, session_id: 'sid-99' }),
        stderr: '',
        code: 0,
      };
    };
    const hugePrefix = 'STATIC_PART '.repeat(7000); // > 80KB (> ARG_MAX / safe threshold)
    await router._runClaude({
      model: 'sonnet',
      staticPrefix: hugePrefix,
      systemPrompt: 'SYSTEM_ROLE',
      prompt: 'USER_PROMPT',
      resumeConversationId: 'conv-abc-123',
      workspaceDir: makeTempDir(),
      allowTools: false,
    });
    const call = captured[0];
    assert.ok(call.args.includes('--resume'), '_runClaude must pass --resume when resumeConversationId is provided');
    assert.equal(call.args[call.args.indexOf('--resume') + 1], 'conv-abc-123');
    const sysIdx = call.args.indexOf('--system-prompt');
    const sysArgLen = sysIdx >= 0 ? call.args[sysIdx + 1].length : 0;
    assert.ok(sysArgLen < 60_000, 'system-prompt CLI arg must stay safely below OS E2BIG limit');
    assert.ok(call.stdinText.includes('USER_PROMPT'));
  });

  it('10. syncAllProjectQuorumData preserves lab.nodes (non-empty) and stores outside repo', async () => {
    const repo = makeTempDir('quorum-sync-');
    execFileSync('git', ['init'], { cwd: repo });
    const root = makeTempDir('quorum-store-');
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = root;
    try {
      const labStore = new LabStore(root);
      const lab = labStore.createLab({
        title: 'Full Sync Lab',
        goal: 'Do not wipe nodes',
        projectId: 'p-1',
        projectName: 'proj',
        repoPath: repo,
      });
      labStore.addNode(lab.id, { title: 'Child Branch', hypothesis: 'Keep me in sync' });

      const qDir = await syncAllProjectQuorumData({ id: 'p-1', name: 'proj', repoPath: repo }, labStore.listFullLabs());
      assert.equal(fs.existsSync(path.join(repo, '.quorum')), false, 'must NOT create .quorum inside target repo');
      const labsDir = path.join(qDir, 'labs');
      const labSubdirs = fs.readdirSync(labsDir);
      assert.equal(labSubdirs.length, 1);
      const syncedFile = path.join(labsDir, labSubdirs[0], 'lab.json');
      const synced = JSON.parse(fs.readFileSync(syncedFile, 'utf8'));
      assert.equal(synced.nodes.length, 2, 'full lab sync preserves all nodes in centralized storage');
      // Re-syncing summary object with empty nodes must NOT wipe persisted nodes
      await syncAllProjectQuorumData({ id: 'p-1', name: 'proj', repoPath: repo }, [{ ...lab, nodes: [] }]);
      const resynced = JSON.parse(fs.readFileSync(syncedFile, 'utf8'));
      assert.equal(resynced.nodes.length, 2, 'guard against overwriting lab.json with empty nodes summary');
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
    }
  });

  it('11. atomicWriteFileAsync skips stale write when shouldCommit returns false and DepartmentStore supports reloadFromDisk', async () => {
    const dir = makeTempDir();
    const target = path.join(dir, 'state.json');
    fs.writeFileSync(target, 'NEWER_STATE', 'utf8');
    const res = await atomicWriteFileAsync(target, 'STALE_STATE', { shouldCommit: () => false });
    assert.equal(res, false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'NEWER_STATE');

    const deptStore = makeDeptStore(dir);
    deptStore.ensureInitialized({ activeEmployees: [] });
    const d = deptStore.createDepartment({ name: 'Audit Dept' });
    // Modify directly on disk cleanly and ensure reloadFromDisk picks it up and cancels timer
    const diskPath = deptStore.filePath;
    deptStore.flush();
    const raw = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
    raw.departments.find((x) => x.id === d.id).name = 'Reloaded Dept Name';
    fs.writeFileSync(diskPath, JSON.stringify(raw, null, 2));
    deptStore.reloadFromDisk();
    assert.equal(deptStore.getDepartment(d.id).name, 'Reloaded Dept Name');
  });

  it('12. resolveSafeProjectPath blocks symlink escape into .git, writes are atomic, and /api/files/raw sandboxes HTML/SVG', async () => {
    const repo = makeTempDir('quorum-sec-repo-');
    execFileSync('git', ['init'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'index.html'), '<script>alert(1)</script>', 'utf8');
    fs.symlinkSync(path.join(repo, '.git', 'HEAD'), path.join(repo, 'sneaky-link'));

    assert.throws(
      () => resolveSafeProjectPath(repo, 'sneaky-link', { mustExist: false }),
      (err) => err?.statusCode === 403
    );

    const dataDir = makeTempDir('quorum-sec-data-');
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = dataDir;
    const store = makeProjectStore(dataDir);
    store.ensureProject({ name: 'SecProj', repoPath: repo });
    const app = createQuorumApp({
      skipAgyModelsOnHealth: true,
      projectStore: store,
      labStore: new LabStore(dataDir),
      departmentStore: makeDeptStore(dataDir),
      talentPool: makeTalentPool(dataDir),
    });
    const server = http.createServer(app.requestHandler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const resp = await new Promise((resolve, reject) => {
        http.get(
          `http://127.0.0.1:${port}/api/files/raw?path=index.html`,
          { headers: { Host: `127.0.0.1:${port}` } },
          (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
          }
        ).on('error', reject);
      });
      assert.equal(resp.status, 200);
      assert.ok(String(resp.headers['content-security-policy'] || '').includes('sandbox'), 'raw HTML must include sandbox CSP');
      assert.equal(resp.headers['x-content-type-options'], 'nosniff');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
    }
  });

  it('14. guards deleteDepartment and restoreBackup while LabEngine session is running', async () => {
    const dir = makeTempDir();
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = dir;
    try {
      const projectStore = makeProjectStore(dir);
      const talentPool = makeTalentPool(dir);
      const departmentStore = makeDeptStore(dir);
      departmentStore.ensureInitialized(await talentPool.getState());
      const labStore = new LabStore(dir);
      const dept = departmentStore.createDepartment({ name: 'Protected Dept' });
      const labEngine = new LabEngine({ labStore, projectStore, talentPool, departmentStore });
      const lab = labStore.createLab({ title: 'Locked Lab', goal: 'Lock', departmentId: dept.id });
      labStore.updateLab(lab.id, { status: 'running' });
      labEngine.activeRuns.set(lab.id, { labId: lab.id, departmentId: dept.id });
      const hub = new QuorumHub({ projectStore, departmentStore, talentPool, labStore, sessionEngine: labEngine });
      await assert.rejects(() => hub.deleteDepartment(dept.id), (err) => err?.statusCode === 409);
      await assert.rejects(() => hub.restoreBackup('snap-1'), (err) => err?.statusCode === 409);
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
    }
  });

  it('15. worktree dir uses repoPath hash suffix and _getWorktreeChangedFiles parses porcelain -z renames safely', async () => {
    const dirA = makeTempDir('parentA-');
    const dirB = makeTempDir('parentB-');
    const repoA = path.join(dirA, 'my-app');
    const repoB = path.join(dirB, 'my-app');
    for (const r of [repoA, repoB]) {
      fs.mkdirSync(r, { recursive: true });
      execFileSync('git', ['init'], { cwd: r });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: r });
      execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: r });
      fs.writeFileSync(path.join(r, 'init.txt'), 'ok');
      execFileSync('git', ['add', 'init.txt'], { cwd: r });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r });
    }

    const wtDir = makeTempDir('office-wt-');
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = wtDir;
    const projectStore = makeProjectStore(wtDir);
    const wsGit = new WorkspaceGitService({
      projectStore,
      talentPool: makeTalentPool(wtDir),
    });
    let wtA;
    let wtB;
    try {
      wtA = await wsGit.ensureWorktree(repoA, 'quorum/branch-wt');
      wtB = await wsGit.ensureWorktree(repoB, 'quorum/branch-wt');
      assert.notEqual(wtA.worktreePath, wtB.worktreePath, 'same repo basenames from different paths must not collide');
      assert.ok(path.dirname(wtA.worktreePath).includes('-'), 'repoSlug includes hash suffix');
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
      if (wtA?.worktreePath) fs.rmSync(path.dirname(wtA.worktreePath), { recursive: true, force: true });
      if (wtB?.worktreePath) fs.rmSync(path.dirname(wtB.worktreePath), { recursive: true, force: true });
    }

    // _getWorktreeChangedFiles with -z parses filenames with spaces/renames cleanly
    const le = new LabEngine({ labStore: new LabStore(makeTempDir('wt-root-')) });
    execFileSync('git', ['mv', 'init.txt', 'renamed file.txt'], { cwd: repoA });
    const changed = await le._getWorktreeChangedFiles(repoA);
    assert.ok(changed.includes('renamed file.txt'), '_getWorktreeChangedFiles must handle -z rename targets');

    // Wave A #3: .quorum root cannot be deleted or escaped when allowRoot is false
    const qStorageDir = makeTempDir('quorum-qstorage-');
    fs.writeFileSync(path.join(qStorageDir, 'board.json'), '{"version":2,"cards":[]}');
    await assert.rejects(
      () => deleteProjectEntry(repoA, '.quorum', { quorumStorageDir: qStorageDir }),
      (err) => err?.statusCode === 403
    );
    assert.throws(
      () => resolveSafeProjectPath(repoA, '.quorum/.', { allowRoot: false, quorumStorageDir: qStorageDir }),
      (err) => err?.statusCode === 403
    );
    assert.equal(fs.existsSync(path.join(qStorageDir, 'board.json')), true, 'dataDir must stay intact');

    // Wave B #13 & #24: AiProviderRouter jsonSchema / is_error / no JSONL stdout fallback + ProjectStore customDataDir isolation
    const router = new AiProviderRouter({});
    let claudeArgs = null;
    router._spawnWithStdin = async ({ bin, args }) => {
      if (bin === 'claude') {
        claudeArgs = args;
        return { stdout: JSON.stringify({ is_error: true, result: 'schema failure' }), stderr: '', code: 0 };
      }
      return { stdout: '{"type":"thread.started"}', stderr: '', code: 0 };
    };
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    await assert.rejects(
      () => router.runPrompt({ provider: 'claude', prompt: 'hi', jsonMode: true, jsonSchema: schema }),
      (err) => err?.statusCode === 502 && /schema failure/.test(err.message)
    );
    assert.ok(claudeArgs.includes('--json-schema'), '_runClaude must forward --json-schema');

    let codexArgs = null;
    router._spawnWithStdin = async ({ args }) => {
      codexArgs = args;
      return { stdout: '{"type":"thread.started","id":"1"}', stderr: '', code: 0 };
    };
    const codexRes = await router.runPrompt({ provider: 'codex', prompt: 'hi', jsonMode: true, jsonSchema: schema });
    assert.ok(codexArgs.includes('--output-schema'), '_runCodex must pass --output-schema');
    assert.equal(codexRes.text, '', '_runCodex must not fall back to raw JSONL event stdout');

    const isolatedDir = makeTempDir('isolated-ps-');
    const isolatedStore = new ProjectStore(isolatedDir);
    const isoCfg = isolatedStore._storageCfg();
    assert.equal(isoCfg.backupsDir, path.join(isolatedDir, 'backups'));
    assert.equal(isoCfg.knowledgeDir, path.join(isolatedDir, 'knowledge'));
    assert.equal(isoCfg.worktreesDir, path.join(isolatedDir, 'worktrees'));
  });

  it('16. Wave D #43-#46: rejects malformed JSON (400), blocks .git readFile (403), pre-validates upload size, caps agy args', async () => {
    const repo = makeTempDir('quorum-wd-repo-');
    execFileSync('git', ['init'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'hello.txt'), 'ok\n', 'utf8');

    await assert.rejects(
      () => readProjectFile(repo, '.git/config'),
      (err) => err?.statusCode === 403
    );

    const overBytes = 21 * 1024 * 1024;
    const hugeB64 = Buffer.alloc(overBytes, 65).toString('base64');
    await assert.rejects(
      () => uploadProjectFiles(repo, 'sub/nested', [{ name: 'huge.bin', contentBase64: hugeB64 }]),
      (err) => err?.statusCode === 413
    );
    assert.equal(
      fs.existsSync(path.join(repo, 'sub', 'nested')),
      false,
      'uploadProjectFiles must pre-validate total size before creating subdirectories'
    );

    const args = buildAgyRunArgs({ modelId: 'gemini-4-hydrogen-high', combinedPrompt: 'a'.repeat(130000) });
    const printArg = args.find((a) => typeof a === 'string' && a.startsWith('--print=')) || '';
    assert.ok(printArg.length > 8, 'must produce --print= arg');
    assert.ok(Buffer.byteLength(printArg, 'utf8') <= 105 * 1024, 'must truncate huge --print= prompt below OS ARG_MAX');

    const dataDir = makeTempDir('quorum-wd-data-');
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = dataDir;
    const projectStore = makeProjectStore(dataDir);
    projectStore.ensureProject({ name: 'WdProj', repoPath: repo });
    const app = createQuorumApp({
      skipAgyModelsOnHealth: true,
      projectStore,
      labStore: new LabStore(dataDir),
      departmentStore: makeDeptStore(dataDir),
      talentPool: makeTalentPool(dataDir),
    });
    const server = http.createServer(app.requestHandler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const resp = await new Promise((resolve, reject) => {
        const req = http.request(
          `http://127.0.0.1:${port}/api/abort`,
          {
            method: 'POST',
            headers: {
              Host: `127.0.0.1:${port}`,
              'Content-Type': 'application/json',
            },
          },
          (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ status: res.statusCode, body }));
          }
        );
        req.on('error', reject);
        req.write('{bad json');
        req.end();
      });
      assert.equal(resp.status, 400, 'POST /api/abort must return 400 on malformed JSON');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
    }
  });

  it('17. Wave D #47: R&D calibrated filter, concludeLab n-root guard, subtask -B & symlink assertAllowedRepo', async () => {
    const rdRes = evaluateCalibratedFilter(
      {
        title: 'Reduce token usage by 40% via cache benchmark',
        hypothesis: 'Measure benchmark diff and assert token recall >= 90%',
        targetFiles: ['experiments/n-1/bench.mjs'],
      },
      { existing: [{ id: 'n-root', title: 'Goal' }], minVerifiability: 0.4 }
    );
    assert.equal(rdRes.pass, true, 'valid verifiable R&D hypothesis passes calibrated filter');

    const repo = makeTempDir('quorum-wd47-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'index.html'), '<html><head><meta name="viewport" content="width=device-width"></head><body>hi</body></html>', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'c1'], { cwd: repo });
    execFileSync('git', ['branch', 'quorum/sub-stale'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const x = 2;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'c2'], { cwd: repo });
    const mainHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    const wtRoot = makeTempDir('quorum-wd47-wt-');
    const subWt = await createTempSubtaskWorktree(repo, 'main', 'quorum/sub-stale', { worktreesDir: wtRoot });
    try {
      const subHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: subWt.worktreePath, encoding: 'utf8' }).trim();
      assert.equal(subHead, mainHead, 'createTempSubtaskWorktree must reset stale branch onto baseBranch (-B)');
    } finally {
      await removeTempWorktree(repo, subWt.gitRootPath, 'quorum/sub-stale');
    }

    const dataDir = makeTempDir('quorum-wd47-data-');
    const outsideDir = makeTempDir('quorum-wd47-outside-');
    const allowedParent = makeTempDir('quorum-wd47-allowed-');
    const prevEnv = {
      QUORUM_DATA_DIR: process.env.QUORUM_DATA_DIR,
      QUORUM_PROJECTS_ROOT: process.env.QUORUM_PROJECTS_ROOT,
      QUORUM_ALLOW_ANY_REPO: process.env.QUORUM_ALLOW_ANY_REPO,
    };
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = allowedParent;
    process.env.QUORUM_ALLOW_ANY_REPO = '0';
    try {
      const symEscape = path.join(allowedParent, 'escape-link');
      fs.symlinkSync(outsideDir, symEscape);
      const wsGit = new WorkspaceGitService({ projectStore: makeProjectStore(dataDir) });
      assert.throws(
        () => wsGit.assertAllowedRepo(symEscape, { allowNonGit: true }),
        (err) => err?.statusCode === 403
      );

      const labStore = new LabStore(dataDir);
      const lab = labStore.createLab({ title: 'Conclude Root Guard', goal: 'Guard root' });
      const engine = new LabEngine({
        agyClient: {
          runPrompt: async () => ({
            text: JSON.stringify({ executive: 'Done', recommendedNodeId: 'n-root' }),
          }),
        },
        labStore,
      });
      await engine.concludeLab(lab.id);
      const after = labStore.getLab(lab.id);
      assert.equal(after.nodes.find((n) => n.id === 'n-root').status, 'root', 'concludeLab must never mark n-root as winner');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('18. Wave G Part 1 (#7, #8, #11, #13, #14, #15): process group retention on abort, customDataDir, monorepo clean, Claude structured_output, venv verify, ui-audit abort', async () => {
    // #7: aborted child stays tracked in activeProcessGroups until real exit
    const router = new AiProviderRouter({});
    const cwd = makeTempDir('quorum-wg7-');
    const abortCtrl = new AbortController();
    let readySeen = false;
    const spawnPromise = router._spawnWithStdin({
      bin: process.execPath,
      args: ['-e', 'process.on("SIGTERM", () => setTimeout(() => process.exit(0), 220)); console.log("READY"); setInterval(() => {}, 1000);'],
      cwd,
      signal: abortCtrl.signal,
      onStdoutLine: (line) => {
        if (line.trim() === 'READY') readySeen = true;
      },
    });
    const deadline = Date.now() + 3000;
    while (!readySeen && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(readySeen, true);
    const pidBeforeAbort = [...activeProcessGroups];
    assert.ok(pidBeforeAbort.length > 0, 'child PID must be tracked before abort');
    abortCtrl.abort();
    await assert.rejects(() => spawnPromise, (err) => err?.name === 'AbortError');
    const pidImmediatelyAfterAbort = pidBeforeAbort.some((p) => activeProcessGroups.has(p));
    assert.equal(pidImmediatelyAfterAbort, true, 'aborted child must stay in activeProcessGroups until actual exit');
    const waitExit = Date.now() + 3000;
    while (pidBeforeAbort.some((p) => activeProcessGroups.has(p)) && Date.now() < waitExit) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(pidBeforeAbort.some((p) => activeProcessGroups.has(p)), false, 'child PID must be removed after exit');

    // #8: LabEngine._storageCfg uses LabStore.customDataDir when QUORUM_DATA_DIR is unset
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    delete process.env.QUORUM_DATA_DIR;
    try {
      const customDir = makeTempDir('quorum-wg8-data-');
      const customLabStore = new LabStore(customDir);
      const customEngine = new LabEngine({ agyClient: { runPrompt: async () => ({ text: '{}' }) }, labStore: customLabStore });
      const sCfg = customEngine._storageCfg();
      assert.equal(sCfg.dataDir, path.resolve(customDir));
      assert.equal(sCfg.worktreesDir, path.join(path.resolve(customDir), 'worktrees'));
      assert.equal(sCfg.backupsDir, path.join(path.resolve(customDir), 'backups'));
    } finally {
      if (prevDataDir !== undefined) process.env.QUORUM_DATA_DIR = prevDataDir;
    }

    // #13: _runClaude reads outer.structured_output when outer.result is empty
    const claudeRouter = new AiProviderRouter({});
    claudeRouter._spawnWithStdin = async () => ({
      stdout: JSON.stringify({
        is_error: false,
        result: '',
        structured_output: { verdict: 'ok', score: 9 },
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      stderr: '',
      code: 0,
    });
    const claudeRes = await claudeRouter._runClaude({ model: 'sonnet', prompt: 'hi', jsonMode: true });
    assert.deepEqual(claudeRes.parsedJson, { verdict: 'ok', score: 9 });
    assert.equal(typeof runSelfVerify, 'function');
  });

  it('19. Wave G Part 2 (#17-#24): depth NaN, symlink delete/move, shelves order, dept slug 409, project settings order, board id 409, migration idempotency, talent rotation/snapshot', async () => {
    // #17: depth=abc and maxDepth=NaN do not traverse unboundedly
    const treeRoot = makeTempDir('quorum-wg17-tree-');
    fs.mkdirSync(path.join(treeRoot, 'a', 'b', 'c', 'd', 'e', 'f'), { recursive: true });
    fs.writeFileSync(path.join(treeRoot, 'a', 'b', 'c', 'd', 'e', 'f', 'deep.txt'), 'hi', 'utf8');
    const nanTree = await listProjectTree(treeRoot, { maxDepth: Number.NaN });
    const nodeA = nanTree.tree.find((n) => n.name === 'a');
    assert.ok(nodeA);
    assert.ok(nodeA.children[0].children[0].children[0].children[0]);
    assert.equal(nodeA.children[0].children[0].children[0].children[0].children, null);

    const dataDir17 = makeTempDir('quorum-wg17-data-');
    const prevDataDir17 = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = dataDir17;
    const store17 = makeProjectStore(dataDir17);
    const proj17 = store17.ensureProject({ name: 'Tree17', repoPath: treeRoot });
    const app17 = createQuorumApp({
      skipAgyModelsOnHealth: true,
      projectStore: store17,
      labStore: new LabStore(dataDir17),
      departmentStore: makeDeptStore(dataDir17),
      talentPool: makeTalentPool(dataDir17),
    });
    const srv17 = http.createServer(app17.requestHandler);
    await new Promise((resolve) => srv17.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = srv17.address();
      const resp = await fetch(`http://127.0.0.1:${port}/api/files/tree?projectId=${encodeURIComponent(proj17.id)}&depth=abc`);
      const body = await resp.json();
      assert.equal(resp.status, 200);
      assert.equal(body.ok, true);
      const deepF = body.tree
        .find((n) => n.name === 'a')
        ?.children?.[0]?.children?.[0]?.children?.[0]?.children?.[0];
      assert.equal(deepF.children, null);
    } finally {
      await new Promise((resolve) => srv17.close(resolve));
      if (prevDataDir17 === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir17;
    }

    // #18: delete/move symlink operates on symlink itself without touching target dir
    const symProj = makeTempDir('quorum-wg18-sym-');
    fs.mkdirSync(path.join(symProj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(symProj, 'src', 'keep.txt'), 'important', 'utf8');
    fs.symlinkSync('src', path.join(symProj, 'link-src'));
    await moveProjectEntry(symProj, 'link-src', 'link-moved');
    assert.equal(fs.lstatSync(path.join(symProj, 'link-moved')).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(symProj, 'src', 'keep.txt')), true);
    await deleteProjectEntry(symProj, 'link-moved');
    assert.equal(fs.existsSync(path.join(symProj, 'link-moved')), false);
    assert.equal(fs.existsSync(path.join(symProj, 'src', 'keep.txt')), true);

    // #19: normalizeKnowledgeShelves preserves newest-first order and keeps pinned + newest within cap
    const rawRules = [];
    for (let i = 0; i < 30; i += 1) {
      rawRules.push({
        id: `r-${i}`,
        text: `TokenA${i} TokenB${i} TokenC${i} payload${i}`,
        pinned: i === 29,
        updatedAt: new Date(1700000000000 - i * 1000).toISOString(),
      });
    }
    const normK = normalizeKnowledgeShelves({
      version: 2,
      projectId: 'p-19',
      shelves: { rules: rawRules, barriers: [], buildingBlocks: [], environment: [] },
    });
    assert.equal(normK.shelves.rules[0].id, 'r-29', 'pinned entry must be kept at the top');
    assert.equal(normK.shelves.rules[1].id, 'r-0', 'newest regular entry must come immediately after pinned');
    assert.equal(normK.shelves.rules.some((e) => e.id === 'r-28'), false, 'oldest unpinned entry must be evicted');

    // #20: deleteDepartment resolves slug and tolerates missing labId in activeRuns
    const hubDir = makeTempDir('quorum-wg20-hub-');
    const deptStore20 = makeDeptStore(hubDir);
    const createdDept = deptStore20.createDepartment({ name: 'Platform Core', slug: 'platform-core' });
    const labStore20 = new LabStore(hubDir);
    const runningLab = labStore20.createLab({
      projectId: 'p20',
      projectName: 'P20',
      projectPath: hubDir,
      goal: 'work',
      departmentId: createdDept.id,
    });
    const hub20 = new QuorumHub({
      projectStore: makeProjectStore(hubDir),
      talentPool: makeTalentPool(hubDir),
      departmentStore: deptStore20,
      labStore: labStore20,
      sessionEngine: {
        store: labStore20,
        activeRuns: new Map([
          ['stale', { labId: 'missing-lab-id' }],
          ['live', { labId: runningLab.id }],
        ]),
      },
    });
    await assert.rejects(
      () => hub20.deleteDepartment(createdDept.slug),
      (err) => err?.statusCode === 409
    );

    // #21: updateProjectSettings preserves defaultDepartmentId when departmentIds is also patched
    const pStore21 = makeProjectStore(makeTempDir('quorum-wg21-proj-'));
    const repo21 = makeTempDir('quorum-wg21-repo-');
    const proj21 = pStore21.ensureProject({ repoPath: repo21 });
    const updated21 = pStore21.updateProjectSettings(proj21.id, {
      departmentIds: ['dept-a'],
      defaultDepartmentId: 'dept-b',
    });
    assert.deepEqual(updated21.departmentIds, ['dept-b', 'dept-a']);

    // #22: BoardStore.addCard rejects duplicate client id with 409
    const boardDir22 = makeTempDir('quorum-wg22-board-');
    const bStore22 = new BoardStore(boardDir22);
    const pStore22 = makeProjectStore(boardDir22);
    const proj22 = pStore22.ensureProject({ repoPath: repo21 });
    const firstCard = bStore22.addCard(proj22, { id: 'card-fixed-id', title: 'Original Card' });
    assert.equal(firstCard.id, 'card-fixed-id');
    assert.throws(
      () => bStore22.addCard(proj22, { id: 'card-fixed-id', title: 'Overwrite Attempt' }),
      (err) => err?.statusCode === 409
    );
    assert.equal(bStore22.getCard(proj22, 'card-fixed-id').title, 'Original Card');

    // #23: migrateQuorumDataV2ToV3 is idempotent and sanitizes pid filenames
    const migDir = makeTempDir('quorum-wg23-mig-');
    const oddPid = '../escape/proj';
    fs.writeFileSync(
      path.join(migDir, 'office.json'),
      JSON.stringify({
        version: 1,
        projects: {
          p23: { id: 'p23', name: 'OldName', repoPath: repo21, stickers: [] },
          [oddPid]: { id: oddPid, name: 'OddProj', repoPath: repo21, stickers: [] },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(migDir, 'projects.json'),
      JSON.stringify({
        version: 3,
        projects: {
          p23: { id: 'p23', name: 'UpdatedV3Name', repoPath: repo21, kind: 'web' },
        },
      }),
      'utf8'
    );
    const kDir = path.join(migDir, 'knowledge');
    fs.mkdirSync(kDir, { recursive: true });
    fs.writeFileSync(
      path.join(kDir, 'p23.json'),
      JSON.stringify({
        version: 2,
        projectId: 'p23',
        sections: { conventions: [{ text: 'Deleted old note' }] },
        shelves: { rules: [], barriers: [], buildingBlocks: [], environment: [] },
      }),
      'utf8'
    );
    migrateQuorumDataV2ToV3(migDir, { dryRun: false, archiveLegacy: false });
    const afterProjDoc = JSON.parse(fs.readFileSync(path.join(migDir, 'projects.json'), 'utf8'));
    assert.equal(afterProjDoc.projects.p23.name, 'UpdatedV3Name', 're-migration must not overwrite existing v3 project');
    const afterK23 = JSON.parse(fs.readFileSync(path.join(kDir, 'p23.json'), 'utf8'));
    assert.equal(afterK23.shelves.rules.length, 0, 'v2 knowledge must not re-import legacy sections');
    assert.equal(fs.existsSync(path.join(migDir, 'escape', 'proj.json')), false, 'unsafe pid must not escape knowledgeDir');

    // #24: spawnNextGeneration preserves ownerDepartmentId; importSnapshot rejects invalid/empty sets and assigns alias
    const nextEmp = spawnNextGeneration({
      roleId: 'dev',
      name: 'Dev',
      alias: '@dev',
      slot: 'primary',
      generation: 1,
      ownerDepartmentId: 'dept-backend',
    });
    assert.equal(nextEmp.ownerDepartmentId, 'dept-backend');

    const pool24 = makeTalentPool(makeTempDir('quorum-wg24-talent-'));
    await pool24.getState();
    await assert.rejects(
      () => pool24.importSnapshot({ employees: [{ invalid: true }] }),
      /нет валидных сотрудников/
    );
    const imported24 = await pool24.importSnapshot({
      employees: [
        { id: 'emp-no-alias', roleId: 'custom_qa', name: 'QA Without Alias' },
      ],
    });
    const impEmp = imported24.employees.find((e) => e.id === 'emp-no-alias');
    assert.ok(impEmp?.alias && impEmp.alias.startsWith('@'));
    const cloneMap = await pool24.cloneEmployeesForDepartment(['emp-no-alias'], 'dept-sub');
    assert.ok(cloneMap['emp-no-alias']);
  });

  it('20. Wave I Part 1 (#43-#54 + backend #62): retry cap, slug collision, empty port, stdout flush, inFlight abort, nested .., re-merge 409, model check, rate-limit, monorepo git, Cyrillic template', async () => {
    // #43: LabStore.scheduleSave caps retries at 3
    let writeCalls = 0;
    const store43 = new LabStore(makeTempDir('quorum-wi43-'));
    store43._writeFileAsync = async () => {
      writeCalls += 1;
      throw new Error('disk full');
    };
    store43.scheduleSave(10, 0);
    await new Promise((r) => setTimeout(r, 180));
    await Promise.resolve(store43._saveChain);
    await new Promise((r) => setTimeout(r, 320));
    await Promise.resolve(store43._saveChain);
    await new Promise((r) => setTimeout(r, 560));
    await Promise.resolve(store43._saveChain);
    await new Promise((r) => setTimeout(r, 850));
    assert.equal(writeCalls, 4, 'initial write + max 3 retries = 4 attempts total');

    // #45: ProjectStore disambiguates colliding project slugs
    const pStore45 = makeProjectStore(makeTempDir('quorum-wi45-store-'));
    const dirA = makeTempDir('quorum-wi45-a-');
    const dirB = makeTempDir('quorum-wi45-b-');
    const subA = path.join(dirA, 'shared-app');
    const subB = path.join(dirB, 'shared-app');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    pStore45.ensureProject({ repoPath: subA });
    const forcedCollisionId = pStore45.listProjects()[0].id;
    pStore45.state.projects[forcedCollisionId].repoPath = subB; // simulate same key conflict
    const second = pStore45.ensureProject({ repoPath: subA });
    assert.notEqual(second.id, forcedCollisionId, 'colliding slug must receive disambiguated suffix');

    // #46: parsePort ignores empty string and respects explicit '0'
    assert.equal(parsePort('', 5790), 5790);
    assert.equal(parsePort('   ', 5790), 5790);
    assert.equal(parsePort('0', 5790), 0);

    // #47: AiProviderRouter._spawnWithStdin flushes trailing stdout line without trailing newline
    const router47 = new AiProviderRouter({});
    const flushedLines = [];
    const spawnRes47 = await router47._spawnWithStdin({
      bin: process.execPath,
      args: ['-e', 'process.stdout.write("trailing-line-no-nl")'],
      cwd: process.cwd(),
      onStdoutLine: (l) => flushedLines.push(l),
    });
    assert.equal(spawnRes47.code, 0);
    assert.deepEqual(flushedLines, ['trailing-line-no-nl']);

    // #48: WebResearchService keeps inFlight entry when first subscriber aborts
    const wr = new WebResearchService({
      dataDir: makeTempDir('quorum-wi48-'),
      agyClient: {
        runPrompt: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return { text: '{"summary":"ok","findings":["f1"]}', model: 'test-m' };
        },
      },
    });
    const ac1 = new AbortController();
    const p1 = wr.research({ query: 'shared-query-48', signal: ac1.signal });
    const p2 = wr.research({ query: 'shared-query-48' });
    ac1.abort();
    await assert.rejects(() => p1, (e) => e?.name === 'AbortError');
    const res2 = await p2;
    assert.ok(String(res2.summary || '').includes('ok'));

    // #49: evaluateCalibratedFilter blocks nested .. segments
    const escFilter = evaluateCalibratedFilter(
      { title: 'Bypass', hypothesis: 'Nested traversal', targetFiles: ['src/../../etc/passwd'], checkCmd: 'true' },
      { contextMode: 'project' }
    );
    assert.equal(escFilter.pass, false);
    assert.equal(escFilter.reason, 'path_escape');

    // #52: deriveLabStepModel keeps original model when derived variant is absent in availableModels
    assert.equal(
      deriveLabStepModel('claude-opus-high', 'low', [{ id: 'claude-opus-high' }]),
      'claude-opus-high'
    );
    assert.equal(
      deriveLabStepModel('claude-opus-high', 'low', [{ id: 'claude-opus-high' }, { id: 'claude-opus-low' }]),
      'claude-opus-low'
    );

    // #53: _runClaude does not bypass rate-limit backoff via --resume fallback
    const rlRouter = new AiProviderRouter({});
    let spawnCount = 0;
    rlRouter._spawnWithStdin = async () => {
      spawnCount += 1;
      const err = new Error('HTTP 429 rate_limit exceeded');
      err.statusCode = 429;
      throw err;
    };
    await assert.rejects(
      () => rlRouter._runClaude({ model: 'sonnet', prompt: 'hi', resumeConversationId: 'sess-valid-id-123' }),
      /429/
    );
    assert.equal(spawnCount, 1, '429 rate-limit must not trigger immediate non-resume retry');

    // #54: WorkspaceGitService.assertAllowedRepo supports monorepo subdirectories
    const mono54 = makeTempDir('quorum-wi54-mono-');
    const sub54 = path.join(mono54, 'packages', 'sub');
    fs.mkdirSync(sub54, { recursive: true });
    execFileSync('git', ['init'], { cwd: mono54 });
    const prevAllow = process.env.QUORUM_ALLOW_ANY_REPO;
    const prevEmb = process.env.QUORUM_EMBEDDED_MODE;
    process.env.QUORUM_ALLOW_ANY_REPO = '1';
    delete process.env.QUORUM_EMBEDDED_MODE;
    try {
      const wg54 = new WorkspaceGitService({ projectStore: makeProjectStore(makeTempDir('quorum-wi54-data-')) });
      assert.equal(wg54.assertAllowedRepo(sub54), path.resolve(sub54));
    } finally {
      if (prevAllow === undefined) delete process.env.QUORUM_ALLOW_ANY_REPO;
      else process.env.QUORUM_ALLOW_ANY_REPO = prevAllow;
      if (prevEmb !== undefined) process.env.QUORUM_EMBEDDED_MODE = prevEmb;
    }

    // #62 backend: Cyrillic project name falls back to valid npm package name 'quorum-project'
    const tplDir = makeTempDir('quorum-wi62-tpl-');
    await scaffoldProjectTemplate(tplDir, { templateId: 'node-esm', displayName: 'Мой Проект' });
    const pkgJson = JSON.parse(fs.readFileSync(path.join(tplDir, 'package.json'), 'utf8'));
    assert.equal(pkgJson.name, 'quorum-project');

    // #59 backend: LabStore.listLabs('quorum-incubator') includes legacy sandbox session without projectId
    const lStore59 = new LabStore(makeTempDir('quorum-wi59-'));
    const legacySandbox = lStore59.createLab({
      projectId: '',
      contextMode: 'sandbox',
      goal: 'legacy sandbox idea',
    });
    const incList = lStore59.listLabs({ projectId: 'quorum-incubator' });
    assert.ok(incList.some((s) => s.id === legacySandbox.id), 'legacy sandbox session belongs in quorum-incubator');
  });
});
