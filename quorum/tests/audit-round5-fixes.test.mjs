import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applySseEvent } from '../public/js/sse-sync.js';
import { renderLabView } from '../public/js/lab.js';
import { renderMemoryView } from '../public/js/memory.js';
import { renderBoard } from '../public/js/board.js';
import { checkBudgetStatus } from '../src/budget-guard.mjs';
import { BoardStore } from '../src/board-store.mjs';
import { LabEngine } from '../src/lab-engine.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { ProjectKnowledgeStore } from '../src/project-knowledge.mjs';
import { ProjectStore } from '../src/project-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QUORUM_ROOT = path.resolve(__dirname, '..');

function makeMiniEl(tag = 'div', id = '', className = '') {
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const cls = new Set(className.split(/\s+/).filter(Boolean));
  const dataset = {};
  const el = {
    tagName: tag.toUpperCase(),
    id,
    className,
    dataset,
    disabled: false,
    isConnected: true,
    scrollTop: 0,
    scrollLeft: 0,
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
      if (html.includes('id="q-lab-directive-form"')) {
        const form = makeMiniEl('form', 'q-lab-directive-form', 'q-lab-chat-composer');
        const inp = makeMiniEl('textarea', 'q-lab-directive-input', '');
        const btn = makeMiniEl('button', '', 'q-btn');
        btn.setAttribute('type', 'submit');
        form.children.push(inp, btn);
        children.push(form);
      }
      if (html.includes('id="q-mem-search"')) {
        const search = makeMiniEl('input', 'q-mem-search', 'q-board-search');
        const body = makeMiniEl('div', 'q-mem-body', 'q-mem-body');
        children.push(search, body);
      } else if (html.includes('data-mem-add-form=')) {
        for (const m of html.matchAll(/data-mem-add-form="([^"]+)"/g)) {
          const form = makeMiniEl('form', '', 'q-mem-add-form');
          form.setAttribute('data-mem-add-form', m[1]);
          const inp = makeMiniEl('input', '', 'q-mem-add-in');
          const btn = makeMiniEl('button', '', 'q-btn');
          btn.setAttribute('type', 'submit');
          form.children.push(inp, btn);
          children.push(form);
        }
      }
      if (html.includes('id="q-board-search"')) {
        const search = makeMiniEl('input', 'q-board-search', 'q-board-search');
        const zones = makeMiniEl('div', 'q-board-scroll-zones', 'q-board-scroll');
        children.push(search, zones);
      }
      if (html.includes('data-card-launch=')) {
        for (const m of html.matchAll(/<button\b[^>]*data-card-launch="([^"]+)"[^>]*>/g)) {
          const btn = makeMiniEl('button', '', 'q-btn');
          btn.setAttribute('data-card-launch', m[1]);
          if (/\bdisabled\b/.test(m[0])) {
            btn.disabled = true;
          }
          children.push(btn);
        }
      }
    },
    get innerHTML() {
      return this._html || '';
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    closest: () => null,
    querySelectorAll: (sel) => {
      const out = [];
      const match = (n) =>
        sel.split(',').some((p) => {
          const t = p.trim();
          if (t.startsWith('#')) return n.id === t.slice(1);
          if (t.startsWith('.')) return n.className.split(/\s+/).includes(t.slice(1).split('[')[0]);
          if (t === 'button[type="submit"]') return n.tagName === 'BUTTON' && n.getAttribute('type') === 'submit';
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
    dispatchEvent: async (ev) => {
      for (const fn of listeners.get(ev.type) || []) {
        await fn(ev);
      }
    },
  };
  return el;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

test('Audit #1 & #4: SSE init/lab_updated сохраняет nodes/feed активной сессии, догружает при смене updatedAt и делает full refresh при реконнекте', async () => {
  const detailCalls = [];
  const refreshCalls = [];
  const state = {
    projects: [{ id: 'p1', name: 'P1' }],
    activeProjectId: 'p1',
    activeSessionId: 's-active',
    activeSession: {
      id: 's-active',
      projectId: 'p1',
      status: 'paused',
      updatedAt: '2026-12-10T10:00:00.000Z',
      nodes: [{ id: 'n-root', title: 'Root' }, { id: 'n-1', title: 'Branch 1' }],
      feed: [{ id: 'f1', text: 'kept-message' }],
    },
    sessions: [],
    allSessions: [],
    activeRuns: [],
  };
  const ui = {};
  const callbacks = {
    loadSessionDetail: (sid) => detailCalls.push(sid),
    refreshState: (opts) => {
      refreshCalls.push(opts);
      return Promise.resolve();
    },
  };

  // Первый init: не должен вызывать full refreshState, и не должен затирать nodes/feed
  applySseEvent({ state, ui, callbacks }, 'init', {
    labs: [
      { id: 's-active', projectId: 'p1', status: 'running', updatedAt: '2026-12-10T10:00:00.000Z' },
      { id: 's-other', projectId: 'p1', status: 'running', updatedAt: '2026-12-10T10:00:00.000Z' },
    ],
  });
  assert.equal(state.activeSession.status, 'running');
  assert.equal(state.activeSession.nodes.length, 2);
  assert.equal(state.activeSession.feed[0].text, 'kept-message');
  assert.equal(refreshCalls.length, 0, 'initial init must not trigger extra full refresh');
  assert.equal(detailCalls.length, 0);

  // lab_updated от другой сессии s-other с тем же updatedAt у s-active: nodes/feed сохраняются
  applySseEvent({ state, ui, callbacks }, 'lab_updated', {
    lab: { id: 's-other', projectId: 'p1', status: 'running', nodes: [{ id: 'n-root' }] },
    labs: [
      { id: 's-active', projectId: 'p1', status: 'running', updatedAt: '2026-12-10T10:00:00.000Z' },
      { id: 's-other', projectId: 'p1', status: 'running', updatedAt: '2026-12-10T10:01:00.000Z' },
    ],
  });
  assert.equal(state.activeSession.nodes.length, 2);
  assert.equal(state.activeSession.feed.length, 1);
  assert.equal(detailCalls.length, 0);

  // lab_updated, где у s-active в сводке изменился updatedAt: nodes сохраняются, но запрашивается loadSessionDetail
  applySseEvent({ state, ui, callbacks }, 'lab_updated', {
    lab: { id: 's-other', projectId: 'p1', status: 'paused', nodes: [{ id: 'n-root' }] },
    labs: [
      { id: 's-active', projectId: 'p1', status: 'paused', updatedAt: '2026-12-10T10:02:00.000Z' },
      { id: 's-other', projectId: 'p1', status: 'paused', updatedAt: '2026-12-10T10:02:00.000Z' },
    ],
  });
  assert.equal(state.activeSession.status, 'paused');
  assert.equal(state.activeSession.nodes.length, 2);
  assert.deepEqual(detailCalls, ['s-active']);

  // Повторный init (переподключение SSE): должен вызвать refreshState({ full: true })
  applySseEvent({ state, ui, callbacks }, 'init', {
    labs: [{ id: 's-active', projectId: 'p1', status: 'paused', updatedAt: '2026-12-10T10:02:00.000Z' }],
  });
  assert.equal(refreshCalls.length, 1);
  assert.deepEqual(refreshCalls[0], { full: true });
});

test('Audit #2: launchSessionFromBoardCard и acceptBoardCard идемпотентны и защищены от двойного клика', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r5-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const projectStore = new ProjectStore(dir);
  const proj = projectStore.ensureProject({ repoPath: repoDir, name: 'BoardLockProj', activate: true });
  const boardStore = new BoardStore(dir);
  const labStore = new LabStore(dir, { storageFile: 'sessions.json' });
  const knowledgeStore = new ProjectKnowledgeStore({ knowledgeDir: path.join(dir, 'knowledge') });
  const card = boardStore.addCard(proj, { title: 'Test card', body: 'Do R&D once', column: 'backlog' });

  let createCalls = 0;
  const engine = new LabEngine({
    agyClient: { runPrompt: async () => ({ text: '{}' }) },
    labStore,
    officeStore: projectStore,
    boardStore,
    knowledgeStore,
  });
  const origCreateLab = engine.createLab.bind(engine);
  engine.createLab = async (opts) => {
    createCalls += 1;
    await new Promise((r) => setTimeout(r, 30));
    return origCreateLab(opts);
  };

  // Параллельный двойной запуск одной карточки -> 1 сессия
  const [r1, r2] = await Promise.all([
    engine.launchSessionFromBoardCard(proj.id, card.id, {}),
    engine.launchSessionFromBoardCard(proj.id, card.id, {}),
  ]);
  assert.equal(createCalls, 1, 'concurrent double launch must create only 1 session');
  assert.equal(r1.session.id, r2.session.id);

  // Повторный запуск уже запущенной карточки -> reused: true
  const r3 = await engine.launchSessionFromBoardCard(proj.id, card.id, {});
  assert.equal(createCalls, 1);
  assert.equal(r3.reused, true);
  assert.equal(r3.session.id, r1.session.id);

  // Переводим в review и делаем двойной acceptBoardCard
  boardStore.moveCardToReview(proj, card.id, { sessionId: r1.session.id, resultSummary: 'ok' });
  const [a1, a2] = await Promise.all([
    engine.acceptBoardCard(proj.id, card.id, { note: 'Ship it' }),
    engine.acceptBoardCard(proj.id, card.id, { note: 'Ship it' }),
  ]);
  assert.equal(a1.card.column, 'done');
  assert.equal(a2.card.column, 'done');
  const a3 = await engine.acceptBoardCard(proj.id, card.id, { note: 'Ship it' });
  assert.equal(a3.alreadyAccepted, true);
  const kn = await knowledgeStore.ensureProjectKnowledge({ id: proj.id, path: proj.repoPath, name: proj.name });
  assert.equal(
    kn.shelves.buildingBlocks.filter((b) => b.text.includes('Test card')).length,
    1,
    'repeated accept must not duplicate knowledge entry'
  );

  // UI: board.js блокирует кнопку [data-card-launch] на время выполнения
  const container = makeMiniEl('div');
  const busy = new Set([card.id]);
  renderBoard(container, {
    cards: [{ id: card.id, column: 'backlog', title: 'C1' }],
    busyCardIds: busy,
  });
  const btn = container.querySelector('[data-card-launch]');
  assert.equal(btn.disabled, true);
});

test('Audit #7: ProjectStore и LabStore блокируют prototype pollution (__proto__, constructor, prototype)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r5-proto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(dir, 'projects.json'),
    '{"version":3,"activeProjectId":"__proto__","projects":{"__proto__":{"id":"__proto__","name":"Evil"}}}',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'sessions.json'),
    '{"version":1,"sessions":{"__proto__":{"id":"__proto__","title":"EvilLab"}}}',
    'utf8'
  );

  const projectStore = new ProjectStore(dir);
  const labStore = new LabStore(dir, { storageFile: 'sessions.json' });

  assert.throws(() => projectStore.getProject('__proto__'), { statusCode: 404 });
  assert.throws(() => projectStore.getProject('constructor'), { statusCode: 404 });
  assert.throws(() => projectStore.getProject('prototype'), { statusCode: 404 });
  assert.equal(projectStore.state.activeProjectId, null);
  assert.equal(({}).name, undefined);

  assert.throws(() => labStore.getLab('__proto__'), { statusCode: 404 });
  assert.throws(() => labStore.getLab('constructor'), { statusCode: 404 });
  assert.throws(() => labStore.getLab('prototype'), { statusCode: 404 });
  assert.equal(({}).title, undefined);
});

test('Audit #8: checkBudgetStatus не поднимает warning при used=0 и малом лимите (=1)', () => {
  const zeroUsed = checkBudgetStatus({
    usedTokens: 0,
    elapsedMs: 0,
    neonCalls: 0,
    limits: { maxTokens: 1, maxDurationMs: 1, maxNeonCalls: 1 },
  });
  assert.equal(zeroUsed.warning, false);
  assert.equal(zeroUsed.exceeded, false);
  assert.deepEqual(zeroUsed.warnReasons, []);

  const hitLimitOne = checkBudgetStatus({
    usedTokens: 0,
    elapsedMs: 0,
    neonCalls: 1,
    limits: { maxNeonCalls: 1 },
  });
  assert.equal(hitLimitOne.exceeded, true);

  const warnAt80Pct = checkBudgetStatus({
    usedTokens: 0,
    elapsedMs: 0,
    neonCalls: 4,
    limits: { maxNeonCalls: 5 },
  });
  assert.equal(warnAt80Pct.exceeded, false);
  assert.equal(warnAt80Pct.warning, true);
});

test('Audit #3: ввод директивы в lab.js и записи в memory.js сохраняется при ошибке API и очищается при успехе', async () => {
  // 1) memory.js
  const memContainer = makeMiniEl('div');
  let memResult = null;
  const renderMem = () =>
    renderMemoryView(memContainer, {
      memory: { shelves: { rules: [], barriers: [], buildingBlocks: [], environment: [] }, stack: [], keyFiles: [] },
      onAddItem: async () => memResult,
    });
  renderMem();
  const memForm = memContainer.querySelector('[data-mem-add-form]');
  const memInp = memForm.querySelector('.q-mem-add-in');
  memInp.value = 'Не терять при ошибке';

  await memForm.dispatchEvent({ type: 'submit', preventDefault: () => {} });
  assert.equal(memInp.value, 'Не терять при ошибке', 'memory input must persist on API failure (null)');

  memResult = true;
  await memForm.dispatchEvent({ type: 'submit', preventDefault: () => {} });
  assert.equal(memInp.value, '', 'memory input must clear on success');

  // 2) lab.js
  const labContainer = makeMiniEl('div');
  let dirResult = null;
  renderLabView(labContainer, {
    lab: {
      id: 'l-dir',
      title: 'Directive test',
      goal: 'Keep text',
      status: 'paused',
      nodes: [{ id: 'n-root', parentIds: [], depth: 0, title: 'Root', status: 'root' }],
      feed: [],
      departmentIds: [],
    },
    sideTab: 'chat',
    onAddDirective: async () => dirResult,
  });
  const dirForm = labContainer.querySelector('#q-lab-directive-form');
  const dirInp = labContainer.querySelector('#q-lab-directive-input');
  dirInp.value = 'Проверить гипотезу X';

  await dirForm.dispatchEvent({ type: 'submit', preventDefault: () => {} });
  assert.equal(dirInp.value, 'Проверить гипотезу X', 'directive input must persist on API failure (null)');

  dirResult = true;
  await dirForm.dispatchEvent({ type: 'submit', preventDefault: () => {} });
  assert.equal(dirInp.value, '', 'directive input must clear on success');
});

test('Audit #9: _runAutoRebranch пробрасывает фатальные ошибки auth/geo/VPN и _runLoop ставит чистую паузу', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r5-rebranch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const labStore = new LabStore(dir, { storageFile: 'sessions.json' });
  const engine = new LabEngine({
    agyClient: {
      runPrompt: async () => {
        throw new Error('Eligibility check failed: region not supported');
      },
    },
    labStore,
  });
  engine._retryDelaysMs = [];

  const lab = storeCreateLabWithWinner(labStore);
  await assert.rejects(
    () => engine._runAutoRebranch(lab, new AbortController().signal),
    /Eligibility check failed/
  );

  // _runLoop должен перевести лабораторию в чистую паузу (а не в "очередь исчерпана")
  await engine._runLoop(lab.id, new AbortController().signal, { abortRequested: false, softPauseRequested: false });
  const after = labStore.getLab(lab.id);
  assert.equal(after.status, 'paused');
  assert.ok(
    after.feed.some((e) => String(e.stage || '').includes('VPN') || String(e.text || '').includes('VPN')),
    'lab feed must explain auth/VPN pause'
  );
  assert.equal(
    after.feed.some((e) => String(e.stage || '').includes('очередь гипотез исчерпана')),
    false,
    'must not report queue exhausted when rebranch failed with auth/geo'
  );
});

function storeCreateLabWithWinner(labStore) {
  const lab = labStore.createLab({
    title: 'Rebranch Auth Lab',
    goal: 'Test fatal auth propagation',
    codeEnabled: false,
    webResearchEnabled: false,
    cyclesPerBatch: 5,
  });
  const node = labStore.addNode(lab.id, {
    parentIds: ['n-root'],
    title: 'Seed branch',
    hypothesis: 'Already verified',
  });
  labStore.updateNode(lab.id, node.id, { status: 'winner', verdict: 'Done' });
  labStore.updateLab(lab.id, { targetCycles: 5, completedCycles: 1 });
  return labStore.getLab(lab.id);
}

test('Audit #14 (server.mjs): startServer использует QUORUM_PREFERRED_PORT и откатывается на 0 если порт занят', async (t) => {
  const spawnServer = (dataDir, preferredPort) =>
    new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [path.join(QUORUM_ROOT, 'src', 'server.mjs')], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          QUORUM_PORT: '0',
          QUORUM_PREFERRED_PORT: String(preferredPort),
          QUORUM_HOST: '127.0.0.1',
          QUORUM_DISABLE_IPV6: '1',
          QUORUM_DATA_DIR: dataDir,
          QUORUM_EMBEDDED: '1',
          QUORUM_AUTH_TOKEN: 'test-token-123456',
        },
      });
      let out = '';
      let errOut = '';
      let readyCount = 0;
      let boundPort = 0;
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        reject(new Error(`Server timeout. stdout=${out} stderr=${errOut}`));
      }, 10000);
      proc.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        for (const line of out.split(/\r?\n/)) {
          const idx = line.indexOf('READY_JSON ');
          if (idx >= 0) {
            readyCount += 1;
            const info = JSON.parse(line.slice(idx + 'READY_JSON '.length));
            boundPort = info.port;
            clearTimeout(timer);
            setTimeout(() => {
              resolve({ proc, boundPort, readyCount });
            }, 60);
          }
        }
      });
      proc.stderr.on('data', (c) => { errOut += c.toString('utf8'); });
      proc.once('exit', (code) => {
        if (!boundPort) {
          clearTimeout(timer);
          reject(new Error(`Server exited early (${code}). stdout=${out} stderr=${errOut}`));
        }
      });
    });

  const killProc = (proc) =>
    new Promise((resolve) => {
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) return resolve();
      proc.once('exit', resolve);
      proc.kill('SIGKILL');
    });

  // 1) Свободный предпочтительный порт используется
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r5-srv1-'));
  t.after(() => fs.rmSync(dir1, { recursive: true, force: true }));
  const freePort = await getFreePort();
  const res1 = await spawnServer(dir1, freePort);
  t.after(() => killProc(res1.proc));
  assert.equal(res1.boundPort, freePort);
  assert.equal(res1.readyCount, 1);
  await killProc(res1.proc);

  // 2) Занятый предпочтительный порт: сервер откатывается на свободный эфемерный порт без падения
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-r5-srv2-'));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => blocker.close(r)));
  const busyPort = blocker.address().port;

  const res2 = await spawnServer(dir2, busyPort);
  t.after(() => killProc(res2.proc));
  assert.ok(res2.boundPort > 0 && res2.boundPort !== busyPort);
  assert.equal(res2.readyCount, 1, 'fallback listen must emit READY_JSON exactly once');
  await killProc(res2.proc);
});
