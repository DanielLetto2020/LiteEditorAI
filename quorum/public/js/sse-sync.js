import { matchesProjectSession } from './utils.js';

function mergeActiveRuns(prevRuns = [], d = {}) {
  if (Array.isArray(d.activeRuns)) {
    return d.activeRuns;
  }
  const list = Array.isArray(prevRuns) ? [...prevRuns] : [];
  const candidate = d.activeRun && typeof d.activeRun === 'object' ? d.activeRun : d;
  const lid = candidate?.labId || d?.labId || '';
  if (!lid) return list;
  const idx = list.findIndex((r) => r?.labId === lid);
  if (candidate?.running) {
    if (idx >= 0) list[idx] = candidate;
    else list.push(candidate);
  } else if (idx >= 0) {
    list.splice(idx, 1);
  }
  return list;
}

function mergeSessionSummary(prev, incoming) {
  if (!incoming) return null;
  if (!prev || prev.id !== incoming.id) return incoming;
  if (Array.isArray(incoming.nodes)) {
    return !Array.isArray(incoming.feed) && Array.isArray(prev.feed)
      ? { ...incoming, feed: prev.feed }
      : incoming;
  }
  return {
    ...prev,
    ...incoming,
    nodes: prev.nodes,
    ...(Array.isArray(prev.feed) && !Array.isArray(incoming.feed) ? { feed: prev.feed } : {}),
  };
}

function syncSessionsState(state, d = {}, ui = null) {
  const activeProj = (state.projects || []).find((p) => p?.id === state.activeProjectId) || { id: state.activeProjectId };
  let activeSessionNeedsRefresh = false;
  if (Array.isArray(d?.labs)) {
    state.allSessions = d.labs;
    state.sessions = d.labs.filter((s) => matchesProjectSession(s, activeProj));
    if (state.activeSessionId) {
      const prev = state.activeSession;
      const match = d.labs.find((s) => s.id === state.activeSessionId) || null;
      if (
        match &&
        prev &&
        prev.id === match.id &&
        Array.isArray(prev.nodes) &&
        !Array.isArray(match.nodes) &&
        prev.updatedAt &&
        match.updatedAt &&
        prev.updatedAt !== match.updatedAt &&
        d?.lab?.id !== state.activeSessionId
      ) {
        activeSessionNeedsRefresh = true;
      }
      state.activeSession = mergeSessionSummary(prev, match);
    }
  }
  if (d?.deletedLabId) {
    state.allSessions = (state.allSessions || []).filter((s) => s.id !== d.deletedLabId);
    state.sessions = (state.sessions || []).filter((s) => s.id !== d.deletedLabId);
    ui?.viewportBySessionId?.delete?.(d.deletedLabId);
    ui?.collapsedBySessionId?.delete?.(d.deletedLabId);
    if (state.activeSessionId === d.deletedLabId) {
      state.activeSession = null;
      state.activeSessionId = '';
      activeSessionNeedsRefresh = false;
    }
  }
  if (d?.lab?.id) {
    const idxAll = (state.allSessions || []).findIndex((s) => s.id === d.lab.id);
    if (idxAll >= 0) state.allSessions[idxAll] = d.lab;
    else state.allSessions = [d.lab, ...(state.allSessions || [])];

    if (matchesProjectSession(d.lab, activeProj)) {
      const idxProj = (state.sessions || []).findIndex((s) => s.id === d.lab.id);
      if (idxProj >= 0) state.sessions[idxProj] = d.lab;
      else state.sessions = [d.lab, ...(state.sessions || [])];
    } else {
      state.sessions = (state.sessions || []).filter((s) => s.id !== d.lab.id);
    }
    if (d.lab.id === state.activeSessionId) {
      state.activeSession = mergeSessionSummary(state.activeSession, d.lab);
      activeSessionNeedsRefresh = false;
    }
  }
  return { activeSessionNeedsRefresh };
}

export function applySseEvent({ state, ui, callbacks = {}, labContainerEl = null }, type, d = {}) {
  const {
    applyProjectLayoutState,
    renderRail,
    renderHeader,
    renderTabCounters,
    renderBoardTab,
    renderMemoryTab,
    renderActiveView,
    renderCanvasTab,
    renderAllTeamContainers,
    refreshState,
    loadSessionDetail,
    shellBridge,
    getShellBridge,
    updateLabLiveWidgets,
  } = callbacks;
  const activeShellBridge = (typeof getShellBridge === 'function' ? getShellBridge() : null) || shellBridge || null;

  if (type === 'ping') return;

  if (type === 'init') {
    const isReconnect = Boolean(ui?.hasReceivedSseInit);
    if (ui && typeof ui === 'object') ui.hasReceivedSseInit = true;
    if (Array.isArray(d?.projects)) {
      state.projects = d.projects;
      applyProjectLayoutState?.(d);
    }
    if (Array.isArray(d?.departments)) {
      state.departments = d.departments;
      state.defaultDepartmentId = d.defaultDepartmentId || d.departments[0]?.id || state.defaultDepartmentId;
    }
    if (Array.isArray(d?.departmentTemplates)) {
      state.departmentTemplates = d.departmentTemplates;
    }
    if (d?.talent) state.talent = d.talent;
    if (Array.isArray(d?.activeRuns)) state.activeRuns = d.activeRuns;
    else if (d?.activeRun) state.activeRuns = d.activeRun.running ? [d.activeRun] : [];
    const { activeSessionNeedsRefresh } = Array.isArray(d?.labs)
      ? syncSessionsState(state, { labs: d.labs }, ui)
      : { activeSessionNeedsRefresh: false };
    activeShellBridge?.postRunsChanged?.(state.activeRuns || []);
    renderActiveView?.();
    renderAllTeamContainers?.();
    if (isReconnect) {
      Promise.resolve(refreshState?.({ full: true })).then(() => renderAllTeamContainers?.());
    } else if (activeSessionNeedsRefresh && state.activeSessionId) {
      loadSessionDetail?.(state.activeSessionId);
    }
    return;
  }

  if (type === 'projects_synced') {
    if (!Array.isArray(d?.projects)) {
      refreshState?.();
      return;
    }
    state.projects = d.projects;
    applyProjectLayoutState?.(d);
    renderRail?.();
    renderHeader?.();
    return;
  }

  if (type === 'project_updated') {
    const updatedProj = d?.project;
    if (!updatedProj?.id) {
      refreshState?.();
      return;
    }
    const idx = (state.projects || []).findIndex((p) => p.id === updatedProj.id);
    if (idx >= 0) state.projects[idx] = { ...state.projects[idx], ...updatedProj };
    else state.projects = [updatedProj, ...(state.projects || [])];
    renderRail?.();
    renderHeader?.();
    return;
  }

  if (type === 'board_updated') {
    if (!d?.projectId || d.projectId === state.activeProjectId) {
      state.boardCards = Array.isArray(d?.cards) ? d.cards : state.boardCards;
      renderTabCounters?.();
      if (state.activeTab === 'board') renderBoardTab?.();
    }
    return;
  }

  if (type === 'knowledge_updated') {
    if (!d?.projectId || d.projectId === state.activeProjectId) {
      state.memory = d?.knowledge || state.memory;
      renderTabCounters?.();
      if (state.activeTab === 'memory') renderMemoryTab?.();
    }
    return;
  }

  if (
    type === 'lab_updated' ||
    type === 'lab_node_updated' ||
    type === 'lab_paused' ||
    type === 'lab_concluded'
  ) {
    const { activeSessionNeedsRefresh } = syncSessionsState(state, d, ui);
    renderActiveView?.();
    if (activeSessionNeedsRefresh && state.activeSessionId) {
      loadSessionDetail?.(state.activeSessionId);
    }
    return;
  }

  if (type === 'workspace_roots_updated') {
    if (Array.isArray(d?.workspaceRoots)) state.workspaceRoots = d.workspaceRoots;
    return;
  }

  if (type === 'lab_summary_updated') {
    if (d?.labId && d.labId === state.activeSessionId && state.activeSession && d.summary) {
      state.activeSession = { ...state.activeSession, summary: d.summary };
      if (state.activeTab === 'sessions') renderCanvasTab?.();
    }
    return;
  }

  if (type === 'lab_feed') {
    if (d?.labId === state.activeSessionId && state.activeSession && d.entry) {
      state.activeSession.feed = [...(state.activeSession.feed || []), d.entry].slice(-120);
      if (state.activeTab === 'sessions') {
        const activeForCur = (state.activeRuns || []).find((r) => r?.labId === state.activeSessionId && r?.running) || null;
        const refreshed =
          typeof labContainerEl?.__refreshLabChatWindow === 'function'
            ? labContainerEl.__refreshLabChatWindow({
                lab: state.activeSession,
                chosenId: state.selectedNodeId || state.activeSession.activeNodeId || '',
                chatFilterNodeOnly: Boolean(ui?.chatFilterNodeOnly),
                activeRun: activeForCur,
              })
            : false;
        if (!refreshed) renderCanvasTab?.();
      }
    }
    return;
  }

  if (type === 'lab_progress' || type === 'stage_change') {
    if (!d) return;
    const activeId = state.activeSession?.id || state.activeSessionId || '';
    const prevActive = activeId ? (state.activeRuns || []).find((r) => r?.labId === activeId && r?.running) || null : null;
    const prevPausing = Boolean(prevActive?.pausing);
    const prevRunning = Boolean(prevActive?.running);

    state.activeRuns = mergeActiveRuns(state.activeRuns, d);
    activeShellBridge?.postRunsChanged?.(state.activeRuns);
    renderHeader?.();
    renderRail?.();

    const activeForCurrent = activeId
      ? (state.activeRuns || []).find((r) => r?.labId === activeId && r?.running) || null
      : null;
    updateLabLiveWidgets?.(labContainerEl, { lab: state.activeSession, activeRun: activeForCurrent });

    const nextPausing = Boolean(activeForCurrent?.pausing);
    const nextRunning = Boolean(activeForCurrent?.running);
    if ((prevPausing !== nextPausing || prevRunning !== nextRunning) && state.activeTab === 'sessions') {
      renderCanvasTab?.();
    }
    return;
  }

  if (type === 'departments_updated') {
    if (Array.isArray(d?.departments)) {
      state.departments = d.departments;
      if (d.defaultDepartmentId) state.defaultDepartmentId = d.defaultDepartmentId;
    }
    renderActiveView?.();
    renderAllTeamContainers?.();
    return;
  }

  if (type === 'talent_updated') {
    if (d?.talent) state.talent = d.talent;
    renderAllTeamContainers?.();
    if (state.activeTab === 'sessions') renderCanvasTab?.();
    return;
  }

  if (type === 'state_sync') {
    Promise.resolve(refreshState?.({ full: true })).then(() => renderAllTeamContainers?.());
  }
}

export function createSseSync({ state, ui, getLabContainer, ...callbacks } = {}) {
  const EVENT_TYPES = [
    'ping',
    'init',
    'projects_synced',
    'project_updated',
    'board_updated',
    'knowledge_updated',
    'lab_updated',
    'lab_node_updated',
    'lab_summary_updated',
    'lab_paused',
    'lab_concluded',
    'lab_feed',
    'lab_progress',
    'stage_change',
    'departments_updated',
    'talent_updated',
    'workspace_roots_updated',
    'state_sync',
  ];

  return function connectSse() {
    if (ui.sse) ui.sse.close();
    const es = new EventSource('/api/events');
    ui.sse = es;
    ui.lastSseEventAt = Date.now();
    for (const type of EVENT_TYPES) {
      es.addEventListener(type, (ev) => {
        ui.lastSseEventAt = Date.now();
        let d = null;
        try {
          d = JSON.parse(ev.data || '{}');
        } catch {
          return;
        }
        applySseEvent({ state, ui, callbacks, labContainerEl: getLabContainer?.() || null }, type, d);
      });
    }
  };
}
