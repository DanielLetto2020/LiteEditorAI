// Модуль окна Quorum: встроенный sidecar-сервер + <webview partition="persist:lite-quorum"> + мост темы и проекта.
import { showConfirm, toast } from '../ui.js';
import { t } from '../i18n.js';

const lite = window.lite;

function readThemePayload(settings) {
  const cs = getComputedStyle(document.documentElement);
  const v = (name) => String(cs.getPropertyValue(name) || '').trim();
  const baseKey = String(settings?.look?.base || '').toLowerCase();
  const scheme = baseKey.includes('light') ? 'light' : 'dark';
  return {
    scheme,
    bg: v('--bg'),
    canvasBg: v('--bg-deep') || v('--bg'),
    panel: v('--panel'),
    surface: v('--surface') || v('--panel'),
    raised: v('--raised'),
    bgInput: v('--bg-input') || v('--bg'),
    border: v('--border'),
    borderStrong: v('--border-strong') || v('--border'),
    text: v('--text'),
    text2: v('--text2'),
    textDim: v('--text-dim'),
    accent: v('--accent'),
    accentSoft: v('--accent-soft'),
    warn: v('--warn'),
    ok: v('--green'),
    danger: v('--red'),
  };
}

export function initQuorum(host) {
  const pane = document.getElementById('quorum-pane');
  const webviewHost = document.getElementById('quorum-webview-host');
  const fallbackEl = document.getElementById('quorum-fallback');
  const projLbl = document.getElementById('quorum-proj-lbl');
  const statusChip = document.getElementById('quorum-status-chip');
  const reloadBtn = document.getElementById('quorum-reload');
  const restartBtn = document.getElementById('quorum-restart');

  let webview = null;
  let webviewReady = false;
  let webviewCrashed = false;
  let starting = false;
  let lastSentProjectPath = '';
  let activeRunsCount = 0;
  let waitingApproval = false;
  let appMode = 'projects';
  /** @type {{ path: string, name: string } | null} */
  let pendingSwitch = null;
  /** @type {any[]} */
  const pendingDrafts = [];

  function readActiveProject() {
    if (typeof host.activeProject === 'function') return host.activeProject();
    if (typeof host.getActiveProject === 'function') return host.getActiveProject();
    return null;
  }

  function updateStatusChip(text, cls = '', { hidden = false } = {}) {
    if (!statusChip) return;
    statusChip.textContent = text;
    statusChip.className = 'quorum-status-chip' + (cls ? ' ' + cls : '') + (hidden ? ' hidden' : '');
  }

  function normalizeAppMode(mode) {
    if (mode === 'self') return 'self';
    if (mode === 'incubator') return 'incubator';
    return 'projects';
  }

  function updateProjectLabel(proj) {
    if (!projLbl) return;
    if (appMode === 'self') {
      projLbl.textContent = `· 🧬 ${t('Саморазвитие Quorum')}`;
      return;
    }
    if (appMode === 'incubator') {
      projLbl.textContent = `· 💡 ${t('Инкубатор идей')}`;
      return;
    }
    projLbl.textContent = proj?.name ? `· ${proj.name}` : '';
  }

  function showFallback(errMsg) {
    if (!fallbackEl) return;
    fallbackEl.classList.remove('hidden');
    fallbackEl.innerHTML = '';
    const title = document.createElement('strong');
    title.textContent = t('Не удалось запустить Quorum');
    const msg = document.createElement('div');
    msg.className = 'quorum-fallback-msg';
    msg.textContent = String(errMsg || t('Проверьте журнал ошибок и попробуйте перезапустить сервер.'));
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn primary';
    btn.textContent = t('Повторить запуск');
    btn.onclick = () => { void restartServer(); };
    fallbackEl.appendChild(title);
    fallbackEl.appendChild(msg);
    fallbackEl.appendChild(btn);
  }

  function hideFallback() {
    if (!fallbackEl) return;
    fallbackEl.classList.add('hidden');
    fallbackEl.innerHTML = '';
  }

  function sendToWebview(channel, payload) {
    if (!webview || !webviewReady) return;
    try {
      webview.send(channel, payload);
    } catch (_) {}
  }

  function applyTheme() {
    sendToWebview('quorum:theme', readThemePayload(host.settings));
  }

  function syncProjectTarget(targetPath, targetName = '', { force = false, explicit = false, projLabel = null } = {}) {
    if (appMode !== 'projects') {
      updateProjectLabel(null);
      return;
    }
    if (projLabel !== null) updateProjectLabel(projLabel);
    if (!targetPath) {
      lastSentProjectPath = '';
      return;
    }
    if (!explicit) return;
    if (!force && lastSentProjectPath === targetPath) return;
    lastSentProjectPath = targetPath;
    void Promise.resolve(lite.quorum?.switchProject?.({ path: targetPath, name: targetName || '', force }))
      .then((res) => {
        if (!res || res.ok === false) {
          if (lastSentProjectPath === targetPath) lastSentProjectPath = '';
          if (res?.error) toast(String(res.error));
          return;
        }
        if (webviewReady && appMode === 'projects') {
          sendToWebview('quorum:switchProject', { path: targetPath, name: targetName || '', synced: true, explicit: true });
        }
      })
      .catch((err) => {
        if (lastSentProjectPath === targetPath) lastSentProjectPath = '';
        if (err?.message) toast(String(err.message));
      });
  }

  function flushDrafts() {
    if (!webviewReady || !pendingDrafts.length) return;
    while (pendingDrafts.length) {
      const d = pendingDrafts.shift();
      sendToWebview('quorum:draft', d);
    }
  }

  function mountWebview(status, { forceReload = false } = {}) {
    if (!webviewHost || !status?.authUrl) return;
    hideFallback();
    if (webview) {
      if (webview.getAttribute('src') !== status.authUrl) {
        webviewReady = false;
        webviewCrashed = false;
        webview.setAttribute('src', status.authUrl);
      } else if (webviewCrashed || forceReload) {
        webviewReady = false;
        webviewCrashed = false;
        try {
          if (typeof webview.loadURL === 'function') webview.loadURL(status.authUrl);
          else webview.reload();
        } catch (_) {}
      }
      return;
    }

    const wv = /** @type {any} */ (document.createElement('webview'));
    wv.setAttribute('partition', 'persist:lite-quorum');
    wv.setAttribute('src', status.authUrl);

    wv.addEventListener('dom-ready', () => {
      webviewReady = true;
      applyTheme();
      updateStatusChip('', '', { hidden: true });
    });

    wv.addEventListener('did-fail-load', (ev) => {
      if (ev && ev.isMainFrame === false) return;
      if (ev && ev.errorCode === -3) return; // ERR_ABORTED on redirect/reload
      webviewReady = false;
      updateStatusChip(t('Ошибка загрузки'), 'err');
      showFallback(ev?.errorDescription || t('Страница Quorum не отвечает'));
    });

    wv.addEventListener('render-process-gone', () => {
      webviewReady = false;
      webviewCrashed = true;
      updateStatusChip(t('Сбой процесса'), 'err');
      showFallback(t('Процесс отображения Quorum завершился неожиданно.'));
    });

    wv.addEventListener('ipc-message', (ev) => {
      const channel = ev?.channel || '';
      const payload = Array.isArray(ev?.args) ? (ev.args[0] || {}) : {};
      if (channel === 'quorum:ready') {
        webviewReady = true;
        webviewCrashed = false;
        appMode = pendingSwitch ? 'projects' : normalizeAppMode(payload?.mode);
        applyTheme();
        updateStatusChip('', '', { hidden: true });
        Promise.resolve(lite.quorum?.setMode?.(appMode))
          .then(() => {
            if (appMode !== 'projects') {
              updateProjectLabel(null);
            } else if (pendingSwitch) {
              const sw = pendingSwitch;
              pendingSwitch = null;
              syncProjectTarget(sw.path, sw.name, {
                force: true,
                explicit: true,
                projLabel: { name: sw.name || sw.path },
              });
            }
          })
          .catch(() => {});
        flushDrafts();
        return;
      }
      if (channel === 'quorum:openFile') {
        lite.quorum?.openFile?.(payload).catch(() => {});
        return;
      }
      if (channel === 'quorum:activity') {
        try { lite.screensaver?.activity?.(); } catch (_) {}
        return;
      }
      if (channel === 'quorum:copy' && payload.text) {
        navigator.clipboard?.writeText?.(String(payload.text)).catch(() => {});
        return;
      }
      if (channel === 'quorum:repoChanged') {
        if (payload?.isSelf === true) {
          appMode = 'self';
          lite.quorum?.setMode?.('self').catch(() => {});
          updateProjectLabel(null);
          return;
        }
        if (payload?.isIncubator === true) {
          appMode = 'incubator';
          lite.quorum?.setMode?.('incubator').catch(() => {});
          updateProjectLabel(null);
          return;
        }
        if (appMode !== 'projects') {
          appMode = 'projects';
          lite.quorum?.setMode?.('projects').catch(() => {});
        }
        const nextRepoPath = String(payload?.repoPath || '').trim();
        if (nextRepoPath) lastSentProjectPath = nextRepoPath;
        const label = String(payload?.name || nextRepoPath || '').trim();
        if (label) updateProjectLabel({ name: label });
        return;
      }
      if (channel === 'quorum:runsChanged') {
        activeRunsCount = Number(payload.count || 0);
        waitingApproval = Boolean(payload.waitingApproval);
        lite.quorum?.reportRuns?.({
          count: activeRunsCount,
          waitingApproval,
          runs: Array.isArray(payload.runs) ? payload.runs : [],
        });
        return;
      }
      if (channel === 'quorum:applySelfUpdate') {
        webviewReady = false;
        updateStatusChip(t('Перезапуск…'));
        lite.quorum?.applySelfUpdate?.(payload || {})
          .then((res) => {
            if (res?.rolledBack) {
              updateStatusChip(t('Откат'), 'err');
              toast(t('Перезапуск Quorum не удался — выполнен откат к {0}', String(res.rolledBackTo || '').slice(0, 7)));
            } else if (!res?.ok) {
              updateStatusChip(t('Ошибка'), 'err');
              toast(res?.error || t('Не удалось перезапустить Quorum после обновления'));
            } else {
              toast(t('Quorum перезапущен с обновлённым кодом'));
            }
          })
          .catch((err) => {
            updateStatusChip(t('Ошибка'), 'err');
            toast(err?.message || t('Ошибка применения обновления Quorum'));
          });
      }
    });

    webviewHost.innerHTML = '';
    webviewHost.appendChild(wv);
    webview = wv;
  }

  async function ensureStarted() {
    if (starting) return;
    starting = true;
    updateStatusChip(t('Запуск…'));
    hideFallback();
    try {
      const res = await lite.quorum.start();
      if (!res || res.ok === false || !res.running) {
        updateStatusChip(t('Ошибка'), 'err');
        showFallback(res?.error || res?.lastError || t('Сервер Quorum не запустился'));
        return;
      }
      activeRunsCount = Number(res.runsCount || 0);
      waitingApproval = Boolean(res.waitingApproval);
      if (res.mode === 'self' || res.mode === 'incubator') appMode = res.mode;
      mountWebview(res, { forceReload: !webviewReady });
    } catch (err) {
      updateStatusChip(t('Ошибка'), 'err');
      showFallback(err?.message || String(err));
    } finally {
      starting = false;
    }
  }

  async function restartServer() {
    if (starting) return;
    starting = true;
    webviewReady = false;
    lastSentProjectPath = '';
    updateStatusChip(t('Перезапуск…'));
    hideFallback();
    try {
      await lite.quorum?.setMode?.(appMode).catch(() => {});
      const res = await lite.quorum.restart();
      if (!res || res.ok === false || !res.running) {
        updateStatusChip(t('Ошибка'), 'err');
        showFallback(res?.error || res?.lastError || t('Не удалось перезапустить Quorum'));
        return;
      }
      activeRunsCount = 0;
      waitingApproval = false;
      mountWebview(res, { forceReload: true });
      toast(t('Сервер Quorum перезапущен'));
    } catch (err) {
      updateStatusChip(t('Ошибка'), 'err');
      showFallback(err?.message || String(err));
    } finally {
      starting = false;
    }
  }

  reloadBtn?.addEventListener('click', () => {
    if (webview && typeof webview.reload === 'function') {
      webviewReady = false;
      webview.reload();
    } else {
      void ensureStarted();
    }
  });
  restartBtn?.addEventListener('click', () => { void restartServer(); });

  try {
    lite.quorum?.onRunsChanged?.((st) => {
      activeRunsCount = Number(st?.count || 0);
      waitingApproval = Boolean(st?.waitingApproval);
    });
    lite.quorum?.onRestarted?.((st) => {
      if (st?.running && st?.authUrl) {
        webviewReady = false;
        lastSentProjectPath = '';
        mountWebview(st, { forceReload: true });
      }
    });
    lite.quorum?.onStopped?.((st) => {
      webviewReady = false;
      if (st?.retrying) {
        updateStatusChip(t('Перезапуск…'));
      } else {
        updateStatusChip(t('Ошибка'), 'err');
        showFallback(st?.reason || st?.error || st?.lastError || t('Сервер Quorum не запустился'));
      }
    });
    lite.quorum?.onProjectsSynced?.((payload) => {
      sendToWebview('quorum:projectsList', payload || {});
    });
  } catch (_) {}

  function setOpen(open) {
    if (!pane) return;
    pane.classList.toggle('hidden', !open);
    if (!open) return;
    if (!lastSentProjectPath) updateProjectLabel(readActiveProject());
    if (!webview) {
      void ensureStarted();
    }
  }

  function handleArg(arg) {
    if (!arg || typeof arg !== 'object') return;
    if (arg.path) {
      const targetPath = String(arg.path);
      const targetName = String(arg.name || '');
      if (appMode !== 'projects') {
        appMode = 'projects';
        Promise.resolve(lite.quorum?.setMode?.('projects')).catch(() => {});
      }
      if (!webviewReady) {
        pendingSwitch = { path: targetPath, name: targetName };
      } else {
        pendingSwitch = null;
        syncProjectTarget(targetPath, targetName, {
          force: true,
          explicit: true,
          projLabel: { name: targetName || targetPath },
        });
      }
    }
    if (arg.draft) {
      const payload = { text: String(arg.draft) };
      if (webviewReady) sendToWebview('quorum:draft', payload);
      else pendingDrafts.push(payload);
    }
  }

  async function confirmClose(proceed) {
    let liveCount = activeRunsCount;
    try {
      const st = await lite.quorum.status();
      liveCount = Math.max(liveCount, Number(st?.runsCount || 0));
    } catch (_) {}
    if (liveCount <= 0) {
      proceed();
      return;
    }
    showConfirm(
      'В Quorum выполняются задачи',
      'Активные сессии Quorum сейчас работают. Можно закрыть это окно (сервер Quorum продолжит работу в фоне) или остановить все задачи и остановить сервер.',
      'Закрыть окно (задачи продолжат идти)',
      () => proceed(),
      'Остановить задачи и остановить сервер',
      async () => {
        try {
          await lite.quorum.abort({ all: true });
          await lite.quorum.stop();
        } catch (_) {}
        proceed();
      }
    );
  }

  return {
    setOpen,
    applyTheme,
    handleArg,
    confirmClose,
  };
}
