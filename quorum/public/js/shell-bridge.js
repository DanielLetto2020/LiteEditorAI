function parseColorChannels(rawColor) {
  const s = String(rawColor || '').trim();
  if (!s) return null;
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      return Number.isFinite(r + g + b) ? [r, g, b] : null;
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return Number.isFinite(r + g + b) ? [r, g, b] : null;
    }
    return null;
  }
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)/i);
  if (!m) return null;
  const r = Math.max(0, Math.min(255, Number(m[1])));
  const g = Math.max(0, Math.min(255, Number(m[2])));
  const b = Math.max(0, Math.min(255, Number(m[3])));
  return Number.isFinite(r + g + b) ? [r, g, b] : null;
}

function relativeLuminance(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return null;
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

export function computeReadableContrastColor(bgColor) {
  const lum = relativeLuminance(parseColorChannels(bgColor));
  if (lum === null) return '#ffffff';
  return lum > 0.34 ? '#0c1210' : '#ffffff';
}

export function applyHostTheme(payload) {
  if (!payload || typeof payload !== 'object') return;
  const root = document.documentElement;
  const scheme = payload.scheme === 'light' || payload.scheme === 'dark' ? payload.scheme : (root.dataset.theme || 'dark');
  root.setAttribute('data-theme', scheme);
  const accentClean = typeof payload.accent === 'string' ? payload.accent.trim() : '';
  const accentLum = accentClean ? relativeLuminance(parseColorChannels(accentClean)) : null;
  const derivedAccentContrast = accentClean ? computeReadableContrastColor(accentClean) : '';
  const derivedAccentHover = accentClean
    ? `color-mix(in srgb, ${accentClean} 86%, ${scheme === 'light' ? '#000000' : '#ffffff'})`
    : '';
  const derivedAccentText = accentClean
    ? scheme === 'light'
      ? accentLum !== null && accentLum > 0.32
        ? `color-mix(in srgb, ${accentClean} 62%, #000000)`
        : accentClean
      : accentLum !== null && accentLum > 0.32
        ? accentClean
        : `color-mix(in srgb, ${accentClean} 68%, #ffffff)`
    : '';

  const map = {
    '--bg': payload.bg,
    '--canvas-bg': payload.canvasBg || payload.bg,
    '--surface': payload.panel || payload.surface,
    '--surface-subtle': payload.surface || payload.raised,
    '--surface-muted': payload.raised,
    '--surface-code': payload.bgInput || payload.bg,
    '--border': payload.border,
    '--border-strong': payload.borderStrong || payload.border,
    '--text': payload.text,
    '--text-2': payload.text2,
    '--muted': payload.textDim,
    '--text-muted': payload.textDim,
    '--accent': accentClean || undefined,
    '--accent-hover': derivedAccentHover || undefined,
    '--accent-text': derivedAccentText || undefined,
    '--accent-contrast': derivedAccentContrast || undefined,
    '--accent-soft': payload.accentSoft,
    '--st-warning-fg': payload.warn,
    '--st-success-fg': payload.ok,
    '--st-danger-fg': payload.danger,
  };
  const savedVars = {};
  for (const [cssVar, val] of Object.entries(map)) {
    if (typeof val === 'string' && val.trim()) {
      const clean = val.trim();
      root.style.setProperty(cssVar, clean);
      savedVars[cssVar] = clean;
    } else {
      root.style.removeProperty(cssVar);
    }
  }
  try {
    localStorage.setItem('quorum-theme', JSON.stringify({ scheme, vars: savedVars }));
  } catch {
    // ignore storage errors
  }
}

export function createShellBridge({ onExplicitSwitch, onProjectsList, onDraft, onTheme } = {}) {
  function post(channel, payload = {}) {
    try {
      return Boolean(window?.quorumHost?.post?.(channel, payload));
    } catch {
      return false;
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.type || '');
    const payload = msg.payload || {};
    if (type === 'quorum:theme') {
      applyHostTheme(payload);
      onTheme?.(payload);
      return;
    }
    if (type === 'quorum:switchProject') {
      // Игнорируем любые автоматические переключения проектов из редактора без explicit === true
      if (payload.explicit !== true) return;
      onExplicitSwitch?.(payload);
      return;
    }
    if (type === 'quorum:projectsList') {
      onProjectsList?.(payload);
      return;
    }
    if (type === 'quorum:draft' && payload.text) {
      onDraft?.(String(payload.text).trim());
    }
  }

  const dispose = window?.quorumHost?.on?.(handleMessage);
  let lastActivityTs = 0;
  const onHostActivity = () => {
    const now = Date.now();
    if (now - lastActivityTs < 15000) return;
    lastActivityTs = now;
    post('quorum:activity', {});
  };
  const hasActivityWindow =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function' && Boolean(window?.quorumHost?.post);
  if (hasActivityWindow) {
    window.addEventListener('pointerdown', onHostActivity, { passive: true });
    window.addEventListener('keydown', onHostActivity, { passive: true });
  }

  return {
    post,
    postActivity: () => post('quorum:activity', {}),
    postReady: (mode = 'projects') => post('quorum:ready', { mode }),
    postRepoChanged: (project) =>
      post('quorum:repoChanged', {
        repoPath: project?.repoPath || '',
        name: project?.name || '',
        isSelf: Boolean(project?.isSelf),
        isIncubator: Boolean(project?.isIncubator),
      }),
    postRunsChanged: (runs = []) => {
      const list = Array.isArray(runs) ? runs : [];
      post('quorum:runsChanged', {
        count: list.filter((r) => r?.running).length,
        waitingApproval: false,
        runs: list,
      });
    },
    openFile: (info) => post('quorum:openFile', info || {}),
    copy: (text) => post('quorum:copy', { text }),
    dispose: () => {
      if (hasActivityWindow && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pointerdown', onHostActivity);
        window.removeEventListener('keydown', onHostActivity);
      }
      if (typeof dispose === 'function') dispose();
    },
  };
}
