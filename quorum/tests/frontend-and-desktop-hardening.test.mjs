import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createQuorumApp } from '../src/server.mjs';
import { DepartmentStore } from '../src/department-store.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { TalentPool } from '../src/talent-pool.mjs';
import { api } from '../public/js/api.js';
import { renderBoard } from '../public/js/board.js';
import * as fileViewer from '../public/js/file-viewer.js';
import { renderLabView } from '../public/js/lab.js';
import { clampWindowState, renderWindowSentinelHtml } from '../public/js/sliding-window.js';
import { applySseEvent } from '../public/js/sse-sync.js';
import { esc } from '../public/js/utils.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];
function makeTempDir(prefix = 'quorum-wave3-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Wave 3 TDD: Frontend Races, File Viewer, SSE Watchdog, Rendering Perf & Desktop', () => {
  it('16. api.js aborts superseded in-flight openProject, selectSession and listLabs requests', async () => {
    const prevFetch = globalThis.fetch;
    const aborted = [];
    let callIdx = 0;
    const resolvers = [];
    globalThis.fetch = (_url, opts = {}) =>
      new Promise((resolve, reject) => {
        const idx = ++callIdx;
        opts.signal?.addEventListener('abort', () => {
          aborted.push(idx);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
        resolvers.push(() => resolve({ ok: true, json: async () => ({ ok: true, idx }) }));
      });
    try {
      const checks = [
        () => Promise.allSettled([api.openProject({ repoPath: '/a' }), api.openProject({ repoPath: '/b' })]),
        () => Promise.allSettled([api.selectSessionV3('s1'), api.selectSessionV3('s2')]),
        () => Promise.allSettled([api.listSessions({ projectId: 'p1' }), api.listSessions({ projectId: 'p2' })]),
      ];
      for (const fn of checks) {
        const prevLen = aborted.length;
        const p = fn();
        while (resolvers.length) resolvers.pop()();
        await p;
        assert.equal(aborted.length, prevLen + 1, 'second concurrent call must abort the first request');
      }
    } finally {
      globalThis.fetch = prevFetch;
    }

    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
    assert.match(appSrc, /labsRefreshSeq|openProjectSeq|sessionsRefreshSeq|projectSwitchSeq/, 'app.js must track request generation sequences');
    assert.ok(!appSrc.includes("setTab('lab');\n      refreshLabsState(lid);"), 'sidebar lab click must not double-fetch refreshLabsState');
  });

  it('17 & 18. file-viewer guards truncated files, skips heavy highlight >120KB/>3000 lines, validates drag Types and 20MB limit', () => {
    assert.equal(typeof fileViewer.canEditFileEntry, 'function', 'canEditFileEntry helper must exist');
    assert.equal(fileViewer.canEditFileEntry({ isBinary: false, truncated: true }), false);
    assert.equal(fileViewer.canEditFileEntry({ isBinary: false, truncated: false }), true);
    assert.equal(fileViewer.canEditFileEntry({ isBinary: true, truncated: false }), false);

    assert.equal(typeof fileViewer.shouldHighlightCode, 'function', 'shouldHighlightCode helper must exist');
    assert.equal(fileViewer.shouldHighlightCode('const x = 1;', '.js'), true);
    assert.equal(fileViewer.shouldHighlightCode('x\n'.repeat(3005), '.js'), false);
    assert.equal(fileViewer.shouldHighlightCode('x'.repeat(120_500), '.js'), false);

    const bigFallbackHtml = fileViewer.highlightCodeWithLines('const a = 1;\n'.repeat(3005), '.js');
    assert.ok(!bigFallbackHtml.includes('tok-kw'), 'large file fallback must skip tokenizer spans');

    assert.equal(typeof fileViewer.hasDragFilesType, 'function', 'hasDragFilesType helper must exist');
    assert.equal(fileViewer.hasDragFilesType({ types: ['Files'] }), true);
    assert.equal(fileViewer.hasDragFilesType({ types: ['text/plain'] }), false);

    assert.equal(typeof fileViewer.isUploadWithinLimit, 'function', 'isUploadWithinLimit helper must exist');
    assert.equal(fileViewer.isUploadWithinLimit([{ size: 21 * 1024 * 1024 }]), false);
    assert.equal(fileViewer.isUploadWithinLimit([{ size: 5 * 1024 * 1024 }]), true);

    const fvSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/file-viewer.js'), 'utf8');
    assert.match(fvSrc, /dragend/, 'file-viewer must clear dragSourcePath on dragend');
    assert.match(fvSrc, /fvState\.dirty\s*&&[\s\S]*confirm/, 'file-viewer must confirm before losing dirty edits');
  });

  it('19. server /api/events emits event: ping and app.js has SSE watchdog + pausing state sync', async () => {
    const dataDir = makeTempDir();
    const prevDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = dataDir;
    const store = new ProjectStore(dataDir);
    const app = createQuorumApp({
      skipAgyModelsOnHealth: true,
      ssePingIntervalMs: 35,
      projectStore: store,
      labStore: new LabStore(dataDir),
      departmentStore: new DepartmentStore({ filePath: path.join(dataDir, 'departments.json') }),
      talentPool: new TalentPool({ filePath: path.join(dataDir, 'talent.json') }),
    });
    const server = http.createServer(app.requestHandler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const chunkText = await new Promise((resolve, reject) => {
        const req = http.get(
          `http://127.0.0.1:${port}/api/events`,
          { headers: { Host: `127.0.0.1:${port}` } },
          (res) => {
            let acc = '';
            res.on('data', (c) => {
              acc += c.toString('utf8');
              if (acc.includes('event: ping')) {
                req.destroy();
                resolve(acc);
              }
            });
            setTimeout(() => {
              req.destroy();
              resolve(acc);
            }, 600);
          }
        );
        req.on('error', reject);
      });
      assert.ok(chunkText.includes('event: ping'), 'SSE stream must emit named event: ping for client watchdog');
    } finally {
      app.closeSseClients();
      await new Promise((resolve) => server.close(resolve));
      if (prevDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDir;
    }

    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
    const sseSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/sse-sync.js'), 'utf8');
    assert.match(appSrc, /createSseSync/, 'app.js must wire sse-sync controller');
    assert.match(sseSrc, /['"]ping['"]/, 'sse-sync must listen for event: ping');
    assert.match(sseSrc, /prevPausing\s*!==\s*nextPausing|prevPausing/, 'sse-sync must track pausing state');
  });

  it('20. lab.js disconnects ResizeObserver & skips hidden chat render', () => {
    let disconnectCount = 0;
    let cancelledRafs = 0;
    const prevRO = globalThis.ResizeObserver;
    const prevRAF = globalThis.requestAnimationFrame;
    const prevCAF = globalThis.cancelAnimationFrame;
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() { disconnectCount += 1; }
    };
    let nextRafId = 1;
    globalThis.requestAnimationFrame = () => ++nextRafId;
    globalThis.cancelAnimationFrame = () => { cancelledRafs += 1; };

    const fakeStage = {
      style: {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    const makeMockEl = () => ({
      innerHTML: '',
      scrollTop: 0,
      scrollHeight: 100,
      clientHeight: 100,
      dataset: {},
      style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      querySelector(sel) { return sel === '#q-lab-stage' ? fakeStage : null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      closest() { return null; },
    });
    const container = makeMockEl();
    const lab = {
      id: 'lab-1',
      title: 'Perf Lab',
      status: 'paused',
      completedCycles: 1,
      targetCycles: 5,
      cyclesPerBatch: 5,
      nodes: [{ id: 'n-root', depth: 0, parentIds: [], title: 'Root', hypothesis: 'H', status: 'root' }],
      edges: [],
      feed: [{ id: 'f1', role: 'lead', roleName: 'Lead', text: 'Should not render when tab is inspector' }],
    };
    try {
      const ctx = {
        labs: [lab],
        lab,
        departments: [],
        sideTab: 'inspector',
        activeRun: { running: false },
      };
      renderLabView(container, ctx);
      assert.ok(!container.innerHTML.includes('Should not render when tab is inspector'), 'hidden chat tab must skip feed HTML serialization');
      renderLabView(container, ctx);
      assert.ok(disconnectCount >= 1, 'previous ResizeObserver must be disconnected on re-render');
      assert.ok(cancelledRafs >= 1, 'previous rAF must be cancelled on re-render');
    } finally {
      globalThis.ResizeObserver = prevRO;
      globalThis.requestAnimationFrame = prevRAF;
      globalThis.cancelAnimationFrame = prevCAF;
    }
  });

  it('21. board.js renders Board v2 4-column workflow and team.js has no duplicate subtab listener', () => {
    let modalCol = null;
    let launchedCardId = null;
    let rejectedCardId = null;
    const handlers = new Map();
    const makeEl = (attrs = {}) => ({
      _attrs: attrs,
      value: '',
      classList: { toggle() {}, add() {}, remove() {} },
      getAttribute(k) { return this._attrs[k] ?? null; },
      addEventListener(ev, fn) {
        const list = handlers.get(this) || {};
        list[ev] = fn;
        handlers.set(this, list);
      },
    });
    const searchEl = makeEl();
    const newBtn = makeEl();
    const rejectedBtn = makeEl();
    const gridEl = makeEl();
    const launchBtn = makeEl({ 'data-card-launch': 'card-1' });
    const rejectBtn = makeEl({ 'data-card-reject': 'card-1' });
    const container = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === '#q-board-search') return container._rendered ? searchEl : null;
        if (sel === '#q-board-new-btn') return newBtn;
        if (sel === '#q-board-rejected-btn') return rejectedBtn;
        if (sel === '#q-board-grid') return gridEl;
        return makeEl();
      },
      querySelectorAll(sel) {
        if (sel === '[data-card-launch]') return [launchBtn];
        if (sel === '[data-card-reject]') return [rejectBtn];
        return [];
      },
    };
    const common = {
      cards: [{ id: 'card-1', column: 'review', title: 'Review task', runType: 'dev' }],
      showRejected: false,
      onOpenModal: (_card, col) => { modalCol = col; },
      onLaunchCard: (id) => { launchedCardId = id; },
      onRejectCard: (id) => { rejectedCardId = id; },
    };
    renderBoard(container, common);
    container._rendered = true;
    renderBoard(container, { ...common, showRejected: true });
    handlers.get(newBtn)?.click?.({ stopPropagation() {} });
    handlers.get(launchBtn)?.click?.({ stopPropagation() {} });
    handlers.get(rejectBtn)?.click?.({ stopPropagation() {} });
    assert.equal(modalCol, 'backlog', 'new card button must open backlog creation modal');
    assert.equal(launchedCardId, 'card-1', 'launch action must forward clicked card id');
    assert.equal(rejectedCardId, 'card-1', 'reject action must forward clicked card id');

    const boardSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/board.js'), 'utf8');
    assert.match(boardSrc, /id:\s*'backlog'/);
    assert.match(boardSrc, /id:\s*'in_progress'/);
    assert.match(boardSrc, /id:\s*'review'/);
    assert.match(boardSrc, /id:\s*'done'/);

    const teamSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/team.js'), 'utf8');
    const subtabBindings = teamSrc.match(/querySelectorAll\(['"]\[data-team-subtab\]['"]\)/g) || [];
    assert.equal(subtabBindings.length, 1, 'team.js must bind [data-team-subtab] exactly once');
  });

  it('22. shell-bridge + app.js support LiteEditor embedded host bridge and CSS hides standalone chrome', () => {
    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
    const bridgeSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/shell-bridge.js'), 'utf8');
    const canvasV3Css = fs.readFileSync(path.join(ROOT_DIR, 'public/css/canvas-v3.css'), 'utf8');
    assert.match(bridgeSrc, /window\?\.quorumHost\?\.post/);
    assert.match(bridgeSrc, /quorum:theme/);
    assert.match(bridgeSrc, /quorum:switchProject/);
    assert.match(appSrc, /createShellBridge/);
    assert.match(appSrc, /fileExplorer(\?\.|\.)onProjectChanged/);
    assert.ok(!appSrc.includes('api.getSelfStatus'), 'must not call nonexistent api.getSelfStatus()');
    assert.match(canvasV3Css, /html\.q-embedded\s+\.q-brand/);
    assert.match(canvasV3Css, /html\.q-embedded\s+#q-theme-toggle-btn/);
  });

  it('23. Wave D #48: esc apostrophe, clampWindowState NaN guard, incremental lab_feed & no prompt()', () => {
    assert.equal(esc(`a'b"c<d>`), 'a&#39;b&quot;c&lt;d&gt;');

    const clampedNaN = clampWindowState({ start: NaN, end: NaN, windowSize: 10 }, 5);
    assert.deepEqual({ start: clampedNaN.start, end: clampedNaN.end }, { start: 0, end: 5 });

    const sentinelSmall = renderWindowSentinelHtml({ dir: 'up', start: 4, end: 14, total: 14, remaining: 4, stepSize: 10 });
    assert.match(sentinelSmall, /Загрузить \+4</);

    const fvSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/file-viewer.js'), 'utf8');
    assert.equal(fvSrc.includes('window.prompt('), false, 'file-viewer must use inline modal instead of Electron-blocked window.prompt');

    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
    assert.equal(appSrc.includes('api.syncProjects([])'), false, 'app.js must never call api.syncProjects([])');
    assert.ok(appSrc.split('\n').length < 1200, 'app.js must remain under 1200 lines');

    let incrementalCalls = 0;
    let fullCanvasCalls = 0;
    const state = { activeSessionId: 's-1', activeSession: { id: 's-1', feed: [] }, activeTab: 'sessions', activeRuns: [] };
    applySseEvent(
      {
        state,
        ui: { chatFilterNodeOnly: false },
        callbacks: { renderCanvasTab: () => { fullCanvasCalls += 1; } },
        labContainerEl: { __refreshLabChatWindow: () => { incrementalCalls += 1; return true; } },
      },
      'lab_feed',
      { labId: 's-1', entry: { id: 'f-1', text: 'hello' } }
    );
    assert.equal(incrementalCalls, 1, 'lab_feed must use incremental __refreshLabChatWindow');
    assert.equal(fullCanvasCalls, 0, 'lab_feed must not trigger full renderCanvasTab when chat window is mounted');
  });
});
