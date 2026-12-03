function toNonNegInt(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return 0;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/**
 * Normalize per-run/per-batch budget limits. `0` means unlimited.
 */
export function normalizeBudgetLimits(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    maxTokens: toNonNegInt(src.maxTokens ?? src.maxRunTokens),
    maxDurationMs: toNonNegInt(src.maxDurationMs ?? src.maxRunDurationMs),
    maxNeonCalls: toNonNegInt(src.maxNeonCalls),
  };
}

/**
 * Evaluate current resource consumption against configured limits.
 */
export function checkBudgetStatus({ usedTokens = 0, elapsedMs = 0, neonCalls = 0, limits = {} } = {}) {
  const norm = normalizeBudgetLimits(limits);
  const used = {
    tokens: toNonNegInt(usedTokens),
    durationMs: toNonNegInt(elapsedMs),
    neonCalls: toNonNegInt(neonCalls),
  };

  const pct = (val, limit) => (limit > 0 ? Math.round((val / limit) * 100) : 0);
  const usagePct = {
    tokens: pct(used.tokens, norm.maxTokens),
    duration: pct(used.durationMs, norm.maxDurationMs),
    neon: pct(used.neonCalls, norm.maxNeonCalls),
  };

  const reasons = [];
  const warnReasons = [];

  if (norm.maxTokens > 0) {
    if (used.tokens >= norm.maxTokens) {
      reasons.push(`токены ${used.tokens}/${norm.maxTokens}`);
    } else if (used.tokens >= Math.floor(norm.maxTokens * 0.8)) {
      warnReasons.push(`токены ${used.tokens}/${norm.maxTokens} (${usagePct.tokens}%)`);
    }
  }
  if (norm.maxDurationMs > 0) {
    if (used.durationMs >= norm.maxDurationMs) {
      reasons.push(`время ${Math.round(used.durationMs / 1000)}с/${Math.round(norm.maxDurationMs / 1000)}с`);
    } else if (used.durationMs >= Math.floor(norm.maxDurationMs * 0.8)) {
      warnReasons.push(`время ${usagePct.duration}% от лимита`);
    }
  }
  if (norm.maxNeonCalls > 0) {
    if (used.neonCalls >= norm.maxNeonCalls) {
      reasons.push(`вызовы Neon ${used.neonCalls}/${norm.maxNeonCalls}`);
    } else if (used.neonCalls >= Math.floor(norm.maxNeonCalls * 0.8)) {
      warnReasons.push(`вызовы Neon ${used.neonCalls}/${norm.maxNeonCalls} (${usagePct.neon}%)`);
    }
  }

  const exceeded = reasons.length > 0;
  const warning = !exceeded && warnReasons.length > 0;
  return { exceeded, warning, reasons, warnReasons, usagePct, limits: norm };
}
