export const DEFAULT_WINDOW_SIZE = 20;
export const DEFAULT_WINDOW_STEP = 10;

function normalizeWindowSize(windowSize = DEFAULT_WINDOW_SIZE) {
  return Math.max(1, Number(windowSize) || DEFAULT_WINDOW_SIZE);
}

function normalizeWindowStep(stepSize = DEFAULT_WINDOW_STEP) {
  return Math.max(1, Number(stepSize) || DEFAULT_WINDOW_STEP);
}

export function clampWindowState(win, totalCount) {
  const total = Math.max(0, Number(totalCount) || 0);
  const windowSize = normalizeWindowSize(win?.windowSize);
  const stepSize = normalizeWindowStep(win?.stepSize);
  if (total === 0) {
    return { start: 0, end: 0, total: 0, windowSize, stepSize, hasPrev: false, hasNext: false };
  }
  const rawEnd = Number(win?.end);
  const rawStart = Number(win?.start);
  let end = Math.min(total, Math.max(0, Number.isFinite(rawEnd) ? rawEnd : total));
  let start = Math.max(0, Math.min(end, Number.isFinite(rawStart) ? rawStart : Math.max(0, end - windowSize)));
  if (end - start > windowSize) {
    start = end - windowSize;
  }
  if (end - start < Math.min(windowSize, total)) {
    const needed = Math.min(windowSize, total) - (end - start);
    const takeBefore = Math.min(start, needed);
    start -= takeBefore;
    end = Math.min(total, end + (needed - takeBefore));
  }
  return {
    start,
    end,
    total,
    windowSize,
    stepSize,
    hasPrev: start > 0,
    hasNext: end < total,
  };
}

export function createWindowState(
  totalCount,
  { windowSize = DEFAULT_WINDOW_SIZE, stepSize = DEFAULT_WINDOW_STEP } = {}
) {
  const total = Math.max(0, Number(totalCount) || 0);
  const wSize = normalizeWindowSize(windowSize);
  const sSize = normalizeWindowStep(stepSize);
  const start = Math.max(0, total - wSize);
  return {
    start,
    end: total,
    total,
    windowSize: wSize,
    stepSize: sSize,
    hasPrev: start > 0,
    hasNext: false,
  };
}

export function shiftWindowUp(win, totalCount) {
  const cur = clampWindowState(win, totalCount);
  if (cur.start <= 0) return cur;
  const nextStart = Math.max(0, cur.start - cur.stepSize);
  const nextEnd = Math.min(cur.total, nextStart + cur.windowSize);
  return {
    ...cur,
    start: nextStart,
    end: nextEnd,
    hasPrev: nextStart > 0,
    hasNext: nextEnd < cur.total,
  };
}

export function shiftWindowDown(win, totalCount) {
  const cur = clampWindowState(win, totalCount);
  if (cur.end >= cur.total) return cur;
  const nextEnd = Math.min(cur.total, cur.end + cur.stepSize);
  const nextStart = Math.max(0, nextEnd - cur.windowSize);
  return {
    ...cur,
    start: nextStart,
    end: nextEnd,
    hasPrev: nextStart > 0,
    hasNext: nextEnd < cur.total,
  };
}

export function followTailWindow(win, totalCount, { isPinnedToBottom = true } = {}) {
  const total = Math.max(0, Number(totalCount) || 0);
  const windowSize = normalizeWindowSize(win?.windowSize);
  const stepSize = normalizeWindowStep(win?.stepSize);
  if (isPinnedToBottom) {
    return createWindowState(total, { windowSize, stepSize });
  }
  return clampWindowState(win, total);
}

export function sliceWindowItems(items = [], win = null) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  const clamped = win ? clampWindowState(win, total) : createWindowState(total);
  return {
    items: list.slice(clamped.start, clamped.end),
    start: clamped.start,
    end: clamped.end,
    total,
    prevCount: clamped.start,
    nextCount: Math.max(0, total - clamped.end),
    windowState: clamped,
  };
}

export function renderWindowSentinelHtml({
  dir = 'up',
  start = 0,
  end = 0,
  total = 0,
  remaining = 0,
  stepSize = DEFAULT_WINDOW_STEP,
} = {}) {
  if (!remaining || remaining <= 0) return '';
  const step = Math.min(remaining, normalizeWindowStep(stepSize));
  if (dir === 'up') {
    return `
      <div class="q-win-sentinel is-top" data-win-sentinel="up">
        <span class="q-win-sentinel-info">⬆ Показаны ${start + 1}–${end} из ${total} · ещё ${remaining} выше</span>
        <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-win-dir="up">Загрузить +${step}</button>
      </div>
    `;
  }
  return `
    <div class="q-win-sentinel is-bottom" data-win-sentinel="down">
      <span class="q-win-sentinel-info">⬇ Ещё ${remaining} ниже</span>
      <div class="q-win-sentinel-acts">
        <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-win-dir="down">Загрузить +${step}</button>
        <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-win-dir="tail">⏬ К последним</button>
      </div>
    </div>
  `;
}
