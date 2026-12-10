// Тесты контроллера встроенного sidecar-процесса Quorum (lib/quorum-service.js).
'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createQuorumService } = require('../lib/quorum-service');
const { registerQuorumIpc } = require('../lib/ipc/quorum');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; }
function eq(a, b, msg) { assert.strictEqual(a, b, msg); passed++; }
function deepEq(a, b, msg) { assert.deepStrictEqual(a, b, msg); passed++; }

function createMockChild(pid = 4242) {
  const proc = /** @type {any} */ (new EventEmitter());
  proc.pid = pid;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killedSignals = [];
  proc.kill = (sig = 'SIGTERM') => {
    proc.killedSignals.push(sig);
    setImmediate(() => proc.emit('exit', 0, sig));
    return true;
  };
  return proc;
}

(async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-svc-test-'));
  try {
    const spawnCalls = [];
    const fetchCalls = [];
    const runsEvents = [];
    const logs = [];
    let currentProc = null;

    const svc = createQuorumService({
      app: { isPackaged: false },
      storeDir: tmpRoot,
      appVersion: '1.1.253-alpha',
      userShellEnv: () => ({ PATH: '/usr/bin', NODE_OPTIONS: '--inspect', KEEP_ME: '1' }),
      log: (lvl, src, msg) => logs.push({ lvl, src, msg }),
      onRunsChanged: (payload) => runsEvents.push(payload),
      spawnFn: (execPath, args, opts) => {
        currentProc = createMockChild(5000 + spawnCalls.length);
        spawnCalls.push({ execPath, args, opts, proc: currentProc });
        setTimeout(() => {
          currentProc.stdout.emit('data', '[quorum] READY_JSON {"port":59123,"host":"127.0.0.1"}\n');
        }, 20);
        return currentProc;
      },
      fetchFn: async (url, opts = {}) => {
        fetchCalls.push({ url, opts });
        if (url.endsWith('/api/health')) {
          return { ok: true, json: async () => ({ ok: true, activeRuns: [{ runId: 'lab-1', mode: 'lab' }] }) };
        }
        if (url.endsWith('/api/abort')) {
          return { ok: true, json: async () => ({ ok: true, aborted: true, activeRuns: [] }) };
        }
        if (url.endsWith('/api/projects/open')) {
          const parsedBody = opts.body ? JSON.parse(opts.body) : {};
          if (parsedBody.repoPath === '/tmp/fail-app') {
            return { ok: false, status: 400, json: async () => ({ error: 'Директория не найдена' }) };
          }
          return { ok: true, status: 200, json: async () => ({ activeProjectId: 'p-1' }) };
        }
        return { ok: false, json: async () => ({}) };
      },
    });

    // Параллельный start() дедуплицируется
    const [st1, st2] = await Promise.all([svc.start(), svc.start()]);
    eq(spawnCalls.length, 1, 'concurrent start() deduplicates spawn');
    eq(st1.running, true, 'sidecar marked running');
    eq(st2.port, 59123, 'bound port preserved');
    ok(st1.authUrl.startsWith('http://127.0.0.1:59123/?embed=1&token='), 'authUrl includes token');
    eq(typeof st1.preloadPath, 'string', 'preloadPath is present');
    eq(st1.preloadPath.startsWith('file://'), false, 'preloadPath is raw fs path without file://');
    ok(st1.preloadPath.endsWith('quorum-webview-preload.js'), 'preloadPath targets quorum-webview-preload.js');

    // Проверка env: ELECTRON_RUN_AS_NODE=1, порт 0, централизованный dataDir, нет NODE_OPTIONS
    const spawnEnv = spawnCalls[0].opts.env;
    eq(spawnEnv.ELECTRON_RUN_AS_NODE, '1', 'sets ELECTRON_RUN_AS_NODE=1');
    eq(spawnEnv.QUORUM_EMBEDDED, '1', 'sets QUORUM_EMBEDDED=1');
    eq(spawnEnv.QUORUM_PORT, '0', 'uses ephemeral port 0');
    eq(spawnEnv.QUORUM_DATA_DIR, path.join(tmpRoot, 'quorum-data'), 'uses storeDir/quorum-data');
    ok(String(spawnEnv.QUORUM_SELF_REPO_DIR || '').endsWith(path.sep + 'quorum'), 'sets QUORUM_SELF_REPO_DIR to quorum/');
    eq(spawnEnv.NODE_OPTIONS, undefined, 'strips NODE_OPTIONS');
    eq(spawnEnv.KEEP_ME, '1', 'preserves user shell env');

    // reportRuns уведомляет подписчиков и hasActiveRuns()
    svc.reportRuns({ count: 2, waitingApproval: false, runs: [{ runId: 'r1' }, { runId: 'r2' }] });
    eq(svc.hasActiveRuns(), true, 'hasActiveRuns true when count > 0');
    eq(svc.getActiveRunsCount(), 2, 'getActiveRunsCount returns 2');
    ok(runsEvents.some((e) => e.count === 2), 'onRunsChanged fired');

    // Режим саморазвития (self) блокирует автоматический switchProject
    const selfModeRes = svc.setMode('self');
    eq(selfModeRes.mode, 'self', 'setMode switches to self');
    eq(svc.getMode(), 'self', 'getMode returns self');
    eq(svc.getStatus().mode, 'self', 'getStatus reflects self mode');
    const skippedRes = await svc.switchProject({ repoPath: '/tmp/other-app', name: 'Other' });
    eq(skippedRes.ok, true, 'skipped switchProject resolves ok');
    eq(skippedRes.skipped, true, 'switchProject skipped in self mode');
    eq(skippedRes.reason, 'self_mode', 'reason is self_mode');
    eq(fetchCalls.filter((c) => c.url.endsWith('/api/projects/open')).length, 0, 'no /api/projects/open call in self mode');

    // Возврат в режим projects возобновляет switchProject
    svc.setMode('projects');
    eq(svc.getMode(), 'projects', 'getMode returns projects');

    // switchProject отправляет POST /api/projects/open с x-quorum-token
    const swRes = await svc.switchProject({ repoPath: '/tmp/my-app', name: 'MyApp' });
    eq(swRes.ok, true, 'switchProject succeeds');
    const swCall = fetchCalls.find((c) => c.url.endsWith('/api/projects/open'));
    ok(Boolean(swCall), 'POST /api/projects/open called');
    eq(swCall.opts.headers['x-quorum-token'], st1.token, 'x-quorum-token sent on switchProject');
    eq(JSON.parse(swCall.opts.body).repoPath, '/tmp/my-app', 'repoPath forwarded on switchProject');

    // Повторный вызов для того же пути дедуплицируется (already_active)
    const openCallsBeforeDup = fetchCalls.filter((c) => c.url.endsWith('/api/projects/open')).length;
    const swDup = await svc.switchProject({ repoPath: '/tmp/my-app', name: 'MyApp' });
    eq(swDup.ok, true, 'duplicate switchProject resolves ok');
    eq(swDup.skipped, true, 'duplicate switchProject is skipped');
    eq(swDup.reason, 'already_active', 'reason is already_active');
    eq(fetchCalls.filter((c) => c.url.endsWith('/api/projects/open')).length, openCallsBeforeDup, 'does not resend POST for same path');

    // Ошибка HTTP логируется и не застревает в lastSwitchedPath
    const swFail = await svc.switchProject({ repoPath: '/tmp/fail-app', name: 'Fail' });
    eq(swFail.ok, false, 'failed switchProject returns ok=false');
    ok(logs.some((l) => l.lvl === 'warn' && l.msg.includes('Директория не найдена')), 'logs switchProject failure');

    // abortRun отправляет x-quorum-token заголовок и очищает activeRuns
    const abortRes = await svc.abortRun({ all: true });
    eq(abortRes.aborted, true, 'abortRun succeeds');
    const abortCall = fetchCalls.find((c) => c.url.endsWith('/api/abort'));
    ok(Boolean(abortCall), 'POST /api/abort called');
    eq(abortCall.opts.headers['x-quorum-token'], st1.token, 'x-quorum-token sent');
    eq(svc.getActiveRunsCount(), 0, 'activeRuns cleared after abort response');

    // stopGraceful шлёт SIGTERM
    const stopRes = await svc.stopGraceful(1000);
    eq(stopRes.stopped, true, 'stopGraceful stops running child');
    ok(spawnCalls[0].proc.killedSignals.includes('SIGTERM'), 'SIGTERM sent on graceful stop');
    eq(svc.getStatus().running, false, 'status is not running after stop');

    // Phase 6: waitForHealth & refreshHealthRuns с x-quorum-token, waitingApproval и race guard switchProject + IPC
    const p6Fetch = [];
    const p6Svc = createQuorumService({
      app: { isPackaged: false },
      storeDir: tmpRoot,
      appVersion: '1.1.256-alpha',
      spawnFn: (_execPath, _args, _opts) => {
        const p = createMockChild(6100);
        setTimeout(() => {
          p.stdout.emit('data', '[quorum] READY_JSON {"port":59200,"host":"127.0.0.1"}\n');
        }, 15);
        return p;
      },
      fetchFn: async (url, opts = {}) => {
        p6Fetch.push({ url, opts });
        if (url.endsWith('/api/health')) {
          return {
            ok: true,
            json: async () => ({ ok: true, activeRuns: [], waitingApproval: true }),
          };
        }
        if (url.endsWith('/api/projects/open')) {
          const parsed = opts.body ? JSON.parse(opts.body) : {};
          if (parsed.repoPath === '/tmp/slow-proj') {
            await new Promise((r) => setTimeout(r, 80));
          }
          return { ok: true, status: 200, json: async () => ({ activeProjectId: parsed.repoPath }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    const p6St = await p6Svc.start();
    const healthReq = p6Fetch.find((c) => c.url.endsWith('/api/health'));
    eq(healthReq?.opts?.headers?.['x-quorum-token'], p6St.token, 'waitForHealth sends x-quorum-token');

    await p6Svc.refreshHealthRuns();
    eq(p6Svc.getStatus().waitingApproval, true, 'refreshHealthRuns updates waitingApproval');

    // Out-of-order switchProject: slow-proj must NOT overwrite fast-proj
    const slowProm = p6Svc.switchProject({ repoPath: '/tmp/slow-proj', name: 'Slow' });
    await new Promise((r) => setTimeout(r, 10));
    const fastProm = p6Svc.switchProject({ repoPath: '/tmp/fast-proj', name: 'Fast' });
    const [slowRes, fastRes] = await Promise.all([slowProm, fastProm]);
    eq(slowRes.reason, 'superseded', 'stale switchProject is marked superseded');
    eq(fastRes.ok, true, 'latest switchProject succeeds');
    const dupFast = await p6Svc.switchProject({ repoPath: '/tmp/fast-proj', name: 'Fast' });
    eq(dupFast.reason, 'already_active', 'lastSwitchedPath tracks latest project, not stale slow one');

    await p6Svc.stopGraceful(500);

    // IPC quorum:openFile & quorum:notify
    const ipcHandlers = {};
    const openedInViewer = [];
    const shownNotifications = [];
    class MockNotification {
      constructor(opts) { this.opts = opts; this._cb = null; }
      on(ev, cb) { if (ev === 'click') this._cb = cb; }
      show() { shownNotifications.push(this.opts); }
    }
    MockNotification.isSupported = () => true;
    registerQuorumIpc({
      ipcMain: {
        handle: (ch, fn) => { ipcHandlers[ch] = fn; },
        on: (ch, fn) => { ipcHandlers[ch] = fn; },
      },
      quorumService: p6Svc,
      openExternalQuiet: () => {},
      routeOpenInViewer: (p) => openedInViewer.push(p),
      getActiveProject: () => ({ path: tmpRoot, name: 'TmpProj' }),
      Notification: MockNotification,
    });
    const relOpen = await ipcHandlers['quorum:openFile'](null, {
      relPath: 'sub/test.js',
      worktreePath: tmpRoot,
      line: 12,
    });
    eq(relOpen.ok, true, 'quorum:openFile resolves relPath inside worktreePath');
    eq(openedInViewer[0].path, path.join(tmpRoot, 'sub', 'test.js'), 'resolved path forwarded to viewer');
    eq(openedInViewer[0].line, 12, 'line forwarded to viewer');

    const badTraversal = await ipcHandlers['quorum:openFile'](null, {
      relPath: '../../etc/passwd',
      worktreePath: tmpRoot,
    });
    eq(badTraversal.ok, false, 'quorum:openFile blocks path traversal outside base dir');

    const badAbsOutside = await ipcHandlers['quorum:openFile'](null, {
      absPath: '/etc/passwd',
    });
    eq(badAbsOutside.ok, false, 'quorum:openFile blocks arbitrary absPath outside project roots');

    const allowedAbsInside = await ipcHandlers['quorum:openFile'](null, {
      absPath: path.join(tmpRoot, 'sub', 'test.js'),
    });
    eq(allowedAbsInside.ok, true, 'quorum:openFile permits absPath inside allowed project roots');

    const notifyRes = await ipcHandlers['quorum:notify'](null, { title: 'Quorum Done', body: 'Tests pass' });
    eq(notifyRes.ok, true, 'quorum:notify triggers Notification');
    eq(shownNotifications[0].title, 'Quorum Done', 'Notification title matches');

    // Packaged mode + quorumSelfRepoDir override & applySelfUpdate rollback
    const pkgValidRepo = path.join(tmpRoot, 'pkg-self-repo');
    fs.mkdirSync(path.join(pkgValidRepo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(pkgValidRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(pkgValidRepo, 'src', 'server.mjs'), '// valid\n', 'utf8');

    const pkgInvalidDir = path.join(tmpRoot, 'pkg-no-git');
    fs.mkdirSync(path.join(pkgInvalidDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(pkgInvalidDir, 'src', 'server.mjs'), '// no git\n', 'utf8');

    let overrideSetting = pkgInvalidDir;
    const pkgSpawnEnvs = [];
    const pkgSvc = createQuorumService({
      app: { isPackaged: true },
      storeDir: path.join(tmpRoot, 'pkg-store'),
      getSelfRepoDirOverride: () => overrideSetting,
      spawnFn: (_exec, args, opts) => {
        pkgSpawnEnvs.push({ args, env: opts.env });
        const p = createMockChild(6100 + pkgSpawnEnvs.length);
        setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59310,"host":"127.0.0.1"}\n'), 15);
        return p;
      },
      fetchFn: async (url) => ({
        ok: true,
        json: async () => (url.endsWith('/api/health') ? { ok: true, activeRuns: [] } : { ok: true }),
      }),
    });
    const invalidSt = await pkgSvc.start();
    eq(invalidSt.selfDevReadOnly, true, 'packaged non-git override falls back to selfDevReadOnly=true');
    eq(pkgSpawnEnvs[0].env.QUORUM_SELF_DEV_READONLY, '1', 'non-git override keeps QUORUM_SELF_DEV_READONLY=1');
    await pkgSvc.stopGraceful(500);

    overrideSetting = pkgValidRepo;
    const validSt = await pkgSvc.start();
    eq(validSt.selfDevReadOnly, false, 'valid git quorumSelfRepoDir override unlocks writable self-dev');
    eq(validSt.selfRepoDirOverride, pkgValidRepo, 'selfRepoDirOverride exposed in status');
    eq(pkgSpawnEnvs[1].env.QUORUM_SELF_DEV_READONLY, '0', 'valid git override sets QUORUM_SELF_DEV_READONLY=0');
    eq(pkgSpawnEnvs[1].env.QUORUM_SELF_REPO_DIR, pkgValidRepo, 'valid git override passes QUORUM_SELF_REPO_DIR');
    eq(pkgSpawnEnvs[1].args[0], path.join(pkgValidRepo, 'src', 'server.mjs'), 'packaged spawn runs server from override repo');
    await pkgSvc.stopGraceful(500);

    // applySelfUpdate success and rollback on restart failure
    const gitCalls = [];
    const restartedPayloads = [];
    let attempt = 0;
    const updSvc = createQuorumService({
      app: { isPackaged: true },
      storeDir: path.join(tmpRoot, 'upd-store'),
      getSelfRepoDirOverride: () => pkgValidRepo,
      execFileFn: async (cmd, args) => {
        gitCalls.push({ cmd, args });
        return { stdout: '', stderr: '' };
      },
      onRestarted: (st) => restartedPayloads.push(st),
      spawnFn: () => {
        attempt += 1;
        const p = createMockChild(7200 + attempt);
        if (attempt === 1) {
          // 1st attempt succeeds immediately
          setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59401,"host":"127.0.0.1"}\n'), 15);
        } else if (attempt === 2) {
          // 2nd attempt (after bad self-update) crashes immediately with code 1 -> triggers reset --hard
          setTimeout(() => p.emit('exit', 1, null), 10);
        } else {
          // 3rd attempt (after git reset --hard) recovers
          setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59402,"host":"127.0.0.1"}\n'), 15);
        }
        return p;
      },
      fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, activeRuns: [] }) }),
    });
    const okUpd = await updSvc.applySelfUpdate({ preMergeSha: 'abc1234', repoPath: pkgValidRepo });
    eq(okUpd.ok, true, 'applySelfUpdate returns ok:true when restart succeeds');
    eq(okUpd.rolledBack, false, 'applySelfUpdate does not roll back on clean restart');
    eq(restartedPayloads.length, 1, 'onRestarted invoked on successful applySelfUpdate');

    const failUpd = await updSvc.applySelfUpdate({ preMergeSha: 'deadbeef123', repoPath: pkgValidRepo });
    eq(failUpd.ok, false, 'applySelfUpdate returns ok:false when restart failed');
    eq(failUpd.rolledBack, true, 'applySelfUpdate performs git rollback when restart fails');
    eq(failUpd.restarted, true, 'applySelfUpdate restarts cleanly after git reset --hard');
    eq(gitCalls.length, 1, 'git reset --hard called once');
    eq(gitCalls[0].args.join(' '), `-C ${pkgValidRepo} reset --hard deadbeef123`, 'git reset --hard targets preMergeSha at gitRoot');
    await updSvc.stopGraceful(500);

    // IPC quorum:applySelfUpdate delegates cleanly
    const ipcApplyHandlers = {};
    registerQuorumIpc({
      ipcMain: { handle: (ch, fn) => { ipcApplyHandlers[ch] = fn; }, on: () => {} },
      quorumService: updSvc,
      openExternalQuiet: () => {},
    });
    attempt = 0; // next spawn succeeds cleanly
    const ipcApplyRes = await ipcApplyHandlers['quorum:applySelfUpdate'](null, { preMergeSha: 'abc1234', repoPath: pkgValidRepo });
    eq(ipcApplyRes.ok, true, 'quorum:applySelfUpdate IPC delegates to quorumService.applySelfUpdate');
    const foreignUpd = await updSvc.applySelfUpdate({ preMergeSha: 'abc1234', repoPath: path.join(tmpRoot, 'foreign-repo') });
    eq(foreignUpd.ok, false, 'applySelfUpdate rejects arbitrary foreign repoPath');
    eq(foreignUpd.statusCode, 403, 'applySelfUpdate returns 403 for foreign repoPath');
    await updSvc.stopGraceful(500);

    const roSvc = createQuorumService({
      app: { isPackaged: true },
      storeDir: path.join(tmpRoot, 'ro-upd-store'),
      spawnFn: () => createMockChild(7300),
    });
    const roUpd = await roSvc.applySelfUpdate({ preMergeSha: 'abc1234' });
    eq(roUpd.ok, false, 'applySelfUpdate blocks selfDevReadOnly packaged build');
    eq(roUpd.statusCode, 403, 'applySelfUpdate returns 403 in selfDevReadOnly');
    await roSvc.stopGraceful(500);

    // apiRequest: path validation, auto-start, x-quorum-token, query params, HTTP error handling
    const apiFetchCalls = [];
    const apiSvc = createQuorumService({
      app: { isPackaged: false },
      storeDir: path.join(tmpRoot, 'api-store'),
      spawnFn: () => {
        const p = createMockChild(7300);
        setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59501,"host":"127.0.0.1"}\n'), 15);
        return p;
      },
      fetchFn: async (url, opts = {}) => {
        apiFetchCalls.push({ url, opts });
        if (url.endsWith('/api/health')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, activeRuns: [] }) };
        }
        if (url.includes('/api/sessions?')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, sessions: [{ id: 'l1' }] }) };
        }
        return { ok: false, status: 403, json: async () => ({ error: 'Forbidden test' }) };
      },
    });
    const badPathRes = await apiSvc.apiRequest('GET', '/../etc/passwd');
    eq(badPathRes.ok, false, 'apiRequest rejects non-/api/ path');
    eq(badPathRes.status, 400, 'apiRequest returns 400 for invalid path');

    const sessApiRes = await apiSvc.apiRequest('GET', '/api/sessions', { query: { projectId: 'p1', empty: '' } });
    eq(sessApiRes.ok, true, 'apiRequest auto-starts sidecar and succeeds');
    eq(sessApiRes.data.sessions[0].id, 'l1', 'apiRequest parses JSON response');
    const sessCall = apiFetchCalls.find((c) => c.url.includes('/api/sessions?'));
    ok(Boolean(sessCall) && sessCall.url.includes('projectId=p1') && !sessCall.url.includes('empty='), 'apiRequest encodes non-empty query params');
    eq(sessCall.opts.headers['x-quorum-token'], apiSvc.getStatus().token, 'apiRequest sends x-quorum-token');

    const errApiRes = await apiSvc.apiRequest('POST', '/api/departments', { body: { name: 'X' } });
    eq(errApiRes.ok, false, 'apiRequest returns ok:false on HTTP 403');
    eq(errApiRes.status, 403, 'apiRequest preserves HTTP status');
    eq(errApiRes.error, 'Forbidden test', 'apiRequest surfaces server error message');

    // incubator mode skips auto switchProject and exposes incubatorDir inside storeDir/quorum-data/incubator
    eq(apiSvc.getStatus().incubatorDir, path.join(tmpRoot, 'api-store', 'quorum-data', 'incubator'), 'status exposes global incubatorDir');
    const incModeRes = apiSvc.setMode('incubator');
    eq(incModeRes.mode, 'incubator', 'setMode accepts incubator');
    const incSwitchRes = await apiSvc.switchProject({ repoPath: '/tmp/any-other-project', name: 'Other' });
    eq(incSwitchRes.skipped, true, 'switchProject skips auto-sync while in incubator mode');
    eq(incSwitchRes.reason, 'incubator_mode', 'switchProject reports incubator_mode reason');

    await apiSvc.stopGraceful(500);

    // Wave 4: non-switching syncProjects + debounced scheduleProjectsSync + no auto switchProject on IPC start/restart
    const syncFetchCalls = [];
    const syncedEvents = [];
    const editorProjectsList = [
      { id: 'ed-1', name: 'App One', path: path.join(tmpRoot, 'app-1'), accent: '#38bdf8', category: 'work', favorite: true },
      { id: 'ed-2', name: 'App Two', path: path.join(tmpRoot, 'app-2'), accent: '#34d399', cat: 'pet' },
    ];
    let editorCategoriesList = ['work', 'pet', 'games'];
    const editorSectionOrder = ['__fav', 'work', 'pet', 'Все'];
    const editorAccordions = { __fav: false, work: true, pet: true };
    const editorFavOrder = ['ed-1'];
    const syncSvc = createQuorumService({
      app: { isPackaged: false },
      storeDir: path.join(tmpRoot, 'sync-store'),
      getEditorProjects: () => editorProjectsList,
      getEditorCategories: () => editorCategoriesList,
      getEditorSectionOrder: () => editorSectionOrder,
      getEditorAccordions: () => editorAccordions,
      getEditorFavOrder: () => editorFavOrder,
      onProjectsSynced: (payload) => syncedEvents.push(payload),
      spawnFn: () => {
        const p = createMockChild(7400);
        setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59601,"host":"127.0.0.1"}\n'), 15);
        return p;
      },
      fetchFn: async (url, opts = {}) => {
        syncFetchCalls.push({ url, opts });
        if (url.endsWith('/api/health')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, activeRuns: [] }) };
        }
        if (url.endsWith('/api/projects/sync')) {
          const body = JSON.parse(opts.body || '{}');
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              added: body.projects?.length || 0,
              projects: body.projects || [],
              projectGroups: body.categories || [],
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });

    await syncSvc.start();
    await new Promise((r) => setTimeout(r, 30));
    const initialSyncCalls = syncFetchCalls.filter((c) => c.url.endsWith('/api/projects/sync'));
    eq(initialSyncCalls.length, 1, 'start() triggers initial non-switching syncProjects');
    const initialBody = JSON.parse(initialSyncCalls[0].opts.body);
    eq(initialBody.projects.length, 2, 'initial sync forwards getEditorProjects list');
    eq(initialBody.projects[0].cat, 'work', 'sync maps editor category field to cat');
    eq(initialBody.categories.length, 3, 'initial sync forwards getEditorCategories list');
    deepEq(initialBody.sectionOrder, ['__fav', 'work', 'pet', 'Все'], 'initial sync forwards sectionOrder');
    deepEq(initialBody.accordions, { __fav: false, work: true, pet: true }, 'initial sync forwards accordions');
    deepEq(initialBody.favOrder, ['ed-1'], 'initial sync forwards favOrder');
    eq(syncFetchCalls.filter((c) => c.url.endsWith('/api/projects/open')).length, 0, 'start() never calls /api/projects/open');
    eq(syncedEvents.length, 1, 'onProjectsSynced fires after syncProjects');

    // Duplicate signature is skipped unless force=true
    const dupSync = await syncSvc.syncProjects(editorProjectsList);
    eq(dupSync.skipped, true, 'identical syncProjects payload skipped without force');

    // Categories change busts duplicate signature
    editorCategoriesList = ['work', 'pet', 'games', 'archive'];
    const catChangedSync = await syncSvc.syncProjects(editorProjectsList);
    eq(catChangedSync.skipped, undefined, 'categories change triggers new syncProjects');
    eq(JSON.parse(syncFetchCalls.filter((c) => c.url.endsWith('/api/projects/sync'))[1].opts.body).categories.length, 4, 'updated categories sent');

    // scheduleProjectsSync debounces multiple rapid changes into one HTTP POST
    syncSvc.scheduleProjectsSync([{ id: 'ed-1', name: 'One', path: path.join(tmpRoot, 'app-1') }], 40);
    syncSvc.scheduleProjectsSync([{ id: 'ed-2', name: 'Two Updated', path: path.join(tmpRoot, 'app-2') }], 40);
    await new Promise((r) => setTimeout(r, 110));
    const afterScheduleCalls = syncFetchCalls.filter((c) => c.url.endsWith('/api/projects/sync'));
    eq(afterScheduleCalls.length, 3, 'debounced scheduleProjectsSync coalesces rapid updates');
    eq(JSON.parse(afterScheduleCalls[2].opts.body).projects[0].name, 'Two Updated', 'last scheduled list wins');

    // IPC start/restart/applySelfUpdate must NOT trigger switchProject
    const ipcNoSwitchHandlers = {};
    let switchCount = 0;
    const mockIpcQuorumSvc = {
      start: async () => ({ running: true }),
      stopGraceful: async () => ({ ok: true }),
      restart: async () => ({ running: true }),
      applySelfUpdate: async () => ({ ok: true, status: { running: true } }),
      switchProject: async () => { switchCount += 1; return { ok: true }; },
      syncProjects: async (list) => ({ ok: true, count: Array.isArray(list) ? list.length : 0 }),
      getStatus: () => ({ running: true }),
      abortRun: async () => ({ ok: true }),
      setMode: () => ({ ok: true }),
      getMode: () => 'projects',
      reportRuns: () => {},
    };
    const openedPayloads = [];
    registerQuorumIpc({
      ipcMain: {
        handle: (ch, fn) => { ipcNoSwitchHandlers[ch] = fn; },
        on: () => {},
      },
      quorumService: mockIpcQuorumSvc,
      openExternalQuiet: () => {},
      routeOpenInViewer: (payload) => openedPayloads.push(payload),
      getActiveProject: () => ({ path: tmpRoot, name: 'TmpProj' }),
    });
    await ipcNoSwitchHandlers['quorum:start']();
    await ipcNoSwitchHandlers['quorum:restart']();
    await ipcNoSwitchHandlers['quorum:applySelfUpdate']();
    eq(switchCount, 0, 'start/restart/applySelfUpdate never force-switch active project');
    const ipcSyncRes = await ipcNoSwitchHandlers['quorum:syncProjects'](null, editorProjectsList);
    eq(ipcSyncRes.ok, true, 'quorum:syncProjects IPC works');
    eq(ipcSyncRes.count, 2, 'quorum:syncProjects passes projects list');

    fs.writeFileSync(path.join(tmpRoot, 'sample.js'), 'console.log(1);\n', 'utf8');
    await ipcNoSwitchHandlers['quorum:openFile'](null, { relPath: 'sample.js', line: null, col: '' });
    eq(openedPayloads.length, 1, 'quorum:openFile routes valid relative file');
    eq(openedPayloads[0].line, undefined, 'quorum:openFile ignores null line instead of Number(null)===0');
    eq(openedPayloads[0].col, undefined, 'quorum:openFile ignores empty-string col');
    await ipcNoSwitchHandlers['quorum:openFile'](null, { relPath: 'sample.js', line: 12, col: 4 });
    eq(openedPayloads[1].line, 12, 'quorum:openFile forwards numeric line');
    eq(openedPayloads[1].col, 4, 'quorum:openFile forwards numeric col');

    await syncSvc.stopGraceful(500);

    // Wave H #25: main.js defers quorumService.stopGraceful out of before-quit into will-quit/window-all-closed
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const beforeQuitBlock = mainSrc.match(/app\.on\('before-quit'[\s\S]*?\n\}\);[\s\S]*?app\.on\('will-quit'/);
    ok(beforeQuitBlock, 'main.js contains before-quit and will-quit handlers');
    ok(!/stopGraceful/.test(beforeQuitBlock[0].split("app.on('will-quit'")[0]), 'before-quit does not stop Quorum before guardMainWindowClose');
    ok(/will-quit[\s\S]*stopGraceful[\s\S]*forceKillSync/.test(mainSrc), 'will-quit runs stopGraceful and forceKillSync after window closure');

    // Audit #14 (service): сохранение .last-port и передача QUORUM_PREFERRED_PORT при следующем старте (при QUORUM_PORT=0)
    const prefStore = path.join(tmpRoot, 'pref-port-store');
    const prefEnvs = [];
    const prefSvc = createQuorumService({
      app: { isPackaged: false },
      storeDir: prefStore,
      spawnFn: (_exec, _args, opts) => {
        prefEnvs.push(opts.env);
        const p = createMockChild(8100 + prefEnvs.length);
        setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59777,"host":"127.0.0.1"}\n'), 10);
        return p;
      },
      fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, activeRuns: [] }) }),
    });
    await prefSvc.start();
    const portFile = path.join(prefStore, 'quorum-data', '.last-port');
    ok(fs.existsSync(portFile), '.last-port persisted after healthy start');
    eq(fs.readFileSync(portFile, 'utf8').trim(), '59777', '.last-port stores bound port');
    await prefSvc.stopGraceful(500);
    await prefSvc.start();
    eq(prefEnvs[1].QUORUM_PORT, '0', 'QUORUM_PORT stays 0 on subsequent starts');
    eq(prefEnvs[1].QUORUM_PREFERRED_PORT, '59777', 'QUORUM_PREFERRED_PORT forwards saved port');
    await prefSvc.stopGraceful(500);

    // Audit #15 (service): цепочка автоперезапуска не рвётся на таймауте health и уведомляет onStopped
    const stoppedEvents = [];
    const recoveredEvents = [];
    let crashAttempt = 0;
    let firstProc = null;
    const retrySvc = createQuorumService({
      app: { isPackaged: false },
      storeDir: path.join(tmpRoot, 'retry-store'),
      maxCrashRestarts: 2,
      retryBaseDelayMs: 15,
      bootTimeoutMs: 80,
      healthTimeoutMs: 40,
      onStopped: (ev) => stoppedEvents.push(ev),
      onRestarted: (ev) => recoveredEvents.push(ev),
      spawnFn: () => {
        crashAttempt += 1;
        const p = createMockChild(8200 + crashAttempt);
        if (crashAttempt === 1) {
          firstProc = p;
          setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59801,"host":"127.0.0.1"}\n'), 10);
        } else if (crashAttempt === 2) {
          // На втором старте шлём READY_JSON, но health-check будет падать -> healthTimeoutMs
          setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59802,"host":"127.0.0.1"}\n'), 10);
        } else {
          // На третьей попытке (2-й рестарт) health снова отвечает
          setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59803,"host":"127.0.0.1"}\n'), 10);
        }
        return p;
      },
      fetchFn: async (url) => {
        if (url.includes(':59802/')) return { ok: false, json: async () => ({}) };
        return { ok: true, json: async () => ({ ok: true, activeRuns: [] }) };
      },
    });
    await retrySvc.start();
    // Имитируем неожиданное падение первого процесса
    firstProc.emit('exit', 1, null);
    const deadline = Date.now() + 2500;
    while (recoveredEvents.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    eq(crashAttempt, 3, 'retry chain continues past health-check timeout to attempt 3');
    eq(recoveredEvents.length, 1, 'onRestarted fired once recovery succeeded');
    ok(stoppedEvents.some((e) => e.retrying === true), 'onStopped notifies retrying=true during crash restart');
    await retrySvc.stopGraceful(500);

    // И при полном исчерпании попыток onStopped получает retrying=false
    const exhaustedEvents = [];
    let exProc = null;
    const exSvc = createQuorumService({
      app: { isPackaged: false },
      storeDir: path.join(tmpRoot, 'exhaust-store'),
      maxCrashRestarts: 1,
      retryBaseDelayMs: 15,
      bootTimeoutMs: 40,
      healthTimeoutMs: 30,
      onStopped: (ev) => exhaustedEvents.push(ev),
      spawnFn: () => {
        const p = createMockChild(8300);
        if (!exProc) {
          exProc = p;
          setTimeout(() => p.stdout.emit('data', '[quorum] READY_JSON {"port":59810,"host":"127.0.0.1"}\n'), 10);
        }
        return p;
      },
      fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, activeRuns: [] }) }),
    });
    await exSvc.start();
    exProc.emit('exit', 1, null);
    const exDeadline = Date.now() + 2000;
    while (!exhaustedEvents.some((e) => e.retrying === false) && Date.now() < exDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    ok(exhaustedEvents.some((e) => e.retrying === false), 'onStopped notifies retrying=false after maxCrashRestarts');
    await exSvc.stopGraceful(500);

    console.log(`✓ quorum-service: ${passed} проверок пройдено`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
