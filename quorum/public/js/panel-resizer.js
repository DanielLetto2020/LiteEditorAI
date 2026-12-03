export const PANEL_WIDTH_DEFAULTS = {
  left: { key: 'quorum-left-width', cssVar: '--q-left-width', def: 296, min: 200, max: 560 },
  labSide: { key: 'quorum-lab-side-width', cssVar: '--q-lab-side-width', def: 430, min: 280, max: 760 },
};

export function clampPanelWidth(
  rawWidth,
  { min = 200, max = 600, def = 260, viewportWidth = 0 } = {}
) {
  if (rawWidth === null || rawWidth === undefined || rawWidth === '' || typeof rawWidth === 'boolean') {
    return def;
  }
  const n = Number(rawWidth);
  if (!Number.isFinite(n)) return def;
  const vp = Number(viewportWidth) || 0;
  const upper = vp > 0 ? Math.max(min, Math.min(max, Math.floor(vp * 0.55))) : max;
  return Math.max(min, Math.min(upper, Math.round(n)));
}

export function computeResizedWidth({
  startWidth = 260,
  deltaX = 0,
  edge = 'right',
  min = 200,
  max = 600,
  def = 260,
  viewportWidth = 0,
} = {}) {
  const sw = Number(startWidth);
  const base = Number.isFinite(sw) ? sw : def;
  const dx = Number(deltaX) || 0;
  const raw = edge === 'left' ? base - dx : base + dx;
  return clampPanelWidth(raw, { min, max, def, viewportWidth });
}

export function loadSavedPanelWidth(
  panelKey,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  viewportWidth = 0
) {
  const cfg = PANEL_WIDTH_DEFAULTS[panelKey];
  if (!cfg) return 0;
  try {
    if (!storage || typeof storage.getItem !== 'function') return cfg.def;
    const raw = storage.getItem(cfg.key);
    return clampPanelWidth(raw, { ...cfg, viewportWidth });
  } catch {
    return cfg.def;
  }
}

export function savePanelWidth(
  panelKey,
  width,
  storage = typeof localStorage !== 'undefined' ? localStorage : null
) {
  const cfg = PANEL_WIDTH_DEFAULTS[panelKey];
  if (!cfg) return cfg?.def || 0;
  const clamped = clampPanelWidth(width, cfg);
  try {
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(cfg.key, String(clamped));
    }
  } catch {
    // ignore storage quota errors
  }
  return clamped;
}

function applyPanelWidth(
  panelKey,
  width,
  rootEl = typeof document !== 'undefined' ? document.documentElement : null
) {
  const cfg = PANEL_WIDTH_DEFAULTS[panelKey];
  if (!cfg) return 0;
  const vpW = typeof window !== 'undefined' ? window.innerWidth || 0 : 0;
  const clamped = clampPanelWidth(width, { ...cfg, viewportWidth: vpW });
  if (rootEl?.style?.setProperty) {
    rootEl.style.setProperty(cfg.cssVar, `${clamped}px`);
  }
  return clamped;
}

export function restoreAllPanelWidths(
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  rootEl = typeof document !== 'undefined' ? document.documentElement : null
) {
  const vpW = typeof window !== 'undefined' ? window.innerWidth || 0 : 0;
  const applied = {};
  for (const panelKey of Object.keys(PANEL_WIDTH_DEFAULTS)) {
    const w = loadSavedPanelWidth(panelKey, storage, vpW);
    applied[panelKey] = applyPanelWidth(panelKey, w, rootEl);
  }
  return applied;
}

export function bindPanelResizer({
  handleEl,
  panelEl = null,
  containerEl = null,
  panelKey,
  edge = 'right',
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  rootEl = typeof document !== 'undefined' ? document.documentElement : null,
} = {}) {
  const cfg = PANEL_WIDTH_DEFAULTS[panelKey];
  if (!handleEl || !cfg) return;
  if (handleEl.dataset?.resizeBound === '1') return;
  if (handleEl.dataset) handleEl.dataset.resizeBound = '1';

  let dragging = false;
  let startX = 0;
  let startWidth = cfg.def;
  let currentWidth = loadSavedPanelWidth(panelKey, storage);

  handleEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const measured = panelEl?.getBoundingClientRect?.().width;
    const vpW = typeof window !== 'undefined' ? window.innerWidth || 0 : 0;
    startWidth =
      measured && measured > 40
        ? clampPanelWidth(measured, { ...cfg, viewportWidth: vpW })
        : loadSavedPanelWidth(panelKey, storage, vpW);
    currentWidth = startWidth;
    startX = e.clientX;
    dragging = true;
    handleEl.classList.add('is-resizing');
    containerEl?.classList.add('is-resizing');
    if (typeof document !== 'undefined') document.body?.classList.add('q-col-resizing');
    try {
      handleEl.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore invalid pointerId capture errors
    }
  });

  handleEl.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const vpW = typeof window !== 'undefined' ? window.innerWidth || 0 : 0;
    currentWidth = computeResizedWidth({
      startWidth,
      deltaX: e.clientX - startX,
      edge,
      min: cfg.min,
      max: cfg.max,
      def: cfg.def,
      viewportWidth: vpW,
    });
    applyPanelWidth(panelKey, currentWidth, rootEl);
  });

  const finishDrag = () => {
    if (!dragging) return;
    dragging = false;
    handleEl.classList.remove('is-resizing');
    containerEl?.classList.remove('is-resizing');
    if (typeof document !== 'undefined') document.body?.classList.remove('q-col-resizing');
    savePanelWidth(panelKey, currentWidth, storage);
  };

  handleEl.addEventListener('pointerup', finishDrag);
  handleEl.addEventListener('pointercancel', finishDrag);
  handleEl.addEventListener('lostpointercapture', finishDrag);

  handleEl.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    currentWidth = applyPanelWidth(panelKey, cfg.def, rootEl);
    savePanelWidth(panelKey, currentWidth, storage);
  });
}
