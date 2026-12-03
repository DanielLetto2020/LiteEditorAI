import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRollingBackup, listBackups, restoreBackup } from './backup-manager.mjs';
import { loadConfig } from './config.mjs';
import { formatTimeLabel, makeError } from './errors.mjs';
import { syncProjectConfigAndBoard } from './project-workspace.mjs';

/**
 * Простая шина SSE-событий и системных логов Quorum v3.
 */
export class EventBus {
  constructor() {
    this.subscribers = new Set();
    this.logs = [];
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  broadcast(event, data) {
    for (const fn of this.subscribers) {
      try {
        fn(event, data);
      } catch {
        // ignore closed listener
      }
    }
  }

  log(level, source, text, sessionId = null) {
    const nowIso = new Date().toISOString();
    const entry = {
      ts: nowIso,
      time: formatTimeLabel(nowIso),
      level: level || 'info',
      source: source || 'SYS',
      text: String(text || '').slice(0, 500),
      sessionId: sessionId || null,
    };
    this.logs.push(entry);
    if (this.logs.length > 250) {
      this.logs = this.logs.slice(-250);
    }
    this.broadcast('log', entry);
    return entry;
  }
}

/**
 * Координатор состояния и сервисов Quorum v3 (единая точка без legacy-офиса).
 */
export class QuorumHub {
  constructor({
    projectStore,
    boardStore = null,
    sessionStore = null,
    departmentStore = null,
    talentPool = null,
    knowledgeStore = null,
    workspaceGit = null,
    sessionEngine = null,
    bus = null,
  } = {}) {
    this.projectStore = projectStore;
    this.boardStore = boardStore;
    this.sessionStore = sessionStore;
    this.departmentStore = departmentStore;
    this.talentPool = talentPool;
    this.knowledgeStore = knowledgeStore;
    this.workspaceGit = workspaceGit;
    this.sessionEngine = sessionEngine;
    this.bus = bus || new EventBus();
    this.cachedTalentState = null;
  }

  _storageCfg() {
    if (typeof this.projectStore?._storageCfg === 'function') {
      return this.projectStore._storageCfg();
    }
    return loadConfig();
  }

  subscribe(listener) {
    return this.bus.subscribe(listener);
  }

  broadcast(event, data) {
    this.bus.broadcast(event, data);
  }

  log(level, source, text, sessionId = null) {
    return this.bus.log(level, source, text, sessionId);
  }

  updateProject(projectId, patch = {}) {
    const proj = this.projectStore.updateProjectSettings(projectId, patch);
    syncProjectConfigAndBoard(proj, this._storageCfg()).catch(() => {});
    const summary = this.projectStore.summarizeProject(proj);
    this.broadcast('project_updated', { project: summary });
    return { ok: true, project: summary };
  }

  getEffectiveWorkspaceRoots() {
    if (typeof this.workspaceGit?.getEffectiveWorkspaceRoots === 'function') {
      return this.workspaceGit.getEffectiveWorkspaceRoots();
    }
    return this.projectStore?.getWorkspaceRoots?.() || [];
  }

  updateWorkspaceRoots(rawRoots = []) {
    for (const r of Array.isArray(rawRoots) ? rawRoots : []) {
      const p = String(r?.path || '').trim();
      if (!p) continue;
      const resolved = path.resolve(p);
      let isDir = false;
      try {
        isDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) {
        throw makeError(`Папка "${resolved}" не найдена или не является каталогом`, 400);
      }
    }
    const roots = this.projectStore.setWorkspaceRoots(rawRoots);
    this.broadcast('workspace_roots_updated', { workspaceRoots: roots });
    return { ok: true, workspaceRoots: roots };
  }

  async _ensureKnowledge(project) {
    if (!project || !this.knowledgeStore) return null;
    const kn = await this.knowledgeStore.ensureProjectKnowledge({
      id: project.id,
      name: project.name,
      path: project.repoPath,
    });
    return kn;
  }

  async getProjectKnowledge(projectId) {
    const project = this.projectStore.getProject(projectId);
    const kn = await this._ensureKnowledge(project);
    return { ok: true, knowledge: kn };
  }

  async rescanProjectKnowledge(projectId) {
    const project = this.projectStore.getProject(projectId);
    const kn =
      typeof this.knowledgeStore.rescanAndPrune === 'function'
        ? await this.knowledgeStore.rescanAndPrune({ id: project.id, name: project.name, path: project.repoPath })
        : await this.knowledgeStore.rescan({ id: project.id, name: project.name, path: project.repoPath });
    this.broadcast('knowledge_updated', { projectId: project.id, knowledge: kn });
    return { ok: true, knowledge: kn };
  }

  async patchProjectKnowledge(projectId, patchPayload = {}, updatedBy = 'user') {
    const project = this.projectStore.getProject(projectId);
    const res = await this.knowledgeStore.patch(
      { id: project.id, name: project.name, path: project.repoPath },
      patchPayload,
      { updatedBy }
    );
    if (res?.knowledge) {
      if (project.repoPath) {
        await this.knowledgeStore
          .exportToProjectRepo({ id: project.id, name: project.name, path: project.repoPath }, this._storageCfg())
          .catch(() => {});
      }
      this.broadcast('knowledge_updated', { projectId: project.id, knowledge: res.knowledge });
    }
    return { ok: true, knowledge: res?.knowledge || null, changed: Boolean(res?.changed) };
  }

  async syncProjectAgentsMd(projectId) {
    const project = this.projectStore.getProject(projectId);
    const res = await this.knowledgeStore.syncToAgentsMd({
      id: project.id,
      name: project.name,
      path: project.repoPath,
    });
    return { ok: true, path: res.path, relativePath: res.relativePath, knowledge: res.knowledge };
  }

  async getTalentState() {
    if (!this.talentPool) return null;
    this.cachedTalentState = await this.talentPool.getState();
    this.departmentStore?.ensureInitialized?.(this.cachedTalentState);
    return this.cachedTalentState;
  }

  async updateTalentSettings(patch = {}) {
    this.cachedTalentState = await this.talentPool.updateSettings(patch);
    this.broadcast('talent_updated', { talent: this.cachedTalentState });
    return { ok: true, talent: this.cachedTalentState };
  }

  async hireTalent(input = {}) {
    try {
      const res = await this.talentPool.hireEmployee(input, { temporary: Boolean(input.temporary) });
      this.cachedTalentState = res.state;
      this.broadcast('talent_updated', { talent: this.cachedTalentState });
      return { ok: true, employee: res.employee, backup: res.backup, talent: this.cachedTalentState };
    } catch (err) {
      throw makeError(err.message || 'Не удалось нанять сотрудника', 400);
    }
  }

  async updateTalentEmployee(employeeId, patch = {}) {
    try {
      const res = await this.talentPool.updateEmployeeDna(employeeId, patch);
      this.cachedTalentState = res.state;
      this.broadcast('talent_updated', { talent: this.cachedTalentState });
      return { ok: true, employee: res.employee, talent: this.cachedTalentState };
    } catch (err) {
      throw makeError(err.message || 'Сотрудник не найден', 404);
    }
  }

  async applyTalentPreset(presetId = 'default') {
    const cfg = this._storageCfg();
    await createRollingBackup({ dataDir: cfg.dataDir, backupsDir: cfg.backupsDir, label: `preset-${presetId}` }).catch(() => {});
    try {
      const res = await this.talentPool.applyTeamPreset(presetId);
      this.cachedTalentState = res.state;
      this.broadcast('talent_updated', { talent: this.cachedTalentState });
      return { ok: true, preset: res.preset, talent: this.cachedTalentState };
    } catch (err) {
      throw makeError(err.message || 'Не удалось применить профиль команды', 400);
    }
  }

  async exportTalent() {
    const snapshot = await this.talentPool.exportSnapshot();
    return { ok: true, snapshot };
  }

  async importTalent(payload) {
    const cfg = this._storageCfg();
    await createRollingBackup({ dataDir: cfg.dataDir, backupsDir: cfg.backupsDir, label: 'pre-talent-import' }).catch(() => {});
    try {
      const state = await this.talentPool.importSnapshot(payload);
      this.cachedTalentState = state;
      this.broadcast('talent_updated', { talent: this.cachedTalentState });
      return { ok: true, talent: this.cachedTalentState };
    } catch (err) {
      throw makeError(err.message || 'Некорректный файл команды', 400);
    }
  }

  async decideHireProposal(proposalId, decision) {
    try {
      const res = await this.talentPool.decideProposal(proposalId, decision);
      this.cachedTalentState = res.state;
      this.broadcast('talent_updated', { talent: this.cachedTalentState });
      return { ok: true, ...res, talent: this.cachedTalentState };
    } catch (err) {
      if (err?.statusCode) throw err;
      const status = /не найден/i.test(String(err?.message || '')) ? 404 : 400;
      throw makeError(err.message || 'Ошибка обработки предложения найма', status);
    }
  }

  async finalizeTempTalent(employeeId, action = 'keep') {
    try {
      const res = await this.talentPool.finalizeTempEmployee(employeeId, action);
      this.cachedTalentState = res.state;
      this.broadcast('talent_updated', { talent: this.cachedTalentState });
      return { ok: true, employee: res.employee, talent: this.cachedTalentState };
    } catch (err) {
      throw makeError(err.message || 'Сотрудник не найден', 404);
    }
  }

  async retireTalent(employeeId, reason = 'Ротация вручную') {
    try {
      const res = await this.talentPool.retireEmployee(employeeId, reason);
      this.cachedTalentState = res.state;
      this.broadcast('talent_updated', { talent: this.cachedTalentState });
      return { ok: true, events: res.events, talent: this.cachedTalentState };
    } catch (err) {
      throw makeError(err.message || 'Не удалось уволить сотрудника', 400);
    }
  }

  _broadcastDepartmentsUpdated() {
    this.broadcast('departments_updated', {
      defaultDepartmentId: this.departmentStore?.state?.defaultDepartmentId || '',
      departments: this.departmentStore?.listDepartments?.() || [],
      templates: this.departmentStore?.listTemplates?.() || [],
    });
  }

  async getDepartmentState() {
    const talent = await this.getTalentState();
    this.departmentStore?.ensureInitialized?.(talent);
    return {
      ok: true,
      defaultDepartmentId: this.departmentStore?.state?.defaultDepartmentId || '',
      departments: this.departmentStore?.listDepartments?.() || [],
      templates: this.departmentStore?.listTemplates?.() || [],
    };
  }

  async createDepartment(payload = {}) {
    const talent = await this.getTalentState();
    const dept = this.departmentStore.createDepartment(payload, talent);
    this._broadcastDepartmentsUpdated();
    return { ok: true, department: dept, ...(await this.getDepartmentState()) };
  }

  async updateDepartment(deptId, patch = {}) {
    await this.getTalentState();
    const dept = this.departmentStore.updateDepartment(deptId, patch);
    this._broadcastDepartmentsUpdated();
    return { ok: true, department: dept, ...(await this.getDepartmentState()) };
  }

  async cloneDepartment(sourceId, { name, icon, color, mission, mode = 'shared', targetId = '' } = {}) {
    await this.getTalentState();
    const src = this.departmentStore.getDepartment(sourceId);
    if (!src) throw makeError(`Отдел "${sourceId}" не найден`, 404);
    const modeClean = mode === 'fork' ? 'fork' : 'shared';
    const cleanTargetId =
      targetId ||
      `dept-${String(name || src.slug).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 16) || 'copy'}-${crypto.randomUUID().slice(0, 4)}`;
    if (this.departmentStore.getDepartment(cleanTargetId)) {
      throw makeError(`Отдел с ID "${cleanTargetId}" уже существует`, 409);
    }
    let clonedMap = null;
    if (modeClean === 'fork') {
      const ids = src.members.map((m) => m.employeeId).filter(Boolean);
      clonedMap = await this.talentPool.cloneEmployeesForDepartment(ids, cleanTargetId);
      this.cachedTalentState = await this.talentPool.getState();
      this.broadcast('talent_updated', { talent: this.cachedTalentState });
    }
    const dept = this.departmentStore.cloneDepartment(sourceId, {
      name,
      icon,
      color,
      mission,
      mode: modeClean,
      targetId: cleanTargetId,
      clonedEmployeeMap: clonedMap,
    });
    this._broadcastDepartmentsUpdated();
    return { ok: true, department: dept, talent: this.cachedTalentState, ...(await this.getDepartmentState()) };
  }

  async deleteDepartment(deptId) {
    const targetDept = this.departmentStore.getDepartment(deptId);
    const canonicalId = targetDept?.id || deptId;
    const activeRuns = this.sessionEngine?.activeRuns ? [...this.sessionEngine.activeRuns.values()] : [];
    const used = activeRuns.some((r) => {
      if (!r?.labId) return false;
      let lab = null;
      try {
        lab = this.sessionEngine.store?.getLab?.(r.labId) || null;
      } catch {
        return false;
      }
      return (
        lab?.departmentId === canonicalId ||
        (Array.isArray(lab?.departmentIds) && lab.departmentIds.includes(canonicalId))
      );
    });
    if (used) {
      throw makeError('Нельзя удалить отдел во время его активной работы', 409);
    }
    const res = this.departmentStore.deleteDepartment(canonicalId);
    this._broadcastDepartmentsUpdated();
    return { ok: true, ...res, ...(await this.getDepartmentState()) };
  }

  async hireDepartmentMember(deptId, input = {}) {
    const talent = await this.getTalentState();
    this.departmentStore?.ensureInitialized?.(talent);
    const dept = this.departmentStore.getDepartment(deptId);
    if (!dept) throw makeError(`Отдел "${deptId}" не найден`, 404);
    let hired;
    try {
      hired = await this.talentPool.hireEmployee(
        { ...input, ownerDepartmentId: input.scope === 'global' ? null : dept.id },
        { temporary: Boolean(input.temporary) }
      );
    } catch (err) {
      throw makeError(err?.message || 'Не удалось нанять сотрудника в отдел', err?.statusCode || 400);
    }
    this.cachedTalentState = hired.state;
    const updatedDept = this.departmentStore.addMemberToDepartment(dept.id, {
      employeeId: hired.employee.id,
      roleId: hired.employee.roleId,
      enabled: true,
      localSpecialtyOverride: input.localSpecialtyOverride || '',
      localDnaOverride: input.localDnaOverride || '',
    });
    this.broadcast('talent_updated', { talent: this.cachedTalentState });
    this._broadcastDepartmentsUpdated();
    return {
      ok: true,
      employee: hired.employee,
      department: updatedDept,
      talent: this.cachedTalentState,
      ...(await this.getDepartmentState()),
    };
  }

  getTelemetrySummary() {
    const allSessions = this.sessionStore?.listLabs?.() || [];
    let calls = 0;
    let durationMs = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let cachedTokens = 0;
    let rawTotalTokens = 0;
    for (const s of allSessions) {
      const t = s?.telemetryTotals || {};
      calls += Number(t.agentCalls || 0);
      durationMs += Number(t.totalDurationMs || 0);
      inputTokens += Number(t.inputTokens || 0);
      outputTokens += Number(t.outputTokens || 0);
      thinkingTokens += Number(t.thinkingTokens || 0);
      cachedTokens += Number(t.cachedTokens || 0);
      rawTotalTokens += Number(t.totalTokens || 0);
    }
    const totalTokens = Math.max(rawTotalTokens, inputTokens + outputTokens + thinkingTokens);
    const cacheHitPct = inputTokens > 0 ? Math.min(100, Math.round((cachedTokens / inputTokens) * 100)) : 0;
    return { calls, durationMs, inputTokens, outputTokens, thinkingTokens, cachedTokens, totalTokens, cacheHitPct };
  }

  async listBackups() {
    const cfg = this._storageCfg();
    const backups = await listBackups({ backupsDir: cfg.backupsDir });
    return { ok: true, backups };
  }

  async createBackup(label = 'manual') {
    this.projectStore?.flush?.();
    this.departmentStore?.flush?.();
    this.sessionStore?.flush?.();
    const cfg = this._storageCfg();
    const backup = await createRollingBackup({
      dataDir: cfg.dataDir,
      backupsDir: cfg.backupsDir,
      label,
    });
    return { ok: true, backup };
  }

  async restoreBackup(backupId) {
    const activeRunsSize = this.sessionEngine?.activeRuns?.size || 0;
    if (activeRunsSize > 0) {
      throw makeError('Нельзя восстанавливать бэкап во время работы активной сессии', 409);
    }
    this.projectStore?.cancelPendingSaves?.();
    this.departmentStore?.cancelPendingSaves?.();
    this.sessionStore?.cancelPendingSaves?.();
    await Promise.resolve(this.sessionStore?._saveChain).catch(() => {});
    if (this.boardStore?._mdWriteChains?.size) {
      await Promise.allSettled([...this.boardStore._mdWriteChains.values()]);
    }
    const cfg = this._storageCfg();
    const res = await restoreBackup({
      backupId,
      dataDir: cfg.dataDir,
      backupsDir: cfg.backupsDir,
    });
    this.projectStore?.reloadFromDisk?.();
    this.departmentStore?.reloadFromDisk?.();
    this.sessionStore?.reloadFromDisk?.();
    await this.talentPool?.reloadFromDisk?.().catch(() => null);
    this.broadcast('state_sync', { restoredBackup: backupId });
    return { ok: true, ...res, state: await this.getStateSnapshot() };
  }

  enrichProjectsWithSessionCounts(projects = [], allSessions = null, activeRuns = null) {
    const list = Array.isArray(projects) ? projects : [];
    const sessList = Array.isArray(allSessions) ? allSessions : (this.sessionStore?.listLabs?.() || []);
    const runsList = Array.isArray(activeRuns) ? activeRuns : (this.sessionEngine?.listActiveRuns?.() || []);
    return list.map((p) => {
      if (!p || typeof p !== 'object') return p;
      const pid = String(p.id || '');
      const matchingSessions = sessList.filter((s) => {
        if (!s) return false;
        if (s.projectId === pid) return true;
        if (p.isIncubator && (s.contextMode === 'incubator' || (!s.projectId && s.contextMode === 'sandbox'))) {
          return true;
        }
        return false;
      });
      const activeRunIds = new Set(
        runsList
          .filter((r) => r?.running && (r.projectId === pid || (p.isIncubator && r.contextMode === 'incubator')))
          .map((r) => String(r.labId || ''))
      );
      const runningSessionsCount = matchingSessions.filter(
        (s) => activeRunIds.has(String(s.id || '')) || s.status === 'running'
      ).length || activeRunIds.size;
      const reviewSessionsCount = 0;
      return {
        ...p,
        sessionsCount: matchingSessions.length,
        runningSessionsCount,
        reviewSessionsCount,
      };
    });
  }

  async getStateSnapshot() {
    const cfg = loadConfig();
    const rawProjects = (this.projectStore?.listProjects?.() || []).map((p) => this.projectStore.summarizeProject(p));
    const activeProject = this.projectStore?.getActiveProject?.() || null;
    const rawActiveSummary = activeProject ? this.projectStore.summarizeProject(activeProject) : null;
    const sessions = this.sessionStore?.listLabs?.({ projectId: activeProject?.id || '' }) || [];
    const allSessions = this.sessionStore?.listLabs?.() || [];
    const board = activeProject && this.boardStore ? this.boardStore.listCards(activeProject) : [];
    const talent = await this.getTalentState().catch(() => null);
    const departments = this.departmentStore?.listDepartments?.() || [];
    const knowledge = activeProject ? await this._ensureKnowledge(activeProject).catch(() => null) : null;
    const activeRuns = this.sessionEngine?.listActiveRuns?.() || [];
    const activeRun = this.sessionEngine?.getActiveRunStatus?.() || { running: false };
    const projects = this.enrichProjectsWithSessionCounts(rawProjects, allSessions, activeRuns);
    const activeProjSummary = rawActiveSummary
      ? (projects.find((p) => p.id === rawActiveSummary.id) || this.enrichProjectsWithSessionCounts([rawActiveSummary], allSessions, activeRuns)[0])
      : null;
    return {
      ok: true,
      version: 3,
      embeddedMode: Boolean(cfg.embeddedMode),
      selfDevEnabled: Boolean(cfg.selfDevEnabled),
      selfDevReadOnly: Boolean(cfg.selfDevReadOnly),
      selfRepoDir: cfg.selfRepoDir,
      activeProjectId: activeProject?.id || null,
      activeProject: activeProjSummary,
      isSelfMode: Boolean(activeProject?.isSelf),
      isIncubatorMode: Boolean(activeProject?.isIncubator),
      ...(this.projectStore?.getProjectLayout?.() || {
        projectGroups: this.projectStore?.getProjectGroups?.() || [],
        sectionOrder: [],
        accordions: {},
        favOrder: [],
      }),
      projects,
      sessions,
      labs: allSessions,
      board,
      departments,
      defaultDepartmentId: this.departmentStore?.state?.defaultDepartmentId || '',
      departmentTemplates: this.departmentStore?.listTemplates?.() || [],
      talent,
      knowledge,
      activeRuns,
      activeRun,
      labActiveRun: activeRun,
      telemetrySummary: this.getTelemetrySummary(),
      logs: this.bus.logs.slice(-80),
    };
  }
}
