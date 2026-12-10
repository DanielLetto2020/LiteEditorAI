// Менеджер встроенного sidecar-процесса Quorum (Node ESM в bundled Electron Node runtime).
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

function defaultFetch(url, opts = {}) {
  return globalThis.fetch(url, opts);
}

/**
 * Создаёт контроллер жизненного цикла встроенного сервера Quorum.
 * @param {object} deps
 * @param {any} [deps.app]
 * @param {string} deps.storeDir
 * @param {() => Record<string, string>} [deps.userShellEnv]
 * @param {string} [deps.appVersion]
 * @param {(lvl: string, src: string, msg: string) => void} [deps.log]
 * @param {(payload: { count: number, waitingApproval: boolean, runs: any[] }) => void} [deps.onRunsChanged]
 * @param {(status: any) => void} [deps.onRestarted]
 * @param {(status: any) => void} [deps.onStopped]
 * @param {(payload: any) => void} [deps.onProjectsSynced]
 * @param {number} [deps.maxCrashRestarts]
 * @param {number} [deps.retryBaseDelayMs]
 * @param {number} [deps.bootTimeoutMs]
 * @param {number} [deps.healthTimeoutMs]
 * @param {() => any[]} [deps.getEditorProjects]
 * @param {() => string[]} [deps.getEditorCategories]
 * @param {() => string[]} [deps.getEditorSectionOrder]
 * @param {() => Record<string, boolean>} [deps.getEditorAccordions]
 * @param {() => string[]} [deps.getEditorFavOrder]
 * @param {(cmd: string, args: string[], opts: any) => any} [deps.spawnFn]
 * @param {(cmd: string, args: string[], opts: any) => Promise<any>} [deps.execFileFn]
 * @param {(url: string, opts?: any) => Promise<any>} [deps.fetchFn]
 * @param {string} [deps.execPath]
 * @param {() => string} [deps.getSelfRepoDirOverride]
 */
function createQuorumService({
  app = null,
  storeDir = '',
  userShellEnv = null,
  appVersion = 'embedded',
  log = null,
  onRunsChanged = null,
  onRestarted = null,
  onStopped = null,
  onProjectsSynced = null,
  maxCrashRestarts = 5,
  retryBaseDelayMs = 1000,
  bootTimeoutMs = 15000,
  healthTimeoutMs = 8000,
  getEditorProjects = null,
  getEditorCategories = null,
  getEditorSectionOrder = null,
  getEditorAccordions = null,
  getEditorFavOrder = null,
  spawnFn = spawn,
  execFileFn = null,
  fetchFn = defaultFetch,
  execPath = process.execPath,
  getSelfRepoDirOverride = null,
}) {
  const authToken = crypto.randomBytes(24).toString('hex');
  const dataDir = path.join(storeDir, 'quorum-data');
  const aiCwd = path.join(dataDir, 'ai-cwd');
  const portFilePath = path.join(dataDir, '.last-port');

  let child = null;
  let port = 0;
  let lastBoundPort = 0;
  let host = '127.0.0.1';
  let ready = false;
  let lastError = '';
  let intentionalStop = false;
  let crashCount = 0;
  let appMode = 'projects';
  let lastSwitchedPath = '';
  let switchSeq = 0;
  /** @type {{ path: string, promise: Promise<any>, controller?: AbortController } | null} */
  let inFlightSwitch = null;
  /** @type {Promise<any> | null} */
  let startPromise = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let restartTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let syncTimer = null;
  /** @type {any[] | null} */
  let pendingSyncList = null;
  /** @type {string[] | null} */
  let pendingSyncCategories = null;
  let lastSyncSig = '';
  /** @type {ReturnType<typeof setInterval> | null} */
  let pollTimer = null;
  /** @type {{ count: number, waitingApproval: boolean, runs: any[] }} */
  let runsState = { count: 0, waitingApproval: false, runs: [] };

  const writeLog = (lvl, msg) => {
    try {
      if (typeof log === 'function') log(lvl, 'quorum', String(msg));
    } catch (_) {}
  };

  function findGitRootUpwards(startDir) {
    const clean = String(startDir || '').trim();
    if (!clean) return '';
    let cur = path.resolve(clean);
    for (let i = 0; i < 8; i++) {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return '';
  }

  function resolveValidSelfRepoOverride() {
    if (typeof getSelfRepoDirOverride !== 'function') return '';
    try {
      const raw = String(getSelfRepoDirOverride() || '').trim();
      if (!raw) return '';
      const resolved = path.resolve(raw);
      if (!fs.existsSync(resolved)) return '';
      if (!fs.statSync(resolved).isDirectory()) return '';
      if (!fs.existsSync(path.join(resolved, 'src', 'server.mjs'))) return '';
      if (!findGitRootUpwards(resolved)) return '';
      return resolved;
    } catch (_) {
      return '';
    }
  }

  function runGit(args, timeoutMs = 10000) {
    if (typeof execFileFn === 'function') {
      return Promise.resolve(execFileFn('git', args, { timeout: timeoutMs }));
    }
    return new Promise((resolve, reject) => {
      execFile('git', args, { timeout: timeoutMs }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error(String(stderr || err.message || err).trim()));
        } else {
          resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        }
      });
    });
  }

  function getPackagedResourcesDir() {
    return String(process.resourcesPath || path.join(__dirname, '..'));
  }

  function resolveServerPath() {
    if (app && app.isPackaged) {
      const overrideDir = resolveValidSelfRepoOverride();
      if (overrideDir) return path.join(overrideDir, 'src', 'server.mjs');
      return path.join(getPackagedResourcesDir(), 'quorum', 'src', 'server.mjs');
    }
    return path.join(__dirname, '..', 'quorum', 'src', 'server.mjs');
  }

  function resolvePreloadPath() {
    if (app && app.isPackaged) {
      const unpacked = path.join(getPackagedResourcesDir(), 'app.asar.unpacked', 'lib', 'quorum-webview-preload.js');
      if (fs.existsSync(unpacked)) return unpacked;
    }
    return path.join(__dirname, 'quorum-webview-preload.js');
  }

  function isSelfDevReadOnly() {
    return Boolean(app && app.isPackaged && !resolveValidSelfRepoOverride());
  }

  function safeRealPath(targetPath) {
    const clean = String(targetPath || '').trim();
    if (!clean) return '';
    try {
      return fs.realpathSync(clean);
    } catch (_) {
      return path.resolve(clean);
    }
  }

  function resolveSelfRepoDir() {
    if (app && app.isPackaged) {
      const overrideDir = resolveValidSelfRepoOverride();
      if (overrideDir) return overrideDir;
      return path.join(getPackagedResourcesDir(), 'quorum');
    }
    return path.join(__dirname, '..', 'quorum');
  }

  function readPreferredPort() {
    try {
      const raw = fs.readFileSync(portFilePath, 'utf8').trim();
      const n = Number(raw);
      return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : 0;
    } catch (_) {
      return 0;
    }
  }

  function savePreferredPort(boundPort) {
    const n = Number(boundPort);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) return;
    lastBoundPort = n;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(portFilePath, `${n}\n`, 'utf8');
    } catch (_) {}
  }

  function buildSpawnEnv() {
    const base = typeof userShellEnv === 'function' ? { ...(userShellEnv() || {}) } : { ...process.env };
    delete base.NODE_OPTIONS;
    base.ELECTRON_RUN_AS_NODE = '1';
    base.QUORUM_EMBEDDED = '1';
    base.QUORUM_EMBEDDED_MODE = '1';
    base.QUORUM_HOST = '127.0.0.1';
    base.QUORUM_PORT = '0';
    const pref = lastBoundPort || readPreferredPort();
    if (pref >= 1024 && pref <= 65535) {
      base.QUORUM_PREFERRED_PORT = String(pref);
    } else {
      delete base.QUORUM_PREFERRED_PORT;
    }
    base.QUORUM_DISABLE_IPV6 = '1';
    base.QUORUM_ALLOW_ANY_REPO = '1';
    base.QUORUM_AUTH_TOKEN = authToken;
    base.QUORUM_DATA_DIR = dataDir;
    base.QUORUM_AI_CWD = aiCwd;
    base.QUORUM_SELF_REPO_DIR = resolveSelfRepoDir();
    if (app && app.isPackaged && !base.QUORUM_SELF_DEV_READONLY) {
      base.QUORUM_SELF_DEV_READONLY = resolveValidSelfRepoOverride() ? '0' : '1';
    }
    base.QUORUM_APP_VERSION = String(appVersion || 'embedded');
    return base;
  }

  function emitRuns(next) {
    const list = Array.isArray(next?.runs) ? next.runs : [];
    const count = Number.isFinite(Number(next?.count)) ? Number(next.count) : list.length;
    const waitingApproval = Boolean(next?.waitingApproval);
    const prevKey = JSON.stringify(runsState);
    const candidate = { count, waitingApproval, runs: list };
    if (prevKey === JSON.stringify(candidate)) return;
    runsState = candidate;
    try {
      if (typeof onRunsChanged === 'function') onRunsChanged(runsState);
    } catch (_) {}
  }

  async function refreshHealthRuns() {
    if (!ready || !port) return null;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), 2500) : null;
    try {
      const res = await fetchFn(`http://${host}:${port}/api/health`, {
        headers: { 'x-quorum-token': authToken },
        ...(ac ? { signal: ac.signal } : {}),
      });
      if (!res || !res.ok) return null;
      const body = await res.json();
      if (Array.isArray(body?.activeRuns)) {
        emitRuns({
          count: body.activeRuns.length,
          waitingApproval: Boolean(body?.waitingApproval),
          runs: body.activeRuns,
        });
      }
      return body;
    } catch (_) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function stopPollTimer() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPollTimer() {
    stopPollTimer();
    pollTimer = setInterval(() => {
      void refreshHealthRuns();
    }, 4000);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  function buildStatus() {
    const running = Boolean(child && ready && port > 0);
    const baseUrl = running ? `http://${host}:${port}` : '';
    const authUrl = running
      ? `${baseUrl}/?embed=1&token=${encodeURIComponent(authToken)}`
      : '';
    const selfRepoDirOverride = resolveValidSelfRepoOverride();
    return {
      ok: true,
      running,
      starting: Boolean(startPromise && !ready),
      pid: child?.pid || null,
      host,
      port,
      url: baseUrl,
      authUrl,
      token: authToken,
      dataDir,
      incubatorDir: path.join(dataDir, 'incubator'),
      selfRepoDir: resolveSelfRepoDir(),
      selfRepoDirOverride,
      selfDevReadOnly: Boolean(app && app.isPackaged && !selfRepoDirOverride),
      mode: appMode,
      preloadPath: resolvePreloadPath(),
      lastError,
      activeRuns: runsState.runs,
      runsCount: runsState.count,
      waitingApproval: runsState.waitingApproval,
    };
  }

  async function waitForHealth(targetHost, targetPort) {
    const timeoutMs = Math.max(20, Number(healthTimeoutMs) || 8000);
    const deadline = Date.now() + timeoutMs;
    const pollStepMs = Math.min(120, Math.max(10, Math.floor(timeoutMs / 4)));
    while (Date.now() < deadline) {
      try {
        const res = await fetchFn(`http://${targetHost}:${targetPort}/api/health`, {
          headers: { 'x-quorum-token': authToken },
        });
        if (res && res.ok) return true;
      } catch (_) {}
      await new Promise((r) => setTimeout(r, pollStepMs));
    }
    return false;
  }

  function notifyStopped(payload = {}) {
    if (typeof onStopped !== 'function') return;
    try {
      onStopped({ ...buildStatus(), ...payload });
    } catch (_) {}
  }

  function scheduleCrashRestart(reason = '') {
    if (intentionalStop || restartTimer) return;
    const maxAttempts = Math.max(0, Number(maxCrashRestarts) || 0);
    crashCount += 1;
    const msg = String(reason || lastError || 'Quorum sidecar stopped');
    writeLog('warn', `${msg}, crashCount=${crashCount}`);
    if (crashCount <= maxAttempts) {
      notifyStopped({
        retrying: true,
        attempt: crashCount,
        maxAttempts,
        reason: msg,
      });
      const baseMs = Math.max(10, Number(retryBaseDelayMs) || 1000);
      const delayMs = Math.min(15000, baseMs * 2 ** (crashCount - 1));
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (intentionalStop) return;
        void start().then((st) => {
          if (intentionalStop) return;
          if (st?.running) {
            if (typeof onRestarted === 'function') {
              try { onRestarted(st); } catch (_) {}
            }
          } else if (!restartTimer) {
            scheduleCrashRestart(st?.error || lastError || 'Quorum restart failed');
          }
        });
      }, delayMs);
      if (typeof restartTimer.unref === 'function') restartTimer.unref();
    } else {
      writeLog('error', `Quorum sidecar exceeded max restarts (${maxAttempts}): ${msg}`);
      notifyStopped({
        retrying: false,
        attempt: crashCount,
        maxAttempts,
        reason: msg,
      });
    }
  }

  async function start() {
    if (child && ready && port > 0) return buildStatus();
    if (startPromise) return startPromise;

    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }

    intentionalStop = false;
    lastError = '';
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(aiCwd, { recursive: true });

    const serverPath = resolveServerPath();
    if (!fs.existsSync(serverPath)) {
      lastError = `Quorum server entry not found: ${serverPath}`;
      writeLog('error', lastError);
      return { ...buildStatus(), ok: false, error: lastError };
    }

    startPromise = new Promise((resolve) => {
      let settled = false;
      let stdoutBuf = '';
      const env = buildSpawnEnv();

      let proc;
      try {
        proc = spawnFn(execPath, [serverPath], {
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: false,
          windowsHide: true,
          env,
        });
      } catch (err) {
        lastError = err?.message || String(err);
        writeLog('error', `spawn failed: ${lastError}`);
        startPromise = null;
        settled = true;
        resolve({ ...buildStatus(), ok: false, error: lastError });
        return;
      }

      child = proc;
      ready = false;
      port = 0;

      const finish = (ok, errMsg = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(bootTimeout);
        if (errMsg) lastError = errMsg;
        startPromise = null;
        resolve(ok ? buildStatus() : { ...buildStatus(), ok: false, error: lastError || 'Quorum failed to start' });
      };

      const killOrphanProc = () => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore already exited
        }
        const sigKillTimer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore already exited
          }
        }, 1500);
        if (typeof sigKillTimer.unref === 'function') sigKillTimer.unref();
        proc.once?.('exit', () => clearTimeout(sigKillTimer));
        if (child === proc) {
          child = null;
          ready = false;
          port = 0;
        }
      };

      const effectiveBootMs = Math.max(30, Number(bootTimeoutMs) || 15000);
      const bootTimeout = setTimeout(() => {
        if (!settled) {
          const msg = `Quorum sidecar startup timeout (${Math.round(effectiveBootMs / 1000)}s)`;
          writeLog('error', msg);
          killOrphanProc();
          finish(false, msg);
        }
      }, effectiveBootMs);
      if (typeof bootTimeout.unref === 'function') bootTimeout.unref();

      const onStdoutChunk = (chunk) => {
        stdoutBuf += String(chunk || '');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          const idx = line.indexOf('READY_JSON ');
          if (idx >= 0) {
            const jsonText = line.slice(idx + 'READY_JSON '.length).trim();
            try {
              const info = JSON.parse(jsonText);
              const parsedPort = Number(info?.port || 0);
              const parsedHost = String(info?.host || '127.0.0.1').trim() || '127.0.0.1';
              if (parsedPort > 0) {
                port = parsedPort;
                host = parsedHost;
                Promise.resolve(waitForHealth(parsedHost, parsedPort)).then((healthy) => {
                  if (child !== proc) return;
                  if (healthy) {
                    ready = true;
                    crashCount = 0;
                    savePreferredPort(port);
                    startPollTimer();
                    writeLog('info', `sidecar listening on http://${host}:${port}`);
                    void syncProjects(pendingSyncList, { categories: pendingSyncCategories }).catch(() => {});
                    finish(true);
                  } else {
                    killOrphanProc();
                    finish(false, 'Quorum health check timed out');
                  }
                });
              }
            } catch (err) {
              writeLog('warn', `bad READY_JSON: ${err?.message || err}`);
            }
          }
        }
      };

      proc.stdout?.on('data', onStdoutChunk);
      proc.stderr?.on('data', (chunk) => {
        const text = String(chunk || '').trim();
        if (text) writeLog('warn', text.slice(0, 500));
      });

      proc.once('error', (err) => {
        if (child === proc) {
          child = null;
          ready = false;
          port = 0;
        }
        stopPollTimer();
        const msg = err?.message || String(err);
        writeLog('error', `process error: ${msg}`);
        finish(false, msg);
      });

      proc.once('exit', (code, signal) => {
        const wasCurrent = child === proc;
        if (wasCurrent) {
          child = null;
          ready = false;
          port = 0;
          lastSwitchedPath = '';
          lastSyncSig = '';
          inFlightSwitch = null;
        }
        stopPollTimer();
        emitRuns({ count: 0, waitingApproval: false, runs: [] });

        if (!settled) {
          const msg = `Quorum exited prematurely (code=${code}, signal=${signal})`;
          writeLog('error', msg);
          finish(false, msg);
        }

        if (!intentionalStop && wasCurrent) {
          scheduleCrashRestart(`unexpected exit (code=${code}, signal=${signal})`);
        }
      });
    });

    return startPromise;
  }

  async function stopGraceful(timeoutMs = 3500) {
    intentionalStop = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    lastSyncSig = '';
    startPromise = null;
    inFlightSwitch = null;
    stopPollTimer();

    const proc = child;
    if (!proc) {
      ready = false;
      port = 0;
      emitRuns({ count: 0, waitingApproval: false, runs: [] });
      return { ok: true, stopped: false };
    }

    await new Promise(/** @param {(v?: void) => void} resolve */ (resolve) => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };
      proc.once('exit', cleanup);
      const killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch (_) {}
        cleanup();
      }, Math.max(200, Number(timeoutMs || 3500)));
      if (typeof killTimer.unref === 'function') killTimer.unref();
      try {
        proc.kill('SIGTERM');
      } catch (_) {
        cleanup();
      }
    });

    child = null;
    ready = false;
    port = 0;
    lastSwitchedPath = '';
    lastSyncSig = '';
    startPromise = null;
    inFlightSwitch = null;
    emitRuns({ count: 0, waitingApproval: false, runs: [] });
    return { ok: true, stopped: true };
  }

  function forceKillSync() {
    intentionalStop = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    stopPollTimer();
    const proc = child;
    child = null;
    ready = false;
    port = 0;
    lastSwitchedPath = '';
    lastSyncSig = '';
    startPromise = null;
    inFlightSwitch = null;
    if (proc) {
      try { proc.kill('SIGKILL'); } catch (_) {}
    }
  }

  async function restart() {
    await stopGraceful(3500);
    crashCount = 0;
    return start();
  }

  async function applySelfUpdate({ preMergeSha = '', repoPath = '' } = {}) {
    if (isSelfDevReadOnly()) {
      return {
        ok: false,
        restarted: false,
        rolledBack: false,
        statusCode: 403,
        error: 'Самообновление отключено в режиме selfDevReadOnly',
      };
    }

    const selfRepoDir = resolveSelfRepoDir();
    const selfGitRoot = findGitRootUpwards(selfRepoDir);
    const reqRepoPath = String(repoPath || '').trim();
    if (reqRepoPath) {
      const realReq = safeRealPath(reqRepoPath);
      const realSelfRepo = safeRealPath(selfRepoDir);
      const realSelfGit = safeRealPath(selfGitRoot);
      const matchesSelf =
        (realSelfRepo && realReq === realSelfRepo) ||
        (realSelfGit && realReq === realSelfGit);
      if (!matchesSelf) {
        return {
          ok: false,
          restarted: false,
          rolledBack: false,
          statusCode: 403,
          error: 'Недопустимый repoPath: самообновление разрешено только для репозитория Quorum',
        };
      }
    }

    const res = await restart();
    if (res && res.running) {
      try {
        if (typeof onRestarted === 'function') onRestarted(res);
      } catch (_) {}
      return { ok: true, restarted: true, rolledBack: false, status: res };
    }

    const cleanSha = String(preMergeSha || '').trim();
    if (/^[0-9a-f]{7,40}$/i.test(cleanSha)) {
      const gitRoot = selfGitRoot;
      if (gitRoot) {
        try {
          writeLog('warn', `self-update restart failed; rolling back ${gitRoot} to ${cleanSha}`);
          await runGit(['-C', gitRoot, 'reset', '--hard', cleanSha], 10000);
          const recovery = await start();
          if (recovery?.running) {
            try {
              if (typeof onRestarted === 'function') onRestarted(recovery);
            } catch (_) {}
          }
          return {
            ok: false,
            restarted: Boolean(recovery?.running),
            rolledBack: true,
            rolledBackTo: cleanSha,
            error: res?.error || lastError || 'Quorum restart failed after self-update',
            status: recovery,
          };
        } catch (rollbackErr) {
          const msg = rollbackErr?.message || String(rollbackErr);
          writeLog('error', `self-update rollback failed: ${msg}`);
        }
      }
    }

    return {
      ok: false,
      restarted: false,
      rolledBack: false,
      error: res?.error || lastError || 'Quorum restart failed',
      status: res,
    };
  }

  async function abortRun(opts = {}) {
    if (!ready || !port) return { ok: true, aborted: false };
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), 2500) : null;
    try {
      const payload = {
        all: opts.all !== false && !opts.runId && !opts.sessionId && !opts.labId,
        ...(opts.runId ? { runId: String(opts.runId) } : {}),
        ...(opts.sessionId ? { sessionId: String(opts.sessionId) } : {}),
        ...(opts.labId ? { labId: String(opts.labId) } : {}),
      };
      const res = await fetchFn(`http://${host}:${port}/api/abort`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-quorum-token': authToken,
        },
        body: JSON.stringify(payload),
        ...(ac ? { signal: ac.signal } : {}),
      });
      const data = res && res.ok ? await res.json().catch(() => ({})) : {};
      if (Array.isArray(data?.activeRuns)) {
        emitRuns({
          count: data.activeRuns.length,
          waitingApproval: false,
          runs: data.activeRuns,
        });
      }
      return { ok: Boolean(res?.ok), ...data };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function setMode(mode) {
    appMode = mode === 'self' ? 'self' : (mode === 'incubator' ? 'incubator' : 'projects');
    if (appMode !== 'projects') {
      lastSwitchedPath = '';
      inFlightSwitch = null;
    }
    return { ok: true, mode: appMode };
  }

  function getMode() {
    return appMode;
  }

  async function switchProject(opts = {}) {
    if (appMode !== 'projects' && !opts?.force) {
      return { ok: true, skipped: true, reason: appMode === 'self' ? 'self_mode' : 'incubator_mode' };
    }
    const rawPath = String(opts?.repoPath || opts?.path || '').trim();
    if (!rawPath || !ready || !port) {
      return { ok: false, skipped: true };
    }
    const normPath = path.resolve(rawPath);
    if (!opts?.force && inFlightSwitch && inFlightSwitch.path === normPath) {
      return inFlightSwitch.promise;
    }
    if (!opts?.force && lastSwitchedPath === normPath) {
      return { ok: true, skipped: true, reason: 'already_active' };
    }

    if (inFlightSwitch && inFlightSwitch.controller) {
      try { inFlightSwitch.controller.abort(); } catch (_) {}
    }

    const mySeq = ++switchSeq;
    const controller = new AbortController();
    const reqPromise = (async () => {
      try {
        const payload = {
          repoPath: rawPath,
          ...(opts?.name ? { name: String(opts.name).trim() } : {}),
        };
        const res = await fetchFn(`http://${host}:${port}/api/projects/open`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-quorum-token': authToken,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const data = res && typeof res.json === 'function' ? await res.json().catch(() => ({})) : {};
        if (mySeq !== switchSeq) {
          return { ok: true, skipped: true, reason: 'superseded', data };
        }
        if (res?.ok) {
          lastSwitchedPath = normPath;
          return {
            ok: true,
            status: Number(res?.status || 0),
            data,
          };
        }
        lastSwitchedPath = '';
        const errMsg = data?.error || `HTTP ${res?.status || 0}`;
        writeLog('warn', `switchProject(${normPath}) failed: ${errMsg}`);
        return {
          ok: false,
          status: Number(res?.status || 0),
          data,
          error: errMsg,
        };
      } catch (err) {
        if (mySeq !== switchSeq || err?.name === 'AbortError') {
          return { ok: true, skipped: true, reason: 'superseded' };
        }
        lastSwitchedPath = '';
        const errMsg = err?.message || String(err);
        writeLog('warn', `switchProject(${normPath}) error: ${errMsg}`);
        return { ok: false, error: errMsg };
      } finally {
        if (inFlightSwitch && inFlightSwitch.promise === reqPromise) {
          inFlightSwitch = null;
        }
      }
    })();

    inFlightSwitch = { path: normPath, promise: reqPromise, controller };
    return reqPromise;
  }

  function normalizeSyncProjectsList(rawList) {
    const src = Array.isArray(rawList)
      ? rawList
      : (typeof getEditorProjects === 'function' ? getEditorProjects() : []);
    if (!Array.isArray(src)) return [];
    const out = [];
    for (const p of src) {
      if (!p || typeof p !== 'object') continue;
      const pPath = String(p.repoPath || p.path || p.rootPath || '').trim();
      if (!pPath) continue;
      const rawCat = p.category !== undefined ? p.category : p.cat;
      const cat = rawCat !== undefined && rawCat !== null && String(rawCat).trim() ? String(rawCat).trim() : null;
      out.push({
        id: p.id !== undefined && p.id !== null ? String(p.id) : null,
        name: String(p.name || path.basename(pPath)).trim(),
        path: pPath,
        repoPath: pPath,
        accent: p.accent ?? null,
        cat,
        favorite: Boolean(p.favorite),
      });
    }
    return out;
  }

  function normalizeStringArray(rawArr, getter, max = 64) {
    const src = Array.isArray(rawArr)
      ? rawArr
      : (typeof getter === 'function' ? getter() : []);
    if (!Array.isArray(src)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of src) {
      const clean = String(raw || '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= max) break;
    }
    return out;
  }

  function normalizeSyncCategoriesList(rawCategories) {
    return normalizeStringArray(rawCategories, getEditorCategories, 64);
  }

  function normalizeAccordionsMap(rawAcc) {
    const src = rawAcc && typeof rawAcc === 'object' && !Array.isArray(rawAcc)
      ? rawAcc
      : (typeof getEditorAccordions === 'function' ? getEditorAccordions() : null);
    if (!src || typeof src !== 'object' || Array.isArray(src)) return {};
    const out = {};
    for (const [k, v] of Object.entries(src)) {
      const key = String(k || '').trim();
      if (!key) continue;
      out[key] = Boolean(v);
    }
    return out;
  }

  async function syncProjects(
    rawList = null,
    { force = false, categories: rawCategories = null, sectionOrder: rawSectionOrder = null, accordions: rawAccordions = null, favOrder: rawFavOrder = null } = {}
  ) {
    let projInput = rawList;
    let catInput = rawCategories;
    let secInput = rawSectionOrder;
    let accInput = rawAccordions;
    let favInput = rawFavOrder;
    if (rawList && !Array.isArray(rawList) && typeof rawList === 'object') {
      if (Array.isArray(rawList.projects)) projInput = rawList.projects;
      if (catInput === null && Array.isArray(rawList.categories)) catInput = rawList.categories;
      if (secInput === null && Array.isArray(rawList.sectionOrder)) secInput = rawList.sectionOrder;
      if (accInput === null && rawList.accordions && typeof rawList.accordions === 'object') accInput = rawList.accordions;
      if (favInput === null && Array.isArray(rawList.favOrder)) favInput = rawList.favOrder;
    }
    const list = normalizeSyncProjectsList(projInput);
    const categories = normalizeSyncCategoriesList(catInput);
    const sectionOrder = normalizeStringArray(secInput, getEditorSectionOrder, 64);
    const accordions = normalizeAccordionsMap(accInput);
    const favOrder = normalizeStringArray(favInput, getEditorFavOrder, 128);
    pendingSyncList = list;
    pendingSyncCategories = categories;
    const accSig = Object.keys(accordions).sort().map((k) => `${k}:${accordions[k] ? '1' : '0'}`).join(',');
    const sig = `${categories.join('|')}##${sectionOrder.join('|')}##${accSig}##${favOrder.join('|')}##${list.map((p) => `${p.id || ''}|${p.path}|${p.name}|${p.accent || ''}|${p.cat || ''}|${p.favorite ? '1' : '0'}`).join('\n')}`;
    if (!ready || !port) {
      return { ok: true, deferred: true, count: list.length, categoriesCount: categories.length };
    }
    if (!force && sig === lastSyncSig) {
      return { ok: true, skipped: true, count: list.length, categoriesCount: categories.length };
    }
    try {
      const url = `http://${host}:${port}/api/projects/sync`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-quorum-token': authToken,
        },
        body: JSON.stringify({ projects: list, categories, sectionOrder, accordions, favOrder }),
      });
      const data = res && typeof res.json === 'function' ? await res.json().catch(() => ({})) : {};
      if (!res?.ok || data?.ok === false) {
        return { ok: false, error: String(data?.error || `HTTP ${res?.status || 0}`) };
      }
      lastSyncSig = sig;
      pendingSyncList = null;
      pendingSyncCategories = null;
      try {
        if (typeof onProjectsSynced === 'function') onProjectsSynced(data);
      } catch (_) {}
      return { ok: true, ...data };
    } catch (err) {
      const errMsg = err?.message || String(err);
      writeLog('warn', `syncProjects error: ${errMsg}`);
      return { ok: false, error: errMsg };
    }
  }

  function scheduleProjectsSync(rawList = null, delayMs = 250, rawCategories = null) {
    pendingSyncList = Array.isArray(rawList) ? rawList : null;
    pendingSyncCategories = Array.isArray(rawCategories) ? rawCategories : null;
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    syncTimer = setTimeout(() => {
      syncTimer = null;
      void syncProjects(pendingSyncList, { force: true, categories: pendingSyncCategories }).catch(() => {});
    }, Math.max(20, Number(delayMs) || 250));
    if (typeof syncTimer.unref === 'function') syncTimer.unref();
  }

  async function apiRequest(method, apiPath, opts = {}) {
    const cleanMethod = String(method || 'GET').trim().toUpperCase();
    const cleanPath = String(apiPath || '').trim();
    if (!cleanPath.startsWith('/api/') || cleanPath.includes('..') || /[\0\r\n]/.test(cleanPath)) {
      return { ok: false, status: 400, data: null, error: 'Некорректный API-путь Quorum' };
    }
    if (!ready || !port) {
      if (opts.ensureStarted === false) {
        return { ok: false, status: 503, data: null, error: 'Quorum не запущен' };
      }
      const st = await start();
      if (!st || !st.running || !port) {
        return { ok: false, status: 503, data: null, error: st?.error || lastError || 'Quorum не запущен' };
      }
    }
    const url = new URL(`http://${host}:${port}${cleanPath}`);
    if (opts.query && typeof opts.query === 'object') {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== null && v !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }
    const headers = { 'x-quorum-token': authToken };
    let bodyStr;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }
    const timeoutMs = Math.max(500, Math.min(120000, Number(opts.timeoutMs) || 25000));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetchFn(url.toString(), {
        method: cleanMethod,
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
        signal: ctrl.signal,
      });
      const data = res && typeof res.json === 'function' ? await res.json().catch(() => ({})) : {};
      const ok = Boolean(res?.ok);
      return {
        ok,
        status: Number(res?.status || 0),
        data,
        error: ok ? '' : String(data?.error || `HTTP ${res?.status || 0}`),
      };
    } catch (err) {
      const msg = err?.name === 'AbortError'
        ? `Таймаут запроса Quorum (${timeoutMs} мс)`
        : (err?.message || String(err));
      return { ok: false, status: 0, data: null, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    start,
    stop: stopGraceful,
    stopGraceful,
    forceKillSync,
    restart,
    applySelfUpdate,
    apiRequest,
    abortRun,
    switchProject,
    syncProjects,
    scheduleProjectsSync,
    setMode,
    getMode,
    refreshHealthRuns,
    reportRuns: (report) => emitRuns(report || {}),
    getStatus: () => buildStatus(),
    hasActiveRuns: () => runsState.count > 0,
    getActiveRunsCount: () => runsState.count,
  };
}

module.exports = { createQuorumService };
