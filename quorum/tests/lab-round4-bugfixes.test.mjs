import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LabEngine } from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { readProjectFile, writeProjectFile } from '../src/project-files.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { ResourceScheduler } from '../src/resource-scheduler.mjs';
import { resolveProjectPreviewRoot } from '../src/server.mjs';
import { evaluateCalibratedFilter } from '../src/text-similarity.mjs';
import { WorkspaceGitService } from '../src/workspace-git.mjs';
import { renderLabView } from '../public/js/lab.js';
import { applySseEvent } from '../public/js/sse-sync.js';

const QUORUM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeDomEl(tag = 'div', id = '', classes = '') {
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const cls = new Set(classes.split(/\s+/).filter(Boolean));
  if (id) attrs.set('id', id);
  const el = {
    tagName: tag.toUpperCase(),
    id,
    className: classes,
    dataset: {},
    style: {},
    hidden: false,
    isConnected: true,
    clientWidth: 800,
    clientHeight: 600,
    offsetWidth: 264,
    offsetHeight: 116,
    offsetParent: {},
    scrollTop: 0,
    scrollHeight: 0,
    value: '',
    children,
    classList: {
      add: (...c) => c.forEach((x) => cls.add(x)),
      remove: (...c) => c.forEach((x) => cls.delete(x)),
      toggle: (c, f) =>
        f === undefined
          ? cls.has(c)
            ? (cls.delete(c), false)
            : (cls.add(c), true)
          : (f ? cls.add(c) : cls.delete(c), Boolean(f)),
      contains: (c) => cls.has(c),
    },
    set innerHTML(html) {
      this._html = html;
      children.length = 0;
      if (html.includes('id="q-lab-viewport"')) {
        const vp = makeDomEl('div', 'q-lab-viewport', 'q-lab-viewport');
        const st = makeDomEl('div', 'q-lab-stage', 'q-lab-stage');
        const card = makeDomEl('article', '', 'q-lab-node');
        card.setAttribute('data-node-id', 'n-root');
        st.children.push(card);
        vp.children.push(st);
        children.push(vp);
      }
    },
    get innerHTML() {
      return this._html || '';
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    closest: (sel) => (sel.split(',').some((p) => cls.has(p.trim().replace(/^\./, ''))) ? el : null),
    querySelectorAll: (sel) => {
      const out = [];
      const match = (n) =>
        sel.split(',').some((p) => {
          const t = p.trim();
          if (t.startsWith('#')) return n.id === t.slice(1);
          if (t.startsWith('.')) return n.className.split(/\s+/).includes(t.slice(1).split('[')[0]);
          return t.startsWith('[') && n.getAttribute(t.slice(1, -1).split('=')[0]) !== null;
        });
      const walk = (n) => {
        for (const c of n.children) {
          if (match(c)) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    addEventListener: (t, fn) => {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    dispatchEvent: (ev) => {
      for (const fn of listeners.get(ev.type) || []) fn(ev);
    },
  };
  return el;
}

test('BUG-1: LabStore.flush() записывает на диск данные, пока async scheduleSave() ещё в полёте', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r4-flush-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let markStarted;
  let releaseWrite;
  const writeStarted = new Promise((r) => { markStarted = r; });
  const writeGate = new Promise((r) => { releaseWrite = r; });

  const store = new LabStore(dir, {
    storageFile: 'sessions.json',
    writeFileAsync: async (filePath, content, { shouldCommit } = {}) => {
      markStarted();
      await writeGate;
      if (typeof shouldCommit === 'function' && !shouldCommit()) return false;
      fs.writeFileSync(filePath, content, 'utf8');
      return true;
    },
  });
  const lab = store.createLab({ title: 'FlushRace', goal: 'Test flush race' });
  store.appendFeed(lab.id, { text: 'critical-feed-entry' });
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));
  store.scheduleSave(10);
  await writeStarted;
  clearInterval(keepAlive);
  store.flush();

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8'));
  const hasEntry = (onDisk.sessions?.[lab.id]?.feed || []).some((f) => f.text === 'critical-feed-entry');
  assert.equal(hasEntry, true);

  releaseWrite();
  await store.flushAsync();
});

test('BUG-2: project-files.mjs блокирует вложенный "<dir>/.git", но разрешает ".gitignore"', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r4-git-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  fs.mkdirSync(path.join(repo, 'packages', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'packages', 'sub', '.git'), 'gitdir: ../../.git/modules/sub\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'packages', '.gitignore'), 'dist/\n', 'utf8');

  await assert.rejects(() => readProjectFile(repo, 'packages/sub/.git'), /запрещены|403/i);
  await assert.rejects(() => writeProjectFile(repo, 'packages/sub/.git', 'hacked'), /запрещены|403/i);
  const gi = await readProjectFile(repo, 'packages/.gitignore');
  assert.match(gi.content, /dist\//);
});

test('BUG-3: WorkspaceGitService корректно определяет isManaged и переиспользует worktree при symlink worktreesDir', async (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r4-wt-'));
  t.after(() => fs.rmSync(rootTmp, { recursive: true, force: true }));

  const dataDir = path.join(rootTmp, 'data');
  const realWtDir = path.join(rootTmp, 'real-wt');
  const repoDir = path.join(rootTmp, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(realWtDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.symlinkSync(realWtDir, path.join(dataDir, 'worktrees'), 'dir');

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Audit',
    GIT_AUTHOR_EMAIL: 'audit@quorum.local',
    GIT_COMMITTER_NAME: 'Audit',
    GIT_COMMITTER_EMAIL: 'audit@quorum.local',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv });

  const projectStore = new ProjectStore(dataDir);
  const proj = projectStore.ensureProject({ repoPath: repoDir, name: 'WtSym', activate: true });
  const wg = new WorkspaceGitService({ projectStore });

  const first = await wg.ensureWorktree(repoDir, 'quorum/sym-branch');
  const listed = await wg.listProjectWorktrees(proj.id);
  const entry = listed.worktrees.find((w) => w.branch === 'quorum/sym-branch');
  assert.equal(entry?.isManaged, true);

  const reused = await wg.ensureWorktree(repoDir, 'quorum/sym-branch');
  assert.equal(reused.reused, true);
  assert.equal(fs.realpathSync(reused.worktreePath), fs.realpathSync(first.worktreePath));
});

test('BUG-4: resolveProjectPreviewRoot уважает source="main", даже если index.html отсутствует', (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r4-prev-'));
  t.after(() => fs.rmSync(rootTmp, { recursive: true, force: true }));

  const mainDir = path.join(rootTmp, 'main');
  const wtDir = path.join(rootTmp, 'wt');
  fs.mkdirSync(mainDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  const res = resolveProjectPreviewRoot({ repoPath: mainDir }, wtDir, 'main');
  assert.equal(res.source, 'main');
  assert.equal(res.rootDir, path.resolve(mainDir));
  assert.equal(res.hasIndex, false);
});

test('BUG-5: ResourceScheduler не вычитает VRAM дважды в _drainQueues и acquire при gpuMaxSlots=2', async () => {
  const mkScheduler = () =>
    new ResourceScheduler({
      pollIntervalMs: 1000,
      snapshotCacheMs: 0,
      liveCudaReserveMb: 0,
      gpuMaxSlots: 2,
      probeGpu: async () => ({
        available: true,
        gpus: [{ index: 0, name: 'RTX 2080S', utilPct: 5, usedMb: 192, freeMb: 8000, totalMb: 8192 }],
      }),
      probeCpuRam: async () => ({ cpuCount: 8, load1: 0.1, cpuUtilPct: 5, freeRamMb: 16000, totalRamMb: 32000 }),
    });

  const drainSched = mkScheduler();
  const granted = [];
  drainSched.gpuQueue.push(
    { ownerId: 'd1', label: 'D1', vramMb: 3500, priority: 0, enqueuedAt: Date.now(), resolve: (l) => granted.push(l) },
    { ownerId: 'd2', label: 'D2', vramMb: 3500, priority: 0, enqueuedAt: Date.now(), resolve: (l) => granted.push(l) },
    { ownerId: 'd3', label: 'D3', vramMb: 3500, priority: 0, enqueuedAt: Date.now(), resolve: (l) => granted.push(l) }
  );
  await drainSched._drainQueues(true);
  assert.equal(granted.length, 2);
  assert.equal(drainSched.gpuQueue.length, 1);
  for (const l of granted) l.release();
});

test('BUG-6: _salvageNodeExperimentTests пробрасывает AbortError при отмене AbortController', async (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r4-salvage-'));
  t.after(() => fs.rmSync(rootTmp, { recursive: true, force: true }));

  const dataDir = path.join(rootTmp, 'data');
  const wtDir = path.join(rootTmp, 'wt');
  const expDir = path.join(wtDir, 'experiments', 'n-1-test');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(expDir, { recursive: true });
  fs.writeFileSync(
    path.join(expDir, 'slow.test.mjs'),
    "import test from 'node:test';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 4000)); });\n",
    'utf8'
  );

  const engine = new LabEngine({
    agyClient: { abortAll: () => 0, runPrompt: async () => ({ text: '' }) },
    labStore: new LabStore(dataDir),
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);

  await assert.rejects(
    () =>
      engine._salvageNodeExperimentTests(wtDir, 'n-1-test', ['experiments/n-1-test/slow.test.mjs'], '', {
        cpuOnly: true,
        signal: ac.signal,
        timeoutMs: 4000,
      }),
    (err) => err?.name === 'AbortError'
  );
});

test('BUG-7: startCycles() при некорректном cycles="abc" использует fallback cyclesPerBatch вместо NaN/0', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r4-nan-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const store = new LabStore(dataDir);
  const engine = new LabEngine({
    agyClient: { abortAll: () => 0, runPrompt: async () => ({ text: '{}' }) },
    labStore: store,
  });
  const lab = await engine.createLab({
    title: 'CyclesFallback',
    goal: 'Test NaN cycles',
    contextMode: 'sandbox',
    codeEnabled: false,
    webResearchEnabled: false,
    cyclesPerBatch: 5,
  });
  await engine.startCycles(lab.id, { cycles: 'abc' });
  await engine._waitLabLoopStop(lab.id, 1500);
  const updated = store.getLab(lab.id);
  assert.equal(updated.targetCycles, 5);
});

test('BUG-8 и DEAD-1: evaluateCalibratedFilter получает parentIds+edgeKind для hybrid, а REVIEW_RESUME_MAX_CTX удалён', async () => {
  const mod = await import('../src/lab-engine.mjs');
  assert.equal('REVIEW_RESUME_MAX_CTX' in mod, false);

  const src = fs.readFileSync(path.join(QUORUM_ROOT, 'src/lab-engine.mjs'), 'utf8');
  assert.match(src, /const parentIds = \[baseParentId\];[\s\S]{0,700}evaluateCalibratedFilter\([\s\S]{0,400}parentIds,[\s\S]{0,120}edgeKind: childEdgeKind,/);

  const pA = { id: 'n-a', title: 'LRU cache', hypothesis: 'Reuse LRU cache for prompt blocks benchmark' };
  const pB = {
    id: 'n-b',
    title: 'Adaptive batching queue scheduler with priority aging',
    hypothesis: 'Adaptive batching queue scheduler with priority aging for GPU slots benchmark latency',
  };
  const res = evaluateCalibratedFilter(
    {
      title: 'Adaptive batching queue scheduler with priority aging',
      hypothesis: 'Adaptive batching queue scheduler with priority aging for GPU slots with LRU benchmark latency',
      parentId: pA.id,
      parentIds: [pA.id, pB.id],
      edgeKind: 'hybrid',
      targetFiles: ['src/resource-scheduler.mjs'],
      checkCmd: 'node --test',
    },
    { existing: [pA, pB], minVerifiability: 0.3 }
  );
  assert.equal(res.pass, true);
});

test('BUG-9: movedDuringDrag сбрасывается после pointerup без click и не блокирует следующий клик', async () => {
  const container = makeDomEl('div', 'q-view-lab');
  renderLabView(container, {
    lab: {
      id: 'lab-1',
      title: 'L',
      status: 'idle',
      goal: 'G',
      nodes: [{ id: 'n-root', depth: 0, parentIds: [], title: 'Root' }],
      edges: [],
    },
  });
  const vp = container.querySelector('#q-lab-viewport');
  vp.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 10, clientY: 10, pointerId: 1, target: vp });
  vp.dispatchEvent({ type: 'pointermove', clientX: 45, clientY: 10 });
  vp.dispatchEvent({ type: 'pointerup', button: 0, clientX: 45, clientY: 10 });

  await new Promise((r) => setTimeout(r, 15));
  let stopped = false;
  vp.dispatchEvent({ type: 'click', stopPropagation: () => { stopped = true; }, preventDefault: () => {} });
  assert.equal(stopped, false);
});

test('BUG-10: syncSessionsState обновляет activeSession на init и удаляет перенесённую сессию на lab_updated', () => {
  const state = {
    projects: [{ id: 'p1', name: 'P1' }, { id: 'quorum-incubator', name: 'Inc', isIncubator: true }],
    activeProjectId: 'p1',
    activeSessionId: 's1',
    activeSession: { id: 's1', projectId: 'p1', status: 'running', nodes: [{ id: 'n-root' }] },
    sessions: [{ id: 's1', projectId: 'p1', status: 'running' }],
    allSessions: [{ id: 's1', projectId: 'p1', status: 'running' }],
    activeRuns: [],
  };
  const updatedS1 = { id: 's1', projectId: 'p1', status: 'concluded', nodes: [{ id: 'n-root' }, { id: 'n-1' }] };
  applySseEvent({ state, ui: {}, callbacks: {} }, 'init', { labs: [updatedS1] });
  assert.equal(state.activeSession?.status, 'concluded');

  const movedS1 = { id: 's1', projectId: 'quorum-incubator', contextMode: 'incubator', status: 'paused' };
  applySseEvent({ state, ui: {}, callbacks: {} }, 'lab_updated', { lab: movedS1 });
  assert.equal(state.sessions.some((s) => s.id === 's1'), false);
});

test('BUG-11: app.js защищён от гонки переключения проекта в Доске и Памяти и < 1200 строк', () => {
  const appSrc = fs.readFileSync(path.join(QUORUM_ROOT, 'public/app.js'), 'utf8');
  const lineCount = appSrc.split('\n').length;
  assert.ok(lineCount < 1200, `app.js lineCount=${lineCount} >= 1200`);

  const boardBlock = appSrc.slice(appSrc.indexOf('function renderBoardTab()'), appSrc.indexOf('function renderMemoryTab()'));
  const memBlock = appSrc.slice(appSrc.indexOf('function renderMemoryTab()'), appSrc.indexOf('function renderTeamInto('));
  const cardFormBlock = appSrc.slice(appSrc.indexOf("$('#q-card-form')?.addEventListener"), appSrc.indexOf("$('#q-reject-card-form')?.addEventListener"));
  const rejectFormBlock = appSrc.slice(appSrc.indexOf("$('#q-reject-card-form')?.addEventListener"), appSrc.indexOf("$('#q-quick-dept-source')?.addEventListener"));

  assert.equal((boardBlock.match(/state\.activeProjectId !== pid/g) || []).length >= 5, true);
  assert.equal(memBlock.includes('state.activeProjectId !== pid'), true);
  assert.equal(cardFormBlock.includes('state.activeProjectId !== pid'), true);
  assert.equal(rejectFormBlock.includes('state.activeProjectId !== pid'), true);
});
