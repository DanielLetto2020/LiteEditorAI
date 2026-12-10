import { api } from './js/api.js';
import { renderBoard } from './js/board.js';
import { createFileExplorerController } from './js/file-viewer.js';
import { renderLabSummaryModal, renderLabView, updateLabLiveWidgets } from './js/lab.js';
import { renderMemoryView } from './js/memory.js';
import { bindPanelResizer, restoreAllPanelWidths } from './js/panel-resizer.js';
import { renderProjectsRail } from './js/projects-rail.js';
import { createResourceMonitor } from './js/resource-monitor.js';
import { createSettingsModalController } from './js/settings-modal.js';
import { applyHostTheme, createShellBridge } from './js/shell-bridge.js';
import { createSseSync } from './js/sse-sync.js';
import { createAppStore } from './js/store.js';
import { renderTeamView } from './js/team.js';
import { copyText, esc, matchesProjectSession } from './js/utils.js';

const $ = (sel) => document.querySelector(sel);
const MAX_SSE_SILENCE_MS = 45000;
const MODAL_SELECTORS = [
  '#q-org-settings-modal', '#q-settings-modal', '#q-board-card-modal', '#q-reject-card-modal',
  '#q-new-project-modal', '#q-new-session-modal', '#q-lab-summary-modal', '#q-lab-file-modal',
  '#q-quick-dept-modal', '#q-dept-drawer-modal', '#q-files-modal', '#q-confirm-delete-modal',
];
const store = createAppStore();
const { state } = store;

const ui = {
  viewportBySessionId: new Map(), collapsedBySessionId: new Map(),
  deptPaletteOpen: false, hideDead: false, chatFilterNodeOnly: false,
  editingModelEmpId: null, hireFormOpen: false, editingDnaId: null, summaryLabId: '', newProjectPromote: false,
  sse: null, lastSseEventAt: 0, toastTimer: null, projectSwitchSeq: 0, sessionsRefreshSeq: 0,
  sessionDetailSeq: 0, boardRefreshSeq: 0, memoryRefreshSeq: 0, lastRunsPopSig: '',
  busyBoardCards: new Set(),
};

let fileExplorer = null;
let resourceMonitor = null;
let shellBridge = null;
let settingsModal = null;

function showToast(text) {
  const el = $('#q-toast');
  if (!el) return;
  el.textContent = String(text || '');
  el.classList.add('show');
  if (ui.toastTimer) clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => el.classList.remove('show'), 3400);
}

async function runAction(fn, okToast = '') {
  try {
    const res = await fn();
    if (okToast) showToast(okToast);
    return res;
  } catch (err) {
    if (err?.name !== 'AbortError' || err?.isTimeout) showToast(err?.message || String(err));
    return null;
  }
}

function getActiveProject() {
  return (
    state.projects.find((p) => p.id === state.activeProjectId) ||
    state.projects.find((p) => !p.isIncubator && !p.isSelf) ||
    state.projects[0] ||
    null
  );
}

function getProjectSessions(projectId = state.activeProjectId) {
  const proj = state.projects.find((p) => p.id === projectId) || { id: projectId };
  return (state.sessions || []).filter((s) => matchesProjectSession(s, proj));
}

function syncThemeToggleIcon() {
  const btn = $('#q-theme-toggle-btn');
  if (!btn) return;
  btn.textContent = document.documentElement.dataset.theme === 'light' ? '🌙' : '☀️';
}

function isModalVisible(sel) {
  const el = $(sel);
  return Boolean(el && !el.hidden);
}

function syncBodyModalScrollLock() {
  document.body?.classList.toggle('q-modal-open', MODAL_SELECTORS.some(isModalVisible));
}

function setModalHidden(sel, hidden) {
  const el = $(sel);
  if (el) el.hidden = Boolean(hidden);
  syncBodyModalScrollLock();
}

function openDeleteConfirmModal({
  title = '🗑️ Подтверждение удаления',
  targetLabel = '',
  desc1 = 'Вы действительно хотите удалить выбранный элемент?',
  desc2 = 'Это действие необратимо: данные и worktree будут удалены без возможности восстановления.',
  onConfirm,
}) {
  state.pendingDeleteAction = onConfirm || null;
  $('#q-confirm-del-title').textContent = title;
  $('#q-confirm-del-desc1').textContent = desc1;
  $('#q-confirm-del-desc2').textContent = desc2;
  $('#q-confirm-del-target1').textContent = targetLabel || 'Выбранный объект';
  $('#q-confirm-del-target2').textContent = targetLabel || 'Выбранный объект';
  $('#q-confirm-del-step1').hidden = false;
  $('#q-confirm-del-step2').hidden = true;
  setModalHidden('#q-confirm-delete-modal', false);
}

function closeDeleteConfirmModal() {
  state.pendingDeleteAction = null;
  setModalHidden('#q-confirm-delete-modal', true);
}

async function withFormLock(form, fn, okToast = '') {
  if (!form || form.dataset.submitting === '1') return;
  form.dataset.submitting = '1';
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  try {
    await runAction(fn, okToast);
  } finally {
    delete form.dataset.submitting;
    if (submitBtn) submitBtn.disabled = false;
  }
}

function renderRunsPop(pop, runningRuns, force = false) {
  if (!pop) return;
  const sig = runningRuns.map((r) => `${r.labId || ''}|${r.title || ''}|${r.stageLabel || ''}`).join('\n') || '__empty__';
  if (!force && (pop.hidden || sig === ui.lastRunsPopSig)) return;
  ui.lastRunsPopSig = sig;
  pop.innerHTML = runningRuns.length
    ? `<div class="q-runs-list">${runningRuns.map((r) => `<div class="q-runs-item"><div><strong>${esc(r.title || r.labId || 'Сессия')}</strong><div class="q-muted-sm">${esc(r.stageLabel || 'Выполняется...')}</div></div><button type="button" class="q-btn q-btn-xs q-btn-danger" data-abort-run="${esc(r.labId || '')}">Стоп</button></div>`).join('')}</div>`
    : '<div class="q-muted-sm" style="padding:8px;">Сейчас нет активных запусков ИИ.</div>';
  pop.querySelectorAll('[data-abort-run]').forEach((btn) => {
    btn.addEventListener('click', () => runAction(async () => {
      const sid = btn.getAttribute('data-abort-run');
      if (sid) await api.stopSession(sid); else await api.abort();
      await refreshSessionsList(state.activeProjectId);
    }, 'Запуск остановлен'));
  });
}

function renderHeader() {
  const proj = getActiveProject();
  if (!state.embeddedMode) {
    document.title = proj?.name ? `${proj.name} — Quorum` : 'Quorum · LiteEditor';
  }
  const badgeEl = $('#q-active-project-badge');
  if (badgeEl) {
    const icon = proj?.isIncubator ? '💡 ' : proj?.isSelf ? '🧬 ' : '';
    badgeEl.textContent = proj ? `${icon}${proj.name}` : 'Проект не выбран';
    badgeEl.title = proj?.repoPath ? `${proj.name} · ${proj.repoPath}` : proj?.name || '';
  }

  const branchEl = $('#q-active-branch-badge');
  if (branchEl) {
    const br = state.activeSession?.branchName || state.activeSession?.worktreeBranch || proj?.branchName || '';
    branchEl.hidden = !br;
    branchEl.textContent = br;
  }

  const promoteBtn = $('#q-promote-incubator-btn');
  if (promoteBtn) promoteBtn.hidden = !Boolean(proj?.isIncubator);

  const deptCntEl = $('#q-team-dept-count');
  if (deptCntEl) deptCntEl.textContent = String((state.departments || []).length);

  const activeRuns = Array.isArray(state.activeRuns) ? state.activeRuns : [];
  const runningRuns = activeRuns.filter((r) => r?.running);
  const dot = $('#q-status-dot');
  const statusText = $('#q-status-text');
  if (dot && statusText) {
    const isBusy = runningRuns.length > 0;
    dot.classList.toggle('busy', isBusy);
    dot.classList.toggle('ok', !isBusy);
    $('#q-status-pill')?.classList.toggle('is-busy', isBusy);
    statusText.textContent = isBusy ? `В работе: ${runningRuns.length}` : state.activeSession?.status === 'paused' ? 'На паузе' : 'Готов';
  }
  renderRunsPop($('#q-runs-pop'), runningRuns);
}

function renderTabCounters() {
  const projSessions = getProjectSessions(state.activeProjectId);
  const cards = state.boardCards || [];
  const memCount = Object.values(state.memory?.shelves || {}).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
  if ($('#q-tab-sessions-cnt')) $('#q-tab-sessions-cnt').textContent = String(projSessions.length);
  if ($('#q-tab-board-cnt')) $('#q-tab-board-cnt').textContent = String(cards.filter((c) => c.column !== 'rejected').length);
  if ($('#q-tab-memory-cnt')) $('#q-tab-memory-cnt').textContent = String(memCount);
}

function renderTabsVisibility() {
  document.querySelectorAll('[data-proj-tab]').forEach((btn) => {
    const active = btn.getAttribute('data-proj-tab') === state.activeTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  for (const tab of ['sessions', 'board', 'memory']) {
    const el = $(`#q-tab-${tab}`);
    if (el) el.hidden = state.activeTab !== tab;
  }
}

function syncProjectSessionsIntoAll(projectId, freshList = []) {
  const proj = state.projects.find((p) => p.id === projectId) || { id: projectId };
  if (!proj.id) return;
  const freshIds = new Set((freshList || []).map((s) => s.id));
  const preserved = (state.allSessions || []).filter((s) => !s || (!freshIds.has(s.id) && !matchesProjectSession(s, proj)));
  state.allSessions = [...freshList, ...preserved];
}

function confirmDeleteSession(sid, label = '') {
  const target = (state.sessions || []).find((x) => x.id === sid) || (state.allSessions || []).find((x) => x.id === sid);
  openDeleteConfirmModal({
    title: '🗑️ Удаление сессии',
    targetLabel: label || target?.title || sid,
    desc1: 'Удалить выбранную сессию из проекта?',
    onConfirm: async () => {
      await api.deleteSessionV3(sid);
      state.allSessions = (state.allSessions || []).filter((s) => s.id !== sid);
      ui.viewportBySessionId.delete(sid);
      ui.collapsedBySessionId.delete(sid);
      if (state.activeSessionId === sid) { state.activeSession = null; state.activeSessionId = ''; }
      showToast('Сессия удалена');
      await refreshSessionsList(state.activeProjectId);
    },
  });
}

function renderRail() {
  $('#q-workspace')?.classList.toggle('is-rail-collapsed', Boolean(state.railCollapsed));
  renderProjectsRail($('#q-projects-rail-body'), {
    projects: state.projects, projectGroups: state.projectGroups, sectionOrder: state.sectionOrder,
    accordions: state.accordions, favOrder: state.favOrder, groupOverrides: state.groupOverrides,
    railView: state.railView, activeProjectId: state.activeProjectId, activeRuns: state.activeRuns,
    sessions: state.sessions, allSessions: state.allSessions, activeProjectSessions: getProjectSessions(state.activeProjectId),
    activeSessionId: state.activeSessionId, sessionSearch: state.sessionSearch,
    searchText: state.projectSearch, collapsed: state.railCollapsed,
    onOpenProjectSessions: (pid) => {
      store.setRailView('sessions');
      if (pid === state.activeProjectId) renderRail();
      else switchProject(pid, { explicit: true });
    },
    onBackToProjects: () => { store.setRailView('projects'); renderRail(); },
    onSearchChange: (val) => { state.projectSearch = val; renderRail(); },
    onNewProject: () => openNewProjectModal({ promote: false }),
    onToggleCollapse: () => { store.toggleRailCollapsed(); renderRail(); },
    onToggleGroup: (groupKey, nextCollapsed) => { store.setGroupCollapsed(groupKey, nextCollapsed); renderRail(); },
    onSelectSession: (sid) => {
      if (state.activeTab !== 'sessions') { store.setActiveTab('sessions'); renderTabsVisibility(); }
      selectSession(sid);
    },
    onDeleteSession: (sid) => confirmDeleteSession(sid),
    onNewSession: () => openNewSessionModal(),
    onSessionSearchChange: (val) => { state.sessionSearch = val; renderRail(); },
  });
}

async function patchSessionField(sid, patch, toastText = '') {
  const res = await runAction(() => api.updateSessionV3(sid, patch), toastText);
  if (res?.session && state.activeSessionId === sid) {
    state.activeSession = res.session;
    renderCanvasTab();
  }
}

function renderCanvasTab() {
  const container = $('#q-view-lab');
  if (!container) return;
  const proj = getActiveProject();
  const sess = state.activeSession;
  const sessId = sess?.id || '';

  renderLabView(container, {
    labs: getProjectSessions(state.activeProjectId),
    lab: sess,
    departments: state.departments,
    talent: state.talent,
    chairmanModel: state.chairmanModel,
    teamModel: state.teamModel,
    projectDepartmentIds: proj?.departmentIds || [],
    projectName: proj?.name || '',
    isIncubatorMode: Boolean(proj?.isIncubator),
    sideCollapsed: state.inspectorCollapsed,
    deptPaletteOpen: ui.deptPaletteOpen,
    hideDead: ui.hideDead,
    chatFilterNodeOnly: ui.chatFilterNodeOnly,
    onToggleHideDead: () => { ui.hideDead = !ui.hideDead; renderCanvasTab(); },
    onToggleChatFilter: () => { ui.chatFilterNodeOnly = !ui.chatFilterNodeOnly; renderCanvasTab(); },
    activeRun: (state.activeRuns || []).find((r) => r.labId === sessId && r.running) || null,
    selectedNodeId: state.selectedNodeId,
    sideTab: state.sideTab,
    collapsedIds: sessId ? ui.collapsedBySessionId.get(sessId) || new Set() : new Set(),
    viewport: (sessId && ui.viewportBySessionId.get(sessId)) || { x: 16, y: 16, scale: 1 },
    onViewportChange: (vp) => { if (sessId && vp) ui.viewportBySessionId.set(sessId, vp); },
    onSelectLab: (sid) => selectSession(sid),
    onToggleSideCollapsed: () => { store.toggleInspectorCollapsed(); renderCanvasTab(); },
    onToggleDeptPalette: () => { ui.deptPaletteOpen = !ui.deptPaletteOpen; renderCanvasTab(); },
    onUpdateLabDepartments: (sid, departmentIds) => patchSessionField(sid, { departmentIds }),
    onOpenDeptDrawer: (deptId) => openDeptDrawerModal(deptId),
    onOpenQuickNewDept: () => openQuickDeptModal(),
    onOpenNewLabModal: () => openNewSessionModal(),
    onDeleteLab: (sid) => confirmDeleteSession(sid, sess?.title || sid),
    onRunCycles: (sid, payload = {}) => {
      const body = typeof payload === 'number' ? { cycles: payload } : (payload || {});
      return runAction(async () => { await api.runSession(sid, body); await loadSessionDetail(sid); }, '▶ Шаг запущен');
    },
    onResumeLab: (sid) => runAction(async () => { await api.runSession(sid, { resume: true }); await loadSessionDetail(sid); }),
    onPauseLab: (sid) => runAction(() => api.pauseSession(sid, 'soft'), 'Запрошена пауза после текущего шага'),
    onStopLab: (sid) => runAction(async () => { await api.stopSession(sid); await loadSessionDetail(sid); }),
    onConcludeLab: (sid) => runAction(async () => { const res = await api.concludeSession(sid); if (res?.session && state.activeSessionId === sid) { state.activeSession = res.session; renderCanvasTab(); } }, '✅ Сессия завершена'),
    onAddDirective: (sid, text) => runAction(async () => {
      const res = await api.sendSessionDirective(sid, text);
      if (res?.session && state.activeSessionId === sid) { state.activeSession = res.session; renderCanvasTab(); }
      return res || true;
    }),
    onSelectNode: (nid) => { state.selectedNodeId = nid; renderCanvasTab(); },
    onToggleCollapseNode: (nid) => {
      if (!sessId || !nid) return;
      const set = ui.collapsedBySessionId.get(sessId) || new Set();
      if (set.has(nid)) set.delete(nid);
      else set.add(nid);
      ui.collapsedBySessionId.set(sessId, set);
      renderCanvasTab();
    },
    onOpenSummaryModal: (sid) => openSummaryModal(sid),
    onChangeGoalMode: (sid, goalMode) => patchSessionField(sid, { goalMode }),
    onUpdateLabGoal: (sid, patch) => patchSessionField(sid, patch),
    onChangeComputeProfile: (sid, computeProfile) => patchSessionField(sid, { computeProfile }),
    onAdoptToIncubator: (sid) => runAction(async () => { await api.adoptSessionToIncubator({ sessionId: sid, mode: 'clone' }); await refreshState(); }, '💡 Сессия скопирована в Инкубатор'),
    onCrossoverNodes: (sid, parentIdA, parentIdB) => runAction(async () => {
      const body = typeof parentIdA === 'object' && parentIdA ? parentIdA : { parentIdA, parentIdB };
      const res = await api.crossoverSessionNodes(sid, body);
      if ((res?.session || res?.lab) && state.activeSessionId === sid) { state.activeSession = res.session || res.lab; renderCanvasTab(); }
    }),
    onSetSideTab: (tab) => { store.setSideTab(tab); renderCanvasTab(); },
    onRunNodeNow: (sid, nodeId) => runAction(async () => {
      await api.updateSessionNode(sid, nodeId, { status: 'queued', pinnedByUser: true, priority: 'high' });
      await api.runSession(sid, { cycles: 1 });
      await loadSessionDetail(sid);
    }, '▶ Узел запущен'),
    onDeepenNode: (sid, nodeId) => runAction(async () => {
      await api.addSessionNode(sid, { parentIds: [nodeId], title: 'Углублённая ветка' });
      await loadSessionDetail(sid);
    }),
    onAddChildNode: (sid, parentId, titleOrPayload) => runAction(async () => {
      const extra = typeof titleOrPayload === 'string' ? { title: titleOrPayload } : (titleOrPayload || {});
      await api.addSessionNode(sid, { parentIds: [parentId], ...extra });
      await loadSessionDetail(sid);
    }),
    onMarkNodeStatus: (sid, nodeId, status) => runAction(async () => {
      const res = await api.updateSessionNode(sid, nodeId, { status });
      if ((res?.session || res?.lab) && state.activeSessionId === sid) { state.activeSession = res.session || res.lab; renderCanvasTab(); }
    }),
    onToSwarm: (sid, nodeId, opts) => exportToFollowUpSession(sid, nodeId, opts),
    onOpenFile: (info) => openSessionFilePreview(sessId, info),
  });
}

function renderBoardTab() {
  const container = $('#q-view-board');
  const pid = state.activeProjectId;
  if (!container) return;
  renderBoard(container, {
    cards: state.boardCards,
    filterText: state.boardSearch,
    showRejected: state.showRejectedCards,
    busyCardIds: ui.busyBoardCards,
    onFilterChange: (val) => { state.boardSearch = val; renderBoardTab(); },
    onToggleRejected: () => { state.showRejectedCards = !state.showRejectedCards; renderBoardTab(); },
    onOpenModal: (card, col) => openBoardCardModal(col || card?.column || 'backlog', card),
    onMoveCard: (cardId, column) => runAction(async () => { const res = await api.updateBoardCard(pid, cardId, { column }); if (state.activeProjectId !== pid) return; state.boardCards = res.cards || state.boardCards; renderBoardTab(); renderTabCounters(); }),
    onTogglePin: (cardId) => runAction(async () => {
      const cur = state.boardCards.find((c) => c.id === cardId);
      const res = await api.updateBoardCard(pid, cardId, { pinned: !cur?.pinned });
      if (state.activeProjectId !== pid) return;
      state.boardCards = res.cards || state.boardCards;
      renderBoardTab();
    }),
    onDeleteCard: (cardId) => openDeleteConfirmModal({
      title: '🗑️ Удаление карточки',
      targetLabel: state.boardCards.find((c) => c.id === cardId)?.title || cardId,
      onConfirm: async () => {
        const res = await api.deleteBoardCard(pid, cardId);
        if (state.activeProjectId !== pid) return;
        state.boardCards = res.cards || state.boardCards;
        renderBoardTab();
        renderTabCounters();
      },
    }),
    onLaunchCard: (cardId) => {
      if (ui.busyBoardCards.has(cardId)) return;
      ui.busyBoardCards.add(cardId);
      return runAction(async () => {
        const res = await api.launchBoardCard(pid, cardId, {});
        if (state.activeProjectId !== pid) return;
        await Promise.all([refreshSessionsList(pid), refreshBoard(pid)]);
        if (state.activeProjectId !== pid) return;
        if (res?.session?.id) { store.setActiveTab('sessions'); renderTabsVisibility(); await selectSession(res.session.id); }
      }, '▶ Сессия создана по карточке Доски').finally(() => {
        ui.busyBoardCards.delete(cardId);
      });
    },
    onAcceptCard: (cardId) => {
      if (ui.busyBoardCards.has(cardId)) return;
      ui.busyBoardCards.add(cardId);
      return runAction(async () => {
        const res = await api.acceptBoardCard(pid, cardId, {});
        if (state.activeProjectId !== pid) return;
        if (res?.cards) { state.boardCards = res.cards; renderBoardTab(); }
        else await refreshBoard(pid);
        renderTabCounters();
      }, '✅ Принято в Готово').finally(() => {
        ui.busyBoardCards.delete(cardId);
      });
    },
    onRejectCard: (cardId) => { $('#q-reject-card-id').value = cardId; $('#q-reject-reason').value = ''; setModalHidden('#q-reject-card-modal', false); },
    onOpenSession: async (sid) => { store.setActiveTab('sessions'); renderTabsVisibility(); await selectSession(sid); },
  });
}

function renderMemoryTab() {
  const container = $('#q-view-memory');
  const pid = state.activeProjectId;
  if (!container) return;
  const applyMemory = (res, msg = '') => {
    if (state.activeProjectId !== pid) return;
    if (res?.memory || res?.knowledge) state.memory = res.memory || res.knowledge;
    renderMemoryTab();
    renderTabCounters();
    if (msg) showToast(msg);
  };
  renderMemoryView(container, {
    memory: state.memory,
    sessions: getProjectSessions(pid),
    searchText: state.memorySearch,
    onSearchChange: (val) => {
      state.memorySearch = val;
      renderMemoryTab();
    },
    onRescan: () => runAction(async () => applyMemory(await api.rescanMemory(pid), '🔄 Память проекта обновлена')),
    onSyncAgents: () => runAction(() => api.syncMemoryAgents(pid), '📄 AGENTS.md синхронизирован'),
    onPromoteFromSession: (sessionId) => runAction(async () => applyMemory(await api.promoteMemoryFromSession(pid, { sessionId }), '✨ Выводы перенесены в Память')),
    onAddItem: (patchKey, value) => runAction(async () => {
      const res = await api.patchMemory(pid, { [patchKey]: [value] });
      applyMemory(res);
      return res || true;
    }),
    onTogglePin: (idOrText, wasPinned) => runAction(async () => applyMemory(await api.patchMemory(pid, wasPinned ? { unpin: [idOrText] } : { pin: [idOrText] }))),
    onRemoveItem: (idOrText) => runAction(async () => applyMemory(await api.patchMemory(pid, { remove: [{ id: idOrText, text: idOrText }] }))),
  });
}

function renderTeamInto(containerEl, tabsEl = null, _onClose = null) {
  if (!containerEl) return;
  const mut = (fn, msg = '') => (...args) => runAction(async () => {
    await fn(...args);
    await refreshState();
  }, msg);
  renderTeamView(containerEl, {
    talent: state.talent,
    departments: state.departments,
    defaultDepartmentId: state.defaultDepartmentId,
    departmentTemplates: state.departmentTemplates,
    teamSubTab: state.teamSubTab,
    selectedDepartmentId: state.selectedDepartmentId || state.departments[0]?.id || '',
    editingModelEmpId: ui.editingModelEmpId,
    providersCatalog: state.providersCatalog,
    hireFormOpen: ui.hireFormOpen,
    editingDnaId: ui.editingDnaId,
    tabsContainer: tabsEl,
    onSelectTeamSubTab: (tab) => { state.teamSubTab = tab === 'roster' ? 'roster' : 'departments'; renderAllTeamContainers(); },
    onSelectDepartment: (deptId) => { state.selectedDepartmentId = deptId; renderAllTeamContainers(); },
    onCreateDepartment: (payload) => runAction(async () => {
      const res = await api.createDepartment(payload);
      if (res?.department?.id) state.selectedDepartmentId = res.department.id;
      await refreshState();
    }, '🏢 Отдел создан'),
    onCloneDepartment: mut(async (deptId, payload) => {
      const res = await api.cloneDepartment(deptId, payload);
      if (res?.department?.id) state.selectedDepartmentId = res.department.id;
    }, '📋 Отдел скопирован'),
    onUpdateDepartment: mut((deptId, patch) => api.updateDepartment(deptId, patch), 'Отдел обновлён'),
    onDeleteDepartment: mut(async (deptId) => { await api.deleteDepartment(deptId); state.selectedDepartmentId = ''; }, 'Отдел удалён'),
    onHireDeptMember: mut((deptId, payload) => api.hireDepartmentMember(deptId, payload), 'Сотрудник добавлен'),
    onToggleEditModel: (empId) => { ui.editingModelEmpId = ui.editingModelEmpId === empId ? null : empId; renderAllTeamContainers(); },
    onToggleHireForm: () => { ui.hireFormOpen = !ui.hireFormOpen; renderAllTeamContainers(); },
    onToggleDna: (empId) => { ui.editingDnaId = ui.editingDnaId === empId ? null : empId; renderAllTeamContainers(); },
    onUpdateDna: mut(async (empId, patch) => {
      await api.updateTalent(empId, patch);
      ui.editingDnaId = null;
      ui.editingModelEmpId = null;
    }, 'Настройки специалиста сохранены'),
    onUpdateSettings: mut((patch) => api.updateTalentSettings(patch)),
    onApplyPreset: mut((presetId) => api.applyTalentPreset(presetId), 'Профиль применён'),
    onExportTalent: () => runAction(async () => {
      const data = await api.exportTalent();
      const blob = new Blob([JSON.stringify(data?.snapshot || data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `quorum-talent-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, '⬇️ Команда экспортирована'),
    onImportTalent: mut((payload) => api.importTalent(payload), 'Команда импортирована'),
    onImportError: (msg) => showToast(msg),
    onHireManual: mut(async (payload) => { await api.hireTalent(payload); ui.hireFormOpen = false; }, 'Сотрудник нанят'),
    onDecideProposal: mut((id, approve) => api.decideHireProposal(id, approve)),
    onFinalizeTemp: mut((id, promote) => api.finalizeTempTalent(id, promote)),
    onRetireEmployee: mut((id, reason) => api.retireTalent(id, reason)),
    onToggleEnabled: mut((id, enabled) => api.updateTalent(id, { enabled })),
  });
}

function renderAllTeamContainers() {
  if (isModalVisible('#q-org-settings-modal')) {
    renderTeamInto($('#q-view-team'), $('#q-org-modal-tabs'), () => setModalHidden('#q-org-settings-modal', true));
  }
}

function renderActiveView() {
  renderHeader();
  renderRail();
  renderTabsVisibility();
  renderTabCounters();
  if (state.activeTab === 'sessions') renderCanvasTab();
  else if (state.activeTab === 'board') renderBoardTab();
  else if (state.activeTab === 'memory') renderMemoryTab();
  renderAllTeamContainers();
}

async function loadSessionDetail(sessionId) {
  if (!sessionId) {
    ui.sessionDetailSeq += 1;
    state.activeSession = null;
    renderCanvasTab();
    return;
  }
  const seq = ++ui.sessionDetailSeq;
  const reqPid = state.activeProjectId;
  await runAction(async () => {
    const res = await api.getSessionV3(sessionId);
    if (seq !== ui.sessionDetailSeq || (reqPid && state.activeProjectId && state.activeProjectId !== reqPid)) return;
    state.activeSession = res?.session || res?.lab || null;
    state.activeSessionId = state.activeSession?.id || sessionId;
    renderActiveView();
  });
}

async function refreshSessionsList(projectId = state.activeProjectId) {
  const seq = ++ui.sessionsRefreshSeq;
  await runAction(async () => {
    const res = await api.listSessions({ projectId });
    if (seq !== ui.sessionsRefreshSeq) return;
    state.sessions = Array.isArray(res?.sessions) ? res.sessions : [];
    syncProjectSessionsIntoAll(projectId, state.sessions);
    const projSessions = getProjectSessions(projectId);
    const keepId = projSessions.some((s) => s.id === state.activeSessionId) ? state.activeSessionId : projSessions[0]?.id || '';
    state.activeSessionId = keepId;
    if (keepId) await loadSessionDetail(keepId);
    else {
      state.activeSession = null;
      renderActiveView();
    }
  });
}

async function refreshBoard(projectId = state.activeProjectId) {
  if (!projectId) return;
  const seq = ++ui.boardRefreshSeq;
  await runAction(async () => {
    const res = await api.listBoardCards(projectId);
    if (seq !== ui.boardRefreshSeq || projectId !== state.activeProjectId) return;
    state.boardCards = Array.isArray(res?.cards) ? res.cards : [];
    renderTabCounters();
    if (state.activeTab === 'board') renderBoardTab();
  });
}

async function refreshMemory(projectId = state.activeProjectId) {
  if (!projectId) return;
  const seq = ++ui.memoryRefreshSeq;
  await runAction(async () => {
    const res = await api.getMemory(projectId);
    if (seq !== ui.memoryRefreshSeq || projectId !== state.activeProjectId) return;
    state.memory = res?.memory || res?.knowledge || null;
    renderTabCounters();
    if (state.activeTab === 'memory') renderMemoryTab();
  });
}

async function selectSession(sessionId) {
  if (!sessionId) return;
  state.activeSessionId = sessionId;
  state.selectedNodeId = '';
  await runAction(async () => {
    const res = await api.selectSessionV3(sessionId);
    if (state.activeSessionId !== sessionId) return;
    state.activeSession = res?.session || state.activeSession;
    await loadSessionDetail(sessionId);
  });
}

async function switchProject(projectId, { explicit = true } = {}) {
  const pid = String(projectId || '').trim();
  if (!pid || (!explicit && state.activeProjectId)) return;
  const seq = ++ui.projectSwitchSeq;
  store.setActiveProjectId(pid);
  state.activeSessionId = '';
  state.activeSession = null;
  state.boardCards = [];
  state.memory = null;
  state.selectedNodeId = '';
  renderActiveView();

  const targetProj = state.projects.find((p) => p.id === pid);
  if (targetProj) shellBridge?.postRepoChanged(targetProj);
  if (fileExplorer?.isOpen?.()) fileExplorer.onProjectChanged(targetProj);

  await Promise.all([refreshSessionsList(pid), refreshBoard(pid), refreshMemory(pid)]);
  if (seq === ui.projectSwitchSeq) renderActiveView();
}

function applyProjectLayoutState(src) {
  if (!src || typeof src !== 'object') return;
  if (Array.isArray(src.projectGroups)) state.projectGroups = src.projectGroups;
  if (Array.isArray(src.sectionOrder)) state.sectionOrder = src.sectionOrder;
  if (src.accordions && typeof src.accordions === 'object') state.accordions = src.accordions;
  if (Array.isArray(src.favOrder)) state.favOrder = src.favOrder;
}

async function refreshState({ full = false } = {}) {
  await runAction(async () => {
    const [st, health, projRes, provRes] = await Promise.all([
      api.getState(),
      api.getHealth().catch(() => null),
      api.getProjects().catch(() => null),
      state.providersCatalog ? Promise.resolve(state.providersCatalog) : api.getProviders().catch(() => null),
    ]);
    state.projects = Array.isArray(st?.projects) ? st.projects : [];
    applyProjectLayoutState(st);
    if (Array.isArray(st?.labs)) state.allSessions = st.labs;
    state.departments = Array.isArray(st?.departments) ? st.departments : [];
    state.defaultDepartmentId = st?.defaultDepartmentId || state.departments[0]?.id || '';
    state.departmentTemplates = Array.isArray(st?.departmentTemplates) ? st.departmentTemplates : [];
    state.talent = st?.talent || state.talent;
    state.activeRuns = Array.isArray(st?.activeRuns) ? st.activeRuns : st?.activeRun ? [st.activeRun] : [];
    if (provRes) state.providersCatalog = provRes;
    if (health) {
      state.chairmanModel = health.chairmanModel || state.chairmanModel;
      state.teamModel = health.teamModel || state.teamModel;
    }
    if (projRes) {
      state.workspaceRoots = Array.isArray(projRes.workspaceRoots) ? projRes.workspaceRoots : [];
    }
    const validIds = new Set(state.projects.map((p) => p.id));
    if (!state.activeProjectId || !validIds.has(state.activeProjectId)) {
      const preferred =
        (st?.activeProjectId && validIds.has(st.activeProjectId) ? st.activeProjectId : '') ||
        state.projects.find((p) => !p.isIncubator && !p.isSelf)?.id ||
        state.projects[0]?.id ||
        '';
      if (preferred) store.setActiveProjectId(preferred);
    }
    if (full && state.activeProjectId) {
      await Promise.all([refreshSessionsList(state.activeProjectId), refreshBoard(state.activeProjectId), refreshMemory(state.activeProjectId)]);
    } else renderActiveView();
  });
}

async function exportToFollowUpSession(sid, nodeId = '', opts = {}) {
  await runAction(async () => {
    const res = await api.exportSession(sid, { target: 'followup', nodeId, allWinners: Boolean(opts.allWinners), nodeIds: opts.nodeIds });
    await refreshSessionsList(state.activeProjectId);
    const nextId = res?.session?.id;
    if (nextId) await selectSession(nextId);
  }, '🧪 Создана новая R&D-сессия по итогам');
}

async function openSessionFilePreview(sid, info) {
  const relPath = typeof info === 'string' ? info : info?.path || '';
  if (!relPath || !sid) return;
  await runAction(async () => {
    const res = await api.getSessionFile(sid, relPath);
    $('#q-lab-file-title').textContent = res.path || relPath;
    $('#q-lab-file-body').textContent = res.content || '';
    setModalHidden('#q-lab-file-modal', false);
  });
}

function openSummaryModal(sid) {
  ui.summaryLabId = sid || state.activeSessionId;
  renderLabSummaryModal($('#q-lab-sum-modal-body'), {
    lab: state.activeSession,
    departments: state.departments,
    headBadgesEl: $('#q-lab-sum-head-badges'),
    footEl: $('#q-lab-sum-modal-foot'),
    onClose: () => setModalHidden('#q-lab-summary-modal', true),
    onFocusNode: (nid) => {
      setModalHidden('#q-lab-summary-modal', true);
      state.selectedNodeId = nid;
      renderCanvasTab();
    },
    onToSwarm: (id, nid, opts) => {
      setModalHidden('#q-lab-summary-modal', true);
      exportToFollowUpSession(id, nid, opts);
    },
    onToDocs: (id) => runAction(() => api.exportSession(id, { target: 'docs' }), '🧠 Сохранено в Память проекта'),
    onToAdr: (id, opts) => runAction(() => api.exportSession(id, { target: 'adr', ...(opts || {}) }), '📐 ADR сохранён'),
    onToBoard: (id) => runAction(async () => { await api.exportSession(id, { target: 'board' }); await refreshBoard(state.activeProjectId); }, '📌 Добавлено на Доску'),
    onCopySummary: (text) => Promise.resolve(copyText(String(text || ''), shellBridge)).then((ok) => showToast(ok === false ? 'Не удалось скопировать' : '📋 Скопировано')),
    onOpenFile: (info) => openSessionFilePreview(ui.summaryLabId, info),
    onUpdateMemory: (id, patch) => runAction(async () => {
      const res = await api.updateSessionMemory(id, patch);
      if (res?.session || res?.lab) state.activeSession = res.session || res.lab;
      openSummaryModal(id);
      renderCanvasTab();
    }),
  });
  setModalHidden('#q-lab-summary-modal', false);
}

function openBoardCardModal(column = 'backlog', card = null) {
  $('#q-card-id').value = card?.id || '';
  $('#q-card-modal-title').textContent = card ? '✏️ Редактировать карточку' : '📌 Новая карточка на Доску';
  $('#q-card-column').value = card?.column || column || 'backlog';
  $('#q-card-priority').value = card?.priority || 'normal';
  $('#q-card-title').value = card?.title || '';
  $('#q-card-body').value = card?.body || '';
  $('#q-card-criteria').value = card?.criteria || card?.acceptanceCriteria || '';
  $('#q-card-pinned').checked = Boolean(card?.pinned);
  setModalHidden('#q-board-card-modal', false);
  $('#q-card-title')?.focus();
}

function renderDeptCheckboxesHtml(selectedIds) {
  return (state.departments || [])
    .map(
      (d) => `<label class="q-dept-chk${selectedIds.has(d.id) ? ' is-on' : ''}">
        <input type="checkbox" value="${esc(d.id)}" ${selectedIds.has(d.id) ? 'checked' : ''}>
        <span>${esc(d.icon || '🏢')} ${esc(d.name)}</span>
      </label>`
    )
    .join('');
}

function openNewProjectModal({ promote = false } = {}) {
  ui.newProjectPromote = promote;
  $('#q-new-project-title').textContent = promote ? '🚀 Вырастить Инкубатор в проект' : '📁 Новый проект';
  $('#q-new-project-submit').textContent = promote ? '🚀 Создать git-проект' : 'Создать проект';
  $('#q-new-proj-name').value = '';
  $('#q-new-proj-desc').value = '';
  const tplEl = $('#q-new-proj-template');
  if (tplEl) tplEl.value = tplEl.options?.[0]?.value || 'blank';
  $('#q-new-proj-root').innerHTML = (state.workspaceRoots || []).map((r) => `<option value="${esc(r.id)}">${esc(r.icon || '📁')} ${esc(r.tag || r.path)}</option>`).join('');
  $('#q-new-proj-root-wrap').hidden = (state.workspaceRoots || []).length === 0;
  $('#q-new-proj-depts').innerHTML = renderDeptCheckboxesHtml(new Set([state.defaultDepartmentId]));
  setModalHidden('#q-new-project-modal', false);
  $('#q-new-proj-name')?.focus();
}

function openNewSessionModal(prefillGoal = '') {
  const proj = getActiveProject();
  $('#q-new-sess-title').value = '';
  $('#q-new-sess-goal').value = typeof prefillGoal === 'string' && prefillGoal ? prefillGoal : '';
  $('#q-new-sess-criteria').value = '';
  $('#q-new-sess-goalmode').value = 'single';
  $('#q-new-sess-cycles').value = '5';
  $('#q-new-sess-compute').value = 'auto';
  $('#q-new-sess-autostart').checked = false;
  $('#q-new-sess-context').value = proj?.isIncubator ? 'sandbox' : 'project';
  $('#q-new-sess-depts').innerHTML = renderDeptCheckboxesHtml(new Set(proj?.departmentIds || [state.defaultDepartmentId]));
  setModalHidden('#q-new-session-modal', false);
  $('#q-new-sess-goal')?.focus();
}

function openQuickDeptModal() {
  $('#q-quick-dept-name').value = '';
  $('#q-quick-dept-icon').value = '🎯';
  $('#q-quick-dept-mission').value = '';
  $('#q-quick-dept-clone-mode').value = 'shared';
  $('#q-quick-dept-add-canvas').checked = true;
  $('#q-quick-dept-source').innerHTML = [
    '<option value="">Пустой отдел (с нуля)</option>',
    ...(state.departments || []).map((d) => `<option value="dept:${esc(d.id)}">${esc(d.icon || '🏢')} ${esc(d.name)}</option>`),
  ].join('');
  $('#q-quick-dept-clone-mode-wrap').hidden = true;
  setModalHidden('#q-quick-dept-modal', false);
}

function openDeptDrawerModal(deptId) {
  const dept = (state.departments || []).find((d) => d.id === deptId);
  if (!dept) return;
  $('#q-dept-drawer-title').textContent = `${dept.icon || '🏢'} ${dept.name}`;
  $('#q-dept-drawer-body').innerHTML = `
    <form id="q-dept-drawer-form" class="q-form">
      <label class="q-field"><span>Название</span><input type="text" id="q-dd-name" value="${esc(dept.name)}" required></label>
      <label class="q-field"><span>Задача отдела</span><textarea id="q-dd-mission" rows="3">${esc(dept.mission || '')}</textarea></label>
      <label class="q-field"><span>Директива руководителя</span><input type="text" id="q-dd-directive" value="${esc(dept.head?.directive || '')}"></label>
      <div class="q-form-actions">
        <button type="submit" class="q-btn q-btn-primary">Сохранить</button>
        <button type="button" class="q-btn q-btn-ghost" id="q-dd-open-org">🏢 Весь каталог</button>
      </div>
    </form>`;
  $('#q-dept-drawer-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    withFormLock(ev.currentTarget, async () => {
      await api.updateDepartment(deptId, {
        name: $('#q-dd-name').value.trim(),
        mission: $('#q-dd-mission').value.trim(),
        head: { ...(dept.head || {}), directive: $('#q-dd-directive').value.trim() },
      });
      setModalHidden('#q-dept-drawer-modal', true);
      await refreshState();
    }, 'Отдел обновлён');
  });
  $('#q-dd-open-org')?.addEventListener('click', () => {
    setModalHidden('#q-dept-drawer-modal', true);
    state.selectedDepartmentId = deptId;
    setModalHidden('#q-org-settings-modal', false);
    renderAllTeamContainers();
  });
  setModalHidden('#q-dept-drawer-modal', false);
}

function openSettingsModal(initialTab = 'project') {
  return settingsModal?.open(initialTab);
}

const connectSse = createSseSync({
  state,
  ui,
  getLabContainer: () => $('#q-view-lab'),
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
  getShellBridge: () => shellBridge,
  updateLabLiveWidgets,
});

function bindStaticListeners() {
  document.querySelectorAll('[data-proj-tab]').forEach((btn) => btn.addEventListener('click', () => { store.setActiveTab(btn.getAttribute('data-proj-tab')); renderActiveView(); }));
  $('#q-new-session-btn')?.addEventListener('click', () => openNewSessionModal());
  $('#q-promote-incubator-btn')?.addEventListener('click', () => openNewProjectModal({ promote: true }));
  $('#q-open-files-btn')?.addEventListener('click', () => fileExplorer?.open?.('', getActiveProject()));
  $('#q-open-team-btn')?.addEventListener('click', () => { setModalHidden('#q-org-settings-modal', false); renderAllTeamContainers(); });
  $('#q-theme-toggle-btn')?.addEventListener('click', () => { applyHostTheme({ scheme: document.documentElement.dataset.theme === 'light' ? 'dark' : 'light' }); syncThemeToggleIcon(); });
  $('#q-status-pill')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const pop = $('#q-runs-pop');
    const pill = $('#q-status-pill');
    if (!pop) return;
    pop.hidden = !pop.hidden;
    pill?.setAttribute('aria-expanded', String(!pop.hidden));
    if (!pop.hidden) {
      const rPop = $('#q-resmon-pop');
      if (rPop) rPop.hidden = true;
      $('#q-resmon-btn')?.setAttribute('aria-expanded', 'false');
      renderRunsPop(pop, (state.activeRuns || []).filter((r) => r?.running), true);
    }
  });
  document.addEventListener('click', (ev) => {
    const pop = $('#q-runs-pop');
    if (pop && !pop.hidden && !ev.target?.closest?.('#q-runs-menu-wrap')) {
      pop.hidden = true;
      $('#q-status-pill')?.setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('change', (ev) => {
    const inp = ev.target?.closest?.('.q-dept-chk input[type="checkbox"]');
    if (inp) inp.closest('.q-dept-chk')?.classList.toggle('is-on', inp.checked);
  });
  $('#q-open-settings-btn')?.addEventListener('click', () => openSettingsModal());
  settingsModal?.bindEvents();

  $('#q-new-sess-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const payload = {
      projectId: getActiveProject()?.id || '', contextMode: $('#q-new-sess-context').value, runType: 'research',
      title: $('#q-new-sess-title').value.trim(), goal: $('#q-new-sess-goal').value.trim(), criteria: $('#q-new-sess-criteria').value.trim(),
      goalMode: $('#q-new-sess-goalmode').value,
      cyclesPerBatch: Number($('#q-new-sess-cycles').value || 5), computeProfile: $('#q-new-sess-compute').value,
      departmentIds: Array.from(document.querySelectorAll('#q-new-sess-depts input:checked')).map((el) => el.value),
    };
    withFormLock(ev.currentTarget, async () => {
      const res = await api.createSessionV3(payload);
      setModalHidden('#q-new-session-modal', true);
      await refreshSessionsList(state.activeProjectId);
      const sid = res?.session?.id;
      if (sid) {
        await selectSession(sid);
        if ($('#q-new-sess-autostart').checked) await api.runSession(sid, { cycles: payload.cyclesPerBatch });
      }
    });
  });

  $('#q-new-project-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const payload = {
      name: $('#q-new-proj-name').value.trim(), description: $('#q-new-proj-desc').value.trim(),
      template: $('#q-new-proj-template').value, rootId: $('#q-new-proj-root').value,
      departmentIds: Array.from(document.querySelectorAll('#q-new-proj-depts input:checked')).map((el) => el.value),
    };
    withFormLock(ev.currentTarget, async () => {
      const reqPayload = ui.newProjectPromote ? { ...payload, sessionId: state.activeSessionId || '', labId: state.activeSessionId || '' } : payload;
      const res = ui.newProjectPromote ? await api.promoteIncubator(reqPayload) : await api.createProject(reqPayload);
      setModalHidden('#q-new-project-modal', true);
      await refreshState();
      const nextPid = res?.project?.id || res?.activeProjectId;
      if (nextPid) { store.setRailView('sessions'); await switchProject(nextPid, { explicit: true }); }
    });
  });

  $('#q-card-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const pid = state.activeProjectId;
    const cid = $('#q-card-id').value.trim();
    const payload = {
      column: $('#q-card-column').value, priority: $('#q-card-priority').value, runTypeHint: 'research',
      title: $('#q-card-title').value.trim(), body: $('#q-card-body').value.trim(),
      criteria: $('#q-card-criteria').value.trim(), pinned: $('#q-card-pinned').checked,
    };
    withFormLock(ev.currentTarget, async () => {
      const res = cid ? await api.updateBoardCard(pid, cid, payload) : await api.addBoardCard(pid, payload);
      setModalHidden('#q-board-card-modal', true);
      if (state.activeProjectId !== pid) return;
      state.boardCards = res.cards || state.boardCards;
      renderBoardTab();
      renderTabCounters();
    });
  });

  $('#q-reject-card-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const pid = state.activeProjectId;
    withFormLock(ev.currentTarget, async () => {
      const res = await api.rejectBoardCard(pid, $('#q-reject-card-id').value.trim(), { reason: $('#q-reject-reason').value.trim() });
      setModalHidden('#q-reject-card-modal', true);
      if (state.activeProjectId !== pid) return;
      if (res?.cards) state.boardCards = res.cards; else await refreshBoard(pid);
      if (state.activeProjectId !== pid) return;
      await refreshMemory(pid);
      renderBoardTab();
      renderTabCounters();
    }, 'Карточка отклонена, причина добавлена в Память');
  });

  $('#q-quick-dept-source')?.addEventListener('change', (ev) => { $('#q-quick-dept-clone-mode-wrap').hidden = !String(ev.target.value).startsWith('dept:'); });
  $('#q-quick-dept-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const src = $('#q-quick-dept-source').value;
    const base = { name: $('#q-quick-dept-name').value.trim(), icon: $('#q-quick-dept-icon').value.trim() || '🎯', mission: $('#q-quick-dept-mission').value.trim() };
    withFormLock(ev.currentTarget, async () => {
      const res = src.startsWith('dept:') ? await api.cloneDepartment(src.slice(5), { ...base, mode: $('#q-quick-dept-clone-mode').value }) : await api.createDepartment(base);
      const createdId = res?.department?.id;
      if (createdId && $('#q-quick-dept-add-canvas').checked && state.activeSessionId) {
        const curIds = Array.isArray(state.activeSession?.departmentIds) ? state.activeSession.departmentIds : [];
        await api.updateSessionV3(state.activeSessionId, { departmentIds: [...curIds, createdId] });
      }
      setModalHidden('#q-quick-dept-modal', true);
      await refreshState();
      if (state.activeSessionId) await loadSessionDetail(state.activeSessionId);
    });
  });

  for (const [btnSel, modalSel] of [
    ['#q-org-modal-close', '#q-org-settings-modal'], ['#q-org-modal-foot-close', '#q-org-settings-modal'],
    ['#q-settings-close', '#q-settings-modal'], ['#q-settings-cancel', '#q-settings-modal'],
    ['#q-card-modal-close', '#q-board-card-modal'], ['#q-card-cancel-btn', '#q-board-card-modal'],
    ['#q-reject-card-close', '#q-reject-card-modal'], ['#q-reject-card-cancel', '#q-reject-card-modal'],
    ['#q-new-project-close', '#q-new-project-modal'], ['#q-new-project-cancel', '#q-new-project-modal'],
    ['#q-new-sess-close', '#q-new-session-modal'], ['#q-new-sess-cancel', '#q-new-session-modal'],
    ['#q-lab-sum-modal-close', '#q-lab-summary-modal'], ['#q-lab-file-close', '#q-lab-file-modal'],
    ['#q-quick-dept-close', '#q-quick-dept-modal'], ['#q-quick-dept-cancel', '#q-quick-dept-modal'], ['#q-dept-drawer-close', '#q-dept-drawer-modal'],
  ]) $(btnSel)?.addEventListener('click', () => setModalHidden(modalSel, true));
  for (const sel of MODAL_SELECTORS) {
    if (sel !== '#q-files-modal') $(sel)?.addEventListener('click', (ev) => {
      if (ev.target === ev.currentTarget) sel === '#q-confirm-delete-modal' ? closeDeleteConfirmModal() : setModalHidden(sel, true);
    });
  }
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const pop = $('#q-runs-pop');
    if (pop && !pop.hidden) { pop.hidden = true; $('#q-status-pill')?.setAttribute('aria-expanded', 'false'); return; }
    const rPop = $('#q-resmon-pop');
    if (rPop && !rPop.hidden) { rPop.hidden = true; $('#q-resmon-btn')?.setAttribute('aria-expanded', 'false'); return; }
    const topModal = [...MODAL_SELECTORS].reverse().find((s) => s !== '#q-files-modal' && isModalVisible(s));
    if (topModal) topModal === '#q-confirm-delete-modal' ? closeDeleteConfirmModal() : setModalHidden(topModal, true);
  });
  $('#q-lab-file-copy')?.addEventListener('click', () => copyText($('#q-lab-file-body')?.textContent || '', shellBridge).then((ok) => { if (ok) showToast('📋 Скопировано'); }));
  $('#q-confirm-del-next')?.addEventListener('click', () => { $('#q-confirm-del-step1').hidden = true; $('#q-confirm-del-step2').hidden = false; });
  $('#q-confirm-del-back')?.addEventListener('click', () => { $('#q-confirm-del-step2').hidden = true; $('#q-confirm-del-step1').hidden = false; });
  for (const s of ['#q-confirm-del-close', '#q-confirm-del-cancel1', '#q-confirm-del-cancel2']) $(s)?.addEventListener('click', closeDeleteConfirmModal);
  $('#q-confirm-del-submit')?.addEventListener('click', async () => {
    const fn = state.pendingDeleteAction;
    closeDeleteConfirmModal();
    if (typeof fn === 'function') await runAction(fn);
  });
}

async function init() {
  document.body?.classList.toggle('show-tech-details', Boolean(state.techDetails));
  syncThemeToggleIcon();
  restoreAllPanelWidths();
  bindPanelResizer({ handleEl: $('#q-resize-left'), panelEl: $('#q-projects-rail'), containerEl: $('#q-workspace'), panelKey: 'left', edge: 'right' });

  shellBridge = createShellBridge({
    onExplicitSwitch: (payload) =>
      runAction(async () => {
        const norm = payload && typeof payload === 'object'
          ? { ...payload, repoPath: payload.repoPath || payload.path || '' }
          : payload;
        const res = await api.openProject(norm);
        await refreshState();
        const nextPid = res?.openedProject?.id || res?.activeProjectId;
        if (nextPid) {
          store.setRailView('sessions');
          await switchProject(nextPid, { explicit: true });
        }
      }),
    onProjectsList: async (payload) => {
      if (Array.isArray(payload?.projects)) {
        state.projects = payload.projects;
        applyProjectLayoutState(payload);
        renderHeader();
        renderRail();
      } else {
        await refreshState();
      }
    },
    onDraft: (text) => openNewSessionModal(text),
    onTheme: () => syncThemeToggleIcon(),
  });

  fileExplorer = createFileExplorerController({ showToast, getActiveProject, isEmbedded: () => state.embeddedMode, onOpenInHost: (info) => shellBridge?.openFile(info), setModalHidden });
  resourceMonitor = createResourceMonitor($('#q-resource-monitor'), { api });
  resourceMonitor.start();
  settingsModal = createSettingsModalController({
    $, state, store, api, runAction, showToast, setModalHidden, getActiveProject, refreshState,
    openOrgModal: () => { setModalHidden('#q-org-settings-modal', false); renderAllTeamContainers(); },
    openConfirmModal: openDeleteConfirmModal, renderDeptCheckboxesHtml,
  });

  bindStaticListeners();
  await refreshState();
  if (state.activeProjectId) await switchProject(state.activeProjectId, { explicit: true });
  connectSse();
  const ap = getActiveProject();
  shellBridge.postReady(ap?.isSelf ? 'self' : ap?.isIncubator ? 'incubator' : 'projects');

  const sseWatchTimer = setInterval(() => {
    if (ui.lastSseEventAt && Date.now() - ui.lastSseEventAt > MAX_SSE_SILENCE_MS) connectSse();
  }, 15000);
  const liveTickTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (state.activeTab !== 'sessions' || !state.activeSessionId) return;
    const run = (state.activeRuns || []).find((r) => r?.labId === state.activeSessionId && r?.running) || null;
    if (run) updateLabLiveWidgets($('#q-tab-sessions'), { lab: state.activeSession, activeRun: run });
  }, 1000);
  window.addEventListener('beforeunload', () => {
    clearInterval(sseWatchTimer);
    clearInterval(liveTickTimer);
    ui.sse?.close?.();
    resourceMonitor?.stop?.();
    shellBridge?.dispose?.();
  });
}

init();
