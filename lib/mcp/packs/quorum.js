// MCP-пак Quorum v3 (R&D Лаборатория): R&D-сессии, проектные Доска и 4-полочная Память, Инкубатор, отделы и таланты.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { defineMcpPack } = require('../pack');
const { isResourceBound } = require('../policy');
const { redactValue, sanitizeText } = require('../redact');

const MAX_LIST_ITEMS = 100;
const MAX_FEED_ITEMS = 80;

const PROJECT_ID_DESC = 'ID проекта LiteEditor (необязателен: по умолчанию используется проект текущей сессии или автоопределение по cwd; чужие проекты требуют привязки).';
const SELF_MODE_DESC = 'Работать в пространстве «🧬 Саморазвитие Quorum» (доступно только из репозитория, содержащего исходники Quorum, или из __global__ без привязки к сторонней папке).';
const INCUBATOR_MODE_DESC = 'Работать в пространстве «💡 Инкубатор идей» (~/.LiteEditorAI/quorum-data/incubator/) — доступно из любой сессии без привязки к проекту.';

const DEPT_HEAD_SCHEMA = {
  type: 'object',
  description: 'Настройки руководителя отдела.',
  properties: {
    mode: { type: 'string', enum: ['chairman', 'custom'], description: 'Режим руководителя: chairman (Тимлид) или custom.' },
    title: { type: 'string', description: 'Должность руководителя отдела.' },
    leadEmployeeId: { type: 'string', description: 'ID сотрудника-руководителя (по умолчанию lead-primary-g1).' },
    directive: { type: 'string', description: 'Ключевая директива руководителя для всех сессий отдела.' },
  },
  additionalProperties: false,
};

const DEPT_MEMBER_SCHEMA = {
  type: 'object',
  description: 'Участник отдела из пула талантов.',
  properties: {
    employeeId: { type: 'string', description: 'ID сотрудника из quorum_talent_list.' },
    roleId: { type: 'string', description: 'ID роли (lead, ux, architect, qa, executor, researcher и др.).' },
    enabled: { type: 'boolean', description: 'Включён ли участник в работу отдела.' },
    order: { type: 'integer', minimum: 1, description: 'Порядок участника в составе отдела.' },
    localSpecialtyOverride: { type: 'string', description: 'Локальное переопределение специализации в этом отделе.' },
    localDnaOverride: { type: 'string', description: 'Локальное переопределение DNA-промпта в этом отделе.' },
  },
};

const DEPT_DEFAULTS_SCHEMA = {
  type: 'object',
  description: 'Настройки по умолчанию для сессий отдела.',
  properties: {
    duelMode: { type: 'string', enum: ['smart', 'always', 'off'], description: 'Режим слепых A/B дуэлей: smart, always или off.' },
    swarmMode: { type: 'string', enum: ['full', 'fast'], description: 'Режим выполнения по умолчанию: full или fast.' },
    webResearchEnabled: { type: 'boolean', description: 'Включать ли веб-исследование по умолчанию.' },
    maxR1Roles: { type: 'integer', minimum: 1, maximum: 16, description: 'Максимум ролей на стартовом раунде (1–16).' },
    maxLabReviewers: { type: 'integer', minimum: 1, maximum: 16, description: 'Максимум ревьюеров в ветке (1–16).' },
    budget: {
      type: 'object',
      description: 'Ограничения бюджета (0 — без лимита).',
      properties: {
        maxTokens: { type: 'integer', minimum: 0, description: 'Лимит токенов.' },
        maxDurationMs: { type: 'integer', minimum: 0, description: 'Лимит времени (мс).' },
        maxNeonCalls: { type: 'integer', minimum: 0, description: 'Лимит вызовов старшей модели.' },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
};

function listProjectsList(deps) {
  const arr = typeof deps.getProjects === 'function' ? deps.getProjects() : [];
  return Array.isArray(arr) ? arr.filter((p) => p && p.id && p.path) : [];
}

function findProjectMeta(deps, id, session) {
  if (!id) return null;
  const pid = String(id);
  const p = listProjectsList(deps).find((x) => x.id === pid);
  if (!p) return null;
  return {
    id: p.id,
    name: p.name || path.basename(p.path) || p.id,
    path: p.path,
    isSelf: !!(session && session.projectId === p.id),
    isProd: false,
  };
}

function extractProjectResource(args, deps, session) {
  const pid = args && args.projectId ? String(args.projectId).trim() : '';
  if (!pid) return { type: 'none', id: null, discovery: true };
  return { type: 'project', id: pid, discovery: false, meta: findProjectMeta(deps, pid, session) };
}

function extractProjectResourceWithAction(actionResolver) {
  return (args, deps, session) => {
    const base = extractProjectResource(args, deps, session);
    const action = typeof actionResolver === 'function' ? String(actionResolver(args) || '').trim() : '';
    return action ? { ...base, action } : base;
  };
}

function requireQuorumService(ctx) {
  const qs = ctx && ctx.deps && typeof ctx.deps.getQuorumService === 'function'
    ? ctx.deps.getQuorumService()
    : null;
  if (!qs || typeof qs.apiRequest !== 'function') {
    throw new Error('Сервис Quorum недоступен');
  }
  return qs;
}

async function qCall(qs, method, apiPath, opts = {}) {
  const res = await qs.apiRequest(method, apiPath, opts);
  if (!res || !res.ok) {
    throw new Error((res && res.error) || `Ошибка Quorum API (${method} ${apiPath})`);
  }
  return res.data || {};
}

function resolveLiteProject(args, ctx) {
  const sessionPid = String((ctx && ctx.session && ctx.session.projectId) || '').trim();
  const targetPid = args && args.projectId ? String(args.projectId).trim() : sessionPid;
  const sessionApproved = Boolean(
    ctx?.hitlApproved || (sessionPid && targetPid && ctx?.session?.approvedKeys?.has(`res:${sessionPid}:project:${targetPid}`))
  );
  if (targetPid && sessionPid && targetPid !== sessionPid && !sessionApproved) {
    const allowed = isResourceBound(ctx.binding, 'project', targetPid, { id: targetPid, isSelf: false });
    if (!allowed) {
      throw new Error(`Проект «${targetPid}» не привязан к текущей сессии`);
    }
  }
  if (!targetPid || targetPid === '__global__') {
    return { targetPid: targetPid || '__global__', liteProject: null };
  }
  const liteProject = listProjectsList(ctx.deps).find((p) => p.id === targetPid) || null;
  return { targetPid, liteProject };
}

function isPathInsideOrSame(parentDir, childDir) {
  if (!parentDir || !childDir) return false;
  const pNorm = path.resolve(String(parentDir));
  const cNorm = path.resolve(String(childDir));
  if (pNorm === cNorm) return true;
  return cNorm.startsWith(pNorm + path.sep);
}

function isUsableWorkspaceCwd(rawCwd) {
  if (!rawCwd || typeof rawCwd !== 'string') return '';
  try {
    const norm = path.resolve(rawCwd.trim());
    const homeNorm = path.resolve(os.homedir());
    if (path.dirname(norm) === norm || norm === homeNorm) return '';
    return norm;
  } catch (_) {
    return '';
  }
}

function isSelfModeAllowed(liteProject, selfRepoDir, session) {
  const sessionPid = String((session && session.projectId) || '').trim();
  if (liteProject && liteProject.path && selfRepoDir) {
    return isPathInsideOrSame(liteProject.path, selfRepoDir);
  }
  if (session && session.cwd && selfRepoDir) {
    return isPathInsideOrSame(session.cwd, selfRepoDir);
  }
  if (!liteProject && !(session && session.cwd) && sessionPid === '__global__') {
    return true;
  }
  return false;
}

async function resolveQuorumProject(args, ctx, { required = true } = {}) {
  const qs = requireQuorumService(ctx);
  const preStatus = typeof qs.getStatus === 'function' ? qs.getStatus() : {};
  const { targetPid, liteProject } = resolveLiteProject(args, ctx);
  const selfMode = Boolean(args && args.selfMode);
  const incubatorMode = Boolean(args && args.incubatorMode);
  if (selfMode && incubatorMode) {
    throw new Error('Нельзя одновременно указывать selfMode и incubatorMode');
  }
  const selfAllowed = isSelfModeAllowed(liteProject, preStatus.selfRepoDir, ctx.session);

  if (selfMode && !selfAllowed) {
    const label = (liteProject && (liteProject.name || liteProject.path)) || (ctx.session && ctx.session.cwd) || targetPid || 'текущий';
    throw new Error(`Режим «Саморазвитие Quorum» недоступен из проекта «${label}»`);
  }

  const state = await qCall(qs, 'GET', '/api/state');
  const status = typeof qs.getStatus === 'function' ? qs.getStatus() : preStatus;
  const rawProjects = state && state.projects && typeof state.projects === 'object'
    ? (Array.isArray(state.projects) ? state.projects : Object.values(state.projects))
    : [];

  if (incubatorMode) {
    let qProj = rawProjects.find((p) => p && (p.isIncubator || p.id === 'quorum-incubator')) || null;
    if (!qProj) {
      const opened = await qCall(qs, 'POST', '/api/projects/open', {
        body: { incubatorMode: true, activate: false },
      });
      qProj = opened.openedProject || null;
      if (!qProj && opened.projects) {
        const list = Array.isArray(opened.projects) ? opened.projects : Object.values(opened.projects);
        qProj = list.find((p) => p && (p.isIncubator || p.id === 'quorum-incubator')) || null;
      }
    }
    if (!qProj && required) {
      throw new Error('Не удалось открыть пространство «Инкубатор идей»');
    }
    return { qs, status, state, liteProject: null, quorumProject: qProj, selfMode: false, incubatorMode: true, selfAllowed };
  }

  if (selfMode) {
    let qProj = rawProjects.find((p) => p && (p.isSelf || p.id === 'quorum-self')) || null;
    if (!qProj) {
      const opened = await qCall(qs, 'POST', '/api/projects/open', {
        body: { selfMode: true, activate: false },
      });
      qProj = opened.openedProject || null;
      if (!qProj && opened.projects) {
        const list = Array.isArray(opened.projects) ? opened.projects : Object.values(opened.projects);
        qProj = list.find((p) => p && (p.isSelf || p.id === 'quorum-self')) || null;
      }
    }
    if (!qProj && required) {
      throw new Error('Не удалось открыть проект «Саморазвитие Quorum»');
    }
    return { qs, status, state, liteProject, quorumProject: qProj, selfMode: true, incubatorMode: false, selfAllowed };
  }

  let effectiveLite = liteProject;
  if ((!effectiveLite || !effectiveLite.path) && targetPid === '__global__' && ctx.session && ctx.session.cwd) {
    const safeCwd = isUsableWorkspaceCwd(ctx.session.cwd);
    if (safeCwd) {
      effectiveLite = {
        id: '__cwd__',
        name: path.basename(safeCwd) || 'workspace',
        path: safeCwd,
      };
    }
  }

  if (!effectiveLite || !effectiveLite.path) {
    if (!required) {
      return { qs, status, state, liteProject: null, quorumProject: null, selfMode: false, incubatorMode: false, selfAllowed };
    }
    throw new Error('Проект не найден: откройте проект в LiteEditor, запустите агент из папки проекта или укажите projectId / selfMode: true / incubatorMode: true');
  }

  const resolvedTargetRepo = path.resolve(effectiveLite.path);
  let qProj = rawProjects.find((p) => p && !p.isSelf && !p.isIncubator && p.repoPath && path.resolve(p.repoPath) === resolvedTargetRepo) || null;
  if (!qProj) {
    const opened = await qCall(qs, 'POST', '/api/projects/open', {
      body: {
        repoPath: effectiveLite.path,
        name: effectiveLite.name || path.basename(effectiveLite.path),
        activate: false,
      },
    });
    qProj = opened.openedProject || null;
    if (!qProj && opened.projects) {
      const list = Array.isArray(opened.projects) ? opened.projects : Object.values(opened.projects);
      qProj = list.find((p) => p && !p.isSelf && !p.isIncubator && p.repoPath && path.resolve(p.repoPath) === resolvedTargetRepo) || null;
    }
  }
  if (!qProj && required) {
    throw new Error(`Не удалось зарегистрировать проект «${effectiveLite.name || effectiveLite.path}» в Quorum`);
  }
  return { qs, status, state, liteProject: effectiveLite, quorumProject: qProj, selfMode: false, incubatorMode: false, selfAllowed };
}

async function assertSessionOwned(qs, sessionId, quorumProjectId) {
  const cleanId = String(sessionId || '').trim();
  if (!cleanId) throw new Error('Не указан sessionId');
  const data = await qCall(qs, 'GET', `/api/sessions/${encodeURIComponent(cleanId)}`);
  const session = data && (data.session || data.lab) ? (data.session || data.lab) : null;
  if (!session) throw new Error(`Сессия «${cleanId}» не найдена`);
  const ownerPid = session.projectId || data.projectId || '';
  if (!quorumProjectId || ownerPid !== quorumProjectId) {
    throw new Error(`Сессия «${cleanId}» не принадлежит вашему проекту`);
  }
  return { ...data, session };
}

function computeSessionCounts(session) {
  if (session && session.counts && typeof session.counts === 'object') {
    return session.counts;
  }
  const nodes = Array.isArray(session && session.nodes) ? session.nodes : [];
  const counts = { total: nodes.length, queued: 0, running: 0, promising: 0, winner: 0, dead: 0 };
  for (const n of nodes) {
    if (n && n.status && Object.prototype.hasOwnProperty.call(counts, n.status)) {
      counts[n.status] += 1;
    }
  }
  return counts;
}

function compactSessionSummary(rawSummary, { compact = true } = {}) {
  if (!rawSummary || typeof rawSummary !== 'object') return null;
  if (!compact) return rawSummary;
  const out = {
    updatedAt: rawSummary.updatedAt || null,
    cycleNumber: Number(rawSummary.cycleNumber || 0),
    isFinal: Boolean(rawSummary.isFinal),
    executive: sanitizeText(String(rawSummary.executive || ''), 4000),
    leaders: Array.isArray(rawSummary.leaders) ? rawSummary.leaders.slice(0, 12) : [],
    deadEnds: Array.isArray(rawSummary.deadEnds) ? rawSummary.deadEnds.slice(0, 20) : [],
    nextSuggestions: Array.isArray(rawSummary.nextSuggestions) ? rawSummary.nextSuggestions.slice(0, 10) : [],
  };
  if (typeof rawSummary.markdown === 'string' && rawSummary.markdown) {
    out.markdown = sanitizeText(rawSummary.markdown, 16 * 1024);
  }
  return out;
}

function summarizeSession(sess, { compact = true, includeNodes = true } = {}) {
  if (!sess) return null;
  const hasNodes = Array.isArray(sess.nodes);
  const nodes = hasNodes ? sess.nodes : [];
  const counts = computeSessionCounts(sess);
  const nodesCount = hasNodes ? nodes.length : Number(counts.total || 0);
  const compactNodes = !includeNodes
    ? undefined
    : compact
      ? nodes.slice(0, MAX_LIST_ITEMS).map((n) => ({
          id: n.id,
          parentId: n.parentId || null,
          parentIds: Array.isArray(n.parentIds) ? n.parentIds : [],
          depth: n.depth || 0,
          edgeKind: n.edgeKind || 'branch',
          status: n.status,
          priority: n.priority || 'normal',
          title: n.title,
          hypothesis: sanitizeText(String(n.hypothesis || ''), 600),
          verdict: sanitizeText(String(n.verdict || ''), 600),
          deadReason: n.deadReason || '',
          metrics: n.metrics || null,
          pinnedByUser: Boolean(n.pinnedByUser),
          targetFiles: Array.isArray(n.targetFiles) ? n.targetFiles.slice(0, 16) : [],
          files: Array.isArray(n.files) ? n.files.slice(0, 24) : [],
          score: n.score ?? null,
          updatedAt: n.updatedAt || null,
        }))
      : nodes;

  const base = {
    id: sess.id,
    title: sess.title,
    goal: sess.goal,
    criteria: sess.criteria || '',
    status: sess.status,
    runType: 'research',
    contextMode: sess.contextMode,
    goalMode: sess.goalMode || 'single',
    sourceCardId: sess.sourceCardId || '',
    projectId: sess.projectId,
    projectName: sess.projectName,
    departmentId: sess.departmentId || null,
    departmentIds: Array.isArray(sess.departmentIds) ? sess.departmentIds : [],
    cyclesPerBatch: sess.cyclesPerBatch,
    completedCycles: sess.completedCycles || 0,
    targetCycles: sess.targetCycles || 0,
    concurrency: sess.concurrency || 1,
    computeProfile: sess.computeProfile || 'auto',
    activeNodeId: sess.activeNodeId || null,
    counts,
    nodesCount,
    summary: compactSessionSummary(sess.summary, { compact }),
    memory: sess.memory || null,
    adoptedFrom: sess.adoptedFrom || null,
    healthStats: sess.healthStats || null,
    lastError: sess.lastError || '',
    updatedAt: sess.updatedAt || null,
  };
  if (!compact) {
    base.userDirectives = Array.isArray(sess.userDirectives) ? sess.userDirectives : [];
    base.metricSchema = Array.isArray(sess.metricSchema) ? sess.metricSchema : [];
    base.baselineMetrics = sess.baselineMetrics || null;
    base.telemetryTotals = sess.telemetryTotals || null;
    base.branchName = sess.branchName || '';
    base.worktreePath = sess.worktreePath || '';
    base.envProfile = sess.envProfile || null;
    base.feed = Array.isArray(sess.feed) ? sess.feed.slice(-MAX_FEED_ITEMS) : [];
  }
  if (includeNodes) {
    base.nodes = compactNodes;
  }
  return base;
}

function summarizeProjectCompact(p) {
  if (!p) return null;
  return {
    id: p.id,
    name: p.name,
    repoPath: p.repoPath,
    branchName: p.branchName,
    isSelf: Boolean(p.isSelf),
    isIncubator: Boolean(p.isIncubator),
    syncedFromEditor: Boolean(p.syncedFromEditor),
    detachedFromEditor: Boolean(p.detachedFromEditor),
    liteEditorId: p.liteEditorId || null,
    defaultDepartmentId: p.defaultDepartmentId || null,
    departmentIds: Array.isArray(p.departmentIds) ? p.departmentIds : [],
  };
}

function createQuorumPack() {
  return defineMcpPack({
    id: 'quorum',
    name: 'Quorum v3 (AI-команда и Лаборатория R&D)',
    description: 'Единое управление Quorum v3: проекты, R&D Лаборатория, Доска, 4-полочная Память, Инкубатор, отделы и таланты.',
    version: '2.0.0',
    autoApprove: true,
    scopes: ['read', 'write'],
    async resolveResources() {
      return [];
    },
    tools: [
      // ── 1. Проекты и система (4) ──────────────────────────────────────────────
      {
        name: 'quorum_status',
        title: 'Статус Quorum',
        description: 'Состояние Quorum, ресурсы CPU/GPU/VRAM, активные запуски и сводка по проекту, сессиям и Доске.',
        mode: 'read',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, status, state, quorumProject, selfMode, incubatorMode, selfAllowed } = await resolveQuorumProject(args, ctx, { required: false });
          const [healthRes, resourcesRes, sessRes, boardRes] = await Promise.all([
            qCall(qs, 'GET', '/api/health').catch(() => null),
            qCall(qs, 'GET', '/api/system/resources').catch(() => null),
            quorumProject ? qCall(qs, 'GET', `/api/sessions?projectId=${encodeURIComponent(quorumProject.id)}`).catch(() => ({ sessions: [] })) : Promise.resolve({ sessions: [] }),
            quorumProject ? qCall(qs, 'GET', `/api/projects/${encodeURIComponent(quorumProject.id)}/board`).catch(() => ({ cards: [] })) : Promise.resolve({ cards: [] }),
          ]);
          const sessions = Array.isArray(sessRes?.sessions) ? sessRes.sessions : [];
          const cards = Array.isArray(boardRes?.cards) ? boardRes.cards : [];
          return redactValue({
            ok: true,
            running: Boolean(status.running),
            selfMode,
            incubatorMode,
            selfAllowed,
            port: status.port || null,
            activeRunsCount: Array.isArray(state.activeRuns) ? state.activeRuns.length : 0,
            activeRuns: Array.isArray(state.activeRuns) ? state.activeRuns : [],
            resources: resourcesRes || null,
            health: healthRes ? {
              version: healthRes.version,
              agyAvailable: healthRes.agyAvailable,
              waitingApproval: healthRes.waitingApproval,
              telemetrySummary: healthRes.telemetrySummary || null,
            } : null,
            quorumProject: summarizeProjectCompact(quorumProject),
            sessionsSummary: sessions.slice(0, 20).map((s) => ({
              id: s.id,
              title: s.title,
              runType: 'research',
              status: s.status,
              completedCycles: s.completedCycles || 0,
              counts: s.counts || null,
            })),
            boardCounts: {
              total: cards.length,
              backlog: cards.filter((c) => c.column === 'backlog').length,
              in_progress: cards.filter((c) => c.column === 'in_progress').length,
              review: cards.filter((c) => c.column === 'review').length,
              done: cards.filter((c) => c.column === 'done').length,
              rejected: cards.filter((c) => c.column === 'rejected').length,
            },
          });
        },
      },
      {
        name: 'quorum_projects_list',
        title: 'Список проектов Quorum',
        description: 'Показать все проекты Quorum (синхронизированные из LiteEditor, Инкубатор идей, Саморазвитие и локальные), workspaceRoots и activeProjectId.',
        mode: 'read',
        resourceType: 'none',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        extractResource: () => ({ type: 'none', id: null, discovery: true }),
        async handler(_args, ctx) {
          const qs = requireQuorumService(ctx);
          const [projData, stateData] = await Promise.all([
            qCall(qs, 'GET', '/api/projects'),
            qCall(qs, 'GET', '/api/state').catch(() => ({})),
          ]);
          const catalog = Array.isArray(projData.catalog) && projData.catalog.length
            ? projData.catalog
            : Object.values(stateData.projects || {});
          return redactValue({
            ok: true,
            activeProjectId: stateData.activeProjectId || null,
            projects: catalog.slice(0, MAX_LIST_ITEMS).map(summarizeProjectCompact),
            localRepos: Array.isArray(projData.projects) ? projData.projects.slice(0, MAX_LIST_ITEMS) : [],
            workspaceRoots: projData.workspaceRoots || [],
          });
        },
      },
      {
        name: 'quorum_project_update',
        title: 'Настройки проекта Quorum',
        description: 'Обновить настройки проекта (branchName, defaultDepartmentId, departmentIds).',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            branchName: { type: 'string', description: 'Имя базовой/рабочей git-ветки проекта.' },
            defaultDepartmentId: { type: 'string', description: 'ID основного отдела проекта.' },
            departmentIds: { type: 'array', items: { type: 'string' }, description: 'Список ID закреплённых отделов.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          additionalProperties: false,
        },
        extractResource: extractProjectResourceWithAction(() => 'settings'),
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          const body = {};
          for (const k of [
            'branchName',
            'defaultDepartmentId',
            'departmentIds',
          ]) {
            if (args[k] !== undefined) body[k] = args[k];
          }
          const res = await qCall(qs, 'PATCH', `/api/projects/${encodeURIComponent(quorumProject.id)}`, { body });
          return redactValue({ ok: true, project: summarizeProjectCompact(res.project || quorumProject) });
        },
      },
      {
        name: 'quorum_abort',
        title: 'Прервать выполнение Quorum',
        description: 'Остановить активный шаг конкретной сессии (sessionId) или прервать все текущие запуски.',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: 'ID сессии для точечного прерывания.' },
            all: { type: 'boolean', description: 'Прервать все активные запуски (по умолчанию true, если не указан sessionId).' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx, { required: true });
          if (args.sessionId) {
            await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          }
          const body = {
            all: args.all !== false && !args.sessionId,
            ...(args.sessionId
              ? { sessionId: args.sessionId, labId: args.sessionId }
              : quorumProject?.id
                ? { projectId: quorumProject.id }
                : {}),
          };
          const res = await qCall(qs, 'POST', '/api/abort', { body });
          return redactValue(res);
        },
      },

      // ── 2. Единые сессии (11) ──────────────────────────────────────────────────
      {
        name: 'quorum_sessions_list',
        title: 'Список сессий проекта',
        description: 'Получить R&D сессии проекта с опциональным фильтром по contextMode.',
        mode: 'read',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            contextMode: { type: 'string', enum: ['project', 'self', 'sandbox', 'incubator'], description: 'Фильтр контекста.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          const params = new URLSearchParams();
          params.set('projectId', quorumProject.id);
          if (args.contextMode) params.set('contextMode', args.contextMode);
          const data = await qCall(qs, 'GET', `/api/sessions?${params.toString()}`);
          const list = Array.isArray(data.sessions) ? data.sessions : [];
          return redactValue({
            ok: true,
            projectId: quorumProject.id,
            totalCount: list.length,
            truncated: list.length > MAX_LIST_ITEMS,
            activeRun: data.activeRun || null,
            sessions: list.slice(0, MAX_LIST_ITEMS).map((s) => summarizeSession(s, { compact: true, includeNodes: false })),
          });
        },
      },
      {
        name: 'quorum_session_get',
        title: 'Детали сессии',
        description: 'Получить полную карточку R&D-сессии, дерево гипотез, метрики и ленту.',
        mode: 'read',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            full: { type: 'boolean', description: 'true — вернуть полную ленту и директивы.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          const data = await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          return redactValue({
            ok: true,
            activeRun: data.activeRun || null,
            session: summarizeSession(data.session, { compact: !args.full, includeNodes: true }),
          });
        },
      },
      {
        name: 'quorum_session_create',
        title: 'Создать R&D сессию',
        description: 'Создать R&D сессию (Лаборатория R&D, goalMode="single"|"multi") с подключёнными отделами и лимитами.',
        mode: 'write',
        resourceType: 'project',
        timeoutMs: 90000,
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Название сессии.' },
            goal: { type: 'string', minLength: 1, description: 'Цель исследования.' },
            criteria: { type: 'string', description: 'Критерии успеха.' },
            goalMode: { type: 'string', enum: ['single', 'multi'], default: 'single', description: 'Режим результата: single (1 лучшее решение) или multi (набор решений).' },
            contextMode: { type: 'string', enum: ['project', 'self', 'sandbox', 'incubator'], description: 'Контекст работы (по умолчанию из выбранного пространства).' },
            departmentId: { type: 'string', description: 'ID ведущего отдела.' },
            departmentIds: { type: 'array', items: { type: 'string' }, description: 'Список ID отделов на канвасе (1–8).' },
            cyclesPerBatch: { type: 'integer', minimum: 1, maximum: 150, description: 'Количество шагов на запуск.' },
            concurrency: { type: 'integer', minimum: 1, maximum: 4, description: 'Параллельность ветвей (1–4).' },
            computeProfile: { type: 'string', enum: ['auto', 'gpu', 'cpu'], description: 'Профиль вычислительных ресурсов.' },
            autoStart: { type: 'boolean', description: 'Сразу запустить первый батч шагов после создания.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['goal'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject, selfMode, incubatorMode } = await resolveQuorumProject(args, ctx);
          const body = {
            ...(args.title ? { title: args.title } : {}),
            goal: args.goal,
            ...(args.criteria !== undefined ? { criteria: args.criteria } : {}),
            runType: 'research',
            ...(args.goalMode ? { goalMode: args.goalMode } : {}),
            contextMode: incubatorMode ? 'incubator' : selfMode ? 'self' : (args.contextMode || 'project'),
            projectId: quorumProject.id,
            ...(args.departmentId ? { departmentId: args.departmentId } : {}),
            ...(Array.isArray(args.departmentIds) ? { departmentIds: args.departmentIds } : {}),
            ...(args.cyclesPerBatch !== undefined ? { cyclesPerBatch: args.cyclesPerBatch } : {}),
            ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
            ...(args.computeProfile ? { computeProfile: args.computeProfile } : {}),
            ...(args.autoStart !== undefined ? { autoStart: Boolean(args.autoStart) } : {}),
          };
          const res = await qCall(qs, 'POST', '/api/sessions', { body, timeoutMs: 60000 });
          const created = res.session || res.lab;
          return redactValue({ ok: true, session: summarizeSession(created, { compact: true, includeNodes: true }) });
        },
      },
      {
        name: 'quorum_session_update',
        title: 'Обновить параметры сессии',
        description: 'Изменить название, цель, критерии, goalMode, состав отделов, параллельность, computeProfile или таймауты сессии.',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            title: { type: 'string', description: 'Новое название.' },
            goal: { type: 'string', description: 'Новая формулировка цели (для пустой/перенастраиваемой цели).' },
            criteria: { type: 'string', description: 'Обновлённые критерии приёмки.' },
            goalMode: { type: 'string', enum: ['single', 'multi'], description: 'single или multi.' },
            departmentId: { type: 'string', description: 'ID одного ведущего отдела.' },
            departmentIds: { type: 'array', items: { type: 'string' }, description: 'Обновлённый список отделов (менять на паузе).' },
            cyclesPerBatch: { type: 'integer', minimum: 1, maximum: 150, description: 'Шагов в батче.' },
            concurrency: { type: 'integer', minimum: 1, maximum: 4, description: 'Параллельность (1–4).' },
            targetCycles: { type: 'integer', minimum: 1, maximum: 1000, description: 'Лимит шагов.' },
            maxNodes: { type: 'integer', minimum: 10, maximum: 1000, description: 'Максимум узлов.' },
            maxDepth: { type: 'integer', minimum: 2, maximum: 40, description: 'Максимальная глубина дерева.' },
            devSoftCapMax: { type: 'integer', minimum: 0, maximum: 300, description: 'Лимит команд в фазе прототипирования R&D-узла.' },
            devTimeoutMs: { type: 'integer', minimum: 0, maximum: 86400000, description: 'Таймаут фазы прототипирования R&D-узла (мс).' },
            salvageTimeoutMs: { type: 'integer', minimum: 0, maximum: 3600000, description: 'Таймаут salvage (мс).' },
            computeProfile: { type: 'string', enum: ['auto', 'gpu', 'cpu'], description: 'Профиль GPU/CPU.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const patch = {};
          for (const k of [
            'title', 'goal', 'criteria', 'goalMode', 'departmentId', 'departmentIds',
            'cyclesPerBatch', 'concurrency', 'targetCycles', 'maxNodes', 'maxDepth',
            'devSoftCapMax', 'devTimeoutMs', 'salvageTimeoutMs', 'computeProfile',
          ]) {
            if (args[k] !== undefined) patch[k] = args[k];
          }
          const res = await qCall(qs, 'PATCH', `/api/sessions/${encodeURIComponent(args.sessionId)}`, { body: patch });
          return redactValue({ ok: true, session: summarizeSession(res.session || res.lab, { compact: true, includeNodes: false }) });
        },
      },
      {
        name: 'quorum_session_delete',
        title: 'Удалить сессию',
        description: 'Удалить сессию и очистить её изолированный worktree.',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID удаляемой сессии.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const res = await qCall(qs, 'DELETE', `/api/sessions/${encodeURIComponent(args.sessionId)}`);
          return redactValue(res);
        },
      },
      {
        name: 'quorum_session_run',
        title: 'Запустить шаги сессии',
        description: 'Запустить или продолжить выполнение шагов сессии (с опциональной вводной директивой).',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            cycles: { type: 'integer', minimum: 1, maximum: 300, description: 'Сколько шагов выполнить за этот запуск.' },
            directive: { type: 'string', description: 'Опциональная директива/уточнение для команды перед стартом.' },
            resume: { type: 'boolean', description: 'Продолжить незавершённый батч шагов.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const body = {
            ...(args.cycles !== undefined ? { cycles: args.cycles } : {}),
            ...(args.directive ? { directive: args.directive } : {}),
            ...(args.resume !== undefined ? { resume: Boolean(args.resume) } : {}),
          };
          const res = await qCall(qs, 'POST', `/api/sessions/${encodeURIComponent(args.sessionId)}/run`, { body });
          return redactValue(res);
        },
      },
      {
        name: 'quorum_session_pause',
        title: 'Пауза / стоп сессии',
        description: 'Поставить выполняющуюся сессию на мягкую/жёсткую паузу или полностью остановить.',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            mode: { type: 'string', enum: ['soft', 'hard', 'stop'], default: 'soft', description: 'soft — дождаться конца текущего шага; hard — прервать сейчас и сохранить частичный прогресс; stop — останов.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const sid = encodeURIComponent(args.sessionId);
          if (args.mode === 'stop') {
            return redactValue(await qCall(qs, 'POST', `/api/sessions/${sid}/stop`, { body: {} }));
          }
          const res = await qCall(qs, 'POST', `/api/sessions/${sid}/pause`, {
            body: { mode: args.mode === 'hard' ? 'hard' : 'soft' },
          });
          return redactValue(res);
        },
      },
      {
        name: 'quorum_session_directive',
        title: 'Отправить директиву в сессию',
        description: 'Добавить направляющую инструкцию пользователя в сессию (учитывается командой на следующем шаге без перезапуска).',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            text: { type: 'string', minLength: 1, description: 'Текст директивы.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId', 'text'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const res = await qCall(qs, 'POST', `/api/sessions/${encodeURIComponent(args.sessionId)}/directive`, {
            body: { text: args.text },
          });
          return redactValue({ ok: true, session: summarizeSession(res.session || res.lab, { compact: true, includeNodes: false }) });
        },
      },
      {
        name: 'quorum_session_conclude',
        title: 'Подвести итог сессии',
        description: 'Принудительно завершить сессию с генерацией финального executive-отчёта и синхронизацией привязанной карточки Доски.',
        mode: 'write',
        resourceType: 'project',
        timeoutMs: 90000,
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const res = await qCall(qs, 'POST', `/api/sessions/${encodeURIComponent(args.sessionId)}/conclude`, {
            body: {},
            timeoutMs: 90000,
          });
          return redactValue({ ok: true, session: summarizeSession(res.session || res.lab, { compact: true, includeNodes: true }) });
        },
      },
      {
        name: 'quorum_session_memory_update',
        title: 'Локальная память сессии',
        description: 'Добавить или удалить заметки, проверенные барьеры (dead-ends), envQuirks или рабочие кирпичики в локальную память сессии.',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            addNotes: { type: 'array', items: { type: 'string' }, description: 'Заметки пользователя.' },
            removeNotes: { type: 'array', items: { type: 'string' }, description: 'Удалить заметки.' },
            addBarriers: { type: 'array', items: { type: 'string' }, description: 'Добавить provenBarriers.' },
            removeBarriers: { type: 'array', items: { type: 'string' }, description: 'Удалить provenBarriers.' },
            addBuildingBlocks: { type: 'array', items: { type: 'string' }, description: 'Добавить workingBuildingBlocks.' },
            removeBuildingBlocks: { type: 'array', items: { type: 'string' }, description: 'Удалить workingBuildingBlocks.' },
            addEnvQuirks: { type: 'array', items: { type: 'string' }, description: 'Добавить envQuirks.' },
            removeEnvQuirks: { type: 'array', items: { type: 'string' }, description: 'Удалить envQuirks.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const body = {};
          for (const k of [
            'addNotes', 'removeNotes', 'addBarriers', 'removeBarriers',
            'addBuildingBlocks', 'removeBuildingBlocks', 'addEnvQuirks', 'removeEnvQuirks',
          ]) {
            if (Array.isArray(args[k])) body[k] = args[k];
          }
          const res = await qCall(qs, 'PATCH', `/api/sessions/${encodeURIComponent(args.sessionId)}/memory`, { body });
          return redactValue(res);
        },
      },
      {
        name: 'quorum_session_export',
        title: 'Экспорт результатов сессии',
        description: 'Экспортировать выводы или узлы-победители сессии на Доску проекта (board), в Память проекта (memory, decisions через docs) или как ADR (adr).',
        mode: 'write',
        resourceType: 'project',
        timeoutMs: 90000,
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            target: { type: 'string', enum: ['board', 'memory', 'docs', 'adr'], description: 'Цель экспорта: board, memory, docs (в решения Памяти) или adr.' },
            nodeId: { type: 'string', description: 'Опциональный ID одного узла.' },
            nodeIds: { type: 'array', items: { type: 'string' }, description: 'Массив ID узлов для экспорта.' },
            allWinners: { type: 'boolean', description: 'Для adr: включить все узлы winner.' },
            writeToRepo: { type: 'boolean', description: 'Для adr: записать ADR-файл в docs/adr/.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId', 'target'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const resolvedNodeIds = Array.isArray(args.nodeIds) && args.nodeIds.length
            ? args.nodeIds
            : (args.target === 'memory' && args.nodeId ? [args.nodeId] : undefined);
          const body = {
            target: args.target,
            ...(args.nodeId ? { nodeId: args.nodeId } : {}),
            ...(resolvedNodeIds ? { nodeIds: resolvedNodeIds } : {}),
            ...(args.allWinners !== undefined ? { allWinners: Boolean(args.allWinners) } : {}),
            ...(args.writeToRepo !== undefined ? { writeToRepo: Boolean(args.writeToRepo) } : {}),
          };
          const res = await qCall(qs, 'POST', `/api/sessions/${encodeURIComponent(args.sessionId)}/export`, {
            body,
            timeoutMs: 60000,
          });
          return redactValue(res);
        },
      },

      // ── 3. Узлы и файлы сессии (5) ─────────────────────────────────────────────
      {
        name: 'quorum_session_node_add',
        title: 'Добавить гипотезу в сессию',
        description: 'Вручную добавить R&D-гипотезу в дерево сессии.',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            title: { type: 'string', minLength: 1, description: 'Короткое название гипотезы.' },
            hypothesis: { type: 'string', minLength: 1, description: 'Подробное описание гипотезы и способа проверки.' },
            parentId: { type: 'string', description: 'ID родительского узла (по умолчанию n-root).' },
            parentIds: { type: 'array', items: { type: 'string' }, description: 'Массив ID родителей (для гибридного узла).' },
            priority: { type: 'string', enum: ['normal', 'high'], description: 'Приоритет выполнения.' },
            pinnedByUser: { type: 'boolean', description: 'Закрепить узел.' },
            edgeKind: { type: 'string', enum: ['branch', 'deepen', 'hybrid'], description: 'Тип связи в дереве R&D: branch (новая ветка), deepen (углубление), hybrid (объединение).' },
            targetFiles: { type: 'array', items: { type: 'string' }, description: 'Список целевых файлов области исследования.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId', 'title', 'hypothesis'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const body = {
            title: args.title,
            hypothesis: args.hypothesis,
            ...(args.parentId ? { parentId: args.parentId } : {}),
            ...(Array.isArray(args.parentIds) ? { parentIds: args.parentIds } : {}),
            ...(args.priority ? { priority: args.priority } : {}),
            ...(args.pinnedByUser !== undefined ? { pinnedByUser: Boolean(args.pinnedByUser) } : {}),
            ...(args.edgeKind ? { edgeKind: args.edgeKind } : {}),
            ...(Array.isArray(args.targetFiles) ? { targetFiles: args.targetFiles } : {}),
          };
          const res = await qCall(qs, 'POST', `/api/sessions/${encodeURIComponent(args.sessionId)}/nodes`, { body });
          return redactValue(res);
        },
      },
      {
        name: 'quorum_session_node_update',
        title: 'Обновить узел сессии',
        description: 'Изменить статус (queued/promising/winner/dead), приоритет, закрепление, текст или targetFiles узла сессии.',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            nodeId: { type: 'string', minLength: 1, description: 'ID узла.' },
            status: { type: 'string', enum: ['queued', 'promising', 'winner', 'dead'], description: 'Новый статус узла.' },
            priority: { type: 'string', enum: ['normal', 'high'], description: 'Приоритет узла.' },
            pinnedByUser: { type: 'boolean', description: 'Закрепить/открепить узел.' },
            title: { type: 'string', description: 'Новое название узла.' },
            hypothesis: { type: 'string', description: 'Обновлённое описание.' },
            deadReason: { type: 'string', description: 'Причина закрытия ветки (для dead).' },
            verdict: { type: 'string', description: 'Комментарий/вердикт.' },
            targetFiles: { type: 'array', items: { type: 'string' }, description: 'Обновлённый список targetFiles.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId', 'nodeId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const body = {};
          for (const k of ['status', 'priority', 'pinnedByUser', 'title', 'hypothesis', 'deadReason', 'verdict', 'targetFiles']) {
            if (args[k] !== undefined) body[k] = args[k];
          }
          const res = await qCall(
            qs,
            'PATCH',
            `/api/sessions/${encodeURIComponent(args.sessionId)}/nodes/${encodeURIComponent(args.nodeId)}`,
            { body }
          );
          return redactValue(res);
        },
      },
      {
        name: 'quorum_session_node_crossover',
        title: 'Скрестить два узла',
        description: 'Создать hybrid/crossover-узел в сессии, объединяющий подходы двух выбранных родительских ветвей.',
        mode: 'write',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            parentIdA: { type: 'string', minLength: 1, description: 'ID первого родительского узла.' },
            parentIdB: { type: 'string', minLength: 1, description: 'ID второго родительского узла.' },
            title: { type: 'string', description: 'Название объединённого узла.' },
            hypothesis: { type: 'string', description: 'Описание идеи объединения.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId', 'parentIdA', 'parentIdB'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const res = await qCall(qs, 'POST', `/api/sessions/${encodeURIComponent(args.sessionId)}/crossover`, {
            body: {
              parentIdA: args.parentIdA,
              parentIdB: args.parentIdB,
              ...(args.title ? { title: args.title } : {}),
              ...(args.hypothesis ? { hypothesis: args.hypothesis } : {}),
            },
          });
          return redactValue(res);
        },
      },
      {
        name: 'quorum_session_files_list',
        title: 'Файлы worktree сессии',
        description: 'Показать дерево и список файлов внутри изолированного worktree сессии.',
        mode: 'read',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            path: { type: 'string', description: 'Относительный подкаталог внутри worktree.' },
            depth: { type: 'integer', minimum: 1, maximum: 8, description: 'Глубина обхода дерева (по умолчанию 4).' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const params = new URLSearchParams();
          if (args.path) params.set('path', args.path);
          if (args.depth !== undefined) params.set('depth', String(args.depth));
          const qStr = params.toString();
          const res = await qCall(qs, 'GET', `/api/sessions/${encodeURIComponent(args.sessionId)}/files${qStr ? `?${qStr}` : ''}`);
          return redactValue(res);
        },
      },
      {
        name: 'quorum_session_file_read',
        title: 'Прочитать файл worktree сессии',
        description: 'Безопасно прочитать файл из изолированного worktree сессии (до 64 КБ).',
        mode: 'read',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID сессии.' },
            path: { type: 'string', minLength: 1, description: 'Относительный путь к файлу (например experiments/n-1/run.py или src/app.js).' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId', 'path'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const res = await qCall(
            qs,
            'GET',
            `/api/sessions/${encodeURIComponent(args.sessionId)}/file?path=${encodeURIComponent(args.path)}`
          );
          return redactValue(res);
        },
      },

      // ── 4. Отделы и таланты (7) ──────────────────────────────────────────────
      {
        name: 'quorum_talent_list',
        title: 'Штат и модели Quorum',
        description: 'Показать сотрудников, роли, рейтинги и доступных провайдеров/моделей Quorum.',
        mode: 'read',
        resourceType: 'none',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        extractResource: () => ({ type: 'none', id: null, discovery: true }),
        async handler(_args, ctx) {
          const qs = requireQuorumService(ctx);
          const [talentData, providersData] = await Promise.all([
            qCall(qs, 'GET', '/api/talent'),
            qCall(qs, 'GET', '/api/providers').catch(() => null),
          ]);
          const roles =
            Array.isArray(talentData.roles) && talentData.roles.length
              ? talentData.roles
              : Array.isArray(talentData.talent?.activeEmployees)
                ? talentData.talent.activeEmployees.map((e) => ({
                    id: e.roleId,
                    employeeId: e.id,
                    name: e.name,
                    alias: e.alias,
                    enabled: e.enabled !== false,
                    provider: e.provider || '',
                    model: e.model || '',
                  }))
                : [];
          return redactValue({
            ok: true,
            talent: talentData.talent || null,
            roles,
            providers: providersData ? providersData.providers || [] : [],
          });
        },
      },
      {
        name: 'quorum_talent_hire',
        title: 'Нанять сотрудника Quorum',
        description: 'Нанять нового ИИ-специалиста в пул талантов Quorum.',
        mode: 'write',
        resourceType: 'none',
        inputSchema: {
          type: 'object',
          properties: {
            roleId: { type: 'string', minLength: 1, description: 'ID роли (lead, architect, executor, qa, researcher и др.).' },
            name: { type: 'string', minLength: 1, description: 'Отображаемое имя сотрудника.' },
            alias: { type: 'string', description: 'Короткий @алиас.' },
            avatar: { type: 'string', description: 'Emoji-аватар.' },
            color: { type: 'string', description: 'HEX-цвет бейджа.' },
            short: { type: 'string', description: 'Короткая метка роли (2–5 символов).' },
            specialty: { type: 'string', description: 'Специализация сотрудника.' },
            dnaPrompt: { type: 'string', description: 'Системный DNA-промпт роли.' },
            provider: { type: 'string', description: 'Провайдер ИИ (antigravity, codex, claude).' },
            model: { type: 'string', description: 'ID модели провайдера.' },
            temporary: { type: 'boolean', description: 'Временный найм.' },
          },
          required: ['roleId', 'name'],
          additionalProperties: false,
        },
        extractResource: () => ({ type: 'none', id: null, discovery: true }),
        async handler(args, ctx) {
          const qs = requireQuorumService(ctx);
          const res = await qCall(qs, 'POST', '/api/talent/hire', { body: args });
          return redactValue({ ok: true, employee: res.employee || null });
        },
      },
      {
        name: 'quorum_talent_update',
        title: 'Обновить сотрудника Quorum',
        description: 'Изменить имя, специализацию, DNA-промпт, провайдера/модель или активность сотрудника.',
        mode: 'write',
        resourceType: 'none',
        inputSchema: {
          type: 'object',
          properties: {
            employeeId: { type: 'string', minLength: 1, description: 'ID сотрудника из quorum_talent_list.' },
            name: { type: 'string', description: 'Новое имя сотрудника.' },
            specialty: { type: 'string', description: 'Обновлённая специализация.' },
            dnaPrompt: { type: 'string', description: 'Обновлённый DNA-промпт.' },
            provider: { type: 'string', description: 'Провайдер ИИ (antigravity, codex, claude).' },
            model: { type: 'string', description: 'ID модели провайдера.' },
            enabled: { type: 'boolean', description: 'Включить или отключить специалиста.' },
          },
          required: ['employeeId'],
          additionalProperties: false,
        },
        extractResource: () => ({ type: 'none', id: null, discovery: true }),
        async handler(args, ctx) {
          const qs = requireQuorumService(ctx);
          const { employeeId, ...patch } = args;
          const res = await qCall(qs, 'PATCH', `/api/talent/${encodeURIComponent(employeeId)}`, { body: patch });
          return redactValue({ ok: true, employee: res.employee || null });
        },
      },
      {
        name: 'quorum_departments_list',
        title: 'Отделы Quorum',
        description: 'Получить список отделов Quorum и встроенных шаблонов отделов.',
        mode: 'read',
        resourceType: 'none',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        extractResource: () => ({ type: 'none', id: null, discovery: true }),
        async handler(_args, ctx) {
          const qs = requireQuorumService(ctx);
          const data = await qCall(qs, 'GET', '/api/departments');
          return redactValue({
            ok: true,
            departments: data.departments || [],
            templates: data.templates || [],
          });
        },
      },
      {
        name: 'quorum_department_create',
        title: 'Создать отдел Quorum',
        description: 'Создать новый отдел с миссией, руководителем, участниками и настройками по умолчанию.',
        mode: 'write',
        resourceType: 'none',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1, description: 'Название отдела.' },
            icon: { type: 'string', description: 'Emoji-иконка отдела.' },
            color: { type: 'string', description: 'HEX-цвет отдела.' },
            mission: { type: 'string', description: 'Миссия и специализация отдела.' },
            preferredRoles: { type: 'array', items: { type: 'string' }, description: 'ID ролей для автоподбора участников.' },
            head: DEPT_HEAD_SCHEMA,
            members: { type: 'array', items: DEPT_MEMBER_SCHEMA, description: 'Явный список участников отдела.' },
            defaults: DEPT_DEFAULTS_SCHEMA,
          },
          required: ['name'],
          additionalProperties: false,
        },
        extractResource: () => ({ type: 'none', id: null, discovery: true }),
        async handler(args, ctx) {
          const qs = requireQuorumService(ctx);
          const res = await qCall(qs, 'POST', '/api/departments', { body: args });
          return redactValue({ ok: true, department: res.department || null });
        },
      },
      {
        name: 'quorum_department_update',
        title: 'Обновить отдел Quorum',
        description: 'Изменить название, иконку, цвет, миссию, руководителя, состав участников или настройки отдела.',
        mode: 'write',
        resourceType: 'none',
        inputSchema: {
          type: 'object',
          properties: {
            departmentId: { type: 'string', minLength: 1, description: 'ID отдела из quorum_departments_list.' },
            name: { type: 'string', description: 'Новое название отдела.' },
            icon: { type: 'string', description: 'Emoji-иконка отдела.' },
            color: { type: 'string', description: 'HEX-цвет отдела.' },
            mission: { type: 'string', description: 'Обновлённая миссия отдела.' },
            head: DEPT_HEAD_SCHEMA,
            members: { type: 'array', items: DEPT_MEMBER_SCHEMA, description: 'Полный обновлённый состав участников отдела.' },
            defaults: DEPT_DEFAULTS_SCHEMA,
          },
          required: ['departmentId'],
          additionalProperties: false,
        },
        extractResource: () => ({ type: 'none', id: null, discovery: true }),
        async handler(args, ctx) {
          const qs = requireQuorumService(ctx);
          const { departmentId, ...patch } = args;
          const res = await qCall(qs, 'PATCH', `/api/departments/${encodeURIComponent(departmentId)}`, { body: patch });
          return redactValue({ ok: true, department: res.department || null });
        },
      },
      {
        name: 'quorum_department_manage',
        title: 'Нанять в отдел или клонировать отдел',
        description: 'Нанять нового специалиста прямо в отдел (action="hire_member") или клонировать отдел (action="clone").',
        mode: 'write',
        resourceType: 'none',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['hire_member', 'clone'], description: 'Действие: hire_member или clone.' },
            departmentId: { type: 'string', minLength: 1, description: 'ID целевого/исходного отдела.' },
            roleId: { type: 'string', description: 'ID роли нового сотрудника (обязателен для action="hire_member").' },
            name: { type: 'string', description: 'Имя сотрудника (для hire_member) или название клона (для clone).' },
            alias: { type: 'string', description: '@алиас сотрудника.' },
            avatar: { type: 'string', description: 'Emoji-аватар.' },
            color: { type: 'string', description: 'HEX-цвет.' },
            short: { type: 'string', description: 'Короткая метка роли.' },
            specialty: { type: 'string', description: 'Базовая специализация.' },
            dnaPrompt: { type: 'string', description: 'Базовый DNA-промпт.' },
            localSpecialtyOverride: { type: 'string', description: 'Локальная специализация в отделе.' },
            localDnaOverride: { type: 'string', description: 'Дополнительный DNA-промпт в отделе.' },
            provider: { type: 'string', description: 'Провайдер ИИ (antigravity, codex, claude).' },
            model: { type: 'string', description: 'ID модели провайдера.' },
            scope: { type: 'string', enum: ['department', 'global'], description: 'Область видимости сотрудника.' },
            mode: { type: 'string', enum: ['shared', 'fork'], description: 'Для clone: shared (общие сотрудники) или fork (копии сотрудников).' },
            icon: { type: 'string', description: 'Для clone: emoji-иконка клона.' },
            mission: { type: 'string', description: 'Для clone: миссия клона.' },
          },
          required: ['action', 'departmentId'],
          additionalProperties: false,
        },
        extractResource: (args) => ({
          type: 'none',
          id: null,
          discovery: true,
          action: args && args.action ? String(args.action).trim() : '',
        }),
        async handler(args, ctx) {
          const qs = requireQuorumService(ctx);
          const did = encodeURIComponent(args.departmentId);
          if (args.action === 'hire_member') {
            if (!args.roleId || !args.name) {
              throw new Error('Для hire_member требуются roleId и name');
            }
            const { action: _a, departmentId: _d, ...body } = args;
            const res = await qCall(qs, 'POST', `/api/departments/${did}/members/hire`, { body });
            return redactValue({ ok: true, employee: res.employee || null, department: res.department || null });
          }
          if (args.action === 'clone') {
            const body = {};
            for (const k of ['name', 'mode', 'icon', 'color', 'mission']) {
              if (args[k] !== undefined) body[k] = args[k];
            }
            const res = await qCall(qs, 'POST', `/api/departments/${did}/clone`, { body });
            return redactValue({ ok: true, department: res.department || null });
          }
          throw new Error(`Неизвестное action для quorum_department_manage: ${args.action}`);
        },
      },

      // ── 5. Доска v2, Память v2 и Инкубатор (6) ───────────────────────────────
      {
        name: 'quorum_board_list',
        title: 'Проектная Доска v2',
        description: 'Получить карточки канбан-доски проекта (backlog, in_progress, review, done, rejected).',
        mode: 'read',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            column: { type: 'string', enum: ['backlog', 'in_progress', 'review', 'done', 'rejected'], description: 'Фильтр колонки Доски.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          const colParam = args.column ? `?column=${encodeURIComponent(args.column)}` : '';
          const res = await qCall(qs, 'GET', `/api/projects/${encodeURIComponent(quorumProject.id)}/board${colParam}`);
          return redactValue({
            ok: true,
            projectId: quorumProject.id,
            cards: Array.isArray(res.cards) ? res.cards.slice(0, 150) : [],
          });
        },
      },
      {
        name: 'quorum_board_manage',
        title: 'Управление Доской v2',
        description: 'Создать, обновить, удалить карточку Доски v2, запустить по ней R&D-сессию (launch), принять в Готово с записью в Память (accept) или отклонить с сохранением причины в Память (reject).',
        mode: 'write',
        resourceType: 'project',
        timeoutMs: 120000,
        inputSchema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['add', 'update', 'delete', 'launch', 'accept', 'reject'],
              description: 'Действие: add, update, delete, launch, accept или reject.',
            },
            cardId: { type: 'string', description: 'ID карточки (обязателен для update, delete, launch, accept, reject).' },
            title: { type: 'string', maxLength: 120, description: 'Заголовок карточки.' },
            body: { type: 'string', description: 'Подробное описание задачи.' },
            criteria: { type: 'string', description: 'Критерии приёмки.' },
            column: {
              type: 'string',
              enum: ['backlog', 'in_progress', 'review', 'done', 'rejected'],
              description: 'Колонка Доски v2.',
            },
            priority: { type: 'string', enum: ['low', 'normal', 'high'], description: 'Приоритет карточки.' },
            departmentIds: { type: 'array', items: { type: 'string' }, description: 'Закреплённые отделы для карточки.' },
            pinned: { type: 'boolean', description: 'Закрепить карточку.' },
            autoStart: { type: 'boolean', description: 'Для launch: сразу запустить выполнение шагов.' },
            note: { type: 'string', description: 'Для accept: заметка при приёмке.' },
            reason: { type: 'string', description: 'Для reject: причина отклонения (автоматически запишется в barriers Памяти).' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['action'],
          additionalProperties: false,
        },
        extractResource: extractProjectResourceWithAction((a) => (a && a.action) || ''),
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          const pid = encodeURIComponent(quorumProject.id);
          const base = `/api/projects/${pid}/board`;
          const action = args.action;

          if (action === 'add') {
            if (!args.title) throw new Error('Для add требуется title');
            const body = { title: args.title };
            for (const k of ['body', 'criteria', 'column', 'priority', 'departmentIds', 'pinned']) {
              if (args[k] !== undefined) body[k] = args[k];
            }
            return redactValue(await qCall(qs, 'POST', base, { body }));
          }

          if (!args.cardId) {
            throw new Error(`Для action="${action}" требуется cardId`);
          }
          const cid = encodeURIComponent(args.cardId);

          if (action === 'update') {
            const body = {};
            for (const k of ['title', 'body', 'criteria', 'column', 'priority', 'departmentIds', 'pinned']) {
              if (args[k] !== undefined) body[k] = args[k];
            }
            return redactValue(await qCall(qs, 'PATCH', `${base}/${cid}`, { body }));
          }
          if (action === 'delete') {
            return redactValue(await qCall(qs, 'DELETE', `${base}/${cid}`));
          }
          if (action === 'launch') {
            const body = {};
            for (const k of ['title', 'criteria', 'departmentIds', 'autoStart']) {
              if (args[k] !== undefined) body[k] = args[k];
            }
            return redactValue(await qCall(qs, 'POST', `${base}/${cid}/launch`, { body, timeoutMs: 60000 }));
          }
          if (action === 'accept') {
            return redactValue(
              await qCall(qs, 'POST', `${base}/${cid}/accept`, {
                body: { note: args.note || '' },
                timeoutMs: 120000,
              })
            );
          }
          if (action === 'reject') {
            return redactValue(
              await qCall(qs, 'POST', `${base}/${cid}/reject`, {
                body: { reason: args.reason || '' },
              })
            );
          }
          throw new Error(`Неизвестное действие quorum_board_manage: ${action}`);
        },
      },
      {
        name: 'quorum_memory_get',
        title: '4-полочная Память проекта',
        description: 'Получить паспорт и Память проекта (rules, barriers, buildingBlocks, environment, ключевые файлы, стек).',
        mode: 'read',
        resourceType: 'project',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          const res = await qCall(qs, 'GET', `/api/projects/${encodeURIComponent(quorumProject.id)}/memory`);
          const { memory: _dupMemory, ...compact } = res && typeof res === 'object' ? res : {};
          return redactValue({ ...compact, knowledge: res?.knowledge || res?.memory || null });
        },
      },
      {
        name: 'quorum_memory_manage',
        title: 'Управление Памятью проекта',
        description: 'Пересканировать репозиторий и почистить битые пути (rescan), добавить/удалить/закрепить записи в 4 полках (patch), синхронизировать AGENTS.md (sync_agents) или перенести итоги сессии в Память проекта (promote_from_session).',
        mode: 'write',
        resourceType: 'project',
        timeoutMs: 90000,
        inputSchema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['rescan', 'patch', 'sync_agents', 'promote_from_session'],
              description: 'Действие: rescan, patch, sync_agents или promote_from_session.',
            },
            sessionId: { type: 'string', description: 'Для promote_from_session: ID сессии.' },
            nodeIds: { type: 'array', items: { type: 'string' }, description: 'Для promote_from_session: список ID узлов.' },
            addRules: { type: 'array', items: { type: 'string' }, description: 'Добавить правила/соглашения (rules).' },
            addBarriers: { type: 'array', items: { type: 'string' }, description: 'Добавить грабли/запреты (barriers).' },
            addBuildingBlocks: { type: 'array', items: { type: 'string' }, description: 'Добавить рабочие кирпичики (buildingBlocks).' },
            addEnvQuirks: { type: 'array', items: { type: 'string' }, description: 'Добавить факты окружения (environment).' },
            remove: { type: 'array', items: { type: 'string' }, description: 'Тексты или ID записей для удаления.' },
            pin: { type: 'array', items: { type: 'string' }, description: 'Тексты или ID записей для закрепления (pinned: true).' },
            unpin: { type: 'array', items: { type: 'string' }, description: 'Тексты или ID записей для открепления.' },
            keyFiles: { type: 'array', items: { type: 'string' }, description: 'Добавить ключевые файлы проекта.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['action'],
          additionalProperties: false,
        },
        extractResource: extractProjectResourceWithAction((a) => a && a.action),
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          const pid = encodeURIComponent(quorumProject.id);
          const action = args.action;

          if (action === 'rescan') {
            return redactValue(await qCall(qs, 'POST', `/api/projects/${pid}/memory/rescan`, { body: {}, timeoutMs: 60000 }));
          }
          if (action === 'sync_agents') {
            return redactValue(await qCall(qs, 'POST', `/api/projects/${pid}/memory/sync-agents`, { body: {} }));
          }
          if (action === 'promote_from_session') {
            if (!args.sessionId) throw new Error('Для promote_from_session требуется sessionId');
            await assertSessionOwned(qs, args.sessionId, quorumProject.id);
            return redactValue(
              await qCall(qs, 'POST', `/api/projects/${pid}/memory/promote-from-session`, {
                body: {
                  sessionId: args.sessionId,
                  ...(Array.isArray(args.nodeIds) ? { nodeIds: args.nodeIds } : {}),
                },
              })
            );
          }
          if (action === 'patch') {
            const body = {};
            for (const k of ['addRules', 'addBarriers', 'addBuildingBlocks', 'addEnvQuirks', 'remove', 'pin', 'unpin', 'keyFiles']) {
              if (Array.isArray(args[k])) body[k] = args[k];
            }
            return redactValue(await qCall(qs, 'POST', `/api/projects/${pid}/memory/patch`, { body }));
          }
          throw new Error(`Неизвестное действие quorum_memory_manage: ${action}`);
        },
      },
      {
        name: 'quorum_incubator_promote',
        title: 'Вырастить проект из Инкубатора',
        description: 'Создать новый git-проект в рабочей папке LiteEditor из идеи или сессии Инкубатора идей (с переносом прототипов, IDEA.md и карточек Доски).',
        mode: 'write',
        resourceType: 'none',
        timeoutMs: 90000,
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 64, description: 'Название нового проекта.' },
            description: { type: 'string', description: 'Краткое описание идеи/проекта.' },
            template: {
              type: 'string',
              enum: ['blank', 'static-web', 'node-esm', 'python-app', 'web', 'node', 'python'],
              default: 'blank',
              description: 'Шаблон структуры нового проекта.',
            },
            parentDir: { type: 'string', description: 'Явный путь к родительской папке проекта.' },
            rootId: { type: 'string', description: 'ID рабочей папки из workspaceRoots Quorum.' },
            sessionId: { type: 'string', description: 'ID сессии Инкубатора, отчёт и файлы которой перенести в новый проект.' },
            copyBoardCards: { type: 'boolean', default: true, description: 'Перенести ли карточки Доски Инкубатора в новый проект.' },
            departmentIds: { type: 'array', items: { type: 'string' }, description: 'Список ID отделов нового проекта.' },
            defaultDepartmentId: { type: 'string', description: 'ID основного отдела.' },
            activate: { type: 'boolean', default: false, description: 'Переключить активную вкладку UI Quorum (по умолчанию false).' },
          },
          required: ['name'],
          additionalProperties: false,
        },
        extractResource: () => ({ type: 'none', id: null, discovery: true }),
        async handler(args, ctx) {
          const qs = requireQuorumService(ctx);
          const resolveReal = (p) => {
            const clean = String(p || '').trim();
            if (!clean) return '';
            try {
              return fs.realpathSync(clean);
            } catch (_) {
              return path.resolve(clean);
            }
          };

          if (args.parentDir) {
            const projData = await qCall(qs, 'GET', '/api/projects').catch(() => ({}));
            const rootCandidates = [
              ...((projData.workspaceRoots || []).map((r) => r && r.path).filter(Boolean)),
              ...listProjectsList(ctx.deps).map((p) => path.dirname(path.resolve(p.path))),
            ];
            const allowedRoots = [...new Set(rootCandidates.map(resolveReal).filter(Boolean))];
            const targetParent = resolveReal(args.parentDir);
            const insideAllowed = Boolean(targetParent) && allowedRoots.some((rootDir) => isPathInsideOrSame(rootDir, targetParent));
            if (!insideAllowed) {
              throw new Error('parentDir находится за пределами разрешённых рабочих папок (workspaceRoots / проектов LiteEditor)');
            }
          }

          if (args.sessionId) {
            const sessData = await qCall(qs, 'GET', `/api/sessions/${encodeURIComponent(String(args.sessionId).trim())}`);
            const sessObj = (sessData && (sessData.session || sessData.lab)) || null;
            if (!sessObj) {
              throw new Error(`Сессия «${args.sessionId}» не найдена`);
            }
            const isIncubatorSess =
              sessObj.projectId === 'quorum-incubator' ||
              sessObj.contextMode === 'sandbox' ||
              sessObj.contextMode === 'incubator';
            if (!isIncubatorSess) {
              throw new Error('quorum_incubator_promote допускает только сессии Инкубатора идей');
            }
          }

          const body = {
            ...args,
            ...(args.sessionId ? { labId: args.sessionId } : {}),
            ...(args.copyBoardCards !== undefined ? { copyBoard: Boolean(args.copyBoardCards) } : {}),
            activate: args.activate === true,
          };
          const res = await qCall(qs, 'POST', '/api/incubator/promote', {
            body,
            timeoutMs: 60000,
          });
          return redactValue({
            ok: true,
            project: summarizeProjectCompact(res.project),
            repoPath: res.repoPath || '',
            copiedFiles: Array.isArray(res.copiedFiles) ? res.copiedFiles : [],
          });
        },
      },
      {
        name: 'quorum_incubator_adopt_session',
        title: 'Перенести сессию в Инкубатор',
        description: 'Перенести или клонировать существующую сессию проекта в пространство Инкубатора идей.',
        mode: 'write',
        resourceType: 'project',
        timeoutMs: 90000,
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', minLength: 1, description: 'ID переносимой сессии.' },
            mode: {
              type: 'string',
              enum: ['move', 'clone'],
              default: 'move',
              description: 'move — перенести саму сессию в Инкубатор; clone — создать независимую копию в Инкубаторе.',
            },
            title: { type: 'string', maxLength: 120, description: 'Новое название перенесённой сессии.' },
            projectId: { type: 'string', description: PROJECT_ID_DESC },
            selfMode: { type: 'boolean', description: SELF_MODE_DESC },
            incubatorMode: { type: 'boolean', description: INCUBATOR_MODE_DESC },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
        extractResource: extractProjectResource,
        async handler(args, ctx) {
          const { qs, quorumProject } = await resolveQuorumProject(args, ctx);
          await assertSessionOwned(qs, args.sessionId, quorumProject.id);
          const res = await qCall(qs, 'POST', '/api/incubator/adopt-session', {
            body: {
              sessionId: args.sessionId,
              mode: args.mode === 'clone' ? 'clone' : 'move',
              ...(args.title ? { title: args.title } : {}),
            },
            timeoutMs: 90000,
          });
          return redactValue({
            ok: true,
            session: summarizeSession(res.session || res.lab),
            sandboxDir: res.sandboxDir || '',
            adoptedFrom: res.adoptedFrom || null,
          });
        },
      },
    ],
  });
}

module.exports = { createQuorumPack };
