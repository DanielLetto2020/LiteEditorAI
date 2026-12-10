import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { atomicWriteFileAsync, atomicWriteJsonSync, backupCorruptJsonSync } from './fs-utils.mjs';
import { makeError } from './errors.mjs';
import {
  ALL_EDGE_KINDS,
  SESSION_RUN_TYPES,
  normalizeTargetFiles,
} from './lab-profiles.mjs';

export const LAB_NODE_STATUSES = new Set(['root', 'queued', 'running', 'promising', 'winner', 'dead']);
export const LAB_STATUSES = new Set(['idle', 'running', 'paused', 'concluded', 'error']);
export const FATAL_AUTH_GEO_RE =
  /eligibility\s+check\s+failed|not\s+eligible|not\s+(?:currently\s+)?available\s+in\s+your\s+location|geo[- ]?block|region\s+not\s+supported|unauthorized|authentication\s+(?:failed|required)|invalid[_\s-]?grant|login\s+required|account\s+(?:suspended|disabled|banned)/i;

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function hasOwnRecord(map, key) {
  return Boolean(map && key && !FORBIDDEN_RECORD_KEYS.has(key) && Object.prototype.hasOwnProperty.call(map, key));
}

const fileSaveChains = new Map();

function enqueueFileSave(file, taskFn) {
  const key = path.resolve(String(file || 'labs.json'));
  const prev = fileSaveChains.get(key) || Promise.resolve();
  const next = prev.then(() => taskFn());
  // Keep chain healthy across isolated I/O errors so later writes are never blocked.
  fileSaveChains.set(key, next.catch(() => {}));
  return next;
}

export function sanitizeLabSlug(rawName = 'lab') {
  const cleaned = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.\.+/g, '.')
    .slice(0, 48);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${cleaned || 'experiment'}-${suffix}`;
}

export function normalizeLabMetrics(rawMetrics) {
  if (!Array.isArray(rawMetrics)) return [];
  return rawMetrics
    .map((m) => {
      if (m && typeof m === 'object') {
        const label = String(m.label || m.name || '').trim().slice(0, 40);
        const value = String(m.value ?? '').trim().slice(0, 80);
        return label && value ? { label, value } : null;
      }
      return null;
    })
    .filter(Boolean)
    .slice(0, 8);
}

function emptySummary() {
  return {
    updatedAt: new Date().toISOString(),
    cycleNumber: 0,
    isFinal: false,
    executive: '',
    leaders: [],
    comparison: [],
    deadEnds: [],
    nextSuggestions: [],
    markdown: '',
  };
}

export function emptyHealthStats() {
  return {
    totalRetries: 0,
    devTimeouts: 0,
    salvagePasses: 0,
    salvageFails: 0,
    cycleErrors: 0,
    completedCycleDurationsCount: 0,
    lastCycleDurationMs: 0,
    avgCycleDurationMs: 0,
    lastCycleAt: '',
    totalGpuComputeMs: 0,
    totalGpuQueueWaitMs: 0,
    totalLlmWaitMs: 0,
    gpuComputeSharePct: 0,
    baselineCacheHits: 0,
    phaseAEarlyCutoffs: 0,
    phaseBConfirmRuns: 0,
    fastPathReviews: 0,
    fullCouncilReviews: 0,
    fastPathReviewPct: 0,
    webScoutSkipped: 0,
    stoppingRulePruned: 0,
    watchdogExtensions: 0,
    watchdogHangKills: 0,
  };
}

export function emptyTelemetryTotals() {
  return {
    totalTokens: 0,
    totalDurationMs: 0,
    agentCalls: 0,
    neonCalls: 0,
    timeoutRuns: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
  };
}

export class LabStore {
  constructor(dataDir = null, opts = {}) {
    this.customDataDir = dataDir;
    this.storageFile = opts?.storageFile || 'auto';
    this._writeFileAsync = typeof opts?.writeFileAsync === 'function' ? opts.writeFileAsync : atomicWriteFileAsync;
    this._saveTimer = null;
    this._dirty = false;
    this._writeSeq = 0;
    this._saveChain = Promise.resolve();
    this.state = this._load();
  }

  get dataDir() {
    return this.customDataDir || '';
  }

  _filePath() {
    const dir = this.customDataDir || loadConfig().dataDir;
    if (this.storageFile === 'sessions.json') {
      return path.join(dir, 'sessions.json');
    }
    if (this.storageFile === 'labs.json') {
      return path.join(dir, 'labs.json');
    }
    const sessionsFile = path.join(dir, 'sessions.json');
    const labsFile = path.join(dir, 'labs.json');
    if (fs.existsSync(labsFile) && !fs.existsSync(sessionsFile)) {
      return labsFile;
    }
    return sessionsFile;
  }

  _isCompactFile(file = this._filePath()) {
    return path.basename(String(file || '')) === 'sessions.json';
  }

  _serializeState(file = this._filePath()) {
    const useSessionsKey = this._isCompactFile(file);
    const payload = useSessionsKey
      ? { version: 2, sessions: this.state.labs }
      : { version: 1, labs: this.state.labs };
    return { payload, compact: useSessionsKey };
  }

  _load() {
    const file = this._filePath();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const rawMap =
        parsed && typeof parsed === 'object'
          ? (parsed.sessions && typeof parsed.sessions === 'object'
              ? parsed.sessions
              : parsed.labs && typeof parsed.labs === 'object'
                ? parsed.labs
                : null)
          : null;
      if (rawMap) {
        let dirty = false;
        const cleanMap = {};
        for (const [key, lab] of Object.entries(rawMap)) {
          if (!lab || typeof lab !== 'object') continue;
          const labId = String(lab.id || key).trim();
          if (!labId || FORBIDDEN_RECORD_KEYS.has(key) || FORBIDDEN_RECORD_KEYS.has(labId)) {
            dirty = true;
            continue;
          }
          cleanMap[labId] = lab;
          if (!SESSION_RUN_TYPES.has(lab.runType)) {
            lab.runType = 'research';
            dirty = true;
          }
          if (lab.devConfig !== null) {
            lab.devConfig = null;
            dirty = true;
          }
          if (lab.devFlowVersion !== undefined || lab.devFlow !== undefined) {
            delete lab.devFlowVersion;
            delete lab.devFlow;
            dirty = true;
          }
          if (lab.sourceCardId === undefined) lab.sourceCardId = '';
          if (lab.readyToMerge) {
            lab.readyToMerge = false;
            dirty = true;
          } else if (lab.readyToMerge === undefined) {
            lab.readyToMerge = false;
          }
          if (lab.autoBoardCardsCount === undefined) lab.autoBoardCardsCount = 0;
          if (!Array.isArray(lab.feed)) {
            lab.feed = [];
            dirty = true;
          }
          if (!Array.isArray(lab.edges)) {
            lab.edges = [];
            dirty = true;
          }
          if (!['single', 'multi'].includes(lab.goalMode)) {
            lab.goalMode = lab.contextMode === 'self' ? 'multi' : 'single';
            dirty = true;
          }
          if (!lab.healthStats || typeof lab.healthStats !== 'object') {
            lab.healthStats = emptyHealthStats();
            dirty = true;
          } else {
            lab.healthStats = { ...emptyHealthStats(), ...lab.healthStats };
          }
          if (lab.baselineRegistry !== undefined && (!lab.baselineRegistry || typeof lab.baselineRegistry !== 'object')) {
            lab.baselineRegistry = null;
            dirty = true;
          } else if (lab.baselineRegistry === undefined) {
            lab.baselineRegistry = null;
          }
          if (lab.verifiedSources !== undefined && (!lab.verifiedSources || typeof lab.verifiedSources !== 'object')) {
            lab.verifiedSources = null;
            dirty = true;
          } else if (lab.verifiedSources === undefined) {
            lab.verifiedSources = null;
          }
          if (!lab.telemetryTotals || typeof lab.telemetryTotals !== 'object') {
            let totalTokens = 0;
            let totalDurationMs = 0;
            let agentCalls = 0;
            let neonCalls = 0;
            for (const f of lab.feed || []) {
              const tok = Number(f?.tokens || 0);
              const dur = Number(f?.durationMs || 0);
              if (tok > 0) totalTokens += tok;
              if (dur > 0) totalDurationMs += dur;
              if (tok > 0 || dur > 0) agentCalls += 1;
              if (f?.role === 'lead') neonCalls += 1;
            }
            lab.telemetryTotals = { totalTokens, totalDurationMs, agentCalls, neonCalls, timeoutRuns: 0 };
            dirty = true;
          } else {
            lab.telemetryTotals = { ...emptyTelemetryTotals(), ...lab.telemetryTotals };
          }
          if (lab.concurrency !== 1) {
            lab.concurrency = 1;
            dirty = true;
          }
          if (!Array.isArray(lab.nodes)) lab.nodes = [];
          let recoveredAuthGeoNodes = 0;
          const recoveredTitles = new Set();
          if (Array.isArray(lab.nodes)) {
            for (const n of lab.nodes) {
              if (!n || typeof n !== 'object') continue;
              if (n.status === 'running') {
                n.status = 'queued';
                n.errorRetries = 0;
                n.deadReason = '';
                dirty = true;
              } else if (
                n.status === 'dead' &&
                FATAL_AUTH_GEO_RE.test(`${n.deadReason || ''}\n${n.verdict || ''}`)
              ) {
                n.status = 'queued';
                n.errorRetries = 0;
                n.deadReason = '';
                if (FATAL_AUTH_GEO_RE.test(String(n.verdict || ''))) n.verdict = '';
                recoveredAuthGeoNodes += 1;
                if (n.title) recoveredTitles.add(n.title);
                dirty = true;
              } else if (n.status === 'queued' && Number(n.errorRetries || 0) > 0) {
                n.errorRetries = 0;
                n.deadReason = '';
                dirty = true;
              }
              if (n.id !== 'n-root' && Number(n.depth) !== 0 && n.edgeKind && !ALL_EDGE_KINDS.has(n.edgeKind)) {
                n.edgeKind = 'branch';
                dirty = true;
              }
            }
          }
          const hasFatalAuthGeoError = FATAL_AUTH_GEO_RE.test(String(lab.lastError || ''));
          if (lab.status === 'running' || (lab.status === 'error' && (hasFatalAuthGeoError || recoveredAuthGeoNodes > 0))) {
            lab.status = 'paused';
            lab.activeNodeId = null;
            lab.activeNodeIds = [];
            if (hasFatalAuthGeoError || recoveredAuthGeoNodes > 0) {
              lab.lastError = '';
            }
            dirty = true;
          }
          if (recoveredAuthGeoNodes > 0 && lab.summary && Array.isArray(lab.summary.deadEnds)) {
            lab.summary.deadEnds = lab.summary.deadEnds.filter(
              (d) => !recoveredTitles.has(d?.title) && !FATAL_AUTH_GEO_RE.test(String(d?.reason || ''))
            );
          }
        }
        const loaded = { version: 1, labs: cleanMap };
        if (dirty) {
          this.state = loaded;
          try {
            this._save();
          } catch {
            // ignore save errors during recovery
          }
        }
        return loaded;
      }
    } catch {
      if (fs.existsSync(file)) {
        backupCorruptJsonSync(file);
      }
    }
    return { version: 1, labs: {} };
  }

  cancelPendingSaves() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._dirty = false;
    this._writeSeq += 1;
  }

  reloadFromDisk() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._dirty = false;
    this._writeSeq += 1;
    this.state = this._load();
    return this.state;
  }

  _save() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._dirty = false;
    const syncSeq = ++this._writeSeq;
    const file = this._filePath();
    const { payload, compact } = this._serializeState(file);
    atomicWriteJsonSync(file, payload, { trailingNewline: true, compact });
    this._lastCommittedSeq = syncSeq;
  }

  scheduleSave(delayMs = 120, attempt = 0) {
    this._dirty = true;
    const targetSeq = ++this._writeSeq;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      if (!this._dirty) return;
      this._dirty = false;
      const writeSeq = this._writeSeq || targetSeq;
      const file = this._filePath();
      const { payload, compact } = this._serializeState(file);
      const snapshot = (compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)) + '\n';
      const op = enqueueFileSave(file, async () => {
        return await this._writeFileAsync(file, snapshot, {
          shouldCommit: () => this._writeSeq === writeSeq,
        });
      });
      this._saveChain = op
        .then((committed) => {
          if (committed !== false) {
            this._lastCommittedSeq = Math.max(Number(this._lastCommittedSeq || 0), writeSeq);
          } else if (this._dirty && !this._saveTimer) {
            this.scheduleSave(30);
          }
        })
        .catch(() => {
          if (this._writeSeq === writeSeq && attempt < 3) {
            this._dirty = true;
            if (!this._saveTimer) {
              this.scheduleSave(250 * (attempt + 1), attempt + 1);
            }
          }
        });
    }, Math.max(10, Number(delayMs) || 120));
    this._saveTimer.unref?.();
  }

  flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._dirty || this._writeSeq > Number(this._lastCommittedSeq || 0)) {
      this._save();
    }
  }

  async flushAsync() {
    while (this._dirty || this._saveTimer) {
      if (this._saveTimer) {
        clearTimeout(this._saveTimer);
        this._saveTimer = null;
      }
      if (!this._dirty) break;
      this._dirty = false;
      const writeSeq = ++this._writeSeq;
      const file = this._filePath();
      const { payload, compact } = this._serializeState(file);
      const snapshot = (compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)) + '\n';
      const op = enqueueFileSave(file, async () => {
        return await this._writeFileAsync(file, snapshot, {
          shouldCommit: () => this._writeSeq === writeSeq,
        });
      });
      this._saveChain = op.then((committed) => {
        if (committed !== false) {
          this._lastCommittedSeq = Math.max(Number(this._lastCommittedSeq || 0), writeSeq);
        }
      });
      await this._saveChain.catch(() => {});
    }
    if (this._saveChain) {
      await this._saveChain.catch(() => {});
    }
  }

  _matchesProjectFilter(lab, projectId) {
    if (!projectId) return true;
    if (projectId === 'quorum-incubator') {
      return lab.projectId === 'quorum-incubator' || lab.contextMode === 'incubator' || (!lab.projectId && lab.contextMode === 'sandbox');
    }
    return lab.projectId === projectId;
  }

  listFullLabs({ projectId = '', contextMode = '' } = {}) {
    return Object.values(this.state.labs)
      .filter((lab) => {
        if (!this._matchesProjectFilter(lab, projectId)) return false;
        if (contextMode && lab.contextMode !== contextMode) return false;
        return true;
      })
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  listLabs({ projectId = '', contextMode = '', runType = '' } = {}) {
    const all = Object.values(this.state.labs);
    return all
      .filter((lab) => {
        if (!this._matchesProjectFilter(lab, projectId)) return false;
        if (contextMode) {
          if (contextMode === 'incubator') {
            if (lab.contextMode !== 'incubator' && lab.projectId !== 'quorum-incubator') return false;
          } else if (contextMode === 'self') {
            if (lab.contextMode !== 'self' && lab.projectId !== 'quorum-self') return false;
          } else if (lab.contextMode !== contextMode) {
            return false;
          }
        }
        if (runType && runType !== 'research') return false;
        return true;
      })
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .map((lab) => this.summarizeLab(lab));
  }

  summarizeLab(lab) {
    const nodes = Array.isArray(lab.nodes) ? lab.nodes : [];
    const counts = { total: nodes.length, queued: 0, running: 0, promising: 0, winner: 0, dead: 0 };
    for (const n of nodes) {
      if (n.status && Object.prototype.hasOwnProperty.call(counts, n.status)) {
        counts[n.status] += 1;
      }
    }
    const winnerNode = nodes.find((n) => n.status === 'winner') || null;
    return {
      id: lab.id,
      slug: lab.slug,
      title: lab.title,
      goal: lab.goal,
      criteria: lab.criteria || '',
      runType: 'research',
      sourceCardId: lab.sourceCardId || '',
      readyToMerge: false,
      devConfig: null,
      contextMode: lab.contextMode,
      goalMode: lab.goalMode || 'single',
      departmentId: lab.departmentId || '',
      departmentIds: Array.isArray(lab.departmentIds) && lab.departmentIds.length ? [...lab.departmentIds] : lab.departmentId ? [lab.departmentId] : [],
      projectId: lab.projectId || '',
      projectName: lab.projectName || '',
      worktreePath: lab.worktreePath || '',
      branchName: lab.branchName || '',
      codeEnabled: Boolean(lab.codeEnabled),
      webResearchEnabled: Boolean(lab.webResearchEnabled),
      cyclesPerBatch: Number(lab.cyclesPerBatch || 5),
      concurrency: 1,
      computeProfile: ['auto', 'gpu', 'cpu'].includes(lab.computeProfile) ? lab.computeProfile : 'auto',
      completedCycles: Number(lab.completedCycles || 0),
      targetCycles: Number(lab.targetCycles || 0),
      status: lab.status || 'idle',
      activeNodeId: lab.activeNodeId || null,
      activeNodeIds: Array.isArray(lab.activeNodeIds)
        ? [...lab.activeNodeIds]
        : lab.activeNodeId
          ? [lab.activeNodeId]
          : [],
      winnerTitle: winnerNode ? winnerNode.title : '',
      counts,
      feedCount: Array.isArray(lab.feed) ? lab.feed.length : 0,
      envProfile: lab.envProfile || null,
      metricSchema: Array.isArray(lab.metricSchema) ? lab.metricSchema : [],
      baselineMetrics: lab.baselineMetrics || null,
      baselineRegistryCount: Object.keys(lab.baselineRegistry?.entries || {}).length,
      memory: lab.memory || null,
      adoptedFrom: lab.adoptedFrom || null,
      healthStats: { ...emptyHealthStats(), ...(lab.healthStats || {}) },
      telemetryTotals: { ...emptyTelemetryTotals(), ...(lab.telemetryTotals || {}) },
      createdAt: lab.createdAt,
      updatedAt: lab.updatedAt,
    };
  }

  getLab(labId) {
    const id = String(labId || '').trim();
    const lab = hasOwnRecord(this.state.labs, id) ? this.state.labs[id] : null;
    if (!lab) {
      throw makeError(`Лаборатория "${id}" не найдена`, 404);
    }
    return lab;
  }

  createLab({
    title,
    goal,
    criteria = '',
    sourceCardId = '',
    contextMode = 'sandbox',
    goalMode = '',
    departmentId = '',
    departmentIds = [],
    projectId = '',
    projectName = '',
    repoPath = '',
    worktreePath = '',
    branchName = '',
    slug = '',
    codeEnabled = true,
    webResearchEnabled = true,
    cyclesPerBatch = 5,
    concurrency = 1,
    computeProfile = 'auto',
    maxDepth = 5,
    maxNodes = 40,
  } = {}) {
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) {
      throw makeError('Не указана исследовательская цель (goal)', 400);
    }
    const cleanTitle =
      String(title || '').replace(/\s+/g, ' ').trim().slice(0, 90) ||
      cleanGoal.replace(/\s+/g, ' ').slice(0, 64);

    const now = new Date().toISOString();
    const id = `lab-${crypto.randomBytes(4).toString('hex')}`;
    const rootNode = {
      id: 'n-root',
      parentIds: [],
      depth: 0,
      title: cleanTitle,
      hypothesis: cleanGoal,
      criteria: String(criteria || '').trim(),
      authorRole: 'user',
      authorName: 'Вы',
      status: 'root',
      deadReason: '',
      priority: 'normal',
      pinnedByUser: false,
      verdict: '',
      metrics: [],
      qaCritique: '',
      files: [],
      execLog: '',
      errorRetries: 0,
      webBrief: '',
      targetFiles: [],
      commitSha: '',
      branchName: '',
      diffStat: null,
      verifyReport: null,
      discussion: [],
      createdAt: now,
      updatedAt: now,
    };

    const mergedDeptIds = [
      ...new Set([...(Array.isArray(departmentIds) ? departmentIds : []), departmentId].map((s) => String(s || '').trim()).filter(Boolean)),
    ].slice(0, 8);
    const primaryDeptId = mergedDeptIds[0] || '';

    const lab = {
      id,
      slug: slug || sanitizeLabSlug(cleanTitle),
      title: cleanTitle,
      goal: cleanGoal,
      criteria: String(criteria || '').trim().slice(0, 800),
      runType: 'research',
      devConfig: null,
      sourceCardId: String(sourceCardId || '').trim(),
      readyToMerge: false,
      autoBoardCardsCount: 0,
      contextMode:
        ['sandbox', 'project', 'incubator'].includes(contextMode) || (contextMode === 'self' && projectId === 'quorum-self')
          ? contextMode
          : 'sandbox',
      goalMode: ['single', 'multi'].includes(goalMode) ? goalMode : contextMode === 'self' ? 'multi' : 'single',
      departmentId: primaryDeptId,
      departmentIds: mergedDeptIds,
      departmentHistory: primaryDeptId ? [{ departmentId: primaryDeptId, changedAt: now }] : [],
      projectId: String(projectId || ''),
      projectName: String(projectName || ''),
      repoPath: String(repoPath || ''),
      worktreePath: String(worktreePath || ''),
      branchName: String(branchName || ''),
      codeEnabled: Boolean(codeEnabled),
      webResearchEnabled: Boolean(webResearchEnabled),
      cyclesPerBatch: Math.max(1, Math.min(150, Number(cyclesPerBatch) || 5)),
      concurrency: 1,
      computeProfile: ['auto', 'gpu', 'cpu'].includes(computeProfile) ? computeProfile : 'auto',
      envProfile: null,
      metricSchema: [],
      baselineMetrics: null,
      baselineRegistry: null,
      verifiedSources: null,
      memory: null,
      maxDepth: Math.max(2, Math.min(12, Number(maxDepth) || 5)),
      maxNodes: Math.max(6, Math.min(240, Number(maxNodes) || 40)),
      status: 'idle',
      completedCycles: 0,
      targetCycles: 0,
      activeNodeId: null,
      activeNodeIds: [],
      lastError: '',
      healthStats: emptyHealthStats(),
      telemetryTotals: emptyTelemetryTotals(),
      userDirectives: [],
      feed: [],
      nodes: [rootNode],
      edges: [],
      summary: emptySummary(),
      createdAt: now,
      updatedAt: now,
    };

    this.state.labs[id] = lab;
    this._save();
    return lab;
  }

  addNode(
    labId,
    {
      parentId = '',
      parentIds,
      title,
      hypothesis = '',
      authorRole = 'lead',
      authorName = 'Тимлид Neon',
      priority = 'normal',
      pinnedByUser = false,
      edgeKind = 'branch',
      targetFiles = [],
      commitSha = '',
      branchName = '',
    } = {}
  ) {
    const lab = this.getLab(labId);
    const maxNodes = Number(lab.maxNodes || 40);
    if (lab.nodes.length >= maxNodes) {
      throw makeError(`Достигнут лимит узлов лаборатории (${maxNodes})`, 400);
    }

    const rawParents = parentIds !== undefined
      ? (Array.isArray(parentIds) ? parentIds : [parentIds])
      : (parentId ? [parentId] : ['n-root']);
    const cleanParents = [...new Set(rawParents.filter(Boolean))];
    if (cleanParents.length === 0) cleanParents.push('n-root');

    const parentNodes = cleanParents.map((pid) => {
      const p = lab.nodes.find((n) => n.id === pid);
      if (!p) throw makeError(`Родительский узел "${pid}" не найден`, 404);
      if (p.status === 'dead') {
        throw makeError(`Нельзя развивать закрытую (мёртвую) ветку "${p.title}"`, 400);
      }
      return p;
    });

    const depth = Math.max(...parentNodes.map((p) => Number(p.depth || 0))) + 1;
    const maxDepth = Number(lab.maxDepth || 5);
    if (depth > maxDepth) {
      throw makeError(`Достигнута максимальная глубина дерева (${maxDepth})`, 400);
    }

    const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 96);
    if (!cleanTitle) {
      throw makeError('Название узла-гипотезы не может быть пустым', 400);
    }

    const now = new Date().toISOString();
    const idx = lab.nodes.length;
    const node = {
      id: `n-${idx}-${crypto.randomBytes(2).toString('hex')}`,
      parentIds: cleanParents,
      depth,
      title: cleanTitle,
      hypothesis: String(hypothesis || cleanTitle).trim().slice(0, 2000),
      authorRole: String(authorRole || 'lead'),
      authorName: String(authorName || 'Команда'),
      status: 'queued',
      deadReason: '',
      priority: priority === 'high' ? 'high' : 'normal',
      pinnedByUser: Boolean(pinnedByUser),
      verdict: '',
      metrics: [],
      qaCritique: '',
      files: [],
      execLog: '',
      errorRetries: 0,
      webBrief: '',
      targetFiles: normalizeTargetFiles(targetFiles),
      commitSha: String(commitSha || '').trim(),
      branchName: String(branchName || '').trim(),
      diffStat: null,
      verifyReport: null,
      discussion: [],
      createdAt: now,
      updatedAt: now,
    };

    const resolvedKind =
      cleanParents.length > 1
        ? 'hybrid'
        : ALL_EDGE_KINDS.has(edgeKind)
          ? edgeKind
          : 'branch';
    node.edgeKind = resolvedKind;
    lab.nodes.push(node);
    for (const pid of cleanParents) {
      lab.edges.push({ from: pid, to: node.id, kind: resolvedKind });
    }
    lab.updatedAt = now;
    this._save();
    return node;
  }

  updateNode(labId, nodeId, patch = {}) {
    const lab = this.getLab(labId);
    const node = lab.nodes.find((n) => n.id === nodeId);
    if (!node) throw makeError(`Узел "${nodeId}" не найден`, 404);

    if (patch.status !== undefined) {
      if (!LAB_NODE_STATUSES.has(patch.status)) {
        throw makeError(`Недопустимый статус узла: ${patch.status}`, 400);
      }
      if (node.id === 'n-root' && patch.status !== 'root') {
        throw makeError('Нельзя изменить статус корневого узла', 400);
      }
      const isExclusive =
        patch.exclusiveWinner !== undefined ? Boolean(patch.exclusiveWinner) : lab.goalMode !== 'multi';
      if (patch.status === 'winner' && isExclusive) {
        for (const other of lab.nodes) {
          if (other.id !== node.id && other.status === 'winner') {
            other.status = 'promising';
          }
        }
      }
      node.status = patch.status;
      if (patch.status === 'queued') {
        if (patch.errorRetries === undefined) node.errorRetries = 0;
        if (patch.deadReason === undefined) node.deadReason = '';
      }
    }

    if (patch.deadReason !== undefined) {
      node.deadReason = String(patch.deadReason || '').trim().slice(0, 320);
    }
    if (patch.priority !== undefined) {
      node.priority = patch.priority === 'high' ? 'high' : 'normal';
    }
    if (patch.pinnedByUser !== undefined) {
      node.pinnedByUser = Boolean(patch.pinnedByUser);
    }
    if (patch.title !== undefined) {
      const nextTitle = String(patch.title || '').replace(/\s+/g, ' ').trim().slice(0, 96);
      if (nextTitle) node.title = nextTitle;
    }
    if (patch.verdict !== undefined) {
      node.verdict = String(patch.verdict || '').trim().slice(0, 2000);
    }
    if (patch.hypothesis !== undefined) {
      const nextHyp = String(patch.hypothesis || '').trim().slice(0, 4000);
      if (nextHyp) node.hypothesis = nextHyp;
    }
    if (patch.metrics !== undefined) {
      node.metrics = normalizeLabMetrics(patch.metrics);
    }
    if (patch.verifiedMetrics !== undefined) {
      node.verifiedMetrics = patch.verifiedMetrics && typeof patch.verifiedMetrics === 'object' ? patch.verifiedMetrics : null;
      node.metricsVerified = Boolean(node.verifiedMetrics?.verified);
    }
    if (patch.supersededBy !== undefined) {
      node.supersededBy = String(patch.supersededBy || '').trim() || null;
    }
    if (patch.qaCritique !== undefined) {
      node.qaCritique = String(patch.qaCritique || '').trim().slice(0, 2000);
    }
    if (patch.files !== undefined && Array.isArray(patch.files)) {
      node.files = patch.files.map((f) => String(f || '').trim()).filter(Boolean).slice(0, 40);
    }
    if (patch.execLog !== undefined) {
      node.execLog = String(patch.execLog || '').slice(0, 8000);
    }
    if (patch.errorRetries !== undefined) {
      node.errorRetries = Math.max(0, Number(patch.errorRetries) || 0);
    }
    if (patch.webBrief !== undefined) {
      node.webBrief = String(patch.webBrief || '').trim().slice(0, 1600);
    }
    if (patch.edgeKind !== undefined && ALL_EDGE_KINDS.has(patch.edgeKind)) {
      node.edgeKind = patch.edgeKind;
    }
    if (patch.targetFiles !== undefined) {
      node.targetFiles = normalizeTargetFiles(patch.targetFiles);
    }
    if (patch.commitSha !== undefined) {
      node.commitSha = String(patch.commitSha || '').trim();
    }
    if (patch.branchName !== undefined) {
      node.branchName = String(patch.branchName || '').trim();
    }
    if (patch.diffStat !== undefined) {
      node.diffStat = patch.diffStat && typeof patch.diffStat === 'object' ? patch.diffStat : null;
    }
    if (patch.verifyReport !== undefined) {
      node.verifyReport = patch.verifyReport && typeof patch.verifyReport === 'object' ? patch.verifyReport : null;
    }
    if (patch.funnelPhase !== undefined) {
      node.funnelPhase = String(patch.funnelPhase || '').trim().slice(0, 32);
    }
    if (patch.phaseBCompleted !== undefined) {
      node.phaseBCompleted = Boolean(patch.phaseBCompleted);
    }
    if (patch.fastPathReview !== undefined) {
      node.fastPathReview = Boolean(patch.fastPathReview);
    }
    if (patch.appendDiscussion && typeof patch.appendDiscussion === 'object') {
      const entry = {
        role: String(patch.appendDiscussion.role || 'lead'),
        name: String(patch.appendDiscussion.name || 'Команда'),
        text: String(patch.appendDiscussion.text || '').trim().slice(0, 4000),
        at: new Date().toISOString(),
      };
      if (entry.text) node.discussion.push(entry);
    }
    if (patch.userNote) {
      const note = String(patch.userNote).trim().slice(0, 1200);
      if (note) {
        node.discussion.push({ role: 'user', name: 'Вы', text: note, at: new Date().toISOString() });
      }
    }
    if (node.discussion.length > 30) {
      node.discussion = node.discussion.slice(-30);
    }

    const now = new Date().toISOString();
    node.updatedAt = now;
    lab.updatedAt = now;
    this._save();
    return node;
  }

  updateLab(labId, patch = {}) {
    const lab = this.getLab(labId);
    if (patch.status !== undefined) {
      if (!LAB_STATUSES.has(patch.status)) {
        throw makeError(`Недопустимый статус лаборатории: ${patch.status}`, 400);
      }
      lab.status = patch.status;
    }
    if (patch.completedCycles !== undefined) lab.completedCycles = Math.max(0, Number(patch.completedCycles) || 0);
    if (patch.targetCycles !== undefined) lab.targetCycles = Math.max(0, Number(patch.targetCycles) || 0);
    if (Array.isArray(patch.activeNodeIds)) {
      const cleanIds = [...new Set(patch.activeNodeIds.map((id) => String(id || '').trim()).filter(Boolean))];
      lab.activeNodeIds = cleanIds;
      lab.activeNodeId = cleanIds[0] ?? null;
    } else if (patch.activeNodeId !== undefined) {
      lab.activeNodeId = patch.activeNodeId || null;
      lab.activeNodeIds = lab.activeNodeId ? [lab.activeNodeId] : [];
    }
    if (patch.lastError !== undefined) lab.lastError = String(patch.lastError || '');
    if (patch.title !== undefined) {
      const nextTitle = String(patch.title || '').trim().slice(0, 120);
      if (nextTitle) lab.title = nextTitle;
    }
    if (patch.goal !== undefined) {
      const nextGoal = String(patch.goal || '').trim().slice(0, 4000);
      if (nextGoal) lab.goal = nextGoal;
    }
    if (patch.criteria !== undefined) {
      lab.criteria = String(patch.criteria || '').trim().slice(0, 2000);
    }
    if (['auto', 'gpu', 'cpu'].includes(patch.computeProfile)) {
      lab.computeProfile = patch.computeProfile;
    }
    if (patch.goalMode !== undefined && ['single', 'multi'].includes(patch.goalMode)) {
      lab.goalMode = patch.goalMode;
    }
    if (patch.cyclesPerBatch !== undefined) {
      lab.cyclesPerBatch = Math.max(1, Math.min(300, Number(patch.cyclesPerBatch) || 5));
    }
    if (patch.concurrency !== undefined) {
      lab.concurrency = 1;
    }
    if (patch.maxNodes !== undefined) {
      lab.maxNodes = Math.max(10, Math.min(1000, Number(patch.maxNodes) || 40));
    }
    if (patch.maxDepth !== undefined) {
      lab.maxDepth = Math.max(2, Math.min(40, Number(patch.maxDepth) || 5));
    }
    if (patch.devSoftCapMax !== undefined) {
      lab.devSoftCapMax = Math.max(0, Math.min(300, Number(patch.devSoftCapMax) || 0));
    }
    if (patch.devTimeoutMs !== undefined) {
      lab.devTimeoutMs = Math.max(0, Math.min(86400000, Number(patch.devTimeoutMs) || 0));
    }
    if (patch.salvageTimeoutMs !== undefined) {
      lab.salvageTimeoutMs = Math.max(0, Math.min(3600000, Number(patch.salvageTimeoutMs) || 0));
    }
    if (patch.envProfile !== undefined) {
      lab.envProfile = patch.envProfile && typeof patch.envProfile === 'object' ? patch.envProfile : null;
    }
    if (Array.isArray(patch.metricSchema)) {
      lab.metricSchema = patch.metricSchema.slice(0, 8);
    }
    if (patch.baselineMetrics !== undefined) {
      lab.baselineMetrics = patch.baselineMetrics && typeof patch.baselineMetrics === 'object' ? patch.baselineMetrics : null;
    }
    if (patch.baselineRegistry !== undefined) {
      lab.baselineRegistry = patch.baselineRegistry && typeof patch.baselineRegistry === 'object' ? patch.baselineRegistry : null;
    }
    if (patch.verifiedSources !== undefined) {
      lab.verifiedSources = patch.verifiedSources && typeof patch.verifiedSources === 'object' ? patch.verifiedSources : null;
    }
    if (patch.memory !== undefined) {
      lab.memory = patch.memory && typeof patch.memory === 'object' ? patch.memory : null;
    }
    if (patch.healthStats !== undefined && patch.healthStats && typeof patch.healthStats === 'object') {
      lab.healthStats = { ...emptyHealthStats(), ...(lab.healthStats || {}), ...patch.healthStats };
    }
    if (Array.isArray(patch.departmentIds)) {
      const nextIds = [...new Set(patch.departmentIds.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 8);
      const nextPrimary = nextIds[0] || '';
      const prevIds = Array.isArray(lab.departmentIds) ? lab.departmentIds : lab.departmentId ? [lab.departmentId] : [];
      if (nextIds.join(',') !== prevIds.join(',')) {
        lab.departmentIds = nextIds;
        lab.departmentId = nextPrimary;
        const hist = Array.isArray(lab.departmentHistory) ? lab.departmentHistory : [];
        hist.push({ departmentId: nextPrimary, departmentIds: nextIds, changedAt: new Date().toISOString() });
        lab.departmentHistory = hist.slice(-20);
      }
    } else if (patch.departmentId !== undefined) {
      const nextDept = String(patch.departmentId || '');
      if (nextDept !== (lab.departmentId || '')) {
        lab.departmentId = nextDept;
        lab.departmentIds = nextDept ? [nextDept] : [];
        const hist = Array.isArray(lab.departmentHistory) ? lab.departmentHistory : [];
        hist.push({ departmentId: nextDept, changedAt: new Date().toISOString() });
        lab.departmentHistory = hist.slice(-20);
      }
    }
    if (patch.summary !== undefined && patch.summary && typeof patch.summary === 'object') {
      lab.summary = {
        ...emptySummary(),
        ...lab.summary,
        ...patch.summary,
        updatedAt: new Date().toISOString(),
      };
    }
    if (patch.budget !== undefined) {
      lab.budget = patch.budget && typeof patch.budget === 'object' ? { ...patch.budget } : null;
    }
    if (patch.sourceCardId !== undefined) {
      lab.sourceCardId = String(patch.sourceCardId || '').trim();
    }
    if (patch.autoBoardCardsCount !== undefined) {
      lab.autoBoardCardsCount = Math.max(0, Number(patch.autoBoardCardsCount) || 0);
    }
    if (Array.isArray(patch.exports)) {
      lab.exports = patch.exports.slice(-40);
    }
    lab.updatedAt = new Date().toISOString();
    this._save();
    return lab;
  }

  rebindLab(labId, patch = {}) {
    const lab = this.getLab(labId);
    const fields = ['projectId', 'projectName', 'contextMode', 'repoPath', 'worktreePath', 'branchName', 'slug'];
    for (const key of fields) {
      if (patch[key] !== undefined) {
        lab[key] = String(patch[key] ?? '');
      }
    }
    if (patch.title !== undefined && String(patch.title || '').trim()) {
      lab.title = String(patch.title).replace(/\s+/g, ' ').trim().slice(0, 90);
    }
    if (patch.envProfile !== undefined) {
      lab.envProfile = patch.envProfile && typeof patch.envProfile === 'object' ? patch.envProfile : null;
    }
    if (patch.adoptedFrom !== undefined) {
      lab.adoptedFrom = patch.adoptedFrom && typeof patch.adoptedFrom === 'object' ? patch.adoptedFrom : null;
    }
    lab.updatedAt = new Date().toISOString();
    this._save();
    return lab;
  }

  cloneLab(sourceLabId, overrides = {}) {
    const src = this.getLab(sourceLabId);
    const copy = JSON.parse(JSON.stringify(src));
    const now = new Date().toISOString();
    const id = `lab-${crypto.randomBytes(4).toString('hex')}`;
    copy.id = id;
    if (overrides.slug !== undefined) copy.slug = String(overrides.slug || '');
    if (overrides.title !== undefined && String(overrides.title || '').trim()) {
      copy.title = String(overrides.title).replace(/\s+/g, ' ').trim().slice(0, 90);
    }
    for (const key of ['projectId', 'projectName', 'contextMode', 'repoPath', 'worktreePath', 'branchName']) {
      if (overrides[key] !== undefined) {
        copy[key] = String(overrides[key] ?? '');
      }
    }
    if (overrides.envProfile !== undefined) {
      copy.envProfile = overrides.envProfile && typeof overrides.envProfile === 'object' ? overrides.envProfile : null;
    }
    if (overrides.adoptedFrom !== undefined) {
      copy.adoptedFrom = overrides.adoptedFrom && typeof overrides.adoptedFrom === 'object' ? overrides.adoptedFrom : null;
    }
    copy.status = 'paused';
    copy.activeNodeId = null;
    copy.activeNodeIds = [];
    if (Array.isArray(copy.nodes)) {
      copy.nodes = copy.nodes.map((n) => (n?.status === 'running' ? { ...n, status: 'queued' } : n));
    }
    copy.createdAt = now;
    copy.updatedAt = now;
    this.state.labs[id] = copy;
    this._save();
    return copy;
  }

  recordHealthStat(labId, {
    retryIncrement = 0,
    devTimeoutIncrement = 0,
    salvagePassIncrement = 0,
    salvageFailIncrement = 0,
    cycleErrorIncrement = 0,
    cycleDurationMs = null,
    gpuComputeMs = 0,
    gpuQueueWaitMs = 0,
    llmWaitMs = 0,
    baselineCacheHitIncrement = 0,
    phaseAEarlyCutoffIncrement = 0,
    phaseBConfirmIncrement = 0,
    fastPathReviewIncrement = 0,
    fullCouncilReviewIncrement = 0,
    webScoutSkippedIncrement = 0,
    stoppingRulePrunedIncrement = 0,
    watchdogExtensionIncrement = 0,
    watchdogHangKillIncrement = 0,
  } = {}) {
    let lab;
    try {
      lab = this.getLab(labId);
    } catch {
      return null;
    }
    const cur = { ...emptyHealthStats(), ...(lab.healthStats || {}) };
    if (retryIncrement) cur.totalRetries += Math.max(0, Number(retryIncrement) || 0);
    if (devTimeoutIncrement) cur.devTimeouts += Math.max(0, Number(devTimeoutIncrement) || 0);
    if (salvagePassIncrement) cur.salvagePasses += Math.max(0, Number(salvagePassIncrement) || 0);
    if (salvageFailIncrement) cur.salvageFails += Math.max(0, Number(salvageFailIncrement) || 0);
    if (cycleErrorIncrement) cur.cycleErrors += Math.max(0, Number(cycleErrorIncrement) || 0);
    if (gpuComputeMs) cur.totalGpuComputeMs += Math.max(0, Math.round(Number(gpuComputeMs) || 0));
    if (gpuQueueWaitMs) cur.totalGpuQueueWaitMs += Math.max(0, Math.round(Number(gpuQueueWaitMs) || 0));
    if (llmWaitMs) cur.totalLlmWaitMs += Math.max(0, Math.round(Number(llmWaitMs) || 0));
    const gpuPlusLlm = Number(cur.totalGpuComputeMs || 0) + Number(cur.totalLlmWaitMs || 0);
    cur.gpuComputeSharePct = gpuPlusLlm > 0 ? Math.round((Number(cur.totalGpuComputeMs || 0) / gpuPlusLlm) * 100) : 0;
    if (baselineCacheHitIncrement) cur.baselineCacheHits += Math.max(0, Number(baselineCacheHitIncrement) || 0);
    if (phaseAEarlyCutoffIncrement) cur.phaseAEarlyCutoffs += Math.max(0, Number(phaseAEarlyCutoffIncrement) || 0);
    if (phaseBConfirmIncrement) cur.phaseBConfirmRuns += Math.max(0, Number(phaseBConfirmIncrement) || 0);
    if (fastPathReviewIncrement) cur.fastPathReviews += Math.max(0, Number(fastPathReviewIncrement) || 0);
    if (fullCouncilReviewIncrement) cur.fullCouncilReviews += Math.max(0, Number(fullCouncilReviewIncrement) || 0);
    const totalRevs = Number(cur.fastPathReviews || 0) + Number(cur.fullCouncilReviews || 0);
    cur.fastPathReviewPct = totalRevs > 0 ? Math.round((Number(cur.fastPathReviews || 0) / totalRevs) * 100) : 0;
    if (webScoutSkippedIncrement) cur.webScoutSkipped += Math.max(0, Number(webScoutSkippedIncrement) || 0);
    if (stoppingRulePrunedIncrement) cur.stoppingRulePruned += Math.max(0, Number(stoppingRulePrunedIncrement) || 0);
    if (watchdogExtensionIncrement) cur.watchdogExtensions += Math.max(0, Number(watchdogExtensionIncrement) || 0);
    if (watchdogHangKillIncrement) cur.watchdogHangKills += Math.max(0, Number(watchdogHangKillIncrement) || 0);
    if (cycleDurationMs !== null && cycleDurationMs !== undefined && Number.isFinite(Number(cycleDurationMs)) && Number(cycleDurationMs) >= 0) {
      const dur = Math.round(Number(cycleDurationMs));
      const prevCount = Math.max(0, Number(cur.completedCycleDurationsCount) || 0);
      const nextCount = prevCount + 1;
      cur.avgCycleDurationMs = Math.round((cur.avgCycleDurationMs * prevCount + dur) / nextCount);
      cur.completedCycleDurationsCount = nextCount;
      cur.lastCycleDurationMs = dur;
      cur.lastCycleAt = new Date().toISOString();
    }
    lab.healthStats = cur;
    lab.updatedAt = new Date().toISOString();
    this.scheduleSave();
    return cur;
  }

  appendFeed(labId, rawEntry = {}) {
    const lab = this.getLab(labId);
    if (!Array.isArray(lab.feed)) lab.feed = [];
    const text = String(rawEntry.text || rawEntry.summary || '').trim().slice(0, 6000);
    if (!text) return null;
    const summary = String(rawEntry.summary || text).replace(/\s+/g, ' ').trim().slice(0, 220);
    const now = new Date().toISOString();
    const entry = {
      id: String(rawEntry.id || `lf-${crypto.randomUUID().slice(0, 8)}`),
      ts: rawEntry.ts || now,
      cycle: Number(rawEntry.cycle || 0),
      nodeId: rawEntry.nodeId || null,
      nodeTitle: String(rawEntry.nodeTitle || '').slice(0, 100),
      stage: String(rawEntry.stage || '').slice(0, 120),
      role: String(rawEntry.role || 'lead'),
      roleName: String(rawEntry.roleName || 'Команда'),
      icon: String(rawEntry.icon || '🤖'),
      modelId: String(rawEntry.modelId || ''),
      modelLabel: String(rawEntry.modelLabel || ''),
      effort: String(rawEntry.effort || ''),
      kind: String(rawEntry.kind || 'thought'),
      summary,
      text,
      steps: Array.isArray(rawEntry.steps)
        ? rawEntry.steps.map((s) => String(s || '').trim().slice(0, 140)).filter(Boolean).slice(-12)
        : [],
      durationMs: Math.max(0, Number(rawEntry.durationMs || 0)),
      tokens: Math.max(0, Number(rawEntry.tokens || 0)),
      inputTokens: Math.max(0, Number(rawEntry.inputTokens || 0)),
      cachedTokens: Math.max(0, Number(rawEntry.cachedTokens || 0)),
      outputTokens: Math.max(0, Number(rawEntry.outputTokens || 0)),
      thinkingTokens: Math.max(0, Number(rawEntry.thinkingTokens || 0)),
      isResumed: Boolean(rawEntry.isResumed),
      cacheHitPct: Math.max(0, Math.min(100, Number(rawEntry.cacheHitPct || 0))),
    };
    lab.feed.push(entry);
    const totals = { ...emptyTelemetryTotals(), ...(lab.telemetryTotals || {}) };
    if (entry.tokens > 0) totals.totalTokens += entry.tokens;
    if (entry.durationMs > 0) totals.totalDurationMs += entry.durationMs;
    if (entry.inputTokens > 0) totals.inputTokens += entry.inputTokens;
    if (entry.cachedTokens > 0) totals.cachedTokens += entry.cachedTokens;
    if (entry.outputTokens > 0) totals.outputTokens += entry.outputTokens;
    if (entry.thinkingTokens > 0) totals.thinkingTokens += entry.thinkingTokens;
    if (!rawEntry.skipAgentCallCount && (entry.tokens > 0 || entry.durationMs > 0)) totals.agentCalls += 1;
    if (entry.role === 'lead') totals.neonCalls += 1;
    if (entry.kind === 'error' && /таймаут|soft-cap|ETIMEDOUT/i.test(`${entry.summary} ${entry.text}`)) {
      totals.timeoutRuns += 1;
    }
    lab.telemetryTotals = totals;
    if (lab.feed.length > 160) {
      lab.feed = lab.feed.slice(-160);
    }
    lab.updatedAt = now;
    if (fs.existsSync(this._filePath())) {
      this.scheduleSave();
    } else {
      this._save();
    }
    return entry;
  }

  appendDirective(labId, text) {
    const lab = this.getLab(labId);
    const clean = String(text || '').trim().slice(0, 1200);
    if (!clean) return lab;
    const now = new Date().toISOString();
    lab.userDirectives.push({ text: clean, at: now });
    if (lab.userDirectives.length > 40) {
      lab.userDirectives = lab.userDirectives.slice(-40);
    }
    this.appendFeed(labId, {
      ts: now,
      cycle: Number(lab.completedCycles || 0),
      nodeId: lab.activeNodeId || null,
      stage: 'Вводная от пользователя',
      role: 'user',
      roleName: 'Вы',
      icon: '👤',
      kind: 'directive',
      summary: clean,
      text: clean,
    });
    return lab;
  }

  deleteLab(labId) {
    const lab = this.getLab(labId);
    delete this.state.labs[lab.id];
    this._save();
    return lab;
  }
}

export const SessionStore = LabStore;
