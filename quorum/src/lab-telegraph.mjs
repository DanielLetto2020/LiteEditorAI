import fs from 'node:fs';
import path from 'node:path';
import { hasConflictingNumericAnchors, jaccardSimilarity, tokenizeHypothesis } from './text-similarity.mjs';

const FILLER_RE =
  /(?:^|[\s,;:])(?:в\s+ходе\s+эксперимента\s+было\s+установлено,?\s*что|рекомендуется|необходимо\s+отметить,?\s*что|при\s+переносе\s+патчей|было\s+выявлено,?\s*что|для\s+повышения\s+эффективности|следует\s+учитывать,?\s*что|в\s+рамках\s+текущей\s+сессии|гипотеза\s+подтверждена\s+и\s+получает\s+статус\s+\w+\s+в\s+портфеле\s+\w+\s*:?)/gi;
const NUM_UNIT_RE =
  /(?<![a-zа-яё0-9_])([+-]?\d+(?:[.,]\d+)?\s*(?:%|ms|мс|mb|мб|gb|гб|kb|кб|x|х|s|сек|tok\/s|gb\/s|карт\/ч)?)(?![a-zа-яё])/gi;
const FILE_SYM_RE =
  /(?:src|tests|scripts|experiments|_shared|lib|public)\/[\w./:-]+|[a-z_][a-zA-Z0-9_]{3,}\.[a-z]{2,4}|[a-zA-Z_][a-zA-Z0-9_]{4,}\(\)/g;
const LIMIT_RE =
  /(?:нельзя|запрещ\w*|только|лимит|ограничен\w*|avoid|max|min|<=|>=|<|>|без\s+\w+|обязательно|инвалидац\w*|guardrail|vram|oom|fp16|bf16)/i;

/**
 * Сжимает запись в телеграфный формат: удаляет вводную воду и приоритетно сохраняет
 * клаузы с цифрами, файлами/символами и ограничениями в пределах maxChars.
 */
export function compressTelegraph(raw = '', { tag = '', maxChars = 320 } = {}) {
  const limit = Math.max(48, Number(maxChars) || 320);
  const clean = String(raw || '')
    .replace(FILLER_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[,;:\s]+/, '')
    .trim();
  if (!clean) return '';

  const tagPart = tag ? ` [${String(tag).replace(/[\[\]\s]+/g, '').slice(0, 24)}]` : '';
  if (clean.length + tagPart.length <= limit) {
    return `${clean}${tagPart}`.trim();
  }

  const clauses = clean
    .split(/[;\n]+|\.\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!clauses.length) {
    const avail = Math.max(16, limit - tagPart.length - 1);
    return `${clean.slice(0, avail).trim()}…${tagPart}`.slice(0, limit);
  }

  const scored = clauses.map((cl, idx) => {
    const nums = (cl.match(NUM_UNIT_RE) || []).length;
    const files = (cl.match(FILE_SYM_RE) || []).length;
    const hasLimit = LIMIT_RE.test(cl) ? 1 : 0;
    const score = nums * 3 + files * 3 + hasLimit * 5 + (idx === 0 ? 2 : 0);
    return { cl, idx, score, hasLimit };
  });

  const maxBody = Math.max(24, limit - tagPart.length);
  const selected = [];
  let used = 0;
  const byPriority = [...scored].sort((a, b) => b.score - a.score || a.idx - b.idx);

  for (const item of byPriority) {
    const sep = selected.length ? 3 : 0;
    if (used + sep + item.cl.length <= maxBody) {
      selected.push(item);
      used += sep + item.cl.length;
    } else if (selected.length === 0) {
      const room = Math.max(16, maxBody - 1);
      selected.push({ ...item, cl: `${item.cl.slice(0, room).trim()}…` });
      used = maxBody;
      break;
    } else if (item.hasLimit && used + sep + 44 <= maxBody) {
      const room = Math.max(20, maxBody - used - sep - 1);
      selected.push({ ...item, cl: `${item.cl.slice(0, room).trim()}…` });
      used = maxBody;
      break;
    }
  }

  selected.sort((a, b) => a.idx - b.idx);
  const body = selected.map((s) => s.cl).join(' | ');
  return `${body}${tagPart}`.slice(0, limit).trim();
}

/**
 * Формирует структурированную телеграфную карточку для Доски под полные лимиты board-store.mjs.
 */
export function formatTelegraphBoardExport(lab = {}, summary = {}) {
  const leaders = Array.isArray(summary?.leaders) ? summary.leaders : [];
  const top = leaders[0] || null;
  const title = `🧪 ${String(lab?.title || 'Итоги R&D').replace(/\s+/g, ' ').trim()}`.slice(0, 120);

  const headLines = [];
  if (summary?.executive) {
    headLines.push(compressTelegraph(summary.executive, { maxChars: 420 }));
  }
  for (const l of leaders.slice(0, 3)) {
    const met = Array.isArray(l.keyMetrics)
      ? l.keyMetrics
          .slice(0, 4)
          .map((m) => `${String(m.label || '').slice(0, 28)}=${String(m.value || '').slice(0, 42)}`)
          .join('; ')
      : '';
    const why = compressTelegraph(l.why || '', { maxChars: 260 });
    const files = Array.isArray(l.files) && l.files.length ? ` | Файлы: ${l.files.slice(0, 4).join(', ')}` : '';
    headLines.push(`[${l.nodeId || 'node'}:${l.status || 'winner'}] ${l.title}${met ? ` | ${met}` : ''}${files}${why ? ` — ${why}` : ''}`);
  }

  const tailLines = [];
  const offloadPath =
    (Array.isArray(top?.files) && top.files.find((f) => String(f).endsWith('metrics.json'))) ||
    (Array.isArray(top?.files) && top.files[0]) ||
    (top?.nodeId ? `experiments/${top.nodeId}/metrics.json` : '');
  if (offloadPath) {
    tailLines.push(`Артефакт: ${String(offloadPath).slice(0, 140)}`);
  }
  const barriers = Array.isArray(lab?.memory?.provenBarriers) ? lab.memory.provenBarriers.slice(-3) : [];
  if (barriers.length) {
    tailLines.push(`Ограничения: ${barriers.map((b) => compressTelegraph(b, { maxChars: 140 })).join(' ; ')}`);
  }

  const tailText = tailLines.filter(Boolean).join('\n').slice(0, 720);
  const headBudget = Math.max(400, 2000 - tailText.length - (tailText ? 2 : 0));
  const rawHead = headLines.filter(Boolean).join('\n');
  const headText = rawHead.length > headBudget ? `${rawHead.slice(0, headBudget - 1)}…` : rawHead;
  const body =
    [headText, tailText].filter(Boolean).join('\n').slice(0, 2000) ||
    String(lab?.goal || '').slice(0, 2000);
  const criteria = String(lab?.criteria || summary?.nextSuggestions?.slice(0, 3).join('; ') || '').trim().slice(0, 800);
  return {
    title,
    body,
    criteria,
    leaderNodeId: top?.nodeId || top?.id || null,
  };
}

/**
 * При наличии отдельных блоков Baseline Registry и Памяти оставляет из _shared/INDEX.md
 * только уникальную секцию готовых модулей (_shared/), убирая тройное дублирование.
 */
export function dedupSharedIndex(sharedIndexText = '', { hasBaselineBlock = false, hasLabMemory = false } = {}) {
  const raw = String(sharedIndexText || '').trim();
  if (!raw) return '';
  if (!hasBaselineBlock && !hasLabMemory) return raw;

  const lines = raw.split(/\r?\n/);
  const out = [];
  let skipSection = false;
  for (const line of lines) {
    const isH2 = /^##\s+/.test(line);
    if (isH2) {
      const low = line.toLowerCase();
      const isBaselineSec = hasBaselineBlock && low.includes('baseline');
      const isStatusSec = hasLabMemory && (low.includes('лидер') || low.includes('отклонён') || low.includes('отклонен'));
      skipSection = isBaselineSec || isStatusSec;
    }
    if (!skipSection) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Удаляет дублирующиеся строки между динамическими блоками контекста (строго после staticPrefix).
 */
export function dedupPromptBlocks({
  baselineRegistryBlock = '',
  sharedIndexText = '',
  lineage = '',
  labMemoryBlock = '',
  projectMemoryBlock = '',
} = {}) {
  const seen = new Set();
  const normalizeLine = (line) =>
    String(line || '')
      .replace(/^[-*•]\s*/, '')
      .replace(/^(?:\[[^\]]{1,32}\]\s*)+/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();

  const filterBlock = (txt) => {
    const src = String(txt || '').trim();
    if (!src) return '';
    const kept = [];
    for (const line of src.split(/\r?\n/)) {
      const trimmed = line.trim();
      const norm = normalizeLine(line);
      if (!norm || trimmed.startsWith('#') || trimmed.startsWith('===')) {
        kept.push(line);
        continue;
      }
      if (norm.length >= 20 && seen.has(norm)) continue;
      if (norm.length >= 20) seen.add(norm);
      kept.push(line);
    }
    return kept.join('\n').trim();
  };

  return {
    baselineRegistryBlock: filterBlock(baselineRegistryBlock),
    lineage: filterBlock(lineage),
    labMemoryBlock: filterBlock(labMemoryBlock),
    projectMemoryBlock: filterBlock(projectMemoryBlock),
    sharedIndexText: filterBlock(sharedIndexText),
  };
}

const _codeIndexCache = new Map();

/**
 * Компактный read-only структурный индекс кода (файлы + строки + экспортируемые символы)
 * с кэшированием и приоритезацией файлов/символов из goalText (<1500 симв.).
 */
export function buildProjectCodeIndex(
  repoDir = '',
  { relDirs = ['src', 'lib'], maxChars = 1500, maxFiles = 18, goalText = '' } = {}
) {
  const root = String(repoDir || '').trim();
  if (!root || !fs.existsSync(root)) return '';

  const goalStr = String(goalText || '');
  const goalFiles = new Set(
    (goalStr.match(/[\w.-]+\.(?:mjs|js|ts|py)/gi) || []).map((f) => f.toLowerCase())
  );
  const goalSyms = new Set(
    (goalStr.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) || []).map((s) => s.toLowerCase())
  );

  const fileMeta = [];
  const sigParts = [];
  for (const rel of relDirs) {
    const dir = path.join(root, rel);
    if (!fs.existsSync(dir)) continue;
    let list = [];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of list) {
      if (!ent.isFile() || !/\.(?:mjs|js|ts|py)$/.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        const relFile = `${rel}/${ent.name}`;
        fileMeta.push({ full, name: ent.name, relFile, size: st.size, mtimeMs: Math.round(st.mtimeMs || 0) });
        sigParts.push(`${relFile}:${st.size}:${Math.round(st.mtimeMs || 0)}`);
      } catch {
        // skip unreadable file
      }
    }
  }
  if (!fileMeta.length) return '';

  sigParts.sort();
  const cacheKey = `${root}|${relDirs.join(',')}|${maxChars}|${maxFiles}|${goalStr.slice(0, 240)}|${sigParts.join(';')}`;
  if (_codeIndexCache.has(cacheKey)) {
    const cached = _codeIndexCache.get(cacheKey);
    _codeIndexCache.delete(cacheKey);
    _codeIndexCache.set(cacheKey, cached);
    return cached;
  }

  const entries = [];
  for (const fm of fileMeta) {
    try {
      const src = fs.readFileSync(fm.full, 'utf8');
      const lines = src.split('\n').length;
      const allSyms = [];
      for (const m of src.matchAll(/^(?:export\s+(?:async\s+)?(?:function|class|const)\s+|def\s+|class\s+)([A-Za-z0-9_]+)/gm)) {
        if (!allSyms.includes(m[1])) allSyms.push(m[1]);
      }
      const METHOD_SKIP = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'constructor', 'get', 'set', 'else', 'try']);
      for (const m of src.matchAll(/^\s{2}(?:async\s+)?([A-Za-z_][A-Za-z0-9_]{2,})\s*\([^)]*\)\s*\{/gm)) {
        if (!METHOD_SKIP.has(m[1]) && !allSyms.includes(m[1])) allSyms.push(m[1]);
      }
      const matchedSyms = allSyms.filter((s) => goalSyms.has(s.toLowerCase()));
      const otherSyms = allSyms.filter((s) => !goalSyms.has(s.toLowerCase()));
      const fileHit = goalFiles.has(fm.name.toLowerCase()) || goalFiles.has(fm.relFile.toLowerCase());
      const score = (fileHit ? 100 : 0) + matchedSyms.length * 25;
      const orderedSyms = [...matchedSyms, ...otherSyms].slice(0, score > 0 ? 6 : 4);
      entries.push({ file: fm.relFile, lines, syms: orderedSyms, score });
    } catch {
      // skip unreadable file
    }
  }
  if (!entries.length) return '';
  entries.sort((a, b) => b.score - a.score || b.lines - a.lines || a.file.localeCompare(b.file));
  const out = [];
  let used = 16;
  for (const e of entries.slice(0, maxFiles)) {
    const line = `${e.file}(${e.lines}):${e.syms.join(',') || '-'}`;
    if (used + line.length + 1 > maxChars) break;
    out.push(line);
    used += line.length + 1;
  }
  const result = out.length ? `CODE_INDEX:\n${out.join('\n')}` : '';
  if (_codeIndexCache.size >= 32) {
    const oldest = _codeIndexCache.keys().next().value;
    if (oldest) _codeIndexCache.delete(oldest);
  }
  _codeIndexCache.set(cacheKey, result);
  return result;
}

const TECH_FAIL_RE = /(?:таймаут|timeout|aborted|oom|cuda out of memory|econn|etimedout|429|rate[_ -]?limit)/i;

/**
 * Консолидированный Blacklist тупиков и отклонённых карточек для фазы seed/filter.
 * Не включает чисто технические/сетевые/VRAM-сбои.
 */
export function buildIdeationBlacklist({
  deadNodes = [],
  labBarriers = [],
  projectBarriers = [],
  boardCards = [],
  maxItems = 12,
  maxChars = 1100,
} = {}) {
  const refs = [];
  const addRef = (text, kind) => {
    const clean = compressTelegraph(text, { maxChars: 140 });
    if (!clean || TECH_FAIL_RE.test(clean)) return;
    if (refs.some((r) => !hasConflictingNumericAnchors(r.text, clean) && jaccardSimilarity(tokenizeHypothesis(r.text), tokenizeHypothesis(clean)) >= 0.72)) {
      return;
    }
    refs.push({ kind, text: clean, tok: tokenizeHypothesis(clean) });
  };

  for (const n of deadNodes || []) {
    if (!n) continue;
    addRef(`${n.title || ''}: ${n.deadReason || n.verdict || ''}`, 'dead');
  }
  for (const b of labBarriers || []) addRef(b, 'barrier');
  for (const b of projectBarriers || []) addRef(b, 'project_barrier');
  for (const c of boardCards || []) {
    if (c && (c.column === 'rejected' || c.column === 'done')) {
      addRef(`${c.title || ''}: ${c.body || ''}`, `board:${c.column}`);
    }
  }

  const sliced = refs.slice(0, maxItems);
  const lines = [];
  let used = 24;
  for (const r of sliced) {
    const line = `- [${r.kind}] ${r.text}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return {
    refs: sliced,
    text: lines.length ? `BLACKLIST (не повторять):\n${lines.join('\n')}` : '',
  };
}
