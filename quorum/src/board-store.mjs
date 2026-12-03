import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { makeError } from './errors.mjs';
import { atomicWriteFileAsync, atomicWriteJsonSync, backupCorruptJsonSync } from './fs-utils.mjs';
import { BOARD_COLUMNS_V2 } from './migrate-v3.mjs';
import { resolveProjectStorageDir } from './project-workspace.mjs';
import { hasConflictingNumericAnchors, hasConflictingPathAnchors, jaccardSimilarity, tokenizeHypothesis } from './text-similarity.mjs';

export { BOARD_COLUMNS_V2 };

export const BOARD_COLUMN_META = [
  { id: 'backlog', icon: '💡', label: 'Бэклог', desc: 'Идеи, предложения, GAP' },
  { id: 'in_progress', icon: '⚡', label: 'В работе', desc: 'Выполняется сессией' },
  { id: 'review', icon: '🔍', label: 'На приёмке', desc: 'Готово к проверке' },
  { id: 'done', icon: '✅', label: 'Готово', desc: 'Принятые задачи' },
  { id: 'rejected', icon: '🗄️', label: 'Отклонено', desc: 'Архив отклонённых задач' },
];

const VALID_COLS_SET = new Set(BOARD_COLUMNS_V2);
const LEGACY_COL_MAP = {
  idea: 'backlog',
  todo: 'in_progress',
  review: 'review',
  done: 'done',
  rejected: 'rejected',
  backlog: 'backlog',
  in_progress: 'in_progress',
};
const VALID_PRIORITIES = new Set(['low', 'normal', 'high']);

function normalizeColumn(raw = '') {
  const key = String(raw || '').trim();
  if (VALID_COLS_SET.has(key)) return key;
  return LEGACY_COL_MAP[key] || 'backlog';
}

function normalizePriority(raw = '') {
  const key = String(raw || '').trim();
  return VALID_PRIORITIES.has(key) ? key : 'normal';
}

function normalizeCard(raw = {}, projectId = '') {
  const col = normalizeColumn(raw.column);
  const nowIso = new Date().toISOString();
  const src = raw.source && typeof raw.source === 'object' ? raw.source : {};
  const exec = raw.execution && typeof raw.execution === 'object' ? raw.execution : {};
  const runTypeHint = 'research';
  return {
    id: String(raw.id || `card-${crypto.randomBytes(4).toString('hex')}`),
    projectId: String(raw.projectId || projectId),
    column: col,
    title: String(raw.title || 'Без названия').replace(/\s+/g, ' ').trim().slice(0, 120),
    body: String(raw.body || '').trim().slice(0, 2000),
    criteria: String(raw.criteria || '').trim().slice(0, 800),
    priority: raw.priority ? normalizePriority(raw.priority) : (raw.pinned ? 'high' : 'normal'),
    runTypeHint,
    departmentIds: Array.isArray(raw.departmentIds)
      ? [...new Set(raw.departmentIds.map((d) => String(d || '').trim()).filter(Boolean))].slice(0, 8)
      : [],
    source: {
      kind: String(src.kind || 'manual'),
      sessionId: src.sessionId || null,
      nodeId: src.nodeId || null,
      authorRole: src.authorRole || 'user',
    },
    execution: {
      sessionId: exec.sessionId || null,
      status: String(exec.status || (col === 'done' ? 'accepted' : 'idle')),
      branchName: String(exec.branchName || ''),
      commitHash: String(exec.commitHash || ''),
      winnerNodeId: exec.winnerNodeId || null,
      resultSummary: String(exec.resultSummary || '').slice(0, 1200),
    },
    pinned: Boolean(raw.pinned),
    createdAt: raw.createdAt || nowIso,
    updatedAt: raw.updatedAt || raw.createdAt || nowIso,
  };
}

function buildBoardMarkdownV2(projectName = 'Проект', cards = []) {
  const parts = [`# Доска проекта «${projectName}»`, ''];
  for (const colMeta of BOARD_COLUMN_META) {
    const items = cards.filter((c) => c.column === colMeta.id);
    if (!items.length) continue;
    parts.push(`## ${colMeta.icon} ${colMeta.label} (${items.length})`, '');
    for (const card of items) {
      const badges = [
        card.pinned ? '📌' : '',
        card.priority === 'high' ? '🔥' : '',
        '🧪 R&D',
      ]
        .filter(Boolean)
        .join(' ');
      parts.push(`- **${card.title}**${badges ? ` (${badges})` : ''}`);
      if (card.body) {
        parts.push(`  ${String(card.body).replace(/\r?\n/g, '\n  ')}`);
      }
      if (card.execution?.sessionId) {
        parts.push(
          `  _Сессия:_ \`${card.execution.sessionId}\`${card.execution.branchName ? ` · \`${card.execution.branchName}\`` : ''}`
        );
      }
    }
    parts.push('');
  }
  if (!cards.length) {
    parts.push('_Пока нет карточек на доске._', '');
  }
  return parts.join('\n');
}

/**
 * Хранилище проектной Доски v2 (`projects/<dirKey>/board.json` + экспорт `board.md`).
 */
export class BoardStore {
  constructor(cfgOrDataDir = null) {
    this._mdWriteChains = new Map();
    this._customCfg =
      typeof cfgOrDataDir === 'string' && cfgOrDataDir
        ? {
            dataDir: cfgOrDataDir,
            projectsDataDir: path.join(cfgOrDataDir, 'projects'),
          }
        : cfgOrDataDir && typeof cfgOrDataDir === 'object'
          ? cfgOrDataDir
          : null;
  }

  _storageCfg() {
    const base = loadConfig();
    if (!this._customCfg) return base;
    return {
      ...base,
      ...this._customCfg,
      projectsDataDir:
        this._customCfg.projectsDataDir ||
        path.join(this._customCfg.dataDir || base.dataDir, 'projects'),
    };
  }

  _projectIdOf(projectOrId) {
    if (projectOrId && typeof projectOrId === 'object') {
      return String(projectOrId.id || projectOrId.projectId || '').trim() || 'project';
    }
    return String(projectOrId || '').trim() || 'project';
  }

  _projectNameOf(projectOrId) {
    if (projectOrId && typeof projectOrId === 'object') {
      return String(projectOrId.name || projectOrId.id || 'Проект');
    }
    return String(projectOrId || 'Проект');
  }

  _boardPaths(projectOrId) {
    const dir = resolveProjectStorageDir(projectOrId, this._storageCfg());
    return {
      dir,
      jsonPath: path.join(dir, 'board.json'),
      mdPath: path.join(dir, 'board.md'),
    };
  }

  _loadDoc(projectOrId) {
    const pid = this._projectIdOf(projectOrId);
    const { jsonPath } = this._boardPaths(projectOrId);
    if (!fs.existsSync(jsonPath)) {
      return { version: 2, projectId: pid, updatedAt: new Date().toISOString(), cards: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      const rawList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.cards)
          ? parsed.cards
          : Array.isArray(parsed?.stickers)
            ? parsed.stickers
            : [];
      const seen = new Set();
      const cards = [];
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        const card = normalizeCard(item, pid);
        if (seen.has(card.id)) continue;
        seen.add(card.id);
        cards.push(card);
      }
      return {
        version: 2,
        projectId: String(parsed?.projectId || pid),
        updatedAt: parsed?.updatedAt || new Date().toISOString(),
        cards,
      };
    } catch {
      backupCorruptJsonSync(jsonPath);
      return { version: 2, projectId: pid, updatedAt: new Date().toISOString(), cards: [] };
    }
  }

  _saveDoc(projectOrId, doc) {
    const { jsonPath, mdPath } = this._boardPaths(projectOrId);
    const payload = {
      version: 2,
      projectId: doc.projectId || this._projectIdOf(projectOrId),
      updatedAt: new Date().toISOString(),
      cards: Array.isArray(doc.cards) ? doc.cards : [],
    };
    atomicWriteJsonSync(jsonPath, payload, { trailingNewline: true });
    const mdText = buildBoardMarkdownV2(this._projectNameOf(projectOrId), payload.cards);
    const prevChain = this._mdWriteChains.get(mdPath) || Promise.resolve();
    const nextChain = prevChain
      .catch(() => {})
      .then(() => atomicWriteFileAsync(mdPath, mdText))
      .catch(() => {});
    this._mdWriteChains.set(mdPath, nextChain);
    return payload;
  }

  listCards(projectOrId, { column = '' } = {}) {
    const doc = this._loadDoc(projectOrId);
    const cleanCol = column ? normalizeColumn(column) : '';
    const cards = cleanCol ? doc.cards.filter((c) => c.column === cleanCol) : doc.cards;
    return cards.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      const priRank = { high: 0, normal: 1, low: 2 };
      const pDiff = (priRank[a.priority] ?? 1) - (priRank[b.priority] ?? 1);
      if (pDiff !== 0) return pDiff;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
  }

  getCard(projectOrId, cardId) {
    const id = String(cardId || '').trim();
    const doc = this._loadDoc(projectOrId);
    const card = doc.cards.find((c) => c.id === id);
    if (!card) throw makeError(`Карточка доски "${id}" не найдена`, 404);
    return card;
  }

  addCard(projectOrId, data = {}) {
    const pid = this._projectIdOf(projectOrId);
    const title = String(data.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!title) {
      throw makeError('Заголовок карточки доски не может быть пустым', 400);
    }
    const doc = this._loadDoc(projectOrId);
    const requestedId = data?.id !== undefined ? String(data.id).trim() : '';
    if (requestedId && doc.cards.some((c) => c.id === requestedId)) {
      throw makeError(`Карточка доски с id "${requestedId}" уже существует`, 409);
    }
    let nextId = requestedId || `card-${crypto.randomBytes(4).toString('hex')}`;
    if (!requestedId) {
      while (doc.cards.some((c) => c.id === nextId)) {
        nextId = `card-${crypto.randomBytes(4).toString('hex')}`;
      }
    }
    const nowIso = new Date().toISOString();
    const card = normalizeCard(
      {
        ...data,
        id: nextId,
        projectId: pid,
        title,
        column: data.column || 'backlog',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      pid
    );
    doc.cards.unshift(card);
    if (doc.cards.length > 200) {
      for (let i = doc.cards.length - 1; i >= 0 && doc.cards.length > 200; i -= 1) {
        if (!doc.cards[i]?.pinned) {
          doc.cards.splice(i, 1);
        }
      }
      if (doc.cards.length > 200) {
        doc.cards = doc.cards.slice(0, 200);
      }
    }
    this._saveDoc(projectOrId, doc);
    return card;
  }

  addCardIfUnique(projectOrId, data = {}, { similarityThreshold = 0.55 } = {}) {
    const title = String(data.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!title) return null;
    const doc = this._loadDoc(projectOrId);
    const normTitle = title.toLowerCase();
    const candBody = `${title} ${data.body || ''} ${data.criteria || ''}`;
    const candTokens = tokenizeHypothesis(candBody);

    for (const existing of doc.cards) {
      if (existing.column === 'rejected') continue;
      if (existing.title.toLowerCase().trim() === normTitle) {
        return null;
      }
      if (existing.column === 'done') continue;
      const exBody = `${existing.title} ${existing.body || ''} ${existing.criteria || ''}`;
      if (!hasConflictingNumericAnchors(candBody, exBody) && !hasConflictingPathAnchors(candBody, exBody)) {
        const exTokens = tokenizeHypothesis(exBody);
        if (jaccardSimilarity(candTokens, exTokens) >= similarityThreshold) {
          return null;
        }
      }
    }
    return this.addCard(projectOrId, data);
  }

  findMatchingCard(projectOrId, data = {}, { similarityThreshold = 0.55 } = {}) {
    const doc = this._loadDoc(projectOrId);
    const title = String(data.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const normTitle = title.toLowerCase();
    const candBody = `${title} ${data.body || ''} ${data.criteria || ''}`;
    const candTokens = tokenizeHypothesis(candBody);
    const sessId = String(data?.source?.sessionId || '').trim();

    for (const existing of doc.cards) {
      if (existing.column === 'rejected') continue;
      if (sessId && existing?.source?.sessionId === sessId) {
        return existing;
      }
      if (normTitle && existing.title.toLowerCase().trim() === normTitle) {
        return existing;
      }
      if (existing.column === 'done' || !normTitle) continue;
      const exBody = `${existing.title} ${existing.body || ''} ${existing.criteria || ''}`;
      if (!hasConflictingNumericAnchors(candBody, exBody) && !hasConflictingPathAnchors(candBody, exBody)) {
        const exTokens = tokenizeHypothesis(exBody);
        const sim = jaccardSimilarity(candTokens, exTokens);
        if (sim >= similarityThreshold) {
          return existing;
        }
      }
    }
    return null;
  }

  updateCard(projectOrId, cardId, patch = {}) {
    const id = String(cardId || '').trim();
    const doc = this._loadDoc(projectOrId);
    const idx = doc.cards.findIndex((c) => c.id === id);
    if (idx === -1) throw makeError(`Карточка доски "${id}" не найдена`, 404);
    const cur = doc.cards[idx];

    if (patch.column !== undefined) cur.column = normalizeColumn(patch.column);
    if (patch.title !== undefined) {
      const clean = String(patch.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!clean) throw makeError('Заголовок карточки доски не может быть пустым', 400);
      cur.title = clean;
    }
    if (patch.body !== undefined) cur.body = String(patch.body || '').trim().slice(0, 2000);
    if (patch.criteria !== undefined) cur.criteria = String(patch.criteria || '').trim().slice(0, 800);
    if (patch.priority !== undefined) cur.priority = normalizePriority(patch.priority);
    if (patch.runTypeHint !== undefined) {
      cur.runTypeHint = 'research';
    }
    if (patch.departmentIds !== undefined) {
      cur.departmentIds = Array.isArray(patch.departmentIds)
        ? [...new Set(patch.departmentIds.map((d) => String(d || '').trim()).filter(Boolean))].slice(0, 8)
        : [];
    }
    if (patch.pinned !== undefined) cur.pinned = Boolean(patch.pinned);
    if (patch.execution && typeof patch.execution === 'object') {
      const nextExec = { ...cur.execution };
      if (patch.execution.sessionId !== undefined) nextExec.sessionId = patch.execution.sessionId ? String(patch.execution.sessionId) : null;
      if (patch.execution.status !== undefined) nextExec.status = String(patch.execution.status || 'idle').slice(0, 40);
      if (patch.execution.branchName !== undefined) nextExec.branchName = String(patch.execution.branchName || '').slice(0, 140);
      if (patch.execution.commitHash !== undefined) nextExec.commitHash = String(patch.execution.commitHash || '').slice(0, 80);
      if (patch.execution.winnerNodeId !== undefined) nextExec.winnerNodeId = patch.execution.winnerNodeId ? String(patch.execution.winnerNodeId) : null;
      if (patch.execution.resultSummary !== undefined) nextExec.resultSummary = String(patch.execution.resultSummary || '').slice(0, 1200);
      cur.execution = nextExec;
    }
    if (patch.source && typeof patch.source === 'object') {
      const nextSrc = { ...cur.source };
      if (patch.source.kind !== undefined) nextSrc.kind = String(patch.source.kind || 'manual').slice(0, 40);
      if (patch.source.sessionId !== undefined) nextSrc.sessionId = patch.source.sessionId ? String(patch.source.sessionId) : null;
      if (patch.source.nodeId !== undefined) nextSrc.nodeId = patch.source.nodeId ? String(patch.source.nodeId) : null;
      if (patch.source.authorRole !== undefined) nextSrc.authorRole = String(patch.source.authorRole || 'user').slice(0, 40);
      cur.source = nextSrc;
    }
    cur.updatedAt = new Date().toISOString();
    doc.cards[idx] = cur;
    this._saveDoc(projectOrId, doc);
    return cur;
  }

  deleteCard(projectOrId, cardId) {
    const id = String(cardId || '').trim();
    const doc = this._loadDoc(projectOrId);
    const before = doc.cards.length;
    doc.cards = doc.cards.filter((c) => c.id !== id);
    if (doc.cards.length === before) {
      throw makeError(`Карточка доски "${id}" не найдена`, 404);
    }
    this._saveDoc(projectOrId, doc);
    return { ok: true, deletedId: id };
  }

  markCardLaunched(projectOrId, cardId, { sessionId, branchName = '' } = {}) {
    return this.updateCard(projectOrId, cardId, {
      column: 'in_progress',
      execution: {
        sessionId: sessionId || null,
        status: 'running',
        branchName: String(branchName || ''),
      },
    });
  }

  moveCardToReview(
    projectOrId,
    cardId,
    { sessionId = null, branchName = '', commitHash = '', winnerNodeId = null, resultSummary = '' } = {}
  ) {
    const cur = this.getCard(projectOrId, cardId);
    return this.updateCard(projectOrId, cardId, {
      column: 'review',
      execution: {
        sessionId: sessionId || cur.execution?.sessionId || null,
        status: 'awaiting_review',
        branchName: String(branchName || cur.execution?.branchName || ''),
        commitHash: String(commitHash || cur.execution?.commitHash || ''),
        winnerNodeId: winnerNodeId || cur.execution?.winnerNodeId || null,
        resultSummary: String(resultSummary || cur.execution?.resultSummary || '').slice(0, 1200),
      },
    });
  }

  acceptCard(projectOrId, cardId, { note = '', commitHash = '' } = {}) {
    const cur = this.getCard(projectOrId, cardId);
    return this.updateCard(projectOrId, cardId, {
      column: 'done',
      execution: {
        ...cur.execution,
        status: 'accepted',
        ...(commitHash ? { commitHash: String(commitHash) } : {}),
        ...(note ? { resultSummary: String(note).slice(0, 1200) } : {}),
      },
    });
  }

  rejectCard(projectOrId, cardId, { reason = '' } = {}) {
    const cur = this.getCard(projectOrId, cardId);
    return this.updateCard(projectOrId, cardId, {
      column: 'rejected',
      execution: {
        ...cur.execution,
        status: 'rejected',
        ...(reason ? { resultSummary: String(reason).slice(0, 1200) } : {}),
      },
    });
  }
}
