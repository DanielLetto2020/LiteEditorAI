import { esc } from './utils.js';

const BOARD_COLUMNS_V2 = [
  { id: 'backlog', label: 'Бэклог', icon: '💡', emptyText: 'Идеи, GAP и задачи к запуску' },
  { id: 'in_progress', label: 'В работе', icon: '⚡', emptyText: 'Запущенные сессии' },
  { id: 'review', label: 'На приёмке', icon: '🔍', emptyText: 'Готово к проверке' },
  { id: 'done', label: 'Готово', icon: '✅', emptyText: 'Принятые задачи' },
];

function renderBoardCardHtml(card, busyCardIds = null) {
  const exec = card.execution && typeof card.execution === 'object' ? card.execution : {};
  const runTypeBadge = '🧪 R&D';
  const priorityBadge = card.priority === 'high' ? '<span class="q-card-pri-high" title="Высокий приоритет">🔥</span>' : '';
  const sessionId = exec.sessionId || '';
  const isBusy = Boolean(busyCardIds?.has?.(card.id));

  let footerActions = '';
  if (card.column === 'backlog') {
    footerActions = `<button type="button" class="q-btn q-btn-xs q-btn-primary" data-card-launch="${esc(card.id)}" title="Создать и открыть сессию по этой задаче"${isBusy ? ' disabled' : ''}>▶ В работу</button>`;
  } else if (card.column === 'review') {
    footerActions = `
      <button type="button" class="q-btn q-btn-xs q-btn-approve" data-card-accept="${esc(card.id)}" title="Принять результат в Готово"${isBusy ? ' disabled' : ''}>✅ Принять</button>
      <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-card-reject="${esc(card.id)}" title="Отклонить с записью причины в Память">✕ Отклонить</button>
    `;
  } else if (card.column === 'in_progress' && sessionId) {
    footerActions = `<button type="button" class="q-btn q-btn-xs q-btn-ghost" data-card-session="${esc(sessionId)}">Открыть сессию →</button>`;
  }

  return `
    <article
      class="q-sticker q-board-card col-${esc(card.column)}${card.pinned ? ' pinned' : ''}"
      draggable="true"
      data-card-id="${esc(card.id)}"
    >
      <div class="q-sticker-top">
        <span class="q-sticker-author">
          ${card.pinned ? '📍 ' : ''}${priorityBadge}
          <span class="q-card-type-pill">${esc(runTypeBadge)}</span>
        </span>
        <div class="q-sticker-btns">
          <button type="button" class="q-icon-btn" data-card-pin="${esc(card.id)}" title="${card.pinned ? 'Открепить' : 'Закрепить'}">${card.pinned ? '📍' : '📌'}</button>
          <button type="button" class="q-icon-btn" data-card-edit="${esc(card.id)}" title="Редактировать">✏️</button>
          <button type="button" class="q-icon-btn" data-card-del="${esc(card.id)}" title="Удалить">🗑️</button>
        </div>
      </div>
      <div class="q-sticker-title">${esc(card.title)}</div>
      ${card.body ? `<div class="q-sticker-body">${esc(card.body)}</div>` : ''}
      ${exec.resultSummary ? `<div class="q-card-result-summary">${esc(exec.resultSummary)}</div>` : ''}
      <div class="q-sticker-foot">
        <span>${
          sessionId
            ? `<button type="button" class="q-link-btn" data-card-session="${esc(sessionId)}" title="Перейти в сессию">🔗 ${esc(sessionId.slice(0, 12))}</button>`
            : exec.commitHash
              ? `<code class="q-tech-only">${esc(exec.commitHash.slice(0, 7))}</code>`
              : ''
        }</span>
        <div class="q-card-foot-acts">${footerActions}</div>
      </div>
    </article>
  `;
}

function renderColumnHtml(col, items, busyCardIds = null) {
  const sorted = [...items].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  const cardsHtml = sorted.length
    ? sorted.map((c) => renderBoardCardHtml(c, busyCardIds)).join('')
    : `<div class="q-col-empty">${esc(col.emptyText)}</div>`;

  return `
    <div class="q-board-col" data-col-drop="${esc(col.id)}">
      <div class="q-board-col-head col-${esc(col.id)}">
        <span>${esc(col.icon)} ${esc(col.label)}</span>
        <div class="q-col-head-right">
          <span class="q-col-count">${sorted.length}</span>
          <button type="button" class="q-icon-btn" data-add-col="${esc(col.id)}" title="Добавить карточку">+</button>
        </div>
      </div>
      <div class="q-board-col-body">${cardsHtml}</div>
    </div>
  `;
}

export function renderBoard(
  container,
  {
    cards = null,
    filterText = '',
    showRejected = false,
    busyCardIds = null,
    onFilterChange,
    onToggleRejected,
    onOpenModal,
    onMoveCard,
    onTogglePin,
    onDeleteCard,
    onLaunchCard,
    onAcceptCard,
    onRejectCard,
    onOpenSession,
  } = {}
) {
  if (!container) return;
  const rawList = Array.isArray(cards) ? cards : [];
  const q = String(filterText || '').trim().toLowerCase();
  const filtered = q
    ? rawList.filter((c) => `${c.title || ''} ${c.body || ''} ${c.criteria || ''}`.toLowerCase().includes(q))
    : rawList;

  const mainColsHtml = BOARD_COLUMNS_V2.map((col) =>
    renderColumnHtml(col, filtered.filter((c) => c.column === col.id), busyCardIds)
  ).join('');

  const rejectedCards = filtered.filter((c) => c.column === 'rejected');
  const rejectedDrawerHtml = rejectedCards.length
    ? `
      <div class="q-board-rejected-wrap">
        <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-board-rejected-toggle">
          ${showRejected ? '▾' : '▸'} 🗄️ Отклонено (${rejectedCards.length})
        </button>
        ${
          showRejected
            ? `<div class="q-board-rejected-grid" data-col-drop="rejected">${rejectedCards.map((c) => renderBoardCardHtml(c, busyCardIds)).join('')}</div>`
            : ''
        }
      </div>
    `
    : '';

  container.__boardCallbacks = {
    cards: rawList,
    onFilterChange,
    onToggleRejected,
    onOpenModal,
    onMoveCard,
    onTogglePin,
    onDeleteCard,
    onLaunchCard,
    onAcceptCard,
    onRejectCard,
    onOpenSession,
  };

  const existingSearch = container.querySelector('#q-board-search');
  if (!existingSearch) {
    container.innerHTML = `
      <div class="q-board-wrap">
        <div class="q-board-head">
          <div class="q-board-head-left">
            <strong>📌 Доска задач проекта</strong>
            <span class="q-muted-sm">Запуск карточки создаёт R&amp;D-сессию · Приёмка переносит в Готово и пополняет Память</span>
          </div>
          <div class="q-board-tools">
            <input type="search" id="q-board-search" class="q-board-search" placeholder="Найти карточку..." value="${esc(filterText || '')}" />
            <button type="button" class="q-btn q-btn-sm q-btn-primary" id="q-board-new-btn">+ Новая карточка</button>
          </div>
        </div>
        <div class="q-board-scroll" id="q-board-scroll-zones">
          <div class="q-kanban-4" id="q-board-kanban">${mainColsHtml}</div>
          ${rejectedDrawerHtml}
        </div>
      </div>
    `;
    const searchEl = container.querySelector('#q-board-search');
    searchEl?.addEventListener('input', () => container.__boardCallbacks?.onFilterChange?.(searchEl.value));
    container.querySelector('#q-board-new-btn')?.addEventListener('click', () => {
      container.__boardCallbacks?.onOpenModal?.(null, 'backlog');
    });
  } else {
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (activeEl !== existingSearch && existingSearch.value !== String(filterText || '')) {
      existingSearch.value = String(filterText || '');
    }
    const zonesSlot = container.querySelector('#q-board-scroll-zones');
    const prevScroll = zonesSlot?.scrollTop || 0;
    if (zonesSlot) {
      zonesSlot.innerHTML = `<div class="q-kanban-4" id="q-board-kanban">${mainColsHtml}</div>${rejectedDrawerHtml}`;
      zonesSlot.scrollTop = prevScroll;
    }
  }

  const cb = container.__boardCallbacks;
  container.querySelector('#q-board-rejected-toggle')?.addEventListener('click', () => cb.onToggleRejected?.());
  container.querySelectorAll('[data-add-col]').forEach((btn) => {
    btn.addEventListener('click', () => cb.onOpenModal?.(null, btn.getAttribute('data-add-col')));
  });
  container.querySelectorAll('[data-card-pin]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      cb.onTogglePin?.(btn.getAttribute('data-card-pin'));
    });
  });
  container.querySelectorAll('[data-card-edit]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const card = (cb.cards || []).find((x) => x.id === btn.getAttribute('data-card-edit'));
      if (card) cb.onOpenModal?.(card);
    });
  });
  container.querySelectorAll('[data-card-del]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      cb.onDeleteCard?.(btn.getAttribute('data-card-del'));
    });
  });
  container.querySelectorAll('[data-card-launch]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (btn.disabled) return;
      const cardId = btn.getAttribute('data-card-launch');
      btn.disabled = true;
      Promise.resolve(cb.onLaunchCard?.(cardId)).finally(() => {
        if (btn.isConnected && !busyCardIds?.has?.(cardId)) btn.disabled = false;
      });
    });
  });
  container.querySelectorAll('[data-card-accept]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (btn.disabled) return;
      const cardId = btn.getAttribute('data-card-accept');
      btn.disabled = true;
      Promise.resolve(cb.onAcceptCard?.(cardId)).finally(() => {
        if (btn.isConnected && !busyCardIds?.has?.(cardId)) btn.disabled = false;
      });
    });
  });
  container.querySelectorAll('[data-card-reject]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      cb.onRejectCard?.(btn.getAttribute('data-card-reject'));
    });
  });
  container.querySelectorAll('[data-card-session]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      cb.onOpenSession?.(btn.getAttribute('data-card-session'));
    });
  });
  container.querySelectorAll('[data-card-id]').forEach((cardEl) => {
    cardEl.addEventListener('click', (ev) => {
      if (ev.target.closest('button')) return;
      const card = (cb.cards || []).find((x) => x.id === cardEl.getAttribute('data-card-id'));
      if (card) cb.onOpenModal?.(card);
    });
  });

  let draggedId = null;
  container.querySelectorAll('[data-card-id]').forEach((cardEl) => {
    cardEl.addEventListener('dragstart', (ev) => {
      draggedId = cardEl.getAttribute('data-card-id');
      cardEl.classList.add('dragging');
      ev.dataTransfer?.setData('application/x-quorum-card', draggedId);
      ev.dataTransfer?.setData('text/plain', draggedId);
    });
    cardEl.addEventListener('dragend', () => {
      cardEl.classList.remove('dragging');
      draggedId = null;
    });
  });

  container.querySelectorAll('[data-col-drop]').forEach((colEl) => {
    colEl.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      colEl.classList.add('drag-over');
    });
    colEl.addEventListener('dragleave', (ev) => {
      if (!colEl.contains(ev.relatedTarget)) {
        colEl.classList.remove('drag-over');
      }
    });
    colEl.addEventListener('drop', (ev) => {
      ev.preventDefault();
      colEl.classList.remove('drag-over');
      const mimeId = ev.dataTransfer?.getData('application/x-quorum-card') || '';
      const id = draggedId || mimeId;
      const targetCol = colEl.getAttribute('data-col-drop');
      const card = (cb.cards || []).find((c) => c.id === id);
      if (id && targetCol && card && card.column !== targetCol) {
        cb.onMoveCard?.(id, targetCol);
      }
    });
  });
}
