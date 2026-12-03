const inFlightByKey = new Map();

async function req(url, options = {}) {
  const { timeoutMs = 30000, abortKey = '', signal: externalSignal, ...fetchOpts } = options;
  if (abortKey && inFlightByKey.has(abortKey)) {
    inFlightByKey.get(abortKey).abort();
    inFlightByKey.delete(abortKey);
  }

  const controller = new AbortController();
  if (abortKey) {
    inFlightByKey.set(abortKey, controller);
  }

  let onExternalAbort = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let timedOut = false;
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : null;
  try {
    const res = await fetch(url, {
      ...fetchOpts,
      headers: { 'Content-Type': 'application/json', ...(fetchOpts.headers || {}) },
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  } catch (err) {
    if (timedOut) {
      const tErr = new Error('Превышено время ожидания ответа');
      tErr.name = 'TimeoutError';
      tErr.isTimeout = true;
      throw tErr;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    if (abortKey && inFlightByKey.get(abortKey) === controller) {
      inFlightByKey.delete(abortKey);
    }
  }
}

export const api = {
  getHealth: () => req('/api/health', { timeoutMs: 8000 }),
  getSystemResources: () => req('/api/system/resources', { timeoutMs: 5000, abortKey: 'sys_res' }),
  getProjects: () => req('/api/projects'),
  saveWorkspaceRoots: (workspaceRoots) =>
    req('/api/settings/workspace-roots', { method: 'PUT', body: JSON.stringify({ workspaceRoots }) }),
  getState: () => req('/api/state', { abortKey: 'state' }),
  openProject: (payload) =>
    req('/api/projects/open', { abortKey: 'project_open', method: 'POST', body: JSON.stringify(payload) }),
  createProject: (payload) => req('/api/projects/create', { method: 'POST', body: JSON.stringify(payload) }),
  promoteIncubator: (payload) => req('/api/incubator/promote', { method: 'POST', body: JSON.stringify(payload || {}), timeoutMs: 60000 }),
  updateProject: (projectId, patch) =>
    req(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  abort: (payload = {}) => req('/api/abort', { method: 'POST', body: JSON.stringify(payload || {}) }),

  // Talent Pool & Evolution
  updateTalentSettings: (patch) =>
    req('/api/talent/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  hireTalent: (payload) =>
    req('/api/talent/hire', { method: 'POST', body: JSON.stringify(payload) }),
  updateTalent: (employeeId, patch) =>
    req(`/api/talent/${encodeURIComponent(employeeId)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  applyTalentPreset: (presetId) =>
    req('/api/talent/preset', { method: 'POST', body: JSON.stringify({ presetId }) }),
  exportTalent: () => req('/api/talent/export'),
  importTalent: (snapshot) =>
    req('/api/talent/import', { method: 'POST', body: JSON.stringify({ snapshot }) }),
  decideHireProposal: (proposalId, decision) =>
    req(`/api/talent/proposals/${encodeURIComponent(proposalId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    }),
  finalizeTempTalent: (employeeId, action = 'keep') =>
    req(`/api/talent/${encodeURIComponent(employeeId)}/finalize`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  retireTalent: (employeeId, reason = '') =>
    req(`/api/talent/${encodeURIComponent(employeeId)}/retire`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  // Worktrees & Rolling Backups
  listWorktrees: (projectId) => req(`/api/projects/${encodeURIComponent(projectId)}/worktrees`),
  pruneWorktree: (projectId, worktreePath) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/worktrees/prune`, {
      method: 'POST',
      body: JSON.stringify({ worktreePath }),
    }),
  listBackups: () => req('/api/backups'),
  createBackup: (label = 'manual') =>
    req('/api/backups', { method: 'POST', body: JSON.stringify({ label }) }),
  restoreBackup: (backupId) =>
    req(`/api/backups/${encodeURIComponent(backupId)}/restore`, { method: 'POST', body: '{}' }),

  // Departments API
  createDepartment: (payload) =>
    req('/api/departments', { method: 'POST', body: JSON.stringify(payload) }),
  updateDepartment: (deptId, patch) =>
    req(`/api/departments/${encodeURIComponent(deptId)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  cloneDepartment: (deptId, payload = {}) =>
    req(`/api/departments/${encodeURIComponent(deptId)}/clone`, { method: 'POST', body: JSON.stringify(payload) }),
  deleteDepartment: (deptId) =>
    req(`/api/departments/${encodeURIComponent(deptId)}`, { method: 'DELETE' }),
  hireDepartmentMember: (deptId, payload) =>
    req(`/api/departments/${encodeURIComponent(deptId)}/members/hire`, { method: 'POST', body: JSON.stringify(payload) }),

  // AI Providers Catalog
  getProviders: () => req('/api/providers'),

  // Project Files Explorer & Code Viewer
  getFilesTree: (relPath = '', maxDepth = 4, projectId = '') => {
    const qs = new URLSearchParams();
    if (relPath) qs.set('path', relPath);
    if (maxDepth) qs.set('depth', String(maxDepth));
    if (projectId) qs.set('projectId', String(projectId));
    const tail = qs.toString() ? `?${qs.toString()}` : '';
    return req(`/api/files/tree${tail}`, { abortKey: 'files-tree' });
  },
  readProjectFile: (filePath, projectId = '') => {
    const qs = new URLSearchParams({ path: String(filePath || '') });
    if (projectId) qs.set('projectId', String(projectId));
    return req(`/api/files/read?${qs.toString()}`, { abortKey: 'files-read' });
  },
  writeProjectFile: (filePath, content, projectId = '') =>
    req('/api/files/write', {
      method: 'PUT',
      body: JSON.stringify({ path: filePath, content, ...(projectId ? { projectId } : {}) }),
    }),
  mkdirProject: (dirPath, projectId = '') =>
    req('/api/files/mkdir', {
      method: 'POST',
      body: JSON.stringify({ path: dirPath, ...(projectId ? { projectId } : {}) }),
    }),
  moveProjectFile: (fromPath, toPath, projectId = '') =>
    req('/api/files/move', {
      method: 'POST',
      body: JSON.stringify({ from: fromPath, to: toPath, ...(projectId ? { projectId } : {}) }),
    }),
  deleteProjectFile: (targetPath, projectId = '') => {
    const qs = new URLSearchParams({ path: String(targetPath || '') });
    if (projectId) qs.set('projectId', String(projectId));
    return req(`/api/files/delete?${qs.toString()}`, { method: 'DELETE' });
  },
  uploadProjectFiles: (dirPath, files, projectId = '') =>
    req('/api/files/upload', {
      method: 'POST',
      body: JSON.stringify({ dir: dirPath || '', files, ...(projectId ? { projectId } : {}) }),
    }),
  openProjectExplorer: (targetPath = '', projectId = '') =>
    req('/api/files/open-explorer', {
      method: 'POST',
      body: JSON.stringify({ path: targetPath || '', ...(projectId ? { projectId } : {}) }),
    }),
  getFileRawUrl: (filePath, download = false, projectId = '') => {
    const qs = new URLSearchParams({ path: String(filePath || '') });
    if (download) qs.set('download', '1');
    if (projectId) qs.set('projectId', String(projectId));
    return `/api/files/raw?${qs.toString()}`;
  },

  // Unified v3 Sessions (/api/sessions*)
  listSessions: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.projectId) qs.set('projectId', params.projectId);
    if (params.contextMode) qs.set('contextMode', params.contextMode);
    const tail = qs.toString() ? `?${qs.toString()}` : '';
    return req(`/api/sessions${tail}`, { abortKey: 'sessions_list' });
  },
  createSessionV3: (payload = {}) => req('/api/sessions', { method: 'POST', body: JSON.stringify(payload) }),
  getSessionV3: (sessionId, opts = {}) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      abortKey: opts.abortKey !== undefined ? opts.abortKey : 'session_detail',
    }),
  updateSessionV3: (sessionId, patch = {}) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteSessionV3: (sessionId) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),
  selectSessionV3: (sessionId) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/select`, { abortKey: 'session_select', method: 'POST', body: '{}' }),
  runSession: (sessionId, payload = {}) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/run`, { method: 'POST', body: JSON.stringify(payload) }),
  pauseSession: (sessionId, mode = 'soft') =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/pause`, { method: 'POST', body: JSON.stringify({ mode }) }),
  stopSession: (sessionId) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST', body: '{}' }),
  sendSessionDirective: (sessionId, text) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/directive`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
  concludeSession: (sessionId) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/conclude`, { method: 'POST', body: '{}' }),
  addSessionNode: (sessionId, payload = {}) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/nodes`, { method: 'POST', body: JSON.stringify(payload) }),
  updateSessionNode: (sessionId, nodeId, patch = {}) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  crossoverSessionNodes: (sessionId, payload = {}) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/crossover`, { method: 'POST', body: JSON.stringify(payload) }),
  updateSessionMemory: (sessionId, patch = {}) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/memory`, { method: 'PATCH', body: JSON.stringify(patch) }),
  exportSession: (sessionId, payload = {}) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/export`, { method: 'POST', body: JSON.stringify(payload) }),
  getSessionFile: (sessionId, filePath) =>
    req(`/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(filePath)}`),
  adoptSessionToIncubator: (payload = {}) =>
    req('/api/incubator/adopt-session', { method: 'POST', body: JSON.stringify(payload), timeoutMs: 60000 }),

  // Board v2
  listBoardCards: (projectId, column = '') => {
    const tail = column ? `?column=${encodeURIComponent(column)}` : '';
    return req(`/api/projects/${encodeURIComponent(projectId)}/board${tail}`, { abortKey: 'board_list' });
  },
  addBoardCard: (projectId, payload = {}) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/board`, { method: 'POST', body: JSON.stringify(payload) }),
  updateBoardCard: (projectId, cardId, patch = {}) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/board/${encodeURIComponent(cardId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteBoardCard: (projectId, cardId) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/board/${encodeURIComponent(cardId)}`, { method: 'DELETE' }),
  launchBoardCard: (projectId, cardId, payload = {}) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/board/${encodeURIComponent(cardId)}/launch`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  acceptBoardCard: (projectId, cardId, payload = {}) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/board/${encodeURIComponent(cardId)}/accept`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 120000,
    }),
  rejectBoardCard: (projectId, cardId, payload = {}) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/board/${encodeURIComponent(cardId)}/reject`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Memory v2 (4 shelves)
  getMemory: (projectId) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/memory`, { abortKey: 'memory_get' }),
  rescanMemory: (projectId) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/memory/rescan`, { method: 'POST', body: '{}' }),
  patchMemory: (projectId, patch = {}) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/memory/patch`, {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  syncMemoryAgents: (projectId) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/memory/sync-agents`, { method: 'POST', body: '{}' }),
  promoteMemoryFromSession: (projectId, payload = {}) =>
    req(`/api/projects/${encodeURIComponent(projectId)}/memory/promote-from-session`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
