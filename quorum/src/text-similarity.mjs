import path from 'node:path';
import { findProtectedCoreViolations } from './fs-utils.mjs';

export const HYPOTHESIS_STOP_WORDS = new Set([
  'для', 'при', 'без', 'или', 'как', 'что', 'это', 'через', 'после',
  'чтобы', 'если', 'между', 'внутри', 'будет', 'также', 'нужно', 'можно',
  'перед', 'более', 'менее', 'около', 'этого', 'всех', 'только', 'этом',
  'было', 'есть', 'того', 'который', 'которая', 'которые', 'данных', 'данные',
  'the', 'and', 'with', 'for', 'from',
]);

export function stemToken(raw = '') {
  const w = String(raw || '').toLowerCase();
  if (w.length < 5) return w;
  if (/[а-яё]/i.test(w)) {
    const stripped = w.replace(
      /(?:иями|ями|ами|ого|его|ому|ему|ыми|ими|ость|ости|ения|ение|ания|ание|ирует|ируют|ировали|овали|ует|уют|ают|яют|или|али|иям|ям|ам|ов|ев|ей|ий|ой|ый|ая|яя|ое|ее|ые|ие|ом|ем|ах|ях|ет|ют|ут|ят|ть|ся|ли|ы|и|а|я|у|ю|е|о)$/i,
      ''
    );
    return stripped.length >= 3 ? stripped : w;
  }
  const enStripped = w.replace(
    /(?:ations|ation|ment|ness|ings|ing|ied|ies|ers|ed|es|ly|s)$/i,
    ''
  );
  return enStripped.length >= 3 ? enStripped : w;
}

const NUM_ANCHOR_RE =
  /(?<![a-zа-яё0-9_])([+-]?\d+(?:[.,]\d+)?\s*(?:%|ms|мс|mb|мб|gb|гб|kb|кб|x|х|s|сек|tok\/s|gb\/s)?)(?![a-zа-яё])/gi;
const HW_PRECISION_ANCHOR_RE = /\b(fp16|bf16|fp32|int8|int4|sm\d+|cc\s*\d+\.\d+|batch\s*=?\s*\d+|vram|oom|cuda)\b/gi;
const EN_RU_SYNONYMS = {
  memory: 'памят',
  cache: 'кэш',
  latency: 'задерж',
  throughput: 'пропуск',
  tokens: 'токен',
  token: 'токен',
  prune: 'отсе',
  dedup: 'дедуп',
  duplicate: 'дубл',
  timeout: 'таймаут',
  hybrid: 'гибрид',
  board: 'доск',
  limit: 'лимит',
};

export function extractNumericAnchors(text = '') {
  const out = new Set();
  const raw = String(text || '')
    .replace(/\[?n-\d+-[a-z0-9]{2,12}\]?/gi, ' ')
    .replace(/:L?\d+(?:-L?\d+)?/gi, ' ');
  for (const m of raw.matchAll(NUM_ANCHOR_RE)) {
    let norm = m[1].toLowerCase().replace(/\s+/g, '').replace(',', '.');
    norm = norm
      .replace(/мб$/i, 'mb')
      .replace(/гб$/i, 'gb')
      .replace(/кб$/i, 'kb')
      .replace(/мс$/i, 'ms')
      .replace(/сек$/i, 's')
      .replace(/х$/i, 'x');
    if (norm) out.add(norm);
  }
  for (const m of raw.matchAll(HW_PRECISION_ANCHOR_RE)) {
    const norm = m[1].toLowerCase().replace(/\s+/g, '');
    if (norm) out.add(`hw:${norm}`);
  }
  return out;
}

export function extractPathAnchors(text = '') {
  const out = new Set();
  const raw = String(text || '').replace(/:L?\d+(?:-L?\d+)?/gi, '');
  const re = /(?:^|[\s([`'".,;:])((?:src|lib|tests|public|scripts|experiments|_shared)\/[a-zA-Z0-9_./-]+|[a-zA-Z0-9_.-]+\.(?:mjs|js|ts|py|json|css|md))(?=$|[\s)\]`'".,;:])/gi;
  for (const m of raw.matchAll(re)) {
    const norm = String(m[1] || '').toLowerCase().replace(/^\.\//, '');
    if (norm) out.add(norm);
  }
  return out;
}

export function hasConflictingPathAnchors(aText = '', bText = '') {
  const pathsA = extractPathAnchors(aText);
  const pathsB = extractPathAnchors(bText);
  if (pathsA.size === 0 || pathsB.size === 0) return false;
  for (const p of pathsA) {
    if (pathsB.has(p)) return false;
  }
  return true;
}

export function hasConflictingNumericAnchors(aText = '', bText = '') {
  const numsA = extractNumericAnchors(aText);
  const numsB = extractNumericAnchors(bText);
  if (numsA.size === 0 && numsB.size === 0) return false;
  if (numsA.size !== numsB.size) return true;
  for (const x of numsA) {
    if (!numsB.has(x)) return true;
  }
  return false;
}

export function tokenizeHypothesis(s = '') {
  const pre = String(s || '')
    .toLowerCase()
    .replace(/\[?n-\d+-[a-z0-9]{2,12}\]?/gi, ' ')
    .replace(/(\d+(?:[.,]\d+)?)\s*(%|ms|мс|mb|мб|gb|гб|kb|кб|сек|x|х)(?![a-zа-яё0-9_])/gi, (_, num, unit) => {
      const u = unit.replace('мб', 'mb').replace('гб', 'gb').replace('кб', 'kb').replace('мс', 'ms').replace('сек', 's').replace('х', 'x');
      return `${num.replace(',', '.')}${u}`;
    });
  return new Set(
    pre
      .split(/[^a-zа-яё0-9_.-]+/i)
      .filter((w) => w.length >= 3 && !HYPOTHESIS_STOP_WORDS.has(w))
      .map((w) => {
        const mapped = EN_RU_SYNONYMS[w] || w;
        return stemToken(mapped);
      })
  );
}

export function isSemanticDuplicateNumSafe(aText = '', bText = '', threshold = 0.72) {
  const normA = String(aText || '').trim().replace(/\s+/g, ' ');
  const normB = String(bText || '').trim().replace(/\s+/g, ' ');
  if (!normA || !normB) return false;
  if (normA.toLowerCase() === normB.toLowerCase()) return true;
  if (hasConflictingNumericAnchors(normA, normB)) return false;
  const tokA = tokenizeHypothesis(normA);
  const tokB = tokenizeHypothesis(normB);
  return jaccardSimilarity(tokA, tokB) >= threshold;
}

export function jaccardSimilarity(a, b) {
  if (!a?.size || !b?.size) return 0;
  let inter = 0;
  for (const t of a) {
    if (b.has(t)) inter += 1;
  }
  return inter / (a.size + b.size - inter);
}

export function evaluateCalibratedFilter(
  cand,
  {
    deadEnds = [],
    existing = [],
    contextMode = 'project',
    isSelf = false,
    minNovelty = 0.28,
    deadEndMaxSim = 0.68,
    minVerifiability = 0.4,
    deepenAware = true,
    deepenMinDelta = 2,
  } = {}
) {
  const files = Array.isArray(cand?.targetFiles) ? cand.targetFiles : [];
  const escaped = files.filter((f) => {
    const raw = String(f || '').trim().replace(/\\/g, '/');
    if (!raw) return false;
    if (/(^|\/)\.\.(\/|$)/.test(raw)) return true;
    const norm = path.posix.normalize(raw).replace(/^\.\//, '');
    return norm === '..' || norm.startsWith('../');
  });
  if (escaped.length > 0) {
    return { pass: false, reason: 'path_escape', novelty: 0, verifiability: 0 };
  }
  if ((contextMode === 'self' || isSelf) && findProtectedCoreViolations(files).length > 0) {
    return { pass: false, reason: 'protected_core', novelty: 0, verifiability: 0 };
  }

  const text = `${cand?.title || ''} ${cand?.hypothesis || ''} ${cand?.checkCmd || ''}`;
  const hasMetric =
    /(\d+\s*(%|ms|мс|x|сек|s|токенов|tokens|строк|файлов)|<=|>=|<|>|recall|score|latency|diff|fnr|вдвое|треть)/i.test(
      text
    );
  const hasCheck =
    Boolean(cand?.checkCmd) ||
    /(test|bench|verify|assert|замер|a\/b|probe|mutat|калибр|eval|провер|эксперимент|фикстур|коммит)/i.test(text);
  const verifiability = Number(((hasMetric ? 0.4 : 0) + (files.length ? 0.3 : 0) + (hasCheck ? 0.3 : 0)).toFixed(2));
  if (verifiability < minVerifiability) {
    return { pass: false, reason: 'unverifiable', novelty: 1, verifiability };
  }

  const tok = tokenizeHypothesis(text);
  for (const ref of deadEnds) {
    const refText = ref instanceof Set ? '' : `${ref?.title || ''} ${ref?.hypothesis || ''}`;
    if (refText && hasConflictingNumericAnchors(text, refText)) continue;
    const refTok = ref instanceof Set ? ref : tokenizeHypothesis(refText);
    const sim = jaccardSimilarity(tok, refTok);
    if (sim > deadEndMaxSim) {
      return {
        pass: false,
        reason: 'dead_end',
        novelty: Number((1 - sim).toFixed(2)),
        verifiability,
      };
    }
  }

  const isHybridCand =
    cand?.edgeKind === 'hybrid' || (Array.isArray(cand?.parentIds) && cand.parentIds.length >= 2);
  let maxSim = 0;
  for (const ref of existing) {
    const refText = `${ref?.title || ''} ${ref?.hypothesis || ''}`;
    const refTok = ref?.tok || tokenizeHypothesis(refText);
    if (deepenAware && cand?.parentId && ref?.id === cand.parentId) {
      if (hasConflictingNumericAnchors(text, refText)) {
        continue;
      }
      let delta = 0;
      for (const t of tok) {
        if (!refTok.has(t)) delta += 1;
      }
      if (delta < deepenMinDelta) {
        return { pass: false, reason: 'shallow_deepen', novelty: 0, verifiability };
      }
      continue;
    }
    if (isHybridCand && Array.isArray(cand?.parentIds) && cand.parentIds.includes(ref?.id)) {
      continue;
    }
    if (refText && hasConflictingNumericAnchors(text, refText)) {
      continue;
    }
    maxSim = Math.max(maxSim, jaccardSimilarity(tok, refTok));
  }

  const novelty = Number((1 - maxSim).toFixed(2));
  if (novelty < minNovelty) {
    return { pass: false, reason: 'duplicate', novelty, verifiability };
  }

  return { pass: true, reason: 'ok', novelty, verifiability, tok };
}
