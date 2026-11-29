// LiteEditor — модуль «Задачи»: окно с тремя вкладками («Проект», «Общие», «Календарь»).
//   • «Проект» — задачи активного проекта (notes/<projId>.json), следует за активным проектом;
//   • «Общие» — задачи вне проектов (notes/__global__.json);
//   • «Календарь» — напоминания с датой/временем (agenda/<id>.json).
// Запоминается между перезапусками (settings.*): вкладка (notesTab), вид (notesView: список/канбан),
// сортировка (notesSort: вручную/по важности), markdown-превью тела (notesMd).
// Модель задачи: { id, text, status:'todo'|'doing'|'done', prio:0|1|2, subtasks?:[{id,text,done}] }.
//   Первая строка text = заголовок (всегда виден), остальное = тело (сворачивается).
// Перерисовка: shell (вкладки/тулбар/чипы) строится в renderList(); список/канбан — в renderBody()
//   с сохранением позиции скролла, поэтому частые правки (статус/важность/подзадача) не дёргают панель.
// Счётчик активных задач (бейдж на квикбаре) считает ЯДРО (главное окно) по app:notesChanged → с диска;
// модуль лишь шлёт broadcastChange после каждой записи. Сам модуль счётчик нигде не хранит.
// host: { settings, saveSettings, applyLayoutSwap, sendNoteToTerminal,
//         layout, GUTTER, saveUiState, refitActiveTerminal, activeProject, closeOtherPanels, getProjects }
import { el, icon, iconBtn, makeModal, showConfirm, toast, guardDirtyClose } from '../ui.js';
import { marked } from 'marked';
import { createAgendaView } from './notes-agenda.js';
import { t } from '../i18n.js';
import { notesToMarkdown, unwrapLineBreaks } from './notes-model.js';

const $ = (sel) => document.querySelector(sel);
const lite = window.lite;

const GLOBAL_ID = '__global__';
const STATUS = ['todo', 'doing', 'done'];
const STATUS_LABEL = { todo: 'К выполнению', doing: 'В работе', done: 'Выполнено' };
const PRIO_LABEL = ['Обычная', 'Важная', 'Срочная'];
const KANBAN_COLS = [['todo', 'К выполнению'], ['doing', 'В работе'], ['done', 'Готово']];
const KANBAN_GROW = 380;

const titleOf = (src) => { const s = (src || '').trim(); const i = s.indexOf('\n'); return (i < 0 ? s : s.slice(0, i)).trim(); };
const bodyOf = (src) => { const s = (src || ''); const i = s.indexOf('\n'); return i < 0 ? '' : s.slice(i + 1).trim(); };
const genId = () => 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const readErr = (v) => (v && !Array.isArray(v) && typeof v === 'object' && v.error ? String(v.error) : null);
const escAttr = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function applyUnwrapLines(ta) {
  const s = ta.selectionStart;
  const e = ta.selectionEnd;
  if (s !== e) {
    const next = unwrapLineBreaks(ta.value.slice(s, e));
    ta.value = ta.value.slice(0, s) + next + ta.value.slice(e);
    ta.setSelectionRange(s, s + next.length);
  } else {
    ta.value = unwrapLineBreaks(ta.value);
  }
  ta.focus();
}

// Markdown тела задачи (парсим в инертный <template> и вырезаем активные узлы/атрибуты).
function mdToSafeHtml(src) {
  const div = el('div', 'nt-md');
  div.setAttribute('data-no-i18n', '');
  const tpl = document.createElement('template');
  try { tpl.innerHTML = marked.parse(src || '', { breaks: true }); } catch (_) { div.textContent = src || ''; return div; }
  tpl.content.querySelectorAll('script, style, iframe, frame, object, embed, base, link, meta, form').forEach((n) => n.remove());
  tpl.content.querySelectorAll('*').forEach((n) => {
    for (const a of [...n.attributes]) {
      const nm = a.name.toLowerCase();
      if (nm.startsWith('on')) n.removeAttribute(a.name);
      else if (/^(href|src|xlink:href)$/.test(nm) && /^(javascript|vbscript):/i.test(a.value.replace(/[\s-]/g, ''))) n.removeAttribute(a.name);
    }
  });
  div.replaceChildren(...tpl.content.childNodes);
  div.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (a && /^https?:/i.test(a.href)) { e.preventDefault(); lite.openExternal(a.href); }
  });
  return div;
}

export function initNotes(host) {
  const {
    settings, saveSettings, applyLayoutSwap, sendNoteToTerminal,
    layout, GUTTER, saveUiState, refitActiveTerminal, activeProject, closeOtherPanels, getProjects,
  } = host;

  let notesOpen = false;
  let tab = ['global', 'calendar'].includes(settings.notesTab) ? settings.notesTab : 'project';
  let filter = 'active';
  let view = (settings.notesView === 'kanban') ? 'kanban' : 'list';
  let sortMode = (settings.notesSort === 'prio') ? 'prio' : 'manual';
  let mdPreview = !!settings.notesMd;
  let query = '';
  let notes = [];
  let loadedId = null;
  let loadSeq = 0;
  let kanbanWidened = false;
  let dragId = null;
  const expanded = new Set();
  const cardEls = new Map();

  function currentTarget() {
    if (tab === 'global') return { kind: 'global', id: GLOBAL_ID, name: 'Общие заметки' };
    const p = activeProject();
    return p ? { kind: 'project', id: p.id, name: p.name, proj: p } : null;
  }

  function termProject(target) {
    return target && target.kind === 'project' ? target.proj : activeProject();
  }

  const agenda = createAgendaView({ activeProject, sendNoteToTerminal, applyLayoutSwap, settings, saveSettings });
  const TABS = [['project', 'Проект', 'folder'], ['global', 'Общие', 'globe'], ['calendar', 'Календарь', 'clock']];

  function buildTabs() {
    const wrap = el('div', 'nt-tabs');
    for (const [k, label, icName] of TABS) {
      const btn = el('button', 'nt-tab' + (tab === k ? ' active' : ''));
      btn.type = 'button';
      btn.dataset.tab = k;
      btn.append(icon(icName, 14), el('span', null, label));
      btn.addEventListener('click', () => switchTab(k));
      wrap.appendChild(btn);
    }
    return wrap;
  }

  // ---------------- данные ----------------
  function migrateNote(n) {
    if (!n.id) n.id = genId();
    if (n.status === 'review') n.status = 'doing';
    else if (!STATUS.includes(n.status)) n.status = 'todo';
    if (typeof n.prio !== 'number' || (n.prio !== 0 && n.prio !== 1 && n.prio !== 2)) n.prio = 0;
    if (!Array.isArray(n.subtasks)) n.subtasks = [];
  }

  async function load(id) {
    const seq = ++loadSeq;
    let arr = await lite.store.notesGet(id);
    if (seq !== loadSeq) return false;
    const err = readErr(arr);
    if (err) {
      notes = [];
      loadedId = null;
      toast(t('Не прочитать список задач: {0} — он не изменится, пока файл не прочитается', err), { kind: 'err', ttl: 9000 });
      return true;
    }
    if (!Array.isArray(arr)) arr = [];
    arr = arr.filter((n) => n && typeof n === 'object');
    arr.forEach(migrateNote);
    notes = arr;
    loadedId = id;
    return true;
  }

  function broadcastChange(id) {
    try { lite.app.notesChanged(id); } catch (_) {}
  }

  function save() {
    if (!loadedId) return;
    lite.store.notesSet(loadedId, notes);
    broadcastChange(loadedId);
  }

  function counts() {
    const done = notes.filter((n) => n.status === 'done').length;
    return { all: notes.length, done, active: notes.length - done };
  }

  const matchesFilter = (n) => (filter === 'active' ? n.status !== 'done' : filter === 'done' ? n.status === 'done' : true);

  const matchesQuery = (n) => {
    if (!query) return true;
    const q = query.toLowerCase();
    if ((n.text || '').toLowerCase().includes(q)) return true;
    return Array.isArray(n.subtasks) && n.subtasks.some((s) => (s.text || '').toLowerCase().includes(q));
  };

  function visible() {
    let arr = notes.filter((n) => matchesFilter(n) && matchesQuery(n));
    if (sortMode === 'prio') arr = arr.slice().sort((a, b) => b.prio - a.prio);
    return arr;
  }

  function move(note, dir) {
    const vis = visible();
    const sib = vis[vis.indexOf(note) + dir];
    if (!sib) return;
    const a = notes.indexOf(note);
    const b = notes.indexOf(sib);
    if (a < 0 || b < 0) return;
    [notes[a], notes[b]] = [notes[b], notes[a]];
    save();
    renderBody();
  }

  function reorder(srcId, dstId, after) {
    const si = notes.findIndex((n) => n.id === srcId);
    if (si < 0) return;
    const [m] = notes.splice(si, 1);
    const di = notes.findIndex((n) => n.id === dstId);
    if (di < 0) { notes.splice(si, 0, m); return; }
    notes.splice(after ? di + 1 : di, 0, m);
    save();
    renderBody();
  }

  // ---------------- модалка задачи (новая / правка + подзадачи) ----------------
  function openTaskModal(note) {
    const isNew = !note;
    const listId = loadedId;
    const { overlay, m, close } = makeModal(`
      <h2>${isNew ? 'Новая задача' : 'Редактировать задачу'}</h2>
      <textarea class="nt-modal-ta" data-no-i18n placeholder="Описание задачи… Первая строка — заголовок."></textarea>
      <div class="nt-modal-hint">Первая строка = заголовок · Ctrl+Enter — сохранить · Esc — отмена</div>
      <div class="nt-subs-edit">
        <div class="nt-subs-edit-head">Подзадачи (чеклист)</div>
        <div class="nt-subs-list" data-subs></div>
        <button class="btn nt-subadd" type="button" data-subadd>＋ Подзадача</button>
      </div>
      <div class="modal-actions">
        <div class="nt-modal-tools">
          <button class="btn nt-modal-tool" type="button" data-swap title="Преобразовать раскладку RU ↔ EN для активного поля"></button>
          <button class="btn nt-modal-tool" type="button" data-unwrap title="Убрать переносы строк внутри абзацев (для текста из терминала; работает по выделению или всему тексту)"></button>
        </div>
        <button class="btn" type="button" data-cancel>Отмена</button>
        <button class="btn primary" type="button" data-ok>${isNew ? 'Добавить' : 'Сохранить'}</button>
      </div>`);
    m.classList.add('nt-modal');
    const swapBtn = m.querySelector('[data-swap]');
    swapBtn.append(icon('swap', 14), el('span', null, 'Раскладка'));
    const unwrapBtn = m.querySelector('[data-unwrap]');
    unwrapBtn.append(icon('wrap-text', 14), el('span', null, 'Без переносов'));

    const ta = m.querySelector('.nt-modal-ta');
    ta.value = note ? (note.text || '') : '';
    let lastField = ta;
    ta.addEventListener('focus', () => { lastField = ta; });

    const subsBox = m.querySelector('[data-subs]');
    const subState = (note && Array.isArray(note.subtasks))
      ? note.subtasks.map((s) => ({ id: s.id || genId(), text: s.text, done: !!s.done }))
      : [];

    function addSubRow(focusNew = true) {
      subState.push({ id: genId(), text: '', done: false });
      renderSubs();
      if (focusNew) {
        const inps = subsBox.querySelectorAll('.nt-sub-input');
        if (inps.length) inps[inps.length - 1].focus();
      }
    }

    function renderSubs() {
      subsBox.replaceChildren();
      subState.forEach((s, i) => {
        const row = el('div', 'nt-sub-edit');
        const cb = el('button', 'nt-sub-cb' + (s.done ? ' on' : ''));
        cb.type = 'button';
        if (s.done) cb.appendChild(icon('check', 11));
        cb.onclick = () => { s.done = !s.done; renderSubs(); };
        const inp = el('input', 'nt-sub-input');
        inp.type = 'text';
        inp.setAttribute('data-no-i18n', '');
        inp.value = s.text || '';
        inp.placeholder = 'Подзадача…';
        inp.addEventListener('focus', () => { lastField = inp; });
        inp.addEventListener('input', () => { s.text = inp.value; });
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !(e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            addSubRow(true);
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            close();
          }
        });
        const rm = iconBtn('nt-act danger', 'x', 'Убрать', 13);
        rm.type = 'button';
        rm.onclick = () => { subState.splice(i, 1); renderSubs(); };
        row.append(cb, inp, rm);
        subsBox.appendChild(row);
      });
    }
    renderSubs();
    m.querySelector('[data-subadd]').onclick = () => addSubRow(true);

    const initial = JSON.stringify([ta.value, subState]);
    const isDirty = () => JSON.stringify([ta.value, subState]) !== initial;
    guardDirtyClose(overlay, m, isDirty, () => showConfirm('Закрыть без сохранения?', 'Набранный текст задачи пропадёт.', 'Закрыть', close));

    let committing = false;
    const commit = async () => {
      if (committing) return;
      const text = ta.value.trim();
      const subs = subState
        .filter((s) => (s.text || '').trim())
        .map((s) => ({ id: s.id, text: s.text.trim(), done: !!s.done }));
      if (!text && !subs.length) { close(); return; }
      if (!listId) { toast('Список задач ещё не загрузился — сохраните ещё раз', { kind: 'err' }); return; }
      const apply = (arr) => {
        if (isNew) {
          arr.unshift({ id: genId(), text, status: 'todo', prio: 0, subtasks: subs });
          return;
        }
        const cur = arr.find((n) => n.id === note.id);
        if (cur) { cur.text = text; cur.subtasks = subs; }
        else arr.unshift({ ...note, text, subtasks: subs });
      };
      if (listId && loadedId === listId) {
        apply(notes);
        if (isNew && filter === 'done') filter = 'active';
        save();
      } else {
        committing = true;
        try {
          let arr = await lite.store.notesGet(listId);
          if (readErr(arr)) {
            toast(t('Не прочитать список задач: {0} — он не изменится, пока файл не прочитается', readErr(arr)), { kind: 'err', ttl: 9000 });
            return;
          }
          if (!Array.isArray(arr)) arr = [];
          apply(arr);
          await lite.store.notesSet(listId, arr);
          broadcastChange(listId);
        } finally {
          committing = false;
        }
      }
      close();
      renderList();
    };

    swapBtn.onclick = () => {
      const fld = (lastField && m.contains(lastField)) ? lastField : ta;
      applyLayoutSwap(fld);
      if (fld !== ta) {
        const inps = [...subsBox.querySelectorAll('.nt-sub-input')];
        const idx = inps.indexOf(fld);
        if (idx >= 0 && subState[idx]) subState[idx].text = fld.value;
      }
    };
    unwrapBtn.onclick = () => applyUnwrapLines(ta);
    m.querySelector('[data-cancel]').onclick = () => close();
    m.querySelector('[data-ok]').onclick = commit;
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    setTimeout(() => ta.focus(), 0);
  }

  // ---------------- рендер: shell (вкладки/тулбар/чипы) ----------------
  function renderList() {
    const body = $('#notes-body');
    if (!body) return;
    const title = $('#notes-proj');

    if (tab === 'calendar') {
      if (title) title.textContent = t('Календарь напоминаний');
      body.replaceChildren();
      body.appendChild(buildTabs());
      const agRoot = el('div', 'ag-root');
      agRoot.dataset.agenda = '1';
      body.appendChild(agRoot);
      agenda.render(agRoot);
      return;
    }

    const target = currentTarget();
    if (title) {
      title.textContent = tab === 'global'
        ? t('Общие заметки')
        : (target ? t('Задачи — {0}', target.name) : t('Задачи проекта'));
    }

    const c = target ? counts() : { all: 0, done: 0, active: 0 };
    body.replaceChildren();
    body.appendChild(buildTabs());

    const addBtn = el('button', 'nt-addbig');
    addBtn.type = 'button';
    addBtn.dataset.add = '1';
    addBtn.disabled = !target;
    addBtn.append(icon('plus', 15), el('span', null, 'Новая задача'));
    addBtn.addEventListener('click', () => openTaskModal(null));
    body.appendChild(addBtn);

    const toolbar = el('div', 'nt-toolbar');

    const sBox = el('div', 'nt-searchbox');
    sBox.appendChild(icon('search', 14));
    const sIn = el('input', 'nt-search');
    sIn.type = 'text';
    sIn.dataset.search = '1';
    sIn.setAttribute('data-no-i18n', '');
    sIn.placeholder = 'Поиск задач…';
    sIn.value = query;
    const sClr = iconBtn('nt-sclr' + (query ? '' : ' hidden'), 'x', 'Очистить поиск', 13);
    sClr.type = 'button';
    sIn.addEventListener('input', () => {
      query = sIn.value.trim();
      sClr.classList.toggle('hidden', !query);
      renderBody();
    });
    sIn.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (sIn.value) { sIn.value = ''; query = ''; sClr.classList.add('hidden'); renderBody(); }
        sIn.blur();
      }
    });
    sClr.addEventListener('click', () => {
      sIn.value = '';
      query = '';
      sClr.classList.add('hidden');
      renderBody();
      sIn.focus();
    });
    sBox.append(sIn, sClr);

    const viewBtn = el('button', 'nt-tbtn' + (view === 'kanban' ? ' on' : ''));
    viewBtn.type = 'button';
    viewBtn.dataset.view = '1';
    viewBtn.title = 'Канбан-вид (колонки по статусу)';
    viewBtn.appendChild(icon('columns', 15));
    viewBtn.addEventListener('click', () => setView(view === 'kanban' ? 'list' : 'kanban'));

    const sortBtn = el('button', 'nt-tbtn' + (sortMode === 'prio' ? ' on' : ''));
    sortBtn.type = 'button';
    sortBtn.dataset.sort = '1';
    sortBtn.title = 'Сортировать по важности';
    sortBtn.appendChild(icon('flag', 14));
    sortBtn.addEventListener('click', () => setSort(sortMode === 'prio' ? 'manual' : 'prio'));

    const mdBtn = el('button', 'nt-tbtn' + (mdPreview ? ' on' : ''), 'MD');
    mdBtn.type = 'button';
    mdBtn.dataset.md = '1';
    mdBtn.title = 'Markdown-превью тела задач';
    mdBtn.addEventListener('click', () => {
      mdPreview = !mdPreview;
      settings.notesMd = mdPreview;
      saveSettings();
      renderList();
    });

    const cdBtn = iconBtn('nt-tbtn danger', 'trash', 'Удалить все выполненные', 14);
    cdBtn.type = 'button';
    cdBtn.dataset.cleardone = '1';
    cdBtn.style.display = c.done > 0 ? '' : 'none';
    cdBtn.addEventListener('click', clearDone);

    toolbar.append(sBox, viewBtn, sortBtn, mdBtn, cdBtn);
    body.appendChild(toolbar);

    const chips = el('div', 'nt-chips' + (view === 'kanban' ? ' hidden' : ''));
    for (const [fk, flbl, fcnt] of [['active', 'Активные', c.active], ['all', 'Все', c.all], ['done', 'Готово', c.done]]) {
      const ch = el('button', 'nt-chip' + (filter === fk ? ' active' : ''));
      ch.type = 'button';
      ch.dataset.f = fk;
      ch.append(el('span', null, flbl), el('span', 'nt-cnt', fcnt ? String(fcnt) : ''));
      ch.addEventListener('click', () => { filter = fk; renderList(); });
      chips.appendChild(ch);
    }
    body.appendChild(chips);

    const listBox = el('div', 'nt-list');
    listBox.dataset.list = '1';
    body.appendChild(listBox);

    if (!target) {
      listBox.appendChild(el('div', 'nt-empty', 'Откройте проект слева, чтобы вести его задачи. Либо переключитесь на вкладку «Общие».'));
      return;
    }
    renderBody();
  }

  // ---------------- рендер: тело (список или канбан), с сохранением скролла ----------------
  function listEl() { return $('[data-list]'); }

  function emptyMsg() {
    if (query) return 'Ничего не найдено по запросу.';
    return filter === 'done' ? 'Выполненных задач пока нет.'
      : filter === 'active' ? 'Активных задач нет — добавьте новую кнопкой выше.'
        : 'Пусто — добавьте первую задачу.';
  }

  function renderBody() {
    const list = listEl();
    if (!list) return;
    const sc = list.scrollTop;
    cardEls.clear();
    list.replaceChildren();
    list.classList.toggle('nt-kanban', view === 'kanban');
    if (view === 'kanban') renderKanban(list);
    else renderListView(list);
    list.scrollTop = sc;
    requestAnimationFrame(() => list.querySelectorAll('.nt-card').forEach(clampCard));
  }

  function renderListView(list) {
    const rows = visible();
    if (!rows.length) { list.appendChild(el('div', 'nt-empty', emptyMsg())); return; }
    rows.forEach((note) => list.appendChild(buildCard(note, rows)));
  }

  function renderKanban(list) {
    KANBAN_COLS.forEach(([status, label]) => {
      let items = notes.filter((n) => n.status === status && matchesQuery(n));
      if (sortMode === 'prio') items = items.slice().sort((a, b) => b.prio - a.prio);

      const colWrap = el('div', 'nt-col st-' + status);
      const head = el('div', 'nt-col-head');
      head.append(
        el('span', 'nt-col-dot st-' + status),
        el('span', 'nt-col-title', label),
        el('span', 'nt-col-cnt', String(items.length)),
      );
      colWrap.appendChild(head);
      const colBody = el('div', 'nt-col-body');
      colBody.dataset.col = status;
      attachKanbanDrop(colBody, status);
      items.forEach((note) => colBody.appendChild(buildCard(note, items)));
      if (!items.length) colBody.appendChild(el('div', 'nt-col-empty', 'Перетащите сюда'));
      colWrap.appendChild(colBody);
      list.appendChild(colWrap);
    });
  }

  function afterMutate(note) {
    save();
    updateChips();
    if (view === 'kanban' || sortMode === 'prio') { renderBody(); return; }
    const shown = matchesFilter(note) && matchesQuery(note);
    const old = cardEls.get(note.id);
    if (!shown) {
      if (old) old.remove();
      cardEls.delete(note.id);
      ensureEmptyState();
      return;
    }
    const fresh = buildCard(note, visible());
    if (old) old.replaceWith(fresh);
    else if (listEl()) listEl().appendChild(fresh);
    clampCard(fresh);
  }

  function deleteNote(note) {
    const ix = notes.indexOf(note);
    if (ix >= 0) notes.splice(ix, 1);
    const c = cardEls.get(note.id);
    if (c) c.remove();
    cardEls.delete(note.id);
    save();
    updateChips();
    if (view === 'kanban') renderBody();
    else ensureEmptyState();
  }

  function ensureEmptyState() {
    if (view === 'kanban') return;
    const list = listEl();
    if (!list) return;
    if (!list.querySelector('.nt-card') && !list.querySelector('.nt-empty')) {
      list.appendChild(el('div', 'nt-empty', emptyMsg()));
    }
  }

  function updateChips() {
    const c = counts();
    const map = { active: c.active, all: c.all, done: c.done };
    document.querySelectorAll('.nt-chip').forEach((ch) => {
      const cnt = ch.querySelector('.nt-cnt');
      if (cnt) cnt.textContent = map[ch.dataset.f] || '';
    });
    const cd = $('[data-cleardone]');
    if (cd) cd.style.display = c.done > 0 ? '' : 'none';
  }

  // ---------------- карточка задачи ----------------
  function buildCard(note, vis) {
    const card = el('div', 'nt-card st-' + note.status + ' pr-' + note.prio + (note.status === 'done' ? ' done' : ''));
    card.dataset.id = note.id;
    attachDnD(card, note);

    // строка 1: статус + заголовок + сворачиваемое тело
    const top = el('div', 'nt-top');
    const stBtn = el('button', 'nt-status st-' + note.status);
    stBtn.type = 'button';
    stBtn.title = t('Статус: {0} (клик — сменить)', t(STATUS_LABEL[note.status] || STATUS_LABEL.todo));
    if (note.status === 'done') stBtn.appendChild(icon('check', 13));
    stBtn.addEventListener('click', () => {
      note.status = STATUS[(STATUS.indexOf(note.status) + 1) % 3];
      afterMutate(note);
    });

    const colEl = el('div', 'nt-textcol');
    const titleEl = el('div', 'nt-title', titleOf(note.text) || t('(пусто)'));
    titleEl.setAttribute('data-no-i18n', '');
    titleEl.title = 'Двойной клик — редактировать';
    titleEl.addEventListener('dblclick', () => openTaskModal(note));
    colEl.appendChild(titleEl);

    const bt = bodyOf(note.text);
    if (bt) {
      const isExp = expanded.has(note.id);
      const bodyEl = el('div', 'nt-body' + (isExp ? '' : ' clip'));
      bodyEl.setAttribute('data-no-i18n', '');
      if (mdPreview) bodyEl.appendChild(mdToSafeHtml(bt));
      else bodyEl.textContent = bt;
      bodyEl.addEventListener('dblclick', () => openTaskModal(note));
      colEl.appendChild(bodyEl);

      const expBtn = el('button', 'nt-expand');
      expBtn.type = 'button';
      const sync = () => { expBtn.textContent = bodyEl.classList.contains('clip') ? t('Развернуть ⌄') : t('Свернуть ⌃'); };
      sync();
      expBtn.style.display = 'none';
      expBtn.addEventListener('click', () => {
        const clip = bodyEl.classList.toggle('clip');
        if (clip) expanded.delete(note.id);
        else expanded.add(note.id);
        sync();
      });
      colEl.appendChild(expBtn);
      card._clipBody = bodyEl;
      card._clipBtn = expBtn;
    }
    top.append(stBtn, colEl);
    card.appendChild(top);

    // подзадачи (чеклист с прогрессом)
    if (Array.isArray(note.subtasks) && note.subtasks.length) {
      const sub = el('div', 'nt-subs');
      const doneN = note.subtasks.filter((s) => s.done).length;
      const totalN = note.subtasks.length;
      const subHead = el('div', 'nt-subs-head');
      const bar = el('span', 'nt-subbar');
      const fill = el('span', 'nt-subfill');
      fill.style.width = `${Math.round((doneN / totalN) * 100)}%`;
      bar.appendChild(fill);
      subHead.append(el('span', null, t('Подзадачи {0}/{1}', doneN, totalN)), bar);
      sub.appendChild(subHead);

      note.subtasks.forEach((s) => {
        const row = el('div', 'nt-sub' + (s.done ? ' done' : ''));
        const cb = el('button', 'nt-sub-cb' + (s.done ? ' on' : ''));
        cb.type = 'button';
        if (s.done) cb.appendChild(icon('check', 11));
        cb.addEventListener('click', () => { s.done = !s.done; afterMutate(note); });
        const stxt = el('span', 'nt-sub-txt', s.text);
        stxt.setAttribute('data-no-i18n', '');
        row.append(cb, stxt);
        sub.appendChild(row);
      });
      card.appendChild(sub);
    }

    // строка 2: важность + ↑↓ (ручной список) + копировать + правка + удалить
    const meta = el('div', 'nt-meta');
    const flag = el('button', 'nt-flag pr-' + note.prio);
    flag.type = 'button';
    flag.appendChild(icon('flag', 13));
    if (note.prio > 0) flag.appendChild(el('span', 'nt-flag-lbl', PRIO_LABEL[note.prio]));
    flag.title = t('Важность: {0} (клик — повысить, ПКМ — понизить)', t(PRIO_LABEL[note.prio]));
    flag.addEventListener('click', () => { note.prio = (note.prio + 1) % 3; afterMutate(note); });
    flag.addEventListener('contextmenu', (e) => { e.preventDefault(); note.prio = (note.prio + 2) % 3; afterMutate(note); });
    meta.append(flag, el('span', 'nt-spacer'));

    if (view === 'list' && sortMode === 'manual' && !query) {
      const vi = vis.indexOf(note);
      const up = iconBtn('nt-act', 'chevron-up', 'Выше', 14);
      up.type = 'button';
      up.disabled = vi <= 0;
      up.addEventListener('click', () => move(note, -1));
      const down = iconBtn('nt-act', 'chevron-down', 'Ниже', 14);
      down.type = 'button';
      down.disabled = vi >= vis.length - 1;
      down.addEventListener('click', () => move(note, 1));
      meta.append(up, down);
    }

    const copyBtn = iconBtn('nt-act', 'copy', 'Копировать текст', 14);
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => copyText(note));
    const editBtn = iconBtn('nt-act', 'pencil', 'Редактировать', 14);
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => openTaskModal(note));
    const delBtn = iconBtn('nt-act danger', 'trash', 'Удалить задачу', 14);
    delBtn.type = 'button';
    delBtn.addEventListener('click', () => showConfirm('Удалить задачу?', 'Удалить совсем (а не пометить выполненной)?', 'Удалить', () => deleteNote(note)));
    meta.append(copyBtn, editBtn, delBtn);
    card.appendChild(meta);

    // строка 3: в терминал / +удалить / перенос между списками
    const target = currentTarget();
    const acts = el('div', 'nt-acts');
    const send = el('button', 'nt-sendbtn nt-send-primary');
    send.type = 'button';
    send.append(icon('terminal', 14), el('span', null, 'В терминал'));
    send.title = 'Вставить текст в терминал проекта (без Enter — проверь и отправь сам)';
    send.addEventListener('click', () => sendToTerminal(note, target, false));

    const sendDel = el('button', 'nt-sendbtn');
    sendDel.type = 'button';
    sendDel.append(icon('terminal', 14), el('span', null, '+ удалить'));
    sendDel.title = 'Вставить в терминал и удалить задачу из списка';
    sendDel.addEventListener('click', () => sendToTerminal(note, target, true));

    const toGlobal = target && target.kind === 'project';
    const moveBtn = el('button', 'nt-sendbtn nt-move');
    moveBtn.type = 'button';
    moveBtn.append(icon(toGlobal ? 'globe' : 'folder', 14), el('span', null, toGlobal ? 'В общие' : 'В проект'));
    moveBtn.title = toGlobal ? 'Перенести задачу в общие заметки' : 'Перенести задачу в активный проект';
    moveBtn.addEventListener('click', () => moveToOtherList(note, target));

    acts.append(send, sendDel, moveBtn);
    card.appendChild(acts);

    cardEls.set(note.id, card);
    return card;
  }

  function clampCard(card) {
    const body = card._clipBody;
    const btn = card._clipBtn;
    if (!body || !btn) return;
    const wasClip = body.classList.contains('clip');
    body.classList.add('clip');
    const overflow = body.scrollHeight > body.clientHeight + 2;
    if (!wasClip) body.classList.remove('clip');
    btn.style.display = overflow ? '' : 'none';
  }

  // ---------------- DnD ----------------
  function attachDnD(card, note) {
    const canDrag = view === 'kanban' || (view === 'list' && sortMode === 'manual' && !query);
    if (!canDrag) return;
    card.draggable = true;
    card.addEventListener('dragstart', (e) => {
      dragId = note.id;
      card.classList.add('nt-dragging');
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', note.id); } catch (_) {}
    });
    card.addEventListener('dragend', () => {
      dragId = null;
      card.classList.remove('nt-dragging');
      clearDropMarks();
    });
    if (view === 'list') {
      card.addEventListener('dragover', (e) => {
        if (!dragId || dragId === note.id) return;
        e.preventDefault();
        markDrop(card, e.clientY > card.getBoundingClientRect().top + card.offsetHeight / 2);
      });
      card.addEventListener('dragleave', () => card.classList.remove('nt-drop-before', 'nt-drop-after'));
      card.addEventListener('drop', (e) => {
        if (!dragId || dragId === note.id) return;
        e.preventDefault();
        const after = e.clientY > card.getBoundingClientRect().top + card.offsetHeight / 2;
        const src = dragId;
        clearDropMarks();
        reorder(src, note.id, after);
      });
    }
  }

  function markDrop(card, after) {
    clearDropMarks();
    card.classList.add(after ? 'nt-drop-after' : 'nt-drop-before');
  }

  function clearDropMarks() {
    document.querySelectorAll('.nt-drop-before, .nt-drop-after').forEach((n) => n.classList.remove('nt-drop-before', 'nt-drop-after'));
  }

  function attachKanbanDrop(colBody, status) {
    colBody.addEventListener('dragover', (e) => {
      if (!dragId) return;
      e.preventDefault();
      colBody.classList.add('nt-col-over');
    });
    colBody.addEventListener('dragleave', (e) => {
      if (!colBody.contains(e.relatedTarget)) colBody.classList.remove('nt-col-over');
    });
    colBody.addEventListener('drop', (e) => {
      if (!dragId) return;
      e.preventDefault();
      colBody.classList.remove('nt-col-over');
      const n = notes.find((x) => x.id === dragId);
      if (n && n.status !== status) { n.status = status; save(); updateChips(); }
      renderBody();
    });
  }

  // ---------------- операции списка ----------------
  function clearDone() {
    const n = notes.filter((x) => x.status === 'done').length;
    if (!n) return;
    showConfirm('Очистить выполненные?', t('Удалить выполненные задачи ({0})? Отменить нельзя.', n), 'Удалить', () => {
      notes = notes.filter((x) => x.status !== 'done');
      save();
      renderList();
    });
  }

  async function copyText(note) {
    try { lite.copyText(note.text || ''); toast('Скопировано в буфер'); }
    catch (_) { toast('Не удалось скопировать', { kind: 'err' }); }
  }

  function setView(v) {
    if (v === view) return;
    if (v === 'kanban' && !kanbanWidened) { try { lite.win.resizeBy(KANBAN_GROW); } catch (_) {} kanbanWidened = true; }
    else if (v === 'list' && kanbanWidened) { try { lite.win.resizeBy(-KANBAN_GROW); } catch (_) {} kanbanWidened = false; }
    view = v;
    settings.notesView = v;
    saveSettings();
    renderList();
  }

  function setSort(s) {
    if (s === sortMode) return;
    sortMode = s;
    settings.notesSort = s;
    saveSettings();
    renderList();
  }

  async function moveToOtherList(note, target) {
    if (!target) return;
    let destId;
    let destName;
    if (target.kind === 'project') {
      destId = GLOBAL_ID;
      destName = 'Общие';
    } else {
      const p = activeProject();
      if (!p) { toast('Нет активного проекта — некуда перенести'); return; }
      destId = p.id;
      destName = p.name;
    }
    let dest = await lite.store.notesGet(destId);
    if (readErr(dest)) {
      toast(t('Не прочитать список задач: {0} — он не изменится, пока файл не прочитается', readErr(dest)), { kind: 'err', ttl: 9000 });
      return;
    }
    if (!Array.isArray(dest)) dest = [];
    dest.unshift({ ...note, id: note.id, text: note.text, status: note.status, prio: note.prio, subtasks: note.subtasks || [] });
    await lite.store.notesSet(destId, dest);
    broadcastChange(destId);
    const ix = notes.indexOf(note);
    if (ix >= 0) notes.splice(ix, 1);
    save();
    renderList();
    toast(t('Перенесено в «{0}»', t(destName)));
  }

  function sendToTerminal(note, target, alsoDelete) {
    const proj = termProject(target);
    if (!proj) { toast('Нет активного проекта — некуда отправить'); return; }
    if (!note.text) { toast('Задача пустая'); return; }
    sendNoteToTerminal(proj, note.text);
    if (alsoDelete) deleteNote(note);
  }

  // ---------------- экспорт / импорт ----------------
  function exportMenu() {
    const curName = tab === 'global' ? t('общие') : (activeProject() ? activeProject().name : t('проект'));
    const { m, close } = makeModal(`
      <h2>Экспорт заметок</h2>
      <div class="nt-exp">
        <button class="btn" type="button" data-scope="current">${escAttr(t('JSON — этот список ({0})', curName))}</button>
        <button class="btn" type="button" data-scope="all">JSON — все заметки (все проекты + общие)</button>
        <button class="btn" type="button" data-scope="md">Markdown — скопировать текущий список в буфер</button>
      </div>
      <div class="modal-actions"><button class="btn" type="button" data-cancel>Отмена</button></div>`);
    m.querySelector('[data-scope="current"]').onclick = () => { close(); doExport('current'); };
    m.querySelector('[data-scope="all"]').onclick = () => { close(); doExport('all'); };
    m.querySelector('[data-scope="md"]').onclick = () => {
      close();
      const target = currentTarget();
      if (!target) { toast('Откройте проект или вкладку «Общие»'); return; }
      const md = notesToMarkdown(target.name, notes, t);
      try { lite.copyText(md); toast('Markdown скопирован в буфер'); }
      catch (_) { toast('Не удалось скопировать', { kind: 'err' }); }
    };
    m.querySelector('[data-cancel]').onclick = () => close();
  }

  async function doExport(scope) {
    const out = { _format: 'lite-notes', version: 1, exportedAt: new Date().toISOString() };
    let nameBase;
    if (scope === 'all') {
      out.projects = {};
      for (const p of (getProjects ? getProjects() : [])) {
        const arr = await lite.store.notesGet(p.id);
        if (Array.isArray(arr) && arr.length) out.projects[p.id] = { name: p.name, path: p.path, notes: arr };
      }
      const g = await lite.store.notesGet(GLOBAL_ID);
      out.global = Array.isArray(g) ? g : [];
      nameBase = 'lite-notes-all';
    } else {
      const target = currentTarget();
      if (!target) { toast('Откройте проект или вкладку «Общие»'); return; }
      if (target.kind === 'global') { out.global = notes.slice(); nameBase = 'lite-notes-global'; }
      else { out.projects = { [target.id]: { name: target.name, path: target.proj.path, notes: notes.slice() } }; nameBase = 'lite-notes-' + target.name; }
    }
    const r = await lite.store.notesExport(JSON.stringify(out, null, 2), nameBase);
    if (!r || r.canceled) return;
    if (r.error) { toast(t('Ошибка экспорта: {0}', r.error), { kind: 'err' }); return; }
    toast('Экспортировано в файл');
  }

  async function mergeInto(id, incoming) {
    if (!Array.isArray(incoming)) return 0;
    let cur = await lite.store.notesGet(id);
    if (readErr(cur)) throw new Error(readErr(cur));
    if (!Array.isArray(cur)) cur = [];
    const seen = new Set(cur.map((n) => n && n.id));
    let added = 0;
    for (const n of incoming) {
      if (!n || typeof n.text !== 'string') continue;
      const nid = (n.id && !seen.has(n.id)) ? n.id : genId();
      if (seen.has(nid)) continue;
      seen.add(nid);
      const norm = {
        ...n,
        id: nid,
        text: n.text,
        status: STATUS.includes(n.status) ? n.status : (n.status === 'review' ? 'doing' : 'todo'),
        prio: typeof n.prio === 'number' ? n.prio : 0,
        subtasks: Array.isArray(n.subtasks) ? n.subtasks : [],
      };
      cur.push(norm);
      added++;
    }
    if (added) { await lite.store.notesSet(id, cur); broadcastChange(id); }
    return added;
  }

  function normalizeNotes(incoming) {
    return (Array.isArray(incoming) ? incoming : [])
      .filter((n) => n && typeof n.text === 'string')
      .map((n) => ({
        ...n,
        id: n.id || genId(),
        text: n.text,
        status: STATUS.includes(n.status) ? n.status : (n.status === 'review' ? 'doing' : 'todo'),
        prio: typeof n.prio === 'number' ? n.prio : 0,
        subtasks: Array.isArray(n.subtasks) ? n.subtasks : [],
      }));
  }

  async function replaceInto(id, incoming) {
    const arr = normalizeNotes(incoming);
    await lite.store.notesSet(id, arr);
    broadcastChange(id);
    return arr.length;
  }

  async function importNotes() {
    const r = await lite.store.notesImport();
    if (!r || r.canceled) return;
    if (r.error) { toast(t('Ошибка импорта: {0}', r.error), { kind: 'err' }); return; }
    let data;
    try { data = JSON.parse(r.content); }
    catch { toast('Файл не является JSON', { kind: 'err' }); return; }
    if (!data || data._format !== 'lite-notes') { toast('Это не файл заметок LiteEditor', { kind: 'err' }); return; }
    chooseImportMode(data);
  }

  function chooseImportMode(data) {
    const hasGlobal = Array.isArray(data.global);
    const projCount = (data.projects && typeof data.projects === 'object') ? Object.keys(data.projects).length : 0;
    const scope = [
      hasGlobal ? t('общие') : null,
      projCount ? t('проектов: {0}', projCount) : null,
    ].filter(Boolean).join(' · ') || t('нет данных');
    const { m, close } = makeModal(`
      <h2>Импорт заметок</h2>
      <div class="nt-modal-hint">${escAttr(t('В файле: {0}.', scope))}</div>
      <div class="nt-imp-warn">⚠ <b>Заменить</b> (по умолчанию) — затрёт эти списки данными из файла, текущие задачи в них пропадут.<br><b>Добавить</b> — допишет недостающие, ничего не теряя.</div>
      <div class="nt-exp">
        <button class="btn primary" type="button" data-mode="replace">Заменить (по умолчанию)</button>
        <button class="btn" type="button" data-mode="merge">Добавить к существующим</button>
      </div>
      <div class="modal-actions"><button class="btn" type="button" data-cancel>Отмена</button></div>`);
    m.querySelector('[data-mode="replace"]').onclick = () => { close(); applyImport(data, 'replace'); };
    m.querySelector('[data-mode="merge"]').onclick = () => { close(); applyImport(data, 'merge'); };
    m.querySelector('[data-cancel]').onclick = () => close();
    setTimeout(() => m.querySelector('[data-mode="replace"]').focus(), 0);
  }

  async function applyImport(data, mode) {
    let lists = 0;
    let total = 0;
    const handle = async (id, arr) => {
      if (!Array.isArray(arr)) return;
      try { total += await (mode === 'replace' ? replaceInto(id, arr) : mergeInto(id, arr)); lists++; }
      catch (e) { toast(t('Список {0} не тронут: {1}', id, (e && e.message) || e), { kind: 'err', ttl: 9000 }); }
    };
    if (Array.isArray(data.global)) await handle(GLOBAL_ID, data.global);
    if (data.projects && typeof data.projects === 'object') {
      for (const [pid, entry] of Object.entries(data.projects)) {
        await handle(pid, entry && Array.isArray(entry.notes) ? entry.notes : (Array.isArray(entry) ? entry : null));
      }
    }
    loadedId = null;
    await renderPanel();
    if (mode === 'replace') toast(t('Заменено списков: {0} ({1} задач)', lists, total));
    else toast(total ? t('Добавлено задач: {0} в {1} списк(а/ов)', total, lists) : 'Новых задач не найдено — всё уже есть');
  }

  // ---------------- вкладки и панель ----------------
  function switchTab(name) {
    if (name === tab) return;
    tab = name;
    settings.notesTab = name;
    saveSettings();
    loadedId = null;
    renderPanel();
  }

  async function renderPanel() {
    if (!notesOpen) return;
    if (tab === 'calendar') { renderList(); return; }
    const target = currentTarget();
    if (target && target.id !== loadedId) {
      const ok = await load(target.id);
      if (!ok || !notesOpen) return;
    } else if (!target) {
      notes = [];
      loadedId = null;
    }
    renderList();
  }

  function setNotesOpen(open, opts = {}) {
    if (open && tab === 'project' && !activeProject() && !opts.allowEmpty) {
      toast('Сначала открой проект');
      return;
    }
    if (open === notesOpen) { if (open) renderPanel(); return; }
    if (open) closeOtherPanels('notes');
    const delta = layout.notes + GUTTER;
    notesOpen = open;
    $('#notes-pane').classList.toggle('hidden', !open);
    $('#gutter-notes').classList.toggle('hidden', !open);
    if (opts.grow !== false) lite.win.growBy(open ? delta : -delta);
    saveUiState();
    if (open) renderPanel();
    else { loadedId = null; }
    setTimeout(refitActiveTerminal, 150);
  }

  function toggleNotes() { setNotesOpen(!notesOpen); }

  return {
    isOpen: () => notesOpen,
    setOpen: setNotesOpen,
    toggle: toggleNotes,
    exportMenu,
    importNotes,
    renderPanel: () => renderPanel(),
    onExternalChange: (id) => { if (notesOpen && id === loadedId) { loadedId = null; renderPanel(); } },
    onAgendaExternalChange: () => { if (notesOpen && tab === 'calendar') agenda.reload(); },
    focusCalendar: () => {
      if (tab !== 'calendar') { tab = 'calendar'; settings.notesTab = 'calendar'; saveSettings(); }
      if (!notesOpen) setNotesOpen(true, { allowEmpty: true });
      else renderPanel();
    },
  };
}
