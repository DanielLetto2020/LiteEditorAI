import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeProviderId } from './ai-provider-router.mjs';
import { atomicWriteFileAsync, backupCorruptJsonSync } from './fs-utils.mjs';

export const MAX_STRIKES = 3;
export const DEFAULT_RATING = 75;
export const MIN_RATING = 0;
export const MAX_RATING = 100;

export const DEFAULT_TALENT_SETTINGS = {
  hireMode: 'ask', // 'ask' | 'auto'
  duelMode: 'smart', // 'smart' | 'always' | 'off'
  maxActiveEmployees: 16,
  activePreset: 'default',
};

export const TEAM_PRESETS = {
  default: {
    id: 'default',
    label: 'Универсальная продуктовая',
    description: 'Сбалансированный штат для полноцикловой разработки',
    duelMode: 'smart',
    hireRoles: [],
    dnaAdditions: {},
  },
  'web-studio': {
    id: 'web-studio',
    label: 'Веб-студия (Дизайн + SEO/CWV)',
    description: 'Усиленный UX-фокус на мобильный адаптив и Core Web Vitals + SEO-аудитор',
    duelMode: 'smart',
    hireRoles: [
      {
        roleId: 'seo',
        name: 'SEO / CWV Инженер',
        alias: '@seo',
        avatar: '🚀',
        color: '#06b6d4',
        short: 'SEO',
        specialty: 'LCP/INP/CLS, семантическая разметка, мета-теги и доступность',
        dnaPrompt: 'Фокус на Core Web Vitals, отсутствии сдвигов макета, семантике HTML и чистой производительности.',
      },
    ],
    dnaAdditions: {
      ux: 'Держи приоритет на адаптивность 320–1440px, высокий контраст и интуитивный первый экран.',
      architect: 'Избегай лишних бандлов и блокирующих скриптов, держи статику и ассеты максимально быстрыми.',
    },
  },
  backend: {
    id: 'backend',
    label: 'Бэкенд и Безопасность',
    description: 'Упор на надёжность API, изоляцию границ и безопасность с @security',
    duelMode: 'smart',
    hireRoles: [
      {
        roleId: 'security',
        name: 'Инженер безопасности',
        alias: '@security',
        avatar: '🔐',
        color: '#e11d48',
        short: 'SEC',
        specialty: 'Инъекции, обходы путей, валидация входных данных и секреты',
        dnaPrompt: 'Проверяй все границы доверия, path traversal, права доступа, валидацию и отсутствие утечек.',
      },
    ],
    dnaAdditions: {
      architect: 'Проектируй строгие контракты, атомарную запись и изоляцию от невалидного ввода.',
      qa: 'Тестируй негативные сценарии, таймауты, гонки состояний и граничные права доступа.',
    },
  },
  audit: {
    id: 'audit',
    label: 'Жёсткий аудит и A/B дуэли',
    description: 'Включает очные дуэли с дублёрами для всех специалистов (кроме Тимлида)',
    duelMode: 'always',
    hireRoles: [],
    dnaAdditions: {
      qa: 'Не пропускай слабые допущения — требуй подтверждённых проверок и покрытых негативных кейсов.',
    },
  },
};

const CORE_ROLE_SEEDS = [
  {
    roleId: 'lead',
    name: 'Тимлид Neon',
    alias: '@lead',
    avatar: '👑',
    color: '#f472b6',
    short: 'LEAD',
    isChairman: true,
    hasBackup: false,
    specialty: 'Архитектурный арбитраж, декомпозиция, HR-менеджмент и приёмка вердиктов',
    dnaPrompt: 'Ты Тимлид Neon — председатель совета и главный инженер. Оценивай идеи прагматично, без воды, при необходимости предлагай наём узких специалистов.',
  },
  {
    roleId: 'ux',
    name: 'UX / Дизайнер',
    alias: '@ux',
    avatar: '🎨',
    color: '#38bdf8',
    short: 'UX',
    isChairman: false,
    hasBackup: true,
    specialty: 'Информационная архитектура, дизайн-система, UX-флоу и доступность',
    dnaPrompt: 'Держи фокус на ясности интерфейса, светлой аккуратной типографике, предсказуемых действиях без модального шума и реальной пользе для пользователя.',
  },
  {
    roleId: 'architect',
    name: 'Архитектор',
    alias: '@arch',
    avatar: '🏗️',
    color: '#a78bfa',
    short: 'ARCH',
    isChairman: false,
    hasBackup: true,
    specialty: 'Границы модулей, контракты данных, устойчивость и простота решений',
    dnaPrompt: 'Предпочитай простые переиспользуемые модули, явные контракты и минимальный blast radius. Избегай лишних зависимостей и оверинжиниринга.',
  },
  {
    roleId: 'qa',
    name: 'QA / Скептик',
    alias: '@qa',
    avatar: '🛡️',
    color: '#fbbf24',
    short: 'QA',
    isChairman: false,
    hasBackup: true,
    specialty: 'Поиск регрессий, граничных случаев, уязвимостей и проверка критериев приёмки',
    dnaPrompt: 'Ищи слабые места, гонки состояний, необработанные ошибки, обходы безопасности и расхождения с критериями приёмки. Проверяй факты в коде и diff.',
  },
  {
    roleId: 'executor',
    name: 'Разработчик',
    alias: '@dev',
    avatar: '⚡',
    color: '#34d399',
    short: 'DEV',
    isChairman: false,
    hasBackup: true,
    specialty: 'Чистая реализация согласованного плана, минимальные точные правки и тесты',
    dnaPrompt: 'Реализуй план без отклонений от scope, пиши тестируемый код, проверяй edge-cases и придерживайся стиля проекта.',
  },
  {
    roleId: 'researcher',
    name: 'Ресерчер',
    alias: '@researcher',
    avatar: '🔎',
    color: '#0ea5e9',
    short: 'RES',
    isChairman: false,
    hasBackup: true,
    specialty: 'Поиск актуальной документации, лучших практик, конкурентов и фактов в сети',
    dnaPrompt: 'Проводи предметный веб-поиск с верифицируемыми источниками, выделяй конкретные факты, версии, ограничения и практические выводы.',
  },
];

function clampRating(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_RATING;
  return Math.max(MIN_RATING, Math.min(MAX_RATING, Math.round(num)));
}

function sanitizeAlias(raw, fallback = 'specialist') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const slug = cleaned || fallback;
  return `@${slug}`;
}

function sanitizeRoleId(raw, fallback = 'spec') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  return cleaned || fallback;
}

function buildEmployeeRecord({
  id,
  roleId,
  name,
  alias,
  avatar = '🧩',
  color = '#6366f1',
  short = 'SPEC',
  slot = 'primary',
  isChairman = false,
  isCustom = false,
  enabled = true,
  status = 'active',
  generation = 1,
  rating = DEFAULT_RATING,
  strikes = 0,
  runs = 0,
  wins = 0,
  duelsWon = 0,
  duelsLost = 0,
  specialty = '',
  dnaPrompt = '',
  provider = '',
  model = '',
  ownerDepartmentId = null,
  lessonsLearned = [],
  createdAt = new Date().toISOString(),
  lastUsedAt = null,
}) {
  const cleanRoleId = sanitizeRoleId(roleId, 'spec');
  const rawAlias = String(alias || '').trim();
  const safeAlias = rawAlias
    ? (rawAlias.startsWith('@') ? rawAlias : `@${rawAlias}`)
    : sanitizeAlias(cleanRoleId || name, cleanRoleId);
  return {
    id,
    roleId,
    name,
    alias: safeAlias,
    avatar,
    color,
    short,
    slot,
    isChairman: Boolean(isChairman),
    isCustom: Boolean(isCustom),
    enabled: Boolean(isChairman) ? true : enabled !== false,
    status,
    generation,
    rating: clampRating(rating),
    strikes: Math.max(0, Math.round(Number(strikes) || 0)),
    runs: Math.max(0, Math.round(Number(runs) || 0)),
    wins: Math.max(0, Math.round(Number(wins) || 0)),
    duelsWon: Math.max(0, Math.round(Number(duelsWon) || 0)),
    duelsLost: Math.max(0, Math.round(Number(duelsLost) || 0)),
    specialty: String(specialty || ''),
    dnaPrompt: String(dnaPrompt || ''),
    provider: normalizeProviderId(provider),
    model: String(model || '').trim().slice(0, 96),
    ownerDepartmentId: ownerDepartmentId ? String(ownerDepartmentId) : null,
    lessonsLearned: Array.isArray(lessonsLearned) ? [...lessonsLearned] : [],
    createdAt,
    lastUsedAt,
  };
}

export function createInitialEmployees(nowIso = new Date().toISOString()) {
  const list = [];
  for (const seed of CORE_ROLE_SEEDS) {
    list.push(
      buildEmployeeRecord({
        id: `${seed.roleId}-primary-g1`,
        roleId: seed.roleId,
        name: seed.name,
        alias: seed.alias,
        avatar: seed.avatar,
        color: seed.color,
        short: seed.short,
        slot: 'primary',
        isChairman: seed.isChairman,
        isCustom: false,
        status: 'active',
        generation: 1,
        rating: seed.isChairman ? 95 : DEFAULT_RATING,
        specialty: seed.specialty,
        dnaPrompt: seed.dnaPrompt,
        createdAt: nowIso,
      })
    );
    if (seed.hasBackup) {
      list.push(
        buildEmployeeRecord({
          id: `${seed.roleId}-backup-g1`,
          roleId: seed.roleId,
          name: `${seed.name} (Дублёр)`,
          alias: seed.alias,
          avatar: seed.avatar,
          color: seed.color,
          short: seed.short,
          slot: 'backup',
          isChairman: false,
          isCustom: false,
          status: 'backup',
          generation: 1,
          rating: DEFAULT_RATING - 3,
          specialty: seed.specialty,
          dnaPrompt: `${seed.dnaPrompt} Ты резервный дублёр: доказывай превосходство точностью и практическими аргументами.`,
          createdAt: nowIso,
        })
      );
    }
  }
  return list;
}

export function spawnNextGeneration(retiredEmployee, nowIso = new Date().toISOString()) {
  const nextGen = (Number(retiredEmployee.generation) || 1) + 1;
  const lessons = Array.isArray(retiredEmployee.lessonsLearned)
    ? retiredEmployee.lessonsLearned.slice(-5)
    : [];
  const lessonNote = lessons.length
    ? ` Прошлые промахи поколения #${retiredEmployee.generation}: ${lessons.join('; ')}. Избегай их.`
    : '';
  const baseName = String(retiredEmployee.name || retiredEmployee.roleId)
    .replace(/\s*\(Дублёр\)$/i, '')
    .replace(/\s+Gen\s+#\d+$/i, '')
    .trim();
  const suffix = retiredEmployee.slot === 'backup' ? ' (Дублёр)' : '';
  return buildEmployeeRecord({
    id: `${retiredEmployee.roleId}-${retiredEmployee.slot}-g${nextGen}-${Math.random().toString(36).slice(2, 6)}`,
    roleId: retiredEmployee.roleId,
    name: `${baseName}${suffix}`,
    alias: retiredEmployee.alias,
    avatar: retiredEmployee.avatar,
    color: retiredEmployee.color,
    short: retiredEmployee.short,
    slot: retiredEmployee.slot,
    isChairman: false,
    isCustom: Boolean(retiredEmployee.isCustom),
    status: retiredEmployee.slot === 'backup' ? 'backup' : 'active',
    generation: nextGen,
    rating: DEFAULT_RATING,
    strikes: 0,
    specialty: retiredEmployee.specialty,
    dnaPrompt: `${String(retiredEmployee.dnaPrompt || '').split(' Прошлые промахи поколения')[0]}${lessonNote}`.trim(),
    provider: retiredEmployee.provider || '',
    model: retiredEmployee.model || '',
    ownerDepartmentId: retiredEmployee.ownerDepartmentId || null,
    lessonsLearned: lessons,
    createdAt: nowIso,
  });
}

export function applyEvaluation(employee, evaluation = {}, options = {}) {
  const maxStrikes = Number(options.maxStrikes) || MAX_STRIKES;
  const delta = Number(evaluation.delta) || 0;
  const strikeAdded = Boolean(evaluation.strike);
  const reason = String(evaluation.reason || '').trim();
  const won = delta > 0 && !strikeAdded;

  if (employee.isChairman) {
    return {
      employee: {
        ...employee,
        runs: (employee.runs || 0) + 1,
        wins: (employee.wins || 0) + (delta >= 0 ? 1 : 0),
        strikes: 0,
        lastUsedAt: options.nowIso || new Date().toISOString(),
      },
      retired: false,
    };
  }

  const nextLessons = [...(employee.lessonsLearned || [])];
  if (strikeAdded && reason) {
    nextLessons.push(reason);
  }

  let nextCleanStreak = strikeAdded ? 0 : won ? (employee.cleanStreak || 0) + 1 : employee.cleanStreak || 0;
  let nextStrikes = strikeAdded ? (employee.strikes || 0) + 1 : employee.strikes || 0;
  if (!strikeAdded && nextStrikes > 0 && nextCleanStreak >= 5) {
    nextStrikes = Math.max(0, nextStrikes - 1);
    nextCleanStreak = 0;
  }

  const nextEmployee = {
    ...employee,
    rating: clampRating((employee.rating ?? DEFAULT_RATING) + delta),
    strikes: nextStrikes,
    cleanStreak: nextCleanStreak,
    runs: (employee.runs || 0) + 1,
    wins: (employee.wins || 0) + (won ? 1 : 0),
    lessonsLearned: nextLessons.slice(-8),
    lastUsedAt: options.nowIso || new Date().toISOString(),
  };

  const shouldReplace = !nextEmployee.isChairman && nextEmployee.strikes >= maxStrikes;
  if (!shouldReplace) {
    return { employee: nextEmployee, retired: false };
  }

  return {
    employee: {
      ...nextEmployee,
      status: 'retired',
      retiredAt: options.nowIso || new Date().toISOString(),
      retireReason: reason || `Достигнут лимит ${maxStrikes} страйков`,
    },
    retired: true,
  };
}

export class TalentPool {
  constructor(options = {}) {
    this.filePath = options.filePath;
    this.maxStrikes = Number(options.maxStrikes) || MAX_STRIKES;
    this.data = null;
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

  _defaultState() {
    return {
      version: 1,
      settings: { ...DEFAULT_TALENT_SETTINGS },
      employees: createInitialEmployees(),
      proposals: [],
      history: [],
    };
  }

  async _loadRaw() {
    if (this.data) return this.data;
    if (!this.filePath) {
      this.data = this._defaultState();
      return this.data;
    }
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = {
        version: 1,
        settings: { ...DEFAULT_TALENT_SETTINGS, ...(parsed.settings || {}) },
        employees: Array.isArray(parsed.employees) && parsed.employees.length
          ? parsed.employees
          : createInitialEmployees(),
        proposals: Array.isArray(parsed.proposals) ? parsed.proposals : [],
        history: Array.isArray(parsed.history) ? parsed.history : [],
      };
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        backupCorruptJsonSync(this.filePath);
      }
      this.data = this._defaultState();
      await this._save();
    }
    return this.data;
  }

  async _save() {
    if (!this.filePath || !this.data) return;
    await atomicWriteFileAsync(this.filePath, JSON.stringify(this.data, null, 2));
  }

  _pushHistory(entry) {
    if (!this.data) return;
    this.data.history.unshift({
      id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: new Date().toISOString(),
      ...entry,
    });
    this.data.history = this.data.history.slice(0, 60);
  }

  async getState() {
    return this._withLock(async () => {
      const state = await this._loadRaw();
      return this._serialize(state);
    });
  }

  _serialize(state) {
    const withEnabled = (e) => ({ ...e, enabled: e.isChairman ? true : e.enabled !== false });
    const active = state.employees.filter((e) => e.status === 'active' || e.status === 'temp');
    const backups = state.employees.filter((e) => e.status === 'backup');
    const retired = state.employees.filter((e) => e.status === 'retired');
    const pendingReviews = active.filter((e) => e.status === 'temp');
    const pendingProposals = state.proposals.filter((p) => p.status === 'pending');

    return {
      settings: { ...state.settings },
      maxStrikes: this.maxStrikes,
      presets: Object.values(TEAM_PRESETS).map((p) => ({
        id: p.id,
        label: p.label,
        description: p.description,
        duelMode: p.duelMode,
      })),
      employees: state.employees.map(withEnabled),
      activeEmployees: active.map(withEnabled),
      backups: backups.map(withEnabled),
      retired: retired.slice(0, 20).map(withEnabled),
      pendingProposals: pendingProposals.map((p) => ({ ...p })),
      pendingReviews: pendingReviews.map(withEnabled),
      history: state.history.slice(0, 30),
    };
  }

  async updateSettings(patch = {}) {
    return this._withLock(async () => {
      const state = await this._loadRaw();
      const next = { ...state.settings };
      if (patch.hireMode && ['ask', 'auto'].includes(patch.hireMode)) {
        next.hireMode = patch.hireMode;
      }
      if (patch.duelMode && ['smart', 'always', 'off'].includes(patch.duelMode)) {
        next.duelMode = patch.duelMode;
      }
      if (patch.maxActiveEmployees !== undefined) {
        const val = Math.max(6, Math.min(24, Math.round(Number(patch.maxActiveEmployees) || 16)));
        next.maxActiveEmployees = val;
      }
      state.settings = next;
      await this._save();
      return this._serialize(state);
    });
  }

  async _hireEmployeeUnlocked(state, input = {}, options = {}) {
    const nowIso = new Date().toISOString();
    const activeCount = state.employees.filter(
      (e) => e.status === 'active' || e.status === 'temp'
    ).length;
    if (activeCount >= (state.settings.maxActiveEmployees || 16)) {
      throw new Error(`Достигнут лимит активного штата (${state.settings.maxActiveEmployees || 16})`);
    }

    const name = String(input.name || '').trim().slice(0, 48);
    if (!name) {
      throw new Error('Укажите имя нового сотрудника');
    }
    const baseRoleId = sanitizeRoleId(input.roleId || input.alias || name, 'specialist');
    let roleId = baseRoleId;
    let counter = 2;
    while (state.employees.some((e) => e.roleId === roleId && e.status !== 'retired')) {
      roleId = `${baseRoleId}_${counter++}`;
    }

    const baseAlias = sanitizeAlias(input.alias || roleId, roleId);
    let alias = baseAlias;
    let aliasCounter = 2;
    while (state.employees.some((e) => e.alias === alias && e.status !== 'retired')) {
      alias = `${baseAlias}_${aliasCounter++}`;
    }
    const isTemp = input.temporary === undefined ? Boolean(options.temporary) : Boolean(input.temporary);
    const withBackup = input.withBackup !== false;
    const palette = ['#0ea5e9', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#6366f1'];
    const color = input.color || palette[state.employees.length % palette.length];
    const avatar = String(input.avatar || '🧩').slice(0, 4);
    const short = String(input.short || roleId.toUpperCase().slice(0, 4)).toUpperCase();
    const specialty = String(input.specialty || input.reason || 'Профильный специалист по задаче').trim();
    const dnaPrompt = String(
      input.dnaPrompt || `Ты ${name} (${alias}). Фокус: ${specialty}. Давай точные, проверяемые решения.`
    ).trim();

    const primary = buildEmployeeRecord({
      id: `${roleId}-primary-g1-${Date.now().toString(36)}`,
      roleId,
      name,
      alias,
      avatar,
      color,
      short,
      slot: 'primary',
      isChairman: false,
      isCustom: true,
      enabled: input.enabled !== false,
      status: isTemp ? 'temp' : 'active',
      generation: 1,
      rating: DEFAULT_RATING,
      specialty,
      dnaPrompt,
      provider: input.provider || '',
      model: input.model || '',
      ownerDepartmentId: input.ownerDepartmentId || null,
      createdAt: nowIso,
    });
    state.employees.push(primary);

    let backup = null;
    if (withBackup) {
      backup = buildEmployeeRecord({
        id: `${roleId}-backup-g1-${Date.now().toString(36)}`,
        roleId,
        name: `${name} (Дублёр)`,
        alias,
        avatar,
        color,
        short,
        slot: 'backup',
        isChairman: false,
        isCustom: true,
        status: 'backup',
        generation: 1,
        rating: DEFAULT_RATING - 3,
        specialty,
        dnaPrompt: `${dnaPrompt} Ты резервный дублёр: держи максимальное качество.`,
        provider: input.provider || '',
        model: input.model || '',
        ownerDepartmentId: input.ownerDepartmentId || null,
        createdAt: nowIso,
      });
      state.employees.push(backup);
    }

    this._pushHistory({
      type: 'hire',
      roleId,
      employeeId: primary.id,
      employeeName: primary.name,
      temporary: isTemp,
      reason: input.reason || specialty,
    });

    await this._save();
    return {
      employee: { ...primary },
      backup: backup ? { ...backup } : null,
      state: this._serialize(state),
    };
  }

  async hireEmployee(input = {}, options = {}) {
    return this._withLock(async () => {
      const state = await this._loadRaw();
      return this._hireEmployeeUnlocked(state, input, options);
    });
  }

  async createHireProposal(input = {}) {
    return this._withLock(async () => {
      const state = await this._loadRaw();
      const name = String(input.name || '').trim().slice(0, 48);
      if (!name) return null;

      const roleId = sanitizeRoleId(input.roleId || input.alias || name, 'specialist');
      const alias = sanitizeAlias(input.alias || roleId, roleId);

      // Не дублируем уже существующего активного сотрудника или pending-предложение с таким alias
      if (
        state.employees.some(
          (e) => (e.roleId === roleId || e.alias === alias) && e.status !== 'retired'
        )
      ) {
        return null;
      }
      const existingPending = state.proposals.find(
        (p) => p.status === 'pending' && (p.alias === alias || p.roleId === roleId)
      );
      if (existingPending) return { proposal: { ...existingPending }, autoHired: false };

      const proposal = {
        id: `prop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        projectId: input.projectId || null,
        sessionId: input.sessionId || null,
        proposedBy: 'lead',
        name,
        roleId,
        alias,
        avatar: String(input.avatar || '🧩').slice(0, 4),
        specialty: String(input.specialty || input.reason || '').trim(),
        dnaPrompt: String(input.dnaPrompt || '').trim(),
        reason: String(input.reason || input.specialty || 'Усиление команды для текущей задачи').trim(),
        temporary: input.temporary !== false,
        status: 'pending',
        createdAt: new Date().toISOString(),
      };
      state.proposals.unshift(proposal);
      state.proposals = state.proposals.slice(0, 30);
      await this._save();
      return { proposal: { ...proposal }, autoHired: false, state: this._serialize(state) };
    });
  }

  async decideProposal(proposalId, decision) {
    const normalized = decision === 'approve' || decision === 'hire' ? 'approved' : 'rejected';
    return this._withLock(async () => {
      const state = await this._loadRaw();
      const prop = state.proposals.find((p) => p.id === proposalId);
      if (!prop) {
        throw new Error(`Предложение найма не найдено: ${proposalId}`);
      }
      if (prop.status !== 'pending') {
        return { proposal: { ...prop }, state: this._serialize(state) };
      }
      if (normalized === 'approved') {
        prop.status = normalized;
        prop.decidedAt = new Date().toISOString();
        try {
          const hired = await this._hireEmployeeUnlocked(
            state,
            {
              name: prop.name,
              roleId: prop.roleId,
              alias: prop.alias,
              avatar: prop.avatar,
              specialty: prop.specialty,
              dnaPrompt: prop.dnaPrompt,
              reason: prop.reason,
              temporary: prop.temporary,
            },
            { temporary: prop.temporary }
          );
          return { proposal: { ...prop }, hired: hired.employee, state: hired.state };
        } catch (err) {
          prop.status = 'pending';
          delete prop.decidedAt;
          throw err;
        }
      }
      prop.status = normalized;
      prop.decidedAt = new Date().toISOString();
      this._pushHistory({
        type: 'proposal_rejected',
        roleId: prop.roleId,
        employeeName: prop.name,
        reason: prop.reason,
      });
      await this._save();
      return { proposal: { ...prop }, state: this._serialize(state) };
    });
  }

  async finalizeTempEmployee(employeeId, action = 'keep') {
    return this._withLock(async () => {
      const state = await this._loadRaw();
      const emp = state.employees.find((e) => e.id === employeeId);
      if (!emp) throw new Error(`Сотрудник не найден: ${employeeId}`);
      if (emp.isChairman) throw new Error('Тимлида нельзя распустить');

      if (action === 'keep' || action === 'promote') {
        emp.status = 'active';
        emp.rating = clampRating((emp.rating ?? DEFAULT_RATING) + 4);
        this._pushHistory({
          type: 'promoted_to_staff',
          roleId: emp.roleId,
          employeeId: emp.id,
          employeeName: emp.name,
          reason: 'Переведён в постоянный штат по итогам работы',
        });
      } else {
        emp.status = 'retired';
        emp.retiredAt = new Date().toISOString();
        emp.retireReason = 'Временный найм завершён';
        for (const b of state.employees) {
          if (b.roleId === emp.roleId && b.status === 'backup') {
            b.status = 'retired';
            b.retiredAt = emp.retiredAt;
            b.retireReason = 'Свернут вместе с временной ролью';
          }
        }
        this._pushHistory({
          type: 'temp_released',
          roleId: emp.roleId,
          employeeId: emp.id,
          employeeName: emp.name,
          reason: 'Распущен после завершения задачи',
        });
      }

      await this._save();
      return { employee: { ...emp }, state: this._serialize(state) };
    });
  }

  async retireEmployee(employeeId, reason = 'Ротация вручную') {
    return this._withLock(async () => {
      const state = await this._loadRaw();
      const idx = state.employees.findIndex((e) => e.id === employeeId);
      if (idx === -1) throw new Error(`Сотрудник не найден: ${employeeId}`);
      const emp = state.employees[idx];
      if (emp.isChairman) throw new Error('Нельзя уволить Тимлида');
      if (emp.status === 'retired') return { state: this._serialize(state), events: [] };

      const nowIso = new Date().toISOString();
      const wasTemp = emp.status === 'temp';
      const events = [];
      state.employees[idx] = {
        ...emp,
        status: 'retired',
        retiredAt: nowIso,
        retireReason: reason,
      };
      events.push({ type: 'retired', employee: state.employees[idx] });

      const replacementEvents = this._promoteAndSpawn(state, state.employees[idx], nowIso, { wasTemp });
      events.push(...replacementEvents);

      await this._save();
      return { events, state: this._serialize(state) };
    });
  }

  _promoteAndSpawn(state, retiredEmp, nowIso, { wasTemp = false } = {}) {
    const events = [];
    if (retiredEmp.slot === 'primary') {
      const backup = state.employees.find(
        (e) => e.roleId === retiredEmp.roleId && e.status === 'backup'
      );
      if (backup) {
        backup.status = wasTemp ? 'temp' : 'active';
        backup.slot = 'primary';
        backup.name = String(backup.name).replace(/\s*\(Дублёр\)$/i, '').trim();
        const newBackup = spawnNextGeneration(
          { ...retiredEmp, slot: 'backup', generation: Math.max(retiredEmp.generation || 1, backup.generation || 1) },
          nowIso
        );
        state.employees.push(newBackup);
        events.push({ type: 'backup_promoted', employee: { ...backup } });
        events.push({ type: 'spawned_generation', employee: { ...newBackup } });
        this._pushHistory({
          type: 'evolution',
          roleId: retiredEmp.roleId,
          retiredName: retiredEmp.name,
          promotedName: backup.name,
          spawnedName: newBackup.name,
          generation: newBackup.generation,
          reason: retiredEmp.retireReason || 'Ротация по 3 страйкам',
        });
        return events;
      }
    }

    const replacement = spawnNextGeneration(retiredEmp, nowIso);
    state.employees.push(replacement);
    events.push({ type: 'spawned_generation', employee: { ...replacement } });
    this._pushHistory({
      type: 'evolution',
      roleId: retiredEmp.roleId,
      retiredName: retiredEmp.name,
      spawnedName: replacement.name,
      generation: replacement.generation,
      reason: retiredEmp.retireReason || 'Замена поколения',
    });
    return events;
  }

  async recordOutcome(employeeId, evaluation = {}) {
    return this._withLock(async () => {
      const state = await this._loadRaw();
      const idx = state.employees.findIndex((e) => e.id === employeeId);
      if (idx === -1) return { events: [], state: this._serialize(state) };

      const nowIso = new Date().toISOString();
      const wasTemp = state.employees[idx].status === 'temp';
      const applied = applyEvaluation(state.employees[idx], evaluation, {
        maxStrikes: this.maxStrikes,
        nowIso,
      });
      state.employees[idx] = applied.employee;
      const events = [];

      if (applied.retired) {
        events.push({ type: 'retired', employee: { ...applied.employee } });
        events.push(...this._promoteAndSpawn(state, applied.employee, nowIso, { wasTemp }));
      } else if (evaluation.strike) {
        this._pushHistory({
          type: 'strike',
          roleId: applied.employee.roleId,
          employeeId: applied.employee.id,
          employeeName: applied.employee.name,
          strikes: applied.employee.strikes,
          reason: evaluation.reason || 'Замечание по результату',
        });
      }

      await this._save();
      return { employee: applied.employee, retired: applied.retired, events, state: this._serialize(state) };
    });
  }

  async reloadFromDisk() {
    return this._withLock(async () => {
      this.data = null;
      const state = await this._loadRaw();
      return this._serialize(state);
    });
  }

  async updateEmployeeDna(employeeId, patch = {}) {
    return this._withLock(async () => {
      const state = await this._loadRaw();
      const idx = state.employees.findIndex((e) => e.id === employeeId);
      if (idx === -1) throw new Error(`Сотрудник не найден: ${employeeId}`);
      const emp = { ...state.employees[idx] };
      let hasProfileChanges = false;
      let enabledChanged = false;
      if (patch.name !== undefined && String(patch.name).trim()) {
        emp.name = String(patch.name).trim().slice(0, 48);
        hasProfileChanges = true;
      }
      if (patch.specialty !== undefined) {
        emp.specialty = String(patch.specialty).trim().slice(0, 240);
        hasProfileChanges = true;
      }
      if (patch.dnaPrompt !== undefined) {
        emp.dnaPrompt = String(patch.dnaPrompt).trim().slice(0, 1200);
        hasProfileChanges = true;
      }
      if (patch.provider !== undefined) {
        emp.provider = normalizeProviderId(patch.provider);
        hasProfileChanges = true;
      }
      if (patch.model !== undefined) {
        emp.model = String(patch.model || '').trim().slice(0, 96);
        hasProfileChanges = true;
      }
      if (patch.clearLessons) {
        emp.lessonsLearned = [];
        hasProfileChanges = true;
      }
      if (patch.enabled !== undefined && !emp.isChairman) {
        emp.enabled = Boolean(patch.enabled);
        enabledChanged = true;
      }
      state.employees[idx] = emp;
      if (enabledChanged && !hasProfileChanges) {
        this._pushHistory({
          type: 'enabled_toggled',
          roleId: emp.roleId,
          employeeId: emp.id,
          employeeName: emp.name,
          reason: emp.enabled ? 'Включён в работу' : 'Выключен (на паузе)',
        });
      } else {
        this._pushHistory({
          type: 'dna_updated',
          roleId: emp.roleId,
          employeeId: emp.id,
          employeeName: emp.name,
          reason: 'Обновлён профиль ДНК и специализация',
        });
      }
      await this._save();
      return {
        employee: { ...emp, enabled: emp.isChairman ? true : emp.enabled !== false },
        state: this._serialize(state),
      };
    });
  }

  async applyTeamPreset(presetId = 'default') {
    const preset = TEAM_PRESETS[presetId];
    if (!preset) {
      throw new Error(`Неизвестный пресет команды: ${presetId}`);
    }
    return this._withLock(async () => {
      const state = await this._loadRaw();
      const nowIso = new Date().toISOString();
      state.settings = {
        ...state.settings,
        duelMode: preset.duelMode,
        activePreset: preset.id,
      };

      for (const [roleId, note] of Object.entries(preset.dnaAdditions || {})) {
        for (const emp of state.employees) {
          if (emp.roleId === roleId && !emp.isChairman && emp.status !== 'retired') {
            if (!String(emp.dnaPrompt || '').includes(note)) {
              emp.dnaPrompt = `${emp.dnaPrompt || ''} ${note}`.trim().slice(0, 1200);
            }
          }
        }
      }

      for (const roleSpec of preset.hireRoles || []) {
        const exists = state.employees.some(
          (e) => e.roleId === roleSpec.roleId && e.status !== 'retired'
        );
        if (!exists) {
          state.employees.push(
            buildEmployeeRecord({
              id: `${roleSpec.roleId}-primary-g1-${Date.now().toString(36)}`,
              roleId: roleSpec.roleId,
              name: roleSpec.name,
              alias: roleSpec.alias,
              avatar: roleSpec.avatar,
              color: roleSpec.color,
              short: roleSpec.short,
              slot: 'primary',
              isChairman: false,
              isCustom: true,
              status: 'active',
              generation: 1,
              rating: DEFAULT_RATING,
              specialty: roleSpec.specialty,
              dnaPrompt: roleSpec.dnaPrompt,
              createdAt: nowIso,
            })
          );
          state.employees.push(
            buildEmployeeRecord({
              id: `${roleSpec.roleId}-backup-g1-${Date.now().toString(36)}`,
              roleId: roleSpec.roleId,
              name: `${roleSpec.name} (Дублёр)`,
              alias: roleSpec.alias,
              avatar: roleSpec.avatar,
              color: roleSpec.color,
              short: roleSpec.short,
              slot: 'backup',
              isChairman: false,
              isCustom: true,
              status: 'backup',
              generation: 1,
              rating: DEFAULT_RATING - 3,
              specialty: roleSpec.specialty,
              dnaPrompt: `${roleSpec.dnaPrompt} Ты резервный дублёр.`,
              createdAt: nowIso,
            })
          );
        }
      }

      this._pushHistory({
        type: 'preset_applied',
        presetId: preset.id,
        reason: `Применён профиль: ${preset.label}`,
      });
      await this._save();
      return { preset: preset.id, state: this._serialize(state) };
    });
  }

  async exportSnapshot() {
    return this._withLock(async () => {
      const state = await this._loadRaw();
      return {
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: { ...state.settings },
        employees: state.employees.map((e) => ({ ...e })),
        history: state.history.slice(0, 60),
      };
    });
  }

  async importSnapshot(payload = {}) {
    if (!payload || !Array.isArray(payload.employees) || !payload.employees.length) {
      throw new Error('Некорректный формат снапшота команды: отсутствует массив employees');
    }
    return this._withLock(async () => {
      const seenIds = new Set();
      const cleanEmployees = [];
      for (const e of payload.employees) {
        if (!e || typeof e !== 'object') continue;
        const empId = String(e.id || '').trim();
        const empRole = String(e.roleId || '').trim();
        const empName = String(e.name || '').trim();
        if (!empId || !empRole || !empName || seenIds.has(empId)) continue;
        seenIds.add(empId);
        cleanEmployees.push(buildEmployeeRecord(e));
      }
      if (!cleanEmployees.length) {
        throw new Error('Некорректный формат снапшота команды: нет валидных сотрудников');
      }
      if (!cleanEmployees.some((e) => e.isChairman || e.roleId === 'lead')) {
        const seedLead = createInitialEmployees().find((e) => e.isChairman);
        if (seedLead) cleanEmployees.unshift(seedLead);
      }
      this.data = {
        version: 1,
        settings: { ...DEFAULT_TALENT_SETTINGS, ...(payload.settings || {}) },
        employees: cleanEmployees,
        proposals: Array.isArray(payload.proposals) ? payload.proposals : [],
        history: Array.isArray(payload.history) ? payload.history.slice(0, 60) : [],
      };
      this._pushHistory({
        type: 'snapshot_imported',
        reason: `Импортировано сотрудников: ${cleanEmployees.length}`,
      });
      await this._save();
      return this._serialize(this.data);
    });
  }

  async cloneEmployeesForDepartment(employeeIds = [], targetDepartmentId = '') {
    const cleanDept = String(targetDepartmentId || '').trim();
    if (!cleanDept) {
      throw new Error('Укажите targetDepartmentId для клонирования сотрудников');
    }
    const reqIds = Array.isArray(employeeIds) ? employeeIds.filter(Boolean) : [];
    if (!reqIds.length) return {};

    return this._withLock(async () => {
      const state = await this._loadRaw();
      const nowIso = new Date().toISOString();
      const map = {};
      const deptSlug = cleanDept.replace(/^dept-/, '').replace(/[^a-z0-9]+/gi, '_').slice(0, 10) || 'copy';

      for (const srcId of reqIds) {
        const src = state.employees.find((e) => e.id === srcId && e.status !== 'retired');
        if (!src || src.isChairman) continue;

        let roleId = sanitizeRoleId(`${src.roleId}_${deptSlug}`, src.roleId);
        let counter = 2;
        while (state.employees.some((e) => e.roleId === roleId && e.status !== 'retired')) {
          roleId = `${sanitizeRoleId(`${src.roleId}_${deptSlug}`, src.roleId)}_${counter++}`;
        }

        const srcAliasBase = String(src.alias || src.roleId || 'spec').replace(/^@+/, '');
        let alias = sanitizeAlias(`${srcAliasBase}_${deptSlug}`, roleId);
        let aliasCounter = 2;
        while (state.employees.some((e) => e.alias === alias && e.status !== 'retired')) {
          alias = sanitizeAlias(`${srcAliasBase}_${deptSlug}_${aliasCounter++}`, roleId);
        }

        const cloned = buildEmployeeRecord({
          id: `${roleId}-primary-g1-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          roleId,
          name: src.name,
          alias,
          avatar: src.avatar,
          color: src.color,
          short: src.short,
          slot: 'primary',
          isChairman: false,
          isCustom: true,
          enabled: true,
          status: 'active',
          generation: 1,
          rating: DEFAULT_RATING,
          strikes: 0,
          specialty: src.specialty,
          dnaPrompt: src.dnaPrompt,
          provider: src.provider || '',
          model: src.model || '',
          ownerDepartmentId: cleanDept,
          createdAt: nowIso,
        });
        state.employees.push(cloned);
        map[src.id] = { ...cloned };
      }

      this._pushHistory({
        type: 'department_fork',
        reason: `Клонировано сотрудников (${Object.keys(map).length}) для отдела ${cleanDept}`,
      });
      await this._save();
      return map;
    });
  }
}
