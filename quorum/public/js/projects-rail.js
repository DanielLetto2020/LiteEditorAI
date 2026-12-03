import { esc, matchesProjectSession } from './utils.js';

const SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|var\(--[a-zA-Z0-9_-]+\))$/;

function sanitizeSafeAccent(raw) {
  const clean = String(raw || '').trim();
  return SAFE_COLOR_RE.test(clean) ? clean : '';
}

export const RAIL_FAV_KEY = '__fav';
const RAIL_UNCATEGORIZED_KEY = 'Все';
const RAIL_ARCHIVE_KEY = 'Архив';

function formatRunStatusShort(status) {
  return (
    {
      idle: 'Готова к старту',
      queued: 'Ожидает',
      running: 'Идёт шаг',
      paused: 'Пауза',
      concluded: 'Завершена',
      stopped: 'Остановлена',
      failed: 'Ошибка',
      error: 'Ошибка',
    }[status] ||
    status ||
    'Черновик'
  );
}

function getSessionsForProject(proj, allSessions = []) {
  if (!proj?.id || !Array.isArray(allSessions)) return [];
  return allSessions.filter((s) => matchesProjectSession(s, proj));
}

export function getProjectBadgeInfo(proj, activeRuns = [], sessions = []) {
  const pid = proj?.id || '';
  const matched = getSessionsForProject(proj, sessions);
  const runningCount = (Array.isArray(activeRuns) ? activeRuns : []).filter(
    (r) => r?.running && (r.projectId === pid || (proj?.isIncubator && r.contextMode === 'incubator'))
  ).length;
  const hasLiveList = Array.isArray(sessions) && sessions.length > 0;
  const sessionsCount = hasLiveList ? matched.length : Number(proj?.sessionsCount || 0);
  const hasLiveRuns = Array.isArray(activeRuns);
  return {
    sessionsCount,
    runningCount: hasLiveRuns ? runningCount : Number(proj?.runningSessionsCount || 0),
    reviewCount: 0,
  };
}

export function buildProjectAccordionSections(
  projects = [],
  { projectGroups = [], sectionOrder = [], favOrder = [] } = {}
) {
  const sortRegular = (arr) =>
    [...arr].sort((a, b) => {
      if (Boolean(a.detachedFromEditor) !== Boolean(b.detachedFromEditor)) {
        return a.detachedFromEditor ? 1 : -1;
      }
      return String(a.name || '').localeCompare(String(b.name || ''), 'ru');
    });

  const favOrderIdx = new Map((Array.isArray(favOrder) ? favOrder : []).map((id, i) => [String(id), i]));
  const sortFavs = (arr) =>
    [...arr].sort((a, b) => {
      const ia = favOrderIdx.has(String(a.liteEditorId || ''))
        ? favOrderIdx.get(String(a.liteEditorId))
        : favOrderIdx.has(String(a.id))
          ? favOrderIdx.get(String(a.id))
          : Infinity;
      const ib = favOrderIdx.has(String(b.liteEditorId || ''))
        ? favOrderIdx.get(String(b.liteEditorId))
        : favOrderIdx.has(String(b.id))
          ? favOrderIdx.get(String(b.id))
          : Infinity;
      if (ia !== ib) return ia - ib;
      return String(a.name || '').localeCompare(String(b.name || ''), 'ru');
    });

  const knownSet = new Set();
  const cats = [];
  for (const g of Array.isArray(projectGroups) ? projectGroups : []) {
    const clean = String(g || '').trim();
    if (clean && clean !== RAIL_UNCATEGORIZED_KEY && !knownSet.has(clean)) {
      knownSet.add(clean);
      cats.push(clean);
    }
  }
  const extraCats = [];
  for (const p of projects) {
    const c = String(p?.cat || '').trim();
    if (c && c !== RAIL_UNCATEGORIZED_KEY && !knownSet.has(c)) {
      knownSet.add(c);
      extraCats.push(c);
    }
  }
  extraCats.sort((a, b) => a.localeCompare(b, 'ru'));
  const allCats = [...cats, ...extraCats];
  const hasArchive = allCats.includes(RAIL_ARCHIVE_KEY);
  const nonArchiveCats = allCats.filter((c) => c !== RAIL_ARCHIVE_KEY);

  const defaultKeys = [RAIL_FAV_KEY, ...nonArchiveCats, RAIL_UNCATEGORIZED_KEY];
  const storedOrder = Array.isArray(sectionOrder) && sectionOrder.length ? sectionOrder : null;
  let order;
  if (!storedOrder) {
    order = defaultKeys.slice();
  } else {
    order = [...new Set(storedOrder.map((k) => String(k || '').trim()))].filter(
      (k) => defaultKeys.includes(k) && k !== RAIL_ARCHIVE_KEY
    );
    for (const k of defaultKeys) {
      if (order.includes(k)) continue;
      if (k === RAIL_UNCATEGORIZED_KEY) {
        order.push(k);
        continue;
      }
      const uncatAt = order.indexOf(RAIL_UNCATEGORIZED_KEY);
      if (uncatAt >= 0) order.splice(uncatAt, 0, k);
      else order.push(k);
    }
  }
  if (hasArchive) order.push(RAIL_ARCHIVE_KEY);

  const favs = sortFavs(projects.filter((p) => Boolean(p?.favorite)));
  const sections = [];
  for (const key of order) {
    if (key === RAIL_FAV_KEY) {
      if (favs.length) {
        sections.push({ key, label: 'Избранное', pinned: true, items: favs });
      }
      continue;
    }
    if (key === RAIL_UNCATEGORIZED_KEY) {
      const items = sortRegular(
        projects.filter((p) => !p?.favorite && (!p?.cat || !knownSet.has(String(p.cat).trim())))
      );
      if (items.length) sections.push({ key, label: RAIL_UNCATEGORIZED_KEY, pinned: false, items });
      continue;
    }
    if (key === RAIL_ARCHIVE_KEY) {
      const items = sortRegular(projects.filter((p) => !p?.favorite && String(p?.cat || '').trim() === RAIL_ARCHIVE_KEY));
      if (items.length) sections.push({ key, label: RAIL_ARCHIVE_KEY, pinned: false, items });
      continue;
    }
    const items = sortRegular(projects.filter((p) => !p?.favorite && String(p?.cat || '').trim() === key));
    if (items.length) sections.push({ key, label: key, pinned: false, items });
  }
  return sections;
}

export function isSectionCollapsed(
  key,
  { groupOverrides = null, accordions = null, hasFavorites = false, index = 0, searchActive = false } = {}
) {
  if (searchActive) return false;
  if (groupOverrides && Object.prototype.hasOwnProperty.call(groupOverrides, key)) {
    return Boolean(groupOverrides[key]);
  }
  if (accordions && Object.prototype.hasOwnProperty.call(accordions, key)) {
    return Boolean(accordions[key]);
  }
  if (key === RAIL_FAV_KEY) return false;
  if (hasFavorites) return true;
  return index > 0;
}

function buildSessionsListHtml(filteredSessions = [], { activeSessionId = '', activeRuns = [], searchQuery = '' } = {}) {
  if (!filteredSessions.length) {
    return `<div class="q-pr-sess-empty">${
      searchQuery ? 'По запросу сессии не найдены.' : 'В этом разделе пока нет сессий — нажмите «+ Новая»'
    }</div>`;
  }
  return filteredSessions
    .map((s) => {
      const isRunning = Boolean((activeRuns || []).some((r) => r.labId === s.id && r.running) || s.status === 'running');
      const nodeCount = Number(s.counts?.total ?? s.nodes?.length ?? 0);
      return `<div class="q-session-item${s.id === activeSessionId ? ' active' : ''}" data-select-sess="${esc(s.id)}">
        <div class="q-session-item-top">
          <span class="q-session-badges">
            <span class="q-sess-type-pill">🧪 Лаб</span>
            ${isRunning ? '<span class="q-sess-live-badge">● live</span>' : ''}
          </span>
          <button type="button" class="q-icon-btn" data-del-sess="${esc(s.id)}" title="Удалить сессию" aria-label="Удалить сессию">🗑️</button>
        </div>
        <div class="q-session-item-title">${esc(s.title || 'Без названия')}</div>
        <div class="q-muted-sm">${esc(formatRunStatusShort(s.status))} · веток: ${nodeCount}</div>
      </div>`;
    })
    .join('');
}

export function renderProjectsRail(
  container,
  {
    projects = [],
    projectGroups = [],
    sectionOrder = [],
    accordions = {},
    favOrder = [],
    groupOverrides = {},
    railView = 'projects',
    activeProjectId = '',
    activeRuns = [],
    sessions = [],
    allSessions = null,
    activeProjectSessions = null,
    activeSessionId = '',
    sessionSearch = '',
    searchText = '',
    collapsed = false,
    onSelectProject,
    onOpenProjectSessions,
    onBackToProjects,
    onSearchChange,
    onNewProject,
    onToggleCollapse,
    onToggleGroup,
    onSelectSession,
    onDeleteSession,
    onNewSession,
    onSessionSearchChange,
  } = {}
) {
  if (!container) return;

  const list = Array.isArray(projects) ? projects : [];
  const badgeSessions = Array.isArray(allSessions) && allSessions.length > 0 ? allSessions : sessions;
  const incubator = list.find((p) => p?.isIncubator || p?.id === 'quorum-incubator') || null;
  const selfProj = list.find((p) => p?.isSelf || p?.id === 'quorum-self') || null;
  const regular = list.filter((p) => p && !p.isIncubator && !p.isSelf);
  const selectedProj = list.find((p) => p && p.id === activeProjectId) || null;
  const openProjectHandler = onOpenProjectSessions || onSelectProject;

  const q = String(searchText || '').trim().toLowerCase();
  const filteredRegular = q
    ? regular.filter((p) => `${p.name || ''} ${p.repoPath || ''} ${p.cat || ''}`.toLowerCase().includes(q))
    : regular;

  const renderProjectRow = (proj, { icon, subtitle = '', isSystem = false } = {}) => {
    const isActive = proj.id === activeProjectId;
    const info = getProjectBadgeInfo(proj, activeRuns, badgeSessions);
    const sessionsCount =
      isActive && Array.isArray(activeProjectSessions) ? activeProjectSessions.length : info.sessionsCount;
    const safeAccent = !isSystem ? sanitizeSafeAccent(proj.accent) : '';
    const hasAccent = Boolean(safeAccent);
    const dotStyle = hasAccent ? `style="background:${esc(safeAccent)}"` : '';
    const itemStyle = hasAccent ? ` style="--item-accent:${esc(safeAccent)}"` : '';
    const badges = [
      info.runningCount > 0 ? `<span class="q-pr-live-dot" title="Активных запусков: ${info.runningCount}"></span>` : '',
      sessionsCount > 0 ? `<span class="q-pr-sess-badge" title="Сессий в проекте: ${sessionsCount}">${sessionsCount}</span>` : '',
    ]
      .filter(Boolean)
      .join('');

    return `
      <button
        type="button"
        class="q-pr-item${isActive ? ' active' : ''}${isSystem ? ' is-system' : ''}${hasAccent ? ' is-accented' : ''}${proj.detachedFromEditor ? ' is-detached' : ''}"
        data-rail-project="${esc(proj.id)}"
        title="${esc(proj.name)}${proj.repoPath ? ` · ${esc(proj.repoPath)}` : ''}${sessionsCount > 0 ? ` (${sessionsCount} сесс.)` : ''}"${itemStyle}
      >
        <span class="q-pr-icon">${icon ? icon : `<span class="q-pr-accent-dot" ${dotStyle}></span>`}${
          collapsed && sessionsCount > 0 ? `<span class="q-pr-mini-dot" aria-hidden="true"></span>` : ''
        }</span>
        <span class="q-pr-meta">
          <span class="q-pr-name">${esc(proj.name || 'Проект')}</span>
          ${subtitle ? `<span class="q-pr-sub">${esc(subtitle)}</span>` : ''}
        </span>
        ${badges ? `<span class="q-pr-badges">${badges}</span>` : ''}
      </button>
    `;
  };

  container.__railOnSelectProject = openProjectHandler;
  container.__railOnBackToProjects = onBackToProjects;
  container.__railOnSearchChange = onSearchChange;
  container.__railOnNewProject = onNewProject;
  container.__railOnToggleCollapse = onToggleCollapse;
  container.__railOnToggleGroup = onToggleGroup;
  container.__railOnSelectSession = onSelectSession;
  container.__railOnDeleteSession = onDeleteSession;
  container.__railOnNewSession = onNewSession;
  container.__railOnSessionSearchChange = onSessionSearchChange;

  if (!container.__railDelegated) {
    container.__railDelegated = true;
    container.addEventListener('click', (ev) => {
      const target = ev.target;
      if (!target || typeof target.closest !== 'function') return;

      if (target.closest('#q-pr-collapse-btn')) {
        container.__railOnToggleCollapse?.();
        return;
      }
      if (target.closest('#q-pr-new-btn')) {
        container.__railOnNewProject?.();
        return;
      }
      if (target.closest('#q-rail-back-btn')) {
        container.__railOnBackToProjects?.();
        return;
      }
      if (target.closest('#q-rail-new-sess-btn')) {
        ev.stopPropagation();
        container.__railOnNewSession?.();
        return;
      }
      if (target.closest('#q-session-search-clear')) {
        container.__railOnSessionSearchChange?.('');
        return;
      }
      const delSessBtn = target.closest('[data-del-sess]');
      if (delSessBtn) {
        ev.stopPropagation();
        container.__railOnDeleteSession?.(delSessBtn.getAttribute('data-del-sess'));
        return;
      }
      const selectSessCard = target.closest('[data-select-sess]');
      if (selectSessCard) {
        container.__railOnSelectSession?.(selectSessCard.getAttribute('data-select-sess'));
        return;
      }
      const groupBtn = target.closest('[data-rail-group]');
      if (groupBtn) {
        const gKey = groupBtn.getAttribute('data-rail-group');
        const curCollapsed = groupBtn.getAttribute('aria-expanded') !== 'true';
        container.__railOnToggleGroup?.(gKey, !curCollapsed);
        return;
      }
      const projBtn = target.closest('[data-rail-project]');
      if (projBtn) {
        container.__railOnSelectProject?.(projBtn.getAttribute('data-rail-project'));
      }
    });

    container.addEventListener('input', (ev) => {
      const target = ev.target;
      if (!target) return;
      if (target.id === 'q-pr-search') {
        container.__railOnSearchChange?.(target.value);
      } else if (target.id === 'q-session-search') {
        container.__railOnSessionSearchChange?.(target.value);
      }
    });
  }

  const railShell = container.closest?.('.q-projects-rail') || container;
  railShell.classList.toggle('is-collapsed', Boolean(collapsed));
  container.classList.toggle('is-collapsed', Boolean(collapsed));

  const systemHtml = [
    incubator ? renderProjectRow(incubator, { icon: '💡', subtitle: 'Идеи без папки', isSystem: true }) : '',
    selfProj ? renderProjectRow(selfProj, { icon: '🧬', subtitle: 'Код Quorum', isSystem: true }) : '',
  ]
    .filter(Boolean)
    .join('');

  if (collapsed) {
    const sections = buildProjectAccordionSections(filteredRegular, { projectGroups, sectionOrder, favOrder });
    const flatRegular = sections.flatMap((s) => s.items).map((p) => renderProjectRow(p, {})).join('');
    container.dataset.railMode = 'collapsed';
    container.innerHTML = `
      <div class="q-pr-head">
        <span class="q-pr-title"></span>
        <button type="button" class="q-icon-btn" id="q-pr-collapse-btn" title="Развернуть меню" aria-label="Переключить боковую панель">▶</button>
      </div>
      <div class="q-pr-list is-compact">${systemHtml}${flatRegular}</div>
    `;
    return;
  }

  // ЭКРАН 2: Сессии выбранного проекта / Инкубатора / Саморазвития (список проектов скрыт, сверху кнопка «Назад»)
  if (railView === 'sessions' && selectedProj) {
    const projSessions = Array.isArray(activeProjectSessions)
      ? activeProjectSessions
      : getSessionsForProject(selectedProj, badgeSessions);
    const info = getProjectBadgeInfo(selectedProj, activeRuns, badgeSessions);
    const sq = String(sessionSearch || '').trim().toLowerCase();
    const filtered = projSessions.filter(
      (s) => !sq || `${s.title || ''} ${s.goal || ''} ${s.id || ''}`.toLowerCase().includes(sq)
    );
    const safeAccent = sanitizeSafeAccent(selectedProj.accent);
    const iconHtml = selectedProj.isIncubator
      ? '💡'
      : selectedProj.isSelf
        ? '🧬'
        : `<span class="q-pr-accent-dot"${safeAccent ? ` style="background:${esc(safeAccent)}"` : ''}></span>`;
    const subLabel = selectedProj.isIncubator
      ? 'Идеи без папки'
      : selectedProj.isSelf
        ? 'Код Quorum'
        : selectedProj.branchName || selectedProj.cat || '';

    const sessionsListHtml = buildSessionsListHtml(filtered, { activeSessionId, activeRuns, searchQuery: sq });
    const headerCountHtml =
      projSessions.length > 0 ? `<span class="q-pr-sess-badge" title="Всего сессий: ${projSessions.length}">${projSessions.length}</span>` : '';

    const existingSessSearch = container.dataset.railMode === 'sessions' ? container.querySelector('#q-session-search') : null;
    const existingList = container.dataset.railMode === 'sessions' ? container.querySelector('#q-sessions-list') : null;
    const existingHeader = container.dataset.railMode === 'sessions' ? container.querySelector('.q-pr-selected-header') : null;
    const existingFilter = container.dataset.railMode === 'sessions' ? container.querySelector('#q-sessions-filter') : null;

    if (existingSessSearch && existingList && existingHeader && existingFilter) {
      if (safeAccent) existingHeader.style.setProperty('--item-accent', safeAccent);
      else existingHeader.style.removeProperty('--item-accent');
      existingHeader.innerHTML = `
        <span class="q-pr-icon">${iconHtml}</span>
        <div class="q-pr-selected-meta">
          <div class="q-pr-selected-name" title="${esc(selectedProj.name)}">${esc(selectedProj.name)}</div>
          ${subLabel ? `<div class="q-pr-selected-sub">${esc(subLabel)}</div>` : ''}
        </div>
        ${info.runningCount > 0 ? '<span class="q-pr-live-dot" title="Есть активный запуск"></span>' : ''}
        ${headerCountHtml}
      `;
      existingFilter.innerHTML = `
        <span class="q-muted-sm">Лаборатории (${projSessions.length})</span>
      `;
      const clrBtn = container.querySelector('#q-session-search-clear');
      if (clrBtn) clrBtn.hidden = !sessionSearch;
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (activeEl !== existingSessSearch && existingSessSearch.value !== String(sessionSearch || '')) {
        existingSessSearch.value = String(sessionSearch || '');
      }
      existingList.innerHTML = sessionsListHtml;
      return;
    }

    container.dataset.railMode = 'sessions';
    container.innerHTML = `
      <div class="q-pr-head q-pr-back-bar">
        <button type="button" class="q-pr-back-btn" id="q-rail-back-btn" title="Вернуться к списку проектов, Инкубатору и Саморазвитию">
          <span class="q-pr-back-arr">←</span>
          <span>Назад к проектам</span>
        </button>
        <button type="button" class="q-icon-btn" id="q-pr-collapse-btn" title="Свернуть боковую панель" aria-label="Переключить боковую панель">◀</button>
      </div>
      <div class="q-pr-selected-header"${safeAccent ? ` style="--item-accent:${esc(safeAccent)}"` : ''}>
        <span class="q-pr-icon">${iconHtml}</span>
        <div class="q-pr-selected-meta">
          <div class="q-pr-selected-name" title="${esc(selectedProj.name)}">${esc(selectedProj.name)}</div>
          ${subLabel ? `<div class="q-pr-selected-sub">${esc(subLabel)}</div>` : ''}
        </div>
        ${info.runningCount > 0 ? '<span class="q-pr-live-dot" title="Есть активный запуск"></span>' : ''}
        ${headerCountHtml}
      </div>
      <div class="q-pr-sessions-pane">
        <div class="q-pr-sess-head">
          <div class="q-sess-filter-bar" id="q-sessions-filter">
            <span class="q-muted-sm">Лаборатории (${projSessions.length})</span>
          </div>
          <button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-rail-new-sess-btn" title="Новая сессия в этом проекте">+ Новая</button>
        </div>
        <div class="q-session-search-wrap">
          <input type="text" class="q-session-search-input" id="q-session-search" placeholder="Найти сессию..." value="${esc(sessionSearch || '')}" autocomplete="off" aria-label="Поиск сессий">
          <button type="button" class="q-icon-btn q-session-search-clear" id="q-session-search-clear" aria-label="Очистить поиск"${sessionSearch ? '' : ' hidden'}>✕</button>
        </div>
        <div class="q-sessions-list" id="q-sessions-list">${sessionsListHtml}</div>
      </div>
    `;
    return;
  }

  // ЭКРАН 1: Начальное меню — Инкубатор / Саморазвитие / Аккордеоны категорий как в LiteEditor
  const sections = buildProjectAccordionSections(filteredRegular, { projectGroups, sectionOrder, favOrder });
  const hasFavorites = sections.some((s) => s.key === RAIL_FAV_KEY);

  const regularHtml = sections.length
    ? sections
        .map((sec, idx) => {
          const isCollapsed = isSectionCollapsed(sec.key, {
            groupOverrides,
            accordions,
            hasFavorites,
            index: idx,
            searchActive: Boolean(q),
          });
          const groupSessSum = sec.items.reduce(
            (sum, p) => sum + getProjectBadgeInfo(p, activeRuns, badgeSessions).sessionsCount,
            0
          );
          const itemsHtml = isCollapsed
            ? ''
            : sec.items
                .map((p) =>
                  renderProjectRow(p, {
                    subtitle: p.detachedFromEditor ? 'архив редактора' : '',
                  })
                )
                .join('');
          const isFavSec = sec.key === RAIL_FAV_KEY;
          return `
            <div class="q-pr-acc${isFavSec ? ' is-pinned' : ''}${isCollapsed ? ' is-closed' : ''}">
              <button
                type="button"
                class="q-pr-acc-head"
                data-rail-group="${esc(sec.key)}"
                aria-expanded="${isCollapsed ? 'false' : 'true'}"
              >
                <span class="q-pr-acc-name">${isFavSec ? '<span class="q-pr-acc-star">★</span> ' : ''}${esc(sec.label)}</span>
                <span class="q-pr-acc-right">
                  ${isCollapsed && groupSessSum > 0 ? `<span class="q-pr-sess-badge is-muted" title="Сессий в категории: ${groupSessSum}">${groupSessSum}</span>` : ''}
                  <span class="q-pr-acc-count">${sec.items.length}</span>
                  <span class="q-pr-acc-chev" aria-hidden="true">▾</span>
                </span>
              </button>
              ${itemsHtml ? `<div class="q-pr-acc-body">${itemsHtml}</div>` : ''}
            </div>
          `;
        })
        .join('')
    : `<div class="q-muted-sm q-pr-empty">${q ? 'Ничего не найдено' : 'Откройте проект в LiteEditor или создайте новый'}</div>`;

  const existingSearch = container.dataset.railMode === 'projects' ? container.querySelector('#q-pr-search') : null;
  const existingSys = container.dataset.railMode === 'projects' ? container.querySelector('.q-pr-system') : null;
  const existingList = container.dataset.railMode === 'projects' ? container.querySelector('.q-pr-list:not(.is-compact)') : null;

  if (existingSearch && existingSys && existingList) {
    existingSys.innerHTML = systemHtml;
    existingList.innerHTML = regularHtml;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (activeEl !== existingSearch && existingSearch.value !== String(searchText || '')) {
      existingSearch.value = String(searchText || '');
    }
    return;
  }

  container.dataset.railMode = 'projects';
  container.innerHTML = `
    <div class="q-pr-head">
      <span class="q-pr-title">Проекты</span>
      <button
        type="button"
        class="q-icon-btn"
        id="q-pr-collapse-btn"
        title="Свернуть боковую панель"
        aria-label="Переключить боковую панель"
      >◀</button>
    </div>
    <div class="q-pr-system">${systemHtml}</div>
    <div class="q-pr-divider"></div>
    <div class="q-pr-search-row">
      <input
        type="search"
        id="q-pr-search"
        class="q-pr-search-in"
        placeholder="Найти проект или категорию..."
        value="${esc(searchText || '')}"
        autocomplete="off"
      />
      <button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-pr-new-btn" title="Создать новый проект">+</button>
    </div>
    <div class="q-pr-list">${regularHtml}</div>
  `;
}
