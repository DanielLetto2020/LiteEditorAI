// IPC-модуль управления встроенным сервисом и мостом окна Quorum.
'use strict';

const fs = require('fs');
const path = require('path');

function resolveRealWithFallback(targetPath) {
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) {
    return fs.realpathSync(resolved);
  }
  const parts = [];
  let cur = resolved;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  const realParent = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return parts.length ? path.join(realParent, ...parts) : realParent;
}

function isInsideRoot(targetPath, rootPath) {
  return targetPath === rootPath || targetPath.startsWith(rootPath + path.sep);
}

function resolveOpenFileTarget(info, activeProject, allowedRoots = []) {
  const rawRoots = [...(Array.isArray(allowedRoots) ? allowedRoots : []), activeProject?.path]
    .map((r) => String(r || '').trim())
    .filter(Boolean);
  const normalizedRoots = [...new Set(rawRoots.map((r) => resolveRealWithFallback(r)))];

  const isWithinAllowedRoots = (targetRealPath) => {
    if (!normalizedRoots.length) return false;
    return normalizedRoots.some((root) => isInsideRoot(targetRealPath, root));
  };

  const directAbs = String(info.absPath || info.filePath || '').trim();
  if (directAbs) {
    const realCandidate = resolveRealWithFallback(directAbs);
    if (!isWithinAllowedRoots(realCandidate)) {
      return { ok: false, error: 'Path escapes allowed project boundaries' };
    }
    return { ok: true, path: realCandidate };
  }
  const relOrPath = String(info.relPath || info.path || '').trim();
  if (!relOrPath) {
    return { ok: false, error: 'Missing file path' };
  }
  if (path.isAbsolute(relOrPath) && !info.relPath) {
    const realCandidate = resolveRealWithFallback(relOrPath);
    if (!isWithinAllowedRoots(realCandidate)) {
      return { ok: false, error: 'Path escapes allowed project boundaries' };
    }
    return { ok: true, path: realCandidate };
  }
  const baseRaw = String(info.worktreePath || info.repoPath || activeProject?.path || '').trim();
  if (!baseRaw) {
    if (path.isAbsolute(relOrPath)) {
      const realCandidate = resolveRealWithFallback(relOrPath);
      if (!isWithinAllowedRoots(realCandidate)) {
        return { ok: false, error: 'Path escapes allowed project boundaries' };
      }
      return { ok: true, path: realCandidate };
    }
    return { ok: false, error: 'Missing base directory for relative path' };
  }
  const resolvedBase = path.resolve(baseRaw);
  const realBase = resolveRealWithFallback(resolvedBase);
  const candidate = path.resolve(realBase, relOrPath);
  if (!isInsideRoot(candidate, realBase)) {
    return { ok: false, error: 'Path escapes project boundary' };
  }
  const realCandidate = resolveRealWithFallback(candidate);
  if (!isInsideRoot(realCandidate, realBase)) {
    return { ok: false, error: 'Resolved path escapes project boundary' };
  }
  if (normalizedRoots.length > 0 && !isWithinAllowedRoots(realCandidate)) {
    return { ok: false, error: 'Resolved path escapes allowed project boundaries' };
  }
  return { ok: true, path: realCandidate };
}

/**
 * Регистрирует IPC-каналы quorum:* в main-процессе LiteEditor.
 * @param {object} deps
 * @param {any} deps.ipcMain
 * @param {any} deps.quorumService
 * @param {(url: string) => void} deps.openExternalQuiet
 * @param {() => any} [deps.openFilesWindow]
 * @param {(payload: any) => void} [deps.routeOpenInViewer]
 * @param {() => any} [deps.getMainWindow]
 * @param {() => any} [deps.getQuorumWindow]
 * @param {() => any} [deps.getActiveProject]
 * @param {() => any[]} [deps.getEditorProjects]
 * @param {any} [deps.Notification]
 */
function registerQuorumIpc({
  ipcMain,
  quorumService,
  openExternalQuiet,
  openFilesWindow = null,
  routeOpenInViewer = null,
  getMainWindow = null,
  getQuorumWindow = null,
  getActiveProject = null,
  getEditorProjects = null,
  Notification = null,
}) {
  ipcMain.handle('quorum:start', () => quorumService.start());
  ipcMain.handle('quorum:stop', () => quorumService.stopGraceful());
  ipcMain.handle('quorum:restart', () => quorumService.restart());
  ipcMain.handle('quorum:applySelfUpdate', (_e, payload = {}) => quorumService.applySelfUpdate(payload || {}));
  ipcMain.handle('quorum:status', () => quorumService.getStatus());
  ipcMain.handle('quorum:abort', (_e, opts) => quorumService.abortRun(opts || {}));
  ipcMain.handle('quorum:switchProject', (_e, /** @type {any} */ opts = {}) => quorumService.switchProject(opts || {}));
  ipcMain.handle('quorum:syncProjects', (_e, payload) => {
    if (Array.isArray(payload)) {
      return quorumService.syncProjects?.(payload, { force: true }) || { ok: false, error: 'syncProjects unavailable' };
    }
    if (payload && typeof payload === 'object') {
      const projects = Array.isArray(payload.projects) ? payload.projects : null;
      const categories = Array.isArray(payload.categories) ? payload.categories : null;
      const sectionOrder = Array.isArray(payload.sectionOrder) ? payload.sectionOrder : null;
      const accordions = payload.accordions && typeof payload.accordions === 'object' ? payload.accordions : null;
      const favOrder = Array.isArray(payload.favOrder) ? payload.favOrder : null;
      return (
        quorumService.syncProjects?.(projects, { force: true, categories, sectionOrder, accordions, favOrder }) ||
        { ok: false, error: 'syncProjects unavailable' }
      );
    }
    return quorumService.syncProjects?.(null, { force: true }) || { ok: false, error: 'syncProjects unavailable' };
  });
  ipcMain.handle('quorum:setMode', (_e, mode) => quorumService.setMode(mode));

  ipcMain.handle('quorum:openExternal', (_e, /** @type {any} */ payload = {}) => {
    const clean = String(payload?.url || '').trim();
    if (!/^https?:\/\//i.test(clean)) {
      return { ok: false, error: 'Unsupported URL scheme' };
    }
    openExternalQuiet(clean);
    return { ok: true };
  });

  ipcMain.handle('quorum:openFile', (_e, /** @type {any} */ info = {}) => {
    if (!info || typeof info !== 'object') {
      return { ok: false, error: 'Invalid file payload' };
    }
    const ap = typeof getActiveProject === 'function' ? getActiveProject() : null;
    const editorProjects = typeof getEditorProjects === 'function' ? getEditorProjects() : [];
    const qStatus = typeof quorumService?.getStatus === 'function' ? quorumService.getStatus() : {};
    const allowedRoots = [
      ap?.path,
      ...(Array.isArray(editorProjects) ? editorProjects.map((p) => p?.path || p?.repoPath) : []),
      qStatus?.dataDir,
      qStatus?.selfRepoDir,
    ].filter(Boolean);
    const resolved = resolveOpenFileTarget(info, ap, allowedRoots);
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }
    if (typeof openFilesWindow === 'function') {
      openFilesWindow();
    }
    if (typeof routeOpenInViewer === 'function') {
      routeOpenInViewer({
        path: resolved.path,
        ...(info.line !== undefined && info.line !== null && info.line !== '' && Number.isFinite(Number(info.line))
          ? { line: Number(info.line) }
          : {}),
        ...(info.col !== undefined && info.col !== null && info.col !== '' && Number.isFinite(Number(info.col))
          ? { col: Number(info.col) }
          : {}),
      });
    }
    return { ok: true, path: resolved.path };
  });

  ipcMain.handle('quorum:notify', (_e, /** @type {any} */ payload = {}) => {
    const title = String(payload?.title || 'Quorum').trim().slice(0, 120) || 'Quorum';
    const body = String(payload?.body || '').trim().slice(0, 400);
    if (!Notification || (typeof Notification.isSupported === 'function' && !Notification.isSupported())) {
      return { ok: false, unsupported: true };
    }
    try {
      const n = new Notification({ title, body, silent: false });
      n.on('click', () => {
        const qw = typeof getQuorumWindow === 'function' ? getQuorumWindow() : null;
        const mw = typeof getMainWindow === 'function' ? getMainWindow() : null;
        const target = (qw && !qw.isDestroyed() ? qw : null) || (mw && !mw.isDestroyed() ? mw : null);
        if (target) {
          if (target.isMinimized?.()) target.restore();
          target.show?.();
          target.focus?.();
        }
      });
      n.show();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.on('quorum:runsReport', (_e, report) => {
    quorumService.reportRuns(report || {});
  });
}

module.exports = { registerQuorumIpc };
