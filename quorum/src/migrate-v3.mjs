import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeError, sanitizeBranchName } from './errors.mjs';
import { atomicWriteJsonSync } from './fs-utils.mjs';
import { createEmptyKnowledge } from './project-knowledge.mjs';
import { resolveProjectStorageDir } from './project-workspace.mjs';
import { jaccardSimilarity, tokenizeHypothesis } from './text-similarity.mjs';

export const MEMORY_SHELVES = ['rules', 'barriers', 'buildingBlocks', 'environment'];
export const BOARD_COLUMNS_V2 = ['backlog', 'in_progress', 'review', 'done', 'rejected'];

const SHELF_CAPS = {
  rules: 24,
  barriers: 30,
  buildingBlocks: 30,
  environment: 20,
};

const STICKER_TO_COLUMN = {
  idea: 'backlog',
  backlog: 'backlog',
  todo: 'in_progress',
  in_progress: 'in_progress',
  review: 'review',
  done: 'done',
  rejected: 'rejected',
};

function readJsonOptional(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw makeError(`Невалидный JSON в ${filePath}: ${err.message}`, 500);
  }
}

function cleanText(raw = '') {
  return String(raw || '').trim().replace(/\s+/g, ' ');
}

function makeMemoryId(seed = '') {
  const hash = crypto.createHash('sha1').update(`${seed}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 8);
  return `mem-${hash}`;
}

/**
 * Преобразует legacy-стикер доски в формат BoardCard v2.
 */
export function convertStickerToBoardCard(sticker = {}, fallbackProjectId = '') {
  const col = STICKER_TO_COLUMN[sticker.column] || 'backlog';
  const createdAt = sticker.createdAt || new Date().toISOString();
  const updatedAt = sticker.updatedAt || createdAt;
  return {
    id: String(sticker.id || `card-${crypto.randomBytes(4).toString('hex')}`),
    projectId: String(sticker.projectId || fallbackProjectId),
    column: col,
    title: String(sticker.title || 'Без названия').slice(0, 120),
    body: String(sticker.body || '').slice(0, 2000),
    criteria: '',
    priority: sticker.pinned ? 'high' : 'normal',
    runTypeHint: 'research',
    departmentIds: [],
    source: {
      kind: 'migrated',
      sessionId: sticker.sessionId || null,
      nodeId: null,
      authorRole: sticker.authorRole || 'user',
    },
    execution: {
      sessionId: null,
      status: col === 'done' ? 'accepted' : 'idle',
      branchName: '',
      commitHash: String(sticker.commitHash || ''),
      winnerNodeId: null,
      resultSummary: '',
    },
    pinned: Boolean(sticker.pinned),
    createdAt,
    updatedAt,
  };
}

function safeKnowledgeFilename(projectId) {
  const cleaned = String(projectId || 'unknown')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '');
  return cleaned || 'unknown';
}

/**
 * Нормализует knowledge/<projectId>.json к формату v2 (4 полки) и добавляет запись без дубликатов.
 */
export function ensureKnowledgeV2(rawKnowledge, project = {}) {
  const base = rawKnowledge && typeof rawKnowledge === 'object'
    ? { ...rawKnowledge }
    : createEmptyKnowledge(project.id || 'unknown', project.repoPath || '', project.name || '');

  const shelves = {
    rules: Array.isArray(base.shelves?.rules) ? [...base.shelves.rules] : [],
    barriers: Array.isArray(base.shelves?.barriers) ? [...base.shelves.barriers] : [],
    buildingBlocks: Array.isArray(base.shelves?.buildingBlocks) ? [...base.shelves.buildingBlocks] : [],
    environment: Array.isArray(base.shelves?.environment) ? [...base.shelves.environment] : [],
  };

  // Маппинг legacy-секций v1 при первом переходе
  if (Number(base.version || 0) < 2) {
    const legacyMap = [
      ['conventions', 'rules'],
      ['pitfalls', 'barriers'],
      ['decisions', 'buildingBlocks'],
      ['architecture', 'buildingBlocks'],
    ];
    for (const [oldSec, targetShelf] of legacyMap) {
      for (const item of base.sections?.[oldSec] || []) {
        appendMemoryEntryV2({ ...base, shelves }, targetShelf, {
          text: item?.text || item,
          updatedBy: item?.updatedBy || 'team',
          createdAt: item?.updatedAt,
          source: { kind: 'migrated' },
        });
      }
    }
  }

  return {
    ...base,
    version: 2,
    projectId: base.projectId || project.id || 'unknown',
    projectName: project.name || base.projectName || base.projectId,
    projectPath: project.repoPath ?? base.projectPath ?? '',
    shelves,
    keyFiles: Array.isArray(base.keyFiles) ? [...base.keyFiles] : [],
    sections: base.sections || { architecture: [], conventions: [], decisions: [], pitfalls: [] },
  };
}

export function appendMemoryEntryV2(knowledgeV2, shelf, entry = {}) {
  if (!MEMORY_SHELVES.includes(shelf)) return false;
  const text = cleanText(entry.text).slice(0, 320);
  if (!text) return false;

  const list = knowledgeV2.shelves[shelf];
  const tok = tokenizeHypothesis(text);
  const lower = text.toLowerCase();

  for (const existing of list) {
    const exText = cleanText(existing.text);
    if (exText.toLowerCase() === lower || jaccardSimilarity(tok, tokenizeHypothesis(exText)) >= 0.72) {
      if (entry.pinned && !existing.pinned) {
        existing.pinned = true;
        existing.updatedAt = new Date().toISOString();
      }
      return false;
    }
  }

  const nowIso = entry.createdAt || new Date().toISOString();
  list.unshift({
    id: makeMemoryId(`${knowledgeV2.projectId}:${shelf}:${text}`),
    shelf,
    text,
    pinned: Boolean(entry.pinned),
    confidence: Number(entry.confidence ?? 0.9),
    source: entry.source || { kind: 'migrated' },
    updatedBy: entry.updatedBy || 'migrator',
    createdAt: nowIso,
    updatedAt: entry.updatedAt || nowIso,
  });

  // Закреплённые записи не вытесняются капом
  const cap = SHELF_CAPS[shelf] || 24;
  if (list.length > cap) {
    const pinnedItems = list.filter((it) => it.pinned);
    const regularItems = list.filter((it) => !it.pinned).slice(0, Math.max(0, cap - pinnedItems.length));
    knowledgeV2.shelves[shelf] = [...pinnedItems, ...regularItems];
  }
  knowledgeV2.updatedAt = new Date().toISOString();
  return true;
}

function sanitizeProjectRecord(proj = {}) {
  const name = String(proj.name || path.basename(proj.repoPath || '') || proj.id || 'project');
  return {
    id: String(proj.id),
    slug: String(proj.slug || proj.id),
    name,
    repoPath: String(proj.repoPath || ''),
    isSelf: Boolean(proj.isSelf),
    isIncubator: Boolean(proj.isIncubator),
    branchName: sanitizeBranchName(proj.branchName, name),
    siteUrl: String(proj.siteUrl || ''),
    verifyCommand: String(proj.verifyCommand || ''),
    defaultDepartmentId: proj.defaultDepartmentId || null,
    departmentIds: Array.isArray(proj.departmentIds) ? [...proj.departmentIds] : [],
    selfEvolutionLog: Array.isArray(proj.selfEvolutionLog) ? [...proj.selfEvolutionLog] : [],
    liteEditorId: proj.liteEditorId || null,
    accent: proj.accent || null,
    cat: proj.cat || null,
    favorite: Boolean(proj.favorite),
    defaultRequireApproval: proj.defaultRequireApproval !== false,
    defaultAutoCommit: proj.defaultAutoCommit !== false,
    defaultDryRun: Boolean(proj.defaultDryRun),
    syncedFromEditor: Boolean(proj.syncedFromEditor),
    detachedFromEditor: Boolean(proj.detachedFromEditor),
    createdAt: proj.createdAt || new Date().toISOString(),
    updatedAt: proj.updatedAt || new Date().toISOString(),
  };
}

function convertLabToSession(lab = {}) {
  const nodes = Array.isArray(lab.nodes)
    ? lab.nodes.map((node) => ({
        ...node,
        status: node?.status === 'running' ? 'queued' : node?.status,
      }))
    : [];
  const nextStatus = lab.status === 'running' ? 'paused' : (lab.status || 'idle');

  return {
    ...lab,
    runType: 'research',
    status: nextStatus,
    activeNodeId: null,
    activeNodeIds: [],
    sourceCardId: lab.sourceCardId || null,
    requireApproval: false,
    devConfig: null,
    nodes,
  };
}

/**
 * Идемпотентная миграция живых данных Quorum v2 -> v3.
 * Ничего не удаляет при `dryRun: true` и сохраняет исходники в `archive/legacy-v2/` при `archiveLegacy: true`.
 */
export function migrateQuorumDataV2ToV3(dataDir, { dryRun = false, archiveLegacy = true } = {}) {
  if (!dataDir || !fs.existsSync(dataDir)) {
    throw makeError(`Каталог данных Quorum не найден: ${dataDir}`, 404);
  }

  const officePath = path.join(dataDir, 'office.json');
  const labsPath = path.join(dataDir, 'labs.json');
  const projectsPath = path.join(dataDir, 'projects.json');
  const sessionsPath = path.join(dataDir, 'sessions.json');
  const knowledgeDir = path.join(dataDir, 'knowledge');

  const office = readJsonOptional(officePath);
  const existingProjectsDoc = readJsonOptional(projectsPath);
  const labs = readJsonOptional(labsPath);
  const existingSessionsDoc = readJsonOptional(sessionsPath);

  const labsBytesBefore = fs.existsSync(labsPath) ? fs.statSync(labsPath).size : 0;

  // 1. Проекты + Доски + стикеры памяти/рисков
  const projectMap = { ...(existingProjectsDoc?.projects || {}) };
  const boardCardsByProject = new Map();
  const migratedStickersToMemory = [];

  for (const [pid, rawProj] of Object.entries(office?.projects || {})) {
    if (!projectMap[pid]) {
      projectMap[pid] = sanitizeProjectRecord(rawProj);
    }

    const centralDir = resolveProjectStorageDir(projectMap[pid] || pid, { dataDir });
    const candidateBoard = path.join(centralDir, 'board.json');
    const legacyBoard = path.join(dataDir, 'projects', pid, 'board.json');
    const boardFile = fs.existsSync(candidateBoard) ? candidateBoard : legacyBoard;
    const existingBoard = readJsonOptional(boardFile);
    const existingList = Array.isArray(existingBoard)
      ? existingBoard
      : (Array.isArray(existingBoard?.cards) ? existingBoard.cards : []);
    const cardsMap = new Map();
    for (const c of existingList) {
      if (!c?.id) continue;
      const isV2Card = Boolean(c.execution && typeof c.execution === 'object') || BOARD_COLUMNS_V2.includes(c.column);
      cardsMap.set(c.id, isV2Card ? { ...c, projectId: c.projectId || pid } : convertStickerToBoardCard(c, pid));
    }

    for (const stk of rawProj?.stickers || []) {
      if (stk.column === 'risk') {
        migratedStickersToMemory.push({
          projectId: pid,
          shelf: 'barriers',
          text: `${stk.title}: ${stk.body || ''}`.trim(),
          pinned: Boolean(stk.pinned),
          sessionId: stk.sessionId || null,
          createdAt: stk.createdAt,
        });
      } else if (stk.column === 'memory') {
        migratedStickersToMemory.push({
          projectId: pid,
          shelf: 'rules',
          text: `${stk.title}: ${stk.body || ''}`.trim(),
          pinned: true,
          sessionId: stk.sessionId || null,
          createdAt: stk.createdAt,
        });
      } else if (!cardsMap.has(stk.id)) {
        cardsMap.set(stk.id, convertStickerToBoardCard(stk, pid));
      }
    }
    boardCardsByProject.set(pid, [...cardsMap.values()]);
  }

  const projectsDoc = {
    version: 3,
    activeProjectId: existingProjectsDoc?.activeProjectId || office?.activeProjectId || null,
    workspaceRoots: existingProjectsDoc?.workspaceRoots || office?.workspaceRoots || [],
    ...(Array.isArray(existingProjectsDoc?.projectGroups) ? { projectGroups: existingProjectsDoc.projectGroups } : {}),
    ...(Array.isArray(existingProjectsDoc?.sectionOrder) ? { sectionOrder: existingProjectsDoc.sectionOrder } : {}),
    ...(existingProjectsDoc?.accordions && typeof existingProjectsDoc.accordions === 'object' ? { accordions: existingProjectsDoc.accordions } : {}),
    ...(Array.isArray(existingProjectsDoc?.favOrder) ? { favOrder: existingProjectsDoc.favOrder } : {}),
    projects: projectMap,
  };

  // 2. Лаборатории -> Единые сессии (компактное хранение)
  const sessionsMap = { ...(existingSessionsDoc?.sessions || {}) };
  const labMemoryExports = [];
  let totalNodes = 0;

  for (const [lid, rawLab] of Object.entries(labs?.labs || {})) {
    if (!sessionsMap[lid]) {
      sessionsMap[lid] = convertLabToSession(rawLab);
    }
    const mem = rawLab?.memory;
    if (mem && rawLab?.projectId) {
      for (const b of mem.provenBarriers || []) {
        labMemoryExports.push({ projectId: rawLab.projectId, shelf: 'barriers', text: b, sessionId: lid });
      }
      for (const w of mem.workingBuildingBlocks || []) {
        labMemoryExports.push({ projectId: rawLab.projectId, shelf: 'buildingBlocks', text: w, sessionId: lid });
      }
      for (const q of mem.envQuirks || []) {
        labMemoryExports.push({ projectId: rawLab.projectId, shelf: 'environment', text: q, sessionId: lid });
      }
    }
  }
  for (const s of Object.values(sessionsMap)) {
    totalNodes += Array.isArray(s.nodes) ? s.nodes.length : 0;
  }

  const sessionsDoc = {
    version: 2,
    sessions: sessionsMap,
  };

  // 3. Память проектов v2 (4 полки)
  const knowledgeByProject = new Map();
  const getK = (pid) => {
    if (!knowledgeByProject.has(pid)) {
      const kFile = path.join(knowledgeDir, `${safeKnowledgeFilename(pid)}.json`);
      const existingK = readJsonOptional(kFile);
      knowledgeByProject.set(pid, ensureKnowledgeV2(existingK, projectMap[pid] || { id: pid }));
    }
    return knowledgeByProject.get(pid);
  };

  for (const pid of Object.keys(projectMap)) {
    getK(pid);
  }
  if (fs.existsSync(knowledgeDir)) {
    for (const f of fs.readdirSync(knowledgeDir)) {
      if (!f.endsWith('.json')) continue;
      getK(f.slice(0, -5));
    }
  }

  let memoryEntriesAdded = 0;
  for (const item of migratedStickersToMemory) {
    const k = getK(item.projectId);
    if (appendMemoryEntryV2(k, item.shelf, {
      text: item.text,
      pinned: item.pinned,
      createdAt: item.createdAt,
      source: { kind: 'migrated', sessionId: item.sessionId },
      updatedBy: 'migrator-sticker',
    })) {
      memoryEntriesAdded += 1;
    }
  }
  for (const item of labMemoryExports) {
    const k = getK(item.projectId);
    if (appendMemoryEntryV2(k, item.shelf, {
      text: item.text,
      source: { kind: 'migrated', sessionId: item.sessionId },
      updatedBy: 'migrator-lab-memory',
    })) {
      memoryEntriesAdded += 1;
    }
  }

  const sessionsPayload = JSON.stringify(sessionsDoc);
  const sessionsBytesAfter = Buffer.byteLength(sessionsPayload, 'utf8');
  const totalBoardCards = [...boardCardsByProject.values()].reduce((acc, arr) => acc + arr.length, 0);

  if (!dryRun) {
    atomicWriteJsonSync(projectsPath, projectsDoc, { trailingNewline: true });
    atomicWriteJsonSync(sessionsPath, sessionsDoc, { compact: true });

    for (const [pid, cards] of boardCardsByProject.entries()) {
      const boardFile = path.join(resolveProjectStorageDir(projectMap[pid] || pid, { dataDir }), 'board.json');
      atomicWriteJsonSync(boardFile, { version: 2, projectId: pid, cards }, { trailingNewline: true });
    }

    for (const [pid, kDoc] of knowledgeByProject.entries()) {
      const kFile = path.join(knowledgeDir, `${safeKnowledgeFilename(pid)}.json`);
      atomicWriteJsonSync(kFile, kDoc, { trailingNewline: true });
    }

    if (archiveLegacy) {
      const archiveDir = path.join(dataDir, 'archive', 'legacy-v2');
      fs.mkdirSync(archiveDir, { recursive: true });
      for (const name of ['office.json', 'flows.json', 'bus.json', 'labs.json']) {
        const src = path.join(dataDir, name);
        const dst = path.join(archiveDir, name);
        if (fs.existsSync(src) && !fs.existsSync(dst)) {
          fs.copyFileSync(src, dst);
        }
      }
    }
  }

  const savedBytesPct = labsBytesBefore > 0
    ? Number((((labsBytesBefore - sessionsBytesAfter) / labsBytesBefore) * 100).toFixed(1))
    : 0;

  return {
    dryRun,
    projectsCount: Object.keys(projectMap).length,
    sessionsCount: Object.keys(sessionsMap).length,
    nodesCount: totalNodes,
    boardCardsCount: totalBoardCards,
    memoryProjectsCount: knowledgeByProject.size,
    memoryEntriesAdded,
    labsBytesBefore,
    sessionsBytesAfter,
    savedBytesPct,
  };
}
