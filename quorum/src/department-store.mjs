import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { atomicWriteJsonSync, backupCorruptJsonSync } from './fs-utils.mjs';
import { makeError } from './errors.mjs';
import { isRoleAllowedByProfile } from './project-profile.mjs';

export const DEPARTMENT_TEMPLATES = {
  core: {
    id: 'core',
    name: 'Универсальный продуктовый офис',
    icon: '🏛️',
    color: '#6366f1',
    mission: 'Полноцикловая продуктовая разработка: проектирование, реализация, ревью и приёмка.',
    preferredRoles: ['lead', 'ux', 'architect', 'qa', 'executor', 'researcher'],
    head: {
      mode: 'chairman',
      title: 'Главный инженер-арбитр',
      directive: 'Держи баланс между скоростью, архитектурой и качеством кода.',
    },
    defaults: {
      duelMode: 'smart',
      swarmMode: 'full',
      webResearchEnabled: false,
      maxR1Roles: 6,
      maxLabReviewers: 4,
      budget: { maxTokens: 0, maxDurationMs: 0, maxNeonCalls: 0 },
    },
  },
  'trends-rnd': {
    id: 'trends-rnd',
    name: 'Ресерч трендов и рынка (FMCG)',
    icon: '📈',
    color: '#10b981',
    mission: 'Поиск зарождающихся рыночных трендов, сигналов спроса, SKU-экономики и отсев маркетингового шума.',
    preferredRoles: ['lead', 'ux', 'architect', 'qa', 'executor', 'researcher', 'analyst', 'webscout', 'fmcg', 'osint', 'forecast', 'trend'],
    head: {
      mode: 'chairman',
      title: 'Директор по тренд-разведке',
      directive: 'Требуй каузальные сигналы, реальные данные сетей/площадок и отсекай накрученный шум.',
    },
    defaults: {
      duelMode: 'smart',
      swarmMode: 'full',
      webResearchEnabled: true,
      maxR1Roles: 8,
      maxLabReviewers: 6,
      budget: { maxTokens: 0, maxDurationMs: 0, maxNeonCalls: 0 },
    },
  },
  'llm-rnd': {
    id: 'llm-rnd',
    name: 'LLM & AI R&D',
    icon: '🧠',
    color: '#8b5cf6',
    mission: 'Исследование архитектур нейросетей, квантизации, пропускной способности VRAM и алгоритмов инференса.',
    preferredRoles: ['lead', 'architect', 'qa', 'executor', 'researcher', 'webscout', 'ml_arch', 'neuro_cog', 'phys_math', 'gpu_sys', 'inventor'],
    head: {
      mode: 'chairman',
      title: 'Руководитель AI R&D',
      directive: 'Приоритет воспроизводимым замерам: байты VRAM, FLOPs, tokens/sec и математическая строгость.',
    },
    defaults: {
      duelMode: 'smart',
      swarmMode: 'full',
      webResearchEnabled: true,
      maxR1Roles: 8,
      maxLabReviewers: 6,
      budget: { maxTokens: 0, maxDurationMs: 0, maxNeonCalls: 0 },
    },
  },
  'web-studio': {
    id: 'web-studio',
    name: 'Веб-студия (UX и Frontend)',
    icon: '🎨',
    color: '#0ea5e9',
    mission: 'Проектирование интерфейсов, адаптивная вёрстка 320–1440px, производительность и визуальная полировка.',
    preferredRoles: ['lead', 'ux', 'architect', 'qa', 'executor', 'seo'],
    head: {
      mode: 'chairman',
      title: 'Арт-директор веб-студии',
      directive: 'Фокус на первом экране, доступности, мобильной сетке и отсутствии визуальных дефектов.',
    },
    defaults: {
      duelMode: 'smart',
      swarmMode: 'full',
      webResearchEnabled: false,
      maxR1Roles: 6,
      maxLabReviewers: 4,
      budget: { maxTokens: 0, maxDurationMs: 0, maxNeonCalls: 0 },
    },
  },
  'backend-sec': {
    id: 'backend-sec',
    name: 'Бэкенд и Безопасность',
    icon: '🔐',
    color: '#e11d48',
    mission: 'Надёжные API-контракты, границы доверия, защита данных, изоляция и нагрузочная устойчивость.',
    preferredRoles: ['lead', 'architect', 'qa', 'executor', 'security'],
    head: {
      mode: 'chairman',
      title: 'Руководитель инфраструктуры и AppSec',
      directive: 'Проверяй path traversal, утечки, гонки состояний и обязательные негативные тесты.',
    },
    defaults: {
      duelMode: 'smart',
      swarmMode: 'full',
      webResearchEnabled: false,
      maxR1Roles: 6,
      maxLabReviewers: 4,
      budget: { maxTokens: 0, maxDurationMs: 0, maxNeonCalls: 0 },
    },
  },
  'audit-council': {
    id: 'audit-council',
    name: 'Совет жёсткого аудита (A/B)',
    icon: '🛡️',
    color: '#f59e0b',
    mission: 'Независимая приёмка критичных изменений с очными A/B дуэлями и строгими критериями отбора.',
    preferredRoles: ['lead', 'ux', 'architect', 'qa', 'executor'],
    head: {
      mode: 'chairman',
      title: 'Председатель ревизионного совета',
      directive: 'Отклоняй сырые правки, сравнивай альтернативы A/B и защищай стабильность системы.',
    },
    defaults: {
      duelMode: 'always',
      swarmMode: 'full',
      webResearchEnabled: false,
      maxR1Roles: 6,
      maxLabReviewers: 5,
      budget: { maxTokens: 0, maxDurationMs: 0, maxNeonCalls: 0 },
    },
  },
};

function sanitizeDeptSlug(raw, fallback = 'dept') {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return slug || fallback;
}

function normalizeMember(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const employeeId = String(raw.employeeId || raw.id || '').trim();
  const roleId = String(raw.roleId || '').trim();
  if (!employeeId && !roleId) return null;
  const isLead = roleId === 'lead' || Boolean(raw.isChairman);
  return {
    employeeId,
    roleId,
    enabled: isLead ? true : raw.enabled !== false,
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : idx + 1,
    localSpecialtyOverride: String(raw.localSpecialtyOverride || '').trim().slice(0, 240),
    localDnaOverride: String(raw.localDnaOverride || '').trim().slice(0, 1200),
  };
}

function normalizeDepartment(raw = {}) {
  const nowIso = new Date().toISOString();
  const name = String(raw.name || 'Новый отдел').trim().slice(0, 80) || 'Новый отдел';
  const slug = sanitizeDeptSlug(raw.slug || raw.id || name, 'dept');
  const id = String(raw.id || `dept-${slug}-${crypto.randomUUID().slice(0, 4)}`).trim();
  const membersRaw = Array.isArray(raw.members) ? raw.members : [];
  const members = membersRaw
    .map((m, i) => normalizeMember(m, i))
    .filter(Boolean)
    .sort((a, b) => a.order - b.order);

  const defRaw = raw.defaults && typeof raw.defaults === 'object' ? raw.defaults : {};
  const bRaw = defRaw.budget && typeof defRaw.budget === 'object' ? defRaw.budget : {};
  const headRaw = raw.head && typeof raw.head === 'object' ? raw.head : {};

  return {
    id,
    slug,
    name,
    icon: String(raw.icon || '🏢').slice(0, 4),
    color: String(raw.color || '#6366f1').slice(0, 16),
    mission: String(raw.mission || '').trim().slice(0, 500),
    isBuiltIn: Boolean(raw.isBuiltIn),
    clonedFromId: raw.clonedFromId ? String(raw.clonedFromId) : null,
    head: {
      mode: headRaw.mode === 'custom' ? 'custom' : 'chairman',
      title: String(headRaw.title || 'Руководитель отдела').trim().slice(0, 80),
      leadEmployeeId: String(headRaw.leadEmployeeId || 'lead-primary-g1').trim(),
      directive: String(headRaw.directive || '').trim().slice(0, 600),
    },
    members,
    defaults: {
      duelMode: ['smart', 'always', 'off'].includes(defRaw.duelMode) ? defRaw.duelMode : 'smart',
      swarmMode: defRaw.swarmMode === 'fast' ? 'fast' : 'full',
      webResearchEnabled: Boolean(defRaw.webResearchEnabled),
      maxR1Roles: Math.max(1, Math.min(16, Math.round(Number(defRaw.maxR1Roles) || 6))),
      maxLabReviewers: Math.max(1, Math.min(16, Math.round(Number(defRaw.maxLabReviewers) || 6))),
      budget: {
        maxTokens: Math.max(0, Math.round(Number(bRaw.maxTokens) || 0)),
        maxDurationMs: Math.max(0, Math.round(Number(bRaw.maxDurationMs) || 0)),
        maxNeonCalls: Math.max(0, Math.round(Number(bRaw.maxNeonCalls) || 0)),
      },
    },
    createdAt: raw.createdAt || nowIso,
    updatedAt: raw.updatedAt || nowIso,
  };
}

export class DepartmentStore {
  constructor(options = {}) {
    const cfg = loadConfig();
    this.filePath = options.filePath || cfg.departmentsFile;
    this.state = {
      version: 1,
      defaultDepartmentId: null,
      departments: [],
    };
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.departments)) {
        this.state = {
          version: 1,
          defaultDepartmentId: parsed.defaultDepartmentId || parsed.departments[0]?.id || null,
          departments: parsed.departments.map((d) => normalizeDepartment(d)),
        };
      }
    } catch {
      backupCorruptJsonSync(this.filePath);
    }
  }

  cancelPendingSaves() {}

  reloadFromDisk() {
    this.state = {
      version: 1,
      defaultDepartmentId: null,
      departments: [],
    };
    this._load();
    return this.state;
  }

  _saveSync() {
    atomicWriteJsonSync(this.filePath, this.state);
  }

  flush() {
    this._saveSync();
  }

  ensureInitialized(talentState = null) {
    if (this.state.departments.length > 0) {
      if (!this.state.defaultDepartmentId || !this.state.departments.some((d) => d.id === this.state.defaultDepartmentId)) {
        this.state.defaultDepartmentId = this.state.departments[0].id;
        this._saveSync();
      }
      return this.listDepartments();
    }

    const active = Array.isArray(talentState?.activeEmployees) ? talentState.activeEmployees : [];
    const members = active
      .filter((e) => !e.ownerDepartmentId)
      .map((e, idx) =>
        normalizeMember(
          {
            employeeId: e.id,
            roleId: e.roleId,
            enabled: e.isChairman ? true : e.enabled !== false,
            order: idx + 1,
          },
          idx
        )
      )
      .filter(Boolean);

    const tpl = DEPARTMENT_TEMPLATES.core;
    const coreDept = normalizeDepartment({
      id: 'dept-core',
      slug: 'core',
      name: 'Основной продуктовый офис',
      icon: tpl.icon,
      color: tpl.color,
      mission: tpl.mission,
      isBuiltIn: true,
      head: tpl.head,
      members,
      defaults: {
        ...tpl.defaults,
        maxR1Roles: Math.max(6, members.filter((m) => m.enabled).length),
        maxLabReviewers: Math.max(6, members.filter((m) => m.enabled).length),
      },
    });
    this.state.departments = [coreDept];
    this.state.defaultDepartmentId = coreDept.id;
    this._saveSync();
    return this.listDepartments();
  }

  listTemplates() {
    return Object.values(DEPARTMENT_TEMPLATES).map((t) => ({ ...t }));
  }

  listDepartments() {
    return this.state.departments.map((d) => ({
      ...d,
      members: d.members.map((m) => ({ ...m })),
      defaults: { ...d.defaults, budget: { ...d.defaults.budget } },
      head: { ...d.head },
    }));
  }

  getDepartment(idOrSlug) {
    const clean = String(idOrSlug || '').trim();
    if (!clean) return null;
    return this.state.departments.find((d) => d.id === clean || d.slug === clean) || null;
  }

  getDefaultDepartment() {
    return (
      this.getDepartment(this.state.defaultDepartmentId) ||
      this.state.departments[0] ||
      null
    );
  }

  createDepartment(payload = {}, talentState = null) {
    const tpl = payload.templateId ? DEPARTMENT_TEMPLATES[payload.templateId] : null;
    const baseName = String(payload.name || tpl?.name || '').trim();
    if (!baseName) {
      throw makeError('Укажите название нового отдела', 400);
    }

    const baseSlug = sanitizeDeptSlug(payload.slug || tpl?.id || baseName, 'dept');
    let slug = baseSlug;
    let counter = 2;
    while (this.state.departments.some((d) => d.slug === slug)) {
      slug = `${baseSlug}-${counter++}`;
    }
    const id = payload.id
      ? String(payload.id).trim()
      : this.state.departments.some((d) => d.id === `dept-${slug}`)
        ? `dept-${slug}-${crypto.randomUUID().slice(0, 4)}`
        : `dept-${slug}`;
    if (this.state.departments.some((d) => d.id === id)) {
      throw makeError(`Отдел с ID "${id}" уже существует`, 409);
    }

    let members = Array.isArray(payload.members) ? payload.members : null;
    if (!members && Array.isArray(talentState?.activeEmployees)) {
      const customRoles = Array.isArray(payload.preferredRoles)
        ? payload.preferredRoles.map((r) => String(r || '').trim()).filter(Boolean)
        : [];
      const preferred = customRoles.length > 0
        ? new Set(customRoles)
        : (tpl?.preferredRoles ? new Set(tpl.preferredRoles) : null);
      const pool = talentState.activeEmployees;
      const picked = preferred
        ? pool.filter((e) => e.isChairman || preferred.has(e.roleId))
        : pool.filter((e) => !e.isCustom || e.isChairman || e.enabled !== false);
      members = picked.map((e, i) => ({
        employeeId: e.id,
        roleId: e.roleId,
        enabled: true,
        order: i + 1,
      }));
    }

    const dept = normalizeDepartment({
      id,
      slug,
      name: baseName,
      icon: payload.icon || tpl?.icon || '🏢',
      color: payload.color || tpl?.color || '#6366f1',
      mission: payload.mission !== undefined ? payload.mission : tpl?.mission || '',
      isBuiltIn: Boolean(payload.isBuiltIn),
      clonedFromId: payload.clonedFromId || null,
      head: payload.head || tpl?.head || {},
      members: members || [],
      defaults: payload.defaults || tpl?.defaults || {},
    });

    this.state.departments.push(dept);
    if (!this.state.defaultDepartmentId || payload.setAsDefault) {
      this.state.defaultDepartmentId = dept.id;
    }
    this._saveSync();
    return dept;
  }

  updateDepartment(deptId, patch = {}) {
    const idx = this.state.departments.findIndex((d) => d.id === deptId || d.slug === deptId);
    if (idx === -1) throw makeError(`Отдел "${deptId}" не найден`, 404);
    const cur = this.state.departments[idx];
    const nextSlug = patch.slug ? sanitizeDeptSlug(patch.slug, cur.slug) : cur.slug;
    if (nextSlug !== cur.slug && this.state.departments.some((d, i) => i !== idx && d.slug === nextSlug)) {
      throw makeError(`Отдел со slug "${nextSlug}" уже существует`, 409);
    }

    const merged = normalizeDepartment({
      ...cur,
      ...patch,
      id: cur.id,
      slug: nextSlug,
      createdAt: cur.createdAt,
      updatedAt: new Date().toISOString(),
      head: patch.head ? { ...cur.head, ...patch.head } : cur.head,
      defaults: patch.defaults
        ? {
            ...cur.defaults,
            ...patch.defaults,
            budget: patch.defaults.budget ? { ...cur.defaults.budget, ...patch.defaults.budget } : cur.defaults.budget,
          }
        : cur.defaults,
      members: Array.isArray(patch.members) ? patch.members : cur.members,
    });

    this.state.departments[idx] = merged;
    if (patch.setAsDefault) {
      this.state.defaultDepartmentId = merged.id;
    }
    this._saveSync();
    return merged;
  }

  deleteDepartment(deptId) {
    const idx = this.state.departments.findIndex((d) => d.id === deptId || d.slug === deptId);
    if (idx === -1) throw makeError(`Отдел "${deptId}" не найден`, 404);
    if (this.state.departments.length <= 1) {
      throw makeError('Нельзя удалить последний отдел в организации', 400);
    }
    const [removed] = this.state.departments.splice(idx, 1);
    if (this.state.defaultDepartmentId === removed.id) {
      this.state.defaultDepartmentId = this.state.departments[0]?.id || null;
    }
    this._saveSync();
    return { ok: true, deletedId: removed.id, defaultDepartmentId: this.state.defaultDepartmentId };
  }

  cloneDepartment(sourceId, { name, icon, color, mission, mode = 'shared', clonedEmployeeMap = null, targetId = '' } = {}) {
    const src = this.getDepartment(sourceId);
    if (!src) throw makeError(`Исходный отдел "${sourceId}" не найден`, 404);
    const newName = String(name || `${src.name} (Копия)`).trim().slice(0, 80);

    const mappedMembers = src.members.map((m, idx) => {
      if (mode === 'fork' && clonedEmployeeMap && clonedEmployeeMap[m.employeeId]) {
        const clonedEmp = clonedEmployeeMap[m.employeeId];
        return {
          ...m,
          employeeId: clonedEmp.id,
          roleId: clonedEmp.roleId,
          order: m.order || idx + 1,
        };
      }
      return { ...m, order: m.order || idx + 1 };
    });

    return this.createDepartment({
      id: targetId || undefined,
      name: newName,
      icon: icon || src.icon,
      color: color || src.color,
      mission: mission !== undefined ? mission : src.mission,
      isBuiltIn: false,
      clonedFromId: src.id,
      head: { ...src.head },
      members: mappedMembers,
      defaults: { ...src.defaults, budget: { ...src.defaults.budget } },
    });
  }

  addMemberToDepartment(deptId, rawMember = {}) {
    const dept = this.getDepartment(deptId);
    if (!dept) throw makeError(`Отдел "${deptId}" не найден`, 404);
    const norm = normalizeMember(rawMember, dept.members.length);
    if (!norm) throw makeError('Некорректные данные участника отдела', 400);
    const nextMembers = [...dept.members];
    const existingIdx = nextMembers.findIndex(
      (m) => (norm.employeeId && m.employeeId === norm.employeeId) || (norm.roleId && m.roleId === norm.roleId)
    );
    if (existingIdx >= 0) {
      nextMembers[existingIdx] = { ...nextMembers[existingIdx], ...norm };
    } else {
      nextMembers.push(norm);
    }
    return this.updateDepartment(dept.id, { members: nextMembers });
  }

  resolveDepartmentRoster(departmentId, talentState, projectProfile = null) {
    const pool = Array.isArray(talentState?.activeEmployees) ? talentState.activeEmployees : [];
    const dept =
      this.getDepartment(departmentId) ||
      this.getDefaultDepartment() ||
      this.state.departments[0] ||
      null;

    if (!dept || !Array.isArray(dept.members) || dept.members.length === 0) {
      const filtered = pool.filter((e) => e.isChairman || !e.isCustom || isRoleAllowedByProfile(e.roleId, e.alias, projectProfile));
      const enabled = filtered.filter((e) => e.isChairman || e.enabled !== false);
      const isWebScout = (e) => e.roleId === 'webscout' || /webscout|web_research/i.test(String(e.roleId || ''));
      const enabledCustom = enabled.filter((e) => e.isCustom);
      return {
        department: dept,
        head: dept?.head || { mode: 'chairman', title: 'Тимлид Neon', directive: '' },
        activeEmployees: filtered,
        enabledEmployees: enabled,
        webScouts: enabledCustom.filter(isWebScout),
        reviewers: enabledCustom.filter((e) => !isWebScout(e)).slice(0, 6),
        maxR1Roles: dept?.defaults?.maxR1Roles || 6,
        maxLabReviewers: dept?.defaults?.maxLabReviewers || 6,
        defaults: dept?.defaults || { duelMode: 'smart', swarmMode: 'full', webResearchEnabled: false },
      };
    }

    const byId = new Map(pool.map((e) => [e.id, e]));
    const byRole = new Map(pool.map((e) => [e.roleId, e]));
    const sortedMembers = [...dept.members].sort((a, b) => Number(a.order || 0) - Number(b.order || 0));

    const resolvedEmployees = [];
    const seenIds = new Set();
    for (const member of sortedMembers) {
      const base = (member.employeeId && byId.get(member.employeeId)) || (member.roleId && byRole.get(member.roleId));
      if (!base || seenIds.has(base.id)) continue;
      seenIds.add(base.id);

      const isEnabled = base.isChairman ? true : member.enabled !== false;
      const dnaCombined = member.localDnaOverride
        ? `${base.dnaPrompt ? `${base.dnaPrompt}\n` : ''}[Фокус отдела «${dept.name}»]: ${member.localDnaOverride}`.trim()
        : base.dnaPrompt;

      const emp = {
        ...base,
        enabled: isEnabled,
        departmentOrder: member.order,
        specialty: member.localSpecialtyOverride || base.specialty,
        dnaPrompt: dnaCombined,
        localSpecialtyOverride: member.localSpecialtyOverride || '',
        localDnaOverride: member.localDnaOverride || '',
      };
      if (emp.isChairman || !emp.isCustom || isRoleAllowedByProfile(emp.roleId, emp.alias, projectProfile)) {
        resolvedEmployees.push(emp);
      }
    }

    // Ensure chairman is always present
    if (!resolvedEmployees.some((e) => e.isChairman || e.roleId === 'lead')) {
      const lead = pool.find((e) => e.isChairman || e.roleId === 'lead');
      if (lead) resolvedEmployees.unshift({ ...lead, enabled: true });
    }

    const enabledEmployees = resolvedEmployees.filter((e) => e.isChairman || e.enabled !== false);
    const isWebScout = (e) => e.roleId === 'webscout' || /webscout|web_research/i.test(String(e.roleId || ''));
    const maxR1Roles = dept.defaults?.maxR1Roles || 6;
    const maxLabReviewers = dept.defaults?.maxLabReviewers || 6;
    const enabledCustom = enabledEmployees.filter((e) => e.isCustom);

    return {
      department: dept,
      departments: dept ? [dept] : [],
      departmentIds: dept ? [dept.id] : [],
      head: dept.head,
      activeEmployees: resolvedEmployees,
      enabledEmployees,
      webScouts: enabledCustom.filter(isWebScout),
      reviewers: enabledCustom.filter((e) => !isWebScout(e)).slice(0, maxLabReviewers),
      maxR1Roles,
      maxLabReviewers,
      defaults: dept.defaults,
    };
  }

  /**
   * M:N department roster resolver (accepts a single ID or array of IDs).
   * Single-ID calls delegate cleanly to resolveDepartmentRoster without behavior change.
   */
  resolveDepartmentsRoster(departmentIdsOrSingle, talentState, projectProfile = null) {
    const rawList = Array.isArray(departmentIdsOrSingle)
      ? departmentIdsOrSingle
      : [departmentIdsOrSingle];
    const uniqueIds = [
      ...new Set(rawList.map((id) => String(id || '').trim()).filter(Boolean)),
    ].slice(0, 8);

    if (uniqueIds.length <= 1) {
      const single = this.resolveDepartmentRoster(uniqueIds[0] || '', talentState, projectProfile);
      const dept = single.department || null;
      const attachMeta = (arr = []) =>
        arr.map((e) => ({
          ...e,
          sourceDeptIds: dept ? [dept.id] : [],
          sourceDeptIcons: dept ? [dept.icon || '🏢'] : [],
        }));
      return {
        ...single,
        departments: dept ? [dept] : [],
        departmentIds: dept ? [dept.id] : [],
        activeEmployees: attachMeta(single.activeEmployees),
        enabledEmployees: attachMeta(single.enabledEmployees),
        webScouts: attachMeta(single.webScouts),
        reviewers: attachMeta(single.reviewers),
      };
    }

    const existingDepts = uniqueIds
      .map((did) => this.getDepartment(did))
      .filter(Boolean);
    if (existingDepts.length === 0) {
      return this.resolveDepartmentsRoster('', talentState, projectProfile);
    }
    if (existingDepts.length === 1) {
      return this.resolveDepartmentsRoster(existingDepts[0].id, talentState, projectProfile);
    }

    const rosters = existingDepts.map((d) => this.resolveDepartmentRoster(d.id, talentState, projectProfile));
    const byRole = new Map();
    for (let i = 0; i < rosters.length; i++) {
      const r = rosters[i];
      const dept = r.department || existingDepts[i];
      const dIcon = dept?.icon || '🏢';
      for (const emp of r.activeEmployees || []) {
        const key = emp.roleId || emp.id;
        if (!key) continue;
        const prev = byRole.get(key);
        if (!prev) {
          byRole.set(key, {
            ...emp,
            sourceDeptIds: dept ? [dept.id] : [],
            sourceDeptIcons: dept ? [dIcon] : [],
          });
        } else {
          const nextDeptIds = dept && !prev.sourceDeptIds.includes(dept.id)
            ? [...prev.sourceDeptIds, dept.id]
            : prev.sourceDeptIds;
          const nextDeptIcons = dept && !prev.sourceDeptIds.includes(dept.id)
            ? [...prev.sourceDeptIcons, dIcon]
            : prev.sourceDeptIcons;
          const shouldPreferNew = prev.enabled === false && emp.enabled !== false;
          const combinedDna =
            emp.enabled !== false && emp.localDnaOverride && emp.localDnaOverride !== prev.localDnaOverride
              ? [prev.dnaPrompt, `[Фокус отдела «${dept?.name || ''}»]: ${emp.localDnaOverride}`].filter(Boolean).join('\n')
              : shouldPreferNew ? emp.dnaPrompt : prev.dnaPrompt;
          byRole.set(key, {
            ...(shouldPreferNew ? emp : prev),
            enabled: Boolean(prev.isChairman || prev.enabled !== false || emp.enabled !== false),
            dnaPrompt: combinedDna,
            sourceDeptIds: nextDeptIds,
            sourceDeptIcons: nextDeptIcons,
          });
        }
      }
    }

    const merged = Array.from(byRole.values());
    merged.sort((a, b) => ((a.isChairman || a.roleId === 'lead') ? -1 : (b.isChairman || b.roleId === 'lead') ? 1 : 0));
    const enabledEmployees = merged.filter((e) => e.isChairman || e.enabled !== false);
    const isWebScout = (e) => e.roleId === 'webscout' || /webscout|web_research/i.test(String(e.roleId || ''));
    const maxR1Roles = Math.min(12, Math.max(6, ...rosters.map((r) => Number(r.maxR1Roles) || 6)));
    const maxLabReviewers = Math.min(10, Math.max(6, ...rosters.map((r) => Number(r.maxLabReviewers) || 6)));
    const enabledCustom = enabledEmployees.filter((e) => e.isCustom);
    const directives = rosters
      .map((r) => (r.head?.directive ? `${r.department?.name || 'Отдел'}: ${r.head.directive}` : ''))
      .filter(Boolean)
      .join(' | ');
    const baseHead = rosters.find((r) => r.head)?.head || { mode: 'chairman', title: 'Тимлид Neon', directive: '' };

    return {
      department: {
        id: existingDepts[0].id,
        name: existingDepts.map((d) => d.name).join(' + '),
        icon: '🌐',
        mission: existingDepts.map((d) => (d.mission ? `${d.name}: ${d.mission}` : d.name)).join(' | '),
      },
      departments: existingDepts,
      departmentIds: existingDepts.map((d) => d.id),
      head: directives ? { ...baseHead, directive: directives } : baseHead,
      activeEmployees: merged,
      enabledEmployees,
      webScouts: enabledCustom.filter(isWebScout),
      reviewers: enabledCustom.filter((e) => !isWebScout(e)).slice(0, maxLabReviewers),
      maxR1Roles,
      maxLabReviewers,
      defaults: rosters[0]?.defaults || { duelMode: 'smart', swarmMode: 'full', webResearchEnabled: false },
    };
  }
}
