// Bridge between the sandboxed renderer and the main process: window.lite.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// В сабфреймах (iframe) мост window.lite выдаётся ТОЛЬКО встроенной панели модуля (?embed=1):
// любые внешние/пользовательские iframe (превью HTML, blob:, data:, about:blank) его не получают.
function canExposeLiteBridge() {
  if (process.isMainFrame) return true;
  const loc = /** @type {{ href?: string } | undefined} */ (/** @type {any} */ (globalThis).location);
  const href = String((loc && loc.href) || '');
  return /^file:\/\/\/.*\/renderer\/module\.html\?[^#]*\bembed=1\b/i.test(href);
}

if (canExposeLiteBridge()) contextBridge.exposeInMainWorld('lite', {
  platform: process.platform,   // 'win32' | 'linux' | 'darwin' — для платформо-зависимого UI (выбор шелла)
  homeDir: (process.env && (process.env.HOME || process.env.USERPROFILE)) || '', // «~» в путях интерфейса (чип папки)
  termTrace: !!(process.env && process.env.LITE_TERM_TRACE === '1'), // диагностика тормозов терминала (renderer/termutil.js termTrace)
  openProject: () => ipcRenderer.invoke('dialog:openProject'),
  // Modern replacement for the deprecated File.path (Electron 32+ / Windows-safe).
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch (_) { return ''; } },
  pickDir: () => ipcRenderer.invoke('dialog:pickDir'),
  openInFileManager: (target) => ipcRenderer.invoke('shell:openPath', target),
  showItemInFolder: (target) => ipcRenderer.invoke('shell:showItemInFolder', target),
  copyFile: (target) => ipcRenderer.invoke('shell:copyFile', target),
  openInBrowser: (target) => ipcRenderer.invoke('shell:openInBrowser', target),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  copyText: (text) => ipcRenderer.send('clipboard:write', text),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  saveClipboardImage: (dir) => ipcRenderer.invoke('clipboard:saveImage', { dir }), // картинка из буфера → PNG; { path } | { empty }
  // Forward renderer-side errors/events to the main-process file log.
  log: (level, ...args) => ipcRenderer.send('log:renderer', { level, args }),

  // Локализация: словарь берём СИНХРОННО (до первого прохода по DOM — иначе
  // интерфейс мигнёт русским), смена языка приходит событием во все окна.
  i18n: {
    current: () => { try { return ipcRenderer.sendSync('i18n:current') || { code: 'ru', dict: {} }; } catch (_) { return { code: 'ru', dict: {} }; } },
    list: () => ipcRenderer.invoke('i18n:list'),
    set: (code) => ipcRenderer.invoke('i18n:set', { code }),
    openUserDir: () => ipcRenderer.invoke('i18n:openUserDir'),
    onChange: (cb) => {
      const h = (_e, p) => cb(p);
      ipcRenderer.on('i18n:changed', h);
      return () => ipcRenderer.removeListener('i18n:changed', h);
    },
  },

  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    maximizeToggle: () => ipcRenderer.send('win:maximizeToggle'),
    close: () => ipcRenderer.send('win:close'),
    show: () => ipcRenderer.send('win:show'),
    isMaximized: () => ipcRenderer.invoke('win:isMaximized'),
    growBy: (dx) => ipcRenderer.send('win:growBy', { dx }),
    resizeBy: (dx) => ipcRenderer.send('win:resizeBy', { dx }), // расширить ОКНО-отправитель (окна модулей)
    compact: (on, width, height) => ipcRenderer.send('win:compact', { on, width, height }), // ужать/вернуть окно (режим «минимализм»)
    onMaximizeChange: (cb) => {
      const h = (_e, v) => cb(v);
      ipcRenderer.on('win:maximized', h);
      return () => ipcRenderer.removeListener('win:maximized', h);
    },
    // Окно модуля просят закрыть (верхняя ✕ / Alt+F4 / ОС) — main ждёт подтверждения,
    // чтобы dirty-guard модуля успел спросить про несохранённые изменения. confirmClose() = «закрывай».
    onCloseRequest: (cb) => { const h = () => cb(); ipcRenderer.on('win:closeRequest', h); return () => ipcRenderer.removeListener('win:closeRequest', h); },
    confirmClose: () => ipcRenderer.send('win:confirmClose'),
    // Редактор закрывается (или ставит обновление) и сносит окна модулей в обход их dirty-guard.
    // Перед этим main спрашивает каждое окно: модуль дописывает то, что можно сохранить молча, и
    // отвечает списком того, что сохранить не удалось, — о нём редактор спросит человека.
    onQuitCheck: (cb) => { const h = (_e, p) => cb(p && p.id); ipcRenderer.on('win:quitCheck', h); return () => ipcRenderer.removeListener('win:quitCheck', h); },
    quitCheckReply: (id, unsaved) => ipcRenderer.send('win:quitCheckReply', { id, unsaved }),
  },

  tray: { update: (attention) => ipcRenderer.send('tray:update', { attention }) },

  // Окна модулей (v1.1+): открыть/сфокусировать, закрыть, подписка на набор открытых.
  module: {
    // arg — параметр открытия (простые данные): окно получит его через onArg (и уже открытое — тоже)
    open: (modId, arg) => ipcRenderer.send('module:open', { modId, arg }),
    ready: () => ipcRenderer.send('module:ready'),
    onArg: (cb) => { const h = (_e, a) => cb(a); ipcRenderer.on('module:arg', h); return () => ipcRenderer.removeListener('module:arg', h); },
    onOpenSet: (cb) => { const h = (_e, p) => cb(p && p.ids || []); ipcRenderer.on('module:openSet', h); return () => ipcRenderer.removeListener('module:openSet', h); },
  },

  // Кросс-оконная шина редактор↔окна модулей. Редактор пушит активный проект/настройки;
  // окно модуля их читает и подписывается на изменения.
  app: {
    setActiveProject: (info) => ipcRenderer.send('app:setActiveProject', info),
    getActiveProject: () => ipcRenderer.invoke('app:getActiveProject'),
    onActiveProject: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('app:activeProject', h); return () => ipcRenderer.removeListener('app:activeProject', h); },
    settingsChanged: (s) => ipcRenderer.send('app:settingsChanged', s),
    onSettingsChanged: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('app:settingsChanged', h); return () => ipcRenderer.removeListener('app:settingsChanged', h); },
    // Задачи (notes/<id>.json) изменены извне → редактор ретранслирует окну модуля «Задачи».
    notesChanged: (id) => ipcRenderer.send('app:notesChanged', { id }),
    onNotesChanged: (cb) => { const h = (_e, p) => cb(p && p.id); ipcRenderer.on('app:notesChanged', h); return () => ipcRenderer.removeListener('app:notesChanged', h); },
    // Календарь напоминаний (agenda/<id>.json) изменён (модуль или MCP-сервер) → редактор/окна модулей.
    agendaChanged: (id) => ipcRenderer.send('app:agendaChanged', { id }),
    onAgendaChanged: (cb) => { const h = (_e, p) => cb(p && p.id); ipcRenderer.on('app:agendaChanged', h); return () => ipcRenderer.removeListener('app:agendaChanged', h); },
    // Клик по нативному уведомлению напоминания → окно «Задачи» переключается на вкладку «Календарь».
    onAgendaFocus: (cb) => { const h = () => cb(); ipcRenderer.on('agenda:focus', h); return () => ipcRenderer.removeListener('agenda:focus', h); },
  },

  // Действия окна модуля над редактором (форвард через main). Send-side зовёт окно модуля,
  // on-side слушает редактор.
  editorBus: {
    openInViewer: (filePath, line) => ipcRenderer.send('editor:openInViewer', { path: filePath, line }),
    // Открыть ТЕКСТ в вивере: main пишет его во временный файл экспорта и роутит openInViewer
    // (результат SQL-запроса как CSV/JSON, кат файла из контейнера и т.п.).
    openTextInViewer: (name, content) => ipcRenderer.invoke('editor:openTextInViewer', { name, content }),
    sendToTerminal: (text) => ipcRenderer.send('editor:sendToTerminal', { text }),
    sendNoteToTerminal: (projId, text) => ipcRenderer.send('editor:sendNoteToTerminal', { projId, text }),
    refreshTree: () => ipcRenderer.send('editor:refreshTree', {}),
    viewerReady: () => ipcRenderer.send('editor:viewerReady', {}), // окно вивера готово → main флашит отложенные openInViewer
    focusGit: () => ipcRenderer.send('editor:focusGit', {}),       // редактор: открыть окно вивера на секции «Коммит»
    onFocusGit: (cb) => { const h = () => cb(); ipcRenderer.on('editor:focusGit', h); return () => ipcRenderer.removeListener('editor:focusGit', h); },
    refreshProjects: () => ipcRenderer.send('editor:refreshProjects', {}), // окно вивера (git) → редактор перерисовать список проектов
    onRefreshProjects: (cb) => { const h = () => cb(); ipcRenderer.on('editor:refreshProjects', h); return () => ipcRenderer.removeListener('editor:refreshProjects', h); },
    onOpenInViewer: (cb) => { const h = (_e, p) => cb(p && p.path, p && p.line); ipcRenderer.on('editor:openInViewer', h); return () => ipcRenderer.removeListener('editor:openInViewer', h); },
    onSendToTerminal: (cb) => { const h = (_e, p) => cb(p && p.text); ipcRenderer.on('editor:sendToTerminal', h); return () => ipcRenderer.removeListener('editor:sendToTerminal', h); },
    onSendNoteToTerminal: (cb) => { const h = (_e, p) => cb(p && p.projId, p && p.text); ipcRenderer.on('editor:sendNoteToTerminal', h); return () => ipcRenderer.removeListener('editor:sendNoteToTerminal', h); },
    onRefreshTree: (cb) => { const h = () => cb(); ipcRenderer.on('editor:refreshTree', h); return () => ipcRenderer.removeListener('editor:refreshTree', h); },
    dockFiles: (docked) => ipcRenderer.send('editor:dockFiles', { docked: !!docked }),
    filesDockState: (open) => ipcRenderer.send('editor:filesDockState', { open: !!open }),
    closeFilesDock: () => ipcRenderer.send('editor:closeFilesDock', {}),
    onEnsureFilesDock: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('editor:ensureFilesDock', h); return () => ipcRenderer.removeListener('editor:ensureFilesDock', h); },
    onJumpToSession: (cb) => { const h = (_e, p) => cb(p && p.projId, p && p.sid); ipcRenderer.on('editor:jumpToSession', h); return () => ipcRenderer.removeListener('editor:jumpToSession', h); },
    // Помодоро: оверлей отдыха в окне редактора. main шлёт состояние (показать/обновить/скрыть);
    // кнопка «Пропустить» с оверлея → пропустить текущую фазу (движок таймера в main).
    onRestGuard: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('editor:restGuard', h); return () => ipcRenderer.removeListener('editor:restGuard', h); },
    pomodoroSkip: () => ipcRenderer.send('editor:pomodoroSkip', {}),
  },

  // Помодоро: пульт окна модуля управляет долгоживущим движком таймера в main; onTick — снимок
  // состояния каждую секунду (и при каждом изменении фазы/паузы).
  pomodoro: {
    start: (tech) => ipcRenderer.invoke('pomodoro:start', { tech }),
    stop: () => ipcRenderer.invoke('pomodoro:stop'),
    pause: () => ipcRenderer.invoke('pomodoro:pause'),
    resume: () => ipcRenderer.invoke('pomodoro:resume'),
    skip: () => ipcRenderer.invoke('pomodoro:skip'),
    getState: () => ipcRenderer.invoke('pomodoro:getState'),
    history: () => ipcRenderer.invoke('pomodoro:history'),                                   // журнал завершённых помидоров
    exportTechs: (json, name) => ipcRenderer.invoke('pomodoro:exportFile', { json, name }),  // → {ok,file}|{canceled}|{ok:false,error}
    importTechs: () => ipcRenderer.invoke('pomodoro:importFile'),                            // → {ok,content}|{canceled}|{ok:false,error}
    onTick: (cb) => { const h = (_e, s) => cb(s || {}); ipcRenderer.on('pomodoro:tick', h); return () => ipcRenderer.removeListener('pomodoro:tick', h); },
    onLogChanged: (cb) => { const h = () => cb(); ipcRenderer.on('pomodoro:logChanged', h); return () => ipcRenderer.removeListener('pomodoro:logChanged', h); },
    onChime: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('pomodoro:chime', h); return () => ipcRenderer.removeListener('pomodoro:chime', h); }, // звон смены фазы (играет окно редактора)
  },

  store: {
    loadAll: (modId) => ipcRenderer.sendSync('store:loadAll', modId ? { modId: String(modId) } : undefined), // sync snapshot at startup (filtered per window)
    set: (key, value) => ipcRenderer.send('store:set', { key, value }),
    setSync: (key, value) => ipcRenderer.sendSync('store:setSync', { key, value }), // гарантированная запись (beforeunload)
    // Общий ключ settings пишут несколько окон: только изменённые поля (renderer/settings-sync.js),
    // main вливает их в файл и рассылает остальным окнам событием store:changed.
    patch: (key, set, unset) => ipcRenderer.send('store:patch', { key, set, unset }),
    onChanged: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('store:changed', h); return () => ipcRenderer.removeListener('store:changed', h); },
    notesGet: (id) => ipcRenderer.invoke('store:notesGet', id),
    notesSet: (id, notes) => ipcRenderer.invoke('store:notesSet', { id, notes }),
    agendaGet: (id) => ipcRenderer.invoke('store:agendaGet', id),               // Календарь: напоминания источника
    agendaSet: (id, agenda) => ipcRenderer.invoke('store:agendaSet', { id, agenda }),
    notesExport: (json, name) => ipcRenderer.invoke('notes:exportFile', { json, name }), // → {ok,file}|{canceled}|{error}
    notesImport: () => ipcRenderer.invoke('notes:importFile'),                            // → {ok,content}|{canceled}|{error}
  },

  // Календарь → агент: регистрация встроенного MCP-сервера напоминаний в Claude Code (scope local).
  agenda: {
    mcpConnect: (info) => ipcRenderer.invoke('agenda:mcpConnect', info),   // → {ok}|{ok:false,error,cmd}
    mcpCommand: (info) => ipcRenderer.invoke('agenda:mcpCommand', info),   // → {cmd, server}
  },

  logs: {
    list: () => ipcRenderer.invoke('logs:list'),
    read: (name) => ipcRenderer.invoke('logs:read', name),
    delete: (name) => ipcRenderer.invoke('logs:delete', name),
    clearOld: () => ipcRenderer.invoke('logs:clearOld'),
  },
  errors: {
    list: () => ipcRenderer.invoke('errors:list'),
    setStatus: (id, status, note, commit) => ipcRenderer.invoke('errors:setStatus', { id, status, note, commit }),
    clearResolved: () => ipcRenderer.invoke('errors:clearResolved'),
    setContext: (projectPath) => ipcRenderer.invoke('errors:setContext', projectPath),
    onChanged: (cb) => { const h = () => cb(); ipcRenderer.on('errors:changed', h); return () => ipcRenderer.removeListener('errors:changed', h); },
  },

  // Пользовательские модули (расширения): скан папки ~/.LiteEditorAI/modules + скаффолд нового модуля.
  ext: {
    scan: () => ipcRenderer.invoke('ext:scan'),
    scaffold: (opts) => ipcRenderer.invoke('ext:scaffold', opts),
  },

  openrouter: {
    models: (key) => ipcRenderer.invoke('openrouter:models', { key }),
    keyInfo: (key) => ipcRenderer.invoke('openrouter:keyInfo', { key }),
    histGet: (id) => ipcRenderer.invoke('openrouter:histGet', id),
    histSet: (id, messages) => ipcRenderer.invoke('openrouter:histSet', { id, messages }),
    chatStart: (opts) => ipcRenderer.send('openrouter:chatStart', opts),
    chatAbort: (reqId) => ipcRenderer.send('openrouter:chatAbort', { reqId }),
    onChunk: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('openrouter:chunk', h); return () => ipcRenderer.removeListener('openrouter:chunk', h); },
    onDone: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('openrouter:done', h); return () => ipcRenderer.removeListener('openrouter:done', h); },
    onError: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('openrouter:error', h); return () => ipcRenderer.removeListener('openrouter:error', h); },
  },

  // Обработка текста: дефолтная папка документов + прогон фрагмента через локального агента.
  tp: {
    run: (opts) => ipcRenderer.send('tp:run', opts),   // {reqId, agent, prompt, mode:'chat'|'agent', cwd}
    cancel: (reqId) => ipcRenderer.send('tp:cancel', { reqId }),
    onData: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('tp:data', h); return () => ipcRenderer.removeListener('tp:data', h); },
    onDone: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('tp:done', h); return () => ipcRenderer.removeListener('tp:done', h); },
    onError: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('tp:error', h); return () => ipcRenderer.removeListener('tp:error', h); },
    agents: () => ipcRenderer.invoke('tp:agents'),                   // → {ok,list:[{id,label}],file,raw}
    saveAgents: (text) => ipcRenderer.invoke('tp:saveAgents', { text }), // → {ok,list}|{ok:false,error}
    openFile: () => ipcRenderer.invoke('tp:openFile'),               // → {ok,file,name,content}|{canceled}|{ok:false,error}
    saveFileAs: (opts) => ipcRenderer.invoke('tp:saveFileAs', opts), // {content,name,ext} → {ok,file,name}|{canceled}|{ok:false,error}
  },

  // AI-DB chat (streaming, read-only SQL author) for the «Базы данных» module.
  dbai: {
    run: (reqId, agent, prompt, opts) => ipcRenderer.send('dbai:run', { ...(opts || {}), reqId, agent, prompt }),
    apiRun: (reqId, opts) => ipcRenderer.send('dbai:apiRun', { ...(opts || {}), reqId }),
    apiModels: (opts) => ipcRenderer.invoke('dbai:apiModels', opts || {}),
    agyModels: (opts) => ipcRenderer.invoke('dbai:agyModels', opts || {}),
    abort: (reqId) => ipcRenderer.send('dbai:abort', { reqId }),
    onData: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('dbai:data', h); return () => ipcRenderer.removeListener('dbai:data', h); },
    onDone: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('dbai:done', h); return () => ipcRenderer.removeListener('dbai:done', h); },
    onError: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('dbai:error', h); return () => ipcRenderer.removeListener('dbai:error', h); },
    onUsage: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('dbai:usage', h); return () => ipcRenderer.removeListener('dbai:usage', h); },
    sessionsGet: (connId) => ipcRenderer.invoke('dbai:sessionsGet', { connId }),
    sessionsSet: (connId, data) => ipcRenderer.invoke('dbai:sessionsSet', { connId, data }),
    sessionsDelete: (connId) => ipcRenderer.invoke('dbai:sessionsDelete', { connId }),
  },

  // «Анализ диалогов» — майнинг правил из транскриптов Claude Code (вкладка модуля «Контекст»).
  ctxmine: {
    scan: (projPath) => ipcRenderer.invoke('ctxmine:scan', { projPath }),
    analyze: (reqId, projPath, opts) => ipcRenderer.send('ctxmine:analyze', { reqId, projPath, ...(opts || {}) }),
    sessions: (projPath, done) => ipcRenderer.invoke('ctxmine:sessions', { projPath, done }),
    abort: (reqId) => ipcRenderer.send('ctxmine:abort', { reqId }),
    context: (projPath) => ipcRenderer.invoke('ctxmine:context', { projPath }), // → {global,project} тексты (дедуп B)
    apply: (projPath, items) => ipcRenderer.invoke('ctxmine:apply', { projPath, items }), // → {ok,applied,errors} (запись A)
    onProgress: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('ctxmine:progress', h); return () => ipcRenderer.removeListener('ctxmine:progress', h); },
    onResult: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('ctxmine:result', h); return () => ipcRenderer.removeListener('ctxmine:result', h); },
    onError: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('ctxmine:error', h); return () => ipcRenderer.removeListener('ctxmine:error', h); },
  },

  // «Контекст» — граф контекста агента (renderer/modules/contextgraph.js).
  // Память Claude Code (~/.claude/projects/<enc>/memory): список фактов, индекс, расхождения,
  // правка, удаление в корзину и восстановление. scope: 'project' | 'home' (память домашнего каталога).
  ctxmem: {
    list: (projPath, scope) => ipcRenderer.invoke('ctxmem:list', { projPath, scope }),
    // Удаление НЕ стирает: файл уезжает в ~/.claude/custom-trash-memory, строка вырезается из MEMORY.md.
    del: (projPath, scope, file) => ipcRenderer.invoke('ctxmem:delete', { projPath, scope, file }),
    trash: () => ipcRenderer.invoke('ctxmem:trash'),
    restore: (id) => ipcRenderer.invoke('ctxmem:restore', { id }),
    read: (projPath, scope, file) => ipcRenderer.invoke('ctxmem:read', { projPath, scope, file }),
    save: (projPath, scope, file, text) => ipcRenderer.invoke('ctxmem:save', { projPath, scope, file, text }),
  },
  // Файлы настроек Claude Code: <proj>/.claude (scope 'project') и ~/.claude (scope 'home').
  // Запись всегда сначала кладёт копию в ~/.claude/custom-backups (ротация 10 на путь).
  ctxfs: {
    tree: (scope, projPath) => ipcRenderer.invoke('ctxfs:tree', { scope, projPath }),
    // offset/limit — окно чтения больших файлов (границы подтягиваются к переводам строк)
    read: (scope, projPath, rel, offset, limit) => ipcRenderer.invoke('ctxfs:read', { scope, projPath, rel, offset, limit }),
    write: (scope, projPath, rel, text) => ipcRenderer.invoke('ctxfs:write', { scope, projPath, rel, text }),
    artifactState: (scope, projPath, items) => ipcRenderer.invoke('ctxfs:artifactState', { scope, projPath, items }),
    createArtifact: (opts) => ipcRenderer.invoke('ctxfs:createArtifact', opts),
    hookStub: (title, detail) => ipcRenderer.invoke('ctxfs:hookStub', { title, detail }),
    shcheck: (scope, projPath, rel) => ipcRenderer.invoke('ctxfs:shcheck', { scope, projPath, rel }),
  },
  // История копий (общая для памяти и файлов .claude)
  ctxbk: {
    list: (file) => ipcRenderer.invoke('ctxbk:list', { file }),
    read: (id) => ipcRenderer.invoke('ctxbk:read', { id }),
    restore: (id) => ipcRenderer.invoke('ctxbk:restore', { id }),
  },
  // Канва CLAUDE.md: файл — единственный носитель текста, модуль хранит только раскладку.
  ctx: {
    state: (projId, projPath) => ipcRenderer.invoke('ctx:state', { projId, projPath }),
    save: (opts) => ipcRenderer.invoke('ctx:save', opts),               // пишет файл целиком + копия в историю
    layout: (projId, graph) => ipcRenderer.invoke('ctx:layout', { projId, graph }),
    points: (projId) => ipcRenderer.invoke('ctx:points', { projId }),
    pointRead: (projId, id) => ipcRenderer.invoke('ctx:pointRead', { projId, id }),
    pointDelete: (projId, id) => ipcRenderer.invoke('ctx:pointDelete', { projId, id }),
    pointLock: (projId, id, locked) => ipcRenderer.invoke('ctx:pointLock', { projId, id, locked }),
    pointNote: (projId, id, note) => ipcRenderer.invoke('ctx:pointNote', { projId, id, note }),
    watchOutputs: (projId, projPath) => ipcRenderer.send('ctx:watchOutputs', { projId, projPath }),
    unwatchOutputs: (projId) => ipcRenderer.send('ctx:unwatchOutputs', { projId }),
    onOutputChanged: (cb) => { const h = (_e, d) => cb(d); ipcRenderer.on('ctx:outputChanged', h); return () => ipcRenderer.removeListener('ctx:outputChanged', h); },
  },

  // Самообновление. Скачивание и подмена каталога живут в main (lib/updater.js) — рендерер только
  // нажимает кнопки и отражает фазу: загрузка идёт долго и не должна зависеть от жизни фрейма.
  update: {
    check: () => ipcRenderer.invoke('update:check'),      // → {tag,name,notes,url,newer,install,asset} | {error}
    state: () => ipcRenderer.invoke('update:state'),      // текущая фаза (пережила перезагрузку рендерера)
    download: () => ipcRenderer.invoke('update:download'),// скачать + распаковать → { ok, tag } | { ok:false, error }
    cancel: () => ipcRenderer.invoke('update:cancel'),
    install: () => ipcRenderer.invoke('update:install'),  // применить и перезапустить (ответа обычно нет — процесс выходит)
    onState: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('update:state', h); return () => ipcRenderer.removeListener('update:state', h); },
  },

  settings: {
    export: () => ipcRenderer.invoke('settings:export'),  // → { ok, file, dir } | { canceled } | { error }
    import: () => ipcRenderer.invoke('settings:import'),  // → { ok, file } | { canceled } | { error }
  },


  audit: {
    scan: (root, opts) => ipcRenderer.invoke('audit:scan', { root, opts }), // → агрегаты | { error }
    export: (content, defaultName) => ipcRenderer.invoke('audit:export', { content, defaultName }), // → {ok,file}|{canceled}|{error}
  },
  // Монитор ресурсов: снимок Electron-процессов + деревьев PTY (окно-модуль «Монитор»).
  monitor: {
    sample: () => ipcRenderer.invoke('monitor:sample'), // → { ok, ts, editor:{procs,totalMem,totalCpu}, pty:{procs,totalMem,totalCpu,note} }
  },
  // «Сейф паролей»: расшифровка/копирование в main; пароли записей в рендерер не уходят.
  keepass: {
    pick: () => ipcRenderer.invoke('keepass:pick'),                          // выбрать файл → {ok,path,name}|{canceled}
    open: (p, password) => ipcRenderer.invoke('keepass:open', { path: p, password }), // → {ok,name,entries:[{id,title,username,url,group,fields}]}|{ok:false,error}
    reveal: (id, field) => ipcRenderer.invoke('keepass:reveal', { id, field }),       // показать конкретное поле → {ok,value}
    copy: (id, field) => ipcRenderer.invoke('keepass:copy', { id, field }),           // скопировать поле в буфер (авто-очистка) → {ok}
    lock: () => ipcRenderer.send('keepass:lock'),                            // стереть базу из памяти main
    // Шов «из сейфа» для форм подключений (db/rmq/kafka/rh): статус открытой базы, метаданные
    // записей, креды записи (login+password — как ручной ввод в форму) и добавление записи.
    status: () => ipcRenderer.invoke('keepass:status'),                      // → {open,name}
    entries: () => ipcRenderer.invoke('keepass:entries'),                    // метаданные записей открытой базы → {ok,name,entries}
    cred: (id) => ipcRenderer.invoke('keepass:cred', { id }),                // → {ok,username,password,url}
    add: (entry) => ipcRenderer.invoke('keepass:add', entry),                // {title,username,password,url,notes} → {ok}
  },
  // Мониторинг сайтов (target → checks): цели + чеки над URL, фоновые проверки, сэмпл/предпросмотр.
  // «Серверы» (lib/servers.js): дашборд серверов по SSH-профилям «Удалённых хостов».
  servers: {
    list: () => ipcRenderer.invoke('servers:list'),
    save: (server) => ipcRenderer.invoke('servers:save', { server }),
    remove: (id) => ipcRenderer.invoke('servers:remove', { id }),
    reorder: (ids) => ipcRenderer.invoke('servers:reorder', { ids }),
    refresh: (id, level) => ipcRenderer.invoke('servers:refresh', { id, level }),
    history: (id) => ipcRenderer.invoke('servers:history', { id }),
    units: (id) => ipcRenderer.invoke('servers:units', { id }),
    mute: (id, key, hours) => ipcRenderer.invoke('servers:mute', { id, key, hours }),
    subscribe: (focus) => ipcRenderer.invoke('servers:subscribe', { focus }),
    unsubscribe: () => ipcRenderer.invoke('servers:unsubscribe'),
    ctrAction: (id, engine, ctrId, action) => ipcRenderer.invoke('servers:ctrAction', { id, engine, ctrId, action }),
    ctrLogs: (id, engine, ctrId, tail) => ipcRenderer.invoke('servers:ctrLogs', { id, engine, ctrId, tail }),
    unitAction: (id, unit, user, action) => ipcRenderer.invoke('servers:unitAction', { id, unit, user, action }),
    unitStatus: (id, unit, user) => ipcRenderer.invoke('servers:unitStatus', { id, unit, user }),
    journal: (id, opts) => ipcRenderer.invoke('servers:journal', { id, ...(opts || {}) }),
    du: (id, dir, sudo) => ipcRenderer.invoke('servers:du', { id, dir, sudo }),
    engineDf: (id, engine) => ipcRenderer.invoke('servers:engineDf', { id, engine }),
    reboot: (id) => ipcRenderer.invoke('servers:reboot', { id }),
    egress: (id, ip) => ipcRenderer.invoke('servers:egress', { id, ip }),
    ipLabel: (id, ip, label) => ipcRenderer.invoke('servers:ipLabel', { id, ip, label }),
    projectSave: (id, key, patch, remove) => ipcRenderer.invoke('servers:projectSave', { id, key, patch, remove }),
    projectCommand: (id, key, action) => ipcRenderer.invoke('servers:projectCommand', { id, key, action }),
    projectAction: (id, key, action) => ipcRenderer.invoke('servers:projectAction', { id, key, action }),
    projectLogs: (id, key, tail) => ipcRenderer.invoke('servers:projectLogs', { id, key, tail }),
    certCheck: (id) => ipcRenderer.invoke('servers:certCheck', { id }),
    agentInstall: (id) => ipcRenderer.invoke('servers:agentInstall', { id }),
    agentUninstall: (id) => ipcRenderer.invoke('servers:agentUninstall', { id }),
    agentSync: (id) => ipcRenderer.invoke('servers:agentSync', { id }),
    onUpdate: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('servers:update', h); return () => ipcRenderer.removeListener('servers:update', h); },
    onList: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('servers:list', h); return () => ipcRenderer.removeListener('servers:list', h); },
  },
  sitemon: {
    list: () => ipcRenderer.invoke('sitemon:list'),
    addTarget: (opts) => ipcRenderer.invoke('sitemon:addTarget', opts || {}),
    editTarget: (id, patch) => ipcRenderer.invoke('sitemon:editTarget', { id, ...(patch || {}) }),
    removeTarget: (id) => ipcRenderer.invoke('sitemon:removeTarget', { id }),
    addCheck: (targetId, check) => ipcRenderer.invoke('sitemon:addCheck', { targetId, check }),
    editCheck: (targetId, checkId, patch) => ipcRenderer.invoke('sitemon:editCheck', { targetId, checkId, patch }),
    removeCheck: (targetId, checkId) => ipcRenderer.invoke('sitemon:removeCheck', { targetId, checkId }),
    checkNow: (id) => ipcRenderer.invoke('sitemon:checkNow', { id }),
    sample: (opts) => ipcRenderer.invoke('sitemon:sample', opts || {}),
    dryRun: (opts) => ipcRenderer.invoke('sitemon:dryRun', opts || {}),
    onUpdate: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('sitemon:update', h); return () => ipcRenderer.removeListener('sitemon:update', h); },
  },
  // Заставка «матрица»: репорт активности (любое окно) + команда вкл/выкл от main по бездействию.
  screensaver: {
    activity: () => ipcRenderer.send('screensaver:activity'),
    onSet: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('screensaver:set', h); return () => ipcRenderer.removeListener('screensaver:set', h); },
  },

  // IterFlow — таск-трекер исполнителя через /api/editor/* (см. renderer/modules/iterflow.js).
  // Все ответы — { ok, data } | { ok:false, error[, unauth] }. Токен живёт в main, сюда не приходит.
  iterflow: {
    login: (email, password) => ipcRenderer.invoke('iterflow:login', { email, password }), // → {ok,data:{user,profiles,teams}}
    logout: () => ipcRenderer.invoke('iterflow:logout'),
    session: () => ipcRenderer.invoke('iterflow:session'),                                  // → {ok,data:{authed,user?,profiles?,teams?}}
    counterparties: (ctx) => ipcRenderer.invoke('iterflow:counterparties', { ctx }),        // ctx = 'solo:<id>' | 'team:<id>'
    counterpartyProjects: (cpId) => ipcRenderer.invoke('iterflow:counterpartyProjects', { cpId }),
    projectIterations: (projectId) => ipcRenderer.invoke('iterflow:projectIterations', { projectId }),
    iterationTasks: (iterationId) => ipcRenderer.invoke('iterflow:iterationTasks', { iterationId }),
    setTaskKanban: (taskId, status) => ipcRenderer.invoke('iterflow:setTaskKanban', { taskId, status }), // только active + исполнитель
    projectNotes: (projectId) => ipcRenderer.invoke('iterflow:projectNotes', { projectId }),         // туду (веб-cookie)
    projectMessages: (projectId) => ipcRenderer.invoke('iterflow:projectMessages', { projectId }),   // общий чат (веб-cookie)
    // CRUD + жизненный цикл — через веб-cookie (editor-группа write не умеет). web401 → перелогин.
    createIteration: (projectId, body) => ipcRenderer.invoke('iterflow:createIteration', { projectId, body }),
    renameIteration: (id, title) => ipcRenderer.invoke('iterflow:renameIteration', { id, title }),
    setIterationDeadline: (id, deadline) => ipcRenderer.invoke('iterflow:setIterationDeadline', { id, deadline }),
    deleteIteration: (id) => ipcRenderer.invoke('iterflow:deleteIteration', { id }),
    iterationStage: (id, action, body) => ipcRenderer.invoke('iterflow:iterationStage', { id, action, body }),
    createTask: (iterationId, body) => ipcRenderer.invoke('iterflow:createTask', { iterationId, body }),
    updateTask: (id, body) => ipcRenderer.invoke('iterflow:updateTask', { id, body }),
    toggleTaskDone: (id) => ipcRenderer.invoke('iterflow:toggleTaskDone', { id }),
    deleteTask: (id) => ipcRenderer.invoke('iterflow:deleteTask', { id }),
    createNote: (projectId, body) => ipcRenderer.invoke('iterflow:createNote', { projectId, body }),
    updateNote: (noteId, body) => ipcRenderer.invoke('iterflow:updateNote', { noteId, body }),
    deleteNote: (noteId) => ipcRenderer.invoke('iterflow:deleteNote', { noteId }),
  },

  seo: {
    scan: (url) => ipcRenderer.invoke('seo:scan', { url }),                     // → быстрый отчёт (Node) | { error }
    render: (url) => ipcRenderer.invoke('seo:render', { url }),                 // → глубокий аудит (скрытый Chromium): DOM/метрики/сеть/скриншоты
    links: (urls, base) => ipcRenderer.invoke('seo:links', { urls, base }),     // → { checked, broken[] } проверка ссылок (отдельный этап)
    devServers: () => ipcRenderer.invoke('seo:devServers'),                     // → { ports:[...] } локальные dev-серверы
    export: (content, defaultName) => ipcRenderer.invoke('seo:export', { content, defaultName }), // → {ok,file}|{canceled}|{error}
  },

  git: {
    status: (root) => ipcRenderer.invoke('git:status', root),
    fileDiff: (root, file) => ipcRenderer.invoke('git:fileDiff', { root, file }),
    info: (root) => ipcRenderer.invoke('git:info', root),
    log: (root, limit) => ipcRenderer.invoke('git:log', { root, limit }),
    // «Граф Git»: история порциями (opts: { skip, limit, remotes, tags }), подпись ref'ов, детали коммита
    graph: (root, opts) => ipcRenderer.invoke('git:graph', { root, ...(opts || {}) }),
    refsSig: (root) => ipcRenderer.invoke('git:refsSig', root),
    commitDetail: (root, hash) => ipcRenderer.invoke('git:commitDetail', { root, hash }),
    init: (root) => ipcRenderer.invoke('git:init', root),
    clone: (root, url) => ipcRenderer.invoke('git:clone', { root, url }),
    commit: (root, message, push, files, amend) => ipcRenderer.invoke('git:commit', { root, message, push, files, amend }),
    lastMessage: (root) => ipcRenderer.invoke('git:lastMessage', root),
    fileLog: (root, file, limit) => ipcRenderer.invoke('git:fileLog', { root, file, limit }),
    cherryPick: (root, hash) => ipcRenderer.invoke('git:cherryPick', { root, hash }),
    revertCommit: (root, hash) => ipcRenderer.invoke('git:revertCommit', { root, hash }),
    commitMsg: (root, hash) => ipcRenderer.invoke('git:commitMsg', { root, hash }),
    add: (root, files) => ipcRenderer.invoke('git:add', { root, files }),
    conflicts: (root) => ipcRenderer.invoke('git:conflicts', root),
    merge: (root, branch) => ipcRenderer.invoke('git:merge', { root, branch }),
    mergeAbort: (root) => ipcRenderer.invoke('git:mergeAbort', root),
    push: (root) => ipcRenderer.invoke('git:push', root),
    pull: (root) => ipcRenderer.invoke('git:pull', root),
    fetch: (root) => ipcRenderer.invoke('git:fetch', root),
    checkout: (root, branch) => ipcRenderer.invoke('git:checkout', { root, branch }),
    branchUpdate: (root, branch, current) => ipcRenderer.invoke('git:branchUpdate', { root, branch, current }),
    branchCreate: (root, name, base, checkout) => ipcRenderer.invoke('git:branchCreate', { root, name, base, checkout }),
    discardFile: (root, file) => ipcRenderer.invoke('git:discardFile', { root, file }),
    discardAll: (root) => ipcRenderer.invoke('git:discardAll', root),
    stash: (root) => ipcRenderer.invoke('git:stash', root),
    blame: (root, file) => ipcRenderer.invoke('git:blame', { root, file }), // A7: пер-строчный git blame
    revertHunk: (root, patch) => ipcRenderer.invoke('git:revertHunk', { root, patch }), // C18: откат ханка
    // stash-управление (PhpStorm-style: список + просмотр файлов + apply/pop/drop по индексу)
    stashList: (root) => ipcRenderer.invoke('git:stashList', root),
    stashShow: (root, index) => ipcRenderer.invoke('git:stashShow', { root, index }),
    stashApply: (root, index) => ipcRenderer.invoke('git:stashApply', { root, index }),
    stashPopIndex: (root, index) => ipcRenderer.invoke('git:stashPopIndex', { root, index }),
    stashDrop: (root, index) => ipcRenderer.invoke('git:stashDrop', { root, index }),
    // лог: файлы коммита (дерево) + дифф файла в коммите
    commitFiles: (root, hash, firstParent) => ipcRenderer.invoke('git:commitFiles', { root, hash, firstParent }),
    commitFileDiff: (root, hash, file, firstParent) => ipcRenderer.invoke('git:commitFileDiff', { root, hash, file, firstParent }),
    // пары «до/после» для side-by-side диффа
    filePair: (root, file) => ipcRenderer.invoke('git:filePair', { root, file }),
    commitFilePair: (root, hash, file) => ipcRenderer.invoke('git:commitFilePair', { root, hash, file }),
    // ветки (local+remote) + операции PhpStorm-style
    branches: (root) => ipcRenderer.invoke('git:branches', root),
    branchRename: (root, from, to) => ipcRenderer.invoke('git:branchRename', { root, from, to }),
    branchDelete: (root, name, force) => ipcRenderer.invoke('git:branchDelete', { root, name, force }),
    branchPush: (root, name) => ipcRenderer.invoke('git:branchPush', { root, name }),
    checkoutRemote: (root, remoteBranch) => ipcRenderer.invoke('git:checkoutRemote', { root, remoteBranch }),
    rebaseOnto: (root, onto) => ipcRenderer.invoke('git:rebaseOnto', { root, onto }),
    rebaseAbort: (root) => ipcRenderer.invoke('git:rebaseAbort', root),
    pullMerge: (root, remoteBranch) => ipcRenderer.invoke('git:pullMerge', { root, remoteBranch }),
    pullRebase: (root, remoteBranch) => ipcRenderer.invoke('git:pullRebase', { root, remoteBranch }),
    branchCompare: (root, branch) => ipcRenderer.invoke('git:branchCompare', { root, branch }),
    branchDiffWorktree: (root, branch) => ipcRenderer.invoke('git:branchDiffWorktree', { root, branch }),
  },

  containers: {
    detect: () => ipcRenderer.invoke('containers:detect'),
    list: (engine, opts) => ipcRenderer.invoke('containers:list', { engine, ...(opts || {}) }),
    action: (engine, kind, action, id) => ipcRenderer.invoke('containers:action', { engine, kind, action, id }),
    bulk: (engine, action, ids) => ipcRenderer.invoke('containers:bulk', { engine, action, ids }),
    logsStart: (engine, id, streamId, tail) => ipcRenderer.invoke('containers:logsStart', { engine, id, streamId, tail }),
    logsStop: (streamId) => ipcRenderer.send('containers:logsStop', { streamId }),
    onLogsData: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('containers:logsData', h); return () => ipcRenderer.removeListener('containers:logsData', h); },
    onLogsExit: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('containers:logsExit', h); return () => ipcRenderer.removeListener('containers:logsExit', h); },
    execStart: (engine, id, execId, cols, rows) => ipcRenderer.invoke('containers:execStart', { engine, id, execId, cols, rows }),
    execWrite: (execId, data) => ipcRenderer.send('containers:execWrite', { execId, data }),
    execResize: (execId, cols, rows) => ipcRenderer.send('containers:execResize', { execId, cols, rows }),
    execKill: (execId) => ipcRenderer.send('containers:execKill', { execId }),
    onExecData: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('containers:execData', h); return () => ipcRenderer.removeListener('containers:execData', h); },
    onExecExit: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('containers:execExit', h); return () => ipcRenderer.removeListener('containers:execExit', h); },
    inspectDb: (engine, id) => ipcRenderer.invoke('containers:inspectDb', { engine, id }), // заготовка подключения к БД контейнера
    inspectMq: (engine, id) => ipcRenderer.invoke('containers:inspectMq', { engine, id }), // заготовка профиля RabbitMQ контейнера
    inspectStorage: (engine, id) => ipcRenderer.invoke('containers:inspectStorage', { engine, id }), // заготовка S3-подключения MinIO-контейнера
    inspectKafka: (engine, id) => ipcRenderer.invoke('containers:inspectKafka', { engine, id }), // заготовка профиля Kafka контейнера
    inspectWeb: (engine, id) => ipcRenderer.invoke('containers:inspectWeb', { engine, id }), // URL веб-интерфейса контейнера (→ «Мониторинг сайтов»)
    // Файлы контейнера (exec ls/cat): листинг каталога и открытие файла в вивере (tmp-копия, read-only).
    fsList: (engine, id, path) => ipcRenderer.invoke('containers:fsList', { engine, id, path }),
    fsOpenInViewer: (engine, id, path) => ipcRenderer.invoke('containers:fsOpenInViewer', { engine, id, path }),
    // Удалённый контекст: контейнеры хоста по SSH (туннель до docker/podman-сокета в main).
    remoteSet: (rhId, engine) => ipcRenderer.invoke('containers:remoteSet', { rhId, engine }), // rhId=null → назад; engine — явный выбор при двух сокетах
    remoteStatus: () => ipcRenderer.invoke('containers:remoteStatus'),           // → {rhId,name}|{rhId:null}
    remoteFix: (rhId, fix) => ipcRenderer.invoke('containers:remoteFix', { rhId, fix }), // «починить по SSH»: fix из белого списка main (доступ к сокету через sudo)
  },

  db: {
    list: () => ipcRenderer.invoke('db:list'),
    save: (conn) => ipcRenderer.invoke('db:save', { conn }),
    delete: (id) => ipcRenderer.invoke('db:delete', { id }),
    test: (conn) => ipcRenderer.invoke('db:test', { conn }),
    schema: (id) => ipcRenderer.invoke('db:schema', { id }),
    tableData: (id, schema, table, opts) => ipcRenderer.invoke('db:tableData', { id, schema, table, ...(opts || {}) }),
    tableMeta: (id, schema, table) => ipcRenderer.invoke('db:tableMeta', { id, schema, table }),
    relations: (id) => ipcRenderer.invoke('db:relations', { id }),
    columns: (id) => ipcRenderer.invoke('db:columns', { id }),
    objects: (id) => ipcRenderer.invoke('db:objects', { id }),
    objectDdl: (id, schema, name, kind) => ipcRenderer.invoke('db:objectDdl', { id, schema, name, kind }),
    objectInfo: (id, schema, table) => ipcRenderer.invoke('db:objectInfo', { id, schema, table }),
    fetchAll: (id, schema, table, opts) => ipcRenderer.invoke('db:fetchAll', { id, schema, table, ...(opts || {}) }),
    cancel: (id) => ipcRenderer.invoke('db:cancel', { id }),
    transaction: (id, statements) => ipcRenderer.invoke('db:transaction', { id, statements }),
    ping: (id) => ipcRenderer.invoke('db:ping', { id }),
    reconnect: (id) => ipcRenderer.invoke('db:reconnect', { id }),
    query: (id, sql) => ipcRenderer.invoke('db:query', { id, sql }),
    queryRo: (id, sql, opts) => ipcRenderer.invoke('db:queryRo', { id, sql, ...(opts || {}) }),
    saveText: (defaultName, text) => ipcRenderer.invoke('db:saveText', { defaultName, text }),
    openText: () => ipcRenderer.invoke('db:openText'),
    chooseDir: () => ipcRenderer.invoke('db:chooseDir'),
    // «Контейнеры» → «Базы данных»: маршрут через main (окно БД откроется само, очередь до готовности)
    openFromContainer: (payload) => ipcRenderer.send('db:openFromContainer', payload),
    onOpenFromContainer: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('db:openFromContainer', h); return () => ipcRenderer.removeListener('db:openFromContainer', h); },
    panelReady: () => ipcRenderer.send('db:panelReady'),
    // Вивер → «Базы данных»: выполнить SQL на выбранном подключении (та же очередь до готовности окна)
    openSql: (connId, sql) => ipcRenderer.send('db:openSql', { connId, sql }),
    onOpenSql: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('db:openSql', h); return () => ipcRenderer.removeListener('db:openSql', h); },
  },
  // Jira module — мульти-аккаунт + REST API v2 (lib/jira.js). Токен наружу не отдаётся:
  // в списке аккаунтов приходит только флаг hasToken.
  jira: {
    list: () => ipcRenderer.invoke('jira:list'),
    save: (account) => ipcRenderer.invoke('jira:save', { account }),
    delete: (id) => ipcRenderer.invoke('jira:delete', { id }),
    test: (account) => ipcRenderer.invoke('jira:test', { account }),
    searchAll: (ids, preset, jql, limit) => ipcRenderer.invoke('jira:searchAll', { ids, preset, jql, limit }),
    issue: (id, key) => ipcRenderer.invoke('jira:issue', { id, key }),
    boards: (id, withIssues) => ipcRenderer.invoke('jira:boards', { id, withIssues }),
    meta: (id) => ipcRenderer.invoke('jira:meta', { id }),
    fields: (id) => ipcRenderer.invoke('jira:fields', { id }),
    transition: (id, key, transitionId, fields) => ipcRenderer.invoke('jira:transition', { id, key, transitionId, fields }),
    comment: (id, key, body) => ipcRenderer.invoke('jira:comment', { id, key, body }),
    recon: (id, withTexts) => ipcRenderer.invoke('jira:recon', { id, withTexts }),
    reconSave: (report) => ipcRenderer.invoke('jira:reconSave', { report }),
  },
  // RabbitMQ module — server profiles + management HTTP API (lib/rmq.js).
  rmq: {
    list: () => ipcRenderer.invoke('rmq:list'),
    save: (conn) => ipcRenderer.invoke('rmq:save', { conn }),
    delete: (id) => ipcRenderer.invoke('rmq:delete', { id }),
    test: (conn) => ipcRenderer.invoke('rmq:test', { conn }),
    overview: (id, age) => ipcRenderer.invoke('rmq:overview', { id, age }),
    vhosts: (id) => ipcRenderer.invoke('rmq:vhosts', { id }),
    queues: (id, vhost, spark) => ipcRenderer.invoke('rmq:queues', { id, vhost, spark }),
    exchanges: (id, vhost) => ipcRenderer.invoke('rmq:exchanges', { id, vhost }),
    connections: (id) => ipcRenderer.invoke('rmq:connections', { id }),
    peek: (id, vhost, queue, count) => ipcRenderer.invoke('rmq:peek', { id, vhost, queue, count }),
    publish: (id, vhost, exchange, routingKey, payload, properties) => ipcRenderer.invoke('rmq:publish', { id, vhost, exchange, routingKey, payload, properties }),
    purge: (id, vhost, queue) => ipcRenderer.invoke('rmq:purge', { id, vhost, queue }),
    deleteQueue: (id, vhost, queue) => ipcRenderer.invoke('rmq:deleteQueue', { id, vhost, queue }),
    killConnection: (id, name) => ipcRenderer.invoke('rmq:killConnection', { id, name }),
    // live-tail exchange: временная очередь → стрим сообщений в окно
    tailStart: (id, vhost, exchange, routingKey, streamId) => ipcRenderer.invoke('rmq:tailStart', { id, vhost, exchange, routingKey, streamId }),
    tailStop: (streamId) => ipcRenderer.send('rmq:tailStop', { streamId }),
    onTailData: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('rmq:tailData', h); return () => ipcRenderer.removeListener('rmq:tailData', h); },
    onTailExit: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('rmq:tailExit', h); return () => ipcRenderer.removeListener('rmq:tailExit', h); },
    // «Контейнеры» → RabbitMQ: маршрут через main (окно откроется само, очередь до готовности)
    openFromContainer: (payload) => ipcRenderer.send('rmq:openFromContainer', payload),
    onOpenFromContainer: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('rmq:openFromContainer', h); return () => ipcRenderer.removeListener('rmq:openFromContainer', h); },
    panelReady: () => ipcRenderer.send('rmq:panelReady'),
  },
  // «Внешние хранилища» — подключения (scope проект/общие) + адаптер S3 (lib/storage.js).
  storage: {
    list: () => ipcRenderer.invoke('st:list'),
    save: (conn) => ipcRenderer.invoke('st:save', { conn }),
    delete: (id) => ipcRenderer.invoke('st:delete', { id }),
    setScope: (id, scope) => ipcRenderer.invoke('st:setScope', { id, scope }),
    test: (conn) => ipcRenderer.invoke('st:test', { conn }),
    buckets: (id) => ipcRenderer.invoke('st:buckets', { id }),
    ls: (id, bucket, prefix, token) => ipcRenderer.invoke('st:ls', { id, bucket, prefix, token }),
    exists: (id, bucket, keys) => ipcRenderer.invoke('st:exists', { id, bucket, keys }),   // какие ключи уже есть (HEAD)
    read: (id, bucket, key) => ipcRenderer.invoke('st:read', { id, bucket, key }),
    presign: (id, bucket, key, ttl, method) => ipcRenderer.invoke('st:presign', { id, bucket, key, ttl, method }),
    publicUrl: (id, bucket, key) => ipcRenderer.invoke('st:publicUrl', { id, bucket, key }),
    aclGet: (id, bucket, key) => ipcRenderer.invoke('st:aclGet', { id, bucket, key }),
    aclSet: (id, bucket, key, pub) => ipcRenderer.invoke('st:aclSet', { id, bucket, key, public: pub }),
    mkdir: (id, bucket, prefix) => ipcRenderer.invoke('st:mkdir', { id, bucket, prefix }),
    rename: (id, bucket, from, to) => ipcRenderer.invoke('st:rename', { id, bucket, from, to }),
    copy: (id, bucket, from, to) => ipcRenderer.invoke('st:copy', { id, bucket, from, to }),
    remove: (id, bucket, keys) => ipcRenderer.invoke('st:remove', { id, bucket, keys }),
    removePrefix: (id, bucket, prefix) => ipcRenderer.invoke('st:removePrefix', { id, bucket, prefix }),
    // передачи: старт → прогресс событиями в это окно, отмена по opId
    upload: (id, bucket, key, filePath, opId) => ipcRenderer.invoke('st:upload', { id, bucket, key, filePath, opId }),
    download: (id, bucket, key, destPath, opId) => ipcRenderer.invoke('st:download', { id, bucket, key, destPath, opId }),
    downloadPrefix: (id, bucket, prefix, destDir, opId) => ipcRenderer.invoke('st:downloadPrefix', { id, bucket, prefix, destDir, opId }),
    stage: (id, bucket, key) => ipcRenderer.invoke('st:stage', { id, bucket, key }), // объект → tmp-файл (для вивера редактора)
    cancel: (opId) => ipcRenderer.send('st:cancel', { opId }),
    onProgress: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('st:progress', h); return () => ipcRenderer.removeListener('st:progress', h); },
    onDone: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('st:done', h); return () => ipcRenderer.removeListener('st:done', h); },
    onOpErr: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('st:opErr', h); return () => ipcRenderer.removeListener('st:opErr', h); },
    pickUploads: () => ipcRenderer.invoke('st:pickUploads'),
    pickDownloadDir: () => ipcRenderer.invoke('st:pickDownloadDir'),
    // «Контейнеры» → «Внешние хранилища»: маршрут через main (окно откроется само, очередь до готовности)
    openFromContainer: (payload) => ipcRenderer.send('st:openFromContainer', payload),
    onOpenFromContainer: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('st:openFromContainer', h); return () => ipcRenderer.removeListener('st:openFromContainer', h); },
    panelReady: () => ipcRenderer.send('st:panelReady'),
  },
  // Kafka module — cluster profiles + kafkajs admin/consumer/producer (lib/kafka.js).
  // «Озвучка»: синтез речи python-сайдкаром (lib/tts.js), слежение за буфером обмена и приём
  // текста из контекстного меню терминала. Аудио приходит WAV-байтами — играет WebAudio в модуле.
  tts: {
    state: (fresh) => ipcRenderer.invoke('tts:state', { fresh: !!fresh }),   // fresh — перепроверить интерпретатор, не верить прошлому ответу                                  // движок найден? какие голоса?
    warmup: () => ipcRenderer.invoke('tts:warmup'),                                // поднять сайдкар заранее
    speak: (text, voice, rate) => ipcRenderer.invoke('tts:speak', { text, voice, rate }), // → {ok,wav,dur}|{ok:false,error}
    pick: (what) => ipcRenderer.invoke('tts:pick', what),                          // 'python' | 'model' → диалог выбора файла
    downloadModel: () => ipcRenderer.invoke('tts:downloadModel'),                  // 39 МБ, по явной кнопке
    onDownloadProgress: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('tts:downloadProgress', h); return () => ipcRenderer.removeListener('tts:downloadProgress', h); },
    clipWatch: (on, selection) => ipcRenderer.send('tts:clipWatch', { on, selection }), // слежение за буфером (только пока окно открыто)
    onClip: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('tts:clip', h); return () => ipcRenderer.removeListener('tts:clip', h); },
    openFromEditor: (text) => ipcRenderer.send('voice:open', { text }),            // «Озвучить» из меню терминала
    onOpenText: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('voice:open', h); return () => ipcRenderer.removeListener('voice:open', h); },
    panelReady: () => ipcRenderer.send('voice:panelReady'),                        // флаш отложенных voice:open из main
  },

  kafka: {
    list: () => ipcRenderer.invoke('kafka:list'),
    save: (conn) => ipcRenderer.invoke('kafka:save', { conn }),
    delete: (id) => ipcRenderer.invoke('kafka:delete', { id }),
    test: (conn) => ipcRenderer.invoke('kafka:test', { conn }),
    overview: (id) => ipcRenderer.invoke('kafka:overview', { id }),
    topics: (id, internal) => ipcRenderer.invoke('kafka:topics', { id, internal }),
    topicDetail: (id, topic) => ipcRenderer.invoke('kafka:topicDetail', { id, topic }),
    createTopic: (id, opts) => ipcRenderer.invoke('kafka:createTopic', { id, ...(opts || {}) }),
    deleteTopic: (id, topic) => ipcRenderer.invoke('kafka:deleteTopic', { id, topic }),
    addPartitions: (id, topic, count) => ipcRenderer.invoke('kafka:addPartitions', { id, topic, count }),
    purgeTopic: (id, topic) => ipcRenderer.invoke('kafka:purgeTopic', { id, topic }),
    setTopicConfig: (id, topic, name, value) => ipcRenderer.invoke('kafka:setTopicConfig', { id, topic, name, value }),
    groups: (id) => ipcRenderer.invoke('kafka:groups', { id }),
    groupDetail: (id, groupId) => ipcRenderer.invoke('kafka:groupDetail', { id, groupId }),
    resetOffsets: (id, groupId, topic, to) => ipcRenderer.invoke('kafka:resetOffsets', { id, groupId, topic, to }),
    deleteGroup: (id, groupId) => ipcRenderer.invoke('kafka:deleteGroup', { id, groupId }),
    peek: (id, topic, count, from) => ipcRenderer.invoke('kafka:peek', { id, topic, count, from }),
    produce: (id, opts) => ipcRenderer.invoke('kafka:produce', { id, ...(opts || {}) }),
    // live-tail топика: эфемерная группа с конца → стрим сообщений в окно
    tailStart: (id, topic, streamId) => ipcRenderer.invoke('kafka:tailStart', { id, topic, streamId }),
    tailStop: (streamId) => ipcRenderer.send('kafka:tailStop', { streamId }),
    onTailData: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('kafka:tailData', h); return () => ipcRenderer.removeListener('kafka:tailData', h); },
    onTailExit: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('kafka:tailExit', h); return () => ipcRenderer.removeListener('kafka:tailExit', h); },
    // «Контейнеры» → Kafka: маршрут через main (окно откроется само, очередь до готовности)
    openFromContainer: (payload) => ipcRenderer.send('kafka:openFromContainer', payload),
    onOpenFromContainer: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('kafka:openFromContainer', h); return () => ipcRenderer.removeListener('kafka:openFromContainer', h); },
    panelReady: () => ipcRenderer.send('kafka:panelReady'),
  },
  // RemoteHost module — SSH connection profiles + live shell sessions.
  rh: {
    list: () => ipcRenderer.invoke('rh:list'),
    save: (conn) => ipcRenderer.invoke('rh:save', { conn }),
    delete: (id) => ipcRenderer.invoke('rh:delete', { id }),
    test: (conn) => ipcRenderer.invoke('rh:test', { conn }),
    open: (sessionId, id, cols, rows) => ipcRenderer.invoke('rh:open', { sessionId, id, cols, rows }),
    write: (sessionId, data) => ipcRenderer.send('rh:write', { sessionId, data }),
    resize: (sessionId, cols, rows) => ipcRenderer.send('rh:resize', { sessionId, cols, rows }),
    close: (sessionId) => ipcRenderer.send('rh:close', { sessionId }),
    onData: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('rh:data', h); return () => ipcRenderer.removeListener('rh:data', h); },
    onExit: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('rh:exit', h); return () => ipcRenderer.removeListener('rh:exit', h); },
    fsList: (id, path) => ipcRenderer.invoke('rh:fsList', { id, path }),   // → {ok,path,entries:[{name,dir,link,size,perms,mode,owner,group,mtime}]}
    fsRead: (id, path) => ipcRenderer.invoke('rh:fsRead', { id, path }),   // → {ok,content|binary,size,meta?} | {error,tooBig?}
    fsDownload: (id, path) => ipcRenderer.invoke('rh:fsDownload', { id, path }), // диалог «сохранить как» + выгрузка (бинарники тоже)
    // каталог целиком в ZIP: диалог «сохранить как», прогресс — onZipProgress по opId, отмена — zipCancel
    fsDownloadZip: (id, path, opId) => ipcRenderer.invoke('rh:fsDownloadZip', { id, path, opId }), // → {ok,file,files,bytes,skipped}|{canceled}|{ok:false,error}
    zipCancel: (opId) => ipcRenderer.send('rh:zipCancel', { opId }),
    onZipProgress: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('rh:zipProgress', h); return () => ipcRenderer.removeListener('rh:zipProgress', h); },
    fsClose: (id) => ipcRenderer.send('rh:fsClose', { id }),
    // Запись файла на хост (SFTP/FTP) + открытие удалённого файла в вивере (tmp-копия, save-back в main).
    fsWrite: (id, path, content) => ipcRenderer.invoke('rh:fsWrite', { id, path, content }),
    fsOpenInViewer: (id, path) => ipcRenderer.invoke('rh:fsOpenInViewer', { id, path }),
    // Сервисы хоста: exec-команда, скан слушающих портов/сокетов, SSH-туннели до сервисов.
    exec: (id, cmd) => ipcRenderer.invoke('rh:exec', { id, cmd }),                    // → {ok,code,stdout,stderr}
    services: (id) => ipcRenderer.invoke('rh:services', { id }),                      // → {ok,services:[{kind,port,...}]}
    tunnelOpen: (id, rhost, rport, label, lport) => ipcRenderer.invoke('rh:tunnelOpen', { id, rhost, rport, label, lport }), // → {ok,tunId,port}; lport — предпочитаемый локальный
    tunnelList: () => ipcRenderer.invoke('rh:tunnelList'),                            // → {ok,tunnels:[...]}
    tunnelClose: (tunId) => ipcRenderer.invoke('rh:tunnelClose', { tunId }),
    // Ключ SSH-хоста: { id } профиля или { hp: 'host:port' } → {pinned,rejected}; принять отклонённый; забыть.
    hostKeyInfo: (a) => ipcRenderer.invoke('rh:hostKeyInfo', a || {}),
    hostKeyTrust: (a) => ipcRenderer.invoke('rh:hostKeyTrust', a || {}),
    hostKeyForget: (a) => ipcRenderer.invoke('rh:hostKeyForget', a || {}),
    onHostKey: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('rh:hostKey', h); return () => ipcRenderer.removeListener('rh:hostKey', h); },
  },

  pty: {
    adoptable: () => ipcRenderer.invoke('pty:adoptable'), // терминалы, пережившие перезагрузку окна
    create: (opts) => ipcRenderer.invoke('pty:create', opts),
    write: (id, data) => ipcRenderer.send('pty:write', { id, data }),
    ack: (id, bytes) => ipcRenderer.send('pty:ack', { id, bytes }), // подтверждение разбора чанка xterm (flow control)
    resize: (id, cols, rows) => ipcRenderer.send('pty:resize', { id, cols, rows }),
    kill: (id) => ipcRenderer.send('pty:kill', { id }),
    restart: (opts) => ipcRenderer.invoke('pty:restart', opts),
    foregroundState: (id) => ipcRenderer.invoke('pty:foregroundState', { id }),
    agentState: (id) => ipcRenderer.invoke('pty:agentState', { id }), // + отчёт Claude Code о сессии
    ports: (ids) => ipcRenderer.invoke('pty:ports', { ids }), // слушающие TCP-порты процессов терминалов (Linux)
    agents: (ids) => ipcRenderer.invoke('pty:agents', { ids }), // какой агент в каждом терминале + можно ли закрыть
    onData: (cb) => {
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on('pty:data', h);
      return () => ipcRenderer.removeListener('pty:data', h);
    },
    onExit: (cb) => {
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on('pty:exit', h);
      return () => ipcRenderer.removeListener('pty:exit', h);
    },
  },

  fs: {
    readDir: (dir) => ipcRenderer.invoke('fs:readDir', dir),
    readFile: (file) => ipcRenderer.invoke('fs:readFile', file),
    writeFile: (file, content) => ipcRenderer.invoke('fs:writeFile', { file, content }),
    mkdir: (parent, name) => ipcRenderer.invoke('fs:mkdir', { parent, name }),
    exists: (p) => ipcRenderer.invoke('fs:exists', p),
    existsMany: (paths) => ipcRenderer.invoke('fs:existsMany', paths), // → [bool] в том же порядке
    create: (parent, name, dir) => ipcRenderer.invoke('fs:create', { parent, name, dir }),
    rename: (from, to) => ipcRenderer.invoke('fs:rename', { from, to }),
    move: (src, destDir) => ipcRenderer.invoke('fs:move', { src, destDir }),
    importPath: (src, destDir) => ipcRenderer.invoke('fs:import', { src, destDir }),
    trash: (target) => ipcRenderer.invoke('fs:trash', target),
    readDataUrl: (file) => ipcRenderer.invoke('fs:readDataUrl', file),
    watch: (root) => ipcRenderer.send('fs:watch', root),
    unwatch: (root) => ipcRenderer.send('fs:unwatch', root),
    onChange: (cb) => {
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on('fs:changed', h);
      return () => ipcRenderer.removeListener('fs:changed', h);
    },
    // Слежение за деревом отвалилось (лимит inotify / ошибка вотчера) → UI подскажет про ручной ⟳.
    onWatchEnded: (cb) => {
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on('fs:watchEnded', h);
      return () => ipcRenderer.removeListener('fs:watchEnded', h);
    },
    // Вивер: рекурсивный листинг (Ctrl+P), поиск по проекту (grep), сравнение двух файлов.
    listAll: (root) => ipcRenderer.invoke('files:listAll', root),
    search: (root, query, opts) => ipcRenderer.invoke('files:search', { root, query, opts }),
    replace: (root, query, opts, replacement, targets) => ipcRenderer.invoke('files:replace', { root, query, opts, replacement, targets }),
    diffPair: (a, b) => ipcRenderer.invoke('files:diffPair', { a, b }),
    // Локальная история файла (снапшоты автосейва/внешних правок).
    histList: (file) => ipcRenderer.invoke('hist:list', file),
    histRead: (file, name) => ipcRenderer.invoke('hist:read', { file, name }),
    // Снимок текущего состояния мимо троттла (перед откатом к версии); content — несохранённый текст.
    histSnapshot: (file, content) => ipcRenderer.invoke('hist:snapshot', { file, content }),
  },
  // Поиск по всем проектам (Ctrl+Shift+F): start отвечает сразу, результат течёт событиями.
  gsearch: {
    start: (runId, query, opts, roots) => ipcRenderer.invoke('gsearch:start', { runId, query, opts, roots }),
    cancel: (runId) => ipcRenderer.invoke('gsearch:cancel', { runId }),
    onHit: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('gsearch:hit', h); return () => ipcRenderer.removeListener('gsearch:hit', h); },
    onProgress: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('gsearch:progress', h); return () => ipcRenderer.removeListener('gsearch:progress', h); },
    onDone: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('gsearch:done', h); return () => ipcRenderer.removeListener('gsearch:done', h); },
  },

  // Вынесенные в отдельные окна терминалы проектов (с сохранением живых PTY).
  projTerm: {
    detach: (project, snapshot) => ipcRenderer.invoke('projTerm:detach', { project, snapshot }),
    dock: (projId) => ipcRenderer.invoke('projTerm:dock', { projId }),
    focus: (projId) => ipcRenderer.send('projTerm:focus', { projId }),
    focusSession: (projId, sid) => ipcRenderer.send('projTerm:focusSession', { projId, sid }),
    sendText: (projId, text) => ipcRenderer.send('projTerm:sendText', { projId, text }),
    closeProject: (projId) => ipcRenderer.send('projTerm:closeProject', { projId }),
    listDetached: () => ipcRenderer.invoke('projTerm:listDetached'),
    getInit: (projId) => ipcRenderer.invoke('projTerm:getInit', { projId }),
    syncSnapshot: (projId, snapshot) => ipcRenderer.send('projTerm:syncSnapshot', { projId, snapshot }),
    reportStatus: (payload) => ipcRenderer.send('projTerm:reportStatus', payload),
    sendCollectResult: (reqId, snapshot) => ipcRenderer.send('projTerm:collectResult', { reqId, snapshot }),
    sendReattachAck: (ackId) => ipcRenderer.send('projTerm:reattachAck', { ackId }),
    sendSearchResult: (reqId, hits) => ipcRenderer.send('projTerm:searchResult', { reqId, hits }),
    searchBuffers: (opts) => ipcRenderer.invoke('projTerm:searchBuffers', opts),
    onDetachedSet: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('projTerm:detachedSet', h); return () => ipcRenderer.removeListener('projTerm:detachedSet', h); },
    onReattached: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('projTerm:reattached', h); return () => ipcRenderer.removeListener('projTerm:reattached', h); },
    onStatus: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('projTerm:status', h); return () => ipcRenderer.removeListener('projTerm:status', h); },
    onSnapshot: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('projTerm:snapshot', h); return () => ipcRenderer.removeListener('projTerm:snapshot', h); },
    onCollect: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('projTerm:collect', h); return () => ipcRenderer.removeListener('projTerm:collect', h); },
    onFocusSession: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('projTerm:focusSession', h); return () => ipcRenderer.removeListener('projTerm:focusSession', h); },
    onSendText: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('projTerm:sendText', h); return () => ipcRenderer.removeListener('projTerm:sendText', h); },
    onSearchBuffers: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('projTerm:searchBuffers', h); return () => ipcRenderer.removeListener('projTerm:searchBuffers', h); },
  },

  mcp: {
    status: (projectId) => ipcRenderer.invoke('mcp:status', { projectId }),
    packs: () => ipcRenderer.invoke('mcp:packs'),
    setConfig: (config) => ipcRenderer.invoke('mcp:setConfig', { config }),
    resources: () => ipcRenderer.invoke('mcp:resources'),
    getBinding: (projectId) => ipcRenderer.invoke('mcp:getBinding', { projectId }),
    setBinding: (projectId, binding) => ipcRenderer.invoke('mcp:setBinding', { projectId, binding }),
    applyPreset: (projectId, preset) => ipcRenderer.invoke('mcp:applyPreset', { projectId, preset }),
    audit: (filter) => ipcRenderer.invoke('mcp:audit', filter),
    auditClear: () => ipcRenderer.invoke('mcp:auditClear'),
    approve: (approvalId, decision) => ipcRenderer.invoke('mcp:approve', { approvalId, decision }),
    agentSnippets: (opts) => ipcRenderer.invoke('mcp:agentSnippets', opts),
    connectAgent: (opts) => ipcRenderer.invoke('mcp:connectAgent', opts),
    revokeTokens: (projectId) => ipcRenderer.invoke('mcp:revokeTokens', { projectId }),
    onEvent: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('mcp:event', h); return () => ipcRenderer.removeListener('mcp:event', h); },
  },

  rest: {
    load: () => ipcRenderer.invoke('rest:load'),
    saveCollection: (collection) => ipcRenderer.invoke('rest:saveCollection', { collection }),
    deleteCollection: (id) => ipcRenderer.invoke('rest:deleteCollection', { id }),
    saveEnv: (env) => ipcRenderer.invoke('rest:saveEnv', { env }),
    deleteEnv: (id) => ipcRenderer.invoke('rest:deleteEnv', { id }),
    send: (opts) => ipcRenderer.invoke('rest:send', opts),
    abort: (reqId) => ipcRenderer.invoke('rest:abort', { reqId }),
    clearHistory: () => ipcRenderer.invoke('rest:clearHistory'),
    importText: (opts) => ipcRenderer.invoke('rest:importText', opts),
    importFile: () => ipcRenderer.invoke('rest:importFile'),
    exportText: (opts) => ipcRenderer.invoke('rest:exportText', opts),
    discoverLocal: (projectId) => ipcRenderer.invoke('rest:discoverLocal', { projectId }),
  },

  preview: {
    setAllowExternal: (allow) => ipcRenderer.invoke('preview:setAllowExternal', { allow: !!allow }),
    getLogs: () => ipcRenderer.invoke('preview:getLogs'),
    clearLogs: () => ipcRenderer.invoke('preview:clearLogs'),
    capture: (opts) => ipcRenderer.invoke('preview:capture', opts),
    openDevTools: (webContentsId) => ipcRenderer.invoke('preview:openDevTools', { webContentsId }),
    onEvent: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('preview:event', h); return () => ipcRenderer.removeListener('preview:event', h); },
  },

  agents: {
    reportMeta: (meta) => ipcRenderer.send('agents:reportMeta', meta),
    subscribe: () => ipcRenderer.invoke('agents:subscribe'),
    unsubscribe: () => ipcRenderer.invoke('agents:unsubscribe'),
    snapshot: () => ipcRenderer.invoke('agents:snapshot'),
    quickReply: (opts) => ipcRenderer.invoke('agents:quickReply', opts),
    jumpToSession: (projId, sid) => ipcRenderer.invoke('agents:jumpToSession', { projId, sid }),
    stats: () => ipcRenderer.invoke('agents:stats'),
    resetToday: () => ipcRenderer.invoke('agents:resetToday'),
    onUpdate: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('agents:update', h); return () => ipcRenderer.removeListener('agents:update', h); },
    onQuickReply: (cb) => { const h = (_e, p) => cb(p || {}); ipcRenderer.on('agents:quickReply', h); return () => ipcRenderer.removeListener('agents:quickReply', h); },
  },

  quorum: {
    start: () => ipcRenderer.invoke('quorum:start'),
    stop: () => ipcRenderer.invoke('quorum:stop'),
    restart: () => ipcRenderer.invoke('quorum:restart'),
    applySelfUpdate: (payload) => ipcRenderer.invoke('quorum:applySelfUpdate', payload || {}),
    status: () => ipcRenderer.invoke('quorum:status'),
    abort: (opts) => ipcRenderer.invoke('quorum:abort', opts || {}),
    switchProject: (opts) => ipcRenderer.invoke('quorum:switchProject', opts || {}),
    setMode: (mode) => ipcRenderer.invoke('quorum:setMode', mode),
    openFile: (info) => ipcRenderer.invoke('quorum:openFile', info || {}),
    reportRuns: (report) => ipcRenderer.send('quorum:runsReport', report || {}),
    onRunsChanged: (cb) => {
      const h = (_e, p) => cb(p || {});
      ipcRenderer.on('quorum:runs-changed', h);
      return () => ipcRenderer.removeListener('quorum:runs-changed', h);
    },
    onRestarted: (cb) => {
      const h = (_e, p) => cb(p || {});
      ipcRenderer.on('quorum:restarted', h);
      return () => ipcRenderer.removeListener('quorum:restarted', h);
    },
    onStopped: (cb) => {
      const h = (_e, p) => cb(p || {});
      ipcRenderer.on('quorum:stopped', h);
      return () => ipcRenderer.removeListener('quorum:stopped', h);
    },
    onProjectsSynced: (cb) => {
      const h = (_e, p) => cb(p || {});
      ipcRenderer.on('quorum:projects-synced', h);
      return () => ipcRenderer.removeListener('quorum:projects-synced', h);
    },
  },
});
