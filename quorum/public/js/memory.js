import { esc } from './utils.js';

const SHELF_META = [
  { id: 'rules', patchKey: 'addRules', icon: '📐', label: 'Правила и архитектура', hint: 'Инварианты, соглашения и границы' },
  { id: 'barriers', patchKey: 'addBarriers', icon: '🚫', label: 'Известные грабли', hint: 'Что не сработало и чего избегать' },
  { id: 'buildingBlocks', patchKey: 'addBuildingBlocks', icon: '🧱', label: 'Рабочие кирпичики', hint: 'Успешные паттерны и решения' },
  { id: 'environment', patchKey: 'addEnvQuirks', icon: '⚙️', label: 'Окружение', hint: 'Пути, venv, тесты и специфика среды' },
];

export function renderMemoryView(
  container,
  {
    memory = null,
    sessions = [],
    searchText = '',
    onSearchChange,
    onRescan,
    onSyncAgents,
    onPromoteFromSession,
    onAddItem,
    onTogglePin,
    onRemoveItem,
  } = {}
) {
  if (!container) return;
  if (!memory) {
    container.innerHTML = '<div class="q-empty">Загрузка Памяти проекта...</div>';
    return;
  }

  const shelves = memory.shelves || {};
  const q = String(searchText || '').trim().toLowerCase();

  const renderShelf = (meta) => {
    const rawItems = Array.isArray(shelves[meta.id]) ? shelves[meta.id] : [];
    const items = q
      ? rawItems.filter((item) => String(item.text || '').toLowerCase().includes(q))
      : rawItems;
    const sorted = [...items].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));

    const listHtml = sorted.length
      ? sorted
          .map(
            (item) => `
          <div class="q-mem-item${item.pinned ? ' is-pinned' : ''}">
            <span class="q-mem-item-text">${esc(item.text)}</span>
            <div class="q-mem-item-acts">
              <button type="button" class="q-icon-btn" data-mem-pin="${esc(item.id || item.text)}" data-mem-is-pinned="${item.pinned ? '1' : '0'}" title="${item.pinned ? 'Открепить' : 'Закрепить в промптах'}">${item.pinned ? '📍' : '📌'}</button>
              <button type="button" class="q-icon-btn" data-mem-del="${esc(item.id || item.text)}" title="Удалить запись">🗑️</button>
            </div>
          </div>`
          )
          .join('')
      : `<div class="q-muted-sm">${q ? 'Совпадений нет' : 'Пока пусто'}</div>`;

    return `
      <section class="q-mem-shelf" data-shelf="${esc(meta.id)}">
        <div class="q-mem-shelf-head">
          <div>
            <strong>${esc(meta.icon)} ${esc(meta.label)}</strong>
            <span class="q-col-count">${rawItems.length}</span>
          </div>
          <span class="q-muted-sm">${esc(meta.hint)}</span>
        </div>
        <div class="q-mem-shelf-list">${listHtml}</div>
        <form class="q-mem-add-form" data-mem-add-form="${esc(meta.patchKey)}">
          <input type="text" class="q-mem-add-in" placeholder="Добавить запись..." maxlength="260" required />
          <button type="submit" class="q-btn q-btn-xs q-btn-primary">+</button>
        </form>
      </section>
    `;
  };

  const sessionOpts = (Array.isArray(sessions) ? sessions : [])
    .slice(0, 25)
    .map((s) => `<option value="${esc(s.id)}">🧪 ${esc(s.title)}</option>`)
    .join('');

  const stackHtml = (memory.stack || []).length
    ? memory.stack.map((s) => `<span class="q-tech-chip" title="${esc(s.details)}">${esc(s.file)}</span>`).join('')
    : '<span class="q-muted-sm">Не определено</span>';

  const keyFilesHtml = (memory.keyFiles || []).length
    ? memory.keyFiles.slice(0, 24).map((f) => `<code>${esc(f)}</code>`).join(' ')
    : '<span class="q-muted-sm">Нет закреплённых файлов</span>';

  container.__memCallbacks = {
    onSearchChange,
    onRescan,
    onSyncAgents,
    onPromoteFromSession,
    onAddItem,
    onTogglePin,
    onRemoveItem,
  };

  const renderPromoteSlotHtml = () =>
    sessionOpts
      ? `<div class="q-mem-promote-wrap">
          <select id="q-mem-promote-sel" class="q-lab-select">${sessionOpts}</select>
          <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-mem-promote-btn" title="Перенести проверенные выводы и барьеры сессии в Память">✨ Из сессии</button>
        </div>`
      : '';

  const existingPromoteSel = container.querySelector('#q-mem-promote-sel');
  const prevPromoteVal = existingPromoteSel?.value || '';
  const prevPromoteFocused = typeof document !== 'undefined' && document.activeElement === existingPromoteSel;
  const prevPassportOpen = Boolean(container.querySelector('.q-mem-passport')?.open);
  const addDrafts = new Map();
  let focusedShelfKey = '';
  let focusedSelStart = null;
  let focusedSelEnd = null;
  const activeElBefore = typeof document !== 'undefined' ? document.activeElement : null;
  container.querySelectorAll('[data-mem-add-form]').forEach((form) => {
    const k = form.getAttribute('data-mem-add-form');
    const inp = form.querySelector('.q-mem-add-in');
    if (k && inp && inp.value) addDrafts.set(k, inp.value);
    if (k && inp && inp === activeElBefore) {
      focusedShelfKey = k;
      try {
        focusedSelStart = inp.selectionStart;
        focusedSelEnd = inp.selectionEnd;
      } catch {
        // ignore
      }
    }
  });

  const prevBodyScrollTop = container.querySelector('#q-mem-body')?.scrollTop || 0;
  const prevContainerScrollTop = container.scrollTop || 0;
  const existingSearch = container.querySelector('#q-mem-search');
  if (!existingSearch) {
    container.innerHTML = `
      <div class="q-memory-wrap">
        <div class="q-board-head">
          <div class="q-board-head-left">
            <strong>🧠 Память проекта (4 полки)</strong>
            <span class="q-muted-sm">Автоматически загружается в каждую сессию этого проекта</span>
          </div>
          <div class="q-board-tools">
            <input type="search" id="q-mem-search" class="q-board-search" placeholder="Поиск по Памяти..." value="${esc(searchText || '')}" />
            <span class="q-mem-promote-slot">${renderPromoteSlotHtml()}</span>
            <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-mem-rescan-btn">🔄 Пересканировать</button>
            <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-mem-agents-btn">📄 AGENTS.md</button>
          </div>
        </div>
        <div class="q-mem-body" id="q-mem-body"></div>
      </div>
    `;
    const searchEl = container.querySelector('#q-mem-search');
    searchEl?.addEventListener('input', () => container.__memCallbacks?.onSearchChange?.(searchEl.value));
    container.querySelector('#q-mem-rescan-btn')?.addEventListener('click', () => container.__memCallbacks?.onRescan?.());
    container.querySelector('#q-mem-agents-btn')?.addEventListener('click', () => container.__memCallbacks?.onSyncAgents?.());
    container.querySelector('.q-mem-promote-slot')?.addEventListener('click', (ev) => {
      if (!ev.target?.closest?.('#q-mem-promote-btn')) return;
      const sel = container.querySelector('#q-mem-promote-sel');
      if (sel?.value) container.__memCallbacks?.onPromoteFromSession?.(sel.value);
    });
  } else {
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (activeEl !== existingSearch && existingSearch.value !== String(searchText || '')) {
      existingSearch.value = String(searchText || '');
    }
    const promoteSlot = container.querySelector('.q-mem-promote-slot');
    if (promoteSlot) {
      promoteSlot.innerHTML = renderPromoteSlotHtml();
      const restoredSel = promoteSlot.querySelector('#q-mem-promote-sel');
      if (restoredSel && prevPromoteVal && Array.from(restoredSel.options).some((o) => o.value === prevPromoteVal)) {
        restoredSel.value = prevPromoteVal;
      }
      if (restoredSel && prevPromoteFocused) restoredSel.focus?.({ preventScroll: true });
    }
  }

  const bodyEl = container.querySelector('#q-mem-body');
  if (!bodyEl) return;
  bodyEl.innerHTML = `
    <div class="q-mem-grid">${SHELF_META.map(renderShelf).join('')}</div>
    <details class="q-mem-passport"${prevPassportOpen ? ' open' : ''}>
      <summary>📋 Паспорт репозитория · Стек (${(memory.stack || []).length}) · Ключевые файлы (${(memory.keyFiles || []).length})</summary>
      <div class="q-mem-passport-body">
        <div><strong>Стек:</strong> <div class="q-mem-chips">${stackHtml}</div></div>
        <div><strong>Ключевые файлы:</strong> <div class="q-mem-chips">${keyFilesHtml}</div></div>
      </div>
    </details>
  `;

  bodyEl.querySelectorAll('[data-mem-add-form]').forEach((form) => {
    const k = form.getAttribute('data-mem-add-form');
    const inp = form.querySelector('.q-mem-add-in');
    if (k && inp && addDrafts.has(k)) {
      inp.value = addDrafts.get(k);
    }
    if (k && inp && k === focusedShelfKey) {
      try {
        inp.focus({ preventScroll: true });
        if (typeof focusedSelStart === 'number') inp.setSelectionRange?.(focusedSelStart, focusedSelEnd ?? focusedSelStart);
      } catch {
        // ignore
      }
    }
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (form.dataset?.submitting === '1') return;
      const input = form.querySelector('.q-mem-add-in');
      const val = input?.value?.trim() || '';
      if (!val) return;
      const shelfKey = form.getAttribute('data-mem-add-form');
      if (form.dataset) form.dataset.submitting = '1';
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const ok = await container.__memCallbacks?.onAddItem?.(shelfKey, val);
        if (ok !== false && ok !== null) {
          if (input && String(input.value || '').trim() === val) {
            input.value = '';
          }
          const liveInput = Array.from(container.querySelectorAll('[data-mem-add-form]') || [])
            .find((f) => f.getAttribute('data-mem-add-form') === shelfKey)
            ?.querySelector('.q-mem-add-in');
          if (liveInput && String(liveInput.value || '').trim() === val) {
            liveInput.value = '';
          }
        }
      } finally {
        if (form.dataset) delete form.dataset.submitting;
        if (submitBtn && submitBtn.isConnected !== false) submitBtn.disabled = false;
      }
    });
  });
  bodyEl.querySelectorAll('[data-mem-pin]').forEach((btn) => {
    btn.addEventListener('click', () => {
      container.__memCallbacks?.onTogglePin?.(
        btn.getAttribute('data-mem-pin'),
        btn.getAttribute('data-mem-is-pinned') === '1'
      );
    });
  });
  bodyEl.querySelectorAll('[data-mem-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      container.__memCallbacks?.onRemoveItem?.(btn.getAttribute('data-mem-del'));
    });
  });
  bodyEl.scrollTop = prevBodyScrollTop;
  container.scrollTop = prevContainerScrollTop;
}
