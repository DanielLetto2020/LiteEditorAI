import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import {
  INCUBATOR_PROJECT_ID,
  makeError,
  resolveIncubatorDir,
  sanitizeBranchName,
} from './errors.mjs';
import { atomicWriteJsonSync, backupCorruptJsonSync } from './fs-utils.mjs';

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function hasOwnRecord(map, key) {
  return Boolean(map && key && !FORBIDDEN_RECORD_KEYS.has(key) && Object.prototype.hasOwnProperty.call(map, key));
}

function safeRealPath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function makeProjectSlug(repoPath) {
  const base = path.basename(repoPath || 'project').toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'project';
  const hash = crypto.createHash('sha1').update(path.resolve(String(repoPath || 'project'))).digest('hex').slice(0, 6);
  return `${base}-${hash}`;
}

/**
 * Атомарное хранилище каталога проектов Quorum v3 (`projects.json`, без legacy-сессий и стикеров).
 */
export class ProjectStore {
  constructor(dataDir = null, opts = {}) {
    this.customDataDir = dataDir && typeof dataDir === 'string' ? dataDir : null;
    this.customFile = typeof opts?.projectsFile === 'string' ? opts.projectsFile : '';
    this.state = {
      version: 3,
      activeProjectId: null,
      workspaceRoots: [],
      projectGroups: [],
      sectionOrder: [],
      accordions: {},
      favOrder: [],
      projects: {},
    };
    this._load();
  }

  _normalizeGroupsList(rawGroups = [], max = 64) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(rawGroups) ? rawGroups : []) {
      const clean = String(raw || '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= max) break;
    }
    return out;
  }

  _normalizeAccordionsMap(rawAcc) {
    if (!rawAcc || typeof rawAcc !== 'object' || Array.isArray(rawAcc)) return {};
    const out = {};
    for (const [k, v] of Object.entries(rawAcc)) {
      const key = String(k || '').trim();
      if (!key) continue;
      out[key] = Boolean(v);
    }
    return out;
  }

  getProjectLayout() {
    return {
      projectGroups: this.getProjectGroups(),
      sectionOrder: this._normalizeGroupsList(this.state.sectionOrder),
      accordions: this._normalizeAccordionsMap(this.state.accordions),
      favOrder: this._normalizeGroupsList(this.state.favOrder, 128),
    };
  }

  getProjectGroups() {
    const out = [];
    const seen = new Set();
    for (const g of this._normalizeGroupsList(this.state.projectGroups)) {
      seen.add(g);
      out.push(g);
    }
    for (const p of Object.values(this.state.projects || {})) {
      const c = String(p?.cat || '').trim();
      if (c && !seen.has(c)) {
        seen.add(c);
        out.push(c);
      }
    }
    return out;
  }

  _storageCfg() {
    const cfg = loadConfig();
    if (!this.customDataDir) return cfg;
    const base = this.customDataDir;
    return {
      ...cfg,
      dataDir: base,
      projectsDataDir: path.join(base, 'projects'),
      projectsFile: path.join(base, 'projects.json'),
      backupsDir: path.join(base, 'backups'),
      knowledgeDir: path.join(base, 'knowledge'),
      worktreesDir: path.join(base, 'worktrees'),
      talentPoolFile: path.join(base, 'talent-pool.json'),
      departmentsFile: path.join(base, 'departments.json'),
      webCacheFile: path.join(base, 'web-cache.json'),
    };
  }

  _filePath() {
    if (this.customFile) return this.customFile;
    const cfg = this._storageCfg();
    return cfg.projectsFile || path.join(cfg.dataDir, 'projects.json');
  }

  _load() {
    const file = this._filePath();
    if (!fs.existsSync(file)) {
      this.state = {
        version: 3,
        activeProjectId: null,
        workspaceRoots: [],
        projectGroups: [],
        sectionOrder: [],
        accordions: {},
        favOrder: [],
        projects: {},
      };
      return this.state;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') {
        const projects = {};
        for (const [id, raw] of Object.entries(parsed.projects)) {
          if (!raw || typeof raw !== 'object') continue;
          const projId = String(raw.id || id);
          if (!projId || FORBIDDEN_RECORD_KEYS.has(id) || FORBIDDEN_RECORD_KEYS.has(projId)) continue;
          const name = String(raw.name || path.basename(raw.repoPath || '') || projId || 'project').trim();
          const rawCat = raw.cat !== undefined ? raw.cat : raw.category;
          const cleanCat = rawCat !== undefined && rawCat !== null && String(rawCat).trim() ? String(rawCat).trim() : null;
          projects[projId] = {
            id: projId,
            slug: String(raw.slug || projId),
            name,
            repoPath: String(raw.repoPath || ''),
            isSelf: Boolean(raw.isSelf),
            isIncubator: Boolean(raw.isIncubator || projId === INCUBATOR_PROJECT_ID),
            branchName: sanitizeBranchName(raw.branchName, name),
            siteUrl: String(raw.siteUrl || ''),
            defaultRequireApproval: raw.defaultRequireApproval !== false,
            defaultAutoCommit: raw.defaultAutoCommit !== false,
            defaultDryRun: Boolean(raw.defaultDryRun),
            defaultDepartmentId: raw.defaultDepartmentId || null,
            departmentIds: Array.isArray(raw.departmentIds) ? [...raw.departmentIds] : [],
            verifyCommand: String(raw.verifyCommand || ''),
            selfEvolutionLog: Array.isArray(raw.selfEvolutionLog) ? [...raw.selfEvolutionLog] : [],
            liteEditorId: raw.liteEditorId || null,
            accent: raw.accent || null,
            cat: cleanCat,
            favorite: Boolean(raw.favorite),
            syncedFromEditor: Boolean(raw.syncedFromEditor),
            detachedFromEditor: Boolean(raw.detachedFromEditor),
            createdAt: raw.createdAt || new Date().toISOString(),
            updatedAt: raw.updatedAt || new Date().toISOString(),
          };
        }
        this.state = {
          version: 3,
          activeProjectId: hasOwnRecord(projects, parsed.activeProjectId) ? parsed.activeProjectId : null,
          workspaceRoots: Array.isArray(parsed.workspaceRoots) ? [...parsed.workspaceRoots] : [],
          projectGroups: this._normalizeGroupsList(parsed.projectGroups),
          sectionOrder: this._normalizeGroupsList(parsed.sectionOrder),
          accordions: this._normalizeAccordionsMap(parsed.accordions),
          favOrder: this._normalizeGroupsList(parsed.favOrder, 128),
          projects,
        };
        return this.state;
      }
    } catch {
      backupCorruptJsonSync(file);
    }
    this.state = {
      version: 3,
      activeProjectId: null,
      workspaceRoots: [],
      projectGroups: [],
      sectionOrder: [],
      accordions: {},
      favOrder: [],
      projects: {},
    };
    return this.state;
  }

  cancelPendingSaves() {}

  reloadFromDisk() {
    return this._load();
  }

  _save() {
    atomicWriteJsonSync(this._filePath(), this.state, { trailingNewline: true });
  }

  flush() {
    this._save();
  }

  listProjects() {
    return Object.values(this.state.projects).sort((a, b) => {
      if (Boolean(a.isIncubator) !== Boolean(b.isIncubator)) return a.isIncubator ? -1 : 1;
      if (Boolean(a.isSelf) !== Boolean(b.isSelf)) return a.isSelf ? -1 : 1;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
  }

  getProject(projectId) {
    const id = String(projectId || this.state.activeProjectId || '').trim();
    const proj = hasOwnRecord(this.state.projects, id) ? this.state.projects[id] : null;
    if (!proj) throw makeError(`Проект "${id || '<empty>'}" не найден`, 404);
    return proj;
  }

  getActiveProject() {
    if (hasOwnRecord(this.state.projects, this.state.activeProjectId)) {
      return this.state.projects[this.state.activeProjectId];
    }
    const all = this.listProjects();
    const first = all.find((p) => !p.isSelf && !p.isIncubator) || all[0] || null;
    if (first) {
      this.state.activeProjectId = first.id;
    }
    return first;
  }

  setActiveProject(projectId) {
    const proj = this.getProject(projectId);
    this.state.activeProjectId = proj.id;
    this._save();
    return proj;
  }

  _upsertProjectRecord({
    repoPath,
    name = '',
    branchName = '',
    siteUrl,
    isSelf = false,
    isIncubator = false,
    liteEditorId = null,
    accent = null,
    cat,
    favorite,
    syncedFromEditor,
    detachedFromEditor,
    activate = false,
  } = {}) {
    const cfg = this._storageCfg();
    const incFlag = Boolean(isIncubator);
    const resolvedRepo = path.resolve(
      String(repoPath || (incFlag ? resolveIncubatorDir(cfg) : cfg.defaultRepo || process.cwd()))
    );
    const resolvedSelfRepo = cfg.selfRepoDir ? safeRealPath(cfg.selfRepoDir) : '';
    const resolvedRepoReal = safeRealPath(resolvedRepo);
    const selfFlag = !incFlag && (Boolean(isSelf) || Boolean(cfg.selfDevReadOnly && resolvedSelfRepo && resolvedRepoReal === resolvedSelfRepo));

    const existing = incFlag
      ? this.state.projects[INCUBATOR_PROJECT_ID] || Object.values(this.state.projects).find((p) => Boolean(p.isIncubator))
      : selfFlag
        ? this.state.projects['quorum-self'] || Object.values(this.state.projects).find((p) => Boolean(p.isSelf))
        : Object.values(this.state.projects).find(
            (p) =>
              !p.isSelf &&
              !p.isIncubator &&
              ((liteEditorId && p.liteEditorId === liteEditorId) || (Boolean(p.repoPath) && path.resolve(p.repoPath) === resolvedRepo))
          );

    const nowIso = new Date().toISOString();
    if (existing) {
      existing.repoPath = resolvedRepo;
      existing.isIncubator = incFlag;
      existing.isSelf = selfFlag;
      if (name && String(name).trim()) {
        existing.name = String(name).trim();
      } else if (!existing.name) {
        existing.name = incFlag ? 'Инкубатор идей' : selfFlag ? 'Quorum (Саморазвитие)' : path.basename(resolvedRepo);
      }
      if (siteUrl !== undefined && siteUrl !== null && String(siteUrl).trim()) {
        existing.siteUrl = String(siteUrl).trim();
      }
      if (branchName && String(branchName).trim()) {
        existing.branchName = sanitizeBranchName(branchName, existing.name);
      }
      if (liteEditorId !== undefined && liteEditorId !== null) existing.liteEditorId = liteEditorId;
      if (accent !== undefined && accent !== null) existing.accent = accent;
      if (cat !== undefined) {
        existing.cat = cat !== null && String(cat).trim() ? String(cat).trim() : null;
      }
      if (favorite !== undefined) existing.favorite = Boolean(favorite);
      if (syncedFromEditor !== undefined) existing.syncedFromEditor = Boolean(syncedFromEditor);
      if (detachedFromEditor !== undefined) existing.detachedFromEditor = Boolean(detachedFromEditor);
      if (!Array.isArray(existing.selfEvolutionLog)) existing.selfEvolutionLog = [];
      existing.updatedAt = nowIso;
      if (activate === true) {
        this.state.activeProjectId = existing.id;
      }
      return { project: existing, created: false };
    }

    const projName = String(
      name || (incFlag ? 'Инкубатор идей' : selfFlag ? 'Quorum (Саморазвитие)' : path.basename(resolvedRepo))
    ).trim();
    let id = incFlag ? INCUBATOR_PROJECT_ID : selfFlag ? 'quorum-self' : makeProjectSlug(resolvedRepo);
    if (FORBIDDEN_RECORD_KEYS.has(id) || (!incFlag && !selfFlag && hasOwnRecord(this.state.projects, id))) {
      const suffix = crypto.createHash('sha1').update(`${resolvedRepo}:${liteEditorId || ''}`).digest('hex').slice(0, 6);
      id = `${id}-${suffix}`;
      let n = 2;
      while (FORBIDDEN_RECORD_KEYS.has(id) || hasOwnRecord(this.state.projects, id)) {
        id = `${makeProjectSlug(resolvedRepo)}-${suffix}-${n++}`;
      }
    }
    const defaultRepoResolved = cfg.defaultRepo ? path.resolve(cfg.defaultRepo) : '';
    const project = {
      id,
      slug: id,
      name: projName,
      repoPath: resolvedRepo,
      isSelf: selfFlag,
      isIncubator: incFlag,
      branchName: sanitizeBranchName(
        branchName || (incFlag ? 'quorum/incubator' : selfFlag ? 'quorum/self-evolve' : `quorum/${projName}`),
        projName
      ),
      siteUrl: String(siteUrl ?? (defaultRepoResolved && resolvedRepo === defaultRepoResolved ? cfg.defaultSiteUrl : '')).trim(),
      defaultRequireApproval: true,
      defaultAutoCommit: true,
      defaultDryRun: false,
      defaultDepartmentId: null,
      departmentIds: [],
      verifyCommand: '',
      selfEvolutionLog: [],
      liteEditorId: liteEditorId || null,
      accent: accent || null,
      cat: cat !== undefined && cat !== null && String(cat).trim() ? String(cat).trim() : null,
      favorite: Boolean(favorite),
      syncedFromEditor: Boolean(syncedFromEditor),
      detachedFromEditor: Boolean(detachedFromEditor),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.projects[id] = project;
    if (activate === true) {
      this.state.activeProjectId = id;
    }
    return { project, created: true };
  }

  ensureProject(params = {}) {
    const { project } = this._upsertProjectRecord({
      ...params,
      activate: params.activate === true,
    });
    this._save();
    return project;
  }

  /**
   * Синхронизирует каталог проектов LiteEditor в Quorum без смены activeProjectId.
   */
  syncEditorProjects(editorProjects = [], { ensureSelf = true, categories, sectionOrder, accordions, favOrder } = {}) {
    const cfg = this._storageCfg();
    const prevActiveId = this.state.activeProjectId;
    const seenIds = new Set();
    let added = 0;
    let updated = 0;
    let detached = 0;

    if (Array.isArray(categories)) {
      this.state.projectGroups = this._normalizeGroupsList(categories);
    } else if (!Array.isArray(this.state.projectGroups)) {
      this.state.projectGroups = [];
    }
    if (Array.isArray(sectionOrder)) {
      this.state.sectionOrder = this._normalizeGroupsList(sectionOrder);
    } else if (!Array.isArray(this.state.sectionOrder)) {
      this.state.sectionOrder = [];
    }
    if (accordions && typeof accordions === 'object' && !Array.isArray(accordions)) {
      this.state.accordions = this._normalizeAccordionsMap(accordions);
    } else if (!this.state.accordions || typeof this.state.accordions !== 'object') {
      this.state.accordions = {};
    }
    if (Array.isArray(favOrder)) {
      this.state.favOrder = this._normalizeGroupsList(favOrder, 128);
    } else if (!Array.isArray(this.state.favOrder)) {
      this.state.favOrder = [];
    }

    // 1. Гарантируем системный Инкубатор
    const incDir = resolveIncubatorDir(cfg);
    fs.mkdirSync(incDir, { recursive: true });
    const incRes = this._upsertProjectRecord({
      repoPath: incDir,
      name: 'Инкубатор идей',
      branchName: 'quorum/incubator',
      isIncubator: true,
      activate: false,
    });
    seenIds.add(incRes.project.id);
    if (incRes.created) added += 1;

    // 2. Гарантируем Саморазвитие, если каталог исходников Quorum доступен
    if (ensureSelf && cfg.selfRepoDir && fs.existsSync(cfg.selfRepoDir)) {
      const selfRes = this._upsertProjectRecord({
        repoPath: cfg.selfRepoDir,
        name: 'Quorum (Саморазвитие)',
        branchName: 'quorum/self-evolve',
        isSelf: true,
        activate: false,
      });
      seenIds.add(selfRes.project.id);
      if (selfRes.created) added += 1;
    }

    // 3. Upsert проектов из LiteEditor строго с activate: false
    const resolvedSelfRepo = cfg.selfRepoDir ? path.resolve(cfg.selfRepoDir) : '';
    for (const raw of Array.isArray(editorProjects) ? editorProjects : []) {
      if (!raw || typeof raw !== 'object') continue;
      if (raw.isSelf || raw.isIncubator || raw.id === 'quorum-self' || raw.id === 'quorum-incubator') continue;
      const rawPath = String(raw.repoPath || raw.path || raw.rootPath || '').trim();
      if (!rawPath) continue;
      const resolved = path.resolve(rawPath);
      if (ensureSelf && resolvedSelfRepo && resolved === resolvedSelfRepo) continue;
      const rawCat = raw.category !== undefined ? raw.category : raw.cat;
      const cleanCat = rawCat !== undefined && rawCat !== null && String(rawCat).trim() ? String(rawCat).trim() : null;
      const preservedLiteId =
        raw.liteEditorId !== undefined && raw.liteEditorId !== null && String(raw.liteEditorId).trim()
          ? String(raw.liteEditorId)
          : raw.id !== undefined && raw.id !== null
            ? String(raw.id)
            : null;
      const res = this._upsertProjectRecord({
        repoPath: resolved,
        name: String(raw.name || path.basename(resolved)).trim(),
        branchName: raw.branchName || '',
        siteUrl: raw.siteUrl,
        liteEditorId: preservedLiteId,
        accent: raw.accent ?? null,
        cat: cleanCat,
        favorite: Boolean(raw.favorite),
        syncedFromEditor: true,
        detachedFromEditor: false,
        activate: false,
      });
      seenIds.add(res.project.id);
      if (res.created) added += 1;
      else updated += 1;
    }

    // 4. Помечаем исчезнувшие synced-проекты как detachedFromEditor без удаления истории
    for (const proj of Object.values(this.state.projects)) {
      if (proj.isIncubator || proj.isSelf) continue;
      if (proj.syncedFromEditor && !seenIds.has(proj.id)) {
        if (!proj.detachedFromEditor) {
          proj.detachedFromEditor = true;
          proj.updatedAt = new Date().toISOString();
        }
        detached += 1;
      }
    }

    // Принципиально сохраняем прежний activeProjectId, если он ещё существует
    if (hasOwnRecord(this.state.projects, prevActiveId)) {
      this.state.activeProjectId = prevActiveId;
    }
    this._save();
    return {
      added,
      updated,
      detached,
      activeProjectId: this.state.activeProjectId,
      ...this.getProjectLayout(),
      projects: this.listProjects().map((p) => this.summarizeProject(p)),
    };
  }

  updateProjectSettings(projectId, patch = {}) {
    const proj = this.getProject(projectId);
    if (patch.name !== undefined && String(patch.name).trim()) {
      proj.name = String(patch.name).trim().slice(0, 80);
    }
    if (patch.branchName !== undefined) {
      proj.branchName = sanitizeBranchName(patch.branchName, proj.name);
    }
    if (patch.siteUrl !== undefined) {
      proj.siteUrl = String(patch.siteUrl || '').trim();
    }
    if (patch.defaultRequireApproval !== undefined) {
      proj.defaultRequireApproval = Boolean(patch.defaultRequireApproval);
    }
    if (patch.defaultAutoCommit !== undefined) {
      proj.defaultAutoCommit = Boolean(patch.defaultAutoCommit);
    }
    if (patch.defaultDryRun !== undefined) {
      proj.defaultDryRun = Boolean(patch.defaultDryRun);
    }
    if (patch.verifyCommand !== undefined) {
      proj.verifyCommand = String(patch.verifyCommand || '').trim().slice(0, 240);
    }
    if (patch.departmentIds !== undefined) {
      const list = Array.isArray(patch.departmentIds) ? patch.departmentIds : [];
      proj.departmentIds = [...new Set(list.map((id) => String(id || '').trim()).filter(Boolean))].slice(0, 16);
    }
    if (patch.defaultDepartmentId !== undefined) {
      proj.defaultDepartmentId = patch.defaultDepartmentId ? String(patch.defaultDepartmentId).trim() : null;
      if (
        proj.defaultDepartmentId &&
        Array.isArray(proj.departmentIds) &&
        proj.departmentIds.length > 0 &&
        !proj.departmentIds.includes(proj.defaultDepartmentId)
      ) {
        proj.departmentIds = [proj.defaultDepartmentId, ...proj.departmentIds].slice(0, 16);
      }
    }
    proj.updatedAt = new Date().toISOString();
    this._save();
    return proj;
  }

  getWorkspaceRoots() {
    const raw = Array.isArray(this.state.workspaceRoots) ? this.state.workspaceRoots : [];
    const seen = new Set();
    const out = [];
    for (const r of raw) {
      if (!r || typeof r !== 'object' || !r.path) continue;
      const resolved = path.resolve(String(r.path));
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      out.push({
        id: String(r.id || '').trim() || `ws-${out.length + 1}`,
        path: resolved,
        tag: String(r.tag || '').trim().slice(0, 32) || path.basename(resolved) || 'Проекты',
        icon: String(r.icon || '📁').trim().slice(0, 4) || '📁',
      });
      if (out.length >= 12) break;
    }
    return out;
  }

  setWorkspaceRoots(roots = []) {
    const seen = new Set();
    const clean = [];
    for (const r of Array.isArray(roots) ? roots : []) {
      if (!r || typeof r !== 'object' || !r.path) continue;
      const resolved = path.resolve(String(r.path));
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      clean.push({
        id: String(r.id || '').trim() || `ws-${crypto.randomUUID().slice(0, 6)}`,
        path: resolved,
        tag: String(r.tag || '').trim().slice(0, 32) || path.basename(resolved) || 'Проекты',
        icon: String(r.icon || '📁').trim().slice(0, 4) || '📁',
      });
      if (clean.length >= 12) break;
    }
    this.state.workspaceRoots = clean;
    this._save();
    return this.getWorkspaceRoots();
  }

  summarizeProject(project) {
    if (!project) return null;
    return {
      id: project.id,
      slug: project.slug,
      name: project.name,
      repoPath: project.repoPath,
      isSelf: Boolean(project.isSelf),
      isIncubator: Boolean(project.isIncubator),
      branchName: project.branchName,
      siteUrl: project.siteUrl,
      defaultRequireApproval: project.defaultRequireApproval !== false,
      defaultAutoCommit: project.defaultAutoCommit !== false,
      defaultDryRun: Boolean(project.defaultDryRun),
      defaultDepartmentId: project.defaultDepartmentId || null,
      departmentIds: Array.isArray(project.departmentIds) ? [...project.departmentIds] : [],
      verifyCommand: String(project.verifyCommand || ''),
      liteEditorId: project.liteEditorId || null,
      accent: project.accent || null,
      cat: project.cat || null,
      favorite: Boolean(project.favorite),
      syncedFromEditor: Boolean(project.syncedFromEditor),
      detachedFromEditor: Boolean(project.detachedFromEditor),
      selfEvolutionLog: Array.isArray(project.selfEvolutionLog) ? project.selfEvolutionLog.slice(0, 20) : [],
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    };
  }
}
