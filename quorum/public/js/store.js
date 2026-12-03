function safeGetLs(key, fallback = null) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function safeSetLs(key, val) {
  try {
    localStorage.setItem(key, String(val));
  } catch {
    // ignore storage errors
  }
}

function loadGroupOverrides() {
  try {
    const raw = safeGetLs('quorum-group-overrides', '');
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (k) out[k] = Boolean(v);
      }
      return out;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

export function createAppStore() {
  const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
  const savedTab = safeGetLs('quorum-v3-tab', 'sessions');
  const initialTab = ['sessions', 'board', 'memory'].includes(savedTab) ? savedTab : 'sessions';
  const savedRailView = safeGetLs('quorum-rail-view', 'projects');
  const state = {
    embeddedMode: params.get('embed') === '1',
    techDetails: safeGetLs('quorum-tech-details', '0') === '1',
    railCollapsed: safeGetLs('quorum-rail-collapsed', '0') === '1',
    railView: savedRailView === 'sessions' ? 'sessions' : 'projects',
    inspectorCollapsed: safeGetLs('quorum-lab-side-collapsed', '0') === '1',
    sideTab: safeGetLs('quorum-lab-side-tab', 'inspector') === 'chat' ? 'chat' : 'inspector',
    activeTab: initialTab,

    projects: [],
    projectGroups: [],
    sectionOrder: [],
    accordions: {},
    favOrder: [],
    groupOverrides: loadGroupOverrides(),
    workspaceRoots: [],
    activeProjectId: safeGetLs('quorum-v3-active-project', '') || '',
    projectSearch: '',

    sessions: [],
    allSessions: [],
    activeSessionId: '',
    activeSession: null,
    sessionSearch: '',
    selectedNodeId: '',

    boardCards: [],
    boardSearch: '',
    showRejectedCards: false,

    memory: null,
    memorySearch: '',

    departments: [],
    defaultDepartmentId: '',
    departmentTemplates: [],
    talent: null,
    providersCatalog: null,
    teamSubTab: 'departments',
    selectedDepartmentId: '',

    chairmanModel: '',
    teamModel: '',
    activeRuns: [],
    pendingDeleteAction: null,
  };

  function persist(key, lsKey) {
    safeSetLs(lsKey, state[key] ? '1' : '0');
  }

  return {
    state,
    setActiveTab(tab) {
      const next = ['sessions', 'board', 'memory'].includes(tab) ? tab : 'sessions';
      state.activeTab = next;
      safeSetLs('quorum-v3-tab', next);
    },
    setActiveProjectId(pid) {
      state.activeProjectId = String(pid || '').trim();
      safeSetLs('quorum-v3-active-project', state.activeProjectId);
    },
    setRailView(view) {
      const next = view === 'sessions' ? 'sessions' : 'projects';
      state.railView = next;
      safeSetLs('quorum-rail-view', next);
    },
    toggleRailCollapsed() {
      state.railCollapsed = !state.railCollapsed;
      persist('railCollapsed', 'quorum-rail-collapsed');
    },
    setGroupCollapsed(groupKey, collapsed) {
      const key = String(groupKey || '');
      if (!key) return;
      state.groupOverrides = { ...(state.groupOverrides || {}), [key]: Boolean(collapsed) };
      safeSetLs('quorum-group-overrides', JSON.stringify(state.groupOverrides));
    },
    toggleInspectorCollapsed() {
      state.inspectorCollapsed = !state.inspectorCollapsed;
      persist('inspectorCollapsed', 'quorum-lab-side-collapsed');
    },
    setSideTab(tab) {
      state.sideTab = tab === 'chat' ? 'chat' : 'inspector';
      safeSetLs('quorum-lab-side-tab', state.sideTab);
    },
    setTechDetails(enabled) {
      state.techDetails = Boolean(enabled);
      persist('techDetails', 'quorum-tech-details');
      if (typeof document !== 'undefined') {
        document.body?.classList.toggle('show-tech-details', state.techDetails);
      }
    },
  };
}
