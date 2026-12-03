import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertPathInside, atomicWriteFileAsync, backupCorruptJsonSync } from './fs-utils.mjs';
import { resolveProjectStorageDir } from './project-workspace.mjs';
import { compressTelegraph } from './lab-telegraph.mjs';
import { extractPathAnchors, hasConflictingNumericAnchors, jaccardSimilarity, tokenizeHypothesis } from './text-similarity.mjs';

export const KNOWLEDGE_SECTIONS = ['architecture', 'conventions', 'decisions', 'pitfalls'];
export const MEMORY_SHELVES = ['rules', 'barriers', 'buildingBlocks', 'environment'];
export const MEMORY_SHELF_CAPS = {
  rules: 24,
  barriers: 30,
  buildingBlocks: 30,
  environment: 20,
};
export const MEMORY_SHELF_META = [
  { id: 'rules', icon: '📜', label: 'Правила и запреты', desc: 'Инварианты, конвенции и закреплённые указания' },
  { id: 'barriers', icon: '🧱', label: 'Барьеры и постмортемы', desc: 'Доказанные тупики, ограничения и ошибки' },
  { id: 'buildingBlocks', icon: '🧩', label: 'Проверенные кирпичи', desc: 'Рабочие паттерны, решения и модули' },
  { id: 'environment', icon: '⚙️', label: 'Окружение и стек', desc: 'Инфраструктура, команды сборки и квирки ОС' },
];

const SECTION_TO_SHELF = {
  conventions: 'rules',
  pitfalls: 'barriers',
  decisions: 'buildingBlocks',
  architecture: 'buildingBlocks',
};

const SHELF_TO_SECTION = {
  rules: 'conventions',
  barriers: 'pitfalls',
  buildingBlocks: 'decisions',
  environment: 'conventions',
};

export const CONTEXT_DOC_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
  'README.md',
];

const STACK_MANIFESTS = [
  { file: 'package.json', label: 'Node.js / JS' },
  { file: 'pyproject.toml', label: 'Python' },
  { file: 'requirements.txt', label: 'Python (pip)' },
  { file: 'Cargo.toml', label: 'Rust' },
  { file: 'go.mod', label: 'Go' },
  { file: 'composer.json', label: 'PHP' },
];

const CONTEXT_FILE_CHAR_LIMIT = 1400;
const TOTAL_CONTEXT_CHAR_LIMIT = 4200;

function isInsideProjectDir(targetPath, projectPath, { mustExist = true } = {}) {
  if (!targetPath || !projectPath) return false;
  try {
    assertPathInside(targetPath, [projectPath], { allowEqual: false, mustExist });
    return true;
  } catch {
    return false;
  }
}

async function readIfFile(fullPath, limit = CONTEXT_FILE_CHAR_LIMIT, projectPath = '') {
  try {
    if (projectPath && !isInsideProjectDir(fullPath, projectPath, { mustExist: true })) return null;
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) return null;
    const raw = await fs.readFile(fullPath, 'utf8');
    const text = raw.trim();
    if (!text) return null;
    return text.length > limit ? `${text.slice(0, limit)}\n...(обрезано)` : text;
  } catch {
    return null;
  }
}

export async function scanProjectContextFiles(projectPath) {
  if (!projectPath) {
    return { contextFiles: [], docsFiles: [], stack: [], scannedAt: new Date().toISOString() };
  }

  const contextFiles = [];
  let totalChars = 0;

  for (const rel of CONTEXT_DOC_CANDIDATES) {
    const fullPath = path.join(projectPath, rel);
    const excerpt = await readIfFile(fullPath, CONTEXT_FILE_CHAR_LIMIT, projectPath);
    if (!excerpt) continue;
    const remaining = TOTAL_CONTEXT_CHAR_LIMIT - totalChars;
    if (remaining <= 80) {
      contextFiles.push({ path: rel, excerpt: '(индексирован заголовок)', truncated: true });
      continue;
    }
    const clipped = excerpt.length > remaining ? `${excerpt.slice(0, remaining)}...` : excerpt;
    totalChars += clipped.length;
    contextFiles.push({
      path: rel,
      excerpt: clipped,
      truncated: clipped.length < excerpt.length,
    });
  }

  const docsFiles = [];
  try {
    const docsDir = path.join(projectPath, 'docs');
    if (isInsideProjectDir(docsDir, projectPath, { mustExist: true })) {
      const entries = await fs.readdir(docsDir, { withFileTypes: true });
      for (const entry of entries) {
        if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith('.md')) continue;
        if (docsFiles.length >= 6) break;
        const rel = path.posix.join('docs', entry.name);
        const excerpt = await readIfFile(path.join(docsDir, entry.name), 500, projectPath);
        if (excerpt) {
          docsFiles.push({ path: rel, excerpt });
        }
      }
    }
  } catch {
    // docs/ необязателен
  }

  const stack = [];
  for (const manifest of STACK_MANIFESTS) {
    const fullPath = path.join(projectPath, manifest.file);
    try {
      if (!isInsideProjectDir(fullPath, projectPath, { mustExist: true })) continue;
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) continue;
      let details = manifest.label;
      if (manifest.file === 'package.json') {
        try {
          const pkg = JSON.parse(await fs.readFile(fullPath, 'utf8'));
          const deps = Object.keys(pkg.dependencies || {});
          const scripts = Object.keys(pkg.scripts || {});
          const parts = [manifest.label];
          if (pkg.name) parts.push(`pkg=${pkg.name}`);
          if (deps.length) parts.push(`deps: ${deps.slice(0, 6).join(', ')}`);
          if (scripts.length) parts.push(`scripts: ${scripts.slice(0, 5).join(', ')}`);
          details = parts.join(' | ');
        } catch {
          // ignore malformed package.json
        }
      }
      stack.push({ file: manifest.file, label: manifest.label, details });
    } catch {
      // missing manifest
    }
  }

  return {
    contextFiles,
    docsFiles,
    stack,
    scannedAt: new Date().toISOString(),
  };
}

export function createEmptyKnowledge(projectId, projectPath = '', projectName = '') {
  return {
    version: 2,
    projectId,
    projectName: projectName || projectId,
    projectPath,
    scannedAt: null,
    updatedAt: new Date().toISOString(),
    stack: [],
    contextFiles: [],
    docsFiles: [],
    shelves: {
      rules: [],
      barriers: [],
      buildingBlocks: [],
      environment: [],
    },
    sections: {
      architecture: [],
      conventions: [],
      decisions: [],
      pitfalls: [],
    },
    keyFiles: [],
  };
}

function normalizeText(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function makeMemoryEntryId(seed = '') {
  return `mem-${crypto.createHash('sha1').update(`${seed}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 8)}`;
}

function insertShelfEntryWithDedup(shelvesObj, shelf, rawEntry = {}, meta = {}) {
  if (!MEMORY_SHELVES.includes(shelf)) return false;
  const normalized = normalizeText(rawEntry?.text ?? rawEntry);
  const text = normalized.length > 320 ? compressTelegraph(normalized, { maxChars: 320 }) : normalized;
  if (!text) return false;

  const list = Array.isArray(shelvesObj[shelf]) ? shelvesObj[shelf] : [];
  shelvesObj[shelf] = list;
  const tok = tokenizeHypothesis(text);
  const lower = text.toLowerCase();
  const nowIso = meta.nowIso || new Date().toISOString();

  for (const existing of list) {
    const exText = normalizeText(existing?.text || '');
    if (
      exText.toLowerCase() === lower ||
      (!hasConflictingNumericAnchors(text, exText) && jaccardSimilarity(tok, tokenizeHypothesis(exText)) >= 0.72)
    ) {
      if (rawEntry?.pinned && !existing.pinned) {
        existing.pinned = true;
        existing.updatedAt = nowIso;
        return true;
      }
      return false;
    }
  }

  const createdAt = rawEntry?.createdAt || nowIso;
  list.unshift({
    id: String(rawEntry?.id || makeMemoryEntryId(`${shelf}:${text}`)),
    shelf,
    text,
    pinned: Boolean(rawEntry?.pinned),
    confidence: Number.isFinite(Number(rawEntry?.confidence)) ? Number(rawEntry.confidence) : 0.9,
    source: rawEntry?.source && typeof rawEntry.source === 'object' ? { ...rawEntry.source } : { kind: 'manual' },
    updatedBy: String(rawEntry?.updatedBy || meta.updatedBy || 'team'),
    createdAt,
    updatedAt: rawEntry?.updatedAt || createdAt,
  });

  const cap = MEMORY_SHELF_CAPS[shelf] || 24;
  if (list.length > cap) {
    const pinnedItems = list.filter((it) => it.pinned);
    const regularItems = list.filter((it) => !it.pinned).slice(0, Math.max(0, cap - pinnedItems.length));
    shelvesObj[shelf] = [...pinnedItems, ...regularItems];
  }
  return true;
}

export function normalizeKnowledgeShelves(raw = {}) {
  const base = createEmptyKnowledge(raw.projectId || 'unknown', raw.projectPath || '', raw.projectName || '');
  const shelves = {
    rules: [],
    barriers: [],
    buildingBlocks: [],
    environment: [],
  };

  const hasRawShelves =
    Number(raw?.version) >= 2 ||
    (raw?.shelves &&
      typeof raw.shelves === 'object' &&
      MEMORY_SHELVES.some((sh) => Array.isArray(raw.shelves[sh])));
  if (hasRawShelves) {
    for (const sh of MEMORY_SHELVES) {
      const rawList = Array.isArray(raw?.shelves?.[sh]) ? raw.shelves[sh] : [];
      // Stored newest-first; insert oldest-to-newest so newest stays at index 0 and oldest unpinned are evicted
      for (let i = rawList.length - 1; i >= 0; i -= 1) {
        const item = rawList[i];
        if (!item) continue;
        insertShelfEntryWithDedup(shelves, sh, item, { updatedBy: item?.updatedBy || 'team' });
      }
    }
  } else if (raw?.sections && typeof raw.sections === 'object') {
    for (const [oldSec, targetShelf] of Object.entries(SECTION_TO_SHELF)) {
      for (const item of raw.sections[oldSec] || []) {
        if (!item) continue;
        insertShelfEntryWithDedup(
          shelves,
          targetShelf,
          {
            id: item.id,
            text: item.text || item,
            pinned: Boolean(item.pinned),
            confidence: item.confidence,
            source: item.source || { kind: 'migrated' },
            updatedBy: item.updatedBy || 'team',
            createdAt: item.updatedAt,
            updatedAt: item.updatedAt,
          },
          { updatedBy: item.updatedBy || 'team' }
        );
      }
    }
  }

  return {
    ...base,
    ...raw,
    version: 2,
    shelves,
    sections: {
      ...base.sections,
      ...(raw.sections || {}),
    },
    keyFiles: Array.isArray(raw.keyFiles) ? [...raw.keyFiles] : [],
  };
}

export function applyKnowledgePatch(knowledge, patch = {}, meta = {}) {
  const normalized = normalizeKnowledgeShelves(knowledge || {});
  const base = {
    ...normalized,
    shelves: {
      rules: [...normalized.shelves.rules],
      barriers: [...normalized.shelves.barriers],
      buildingBlocks: [...normalized.shelves.buildingBlocks],
      environment: [...normalized.shelves.environment],
    },
    sections: {
      architecture: [...(normalized.sections?.architecture || [])],
      conventions: [...(normalized.sections?.conventions || [])],
      decisions: [...(normalized.sections?.decisions || [])],
      pitfalls: [...(normalized.sections?.pitfalls || [])],
    },
    keyFiles: [...(normalized.keyFiles || [])],
  };

  let changed = false;
  const nowIso = meta.nowIso || new Date().toISOString();
  const updatedBy = meta.updatedBy || 'team';

  if (Array.isArray(patch.remove)) {
    for (const rem of patch.remove) {
      const remStr = typeof rem === 'string' ? rem.trim() : '';
      const remId = rem && typeof rem === 'object' ? String(rem.id || '').trim() : remStr;
      const shelfFilter = rem && typeof rem === 'object' && MEMORY_SHELVES.includes(rem.shelf) ? rem.shelf : null;
      const section = KNOWLEDGE_SECTIONS.includes(rem?.section) ? rem.section : null;
      const needle = normalizeText(rem && typeof rem === 'object' ? (rem.text || rem.match || '') : remStr).toLowerCase();

      if (remId) {
        const targetShelves = shelfFilter ? [shelfFilter] : MEMORY_SHELVES;
        const removedTexts = [];
        for (const sh of targetShelves) {
          const before = base.shelves[sh].length;
          base.shelves[sh] = base.shelves[sh].filter((item) => {
            if (item.id === remId) {
              if (item.text) removedTexts.push(normalizeText(item.text).toLowerCase());
              return false;
            }
            return true;
          });
          if (base.shelves[sh].length !== before) changed = true;
        }
        const removedSet = new Set(removedTexts);
        for (const sec of KNOWLEDGE_SECTIONS) {
          const before = base.sections[sec].length;
          base.sections[sec] = base.sections[sec].filter(
            (item) => item.id !== remId && !removedSet.has(normalizeText(item?.text || item).toLowerCase())
          );
          if (base.sections[sec].length !== before) changed = true;
        }
        if (!needle) continue;
      }

      if (!needle) continue;
      const targetShelves = shelfFilter
        ? [shelfFilter]
        : section && SECTION_TO_SHELF[section]
          ? [SECTION_TO_SHELF[section]]
          : MEMORY_SHELVES;
      for (const sh of targetShelves) {
        const before = base.shelves[sh].length;
        base.shelves[sh] = base.shelves[sh].filter(
          (item) => !normalizeText(item.text).toLowerCase().includes(needle)
        );
        if (base.shelves[sh].length !== before) changed = true;
      }
      const targetSections = section ? [section] : KNOWLEDGE_SECTIONS;
      for (const sec of targetSections) {
        const before = base.sections[sec].length;
        base.sections[sec] = base.sections[sec].filter(
          (item) => !normalizeText(item.text).toLowerCase().includes(needle)
        );
        if (base.sections[sec].length !== before) changed = true;
      }
    }
  }

  for (const [pinOp, pinVal] of [
    ['pin', true],
    ['unpin', false],
  ]) {
    if (!Array.isArray(patch[pinOp])) continue;
    for (const ref of patch[pinOp]) {
      const refStr = typeof ref === 'string' ? ref.trim() : '';
      const refId = ref && typeof ref === 'object' ? String(ref.id || '').trim() : refStr;
      const refNeedle = normalizeText(ref && typeof ref === 'object' ? (ref.text || ref.match || '') : refStr).toLowerCase();
      const targetShelves =
        ref && typeof ref === 'object' && MEMORY_SHELVES.includes(ref.shelf) ? [ref.shelf] : MEMORY_SHELVES;
      for (const sh of targetShelves) {
        for (const item of base.shelves[sh]) {
          const matched =
            (refId && item.id === refId) ||
            (refNeedle && normalizeText(item.text).toLowerCase().includes(refNeedle));
          if (matched && Boolean(item.pinned) !== pinVal) {
            item.pinned = pinVal;
            item.updatedAt = nowIso;
            changed = true;
          }
        }
      }
    }
  }

  const addLegacySectionItem = (section, text) => {
    const normalized = normalizeText(text);
    const clean = normalized.length > 320 ? compressTelegraph(normalized, { maxChars: 320 }).slice(0, 320) : normalized;
    if (!clean) return;
    const lower = clean.toLowerCase();
    const exists = base.sections[section].some(
      (existing) => normalizeText(existing.text).toLowerCase() === lower
    );
    if (!exists) {
      base.sections[section].unshift({
        id: `kn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        text: clean,
        updatedBy,
        updatedAt: nowIso,
      });
      base.sections[section] = base.sections[section].slice(0, 18);
      changed = true;
    }
  };

  if (Array.isArray(patch.add)) {
    for (const item of patch.add) {
      const explicitShelf = item && typeof item === 'object' && MEMORY_SHELVES.includes(item.shelf) ? item.shelf : null;
      const section = KNOWLEDGE_SECTIONS.includes(item?.section)
        ? item.section
        : explicitShelf
          ? SHELF_TO_SECTION[explicitShelf]
          : 'decisions';
      const targetShelf = explicitShelf || SECTION_TO_SHELF[section] || 'buildingBlocks';
      const rawText = normalizeText(item?.text ?? item);
      const text = rawText.length > 320 ? compressTelegraph(rawText, { maxChars: 320 }).slice(0, 320) : rawText;
      if (!text) continue;

      addLegacySectionItem(section, text);
      if (
        insertShelfEntryWithDedup(
          base.shelves,
          targetShelf,
          {
            text,
            pinned: Boolean(item?.pinned),
            confidence: item?.confidence,
            source: item?.source || meta.source || { kind: 'manual' },
            updatedBy: item?.updatedBy || updatedBy,
          },
          { nowIso, updatedBy }
        )
      ) {
        changed = true;
      }
    }
  }

  const shortShelfAdds = [
    ['addRules', 'rules'],
    ['addBarriers', 'barriers'],
    ['addBuildingBlocks', 'buildingBlocks'],
    ['addEnvQuirks', 'environment'],
  ];
  for (const [patchKey, shelf] of shortShelfAdds) {
    if (!Array.isArray(patch[patchKey])) continue;
    for (const entry of patch[patchKey]) {
      const rawObj = entry && typeof entry === 'object' ? entry : { text: entry };
      const rawClean = normalizeText(rawObj.text);
      const clean = rawClean.length > 320 ? compressTelegraph(rawClean, { maxChars: 320 }).slice(0, 320) : rawClean;
      if (!clean) continue;
      if (
        insertShelfEntryWithDedup(
          base.shelves,
          shelf,
          {
            ...rawObj,
            text: clean,
            source: rawObj.source || meta.source || { kind: 'auto' },
            updatedBy: rawObj.updatedBy || updatedBy,
          },
          { nowIso, updatedBy }
        )
      ) {
        changed = true;
      }
    }
  }

  if (Array.isArray(patch.keyFiles)) {
    for (const f of patch.keyFiles) {
      const rel = String(f?.path || f || '').trim().slice(0, 180);
      if (!rel || rel.includes('..') || base.keyFiles.includes(rel)) continue;
      base.keyFiles.unshift(rel);
      changed = true;
    }
    base.keyFiles = base.keyFiles.slice(0, 24);
  }

  if (changed) {
    base.updatedAt = nowIso;
  }
  return { knowledge: base, changed };
}

/**
 * Форматирует 4-полочную Память проекта для системного контекста новой/продолжаемой сессии.
 */
export function formatProjectMemoryForPrompt(knowledge, { maxChars = 3600, query = '' } = {}) {
  if (!knowledge) return '';
  const norm = normalizeKnowledgeShelves(knowledge);
  const limit = Math.max(400, Number(maxChars) || 3600);
  const queryStr = String(query || '').trim();
  const queryTok = queryStr ? tokenizeHypothesis(queryStr) : null;
  const queryPaths = queryStr ? extractPathAnchors(queryStr) : null;
  const scoreRelevance = (text = '') => {
    if (!queryTok || queryTok.size === 0) return 0;
    let sc = jaccardSimilarity(queryTok, tokenizeHypothesis(text));
    if (queryPaths && queryPaths.size > 0) {
      const itemPaths = extractPathAnchors(text);
      for (const p of itemPaths) {
        if (queryPaths.has(p)) {
          sc += 0.5;
          break;
        }
      }
    }
    return sc;
  };
  const blocks = [];
  let usedChars = 0;
  const seenTexts = new Set();

  const pushBlock = (blockText) => {
    const clean = String(blockText || '').trim();
    if (!clean) return false;
    const nextLen = usedChars + (blocks.length ? 2 : 0) + clean.length;
    if (nextLen > limit) {
      const avail = limit - usedChars - (blocks.length ? 2 : 0) - 20;
      if (avail > 80) {
        blocks.push(`${clean.slice(0, avail)}\n...(обрезано)`);
        usedChars = limit;
      }
      return false;
    }
    blocks.push(clean);
    usedChars = nextLen;
    return true;
  };

  // 1. Все закреплённые записи в высшем приоритете (с защитной квотой, чтобы не вытеснить все полки)
  const keyFilesReserve = norm.keyFiles?.length ? Math.min(240, Math.floor(limit * 0.12)) : 0;
  const pinnedEntries = [];
  const pinnedSeen = new Set();
  for (const sh of MEMORY_SHELVES) {
    const meta = MEMORY_SHELF_META.find((m) => m.id === sh);
    for (const item of norm.shelves[sh] || []) {
      if (!item?.pinned) continue;
      const key = `${sh}:${normalizeText(item.text).toLowerCase()}`;
      if (pinnedSeen.has(key)) continue;
      pinnedSeen.add(key);
      pinnedEntries.push({ key, line: `- [${meta?.label || sh}] [ЗАКРЕПЛЕНО] ${item.text}` });
    }
  }
  const hasNonPinned = MEMORY_SHELVES.some((sh) => (norm.shelves[sh] || []).some((it) => it?.text && !it.pinned));
  if (pinnedEntries.length) {
    const pinnedHeader = 'Закреплённые правила и факты:';
    const pinnedCap = hasNonPinned ? Math.max(180, Math.floor((limit - keyFilesReserve) * 0.35)) : limit;
    const pinnedSelected = [];
    let pinnedChars = pinnedHeader.length;
    for (const entry of pinnedEntries) {
      const pl = entry.line;
      const next = pinnedChars + 1 + pl.length;
      if (next > pinnedCap) {
        if (pinnedSelected.length === 0) {
          const room = Math.max(48, pinnedCap - pinnedHeader.length - 4);
          pinnedSelected.push(`${pl.slice(0, room)}…`);
          seenTexts.add(entry.key);
        }
        break;
      }
      pinnedSelected.push(pl);
      seenTexts.add(entry.key);
      pinnedChars = next;
    }
    pushBlock(`${pinnedHeader}\n${pinnedSelected.join('\n')}`);
  }

  // 2. Порядок полок для R&D-сессий с гарантированными квотами на каждую непустую полку
  const shelfOrder = ['rules', 'environment', 'barriers', 'buildingBlocks'];
  const shelfWeights = { rules: 0.25, environment: 0.2, barriers: 0.3, buildingBlocks: 0.25 };
  const preparedShelves = [];
  for (const sh of shelfOrder) {
    const meta = MEMORY_SHELF_META.find((m) => m.id === sh);
    const items = (norm.shelves[sh] || []).filter((it) => {
      if (!it?.text) return false;
      const key = `${sh}:${normalizeText(it.text).toLowerCase()}`;
      if (seenTexts.has(key)) return false;
      seenTexts.add(key);
      return true;
    });
    const orderedItems =
      queryTok && queryTok.size > 0
        ? items
            .map((it, idx) => ({ it, idx, rel: scoreRelevance(it.text) }))
            .sort((a, b) => b.rel - a.rel || a.idx - b.idx)
            .map((x) => x.it)
        : items;
    const lines = orderedItems.slice(0, 10).map((it) => `- ${it.text}`);
    if (sh === 'environment' && norm.stack?.length) {
      const hasStackAlready = items.some((it) => /^\s*стек\s*:/i.test(String(it?.text || '')));
      if (!hasStackAlready) {
        lines.unshift(`- Стек: ${norm.stack.slice(0, 5).map((s) => s.details || s.label || s.file).join('; ')}`);
      }
    }
    if (!lines.length) continue;
    preparedShelves.push({
      id: sh,
      header: `${meta?.icon || ''} ${meta?.label || sh}:`,
      lines,
      weight: shelfWeights[sh] || 0.25,
    });
  }

  let remainingWeight = preparedShelves.reduce((acc, s) => acc + s.weight, 0) || 1;
  for (const sh of preparedShelves) {
    const sepCost = blocks.length ? 2 : 0;
    const availForShelves = Math.max(0, limit - usedChars - keyFilesReserve - sepCost);
    const shelfBudget = Math.max(50, Math.floor((availForShelves * sh.weight) / remainingWeight) - 2);
    remainingWeight = Math.max(0.01, remainingWeight - sh.weight);
    const chosen = [];
    let curLen = sh.header.length;
    for (const line of sh.lines) {
      const sep = 1;
      if (curLen + sep + line.length <= shelfBudget) {
        chosen.push(line);
        curLen += sep + line.length;
      } else if (chosen.length === 0) {
        const lineRoom = Math.max(32, shelfBudget - sh.header.length - 4);
        chosen.push(`${line.slice(0, lineRoom)}…`);
        curLen = sh.header.length + 1 + chosen[0].length;
        break;
      } else {
        break;
      }
    }
    if (chosen.length) {
      pushBlock(`${sh.header}\n${chosen.join('\n')}`);
    }
  }

  if (norm.keyFiles?.length) {
    const kfText = `Ключевые файлы: ${norm.keyFiles.slice(0, 14).join(', ')}`;
    pushBlock(keyFilesReserve > 0 ? kfText.slice(0, Math.max(80, limit - usedChars - 2)) : kfText);
  }

  return blocks.join('\n\n').slice(0, limit);
}

export function renderKnowledgeMarkdown(knowledge) {
  if (!knowledge) return '';
  const norm = normalizeKnowledgeShelves(knowledge);
  const lines = [`# Паспорт и память проекта: ${norm.projectName || norm.projectId}`, ''];
  if (norm.stack?.length) {
    lines.push('## Стек', ...norm.stack.map((s) => `- **${s.file}**: ${s.details}`), '');
  }
  if (norm.contextFiles?.length) {
    lines.push(
      '## Контекстные файлы репозитория',
      ...norm.contextFiles.map((f) => `- \`${f.path}\``),
      ''
    );
  }
  for (const meta of MEMORY_SHELF_META) {
    const items = norm.shelves?.[meta.id] || [];
    lines.push(`## ${meta.icon} ${meta.label}`);
    if (items.length) {
      for (const item of items) {
        lines.push(`- ${item.pinned ? '📌 ' : ''}${item.text}`);
      }
    } else {
      lines.push('- (пока пусто)');
    }
    lines.push('');
  }
  if (norm.keyFiles?.length) {
    lines.push('## Ключевые файлы', ...norm.keyFiles.map((f) => `- \`${f}\``), '');
  }
  return lines.join('\n');
}

export function pruneMissingKeyFiles(knowledge, projectPath) {
  if (!knowledge || !projectPath || !Array.isArray(knowledge.keyFiles)) {
    return { knowledge, pruned: 0 };
  }
  const before = knowledge.keyFiles.length;
  const kept = knowledge.keyFiles.filter((rel) => {
    const clean = String(rel || '').trim();
    if (!clean || clean.includes('..')) return false;
    return existsSync(path.join(projectPath, clean));
  });
  const pruned = before - kept.length;
  return {
    knowledge: pruned > 0 ? { ...knowledge, keyFiles: kept, updatedAt: new Date().toISOString() } : knowledge,
    pruned,
  };
}

export function mergeKnowledgeIntoAgentsMd(existingContent = '', markdownBlock = '') {
  const startTag = '<!-- QUORUM_KNOWLEDGE_START -->';
  const endTag = '<!-- QUORUM_KNOWLEDGE_END -->';
  const block = `${startTag}\n${String(markdownBlock || '').trim()}\n${endTag}`;
  const src = String(existingContent || '');
  const startIdx = src.indexOf(startTag);
  const endIdx = src.indexOf(endTag);

  if (startIdx !== -1 && endIdx > startIdx) {
    const before = src.slice(0, startIdx).replace(/\s+$/, '');
    const after = src.slice(endIdx + endTag.length).replace(/^\s+/, '');
    return [before, block, after].filter(Boolean).join('\n\n') + '\n';
  }
  return src.trim() ? `${src.trimEnd()}\n\n${block}\n` : `${block}\n`;
}

export class ProjectKnowledgeStore {
  constructor(options = {}) {
    this.knowledgeDir = options.knowledgeDir;
    this._lock = Promise.resolve();
  }

  async _withLock(fn) {
    const prev = this._lock;
    let release;
    this._lock = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  _filePath(projectId) {
    const safeId = String(projectId || 'unknown').replace(/[^a-z0-9._-]+/gi, '_').slice(0, 80) || 'unknown';
    return path.join(this.knowledgeDir, `${safeId}.json`);
  }

  async _readRaw(projectId, projectPath = '', projectName = '') {
    const jsonPath = this._filePath(projectId);
    try {
      const raw = await fs.readFile(jsonPath, 'utf8');
      const parsed = JSON.parse(raw);
      return normalizeKnowledgeShelves({
        projectId,
        projectPath,
        projectName,
        ...parsed,
      });
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        backupCorruptJsonSync(jsonPath);
      }
      return null;
    }
  }

  async _writeRaw(projectId, data) {
    if (!this.knowledgeDir) return;
    const jsonPath = this._filePath(projectId);
    const safeId = path.basename(jsonPath, '.json');
    const mdPath = path.join(this.knowledgeDir, `${safeId}.md`);
    await atomicWriteFileAsync(jsonPath, JSON.stringify(data, null, 2));
    await atomicWriteFileAsync(mdPath, renderKnowledgeMarkdown(data));
  }

  async _ensureKnowledgeUnlocked(project) {
    let existing = await this._readRaw(project.id, project.path, project.name);
    if (!existing || !existing.scannedAt) {
      const scanned = await scanProjectContextFiles(project.path);
      existing = {
        ...(existing || createEmptyKnowledge(project.id, project.path, project.name)),
        projectName: project.name || project.id,
        projectPath: project.path || '',
        ...scanned,
        updatedAt: new Date().toISOString(),
      };
      await this._writeRaw(project.id, existing);
    }
    return existing;
  }

  async ensureProjectKnowledge(project) {
    if (!project?.id) return null;
    return this._withLock(() => this._ensureKnowledgeUnlocked(project));
  }

  async rescan(project) {
    if (!project?.id) return null;
    return this._withLock(async () => {
      const existing =
        (await this._readRaw(project.id, project.path, project.name)) ||
        createEmptyKnowledge(project.id, project.path, project.name);
      const scanned = await scanProjectContextFiles(project.path);
      const updated = {
        ...existing,
        projectName: project.name || project.id,
        projectPath: project.path || '',
        ...scanned,
        updatedAt: new Date().toISOString(),
      };
      await this._writeRaw(project.id, updated);
      return updated;
    });
  }

  async patch(project, patchPayload = {}, meta = {}) {
    if (!project?.id) return null;
    return this._withLock(async () => {
      let existing = await this._readRaw(project.id, project.path, project.name);
      if (!existing) {
        const scanned = await scanProjectContextFiles(project.path);
        existing = {
          ...createEmptyKnowledge(project.id, project.path, project.name),
          ...scanned,
        };
      }
      const { knowledge, changed } = applyKnowledgePatch(existing, patchPayload, meta);
      if (changed) {
        await this._writeRaw(project.id, knowledge);
      }
      return { knowledge, changed };
    });
  }

  async exportToProjectRepo(project, cfg = null) {
    if (!project?.id || (!project?.path && !project?.repoPath)) {
      throw new Error('Проект не выбран');
    }
    const repoPath = project.path || project.repoPath || '';
    return this._withLock(async () => {
      const knowledge = await this._ensureKnowledgeUnlocked({ ...project, path: repoPath });
      const storageDir = resolveProjectStorageDir({ id: project.id, repoPath }, cfg || undefined);
      const targetPath = path.join(storageDir, 'knowledge.md');
      await fs.mkdir(storageDir, { recursive: true });
      await atomicWriteFileAsync(targetPath, renderKnowledgeMarkdown(knowledge));
      return { path: targetPath, relativePath: '.quorum/knowledge.md', knowledge };
    });
  }

  /**
   * Переносит накопленную память сессии (envQuirks, provenBarriers, workingBuildingBlocks)
   * и выбранные/победные узлы в 4-полочную Память проекта.
   */
  async promoteFromSession(project, session, { nodeIds = [], cfg = null } = {}) {
    if (!project?.id || !session) return null;
    const repoPath = project.path || project.repoPath || session.repoPath || '';
    const patchPayload = {
      addRules: [],
      addBarriers: [...(session.memory?.provenBarriers || [])],
      addBuildingBlocks: [...(session.memory?.workingBuildingBlocks || [])],
      addEnvQuirks: [...(session.memory?.envQuirks || [])],
      keyFiles: [],
    };

    const filterSet = Array.isArray(nodeIds) && nodeIds.length ? new Set(nodeIds) : null;
    for (const node of session.nodes || []) {
      if (!node || node.id === 'n-root') continue;
      if (filterSet && !filterSet.has(node.id)) continue;
      if (!filterSet && node.status !== 'winner' && node.status !== 'dead') continue;
      if (node.status === 'dead') {
        patchPayload.addBarriers.push(
          compressTelegraph(`${node.title}: ${node.deadReason || node.verdict || ''}`, {
            tag: node.id,
            maxChars: 320,
          })
        );
      } else {
        patchPayload.addBuildingBlocks.push(
          compressTelegraph(`${node.title}: ${node.verdict || ''}`, {
            tag: node.id,
            maxChars: 320,
          })
        );
      }
    }

    const res = await this.patch(
      { id: project.id, path: repoPath, name: project.name || session.projectName || project.id },
      patchPayload,
      { updatedBy: `session:${session.id}`, source: { kind: 'session', sessionId: session.id } }
    );
    if (res?.changed && repoPath) {
      await this.exportToProjectRepo({ id: project.id, path: repoPath, name: project.name }, cfg).catch(() => {});
    }
    return res;
  }

  async rescanAndPrune(project) {
    if (!project?.id) return null;
    return this._withLock(async () => {
      const existing =
        (await this._readRaw(project.id, project.path, project.name)) ||
        createEmptyKnowledge(project.id, project.path, project.name);
      const scanned = await scanProjectContextFiles(project.path);
      const merged = {
        ...existing,
        projectName: project.name || project.id,
        projectPath: project.path || '',
        ...scanned,
        updatedAt: new Date().toISOString(),
      };
      const { knowledge } = pruneMissingKeyFiles(merged, project.path);
      await this._writeRaw(project.id, knowledge);
      return knowledge;
    });
  }

  async syncToAgentsMd(project) {
    if (!project?.id || !project?.path) {
      throw new Error('Проект не выбран');
    }
    return this._withLock(async () => {
      const knowledge = await this._ensureKnowledgeUnlocked(project);
      const targetPath = path.join(project.path, 'AGENTS.md');
      assertPathInside(targetPath, [project.path], { allowEqual: false, mustExist: false });
      let existing = '';
      try {
        existing = await fs.readFile(targetPath, 'utf8');
      } catch {
        existing = `# ${project.name || project.id}\n`;
      }
      const updatedMd = mergeKnowledgeIntoAgentsMd(existing, renderKnowledgeMarkdown(knowledge));
      await atomicWriteFileAsync(targetPath, updatedMd);
      return { path: targetPath, relativePath: 'AGENTS.md', knowledge };
    });
  }
}
