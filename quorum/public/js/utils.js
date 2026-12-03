export function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttrVal(val) {
  return String(val ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildElementSelector(el) {
  if (!el) return '';
  if (el.id) return `#${el.id}`;
  const dnaForm = el.closest?.('[data-dna-form]');
  if (dnaForm && el.className) {
    const formAttr = dnaForm.getAttribute('data-dna-form');
    const firstCls = String(el.className).trim().split(/\s+/)[0];
    if (formAttr && firstCls) {
      return `[data-dna-form="${escapeAttrVal(formAttr)}"] .${firstCls}`;
    }
  }
  return '';
}

export function captureFormDraft(root, selectors = []) {
  if (!root || typeof root.querySelector !== 'function') return null;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const fields = [];
  for (const sel of selectors) {
    const els = root.querySelectorAll(sel);
    els.forEach((el, idx) => {
      const entry = {
        selector: sel,
        index: idx,
        type: el.type || el.tagName?.toLowerCase() || 'text',
        value: el.value,
        checked: Boolean(el.checked),
      };
      fields.push(entry);
    });
  }

  let activeInfo = null;
  if (active && root.contains?.(active)) {
    const matchedSelector = selectors.find((s) => active.matches?.(s)) || buildElementSelector(active);
    if (matchedSelector) {
      let selStart = null;
      let selEnd = null;
      try {
        if (typeof active.selectionStart === 'number') {
          selStart = active.selectionStart;
          selEnd = active.selectionEnd;
        }
      } catch {
        // some input types reject selectionStart
      }
      activeInfo = {
        selector: matchedSelector,
        selStart,
        selEnd,
      };
    }
  }

  return { fields, activeInfo };
}

export function restoreFormDraft(root, draft) {
  if (!root || !draft) return;
  for (const item of draft.fields || []) {
    let list;
    try {
      list = root.querySelectorAll(item.selector);
    } catch {
      continue;
    }
    const el = list[item.index];
    if (!el) continue;
    if (item.type === 'checkbox' || item.type === 'radio') {
      el.checked = Boolean(item.checked);
    } else if (item.value !== undefined) {
      el.value = item.value;
    }
  }

  if (draft.activeInfo?.selector) {
    let target = null;
    try {
      target = root.querySelector(draft.activeInfo.selector);
    } catch {
      target = null;
    }
    if (target && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
      if (
        typeof draft.activeInfo.selStart === 'number' &&
        typeof target.setSelectionRange === 'function'
      ) {
        try {
          target.setSelectionRange(draft.activeInfo.selStart, draft.activeInfo.selEnd ?? draft.activeInfo.selStart);
        } catch {
          // ignore unsupported input type
        }
      }
    }
  }
}

function toSafeMetricNum(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function formatTokensCompact(tokens) {
  const val = Math.round(toSafeMetricNum(tokens));
  if (val >= 1000000) return `${(val / 1000000).toFixed(2)}M tok`;
  if (val >= 1000) return `${(val / 1000).toFixed(1)}k tok`;
  return `${val} tok`;
}

export function formatDurationCompact(durationMs) {
  const val = toSafeMetricNum(durationMs);
  if (val <= 0) return '';
  return `${(val / 1000).toFixed(1)}с`;
}

export function matchesProjectSession(session, projectOrId) {
  if (!session || typeof session !== 'object') return false;
  const pid = typeof projectOrId === 'string' ? projectOrId : String(projectOrId?.id || '');
  const isInc = typeof projectOrId === 'object' && Boolean(projectOrId?.isIncubator);
  if (!pid) return true;
  if (session.projectId === pid) return true;
  if ((isInc || pid === 'quorum-incubator') && (session.contextMode === 'incubator' || (!session.projectId && session.contextMode === 'sandbox'))) {
    return true;
  }
  return false;
}

export async function copyText(text, shellBridge = null) {
  const clean = String(text ?? '');
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(clean);
      return true;
    }
  } catch {
    // fallback below
  }
  if (typeof shellBridge?.copy === 'function' && shellBridge.copy(clean)) {
    return true;
  }
  if (typeof document !== 'undefined' && document.body) {
    try {
      const ta = document.createElement('textarea');
      ta.value = clean;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = Boolean(document.execCommand?.('copy'));
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}
