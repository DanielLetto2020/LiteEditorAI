import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorktreeGitContext } from './fs-utils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_DIR = path.resolve(__dirname, '..');

const envFileCache = new Map();

export function parsePort(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  return fallback;
}

function parsePositiveInt(raw, fallback, min = 1000, max = 86400000) {
  const n = Number(raw);
  if (Number.isFinite(n) && Math.floor(n) === n && n >= min && n <= max) return n;
  return fallback;
}

/**
 * Parse key=value pairs from .env without mutating process.env (cached by mtimeMs + size).
 */
function parseEnvFile(filePath) {
  let st = null;
  try {
    st = fs.statSync(filePath);
  } catch {
    envFileCache.set(filePath, { mtimeMs: -1, size: -1, data: {} });
    return {};
  }
  const cached = envFileCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.data;
  }

  const result = {};
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  envFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data: result });
  return result;
}

/**
 * Dynamically load Quorum configuration (re-reads .env on each call).
 */
export function loadConfig() {
  const envPath = path.join(PROJECT_DIR, '.env');
  const fileEnv = parseEnvFile(envPath);

  const get = (key, fallback = '') => {
    if (Object.prototype.hasOwnProperty.call(fileEnv, key)) {
      return fileEnv[key];
    }
    if (process.env[key] !== undefined && process.env[key] !== '') {
      return process.env[key];
    }
    return fallback;
  };

  // Runtime isolation overrides (for canary & automated tests) take priority over .env
  const getEnvFirst = (key, fallback = '') => {
    if (process.env[key] !== undefined && process.env[key] !== '') {
      return process.env[key];
    }
    return get(key, fallback);
  };

  const projectsRoot = path.resolve(
    getEnvFirst('QUORUM_PROJECTS_ROOT', os.homedir())
  );
  const dataDir = path.resolve(
    getEnvFirst('QUORUM_DATA_DIR', path.join(PROJECT_DIR, '.data'))
  );
  const rawSelfRepoDir = getEnvFirst('QUORUM_SELF_REPO_DIR', '');
  const selfRepoDir = rawSelfRepoDir ? path.resolve(rawSelfRepoDir) : PROJECT_DIR;

  const embeddedMode =
    getEnvFirst('QUORUM_EMBEDDED_MODE', '') === '1' ||
    getEnvFirst('QUORUM_EMBEDDED', '') === '1';
  const rawDefaultRepo = Object.prototype.hasOwnProperty.call(process.env, 'QUORUM_DEFAULT_REPO')
    ? process.env.QUORUM_DEFAULT_REPO
    : get('QUORUM_DEFAULT_REPO', '');

  const rawAiCwd = getEnvFirst('QUORUM_AI_CWD', '');
  const hasExplicitDataDir = Boolean(
    (process.env.QUORUM_DATA_DIR !== undefined && process.env.QUORUM_DATA_DIR !== '') ||
      Object.prototype.hasOwnProperty.call(fileEnv, 'QUORUM_DATA_DIR')
  );
  const defaultAiCwd = rawAiCwd
    ? path.resolve(rawAiCwd)
    : hasExplicitDataDir
      ? path.join(dataDir, 'ai-cwd')
      : path.join(os.homedir(), '.cache', 'quorum-ai-cwd');

  const rawSelfDevRo = getEnvFirst('QUORUM_SELF_DEV_READONLY', '');
  const selfDevReadOnly =
    rawSelfDevRo === '1'
      ? true
      : rawSelfDevRo === '0'
        ? false
        : Boolean(embeddedMode && !resolveWorktreeGitContext(selfRepoDir).isGit);

  return {
    projectDir: PROJECT_DIR,
    selfRepoDir,
    host: getEnvFirst('QUORUM_HOST', '127.0.0.1'),
    port: parsePort(getEnvFirst('QUORUM_PORT', '5790'), 5790),
    embeddedMode,
    selfDevEnabled: true,
    selfDevReadOnly,
    allowAnyRepo: getEnvFirst('QUORUM_ALLOW_ANY_REPO', '') === '1',
    disableIpv6: getEnvFirst('QUORUM_DISABLE_IPV6', '') === '1',
    authToken: getEnvFirst('QUORUM_AUTH_TOKEN', ''),
    agyBin: getEnvFirst('AGY_BIN', path.join(os.homedir(), '.local', 'bin', 'agy')),
    nodeBinDir: getEnvFirst('NODE_BIN_DIR', path.dirname(process.execPath)),
    chairmanModel: getEnvFirst('QUORUM_CHAIRMAN_MODEL', 'gemini-4-neon-high'),
    teamModel: getEnvFirst('QUORUM_TEAM_MODEL', 'gemini-4-hydrogen-high'),
    defaultRepo: rawDefaultRepo ? path.resolve(rawDefaultRepo) : '',
    defaultSiteUrl: getEnvFirst('QUORUM_DEFAULT_SITE_URL', ''),
    projectsRoot,
    allowedRoots: [...new Set([projectsRoot, PROJECT_DIR, selfRepoDir])],
    dataDir,
    projectsDataDir: path.join(dataDir, 'projects'),
    backupsDir: path.join(dataDir, 'backups'),
    webCacheFile: path.join(dataDir, 'web-cache.json'),
    worktreesDir: path.join(dataDir, 'worktrees'),
    aiCwd: defaultAiCwd,
    talentPoolFile: path.join(dataDir, 'talent-pool.json'),
    departmentsFile: path.join(dataDir, 'departments.json'),
    knowledgeDir: path.join(dataDir, 'knowledge'),
    appVersion: getEnvFirst('QUORUM_APP_VERSION', 'embedded'),
    maxRunTokens: Math.max(0, Number.parseInt(getEnvFirst('QUORUM_MAX_RUN_TOKENS', '0'), 10) || 0),
    maxRunDurationMs: Math.max(0, Number.parseInt(getEnvFirst('QUORUM_MAX_RUN_DURATION_MS', '0'), 10) || 0),
    maxNeonCalls: Math.max(0, Number.parseInt(getEnvFirst('QUORUM_MAX_NEON_CALLS', '0'), 10) || 0),
    labDevTimeoutMs: parsePositiveInt(getEnvFirst('QUORUM_LAB_DEV_TIMEOUT_MS', ''), 0, 10000, 86400000),
    labGpuDevTimeoutMs: parsePositiveInt(getEnvFirst('QUORUM_LAB_GPU_DEV_TIMEOUT_MS', ''), 3600000, 30000, 86400000),
    labDevStallTimeoutMs: parsePositiveInt(getEnvFirst('QUORUM_LAB_DEV_STALL_TIMEOUT_MS', ''), 0, 10000, 86400000),
    labSalvageTimeoutMs: parsePositiveInt(getEnvFirst('QUORUM_LAB_SALVAGE_TIMEOUT_MS', ''), 0, 10000, 3600000),
    labDevSoftCapMax: parsePositiveInt(getEnvFirst('QUORUM_LAB_DEV_SOFT_CAP_MAX', ''), 35, 2, 500),
    labWatchdogHangMs: parsePositiveInt(getEnvFirst('QUORUM_WATCHDOG_HANG_MS', ''), 300000, 1000, 3600000),
    labWatchdogGpuIdlePct: Math.max(0, Math.min(100, Number.parseInt(getEnvFirst('QUORUM_WATCHDOG_GPU_IDLE_PCT', '10'), 10) || 10)),
    labPhaseAStepRatio: (() => {
      const n = Number.parseFloat(getEnvFirst('QUORUM_PHASE_A_STEP_RATIO', '0.35'));
      return Number.isFinite(n) ? Math.max(0.1, Math.min(0.8, n)) : 0.35;
    })(),
    labFastScreenMaxDegradationPct: (() => {
      const n = Number.parseFloat(getEnvFirst('QUORUM_FAST_SCREEN_MAX_DEG_PCT', '3.0'));
      return Number.isFinite(n) ? Math.max(0.5, Math.min(50, n)) : 3.0;
    })(),
    labDiminishingReturnsPct: (() => {
      const n = Number.parseFloat(getEnvFirst('QUORUM_DIMINISHING_RETURNS_PCT', '0.15'));
      return Number.isFinite(n) ? Math.max(0.05, Math.min(10, n)) : 0.15;
    })(),
    gpuMinFreeMb: (() => {
      const n = Number.parseInt(getEnvFirst('QUORUM_GPU_MIN_FREE_MB', '2048'), 10);
      return Number.isFinite(n) ? Math.max(0, n) : 2048;
    })(),
    gpuMaxUtil: Math.max(1, Math.min(100, Number.parseInt(getEnvFirst('QUORUM_GPU_MAX_UTIL', '80'), 10) || 80)),
    maxCpuLabs: Math.max(0, Number.parseInt(getEnvFirst('QUORUM_MAX_CPU_LABS', '0'), 10) || 0),
    cpuMaxUtil: Math.max(1, Math.min(100, Number.parseInt(getEnvFirst('QUORUM_CPU_MAX_UTIL', '85'), 10) || 85)),
    minFreeRamMb: (() => {
      const n = Number.parseInt(getEnvFirst('QUORUM_MIN_FREE_RAM_MB', '2048'), 10);
      return Number.isFinite(n) ? Math.max(0, n) : 2048;
    })(),
  };
}
