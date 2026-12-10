import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { extractJsonPayload } from './agy-client.mjs';
import { buildAugmentedEnv } from './ai-provider-router.mjs';
import { writeProjectAdr } from './adr-exporter.mjs';
import { checkBudgetStatus, normalizeBudgetLimits } from './budget-guard.mjs';
import { loadConfig } from './config.mjs';
import {
  assertPathInside,
  buildSelfDevHostContractsDigest,
  findProtectedCoreViolations,
  resolveWorktreeGitContext,
} from './fs-utils.mjs';
import { FATAL_AUTH_GEO_RE, normalizeLabMetrics, sanitizeLabSlug } from './lab-store.mjs';
import { INCUBATOR_PROJECT_ID, makeError, resolveIncubatorDir } from './errors.mjs';
import { execWithProcessGroupKill } from './process-utils.mjs';
import { formatProjectMemoryForPrompt } from './project-knowledge.mjs';
import { loadProjectProfile } from './project-profile.mjs';
import { syncLabToProjectQuorum, removeLabStorageArtifacts, resolveProjectStorageDir } from './project-workspace.mjs';
import { checkTorchCompileSafety, ResourceScheduler } from './resource-scheduler.mjs';
import {
  applyStoppingRuleToQueuedBranches,
  computeBaselineConfigHash,
  computeDepthDecayPenalty,
  createHeartbeatWatchdog,
  discoverGpuExperimentEntrypoint,
  enforceWinnerReproducibility,
  ensureSharedHarnessDir,
  evaluateBranchDiminishingReturns,
  evaluateFastPathReviewGate,
  evaluateFastScreenGate,
  execWithHeartbeatWatchdog,
  formatBaselineRegistryForPrompt,
  loadBaselineRegistry,
  loadSeedCheckpoints,
  loadVerifiedSources,
  lookupBaselineEntry,
  mergeSeedCheckpointsIntoMetrics,
  readSharedIndexForPrompt,
  rebuildSharedIndex,
  recordBaselineEntry,
  recordVerifiedSources,
  resolveCanonicalBaselineKey,
  resolvePhaseModelProfile,
  saveBaselineRegistry,
  saveVerifiedSources,
  shouldSkipWebScoutForNode,
} from './lab-accelerator.mjs';
import {
  buildIdeationBlacklist,
  buildProjectCodeIndex,
  compressTelegraph,
  dedupPromptBlocks,
  dedupSharedIndex,
  formatTelegraphBoardExport,
} from './lab-telegraph.mjs';
import { evaluateCalibratedFilter, jaccardSimilarity, tokenizeHypothesis } from './text-similarity.mjs';
import { resolveGitRoot } from './workspace-git.mjs';

export {
  buildIdeationBlacklist,
  buildProjectCodeIndex,
  compressTelegraph,
  dedupPromptBlocks,
  dedupSharedIndex,
  formatTelegraphBoardExport,
  execWithProcessGroupKill,
  applyStoppingRuleToQueuedBranches,
  computeBaselineConfigHash,
  computeDepthDecayPenalty,
  createHeartbeatWatchdog,
  discoverGpuExperimentEntrypoint,
  enforceWinnerReproducibility,
  ensureSharedHarnessDir,
  evaluateBranchDiminishingReturns,
  evaluateFastPathReviewGate,
  evaluateFastScreenGate,
  execWithHeartbeatWatchdog,
  loadBaselineRegistry,
  loadSeedCheckpoints,
  loadVerifiedSources,
  lookupBaselineEntry,
  mergeSeedCheckpointsIntoMetrics,
  rebuildSharedIndex,
  recordBaselineEntry,
  recordVerifiedSources,
  resolveCanonicalBaselineKey,
  resolvePhaseModelProfile,
  saveBaselineRegistry,
  saveVerifiedSources,
  shouldSkipWebScoutForNode,
};

export const RESUME_TTL_MS = 1_800_000;
export const LEAD_RESUME_MAX_USES = 10;
export const LEAD_RESUME_WINDOW_USES = 3;
export const LEAD_RESUME_MAX_CTX = 120_000;
export const REVIEW_RESUME_MAX_USES = 6;
export const RESUME_MIN_CACHE_HIT_PCT = 15;

export function resolveResumeCandidate(
  map,
  key,
  {
    maxUses = LEAD_RESUME_MAX_USES,
    maxCtxTokens = LEAD_RESUME_MAX_CTX,
    ttlMs = RESUME_TTL_MS,
    nowMs = Date.now(),
    inputHash = '',
    epoch = 0,
  } = {}
) {
  if (!map || !key) return '';
  const rec = map.get(key);
  if (!rec || !rec.convId) return '';
  if ((rec.uses || 0) >= maxUses) return '';
  if ((rec.approxCtxTokens || 0) >= maxCtxTokens) return '';
  if (rec.lastAt && nowMs - rec.lastAt >= ttlMs) return '';
  if ((rec.uses || 0) > 1 && Number(rec.lastCacheHitPct ?? 100) < RESUME_MIN_CACHE_HIT_PCT) return '';
  if (inputHash && rec.inputHash && rec.inputHash !== inputHash) return '';
  if (epoch && rec.epoch && rec.epoch !== epoch) return '';
  return rec.convId;
}

export function recordResumeSession(
  map,
  key,
  res,
  prevRec = null,
  { usedConvId = '', nowMs = Date.now(), inputHash = '', epoch = 0 } = {}
) {
  if (!map || !key) return;
  const hitPct = Number(res?.metrics?.cacheHitPct ?? 0);
  if (!res?.conversationId) {
    map.delete(key);
    return;
  }
  const sameConv = Boolean(usedConvId && res.conversationId === usedConvId);
  const continuedOtherConv = Boolean(
    usedConvId && !sameConv && res?.isResumed !== false && hitPct >= RESUME_MIN_CACHE_HIT_PCT
  );
  if (sameConv && hitPct < RESUME_MIN_CACHE_HIT_PCT) {
    map.delete(key);
    return;
  }
  const isContinuation = sameConv || continuedOtherConv;
  const stepCtx = Number(res?.metrics?.inputTokens || res?.metrics?.totalTokens || 0) + Number(res?.metrics?.outputTokens || 0);
  const nextUses = isContinuation && prevRec ? (prevRec.uses || 1) + 1 : 1;
  const approxCtxTokens = isContinuation && prevRec
    ? Math.max(Number(prevRec.approxCtxTokens || 0) + stepCtx, Number(res?.metrics?.cachedTokens || 0) + stepCtx)
    : stepCtx;
  map.set(key, {
    convId: res.conversationId,
    uses: nextUses,
    lastAt: nowMs,
    approxCtxTokens,
    lastCacheHitPct: hitPct,
    ...(inputHash ? { inputHash } : {}),
    ...(epoch ? { epoch } : {}),
  });
}

export function clearLabResumeEntries(map, labId) {
  if (!map || !labId) return;
  map.delete(labId);
  const prefix = `${labId}::`;
  for (const k of [...map.keys()]) {
    if (String(k).startsWith(prefix)) map.delete(k);
  }
}

export function isTechnicalSalvageError(output = '') {
  const txt = String(output || '');
  if (!txt) return false;
  if (
    /AssertionError/i.test(txt) &&
    !/(?:SyntaxError|ImportError|ModuleNotFoundError|NameError|TypeError|AttributeError|IndentationError|load_state_dict|OutOfMemoryError|CUDA out of memory)/i.test(
      txt
    )
  ) {
    return false;
  }
  return /(?:SyntaxError|IndentationError|ImportError|ModuleNotFoundError|RuntimeError|ReferenceError|NameError|TypeError|AttributeError|KeyError|ValueError|UnboundLocalError|IndexError|ZeroDivisionError|OutOfMemoryError|CUDA out of memory|ERR_MODULE_NOT_FOUND|Missing\s+\._orig_mod|load_state_dict)/i.test(
    txt
  );
}

export async function collectLabEnvProfile(worktreePath = '', repoPath = '') {
  const profile = {
    collectedAt: new Date().toISOString(),
    nodeVersion: process.version,
    pythonBin: resolvePythonExecutable(worktreePath, repoPath),
    hasFfmpeg: false,
    hasGpu: false,
    gpuDepsDetected: false,
    gpuName: '',
    vramMb: 0,
    torchCompileHint: '',
    notes: [],
  };
  for (const baseDir of [worktreePath, repoPath]) {
    if (!baseDir) continue;
    for (const depFile of ['requirements.txt', 'pyproject.toml', 'environment.yml']) {
      try {
        const depPath = path.join(baseDir, depFile);
        if (!fs.existsSync(depPath)) continue;
        const txt = fs.readFileSync(depPath, 'utf8').slice(0, 64000);
        if (/\b(?:torch|torchvision|torchaudio|tensorflow|cupy|jax|triton|bitsandbytes|vllm|onnxruntime-gpu|flash-attn)\b/i.test(txt)) {
          profile.gpuDepsDetected = true;
          break;
        }
      } catch {
        // ignore unreadable manifest
      }
    }
    if (profile.gpuDepsDetected) break;
  }
  try {
    await execFileAsync('which', ['ffmpeg'], { timeout: 1200 });
    profile.hasFfmpeg = true;
  } catch {
    // ffmpeg optional
  }
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 1500 }
    );
    const firstLine = String(stdout || '').trim().split(/\r?\n/)[0] || '';
    if (firstLine) {
      const [gName, vramRaw] = firstLine.split(',').map((s) => String(s || '').trim());
      profile.hasGpu = true;
      profile.gpuName = gName || 'CUDA GPU';
      profile.vramMb = Math.max(0, Number.parseInt(vramRaw || '0', 10) || 0);
      profile.torchCompileHint = 'avoid torch.compile max_autotune_gemm on <=48 SM GPUs; check state_dict _orig_mod prefix';
      profile.notes.push(`GPU: ${profile.gpuName}${profile.vramMb ? ` (${profile.vramMb}MB)` : ''}`);
    }
  } catch {
    profile.notes.push('CPU-окружение (CUDA/nvidia-smi не обнаружен)');
  }
  return profile;
}

export function formatEnvProfileForPrompt(envProfile) {
  if (!envProfile || typeof envProfile !== 'object') return '';
  const parts = [
    `Node ${envProfile.nodeVersion || process.version}`,
    `Python: ${envProfile.pythonBin || 'python3'}`,
    envProfile.hasGpu ? `GPU: ${envProfile.gpuName || 'CUDA'} (${envProfile.vramMb || '?'}MB)` : 'GPU: нет (CPU)',
    envProfile.hasFfmpeg ? 'FFmpeg: да' : '',
    envProfile.torchCompileHint || '',
  ].filter(Boolean);
  return `Среда выполнения (Pre-Flight): ${parts.join(' · ')}`.slice(0, 420);
}

const METRIC_SCHEMA_STOPWORDS = new Set([
  'строго',
  'прогона',
  'прогон',
  'задач',
  'задача',
  'задачи',
  'шагов',
  'витков',
  'более',
  'менее',
  'ровно',
  'около',
  'меньше',
  'больше',
  'минимум',
  'максимум',
  'всего',
  'итого',
  'между',
  'после',
  'через',
  'strictly',
  'about',
  'less',
  'more',
  'steps',
  'step',
  'seeds',
  'seed',
  'epoch',
  'epochs',
  'tasks',
  'runs',
  'total',
  'on',
  'in',
  'at',
  'to',
  'by',
  'of',
  'with',
  'for',
  'from',
  'is',
  'are',
  'was',
  'as',
  'if',
  'or',
  'and',
  'not',
  'no',
  'vs',
  'per',
  'via',
  'sm',
  'ttl',
  'hop',
  'depth',
  'batch',
  'lr',
  'ratio',
  'jaccard',
  'cachehits',
  'devsoftcapmax',
  'max_tokens',
  'max_nodes',
  'omp_num_threads',
  'cuda_visible_devices',
  'quorum_baseline_hash',
  'quorum_lab_phase',
  'exitcode',
  'baseline_wall_ms',
  'workers',
  'n_seeds',
  'seed_count',
  'max_chars',
  'min_chars',
  'timeout_ms',
  'poll_ms',
  'ttl_ms',
  'baseline',
  'concurrency',
  'max_files',
  'max_items',
  'теста',
  'тестов',
  'лимит',
  'порог',
  'узел',
  'ветки',
  'фазы',
]);

const METRIC_SCHEMA_ALLOWLIST_RE =
  /^(?:top_\d+_acc|max_throughput|min_latency|val_bpb|val_loss|val_ppl|wc_val_ppl|f1|recall|precision|accuracy|acc|qps|tok_s|tok_per_sec|speedup_pct|p50_ms|p95_ms|peak_vram_mb|vram_mb)$/i;
const TECH_PREFIX_STOP_RE =
  /^(?:max|min)_(?:chars|bytes|len|length|items|files|retries|nodes|cycles|slots|mb_limit|workers|seeds)$/i;

const CYRILLIC_METRIC_KEYS = new Set([
  'точность',
  'память',
  'время',
  'скорость',
  'ошибка',
  'ошибки',
  'потери',
  'качество',
  'задержка',
  'разрыв',
]);

const HARD_ZERO_SCHEMA_KEYS = new Set([
  'nan',
  'nans',
  'errors',
  'error',
  'races',
  'write_races',
  'leaks',
  'slot_leaks',
  'false_merge',
]);

const NOISE_ASSIGN_RE =
  /(^|[\s(,;])(?:d_model|n_layer|n_head|n_embd|n_seeds|seed_count|workers|cap|concurrency|max_chars|min_chars|max_files|max_items|timeout_ms|poll_ms|ttl_ms|batch_size|batch|lr|epoch|epochs|depth|hop|ttl|sm|port)\s*(?:==|=)\s*[-+]?\d+(?:\.\d+)?[ \t]*[a-zа-яё%]*/gi;

function extractSchemaFromSegment(rawSeg, seen, items, { allowImplicitGoal = false } = {}) {
  const cleaned = String(rawSeg || '')
    .replace(/(?:^|\s)[A-Z][A-Z0-9_]{2,}\s*=\s*[^\s,;]+/g, ' ')
    .replace(NOISE_ASSIGN_RE, (_, lead) => lead || ' ')
    .replace(/->\s*[-+]?\d+(?:\.\d+)?%?/g, ' ')
    .replace(/\b(?:https?:\/\/\S+|arXiv:\d+\.\d+)/gi, ' ');
  const src = cleaned.replace(
    /(?:^|\s)(?:строго|ровно|около|примерно|приблизительно)\s*(?=(?:<=|>=|==|=|<|>))/gi,
    ' '
  );
  const re = /(?:^|[\s(,;])([a-zа-яё][a-zа-яё0-9_%/-]{1,27})\s*(<=|>=|==|=|<|>)[ \t]*([-+]?\d+(?:\.\d+)?)[ \t]*([a-zа-яё%]*)/gi;
  let m;
  while ((m = re.exec(src)) !== null && items.length < 6) {
    const rawLabel = String(m[1] || '').trim();
    const op = String(m[2] || '').trim();
    const target = Number(m[3]);
    const unit = String(m[4] || '').trim().slice(0, 12);
    const key = rawLabel.toLowerCase().replace(/[^a-zа-яё0-9_]+/gi, '_').replace(/^_+|_+$/g, '');
    if (!key || !Number.isFinite(target) || seen.has(key)) continue;
    if (!METRIC_SCHEMA_ALLOWLIST_RE.test(key) && TECH_PREFIX_STOP_RE.test(key)) continue;
    if (METRIC_SCHEMA_STOPWORDS.has(key) || (!/[a-z]/i.test(key) && !CYRILLIC_METRIC_KEYS.has(key))) continue;
    if (!allowImplicitGoal && (op === '=' || op === '==') && !HARD_ZERO_SCHEMA_KEYS.has(key)) continue;
    const matchStart = m.index;
    const prefixCtx = cleaned.slice(Math.max(0, matchStart - 24), matchStart);
    const explicitStrict = /(?:^|\s)(?:строго|ровно|hard)\s*$/i.test(prefixCtx);
    seen.add(key);
    const isHardZero = HARD_ZERO_SCHEMA_KEYS.has(key) && target === 0;
    const direction = /<=|<|loss|bpb|latency|time|vram|error|nan|cost|bloat|leak|race/i.test(`${key} ${op}`)
      ? 'min'
      : 'max';
    const setHard = isHardZero || ((op === '=' || op === '==') && (explicitStrict || allowImplicitGoal));
    items.push({
      key,
      label: rawLabel,
      unit,
      direction,
      target,
      hardLimit: setHard ? { op, value: target } : null,
    });
  }
}

export function deriveLabMetricSchema(criteria = '', goal = '') {
  const crit = String(criteria || '').trim();
  const gl = String(goal || '').trim();
  if (!crit && !gl) return [];
  const items = [];
  const seen = new Set();
  if (crit) {
    extractSchemaFromSegment(crit, seen, items, { allowImplicitGoal: true });
  }
  if (items.length < 6 && gl) {
    extractSchemaFromSegment(gl, seen, items, { allowImplicitGoal: crit.length === 0 && gl.length <= 280 });
  }
  return items;
}

const KEY_METRIC_PRIORITY_RE =
  /^(?:val_ppl_mean|wc_val_ppl_mean|val_ppl|wc_val_ppl|val_bpb|val_loss_mean|val_loss|tok_ppl_delta_pct|wc_ppl_delta_pct|tok_ppl_delta|wc_ppl_delta|delta_vs_.*_pct|speedup_pct|tok_per_sec_mean|tok_per_sec|tok_s_mean|tok_s|bb_compress_x|compress_x|ram_compress_x|infer_bb_mb|total_mb|peak_vram_mb_mean|peak_vram_mb|vram_mb_mean|vram_mb|copy_recall_mean|copy_recall|abstain_gap_mean|abstain_gap|recall_at_5|rare_recall_at_5|p50_ms|p95_ms|qps|step_ms_mean|elapsed_s_mean|accuracy|acc|score|n_seeds)$/i;

const KNOWN_BRANCH_METRIC_SUFFIXES = [
  'wc_val_ppl_mean',
  'wc_val_ppl_std',
  'wc_val_ppl',
  'val_ppl_mean',
  'val_ppl_std',
  'val_ppl',
  'val_loss_mean',
  'val_loss',
  'val_bpb',
  'tok_ppl_delta_pct',
  'wc_ppl_delta_pct',
  'tok_ppl_vs_bitnet_pct',
  'wc_ppl_vs_bitnet_pct',
  'delta_vs_bitnet_pct',
  'tok_per_sec_mean',
  'tok_per_sec_std',
  'tok_per_sec',
  'wc_tok_per_sec_mean',
  'tok_s_mean',
  'tok_s_std',
  'tok_s',
  'speedup_pct',
  'elapsed_s_mean',
  'wall_clock_s_mean',
  'wc_steps_mean',
  'stage_switch_overhead_ms_mean',
  'peak_vram_mb_mean',
  'peak_vram_mb',
  'vram_mb_mean',
  'vram_mb',
  'infer_bb_mb',
  'infer_total_mb',
  'train_state_mb',
  'total_mb',
  'bb_compress_x',
  'ram_compress_x',
  'compress_x',
  'copy_recall_mean',
  'copy_recall_std',
  'copy_recall',
  'abstain_gap_mean',
  'abstain_gap_std',
  'abstain_gap',
  'ternary_entropy_bits_mean',
  'deadzone_osc_frac_mean',
  'rare_recall_at_5',
  'recall_at_5',
  'p50_ms',
  'p95_ms',
  'qps',
  'step_ms_mean',
  'step_ms_std',
  'page_util_pct',
  'unique_pages_per_q',
  'ppl_100_mean',
  'ppl_250_mean',
  'ppl_ru_chat_mean',
  'ppl_ru_science_mean',
  'ppl_code_math_mean',
  'ppl_memory_long_mean',
  'backbone_params',
  'n_seeds',
].sort((a, b) => b.length - a.length);

function isScalarMetricValue(v) {
  return typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean';
}

function splitBranchMetricKey(key) {
  const low = String(key || '').toLowerCase();
  for (const suffix of KNOWN_BRANCH_METRIC_SUFFIXES) {
    const tail = `_${suffix}`;
    if (low.endsWith(tail) && key.length > tail.length) {
      return {
        branch: key.slice(0, key.length - tail.length),
        metric: key.slice(key.length - suffix.length),
      };
    }
  }
  return null;
}

function pickBranchSummaryEntries(metricsObj, maxEntries = 6) {
  if (!metricsObj || typeof metricsObj !== 'object' || Array.isArray(metricsObj)) return [];
  const entries = Object.entries(metricsObj).filter(([, v]) => isScalarMetricValue(v) && v !== '');
  const hasMean = new Set(
    entries
      .map(([k]) => String(k || '').toLowerCase())
      .filter((k) => k.endsWith('_mean'))
      .map((k) => k.slice(0, -5))
  );
  const filtered = entries.filter(([k]) => {
    const low = String(k || '').toLowerCase();
    if (low.endsWith('_std') && hasMean.has(low.slice(0, -4))) return false;
    return true;
  });
  const prioritized = [];
  const rest = [];
  for (const [k, v] of filtered) {
    if (KEY_METRIC_PRIORITY_RE.test(k)) prioritized.push([k, v]);
    else rest.push([k, v]);
  }
  return [...prioritized, ...rest].slice(0, maxEntries).map(([k, v]) => ({ key: k, value: v }));
}

export function resolveLabDevTimeouts(lab = null, cfg = null, { cpuOnly = false } = {}) {
  const isHeavyHardwareLab =
    !cpuOnly &&
    (Boolean(lab?.envProfile?.hasGpu) ||
      /(?:gpu|cuda|torch|bitnet|triton|vram|nvme|io_uring|benchmark|бенчмарк|трениров|обучен|сид|seed)/i.test(
        `${lab?.title || ''}\n${lab?.goal || ''}`
      ));
  const explicitLabDevMs = Number(lab?.devTimeoutMs || 0);
  const explicitDevMs = Number(cfg?.labDevTimeoutMs || 0);
  const explicitGpuMs = Number(cfg?.labGpuDevTimeoutMs || 0);
  const devTimeoutMs =
    explicitLabDevMs > 0
      ? explicitLabDevMs
      : explicitDevMs > 0
        ? explicitDevMs
        : isHeavyHardwareLab
          ? explicitGpuMs > 0
            ? explicitGpuMs
            : 3600000
          : 720000;
  const explicitStallMs = Number(cfg?.labDevStallTimeoutMs || 0);
  const devStallTimeoutMs =
    explicitStallMs > 0
      ? Math.min(devTimeoutMs, explicitStallMs)
      : isHeavyHardwareLab
        ? devTimeoutMs
        : Math.min(devTimeoutMs, Math.max(300000, Math.round(devTimeoutMs * 0.85)));
  const explicitLabSalvageMs = Number(lab?.salvageTimeoutMs || 0);
  const explicitSalvageMs = Number(cfg?.labSalvageTimeoutMs || 0);
  const salvageTimeoutMs =
    explicitLabSalvageMs > 0
      ? explicitLabSalvageMs
      : explicitSalvageMs > 0
        ? explicitSalvageMs
        : isHeavyHardwareLab
          ? 600000
          : 90000;
  return {
    isHeavyHardwareLab,
    devTimeoutMs,
    devStallTimeoutMs,
    salvageTimeoutMs,
  };
}

export function formatVerifiedMetricsBlock(verifiedMetrics = null) {
  if (!verifiedMetrics) return '';
  const branches = Array.isArray(verifiedMetrics.branchSummary) ? verifiedMetrics.branchSummary : [];
  const metaParts = [];
  if (verifiedMetrics.meta?.steps !== undefined) metaParts.push(`steps=${verifiedMetrics.meta.steps}`);
  if (Array.isArray(verifiedMetrics.meta?.seeds) && verifiedMetrics.meta.seeds.length) {
    metaParts.push(`seeds=[${verifiedMetrics.meta.seeds.join(', ')}]`);
  }
  if (verifiedMetrics.meta?.completed_runs !== undefined) {
    metaParts.push(`completed_runs=${verifiedMetrics.meta.completed_runs}`);
  }
  if (branches.length >= 2) {
    const lines = [
      `Верифицированные метрики (источник: ${verifiedMetrics.source}, веток: ${branches.length}, ключей: ${verifiedMetrics.totalKeys || verifiedMetrics.items?.length || 0}${metaParts.length ? `, ${metaParts.join(', ')}` : ''}):`,
    ];
    for (const b of branches) {
      const mStr = (b.metrics || []).map((m) => `${m.key}=${m.value}`).join(', ');
      lines.push(`- ${b.branch}: ${mStr}`);
    }
    const globals = Array.isArray(verifiedMetrics.globalItems) ? verifiedMetrics.globalItems : [];
    if (globals.length) {
      lines.push(`Итоговые дельты: ${globals.map((m) => `${m.label}=${m.value}`).join(', ')}`);
    }
    if (verifiedMetrics.hardLimitViolated) {
      lines.push(`⚠️ НАРУШЕНИЕ HARD LIMIT: ${verifiedMetrics.violations.join('; ')}`);
    }
    return lines.join('\n');
  }
  const items = Array.isArray(verifiedMetrics.items) ? verifiedMetrics.items : [];
  return [
    `Верифицированные метрики (источник: ${verifiedMetrics.source}): ${items.map((m) => `${m.label}=${m.value}`).join(', ')}`,
    verifiedMetrics.hardLimitViolated ? `⚠️ НАРУШЕНИЕ HARD LIMIT: ${verifiedMetrics.violations.join('; ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function extractVerifiedNodeMetrics(expDir = '', execLog = '', schema = [], baselineMetrics = null) {
  let rawObj = null;
  let source = '';
  const metricsPath = expDir ? path.join(expDir, 'metrics.json') : '';
  if (metricsPath && fs.existsSync(metricsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawObj = parsed;
        source = 'file';
      }
    } catch {
      // fallback to stdout marker
    }
  }
  if (!rawObj && execLog) {
    const matches = [...String(execLog).matchAll(/QUORUM_METRICS\s*:\s*(\{[^\r\n]+\})/g)];
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(matches[i][1]);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rawObj = parsed;
          source = 'stdout';
          break;
        }
      } catch {
        // try older match
      }
    }
  }
  if (!rawObj) return null;

  const schemaList = Array.isArray(schema) ? schema : [];
  const baseObj = baselineMetrics && typeof baselineMetrics === 'object' ? baselineMetrics : {};
  const allEntries = Object.entries(rawObj).slice(0, 400);
  const allItems = [];
  const itemByKey = new Map();
  const violations = [];
  let hardLimitViolated = false;
  let beatsBaselineCount = 0;
  let worseThanBaselineCount = 0;

  const meta = {};
  const META_KEYS = new Set(['steps', 'seeds', 'completed_runs']);
  const branchGroups = new Map();
  const ungroupedScalars = [];

  for (const [k, v] of allEntries) {
    const cleanKey = String(k || '').trim();
    if (!cleanKey) continue;
    const lowKey = cleanKey.toLowerCase();
    if (META_KEYS.has(lowKey)) {
      meta[lowKey] = v;
      continue;
    }
    if (!isScalarMetricValue(v)) continue;
    const spec = schemaList.find((s) => s.key === lowKey || String(s.label || '').toLowerCase() === lowKey) || null;
    const numVal = typeof v === 'number' ? v : Number.isFinite(Number(v)) && v !== '' && typeof v !== 'boolean' ? Number(v) : null;
    if (typeof v === 'number' && !Number.isFinite(v)) {
      hardLimitViolated = true;
      violations.push(`${cleanKey}: нечисловое значение (${String(v)})`);
    }
    if (spec?.hardLimit && numVal !== null) {
      const lim = Number(spec.hardLimit.value);
      if ((spec.hardLimit.op === '=' || spec.hardLimit.op === '==') && numVal !== lim) {
        hardLimitViolated = true;
        violations.push(`${spec.label}: ${numVal} != ${lim}`);
      }
    }
    if (/^nan$/i.test(lowKey) && numVal !== null && numVal > 0) {
      hardLimitViolated = true;
      violations.push(`NaN > 0 (${numVal})`);
    }
    const baseVal = baseObj[cleanKey] ?? baseObj[lowKey];
    let delta = null;
    let status = 'neutral';
    if (numVal !== null && Number.isFinite(Number(baseVal))) {
      delta = Number((numVal - Number(baseVal)).toFixed(6));
      const dir = spec?.direction || (/loss|bpb|latency|time|vram|error|nan|cost/i.test(lowKey) ? 'min' : 'max');
      if (delta !== 0) {
        const better = dir === 'min' ? delta < 0 : delta > 0;
        status = better ? 'better' : 'worse';
        if (better) beatsBaselineCount += 1;
        else worseThanBaselineCount += 1;
      }
    }
    const deltaStr = delta !== null ? ` (${delta > 0 ? '+' : ''}${delta})` : '';
    const item = {
      key: lowKey,
      label: spec?.label || cleanKey,
      value: `${numVal !== null ? numVal : String(v)}${spec?.unit ? spec.unit : ''}${deltaStr}`,
      numValue: numVal,
      delta,
      unit: spec?.unit || '',
      status,
    };
    allItems.push(item);
    itemByKey.set(lowKey, item);

    const split = splitBranchMetricKey(cleanKey);
    if (split) {
      if (!branchGroups.has(split.branch)) branchGroups.set(split.branch, {});
      branchGroups.get(split.branch)[split.metric] = v;
    } else {
      ungroupedScalars.push(item);
    }
  }

  let branchSummary = [];
  if (rawObj.summary && typeof rawObj.summary === 'object' && !Array.isArray(rawObj.summary)) {
    const summaryEntries = Object.entries(rawObj.summary).filter(
      ([, bv]) => bv && typeof bv === 'object' && !Array.isArray(bv)
    );
    if (summaryEntries.length >= 2) {
      branchSummary = summaryEntries.slice(0, 8).map(([branch, bv]) => ({
        branch,
        metrics: pickBranchSummaryEntries(bv, 6),
      }));
    }
  }
  if (!branchSummary.length) {
    const validBranches = [...branchGroups.entries()].filter(([, bm]) => Object.keys(bm).length >= 2);
    if (validBranches.length >= 2) {
      branchSummary = validBranches.slice(0, 8).map(([branch, bm]) => ({
        branch,
        metrics: pickBranchSummaryEntries(bm, 6),
      }));
    }
  }

  const globalItems = branchSummary.length >= 2 ? ungroupedScalars.slice(0, 8) : [];
  let items;
  if (branchSummary.length >= 2) {
    const picked = [];
    const seen = new Set();
    const maxPerBranch = Math.max(...branchSummary.map((b) => b.metrics.length), 0);
    for (let i = 0; i < maxPerBranch && picked.length < 24; i += 1) {
      for (const b of branchSummary) {
        if (picked.length >= 24) break;
        const m = b.metrics[i];
        if (!m) continue;
        const flatKey = `${b.branch}_${m.key}`.toLowerCase();
        const existing = itemByKey.get(flatKey);
        const entry = existing || {
          key: flatKey,
          label: `${b.branch}_${m.key}`,
          value: String(m.value),
          numValue: typeof m.value === 'number' ? m.value : null,
          delta: null,
          unit: '',
          status: 'neutral',
        };
        if (!seen.has(entry.key)) {
          seen.add(entry.key);
          picked.push(entry);
        }
      }
    }
    items = picked.length > 0 ? picked : allItems.slice(0, 16);
  } else {
    items = allItems.slice(0, 16);
  }

  return {
    verified: allItems.length > 0 || branchSummary.length > 0,
    source,
    raw: rawObj,
    items,
    branchSummary,
    globalItems,
    meta,
    totalKeys: allEntries.length,
    hardLimitViolated,
    violations,
    beatsBaselineCount,
    worseThanBaselineCount,
  };
}

export function shouldFastFailReview(verifiedMetrics = null, reviewTier = 'full') {
  if (reviewTier !== 'full') return true;
  if (!verifiedMetrics) return false;
  if (verifiedMetrics.hardLimitViolated) return true;
  if (Number(verifiedMetrics.worseThanBaselineCount || 0) > 0 && Number(verifiedMetrics.beatsBaselineCount || 0) === 0) {
    return true;
  }
  return false;
}

export function bootstrapLabMemory(lab = {}) {
  const mem = { envQuirks: [], provenBarriers: [], workingBuildingBlocks: [] };
  // torchCompileHint already lives in sharedNodeStatic (formatEnvProfileForPrompt), avoid triple duplication
  if (lab?.envProfile?.torchCompileHint && !lab?.envProfile?.hasGpu) {
    mem.envQuirks.push(lab.envProfile.torchCompileHint);
  }
  for (const n of lab?.nodes || []) {
    if (!n || n.id === 'n-root') continue;
    if (n.status === 'dead' && (n.deadReason || n.verdict)) {
      mem.provenBarriers.push(
        compressTelegraph(`${n.title}: ${n.deadReason || n.verdict}`, { tag: n.id, maxChars: 260 })
      );
    } else if (n.status === 'winner') {
      const filesPart = Array.isArray(n.files) && n.files.length ? ` (${n.files.slice(0, 2).join(', ')})` : '';
      mem.workingBuildingBlocks.push(
        compressTelegraph(`${n.title}${filesPart}: ${n.verdict || ''}`, { tag: n.id, maxChars: 260 })
      );
    }
  }
  return mergeLabMemory(mem, {});
}

export function mergeLabMemory(memory = null, patch = {}) {
  const cur = {
    envQuirks: Array.isArray(memory?.envQuirks) ? [...memory.envQuirks] : [],
    provenBarriers: Array.isArray(memory?.provenBarriers) ? [...memory.provenBarriers] : [],
    workingBuildingBlocks: Array.isArray(memory?.workingBuildingBlocks) ? [...memory.workingBuildingBlocks] : [],
    notes: Array.isArray(memory?.notes) ? [...memory.notes] : [],
  };
  const appendUnique = (arr, extra, cap) => {
    const out = [];
    const seen = new Set();
    for (const item of [...arr, ...(Array.isArray(extra) ? extra : [])]) {
      const raw = String(item || '').replace(/\s+/g, ' ').trim();
      if (!raw) continue;
      const s = raw.length > 260 ? compressTelegraph(raw, { maxChars: 260 }) : raw;
      if (!s) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
    return out.slice(-cap);
  };
  return {
    envQuirks: appendUnique(cur.envQuirks, patch?.addEnvQuirks, 10),
    provenBarriers: appendUnique(cur.provenBarriers, patch?.addBarriers, 16),
    workingBuildingBlocks: appendUnique(cur.workingBuildingBlocks, patch?.addBuildingBlocks, 12),
    notes: appendUnique(cur.notes, patch?.addNotes, 16),
  };
}

export function formatLabMemoryForPrompt(memory, maxChars = 2200) {
  if (!memory || typeof memory !== 'object') return '';
  const limit = Math.max(240, Number(maxChars) || 2200);
  const sections = [
    { key: 'envQuirks', header: 'Особенности среды:', items: memory.envQuirks, weight: 0.25 },
    {
      key: 'provenBarriers',
      header: 'Доказанные барьеры/тупики (НЕ повторять без смены механизма):',
      items: memory.provenBarriers,
      weight: 0.4,
    },
    {
      key: 'workingBuildingBlocks',
      header: 'Работающие модули/победители:',
      items: memory.workingBuildingBlocks,
      weight: 0.35,
    },
  ].filter((s) => Array.isArray(s.items) && s.items.length > 0);
  if (!sections.length) return '';

  let remainingWeight = sections.reduce((acc, s) => acc + s.weight, 0) || 1;
  const blocks = [];
  let usedChars = 0;
  for (const sec of sections) {
    const sepCost = blocks.length ? 2 : 0;
    const avail = Math.max(0, limit - usedChars - sepCost);
    const budget = Math.max(48, Math.floor((avail * sec.weight) / remainingWeight));
    remainingWeight = Math.max(0.01, remainingWeight - sec.weight);
    const chosen = [];
    let curLen = sec.header.length;
    for (let i = sec.items.length - 1; i >= 0; i -= 1) {
      const line = `- ${sec.items[i]}`;
      if (curLen + 1 + line.length <= budget) {
        chosen.unshift(line);
        curLen += 1 + line.length;
      } else if (chosen.length === 0) {
        const room = Math.max(24, budget - sec.header.length - 4);
        const clipped = `${line.slice(0, room)}…`;
        chosen.unshift(clipped);
        curLen = sec.header.length + 1 + clipped.length;
        break;
      } else {
        break;
      }
    }
    if (chosen.length) {
      const blockText = `${sec.header}\n${chosen.join('\n')}`;
      blocks.push(blockText);
      usedChars += sepCost + blockText.length;
    }
  }
  return blocks.join('\n\n').slice(0, limit);
}

export function resolveEffectiveLabConcurrency(_lab = {}) {
  return 1;
}

export function resolveEffectivePipelineConcurrency(_lab = {}) {
  return 1;
}

export function selectTournamentCrossoverPair(lab, { everyCycles = 6 } = {}) {
  if (!lab || !Array.isArray(lab.nodes)) return null;
  if (everyCycles > 0) {
    const cc = Number(lab.completedCycles || 0);
    const lastCross = Number(lab.lastCrossoverCycle || 0);
    if (cc <= 0) return null;
    if (lastCross > 0) {
      if (cc - lastCross < everyCycles) return null;
    } else if (cc < everyCycles || (Number(lab.concurrency || 1) <= 1 && cc % everyCycles !== 0)) {
      return null;
    }
  }

  const pairKey = (id1, id2) => (id1 < id2 ? `${id1}::${id2}` : `${id2}::${id1}`);
  const existingPairs = new Set();
  const nodeById = new Map();
  for (const n of lab.nodes) {
    if (!n?.id) continue;
    nodeById.set(n.id, n);
    if (Array.isArray(n.parentIds) && n.parentIds.length >= 2) {
      for (let i = 0; i < n.parentIds.length; i += 1) {
        for (let j = i + 1; j < n.parentIds.length; j += 1) {
          if (n.parentIds[i] && n.parentIds[j]) {
            existingPairs.add(pairKey(n.parentIds[i], n.parentIds[j]));
          }
        }
      }
    }
  }

  const rootFamilyOf = (nodeId) => {
    let cur = nodeById.get(nodeId);
    const seen = new Set();
    while (cur && Array.isArray(cur.parentIds) && cur.parentIds[0] && cur.parentIds[0] !== 'n-root' && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = nodeById.get(cur.parentIds[0]);
    }
    return cur?.id || nodeId;
  };

  const candidates = lab.nodes
    .filter((n) => n && n.id !== 'n-root' && (n.status === 'winner' || n.status === 'promising'))
    .sort((a, b) => {
      const supA = a.supersededBy ? 1 : 0;
      const supB = b.supersededBy ? 1 : 0;
      if (supA !== supB) return supA - supB;
      const stA = a.status === 'winner' ? 2 : 1;
      const stB = b.status === 'winner' ? 2 : 1;
      if (stB !== stA) return stB - stA;
      const verA = a.verifiedMetrics?.verified && !a.verifiedMetrics?.hardLimitViolated ? 1 : 0;
      const verB = b.verifiedMetrics?.verified && !b.verifiedMetrics?.hardLimitViolated ? 1 : 0;
      if (verB !== verA) return verB - verA;
      const beatDiff = Number(b.verifiedMetrics?.beatsBaselineCount || 0) - Number(a.verifiedMetrics?.beatsBaselineCount || 0);
      if (beatDiff !== 0) return beatDiff;
      return Number(b.depth || 0) - Number(a.depth || 0);
    });

  if (candidates.length < 2) return null;

  let bestDistinct = null;
  let bestDistinctSim = Infinity;
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const a = candidates[i];
      const b = candidates[j];
      if (rootFamilyOf(a.id) === rootFamilyOf(b.id)) continue;
      if (!existingPairs.has(pairKey(a.id, b.id))) {
        const sim = jaccardSimilarity(
          tokenizeHypothesis(`${a.title || ''} ${a.hypothesis || ''}`),
          tokenizeHypothesis(`${b.title || ''} ${b.hypothesis || ''}`)
        );
        if (sim < bestDistinctSim) {
          bestDistinctSim = sim;
          bestDistinct = { parentA: a, parentB: b };
        }
      }
    }
  }
  if (bestDistinct) return bestDistinct;

  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const a = candidates[i];
      const b = candidates[j];
      if (!existingPairs.has(pairKey(a.id, b.id))) {
        return { parentA: a, parentB: b };
      }
    }
  }

  return null;
}

export function consolidateMultiWinners(lab) {
  if (!lab || lab.goalMode !== 'multi' || !Array.isArray(lab.nodes)) return [];
  const nodeById = new Map(lab.nodes.map((n) => [n.id, n]));
  const winners = lab.nodes
    .filter((n) => n && n.id !== 'n-root' && n.status === 'winner')
    .sort((a, b) => Number(b.depth || 0) - Number(a.depth || 0));

  const supersededMap = new Map();
  for (const w of winners) {
    const queue = [...(Array.isArray(w.parentIds) ? w.parentIds : [])];
    const visited = new Set([w.id]);
    while (queue.length > 0) {
      const pid = queue.shift();
      if (!pid || pid === 'n-root' || visited.has(pid)) continue;
      visited.add(pid);
      const anc = nodeById.get(pid);
      if (!anc) continue;
      if (anc.status === 'winner' && !supersededMap.has(anc.id)) {
        supersededMap.set(anc.id, w.id);
      }
      for (const gp of Array.isArray(anc.parentIds) ? anc.parentIds : []) {
        if (gp && !visited.has(gp)) queue.push(gp);
      }
    }
  }

  const updates = [];
  for (const [nodeId, supersededBy] of supersededMap.entries()) {
    const cur = nodeById.get(nodeId);
    if (cur && cur.supersededBy !== supersededBy) {
      updates.push({ nodeId, supersededBy });
    }
  }
  return updates;
}

export function copyLabArtifactsToTarget(lab, selectedNodes = [], targetBaseDir = '', { useQuorumSubdir = true } = {}) {
  const emptyRes = { importRootRel: '', copiedFiles: [], manifestRel: '' };
  if (!lab?.worktreePath || !targetBaseDir || !fs.existsSync(lab.worktreePath)) {
    return emptyRes;
  }
  if (!useQuorumSubdir) {
    fs.mkdirSync(targetBaseDir, { recursive: true });
  } else if (!fs.existsSync(targetBaseDir)) {
    return emptyRes;
  }
  const realSrcBase = fs.realpathSync(path.resolve(lab.worktreePath));
  const realDstBase = fs.realpathSync(path.resolve(targetBaseDir));
  if (realSrcBase === realDstBase) {
    return emptyRes;
  }

  const safeLabId = String(lab.id || 'lab').replace(/[^a-zA-Z0-9._-]/g, '_') || 'lab';
  const importRootRel = useQuorumSubdir
    ? path.posix.join('.quorum', 'lab-imports', safeLabId)
    : path.posix.join('lab-imports', safeLabId);
  const importRootAbs = useQuorumSubdir
    ? path.join(realDstBase, '.quorum', 'lab-imports', safeLabId)
    : path.join(realDstBase, 'lab-imports', safeLabId);
  const copiedFiles = [];
  const manifestNodes = [];
  const seenTargets = new Set();

  for (const node of (Array.isArray(selectedNodes) ? selectedNodes : []).filter(Boolean).slice(0, 16)) {
    if (!node.id || node.id === 'n-root') continue;
    const safeNodeId = String(node.id).replace(/[^a-zA-Z0-9._-]/g, '_');
    const relCandidates = new Set(Array.isArray(node.files) ? node.files : []);
    const metricsRel = path.posix.join('experiments', node.id, 'metrics.json');
    if (fs.existsSync(path.join(realSrcBase, metricsRel))) {
      relCandidates.add(metricsRel);
    }

    const nodeCopied = [];
    for (const rawRel of [...relCandidates].slice(0, 12)) {
      const rel = String(rawRel || '').replace(/\\/g, '/').trim();
      if (!rel || path.isAbsolute(rel) || rel.split('/').includes('..')) continue;
      let realSrcFile = '';
      try {
        realSrcFile = assertPathInside(path.resolve(realSrcBase, rel), realSrcBase, {
          allowEqual: false,
          mustExist: true,
        });
      } catch {
        continue;
      }
      let stat;
      try {
        stat = fs.statSync(realSrcFile);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > 262144) continue;

      const expPrefix = `experiments/${node.id}/`;
      const trimmedRel = rel.startsWith(expPrefix)
        ? rel.slice(expPrefix.length)
        : rel.replace(/^experiments\//, '');
      const cleanSubRel = trimmedRel.replace(/^\/+/, '') || path.basename(realSrcFile);
      if (!cleanSubRel || cleanSubRel.split('/').includes('..')) continue;

      const dstAbs = path.resolve(importRootAbs, safeNodeId, cleanSubRel);
      try {
        assertPathInside(dstAbs, realDstBase, { allowEqual: false });
      } catch {
        continue;
      }
      const rawRelTarget = path.relative(realDstBase, dstAbs).split(path.sep).join('/');
      const targetRel = rawRelTarget;
      if (seenTargets.has(targetRel)) continue;
      seenTargets.add(targetRel);

      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.copyFileSync(realSrcFile, dstAbs);
      const item = { nodeId: node.id, sourceRel: rel, targetRel };
      copiedFiles.push(item);
      nodeCopied.push(targetRel);
    }

    if (nodeCopied.length > 0) {
      manifestNodes.push({
        nodeId: node.id,
        title: node.title || node.id,
        status: node.status || 'promising',
        files: nodeCopied,
      });
    }
  }

  if (copiedFiles.length === 0) {
    return emptyRes;
  }

  const manifestAbs = path.join(importRootAbs, 'MANIFEST.json');
  fs.mkdirSync(path.dirname(manifestAbs), { recursive: true });
  fs.writeFileSync(
    manifestAbs,
    JSON.stringify(
      {
        labId: lab.id,
        labTitle: lab.title || '',
        exportedAt: new Date().toISOString(),
        nodes: manifestNodes,
      },
      null,
      2
    ),
    'utf8'
  );

  return {
    importRootRel,
    importRootAbs,
    copiedFiles,
    manifestRel: `${importRootRel}/MANIFEST.json`,
    manifestAbs,
  };
}

const SNAPSHOT_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'dist',
  'build',
  'dist-release',
]);

async function copyBoundedProjectSnapshot(
  srcRoot,
  dstRoot,
  { maxFiles = 400, maxTotalBytes = 40 * 1024 * 1024, maxFileBytes = 5 * 1024 * 1024, maxDepth = 6 } = {}
) {
  const stats = { copiedFiles: 0, totalBytes: 0, truncated: false };
  if (!srcRoot || !fs.existsSync(srcRoot)) return stats;
  const realSrcRoot = fs.realpathSync(path.resolve(srcRoot));

  async function walk(curSrc, curDst, depth) {
    if (depth > maxDepth || stats.copiedFiles >= maxFiles || stats.totalBytes >= maxTotalBytes) {
      stats.truncated = true;
      return;
    }
    const entries = await fsp.readdir(curSrc, { withFileTypes: true }).catch(() => []);
    await fsp.mkdir(curDst, { recursive: true });
    for (const ent of entries) {
      if (stats.copiedFiles >= maxFiles || stats.totalBytes >= maxTotalBytes) {
        stats.truncated = true;
        return;
      }
      if (ent.isSymbolicLink() || SNAPSHOT_SKIP_DIRS.has(ent.name)) continue;
      const srcPath = path.join(curSrc, ent.name);
      const dstPath = path.join(curDst, ent.name);
      if (ent.isDirectory()) {
        await walk(srcPath, dstPath, depth + 1);
      } else if (ent.isFile()) {
        const st = await fsp.stat(srcPath).catch(() => null);
        if (!st || !st.isFile() || st.size > maxFileBytes) continue;
        if (stats.totalBytes + st.size > maxTotalBytes) {
          stats.truncated = true;
          return;
        }
        await fsp.copyFile(srcPath, dstPath);
        stats.copiedFiles += 1;
        stats.totalBytes += st.size;
      }
    }
  }

  await walk(realSrcRoot, dstRoot, 0);
  return stats;
}

const execFileAsync = promisify(execFile);

export function resolvePythonExecutable(worktreePath = '', repoPath = '') {
  const candidates = [];
  for (const base of [worktreePath, repoPath]) {
    const clean = String(base || '').trim();
    if (!clean) continue;
    candidates.push(path.join(clean, '.venv', 'bin', 'python3'));
    candidates.push(path.join(clean, 'venv', 'bin', 'python3'));
  }
  if (process.env.VIRTUAL_ENV) {
    candidates.push(path.join(process.env.VIRTUAL_ENV, 'bin', 'python3'));
  }
  if (process.env.CONDA_PREFIX) {
    candidates.push(path.join(process.env.CONDA_PREFIX, 'bin', 'python3'));
  }
  const home = os.homedir();
  candidates.push(path.join(home, '.pyenv', 'shims', 'python3'));
  candidates.push(path.join(home, 'miniconda3', 'bin', 'python3'));
  candidates.push(path.join(home, 'miniforge3', 'bin', 'python3'));
  candidates.push(path.join(home, 'anaconda3', 'bin', 'python3'));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore fs probe errors
    }
  }
  return 'python3';
}

export function isLabTestFile(relPath = '') {
  const s = String(relPath || '');
  return /\.test\.(mjs|js|cjs)$/i.test(s) || /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/i.test(s);
}

export function isLabShellCommandEvent(desc) {
  if (!desc || typeof desc !== 'object') return false;
  const text = String(desc.text || '');
  return /(выполняет команду|запускает:|run_command|\bbash\b|\bshell\b)/i.test(text);
}

export function requiresCpuOnlyExecution(lab) {
  if (lab?.computeProfile === 'cpu') return true;
  const hay = `${lab?.title || ''}\n${lab?.goal || ''}\n${lab?.criteria || ''}`;
  return /cuda_visible_devices\s*=\s*["']?["']?|только на cpu|strictly cpu|cpu-only|параллельно работает[^\n]{0,80}gpu|без захвата vram/i.test(
    hay
  );
}

export function isGpuLab(lab) {
  if (requiresCpuOnlyExecution(lab)) return false;
  if (lab?.computeProfile === 'gpu') return true;
  if (lab?.envProfile?.gpuDepsDetected) return true;
  const hay = `${lab?.title || ''}\n${lab?.goal || ''}\n${lab?.criteria || ''}`;
  return /\b(gpu|cuda|vram|bitnet|triton|tensor|fp16|bf16|pytorch|torch|diffusion|onnxruntime-gpu|flash[-_]?attn)\b/i.test(hay);
}

export function isFatalAuthOrGeoError(err) {
  if (!err || err.name === 'AbortError') return false;
  const status = Number(err.status || err.statusCode || 0);
  if (status === 401 || status === 403) return true;
  const msg = String(err.message || err || '');
  return FATAL_AUTH_GEO_RE.test(msg);
}

export function isTransientLabError(err) {
  if (!err || err.name === 'AbortError') return false;
  if (isFatalAuthOrGeoError(err)) return false;
  const status = Number(err.status || err.statusCode || 0);
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  const code = String(err.code || '').toUpperCase();
  if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'EPIPE'].includes(code)) {
    return true;
  }
  const msg = String(err.message || err || '');
  if (/превысил таймаут/i.test(msg)) return false;
  return /\b(429|502|503|504)\b|rate[\s_-]?limit|quota|resource[\s_-]?exhausted|overloaded|econnreset|etimedout|eai_again|enotfound|socket hang up|temporarily unavailable|fetch failed/i.test(
    msg
  );
}

export function formatSpecialistNotesBudget(specialistNodeResults = [], totalBudget = 4200) {
  const valid = (Array.isArray(specialistNodeResults) ? specialistNodeResults : []).filter(
    (r) => r && r.emp && String(r.text || '').trim()
  );
  if (!valid.length) return '';
  const perSpec = Math.max(420, Math.floor(Number(totalBudget || 4200) / valid.length));
  return valid
    .map((r) => {
      const prefix = `- **${r.emp.name} (${r.emp.alias})**: `;
      const raw = String(r.text || '').trim();
      const bodyCap = Math.max(120, perSpec - prefix.length);
      if (raw.length <= bodyCap) return `${prefix}${raw}`;
      const tailMatch = raw.match(/(?:^|\n)(?:Улучшения|Слепые пятна|Риски|Рекомендации)\s*:/i);
      if (!tailMatch || tailMatch.index <= Math.floor(bodyCap * 0.45)) {
        return `${prefix}${raw.slice(0, bodyCap)}`;
      }
      const tailSlice = raw.slice(tailMatch.index).trim();
      const tailQuota = Math.min(tailSlice.length, Math.max(96, Math.floor(bodyCap * 0.38)));
      const headQuota = Math.max(80, bodyCap - tailQuota - 5);
      const headPart = raw.slice(0, headQuota).trimEnd();
      const tailPart = tailSlice.slice(0, tailQuota).trim();
      return `${prefix}${headPart}\n...\n${tailPart}`.slice(0, perSpec);
    })
    .join('\n')
    .slice(0, Number(totalBudget || 4200) + valid.length * 48);
}

const LINEAGE_HW_ANCHOR_RE = /(?:VRAM|OOM|fp16|bf16|int8|torch\.compile|SM|_orig_mod|ОГР:|МЕТ:)/i;

export function compactLabLineage(nodes = [], maxChars = 2400) {
  const limit = Math.max(120, Number(maxChars) || 2400);
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) return '';
  const lines = list.map((n, idx) => {
    if (n?.id === 'n-root' || Number(n?.depth || 0) === 0) {
      return `[0:${n?.title || 'Корень'}]`;
    }
    if (idx < list.length - 1 && list.length > 2) {
      const src = String(n.deadReason || n.verdict || n.hypothesis || '');
      const hwAnchor = src.match(new RegExp(`[^.;\\n]*${LINEAGE_HW_ANCHOR_RE.source}[^.;\\n]*`, 'i'))?.[0] || '';
      const nums = (src.match(/(?:[A-Za-zА-Яа-я_]+[<=>]+)?[-+]?\d+(?:\.\d+)?%?(?:ms|MB|GB|мс|МБ|ГБ)?/g) || [])
        .slice(0, 4)
        .join(', ');
      const compactNote = n.deadReason
        ? `ОГР:${String(n.deadReason).slice(0, 72)}`
        : hwAnchor
          ? `ЯК:${hwAnchor.trim().slice(0, 80)}`
          : nums
            ? `МЕТ:${nums}`
            : src.slice(0, 72);
      return `[${n.depth}:${n.title}] ${compactNote}`;
    }
    return `[${n.depth}:${n.title}] ${n.hypothesis}${n.verdict ? ` → ${n.verdict}` : ''}`;
  });
  const full = lines.join('\n');
  if (full.length <= limit) return full;
  if (lines.length === 1) return lines[0].slice(0, limit);
  const head = lines[0].slice(0, Math.min(lines[0].length, Math.max(40, Math.floor(limit * 0.2))));
  if (lines.length === 2) {
    const rem = Math.max(40, limit - head.length - 1);
    return `${head}\n${lines[1].slice(0, rem)}`.slice(0, limit);
  }
  const tail = [];
  let len = head.length + 48;
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    if (len + lines[i].length + 1 > limit && tail.length > 0) break;
    if (head.length + 48 + lines[i].length > limit && tail.length === 0) {
      const rem = Math.max(40, limit - head.length - 48);
      tail.unshift(lines[i].slice(0, rem));
      len = limit;
      break;
    }
    tail.unshift(lines[i]);
    len += lines[i].length + 1;
  }
  const omitted = Math.max(0, lines.length - 1 - tail.length);
  const joined =
    omitted > 0
      ? [head, `... [пропущено промежуточных звеньев: ${omitted}] ...`, ...tail].join('\n')
      : [head, ...tail].join('\n');
  return joined.length <= limit ? joined : joined.slice(0, limit);
}

function abortableSleep(ms, signal = null) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (!waitMs) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const e = new Error('Операция прервана');
      e.name = 'AbortError';
      reject(e);
      return;
    }
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, waitMs);
    const onAbort = () => {
      clearTimeout(timer);
      const e = new Error('Операция прервана');
      e.name = 'AbortError';
      reject(e);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const SEED_PANEL_JSON_SCHEMA = {
  type: 'object',
  properties: {
    contributions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          roleId: { type: 'string' },
          hypotheses: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                hypothesis: { type: 'string' },
              },
              required: ['title', 'hypothesis'],
            },
          },
          keyRisks: { type: 'string' },
        },
        required: ['roleId', 'hypotheses'],
      },
    },
  },
  required: ['contributions'],
};

const SEED_JSON_SCHEMA = {
  type: 'object',
  properties: {
    hypotheses: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          hypothesis: { type: 'string' },
          authorRole: { type: 'string' },
          priority: { type: 'string', enum: ['normal', 'high'] },
          edgeKind: { type: 'string', enum: ['branch', 'deepen', 'hybrid'] },
          targetFiles: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'hypothesis'],
      },
    },
    executive: { type: 'string' },
    nextSuggestions: { type: 'array', items: { type: 'string' } },
  },
  required: ['hypotheses', 'executive'],
};

async function runWithConcurrency(items = [], limit = 3, worker = async () => {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const cap = Math.max(1, Math.min(limit, list.length));
  const results = new Array(list.length);
  let cursor = 0;
  const next = async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await worker(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: cap }, next));
  return results;
}

export function pruneOrphanQueuedNodes(store, labId) {
  const lab = store.getLab(labId);
  const byId = new Map((lab.nodes || []).map((n) => [n.id, n]));
  const pruned = [];
  for (const node of lab.nodes || []) {
    if (!node || node.status !== 'queued') continue;
    const parents = Array.isArray(node.parentIds) ? node.parentIds : [];
    if (parents.length === 0) continue;
    const hasAliveParent = parents.some((pid) => {
      const parentNode = byId.get(pid);
      return Boolean(parentNode && parentNode.status !== 'dead');
    });
    if (!hasAliveParent) {
      store.updateNode(labId, node.id, {
        status: 'dead',
        deadReason: 'Родительская ветка закрыта (dead)',
        verdict: 'Автоматически закрыто: все родительские ветки отклонены',
      });
      node.status = 'dead';
      pruned.push(node.id);
    }
  }
  return pruned;
}

const NODE_VERDICT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['promising', 'winner', 'dead'] },
    deadReason: { type: 'string' },
    verdict: { type: 'string' },
    metrics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          value: { type: 'string' },
        },
        required: ['label', 'value'],
      },
    },
    spawnChildren: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          hypothesis: { type: 'string' },
          authorRole: { type: 'string' },
          edgeKind: { type: 'string', enum: ['branch', 'deepen', 'hybrid'] },
          hybridWithNodeId: { type: 'string' },
          priority: { type: 'string', enum: ['normal', 'high'] },
          targetFiles: { type: 'array', items: { type: 'string' } },
          checkCmd: { type: 'string' },
        },
        required: ['title', 'hypothesis'],
      },
    },
    executive: { type: 'string' },
    nextSuggestions: { type: 'array', items: { type: 'string' } },
    pruneNodeIds: { type: 'array', items: { type: 'string' } },
    pruneReason: { type: 'string' },
    pruneReasons: { type: 'object', additionalProperties: { type: 'string' } },
    memoryPatch: {
      type: 'object',
      properties: {
        addRules: { type: 'array', items: { type: 'string' } },
        addEnvQuirks: { type: 'array', items: { type: 'string' } },
        addBarriers: { type: 'array', items: { type: 'string' } },
        addBuildingBlocks: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  required: ['status', 'verdict', 'executive'],
};

const FINAL_SUMMARY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    executive: { type: 'string' },
    recommendedNodeId: { type: 'string' },
    nextSuggestions: { type: 'array', items: { type: 'string' } },
  },
  required: ['executive'],
};

const REBRANCH_JSON_SCHEMA = {
  type: 'object',
  properties: {
    done: { type: 'boolean' },
    reason: { type: 'string' },
    hypotheses: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          parentId: { type: 'string' },
          hybridWithNodeId: { type: 'string' },
          title: { type: 'string' },
          hypothesis: { type: 'string' },
          priority: { type: 'string', enum: ['normal', 'high'] },
          targetFiles: { type: 'array', items: { type: 'string' } },
          checkCmd: { type: 'string' },
        },
        required: ['title', 'hypothesis'],
      },
    },
  },
  required: ['done', 'hypotheses'],
};

const EFFORT_CAP = {
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

export function formatLabModelMeta(modelId = '', explicitEffort = '') {
  const raw = String(modelId || '').trim();
  const suffixMatch = raw.match(/-(xhigh|high|medium|low)$/i);
  const rawEffort = String(explicitEffort || (suffixMatch ? suffixMatch[1] : '')).toLowerCase();
  const effort = EFFORT_CAP[rawEffort] || (rawEffort ? rawEffort.charAt(0).toUpperCase() + rawEffort.slice(1) : 'Default');
  const base = suffixMatch ? raw.slice(0, suffixMatch.index) : raw;

  let modelLabel = base || raw || 'Antigravity';
  let shortModel = modelLabel;
  if (/^gemini-4-neon$/i.test(base)) {
    modelLabel = 'Gemini 4 Neon';
    shortModel = 'Neon';
  } else if (/^gemini-4-hydrogen$/i.test(base)) {
    modelLabel = 'Gemini 4 Hydrogen';
    shortModel = 'Hydrogen';
  } else if (/^gemini-4-carbon$/i.test(base)) {
    modelLabel = 'Gemini 4 Carbon';
    shortModel = 'Carbon';
  } else if (/^gemini-4-argon$/i.test(base)) {
    modelLabel = 'Gemini 4 Argon';
    shortModel = 'Argon';
  } else if (/^gemini-3\.8-flash$/i.test(base)) {
    modelLabel = 'Gemini 3.8 Flash';
    shortModel = 'Flash';
  } else if (/^claude-(opus|sonnet)-(\d+)-(\d+)$/i.test(base)) {
    const m = base.match(/^claude-(opus|sonnet)-(\d+)-(\d+)$/i);
    const tier = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
    modelLabel = `Claude ${tier} ${m[2]}.${m[3]}`;
    shortModel = `${tier} ${m[2]}.${m[3]}`;
  } else if (/^gpt-oss-120b$/i.test(base)) {
    modelLabel = 'GPT-OSS 120B';
    shortModel = 'GPT-OSS';
  } else if (base) {
    modelLabel = base
      .split('-')
      .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join(' ');
    shortModel = modelLabel;
  }

  return {
    modelId: raw,
    modelLabel,
    effort,
    badge: `${shortModel} · ${effort}`,
  };
}

export function compactLabReport(text = '', maxChars = 6400) {
  const clean = String(text || '').trim();
  if (!clean || clean.length <= maxChars) return clean;
  const headLen = Math.max(200, Math.floor(maxChars * 0.38));
  const sepPrefix = '\n...\n[пропущено ';
  const sepSuffix = ' симв. середины отчёта]\n...\n';
  const tailLen = Math.max(200, maxChars - headLen - 48);
  const skipped = Math.max(0, clean.length - headLen - tailLen);
  return `${clean.slice(0, headLen).trimEnd()}${sepPrefix}${skipped}${sepSuffix}${clean.slice(clean.length - tailLen).trimStart()}`;
}

export function deriveLabStepModel(modelId = '', targetEffort = 'medium', availableModels = null) {
  const raw = String(modelId || '').trim();
  const eff = String(targetEffort || '').trim().toLowerCase();
  if (!raw || !eff) return raw;
  let candidate = raw;
  if (eff === 'low' && /-(xhigh|high|medium)$/i.test(raw)) {
    candidate = raw.replace(/-(xhigh|high|medium)$/i, '-low');
  } else if (eff === 'medium' && /-(xhigh|high)$/i.test(raw)) {
    candidate = raw.replace(/-(xhigh|high)$/i, '-medium');
  }
  if (candidate !== raw && Array.isArray(availableModels) && availableModels.length > 0) {
    const hasCandidate = availableModels.some((m) => (typeof m === 'string' ? m : m?.id) === candidate);
    if (!hasCandidate) return raw;
  }
  return candidate;
}

export const PANEL_REVIEW_JSON_SCHEMA = {
  type: 'object',
  properties: {
    reviews: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          roleId: { type: 'string' },
          critique: { type: 'string' },
          blindSpots: { type: 'string' },
          improvements: { type: 'string' },
        },
        required: ['roleId', 'critique'],
      },
    },
  },
  required: ['reviews'],
};

export function groupReviewersForPanel(reviewers = [], resolveFn = null) {
  const groups = [];
  const byKey = new Map();
  for (const emp of Array.isArray(reviewers) ? reviewers : []) {
    if (!emp || emp.enabled === false) continue;
    const actor = typeof resolveFn === 'function' ? resolveFn(emp) : { provider: emp.provider || 'antigravity', model: emp.model || '' };
    const provider = String(actor?.provider || 'antigravity').trim() || 'antigravity';
    const model = String(actor?.model || '').trim();
    const key = `${provider}::${model}`;
    let grp = byKey.get(key);
    if (!grp) {
      grp = { key, provider, model, members: [] };
      byKey.set(key, grp);
      groups.push(grp);
    }
    grp.members.push(emp);
  }
  return groups;
}

export function classifyDevFailureForReview(changedFiles = [], salvage = null) {
  const files = Array.isArray(changedFiles) ? changedFiles.filter(Boolean) : [];
  if (!files.length && !salvage) return 'empty';
  if (salvage?.ok === true) return 'has_metrics';
  const out = String(salvage?.output || '');
  const hasMetricNumbers =
    /(?:val_bpb|bpb|acc|accuracy|loss|mqar|dyck|s5|flops|vram|latency|tps|pass|score)\s*[:=]\s*[-+]?\d+(?:\.\d+)?/i.test(out) ||
    /\|[^|\n]*\|[^|\n]*\|/.test(out);
  if (salvage && hasMetricNumbers) return 'has_metrics';
  if (files.length > 0 || salvage) return 'crash_no_metrics';
  return 'empty';
}

function formatCompactTreeTitles(nodes = [], excludeId = '', activeLimit = 45, deadLimit = 15) {
  const list = (Array.isArray(nodes) ? nodes : []).filter((n) => n && n.id !== excludeId);
  const alive = list.filter((n) => n.status !== 'dead').slice(-activeLimit);
  const dead = list.filter((n) => n.status === 'dead').slice(-deadLimit);
  return [...alive, ...dead]
    .map((n) => `- [${n.id}:${n.status}] ${String(n.title || '').slice(0, 48)}`)
    .join('\n');
}

export function applyLabPruneNodes(
  store,
  labId,
  pruneIds = [],
  keepNodeId = '',
  reason = 'Закрыто как дубликат / заменено более сильным решением',
  pruneReasons = null
) {
  if (!store || !Array.isArray(pruneIds) || pruneIds.length === 0) return [];
  const lab = store.getLab(labId);
  const byId = new Map((lab.nodes || []).map((n) => [n.id, n]));
  const pruned = [];
  const cleanReason = String(reason || '').trim().slice(0, 260) || 'Закрыто как дубликат / устарело';

  for (const rawId of pruneIds) {
    if (pruned.length >= 3) break;
    const nid = String(rawId || '').trim();
    if (!nid || nid === 'n-root' || nid === keepNodeId) continue;
    const target = byId.get(nid);
    if (!target || target.status !== 'queued') continue;
    const perNodeReason =
      String(pruneReasons && typeof pruneReasons === 'object' && pruneReasons[nid] ? pruneReasons[nid] : cleanReason)
        .trim()
        .slice(0, 260) || cleanReason;
    store.updateNode(labId, nid, {
      status: 'dead',
      deadReason: perNodeReason,
      verdict: perNodeReason,
    });
    pruned.push(nid);
  }
  return pruned;
}

export function selectNextLabNode(lab, excludeIds = null, { noiseThresholdPct = 0.15 } = {}) {
  if (!lab || !Array.isArray(lab.nodes)) return null;
  const byId = new Map(lab.nodes.map((n) => [n.id, n]));
  const deadSiblingsByParent = new Map();
  for (const n of lab.nodes) {
    if (n?.status !== 'dead') continue;
    for (const pid of Array.isArray(n.parentIds) ? n.parentIds : []) {
      deadSiblingsByParent.set(pid, (deadSiblingsByParent.get(pid) || 0) + 1);
    }
  }
  const candidates = [];

  for (const node of lab.nodes) {
    if (node.status !== 'queued') continue;
    if (excludeIds && excludeIds.has(node.id)) continue;
    const parents = Array.isArray(node.parentIds) ? node.parentIds : [];
    const hasAliveParent =
      parents.length === 0 ||
      parents.some((pid) => {
        const p = byId.get(pid);
        return p && p.status !== 'dead';
      });
    if (!hasAliveParent) continue;
    if (!node.pinnedByUser && evaluateBranchDiminishingReturns(lab, node, { noiseThresholdPct }).shouldStop) {
      continue;
    }
    candidates.push(node);
  }

  if (candidates.length === 0) return null;
  const burntPenalty = (node) => {
    const pid = Array.isArray(node.parentIds) ? node.parentIds[0] : '';
    const deadSibs = pid ? deadSiblingsByParent.get(pid) || 0 : 0;
    return deadSibs >= 3 ? 1 : 0;
  };
  const queuePriorityScore = (node) => {
    const depth = Number(node.depth || 0);
    const unexploredRootBoost = depth === 1 ? 15 : depth === 2 ? 8 : 0;
    const priorityBoost = node.priority === 'high' ? 25 : 0;
    const depthDecay = computeDepthDecayPenalty(depth);
    return unexploredRootBoost + priorityBoost - depthDecay;
  };
  candidates.sort((a, b) => {
    const aPin = a.pinnedByUser ? 1 : 0;
    const bPin = b.pinnedByUser ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    const aBurnt = burntPenalty(a);
    const bBurnt = burntPenalty(b);
    if (aBurnt !== bBurnt) return aBurnt - bBurnt;
    const scoreDiff = queuePriorityScore(b) - queuePriorityScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    const aPri = a.priority === 'high' ? 1 : 0;
    const bPri = b.priority === 'high' ? 1 : 0;
    if (aPri !== bPri) return bPri - aPri;
    const aDepth = Number(a.depth || 0);
    const bDepth = Number(b.depth || 0);
    if (aDepth !== bDepth) return aDepth - bDepth;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
  return candidates[0];
}

export function shouldPauseLabAfterCycle(completedCycles, targetCycles) {
  if (completedCycles >= targetCycles) return true;
  return false;
}

export function resolveLabExperimentDir(worktreePath, nodeId) {
  if (!worktreePath) {
    throw makeError('Не задан рабочий каталог песочницы лаборатории', 400);
  }
  const base = path.resolve(String(worktreePath), 'experiments');
  const safeId = String(nodeId || 'exp').trim().replace(/[^a-zA-Z0-9._/-]+/g, '-');
  const resolved = path.resolve(base, safeId);
  if (!resolved.startsWith(base + path.sep)) {
    throw makeError(`Выход эксперимента за пределы песочницы запрещён: ${resolved}`, 403);
  }
  return resolved;
}

export function assertLabProtectedCoreClean(contextMode = 'project', changedFiles = [], { isSelf = false } = {}) {
  const list = Array.isArray(changedFiles) ? changedFiles : [];
  const escaped = list.filter((f) => {
    const clean = String(f || '').trim().replace(/\\/g, '/');
    return clean === '..' || clean.startsWith('../');
  });
  if (escaped.length > 0) {
    throw makeError(`Изменение файлов за пределами области проекта запрещено: ${escaped.join(', ')}`, 403);
  }
  if (contextMode === 'self' || isSelf) {
    const violations = findProtectedCoreViolations(list);
    if (violations.length > 0) {
      throw makeError(`Нарушен Protected Core в режиме Саморазвития: ${violations.join(', ')}`, 403);
    }
  }
  return { ok: true, violations: [] };
}

export function getLabLineage(lab, nodeId) {
  const byId = new Map((lab?.nodes || []).map((n) => [n.id, n]));
  const chain = [];
  const seen = new Set();
  const walk = (id) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const cur = byId.get(id);
    if (!cur) return;
    for (const pid of cur.parentIds || []) {
      walk(pid);
    }
    chain.push(cur);
  };
  walk(nodeId);
  return chain;
}

export function computeLabTelemetry(lab) {
  let totalTokens = 0;
  let totalDurationMs = 0;
  let agentCalls = 0;
  for (const item of lab?.feed || []) {
    const tok = Number(item?.tokens || item?.usage?.totalTokens || 0);
    const dur = Number(item?.durationMs || 0);
    if (Number.isFinite(tok) && tok > 0) totalTokens += tok;
    if (Number.isFinite(dur) && dur > 0) totalDurationMs += dur;
    if (tok > 0 || dur > 0) agentCalls += 1;
  }
  const cum = lab?.telemetryTotals;
  if (cum && typeof cum === 'object') {
    if (Number(cum.totalTokens || 0) > totalTokens) totalTokens = Number(cum.totalTokens);
    if (Number(cum.totalDurationMs || 0) > totalDurationMs) totalDurationMs = Number(cum.totalDurationMs);
    if (Number(cum.agentCalls || 0) > agentCalls) agentCalls = Number(cum.agentCalls);
  }
  const uniqueFiles = new Set();
  for (const n of lab?.nodes || []) {
    for (const f of n?.files || []) {
      const clean = String(f || '').trim();
      if (clean) uniqueFiles.add(clean);
    }
  }
  return {
    totalTokens,
    totalDurationMs,
    agentCalls,
    uniqueFilesCount: uniqueFiles.size,
  };
}

export function rebuildLabSummaryData(lab, override = {}) {
  const nodes = (lab?.nodes || []).filter((n) => n.id !== 'n-root');
  const winnerNodes = nodes.filter((n) => n.status === 'winner');
  const promisingNodes = nodes.filter((n) => n.status === 'promising');
  const deadNodes = nodes.filter((n) => n.status === 'dead');

  const leaders = [...winnerNodes, ...promisingNodes]
    .slice(0, 4)
    .map((n) => ({
      nodeId: n.id,
      title: n.title,
      status: n.status,
      why: n.verdict || n.hypothesis || '',
      files: Array.isArray(n.files) ? n.files.slice(0, 6) : [],
      keyMetrics: normalizeLabMetrics(n.metrics),
    }));

  const comparison = nodes
    .filter((n) => ['winner', 'promising', 'dead'].includes(n.status))
    .map((n) => ({
      nodeId: n.id,
      title: n.title,
      status: n.status,
      depth: Number(n.depth || 1),
      metricsSummary: normalizeLabMetrics(n.metrics)
        .map((m) => `${m.label}: ${m.value}`)
        .join(' · '),
      verdict: n.verdict || n.deadReason || '',
      qaCritique: n.qaCritique || '',
    }));

  const deadEnds = deadNodes.map((n) => ({
    nodeId: n.id,
    title: n.title,
    reason: n.deadReason || n.verdict || 'Отклонено командой',
  }));

  const prev = lab?.summary || {};
  const executive =
    override.executive !== undefined
      ? String(override.executive || '').trim()
      : prev.executive ||
        (winnerNodes[0]
          ? `Текущий лидер: «${winnerNodes[0].title}». ${winnerNodes[0].verdict || ''}`.trim()
          : promisingNodes[0]
            ? `Идёт проработка перспективных веток (${promisingNodes.length}), лидер пока уточняется.`
            : 'Исследование запущено, формируются и проверяются гипотезы.');

  const nextSuggestions = Array.isArray(override.nextSuggestions)
    ? override.nextSuggestions.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 6)
    : Array.isArray(prev.nextSuggestions)
      ? prev.nextSuggestions
      : [];

  const telemetry = computeLabTelemetry(lab);

  const summary = {
    updatedAt: new Date().toISOString(),
    cycleNumber: Number(lab?.completedCycles || 0),
    isFinal: override.isFinal !== undefined ? Boolean(override.isFinal) : Boolean(prev.isFinal),
    executive,
    leaders,
    comparison,
    deadEnds,
    nextSuggestions,
    telemetry,
    markdown: '',
  };
  summary.markdown = buildLabSummaryMarkdown({ ...lab, summary });
  return summary;
}

export function buildLabSummaryMarkdown(lab) {
  const s = lab?.summary || {};
  const lines = [
    `# 🧪 ${s.isFinal ? 'Итоговый отчёт лаборатории' : 'Промежуточное саммари лаборатории'}: ${lab?.title || 'Эксперимент'}`,
    '',
    `- **Контекст:** \`${lab?.contextMode || 'sandbox'}\` ${lab?.projectName ? `(${lab.projectName})` : ''}`.trim(),
    `- **Ветки/витки:** пройдено ${lab?.completedCycles || 0} витков · узлов ${lab?.nodes?.length || 1}`,
    `- **Цель:** ${lab?.goal || ''}`,
  ];
  if (lab?.criteria) lines.push(`- **Критерии успеха:** ${lab.criteria}`);
  lines.push('', '## 📋 Главный вывод', '', s.executive || '_Пока не сформирован._');

  if (Array.isArray(s.leaders) && s.leaders.length > 0) {
    lines.push('', '## 🏆 Лидеры');
    for (const l of s.leaders) {
      const badge = l.status === 'winner' ? '🏆 Победитель' : '🟢 Перспективна';
      const metrics = (l.keyMetrics || []).map((m) => `${m.label}: ${m.value}`).join(', ');
      lines.push(`- **${l.title}** (${badge})${metrics ? ` — \`${metrics}\`` : ''}`);
      if (l.why) lines.push(`  - ${l.why}`);
    }
  }

  if (Array.isArray(s.comparison) && s.comparison.length > 0) {
    lines.push('', '## 📊 Сравнение проверенных гипотез', '', '| Ветка | Статус | Метрики | Вывод |', '|---|---|---|---|');
    for (const row of s.comparison) {
      const escCell = (v) => String(v || '—').replace(/\|/g, '\\|').replace(/\n+/g, ' ').slice(0, 140);
      lines.push(`| ${escCell(row.title)} | ${escCell(row.status)} | ${escCell(row.metricsSummary)} | ${escCell(row.verdict)} |`);
    }
  }

  if (Array.isArray(s.deadEnds) && s.deadEnds.length > 0) {
    lines.push('', '## ☠️ Отброшенные тупики');
    for (const d of s.deadEnds) {
      lines.push(`- **${d.title}:** ${d.reason}`);
    }
  }

  if (Array.isArray(s.nextSuggestions) && s.nextSuggestions.length > 0) {
    lines.push('', '## 🧭 Что можно копать дальше');
    for (const step of s.nextSuggestions) {
      lines.push(`- ${step}`);
    }
  }

  const tel = s.telemetry || computeLabTelemetry(lab);
  if (tel.agentCalls > 0 || tel.uniqueFilesCount > 0) {
    const durSec = Math.round((tel.totalDurationMs || 0) / 1000);
    lines.push(
      '',
      '## ⚡ Ресурсы и артефакты',
      `- **Шагов агентов:** ${tel.agentCalls} · **Токенов:** ${tel.totalTokens.toLocaleString('ru-RU')} · **Время работы LLM:** ${durSec}с · **Файлов прототипов:** ${tel.uniqueFilesCount}`
    );
  }

  return lines.join('\n') + '\n';
}

export class LabEngine {
  constructor({
    agyClient,
    labStore,
    projectStore = null,
    officeStore = null,
    boardStore = null,
    workspaceGit = null,
    webResearch = null,
    talentPool = null,
    departmentStore = null,
    knowledgeStore = null,
    resourceScheduler = null,
    broadcast = null,
    onLog = null,
  }) {
    this.agyClient = agyClient;
    this.store = labStore;
    this.projectStore = projectStore || officeStore || null;
    this.officeStore = this.projectStore;
    this.boardStore = boardStore;
    this.workspaceGit = workspaceGit;
    this.webResearch = webResearch;
    this.talentPool = talentPool;
    this.departmentStore = departmentStore || null;
    this.knowledgeStore = knowledgeStore;
    this.broadcast = typeof broadcast === 'function' ? broadcast : () => {};
    this.onLog = typeof onLog === 'function' ? onLog : () => {};
    this.activeRuns = new Map();
    this.resourceScheduler = resourceScheduler || new ResourceScheduler();
    this._retryDelaysMs = null;
    this._loopErrorCooldownMs = 15000;
    this._ctxBlockCache = new Map();
    this._worktreeLocks = new Map();
    this._leadResumeMap = new Map();
    this._reviewResumeMap = new Map();
    this._leadSeenNodeIds = new Map();
    this._inFlightResumeKeys = new Set();
    this._inFlightResumeSlots = new Set();
    this._crossoverInFlight = new Set();
    this._boardActionLocks = new Map();
    this._devSoftCapMaxRuns = Math.max(2, Number(loadConfig()?.labDevSoftCapMax || 60));
  }

  _invalidateLabCtxCache(labId) {
    if (!this._ctxBlockCache || !labId) return;
    const prefix = `${labId}:`;
    for (const k of Array.from(this._ctxBlockCache.keys())) {
      if (String(k).startsWith(prefix)) {
        this._ctxBlockCache.delete(k);
      }
    }
  }

  async _withExclusiveResume(map, mapKey, opts, fn) {
    let slotKey = '';
    if (mapKey) {
      const poolSlots = this._inFlightResumeSlots || this._inFlightResumeKeys;
      for (let i = 0; i < 4; i += 1) {
        const candidate = i === 0 ? mapKey : `${mapKey}::slot${i}`;
        if (!poolSlots.has(candidate)) {
          slotKey = candidate;
          poolSlots.add(slotKey);
          break;
        }
      }
    }
    const prevRec = slotKey ? (map?.get(slotKey) || null) : null;
    const convId = slotKey ? resolveResumeCandidate(map, slotKey, opts) : '';
    try {
      const res = await fn(convId, slotKey);
      if (slotKey && map) {
        recordResumeSession(map, slotKey, res, prevRec, {
          usedConvId: convId,
          inputHash: opts?.inputHash || '',
          epoch: opts?.epoch || 0,
        });
      }
      return res;
    } catch (err) {
      if (slotKey && map) {
        map.delete(slotKey);
      }
      throw err;
    } finally {
      if (slotKey) {
        this._inFlightResumeSlots?.delete(slotKey);
        this._inFlightResumeKeys?.delete(slotKey);
      }
    }
  }

  get gpuSemaphore() {
    const sched = this.resourceScheduler;
    return {
      get active() {
        return sched.activeGpu.size;
      },
      get queue() {
        return sched.gpuQueue;
      },
      acquire: (signal) => sched.acquire({ type: 'gpu', signal }),
      release: () => {},
    };
  }

  _storageCfg() {
    const baseCfg = loadConfig();
    const customDir = this.store?.customDataDir || this.store?.dataDir || '';
    if (customDir) {
      const dataDir = path.resolve(customDir);
      return {
        ...baseCfg,
        dataDir,
        projectsDataDir: path.join(dataDir, 'projects'),
        backupsDir: path.join(dataDir, 'backups'),
        worktreesDir: path.join(dataDir, 'worktrees'),
      };
    }
    if (typeof this.officeStore?._storageCfg === 'function') {
      return this.officeStore._storageCfg();
    }
    return baseCfg;
  }

  get activeRun() {
    const first = this.activeRuns.values().next().value;
    return first || null;
  }

  set activeRun(val) {
    if (!val) {
      this.activeRuns.clear();
      return;
    }
    const key = val.labId || val.runId || 'legacy';
    this.activeRuns.set(key, val);
  }

  _log(level, source, message) {
    try {
      this.onLog(level, source, message);
    } catch {
      // ignore
    }
  }

  _emit(event, payload) {
    try {
      this.broadcast(event, payload);
    } catch {
      // ignore
    }
  }

  async _withWorktreeLock(worktreePath, fn) {
    const key = path.resolve(String(worktreePath || 'default'));
    const prev = this._worktreeLocks.get(key) || Promise.resolve();
    let releaseLock = null;
    const gate = new Promise((res) => {
      releaseLock = res;
    });
    const tail = prev.then(() => gate);
    this._worktreeLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      releaseLock?.();
      if (this._worktreeLocks.get(key) === tail) {
        this._worktreeLocks.delete(key);
      }
    }
  }

  _syncActiveNodeIds(labId, ctx = null, preferredNodeId = '') {
    const ids = ctx?.activeNodeIds instanceof Set ? [...ctx.activeNodeIds] : [];
    const primary = ids[0] ?? (preferredNodeId || null);
    if (ctx) {
      ctx.nodeId = primary;
    }
    if (labId) {
      try {
        this.store.updateLab(labId, { activeNodeIds: ids });
      } catch {
        // ignore if lab was removed mid-run
      }
    }
    return ids;
  }

  _formatRunSnapshot(runCtx) {
    if (!runCtx) return { running: false };
    const activeNodeIds =
      runCtx.activeNodeIds instanceof Set
        ? [...runCtx.activeNodeIds]
        : Array.isArray(runCtx.activeNodeIds)
          ? [...runCtx.activeNodeIds]
          : runCtx.nodeId
            ? [runCtx.nodeId]
            : [];
    const primaryNodeId = activeNodeIds[0] ?? runCtx.nodeId ?? null;
    return {
      running: true,
      runId: runCtx.runId || runCtx.labId,
      kind: runCtx.kind || 'lab',
      pausing: Boolean(runCtx.softPauseRequested),
      mode: 'lab',
      labId: runCtx.labId,
      labTitle: runCtx.labTitle,
      projectId: runCtx.projectId || null,
      projectName: runCtx.projectName || '',
      cycle: runCtx.cycle,
      targetCycles: runCtx.targetCycles,
      nodeId: primaryNodeId,
      activeNodeIds,
      nodeTitle: runCtx.nodeTitle || '',
      phaseKey: runCtx.phaseKey || 'running',
      phaseStep: Number(runCtx.phaseStep || 0),
      phaseTotal: Number(runCtx.phaseTotal || 0),
      stageKey: runCtx.stageKey || 'lab_running',
      stageLabel: runCtx.stageLabel || '🧪 Лаборатория работает',
      activeRoles: [...(runCtx.activeRoles || [])],
      activeAgents: (runCtx.activeAgents || []).map((a) => ({ ...a })),
      startedAt: runCtx.startedAt,
      lastEventAt: runCtx.lastEventAt || runCtx.startedAt,
      lastDetail: runCtx.lastDetail || runCtx.stageLabel || '',
      queueInfo: runCtx.queueInfo || null,
    };
  }

  listActiveRuns() {
    return [...this.activeRuns.values()]
      .filter((ctx) => !ctx?.abortRequested)
      .map((ctx) => this._formatRunSnapshot(ctx));
  }

  getActiveRunStatus(labId = '') {
    const ctx = labId ? this.activeRuns.get(labId) : this.activeRuns.values().next().value;
    return this._formatRunSnapshot(ctx);
  }

  _emitLiveState(runCtxOrKind = null, maybeKind = 'stage') {
    let runCtx = runCtxOrKind;
    let kind = maybeKind;
    if (typeof runCtxOrKind === 'string') {
      kind = runCtxOrKind;
      runCtx = this.activeRuns.values().next().value || null;
    }
    if (!runCtx && kind !== 'idle') {
      runCtx = this.activeRuns.values().next().value || null;
    }
    if (kind === 'idle' || !runCtx) {
      const targetLabId = runCtx?.labId || null;
      const remaining = this.listActiveRuns();
      const fallback = remaining[0] || null;
      const idlePayload = fallback
        ? { ...fallback, endedLabId: targetLabId }
        : {
            running: false,
            mode: 'idle',
            stageKey: 'idle',
            stageLabel: 'Команда свободна',
            round: null,
            activeRoles: [],
            activeAgents: [],
            projectId: null,
            sessionId: null,
            lastEventAt: null,
            lastDetail: '',
            endedLabId: targetLabId,
          };
      this._emit('stage_change', idlePayload);
      this._emit('lab_progress', {
        labId: targetLabId,
        activeRun: { running: false, labId: targetLabId },
        activeRuns: remaining,
      });
      return;
    }

    const snap = this._formatRunSnapshot(runCtx);
    if (kind === 'progress') {
      const now = Date.now();
      if (now - Number(runCtx.lastProgressEmitAt || 0) < 220) return;
      runCtx.lastProgressEmitAt = now;
      this._emit('lab_progress', { labId: snap.labId, activeRun: snap });
      return;
    }

    runCtx.lastProgressEmitAt = Date.now();
    this._emit('stage_change', snap);
    this._emit('lab_progress', { labId: snap.labId, activeRun: snap });
  }

  _setActiveAgentState(role, roleName, detail = '', labId = '') {
    const runCtx = labId ? this.activeRuns.get(labId) : this.activeRun;
    if (!runCtx || !role) return;
    const nowIso = new Date().toISOString();
    const list = (runCtx.activeAgents || []).filter((a) => a.role !== role);
    list.push({
      id: `${role}-inline`,
      role,
      roleName: roleName || role,
      icon: '🔎',
      modelLabel: 'WebScout',
      effort: 'Medium',
      badge: 'WebScout',
      lastAction: detail || 'Работает…',
      lastActionAt: nowIso,
      actions: detail ? [{ ts: nowIso, text: detail }] : [],
    });
    runCtx.activeAgents = list;
    runCtx.activeRoles = [...new Set(list.map((a) => a.role))];
    runCtx.lastEventAt = nowIso;
    if (detail) {
      runCtx.lastDetail = `${roleName || role}: ${detail}`;
    }
    this._emitLiveState(runCtx, 'stage');
  }

  _clearActiveAgentState(role, labId = '') {
    const runCtx = labId ? this.activeRuns.get(labId) : this.activeRun;
    if (!runCtx || !role) return;
    runCtx.activeAgents = (runCtx.activeAgents || []).filter((a) => a.role !== role);
    runCtx.activeRoles = [...new Set(runCtx.activeAgents.map((a) => a.role))];
    this._emitLiveState(runCtx, 'stage');
  }

  _resolveLabActorRunConfig(emp, fallbackModel, stepEffort = '') {
    const prov = String(emp?.provider || '').trim().toLowerCase();
    const provider = prov === 'codex' || prov === 'claude' || prov === 'antigravity' ? prov : 'antigravity';
    const customModel = String(emp?.model || '').trim();
    if (customModel) {
      return { provider, model: customModel };
    }
    if (provider !== 'antigravity') {
      return { provider, model: '' };
    }
    return {
      provider: 'antigravity',
      model: stepEffort ? deriveLabStepModel(fallbackModel, stepEffort, this.agyClient?.modelsCache?.models) : fallbackModel,
    };
  }

  async _runAgentStep({
    lab,
    node = null,
    cycle = 0,
    phaseKey = 'running',
    phaseStep = 0,
    phaseTotal = 0,
    stage = '',
    kind = 'thought',
    role = 'lead',
    roleName = 'Тимлид Neon',
    icon = '👑',
    provider = '',
    model = '',
    effort = '',
    runArgs = {},
    formatFeedText = null,
  }) {
    const resolvedProvider = String(provider || '').trim() || 'antigravity';
    const meta = formatLabModelMeta(model, resolvedProvider !== 'antigravity' ? resolvedProvider : effort);
    const agentId = `${role}-${crypto.randomUUID().slice(0, 6)}`;
    const nowIso = new Date().toISOString();
    const stepStartedMs = Date.now();
    const agentActions = [{ ts: nowIso, text: 'Сессия агента запущена' }];
    const runCtx = this.activeRuns.get(lab?.id) || null;

    if (runCtx) {
      runCtx.phaseKey = phaseKey || runCtx.phaseKey;
      runCtx.phaseStep = phaseStep;
      runCtx.phaseTotal = phaseTotal;
      if (node) {
        runCtx.nodeId = node.id;
        runCtx.nodeTitle = node.title;
      }
      if (stage) {
        runCtx.stageLabel = stage;
      }
      runCtx.activeAgents = [
        ...(runCtx.activeAgents || []),
        {
          id: agentId,
          role,
          roleName,
          icon,
          modelId: meta.modelId,
          modelLabel: meta.modelLabel,
          effort: meta.effort,
          badge: meta.badge,
          stage,
          startedAt: nowIso,
          lastAction: 'Сессия агента запущена',
          lastActionAt: nowIso,
          actions: [...agentActions],
        },
      ];
      runCtx.activeRoles = [...new Set(runCtx.activeAgents.map((a) => a.role))];
      runCtx.lastEventAt = nowIso;
      runCtx.lastDetail = `${roleName} (${meta.badge}): запуск модели…`;
      this._emitLiveState(runCtx, 'stage');
    }

    const useThinkSlot = Boolean(this.resourceScheduler && (role !== 'developer' || phaseKey === 'code_prep'));
    const thinkEnvOverrides = useThinkSlot
      ? { CUDA_VISIBLE_DEVICES: '', ...(runArgs?.envOverrides || {}) }
      : runArgs?.envOverrides;
    const thinkPriority = node?.pinnedByUser || node?.priority === 'high' ? 2 : 0;
    let thinkLease = null;

    try {
      if (useThinkSlot) {
        thinkLease = await this.resourceScheduler.acquire({
          type: 'think',
          ownerId: lab?.id || '',
          label: node?.title || stage || roleName,
          priority: thinkPriority,
          signal: runArgs?.signal || null,
        });
      }
      const resolvedProvider = String(provider || '').trim() || 'antigravity';
      const maxRetries = 2;
      let res = null;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          res = await this.agyClient.runPrompt({
            ...runArgs,
            ...(thinkEnvOverrides ? { envOverrides: thinkEnvOverrides } : {}),
            provider: resolvedProvider,
            model,
            effort,
            onEvent: (desc) => {
              try {
                runArgs?.onEvent?.(desc);
              } catch {
                // ignore observer error
              }
              if (!desc?.text) return;
              const evIso = new Date().toISOString();
              const lastAct = agentActions[agentActions.length - 1];
              if (!lastAct || lastAct.text !== desc.text) {
                agentActions.push({ ts: evIso, text: String(desc.text).slice(0, 140) });
                if (agentActions.length > 14) agentActions.shift();
              }
              if (!runCtx) return;
              const ag = (runCtx.activeAgents || []).find((a) => a.id === agentId);
              if (ag) {
                ag.lastAction = desc.text;
                ag.lastActionAt = evIso;
                ag.actions = agentActions.map((a) => ({ ...a }));
              }
              runCtx.lastEventAt = evIso;
              runCtx.lastDetail = `${roleName} (${meta.badge}): ${desc.text}`;
              this._emitLiveState(runCtx, 'progress');
            },
          });
          if (useThinkSlot) {
            this.resourceScheduler.reportThinkSignal?.({ clean: true });
          }
          break;
        } catch (stepErr) {
          if (isFatalAuthOrGeoError(stepErr)) throw stepErr;
          const errMsg = String(stepErr?.message || stepErr || '');
          const isRateLimit = /\b429\b|rate[\s_-]?limit|quota|resource[\s_-]?exhausted/i.test(errMsg);
          if (useThinkSlot && isRateLimit) {
            this.resourceScheduler.reportThinkSignal?.({ rateLimited: true });
          }
          const isNonDevStall =
            stepErr?.name !== 'AbortError' &&
            role !== 'developer' &&
            attempt === 0 &&
            /завис\s*\(нет активности/i.test(errMsg);
          const canRetry =
            attempt < maxRetries &&
            !runCtx?.abortRequested &&
            !runArgs?.signal?.aborted &&
            (isTransientLabError(stepErr) || isNonDevStall);
          if (!canRetry) throw stepErr;

          const delays = Array.isArray(this._retryDelaysMs)
            ? this._retryDelaysMs
            : isRateLimit
              ? [30000, 60000]
              : [5000, 15000];
          const delayMs = Number(delays[attempt] ?? delays[delays.length - 1] ?? 5000);
          if (lab?.id) {
            this.store.recordHealthStat?.(lab.id, { retryIncrement: 1 });
          }
          if (runCtx) {
            runCtx.lastEventAt = new Date().toISOString();
            runCtx.lastDetail = `${roleName} (${meta.badge}): временный сбой, повтор ${attempt + 1}/${maxRetries} через ${Math.round(
              delayMs / 1000
            )}с…`;
            this._emitLiveState(runCtx, 'progress');
          }
          await abortableSleep(delayMs, runArgs?.signal || null);
        }
      }

      const resolvedMeta = formatLabModelMeta(res?.model || meta.modelId, res?.effort || meta.effort);
      const formatted = formatFeedText ? formatFeedText(res, resolvedMeta) : String(res?.text || '').trim();
      const bodyText = typeof formatted === 'object' && formatted !== null ? formatted.text : formatted;
      const summaryText = typeof formatted === 'object' && formatted !== null ? formatted.summary : '';

      if (bodyText && lab?.id) {
        try {
          const entry = this.store.appendFeed(lab.id, {
            cycle,
            nodeId: node?.id || null,
            nodeTitle: node?.title || '',
            stage,
            role,
            roleName,
            icon,
            modelId: resolvedMeta.modelId,
            modelLabel: resolvedMeta.modelLabel,
            effort: resolvedMeta.effort,
            kind,
            summary: summaryText || bodyText.replace(/\s+/g, ' ').slice(0, 220),
            text: bodyText,
            steps: agentActions.map((a) => a.text).slice(-10),
            durationMs: res?.metrics?.durationMs || Date.now() - stepStartedMs,
            tokens: res?.metrics?.totalTokens || 0,
            inputTokens: res?.metrics?.inputTokens || 0,
            cachedTokens: res?.metrics?.cachedTokens || 0,
            outputTokens: res?.metrics?.outputTokens || 0,
            thinkingTokens: res?.metrics?.thinkingTokens || 0,
            isResumed: Boolean(runArgs?.resumeConversationId),
            cacheHitPct: res?.metrics?.cacheHitPct || 0,
          });
          if (entry) {
            this._emit('lab_feed', { labId: lab.id, entry, activeRun: this.getActiveRunStatus(lab.id) });
          }
        } catch {
          // ignore if lab was deleted mid-run
        }
      }

      return res;
    } catch (err) {
      if (err?.name !== 'AbortError' && lab?.id) {
        try {
          const pm = err?.partialMetrics || null;
          const entry = this.store.appendFeed(lab.id, {
            cycle,
            nodeId: node?.id || null,
            nodeTitle: node?.title || '',
            stage,
            role,
            roleName,
            icon: '⚠️',
            modelId: meta.modelId,
            modelLabel: meta.modelLabel,
            effort: meta.effort,
            kind: 'error',
            summary: `${roleName}: ${err?.message || String(err)}`.slice(0, 220),
            text: `Шаг завершился ошибкой: ${err?.message || String(err)}`,
            steps: agentActions.map((a) => a.text).slice(-10),
            durationMs: pm?.durationMs || Date.now() - stepStartedMs,
            tokens: pm?.totalTokens || 0,
            inputTokens: pm?.inputTokens || 0,
            cachedTokens: pm?.cachedTokens || 0,
            outputTokens: pm?.outputTokens || 0,
            thinkingTokens: pm?.thinkingTokens || 0,
            cacheHitPct: pm?.cacheHitPct || 0,
            isResumed: Boolean(runArgs?.resumeConversationId),
          });
          if (entry) {
            this._emit('lab_feed', { labId: lab.id, entry, activeRun: this.getActiveRunStatus(lab.id) });
          }
        } catch {
          // ignore if lab was deleted mid-run
        }
      }
      throw err;
    } finally {
      thinkLease?.release?.();
      if (runCtx) {
        runCtx.activeAgents = (runCtx.activeAgents || []).filter((a) => a.id !== agentId);
        runCtx.activeRoles = [...new Set(runCtx.activeAgents.map((a) => a.role))];
        this._emitLiveState(runCtx, 'stage');
      }
    }
  }

  listLabs(filter = {}) {
    return this.store.listLabs(filter);
  }

  _listNodeExperimentFiles(worktreePath, nodeId) {
    if (!worktreePath || !nodeId || nodeId === 'n-root') return [];
    let expDir;
    try {
      expDir = resolveLabExperimentDir(worktreePath, nodeId);
    } catch {
      return [];
    }
    if (!fs.existsSync(expDir)) return [];
    const results = [];
    const wtResolved = path.resolve(worktreePath);
    const walk = (dir) => {
      if (results.length >= 30) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      const files = entries.filter((e) => e.isFile()).sort((a, b) => a.name.localeCompare(b.name));
      const dirs = entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of files) {
        if (results.length >= 30) break;
        if (ent.name.endsWith('.pyc') || ent.name.endsWith('.pyo')) continue;
        results.push(path.relative(wtResolved, path.join(dir, ent.name)).split(path.sep).join('/'));
      }
      for (const ent of dirs) {
        if (results.length >= 30) break;
        if (['node_modules', '.git', '__pycache__', '.pytest_cache', '.venv', 'venv'].includes(ent.name)) continue;
        if (/^(?:\.?tmp(?:_.*)?|\.?cache|dist|build|coverage)$/i.test(ent.name)) continue;
        walk(path.join(dir, ent.name));
      }
    };
    walk(expDir);
    return results.sort();
  }

  getLab(labId) {
    return this.store.getLab(labId);
  }

  async readLabFile(labId, relPath = '') {
    const lab = this.store.getLab(labId);
    const cleanRel = String(relPath || '').trim().replace(/^\/+/, '');
    if (!cleanRel) {
      throw makeError('Не указан путь к файлу эксперимента', 400);
    }
    if (!lab.worktreePath) {
      throw makeError('У лаборатории нет рабочего каталога', 404);
    }
    const base = path.resolve(lab.worktreePath);
    const target = path.resolve(base, cleanRel);
    if (!target.startsWith(base + path.sep)) {
      throw makeError(`Доступ к файлу за пределами лаборатории запрещён: ${cleanRel}`, 403);
    }
    const realBase = fs.existsSync(base) ? fs.realpathSync(base) : base;
    const realTarget = assertPathInside(target, realBase, { allowEqual: false, mustExist: true });
    let st;
    try {
      st = await fsp.stat(realTarget);
    } catch {
      throw makeError(`Файл "${cleanRel}" не найден`, 404);
    }
    if (!st.isFile()) {
      throw makeError(`"${cleanRel}" не является файлом`, 400);
    }
    const MAX_BYTES = 65536;
    const fh = await fsp.open(realTarget, 'r');
    let bytesRead = 0;
    let buf;
    try {
      buf = Buffer.allocUnsafe(MAX_BYTES + 1);
      const res = await fh.read(buf, 0, MAX_BYTES + 1, 0);
      bytesRead = res.bytesRead;
    } finally {
      await fh.close().catch(() => {});
    }
    const truncated = bytesRead > MAX_BYTES;
    const content = buf.subarray(0, Math.min(bytesRead, MAX_BYTES)).toString('utf8');
    return {
      path: path.relative(base, target).split(path.sep).join('/'),
      content,
      truncated,
      size: st.size,
    };
  }

  async _prepareSandboxDir(slug) {
    const cfg = loadConfig();
    const labsRoot = path.resolve(cfg.worktreesDir, '_labs');
    const targetDir = path.resolve(labsRoot, slug);
    if (!targetDir.startsWith(labsRoot + path.sep)) {
      throw makeError(`Недопустимый путь песочницы лаборатории: ${targetDir}`, 403);
    }
    await fsp.mkdir(path.join(targetDir, 'experiments'), { recursive: true });
    if (!fs.existsSync(path.join(targetDir, '.git'))) {
      const gitEnv = {
        ...process.env,
        LC_ALL: 'C',
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'Quorum Lab',
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'lab@quorum.local',
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'Quorum Lab',
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'lab@quorum.local',
      };
      await fsp.writeFile(
        path.join(targetDir, 'README.md'),
        `# Quorum Lab: ${slug}\n\nИзолированная папка экспериментов.\n`,
        'utf8'
      );
      await execFileAsync('git', ['init'], { cwd: targetDir, env: gitEnv, timeout: 6000 }).catch(() => {});
      await execFileAsync('git', ['add', 'README.md'], { cwd: targetDir, env: gitEnv, timeout: 6000 }).catch(() => {});
      await execFileAsync('git', ['commit', '-m', 'chore: init lab sandbox'], {
        cwd: targetDir,
        env: gitEnv,
        timeout: 6000,
      }).catch(() => {});
    }
    return { worktreePath: targetDir, branchName: 'main', repoPath: targetDir };
  }

  async _copyDirSkipping(
    srcDir,
    dstDir,
    skipNames = new Set(['.git', '.quorum', 'node_modules', '__pycache__', '.venv']),
    rootReal = ''
  ) {
    const resolvedSrcRoot = rootReal || fs.realpathSync(path.resolve(srcDir));
    const curReal = fs.realpathSync(path.resolve(srcDir));
    if (curReal !== resolvedSrcRoot && !curReal.startsWith(resolvedSrcRoot + path.sep)) {
      return;
    }
    await fsp.mkdir(dstDir, { recursive: true });
    const entries = await fsp.readdir(curReal, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent?.name || skipNames.has(ent.name)) continue;
      const srcPath = path.join(curReal, ent.name);
      const dstPath = path.join(dstDir, ent.name);
      let realEnt = '';
      try {
        realEnt = fs.realpathSync(srcPath);
      } catch {
        continue;
      }
      if (realEnt !== resolvedSrcRoot && !realEnt.startsWith(resolvedSrcRoot + path.sep)) {
        continue;
      }
      let st;
      try {
        st = await fsp.stat(realEnt);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        await this._copyDirSkipping(realEnt, dstPath, skipNames, resolvedSrcRoot);
      } else if (st.isFile()) {
        await fsp.copyFile(realEnt, dstPath);
      }
    }
  }

  async adoptLabToIncubator(labId, { mode = 'move', title = '' } = {}) {
    const lab = this.store.getLab(String(labId || '').trim());
    if (lab.status === 'running' || this.activeRuns.has(lab.id)) {
      throw makeError('Остановите или поставьте лабораторию на паузу перед переносом в Инкубатор', 409);
    }
    const adoptMode = mode === 'clone' ? 'clone' : 'move';
    if (
      adoptMode === 'move' &&
      lab.projectId === INCUBATOR_PROJECT_ID &&
      (lab.contextMode === 'sandbox' || lab.contextMode === 'incubator')
    ) {
      throw makeError('Лаборатория уже находится в Инкубаторе', 400);
    }

    const cfg = loadConfig();
    const incDir = this.workspaceGit?.ensureIncubatorDir
      ? this.workspaceGit.ensureIncubatorDir()
      : resolveIncubatorDir(this._storageCfg());
    fs.mkdirSync(incDir, { recursive: true });
    const incProj = this.officeStore.ensureProject({
      repoPath: incDir,
      name: '💡 Инкубатор идей',
      isIncubator: true,
      activate: false,
    });

    const labsRoot = path.resolve(cfg.worktreesDir, '_labs');
    const sandboxSlug = sanitizeLabSlug((title || lab.slug || lab.title || lab.id) + '-inc');
    const targetDir = path.resolve(labsRoot, sandboxSlug);
    if (!targetDir.startsWith(labsRoot + path.sep)) {
      throw makeError(`Недопустимый путь песочницы лаборатории: ${targetDir}`, 403);
    }
    await fsp.mkdir(path.join(targetDir, 'experiments'), { recursive: true });

    const primarySrc =
      lab.worktreePath && fs.existsSync(lab.worktreePath)
        ? lab.worktreePath
        : lab.repoPath && fs.existsSync(lab.repoPath)
          ? lab.repoPath
          : '';
    if (primarySrc) {
      await this._copyDirSkipping(primarySrc, targetDir);
    }
    if (lab.repoPath && lab.repoPath !== primarySrc && fs.existsSync(lab.repoPath)) {
      let realRepoRoot = '';
      try {
        realRepoRoot = fs.realpathSync(path.resolve(lab.repoPath));
      } catch {
        realRepoRoot = '';
      }
      if (realRepoRoot) {
        for (const docName of ['WINNERS.md', 'README.md', 'AGENTS.md', 'IDEA.md', 'package.json']) {
          const dstDoc = path.join(targetDir, docName);
          if (fs.existsSync(dstDoc)) continue;
          const srcDoc = path.join(realRepoRoot, docName);
          try {
            const realDoc = fs.realpathSync(srcDoc);
            if (!realDoc.startsWith(realRepoRoot + path.sep)) continue;
            if (fs.statSync(realDoc).isFile()) {
              await fsp.copyFile(realDoc, dstDoc);
            }
          } catch {
            // skip missing doc
          }
        }
      }
    }

    const readmePath = path.join(targetDir, 'README.md');
    if (!fs.existsSync(readmePath)) {
      await fsp.writeFile(
        readmePath,
        `# ${String(title || lab.title || lab.id).trim()}\n\nЛаборатория перенесена в Quorum Инкубатор идей.\n`,
        'utf8'
      );
    }

    const gitEnv = {
      ...process.env,
      LC_ALL: 'C',
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'Quorum Lab',
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'lab@quorum.local',
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'Quorum Lab',
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'lab@quorum.local',
    };
    try {
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: targetDir, env: gitEnv, timeout: 6000 });
    } catch {
      await execFileAsync('git', ['init'], { cwd: targetDir, env: gitEnv, timeout: 6000 });
      await execFileAsync('git', ['checkout', '-b', 'main'], { cwd: targetDir, env: gitEnv, timeout: 6000 });
    }
    await execFileAsync('git', ['add', '-A'], { cwd: targetDir, env: gitEnv, timeout: 8000 });
    await execFileAsync(
      'git',
      ['commit', '--allow-empty', '-m', 'chore: adopt lab into incubator'],
      { cwd: targetDir, env: gitEnv, timeout: 8000 }
    );

    const adoptedFrom = {
      labId: lab.id,
      projectId: lab.projectId || '',
      projectName: lab.projectName || '',
      repoPath: lab.repoPath || '',
      worktreePath: lab.worktreePath || '',
      contextMode: lab.contextMode || 'project',
      mode: adoptMode,
      adoptedAt: new Date().toISOString(),
    };

    const rebindFields = {
      slug: sandboxSlug,
      projectId: incProj.id,
      projectName: incProj.name,
      contextMode: 'sandbox',
      repoPath: targetDir,
      worktreePath: targetDir,
      branchName: 'main',
      envProfile: null,
      adoptedFrom,
      ...(String(title || '').trim() ? { title: String(title).trim() } : {}),
    };

    const updatedLab =
      adoptMode === 'clone'
        ? this.store.cloneLab(lab.id, rebindFields)
        : this.store.rebindLab(lab.id, rebindFields);

    await syncLabToProjectQuorum(updatedLab, incProj.repoPath, this._storageCfg()).catch(() => {});
    this._emit('lab_updated', { lab: updatedLab, labs: this.listLabs() });

    return {
      lab: updatedLab,
      sandboxDir: targetDir,
      incubatorProject: incProj,
      adoptedFrom,
    };
  }

  async createLab({
    title = '',
    goal = '',
    criteria = '',
    sourceCardId = '',
    contextMode = 'sandbox',
    goalMode = '',
    departmentId = '',
    departmentIds = [],
    projectId = '',
    cyclesPerBatch = 5,
    concurrency = 1,
    computeProfile = 'auto',
    maxDepth = null,
    maxNodes = null,
    codeEnabled = true,
    webResearchEnabled = true,
    autoStart = false,
  } = {}) {
    const cfg = loadConfig();
    const targetCandidate = projectId ? (this.officeStore?.state?.projects?.[projectId] || null) : this.officeStore?.getActiveProject?.();
    const isIncubatorTarget = Boolean(targetCandidate?.isIncubator || projectId === 'quorum-incubator');
    const isSelfTarget = Boolean(targetCandidate?.isSelf || projectId === 'quorum-self');
    const mode = isIncubatorTarget
      ? 'sandbox'
      : (contextMode === 'project' || isSelfTarget)
        ? 'project'
        : 'sandbox';
    const storedContextMode = isSelfTarget
      ? 'self'
      : isIncubatorTarget && contextMode === 'incubator'
        ? 'incubator'
        : mode;

    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) {
      throw makeError('Опишите исследовательскую задачу (goal)', 400);
    }

    const slug = sanitizeLabSlug(title || cleanGoal);
    let projectName = '';
    let resolvedProjectId = '';
    let repoPath = '';
    let worktreePath = '';
    let branchName = '';

    if (mode === 'sandbox') {
      const prepared = await this._prepareSandboxDir(slug);
      const linkedProj = projectId ? this.officeStore?.getProject(projectId) : this.officeStore?.getActiveProject();
      worktreePath = prepared.worktreePath;
      repoPath = prepared.repoPath;
      branchName = prepared.branchName;
      resolvedProjectId = linkedProj?.id || '';
      projectName = linkedProj?.name ? linkedProj.name : `Песочница (${slug})`;
    } else {
      const proj = projectId ? this.officeStore?.getProject(projectId) : this.officeStore?.getActiveProject();
      if (!proj) {
        throw makeError('Сначала откройте или выберите проект', 400);
      }
      let isSelfOrInsideRepo = Boolean(proj.isSelf);
      if (!isSelfOrInsideRepo && cfg.selfRepoDir && proj.repoPath) {
        try {
          assertPathInside(proj.repoPath, [cfg.selfRepoDir], { allowEqual: true, mustExist: false });
          isSelfOrInsideRepo = true;
        } catch {
          isSelfOrInsideRepo = false;
        }
      }
      if (isSelfOrInsideRepo && cfg.selfDevReadOnly) {
        throw makeError(
          'В установленной версии Quorum саморазвитие доступно только в режиме просмотра; для правок укажите локальный git-репозиторий исходников.',
          403
        );
      }
      resolvedProjectId = proj.id;
      projectName = proj.name;
      repoPath = proj.repoPath;
      const gitInfo = this.workspaceGit?.resolveGitRoot
        ? await this.workspaceGit.resolveGitRoot(proj.repoPath)
        : await resolveGitRoot(proj.repoPath);
      const ensureWtFn = this.workspaceGit?.ensureWorktree
        ? (rp, br) => this.workspaceGit.ensureWorktree(rp, br)
        : null;
      const targetBranch = `quorum/lab-${slug}`;

      if (ensureWtFn && gitInfo) {
        const wt = await ensureWtFn(proj.repoPath, targetBranch);
        worktreePath = wt.worktreePath;
        branchName = wt.branchName;
      } else {
        const prepared = await this._prepareSandboxDir(slug);
        worktreePath = prepared.worktreePath;
        branchName = prepared.branchName;
        if (proj.repoPath && fs.existsSync(proj.repoPath)) {
          const snapshotTarget = path.join(worktreePath, 'project');
          await copyBoundedProjectSnapshot(proj.repoPath, snapshotTarget).catch(() => {});
        }
      }
    }

    const resolvedCycles = Math.max(1, Math.min(150, Number(cyclesPerBatch) || 5));
    const resolvedMaxNodes =
      maxNodes !== null && maxNodes !== undefined
        ? Number(maxNodes)
        : Math.min(240, Math.max(60, Math.round(resolvedCycles * 2.5)));
    const resolvedMaxDepth =
      maxDepth !== null && maxDepth !== undefined
        ? Number(maxDepth)
        : resolvedCycles >= 50
          ? 10
          : resolvedCycles > 20
            ? 8
            : 5;

    const targetProj = resolvedProjectId && this.officeStore ? this.officeStore.getProject(resolvedProjectId) : null;
    let resolvedDeptIds = [
      ...new Set([...(Array.isArray(departmentIds) ? departmentIds : []), departmentId].map((s) => String(s || '').trim()).filter(Boolean)),
    ].slice(0, 8);
    if (!resolvedDeptIds.length && this.departmentStore) {
      const fb = targetProj?.defaultDepartmentId || this.departmentStore.getDefaultDepartment()?.id || '';
      if (fb) resolvedDeptIds = [fb];
    }

    const lab = this.store.createLab({
      title,
      goal: cleanGoal,
      criteria,
      sourceCardId,
      contextMode: storedContextMode,
      goalMode,
      departmentId: resolvedDeptIds[0] || '',
      departmentIds: resolvedDeptIds,
      projectId: resolvedProjectId,
      projectName,
      repoPath,
      worktreePath,
      branchName,
      slug,
      codeEnabled,
      webResearchEnabled,
      cyclesPerBatch: resolvedCycles,
      concurrency: 1,
      computeProfile,
      maxDepth: resolvedMaxDepth,
      maxNodes: resolvedMaxNodes,
    });

    const summary = rebuildLabSummaryData(lab);
    this.store.updateLab(lab.id, { summary });
    const latestLab = this.store.getLab(lab.id);
    if ((latestLab.contextMode === 'project' && latestLab.repoPath) || latestLab.projectId) {
      const syncRepoPath = this._resolveLabProject(latestLab)?.repoPath || latestLab.repoPath || '';
      await syncLabToProjectQuorum(latestLab, syncRepoPath, this._storageCfg()).catch(() => {});
    }
    this._emit('lab_updated', { lab: latestLab, labs: this.listLabs() });

    if (autoStart) {
      await this.startCycles(lab.id, { cycles: lab.cyclesPerBatch });
    }
    return this.store.getLab(lab.id);
  }

  updateLabConfig(labId, patch = {}) {
    const existing = this.getLab(labId);
    const allowed = {};
    let titleChanged = false;
    let goalChanged = false;
    let criteriaChanged = false;
    let deptsChanged = false;

    if (patch.goalMode !== undefined) allowed.goalMode = patch.goalMode;
    if (patch.cyclesPerBatch !== undefined) allowed.cyclesPerBatch = patch.cyclesPerBatch;
    if (patch.title !== undefined) {
      const nextTitle = String(patch.title || '').trim().slice(0, 120);
      if (nextTitle) {
        allowed.title = nextTitle;
        titleChanged = nextTitle !== String(existing.title || '');
      }
    }
    if (patch.goal !== undefined) {
      const nextGoal = String(patch.goal || '').trim().slice(0, 4000);
      if (!nextGoal) {
        throw makeError('Стартовая цель лаборатории не может быть пустой', 400);
      }
      allowed.goal = nextGoal;
      goalChanged = nextGoal !== String(existing.goal || '');
    }
    if (patch.criteria !== undefined) {
      const nextCriteria = String(patch.criteria || '').trim().slice(0, 2000);
      allowed.criteria = nextCriteria;
      criteriaChanged = nextCriteria !== String(existing.criteria || '');
    }
    if (patch.concurrency !== undefined) {
      allowed.concurrency = 1;
    }
    if (patch.targetCycles !== undefined) {
      const nextTarget = Math.max(1, Math.min(1000, Number(patch.targetCycles) || 0));
      if (nextTarget > 0) allowed.targetCycles = nextTarget;
    }
    if (patch.maxNodes !== undefined) {
      allowed.maxNodes = Math.max(10, Math.min(1000, Number(patch.maxNodes) || 40));
    }
    if (patch.maxDepth !== undefined) {
      allowed.maxDepth = Math.max(2, Math.min(40, Number(patch.maxDepth) || 5));
    }
    if (patch.devSoftCapMax !== undefined) {
      allowed.devSoftCapMax = Math.max(0, Math.min(300, Number(patch.devSoftCapMax) || 0));
    }
    if (patch.devTimeoutMs !== undefined) {
      allowed.devTimeoutMs = Math.max(0, Math.min(86400000, Number(patch.devTimeoutMs) || 0));
    }
    if (patch.salvageTimeoutMs !== undefined) {
      allowed.salvageTimeoutMs = Math.max(0, Math.min(3600000, Number(patch.salvageTimeoutMs) || 0));
    }
    if (['auto', 'gpu', 'cpu'].includes(patch.computeProfile)) {
      allowed.computeProfile = patch.computeProfile;
    }
    if (Array.isArray(patch.departmentIds)) {
      const cleanIds = [
        ...new Set(patch.departmentIds.map((s) => String(s || '').trim()).filter(Boolean)),
      ].slice(0, 8);
      const curIds = Array.isArray(existing.departmentIds) && existing.departmentIds.length
        ? existing.departmentIds
        : existing.departmentId
          ? [existing.departmentId]
          : [];
      deptsChanged = cleanIds.join(',') !== curIds.join(',');
      const isRunningNow = existing.status === 'running' || this.activeRuns.has(labId);
      if (isRunningNow && deptsChanged) {
        throw makeError('Нельзя изменять состав отделов во время активного выполнения шага — поставьте лабораторию на паузу', 409);
      }
      if (cleanIds.length === 0 && this.departmentStore) {
        throw makeError('В исследовании должен быть выбран хотя бы один отдел', 400);
      }
      const depts = [];
      for (const did of cleanIds) {
        const d = this.departmentStore ? this.departmentStore.getDepartment(did) : null;
        if (did && this.departmentStore && !d) {
          throw makeError(`Отдел "${did}" не найден`, 404);
        }
        if (d) depts.push(d);
      }
      allowed.departmentIds = cleanIds;
      allowed.departmentId = cleanIds[0] || '';
      if (deptsChanged && depts.length) {
        const label = depts.map((d) => `${d.icon || '🏢'} ${d.name}`).join(', ');
        this.store.appendFeed(labId, {
          role: 'system',
          roleName: 'Система',
          icon: depts.length > 1 ? '🌐' : depts[0].icon || '🏢',
          kind: 'thought',
          summary: depts.length > 1 ? `🏢 На канвасе ${depts.length} отд.: ${label}` : `🏢 Подключён отдел: ${depts[0].name}`,
          text:
            depts.length > 1
              ? `Над исследованием совместно работают отделы: ${label}.`
              : `Лаборатория переключена на отдел «${depts[0].name}»${depts[0].mission ? ` (${depts[0].mission})` : ''}.`,
        });
      }
    } else if (patch.departmentId !== undefined) {
      const nextDeptId = String(patch.departmentId || '').trim();
      deptsChanged = nextDeptId !== (existing.departmentId || '');
      const isRunningNow = existing.status === 'running' || this.activeRuns.has(labId);
      if (isRunningNow && deptsChanged) {
        throw makeError('Нельзя изменять состав отделов во время активного выполнения шага — поставьте лабораторию на паузу', 409);
      }
      const dept = nextDeptId && this.departmentStore ? this.departmentStore.getDepartment(nextDeptId) : null;
      if (nextDeptId && this.departmentStore && !dept) {
        throw makeError(`Отдел "${nextDeptId}" не найден`, 404);
      }
      allowed.departmentId = nextDeptId;
      allowed.departmentIds = nextDeptId ? [nextDeptId] : [];
      if (deptsChanged && dept) {
        this.store.appendFeed(labId, {
          role: 'system',
          roleName: 'Система',
          icon: dept.icon || '🏢',
          kind: 'thought',
          summary: `🏢 Подключён отдел: ${dept.name}`,
          text: `Лаборатория переключена на отдел «${dept.name}»${dept.mission ? ` (${dept.mission})` : ''}.`,
        });
      }
    }
    if (goalChanged || criteriaChanged) {
      allowed.metricSchema = [];
    }
    if (titleChanged || goalChanged || criteriaChanged || deptsChanged) {
      this._invalidateLabCtxCache(labId);
      clearLabResumeEntries(this._leadResumeMap, labId);
      clearLabResumeEntries(this._reviewResumeMap, labId);
      this._leadSeenNodeIds?.delete(labId);
    }
    this.store.updateLab(labId, allowed);
    if (allowed.goal !== undefined) {
      const curLab = this.getLab(labId);
      const rootNode = (curLab.nodes || []).find((n) => Number(n.depth) === 0 || n.id === 'n-root');
      if (rootNode) {
        this.store.updateNode(labId, rootNode.id, { hypothesis: allowed.goal });
      }
    }
    const updated = this.getLab(labId);
    const summary = rebuildLabSummaryData(updated);
    this.store.updateLab(labId, { summary });
    const latest = this.getLab(labId);
    this._emit('lab_updated', { lab: latest, labs: this.listLabs() });
    if (allowed.concurrency !== undefined) {
      this.activeRuns.get(labId)?._wakePool?.();
    }
    return latest;
  }

  async deleteLab(labId) {
    if (this.activeRuns.has(labId)) {
      this.pauseLab(labId);
      await this._waitLabLoopStop(labId, 4000);
      if (this.activeRuns.has(labId)) {
        throw makeError('Не удалось быстро остановить активный цикл лаборатории, повторите удаление через секунду', 409);
      }
    }
    clearLabResumeEntries(this._leadResumeMap, labId);
    clearLabResumeEntries(this._reviewResumeMap, labId);
    this._leadSeenNodeIds?.delete(labId);
    this._invalidateLabCtxCache(labId);
    const lab = this.store.deleteLab(labId);
    const cfg = loadConfig();
    const wtRoot = path.resolve(cfg.worktreesDir);
    if (lab.worktreePath) {
      const wtCtx = resolveWorktreeGitContext(lab.worktreePath);
      const repoCtx = lab.repoPath ? resolveWorktreeGitContext(lab.repoPath) : { isGit: false, gitRoot: '' };
      const wtDeleteTarget = wtCtx.isGit ? path.resolve(wtCtx.gitRoot) : path.resolve(lab.worktreePath);
      if (wtDeleteTarget.startsWith(wtRoot + path.sep)) {
        if (lab.contextMode !== 'sandbox' && repoCtx.isGit && repoCtx.gitRoot) {
          await execFileAsync('git', ['-C', repoCtx.gitRoot, 'worktree', 'remove', '--force', wtDeleteTarget], {
            timeout: 8000,
          }).catch(() => {});
          await execFileAsync('git', ['-C', repoCtx.gitRoot, 'worktree', 'prune'], { timeout: 6000 }).catch(() => {});
        }
        await fsp.rm(wtDeleteTarget, { recursive: true, force: true }).catch(() => {});
      }
    }
    const labProjRepo = this._resolveLabProject(lab)?.repoPath || lab.repoPath || '';
    await removeLabStorageArtifacts(lab, labProjRepo, this._storageCfg()).catch(() => {});
    this._emit('lab_updated', { deletedLabId: labId, labs: this.listLabs() });
    return { ok: true, id: labId };
  }

  async startCycles(labId, { cycles = null, directive = '', resume = false } = {}) {
    if (this.activeRuns.has(labId)) {
      throw makeError('Эта лаборатория уже выполняется. Дождитесь завершения или нажмите Паузу.', 409);
    }
    const lab = this.store.getLab(labId);
    if (directive && String(directive).trim()) {
      this.store.appendDirective(labId, directive);
    }
    const completed = Number(lab.completedCycles || 0);
    const prevTarget = Number(lab.targetCycles || 0);
    const parsedCycles = Number(cycles);
    const fallbackCycles = Number(lab.cyclesPerBatch);
    const rawDelta =
      Number.isFinite(parsedCycles) && parsedCycles > 0
        ? parsedCycles
        : Number.isFinite(fallbackCycles) && fallbackCycles > 0
          ? fallbackCycles
          : 5;
    const delta = Math.max(1, Math.min(300, rawDelta));
    const targetCycles =
      resume && completed < prevTarget && (cycles === null || cycles === undefined)
        ? prevTarget
        : completed + delta;
    this.store.updateLab(labId, {
      status: 'running',
      targetCycles,
      lastError: '',
    });

    const controller = new AbortController();
    const nowIso = new Date().toISOString();
    const proj = this._resolveLabProject(lab);
    const runCtx = {
      runId: labId,
      kind: 'lab',
      labId,
      labTitle: lab.title,
      projectId: lab.projectId || null,
      projectName: proj?.name || lab.projectName || '',
      cycle: Number(lab.completedCycles || 0),
      targetCycles,
      nodeId: null,
      activeNodeIds: new Set(),
      nodeTitle: '',
      phaseKey: 'queued',
      phaseStep: 0,
      phaseTotal: 0,
      stageKey: 'lab_running',
      stageLabel: '🧪 Лаборатория: старт витка',
      activeRoles: [],
      activeAgents: [],
      startedAt: nowIso,
      lastEventAt: nowIso,
      lastDetail: 'Подготовка нового витка…',
      controller,
      abortRequested: false,
      softPauseRequested: false,
      pausing: false,
      lastProgressEmitAt: 0,
      loopPromise: null,
    };
    this.activeRuns.set(labId, runCtx);

    const updated = this.store.getLab(labId);
    if (directive && String(directive).trim() && updated.feed?.length) {
      this._emit('lab_feed', {
        labId,
        entry: updated.feed[updated.feed.length - 1],
        activeRun: this.getActiveRunStatus(labId),
      });
    }
    this._emit('lab_updated', { lab: updated, labs: this.listLabs() });
    this._emitLiveState(runCtx, 'stage');

    runCtx.loopPromise = new Promise((resolveLoop) => {
      setImmediate(() => {
        this._runLoop(labId, controller.signal, runCtx)
          .catch((err) => {
            this._log('error', 'lab', `Ошибка цикла лаборатории: ${err.message}`);
          })
          .finally(() => {
            runCtx.loopPromise = null;
            resolveLoop();
          });
      });
    });

    return { ok: true, accepted: true, lab: updated };
  }

  async _waitLabLoopStop(labId = '', timeoutMs = 4000) {
    const runCtx = labId ? this.activeRuns.get(labId) : this.activeRuns.values().next().value;
    const p = runCtx?.loopPromise;
    if (!p) return;
    await Promise.race([
      p.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  pauseLab(labId = '', { mode = 'hard' } = {}) {
    const runCtx = labId ? this.activeRuns.get(labId) : this.activeRuns.values().next().value;
    if (!runCtx) {
      if (labId) {
        const cur = this.store.getLab(labId);
        if (cur.status === 'running') {
          this.store.updateLab(labId, { status: 'paused', activeNodeId: null });
          this._emit('lab_paused', { lab: this.store.getLab(labId), labs: this.listLabs() });
        }
      }
      return { ok: true, paused: false };
    }
    if (mode === 'soft') {
      runCtx.softPauseRequested = true;
      runCtx.pausing = true;
      runCtx.stageLabel = '⏸ Пауза после ответа текущего сотрудника…';
      runCtx.lastDetail = 'Дожидаемся завершения текущего сотрудника…';
      this._emitLiveState(runCtx, 'stage');
      return { ok: true, paused: false, pausing: true, mode: 'soft', labId: runCtx.labId };
    }
    runCtx.abortRequested = true;
    try {
      runCtx.controller.abort();
    } catch {
      // ignore
    }
    return { ok: true, paused: true, mode: 'hard', labId: runCtx.labId };
  }

  stopLab(labId = '') {
    return this.pauseLab(labId, { mode: 'hard' });
  }

  abortActiveRun(target = {}) {
    if (!this.activeRuns.size) return { ok: true, aborted: false };
    const { runId = '', labId = '', projectId = '', all = false } =
      typeof target === 'string' ? { labId: target } : target || {};
    const cleanPid = String(projectId || '').trim();
    if ((all || (!runId && !labId)) && !cleanPid) {
      const ids = [...this.activeRuns.keys()];
      for (const id of ids) {
        this.pauseLab(id, { mode: 'hard' });
      }
      return { ok: true, aborted: ids.length > 0, labId: ids[0] || null, abortedIds: ids };
    }
    if (cleanPid && !runId && !labId) {
      const matchingIds = [...this.activeRuns.entries()]
        .filter(([id, ctx]) => {
          const runPid = ctx?.projectId || this.store?.getLab?.(id)?.projectId || '';
          return runPid === cleanPid;
        })
        .map(([id]) => id);
      for (const id of matchingIds) {
        this.pauseLab(id, { mode: 'hard' });
      }
      return {
        ok: true,
        aborted: matchingIds.length > 0,
        labId: matchingIds[0] || null,
        abortedIds: matchingIds,
      };
    }
    const targetId = labId || runId;
    if (!this.activeRuns.has(targetId)) {
      return { ok: true, aborted: false };
    }
    this.pauseLab(targetId, { mode: 'hard' });
    return { ok: true, aborted: true, labId: targetId };
  }

  async _salvageNodeExperimentTests(
    worktreePath,
    nodeId,
    partialFiles = [],
    repoPath = '',
    { cpuOnly = false, signal = null, timeoutMs = 90000 } = {}
  ) {
    if (!worktreePath || !nodeId) return null;
    const expDir = resolveLabExperimentDir(worktreePath, nodeId);
    const files = partialFiles.length ? partialFiles : this._listNodeExperimentFiles(worktreePath, nodeId);
    const jsTests = [];
    const pyTests = [];
    const jsScripts = [];
    const pyScripts = [];
    for (const rel of files) {
      const s = String(rel);
      const abs = path.resolve(worktreePath, s);
      if (!abs.startsWith(expDir + path.sep) || !fs.existsSync(abs)) continue;
      if (/\.test\.(mjs|js|cjs)$/i.test(s)) jsTests.push(abs);
      else if (/(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/i.test(s)) pyTests.push(abs);
      else if (/(?:^|\/)(?:bench|run|eval)[^/]*\.(?:mjs|js|cjs)$/i.test(s)) jsScripts.push(abs);
      else if (/(?:^|\/)(?:bench|run|eval)[^/]*\.py$/i.test(s)) pyScripts.push(abs);
    }
    const useJsTests = jsTests.length > 0 ? jsTests : [];
    const usePyTests = pyTests.length > 0 ? pyTests : [];
    const useJsScripts = !useJsTests.length ? jsScripts.slice(0, 2) : [];
    const usePyScripts = !usePyTests.length ? pyScripts.slice(0, 2) : [];
    if (!useJsTests.length && !usePyTests.length && !useJsScripts.length && !usePyScripts.length) return null;

    const pyTimeoutMs = Math.max(90000, Number(timeoutMs || 90000));
    const startedAt = Date.now();
    const outputs = [];
    let allOk = true;
    const ranFiles = [];
    const augEnv = buildAugmentedEnv(process.env);
    delete augEnv.NODE_TEST_CONTEXT;
    if (cpuOnly) {
      augEnv.CUDA_VISIBLE_DEVICES = '';
      augEnv.OMP_NUM_THREADS = '4';
      augEnv.MKL_NUM_THREADS = '4';
      augEnv.OPENBLAS_NUM_THREADS = '4';
      augEnv.NUMEXPR_NUM_THREADS = '4';
    }

    if (useJsTests.length) {
      ranFiles.push(...useJsTests);
      try {
        const { stdout, stderr } = await execWithProcessGroupKill(process.execPath, ['--test', ...useJsTests], {
          cwd: worktreePath,
          env: { ...augEnv, ELECTRON_RUN_AS_NODE: '1' },
          timeout: Math.min(pyTimeoutMs, 60000),
          maxBuffer: 512 * 1024,
          signal,
        });
        outputs.push([stdout, stderr].filter(Boolean).join('\n').trim());
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        allOk = false;
        outputs.push([err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim());
      }
    }

    for (const jsFile of useJsScripts) {
      ranFiles.push(jsFile);
      try {
        const { stdout, stderr } = await execWithProcessGroupKill(process.execPath, [jsFile], {
          cwd: expDir,
          env: { ...augEnv, ELECTRON_RUN_AS_NODE: '1' },
          timeout: Math.min(pyTimeoutMs, 60000),
          maxBuffer: 512 * 1024,
          signal,
        });
        outputs.push([stdout, stderr].filter(Boolean).join('\n').trim());
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        allOk = false;
        outputs.push([err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim());
      }
    }

    if (usePyTests.length || usePyScripts.length) {
      const pyBin = resolvePythonExecutable(worktreePath, repoPath);
      const pyEnv = {
        ...augEnv,
        PYTHONPATH: [expDir, worktreePath, repoPath, augEnv.PYTHONPATH].filter(Boolean).join(path.delimiter),
      };
      const execPy = (args) =>
        execWithProcessGroupKill(pyBin, args, {
          cwd: expDir,
          env: pyEnv,
          timeout: pyTimeoutMs,
          maxBuffer: 1024 * 1024,
          signal,
        });

      if (usePyTests.length) {
        ranFiles.push(...usePyTests);
        const relPyTests = usePyTests.map((f) => path.relative(expDir, f));
        let needsPytestFallback = false;
        try {
          const { stdout, stderr } = await execPy(['-m', 'unittest', ...relPyTests]);
          const out = [stdout, stderr].filter(Boolean).join('\n').trim();
          if (/Ran 0 tests\b/i.test(out)) {
            needsPytestFallback = true;
          } else {
            outputs.push(out);
          }
        } catch (err) {
          if (err?.name === 'AbortError' || signal?.aborted) throw err;
          const combined = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim();
          const usesPytest = usePyTests.some((f) => {
            try {
              return /\bpytest\b/.test(fs.readFileSync(f, 'utf8'));
            } catch {
              return false;
            }
          });
          if (usesPytest || /pytest|fixture/i.test(combined)) {
            needsPytestFallback = true;
          } else {
            allOk = false;
            outputs.push(combined);
          }
        }
        if (needsPytestFallback) {
          try {
            const { stdout, stderr } = await execPy(['-m', 'pytest', '-q', ...relPyTests]);
            outputs.push([stdout, stderr].filter(Boolean).join('\n').trim());
          } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted) throw err;
            allOk = false;
            outputs.push([err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim());
          }
        }
      }

      for (const pyScript of usePyScripts) {
        ranFiles.push(pyScript);
        try {
          const { stdout, stderr } = await execPy([path.relative(expDir, pyScript)]);
          outputs.push([stdout, stderr].filter(Boolean).join('\n').trim());
        } catch (err) {
          if (err?.name === 'AbortError' || signal?.aborted) throw err;
          allOk = false;
          outputs.push([err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim());
        }
      }
    }

    return {
      ok: allOk,
      elapsedMs: Date.now() - startedAt,
      testFiles: ranFiles.map((f) => path.relative(worktreePath, f)),
      output: outputs.filter(Boolean).join('\n').trim().slice(0, 5500),
    };
  }

  async _getWorktreeChangedFiles(worktreePath, prevCommitSha = '') {
    const gitCtx = resolveWorktreeGitContext(worktreePath);
    if (!gitCtx.isGit) return [];
    try {
      const { stdout } = await execFileAsync('git', ['-C', gitCtx.gitRoot, 'status', '--porcelain', '-z'], {
        env: { ...process.env, LC_ALL: 'C' },
        timeout: 6000,
      });
      const parts = String(stdout || '').split('\0');
      const files = [];
      const subdirPrefix = gitCtx.relSubdir ? `${gitCtx.relSubdir}/` : '';
      const normalizeGitRel = (rawRel) => {
        const clean = String(rawRel || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
        if (!clean) return '';
        if (!subdirPrefix) return clean;
        if (clean.startsWith(subdirPrefix)) return clean.slice(subdirPrefix.length);
        return `../${clean}`;
      };
      for (let i = 0; i < parts.length; i += 1) {
        const entry = parts[i];
        if (!entry || entry.length < 4) continue;
        const status = entry.slice(0, 2);
        const rel = normalizeGitRel(entry.slice(3));
        if (rel) files.push(rel);
        if ((status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') && i + 1 < parts.length) {
          const origRel = normalizeGitRel(parts[++i]);
          if (origRel) files.push(origRel);
        }
      }
      const cleanPrevSha = String(prevCommitSha || '').trim();
      if (cleanPrevSha) {
        const { stdout: diffOut } = await execFileAsync(
          'git',
          ['-C', gitCtx.gitRoot, 'diff', '--name-only', '-z', `${cleanPrevSha}..HEAD`],
          { env: { ...process.env, LC_ALL: 'C' }, timeout: 6000 }
        ).catch(() => ({ stdout: '' }));
        for (const rawEntry of String(diffOut || '').split('\0')) {
          const rel = normalizeGitRel(rawEntry);
          if (rel) files.push(rel);
        }
      }
      return [...new Set(files)];
    } catch {
      return [];
    }
  }

  async _buildProjectContextBlock(lab) {
    const configStamp = crypto
      .createHash('sha1')
      .update(`${lab?.title || ''}\n${lab?.goal || ''}\n${lab?.criteria || ''}`)
      .digest('hex')
      .slice(0, 10);
    let proj = null;
    let kn = null;
    if (lab.projectId && this.knowledgeStore && this.officeStore) {
      try {
        proj = this.officeStore.getProject(lab.projectId);
        kn = await this.knowledgeStore.ensureProjectKnowledge({
          id: proj.id,
          path: proj.repoPath,
          name: proj.name,
        });
      } catch {
        kn = null;
      }
    }
    const cacheKey = `${lab?.id || ''}:${(lab?.userDirectives || []).length}:${configStamp}:${lab?.worktreePath || ''}:${lab?.repoPath || ''}`;
    if (lab?.id && this._ctxBlockCache?.has(cacheKey)) {
      return this._ctxBlockCache.get(cacheKey);
    }
    const parts = [
      `Название: ${lab.title}`,
      `Цель: ${lab.goal}`,
      lab.criteria ? `Критерии успеха: ${lab.criteria}` : '',
      `Контекст: ${lab.contextMode}${lab.projectName ? ` (${lab.projectName})` : ''}`,
      lab.repoPath && lab.repoPath !== lab.worktreePath ? `Исходный каталог проекта: ${lab.repoPath}` : '',
      lab.worktreePath ? `Каталог экспериментов: ${lab.worktreePath}` : '',
    ];
    if (lab.userDirectives?.length) {
      parts.push(
        'Вводные от пользователя:\n' + lab.userDirectives.map((d, i) => `${i + 1}. ${d.text}`).join('\n')
      );
    }
    if (proj?.isSelf) {
      parts.push(buildSelfDevHostContractsDigest());
    }
    if (kn) {
      const stack = (kn?.stack || []).slice(0, 6).map((s) => s.details || s.summary || s.file).join('; ');
      if (stack) parts.push(`Стек проекта: ${stack}`);
    }
    const docDirs = [lab.worktreePath, lab.repoPath].filter(Boolean);
    for (const dir of [...new Set(docDirs)]) {
      let foundDoc = false;
      for (const docFile of ['AGENTS.md', 'README.md']) {
        const docPath = path.join(dir, docFile);
        if (fs.existsSync(docPath)) {
          try {
            const raw = fs.readFileSync(docPath, 'utf8').trim().slice(0, 2400);
            if (raw) {
              parts.push(`Контекст ${docFile}:\n${raw}`);
              foundDoc = true;
              break;
            }
          } catch {
            // optional
          }
        }
      }
      if (foundDoc) break;
    }
    const result = parts.filter(Boolean).join('\n');
    if (lab?.id && this._ctxBlockCache) {
      if (this._ctxBlockCache.size > 40) this._ctxBlockCache.clear();
      this._ctxBlockCache.set(cacheKey, result);
    }
    return result;
  }

  async _buildProjectMemoryBlock(lab, maxChars = 2400, query = '') {
    if (!lab?.projectId || !this.knowledgeStore || !this.officeStore) return '';
    try {
      const proj = this.officeStore.getProject(lab.projectId);
      if (!proj) return '';
      const kn = await this.knowledgeStore.ensureProjectKnowledge({
        id: proj.id,
        path: proj.repoPath,
        name: proj.name,
      });
      if (!kn) return '';
      const memBlock = formatProjectMemoryForPrompt(kn, { maxChars, query });
      return memBlock ? `=== ПРОЕКТНАЯ ПАМЯТЬ ===\n${memBlock}` : '';
    } catch {
      return '';
    }
  }

  async _getCustomLabSpecialists(lab = null) {
    if (!this.talentPool || typeof this.talentPool.getState !== 'function') {
      return { webScouts: [], reviewers: [], baseRoles: {}, department: null, head: null };
    }
    try {
      const state = await this.talentPool.getState();
      if (this.departmentStore && typeof this.departmentStore.ensureInitialized === 'function') {
        this.departmentStore.ensureInitialized(state);
        const rawIds = Array.isArray(lab?.departmentIds) && lab.departmentIds.length
          ? lab.departmentIds
          : [lab?.departmentId || ''];
        const projRepoPath = lab?.repoPath || this._resolveLabProject(lab)?.repoPath || '';
        const projectProfile = projRepoPath ? loadProjectProfile(projRepoPath) : null;
        const resolved = typeof this.departmentStore.resolveDepartmentsRoster === 'function'
          ? this.departmentStore.resolveDepartmentsRoster(rawIds, state, projectProfile)
          : this.departmentStore.resolveDepartmentRoster(rawIds[0] || '', state, projectProfile);
        const baseRoles = {};
        for (const e of resolved.activeEmployees || []) {
          if (!e.isCustom && e.roleId) {
            baseRoles[e.roleId] = e;
          }
        }
        return {
          webScouts: resolved.webScouts || [],
          reviewers: (resolved.reviewers || []).slice(0, 10),
          baseRoles,
          department: resolved.department || null,
          departments: resolved.departments || (resolved.department ? [resolved.department] : []),
          head: resolved.head || null,
        };
      }

      const activeEmployees = state?.activeEmployees || [];
      const baseRoles = {};
      for (const e of activeEmployees) {
        if (!e.isCustom && e.roleId) {
          baseRoles[e.roleId] = e;
        }
      }
      const enabledCustom = activeEmployees.filter((e) => e.isCustom && e.enabled !== false);
      const isWebScoutRole = (e) =>
        e.roleId === 'webscout' || /webscout|web_research/i.test(String(e.roleId || ''));
      const webScouts = enabledCustom.filter(isWebScoutRole);
      const reviewers = enabledCustom.filter((e) => !isWebScoutRole(e)).slice(0, 6);
      return { webScouts, reviewers, baseRoles, department: null, head: null };
    } catch {
      return { webScouts: [], reviewers: [], baseRoles: {}, department: null, head: null };
    }
  }

  _formatWebScoutFindings(webRes) {
    const lines = [];
    if (webRes?.summary) lines.push(String(webRes.summary).trim());
    if (Array.isArray(webRes?.findings) && webRes.findings.length > 0) {
      lines.push(
        ...webRes.findings.map(
          (f) => `- **${f.title || 'Работа'}**: ${f.insight || ''}${f.url ? ` (${f.url})` : ''}`
        )
      );
    }
    return lines.filter(Boolean).join('\n').trim().slice(0, 3600);
  }

  async _runScientificWebScout(
    lab,
    { query = '', node = null, cycle = 1, stage = 'Научный поиск', signal = null, extraWebScout = null, maxWebSim = 0 } = {}
  ) {
    if (!lab?.webResearchEnabled || typeof this.webResearch?.research !== 'function') {
      return '';
    }
    const cleanQuery = String(query || '').trim().slice(0, 420);
    if (!cleanQuery) return '';
    const cfg = loadConfig();
    const scoutModel = deriveLabStepModel(cfg.teamModel, 'medium', this.agyClient?.modelsCache?.models);
    const isTechCodeLab = Boolean(
      lab.codeEnabled &&
        (isGpuLab(lab) ||
          /\b(?:cuda|triton|pytorch|torch|llm|bitnet|transformer|kernel|optimizer|training|neural|eval|benchmark)\b/i.test(
            `${lab.title || ''} ${lab.goal || ''}`
          ))
    );
    const useExtra = Boolean(
      !isTechCodeLab && extraWebScout && (!node || Number(node?.depth || 0) === 0 || Number(maxWebSim || 0) < 0.15)
    );
    if (useExtra && this.activeRuns.has(lab.id)) {
      this._setActiveAgentState(extraWebScout.roleId, extraWebScout.name, 'Ищет источники в сети…', lab.id);
    }
    const tasks = [
      this.webResearch
        .research({
          query: cleanQuery,
          projectName: lab.projectName || lab.title,
          model: scoutModel,
          effort: 'medium',
          mode: 'scientific',
          signal,
        })
        .catch((err) => {
          if (err?.name === 'AbortError') throw err;
          return null;
        }),
    ];
    if (useExtra) {
      const dnaHint = extraWebScout.dnaPrompt ? ` ${String(extraWebScout.dnaPrompt).slice(0, 120)}` : '';
      tasks.push(
        this.webResearch
          .research({
            query: `${cleanQuery} открытые API реестры кейсы инструменты данные${dnaHint}`.slice(0, 420),
            projectName: lab.projectName || lab.title,
            model: deriveLabStepModel(cfg.teamModel, 'low', this.agyClient?.modelsCache?.models),
            effort: 'low',
            mode: 'general',
            signal,
          })
          .catch((err) => {
            if (err?.name === 'AbortError') throw err;
            return null;
          })
      );
    }

    let sciRes;
    let extraRes;
    try {
      [sciRes, extraRes] = await Promise.all(tasks);
    } finally {
      if (useExtra && this.activeRuns.has(lab.id)) {
        this._clearActiveAgentState(extraWebScout.roleId, lab.id);
      }
    }
    const briefParts = [];

    const sciText = this._formatWebScoutFindings(sciRes);
    if (sciText) {
      const meta = formatLabModelMeta(sciRes?.model || cfg.teamModel, 'medium');
      const entry = this.store.appendFeed(lab.id, {
        cycle,
        nodeId: node?.id || null,
        nodeTitle: node?.title || lab.title,
        stage,
        role: 'scout',
        roleName: 'Научный разведчик',
        icon: '🌐',
        modelId: meta.modelId,
        modelLabel: meta.modelLabel,
        effort: meta.effort,
        kind: 'thought',
        text: sciText,
        durationMs: Number(sciRes?.metrics?.durationMs || 0),
        tokens: Number(sciRes?.metrics?.totalTokens || 0),
        cacheHitPct: Number(sciRes?.metrics?.cacheHitPct || 0),
      });
      if (entry) {
        this._emit('lab_feed', { labId: lab.id, entry, activeRun: this.getActiveRunStatus(lab.id) });
      }
      briefParts.push(`Данные научного веб-поиска:\n${sciText}`);
    }

    const extraText = this._formatWebScoutFindings(extraRes);
    if (useExtra && extraText) {
      const meta = formatLabModelMeta(extraRes?.model || cfg.teamModel, 'low');
      const entry = this.store.appendFeed(lab.id, {
        cycle,
        nodeId: node?.id || null,
        nodeTitle: node?.title || lab.title,
        stage: `${extraWebScout.name}: практический веб-поиск`,
        role: extraWebScout.roleId,
        roleName: extraWebScout.name,
        icon: extraWebScout.avatar || '🔎',
        modelId: meta.modelId,
        modelLabel: meta.modelLabel,
        effort: meta.effort,
        kind: 'thought',
        text: extraText,
        durationMs: Number(extraRes?.metrics?.durationMs || 0),
        tokens: Number(extraRes?.metrics?.totalTokens || 0),
        cacheHitPct: Number(extraRes?.metrics?.cacheHitPct || 0),
      });
      if (entry) {
        this._emit('lab_feed', { labId: lab.id, entry, activeRun: this.getActiveRunStatus(lab.id) });
      }
      briefParts.push(`${extraWebScout.name} (веб-разведка API/источников/кейсов):\n${extraText}`);
    }

    if (lab?.worktreePath && (sciRes || extraRes)) {
      const nextSources = await this._withWorktreeLock(lab.worktreePath, async () => {
        let cur = loadVerifiedSources(lab.worktreePath, lab.verifiedSources);
        if (sciRes) {
          cur = recordVerifiedSources(cur, {
            findings: sciRes.findings,
            text: sciText,
            nodeId: node?.id || '',
            title: node?.title || lab.title,
          });
        }
        if (extraRes) {
          cur = recordVerifiedSources(cur, {
            findings: extraRes.findings,
            text: extraText,
            nodeId: node?.id || '',
            title: node?.title || lab.title,
          });
        }
        saveVerifiedSources(lab.worktreePath, cur);
        return cur;
      }).catch(() => null);
      if (nextSources) {
        this.store.updateLab(lab.id, { verifiedSources: nextSources });
      }
    }

    return briefParts.length ? `\n${briefParts.join('\n\n')}`.slice(0, 6000) : '';
  }

  async _runSeedCycle(lab, signal, runCtx = null) {
    const cfg = loadConfig();
    const ctx = runCtx || this.activeRuns.get(lab.id) || null;
    if (ctx) {
      ctx.nodeId = 'n-root';
      ctx.nodeTitle = lab.title;
      ctx.phaseKey = 'seed';
      ctx.phaseStep = 1;
      ctx.phaseTotal = 2;
      ctx.stageLabel = '🧪 Виток 1: разведка и генерация стартовых гипотез';
      this._emitLiveState(ctx, 'stage');
    }
    const ctxBlock = await this._buildProjectContextBlock(lab);
    const seedProjectMemoryBlock = await this._buildProjectMemoryBlock(lab, 2000, `${lab.goal || ''} ${lab.criteria || ''}`.slice(0, 320));
    if (!lab.envProfile && lab.codeEnabled) {
      const envProfile = await collectLabEnvProfile(lab.worktreePath, lab.repoPath).catch(() => null);
      if (envProfile) {
        this.store.updateLab(lab.id, { envProfile });
        lab = this.store.getLab(lab.id);
      }
    }
    if ((!Array.isArray(lab.metricSchema) || !lab.metricSchema.length) && (lab.criteria || lab.goal)) {
      const metricSchema = deriveLabMetricSchema(lab.criteria, lab.goal);
      if (metricSchema.length) {
        this.store.updateLab(lab.id, { metricSchema });
        lab = this.store.getLab(lab.id);
      }
    }
    if (!lab.memory) {
      const memory = bootstrapLabMemory(lab);
      this.store.updateLab(lab.id, { memory });
      lab = this.store.getLab(lab.id);
    }
    const { webScouts, reviewers, baseRoles, department, head } = await this._getCustomLabSpecialists(lab);

    const webBrief = await this._runScientificWebScout(lab, {
      query: `${lab.goal} ${lab.criteria}`.trim().slice(0, 420),
      node: { id: 'n-root', title: lab.title },
      cycle: 1,
      stage: 'Научная веб-разведка перед посевом гипотез',
      signal,
      extraWebScout: webScouts[0] || null,
    });

    const seedCodeIndex =
      lab.codeEnabled && (lab.worktreePath || lab.repoPath)
        ? buildProjectCodeIndex(lab.worktreePath || lab.repoPath, {
            relDirs: ['src', 'lib'],
            maxChars: 1500,
            goalText: `${lab.goal || ''} ${lab.criteria || ''}`.trim(),
          })
        : '';
    let projectBarriers = [];
    let boardCards = [];
    try {
      const proj = this._resolveLabProject(lab);
      if (proj) {
        if (this.knowledgeStore?.ensureProjectKnowledge) {
          const kn = await this.knowledgeStore.ensureProjectKnowledge({ id: proj.id, path: proj.repoPath, name: proj.name }).catch(() => null);
          projectBarriers = Array.isArray(kn?.shelves?.barriers) ? kn.shelves.barriers.map((b) => b?.text || b).filter(Boolean) : [];
        }
        if (this.boardStore?.listCards) {
          boardCards = this.boardStore.listCards(proj) || [];
        }
      }
    } catch {
      // non-fatal
    }
    const seedBlacklist = buildIdeationBlacklist({
      deadNodes: (lab.nodes || []).filter((n) => n && n.status === 'dead'),
      labBarriers: lab.memory?.provenBarriers || [],
      projectBarriers,
      boardCards,
    });
    const deptBlock = department
      ? `Работающий отдел: ${department.icon || ''} ${department.name}${department.mission ? ` — ${department.mission}` : ''}${head?.directive ? `\nДиректива руководителя отдела: ${head.directive}` : ''}`
      : '';
    const sharedStatic = [
      'R&D Лаборатория Quorum. Все рассуждения опираются на проверяемые факты и замеры без заглядывания в будущее.',
      deptBlock,
      ctxBlock,
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 28000);
    const seedDynamicCtx = [seedCodeIndex, seedBlacklist?.text || '', webBrief].filter(Boolean).join('\n\n');
    const rootNode = { id: 'n-root', title: lab.title };

    const seedParticipants = [];
    if (baseRoles.architect?.enabled !== false) {
      seedParticipants.push({
        roleId: 'architect',
        name: baseRoles.architect?.name || 'Архитектор',
        alias: '@arch',
        avatar: baseRoles.architect?.avatar || '🏗️',
        specialty: 'Системная архитектура и алгоритмический дизайн',
        dnaPrompt: baseRoles.architect?.dnaPrompt || '',
        provider: baseRoles.architect?.provider || '',
        model: baseRoles.architect?.model || '',
      });
    }
    if (baseRoles.ux?.enabled !== false) {
      seedParticipants.push({
        roleId: 'ux',
        name: baseRoles.ux?.name || 'UX / Инженер',
        alias: '@ux',
        avatar: baseRoles.ux?.avatar || '🎨',
        specialty: 'Инженерные критерии, UX, риски и гибридные подходы',
        dnaPrompt: baseRoles.ux?.dnaPrompt || '',
        provider: baseRoles.ux?.provider || '',
        model: baseRoles.ux?.model || '',
      });
    }
    for (const emp of reviewers) {
      if (emp && emp.enabled !== false) seedParticipants.push(emp);
    }

    const seedGroups = groupReviewersForPanel(seedParticipants, (emp) => {
      const baseActor = this._resolveLabActorRunConfig(emp, cfg.teamModel, 'medium');
      const profile = resolvePhaseModelProfile('panel_review', {
        baseModel: baseActor.model,
        teamModel: cfg.teamModel,
        provider: baseActor.provider,
        availableModels: this.agyClient?.modelsCache?.models,
        deriveModelFn: deriveLabStepModel,
      });
      return { ...baseActor, model: profile.model, effort: profile.effort };
    });

    const seedTasks = seedGroups.map((grp) => {
      if (grp.members.length === 1) {
        const emp = grp.members[0];
        return {
          key: 'group',
          fn: () =>
            this._runAgentStep({
              lab,
              node: rootNode,
              cycle: 1,
              phaseKey: 'seed',
              phaseStep: 1,
              phaseTotal: 2,
              stage: `Мозговой штурм · ${emp.name}`,
              kind: 'thought',
              role: emp.roleId,
              roleName: emp.name,
              icon: emp.avatar || '🧩',
              provider: grp.provider,
              model: grp.model,
              effort: grp.effort || '',
              runArgs: {
                staticPrefix: sharedStatic,
                systemPrompt: `Ты — ${emp.name} (${emp.alias}). Специализация: ${emp.specialty || 'эксперт'}. ${emp.dnaPrompt || ''}`,
                prompt: [seedDynamicCtx, 'Предложи 2-3 конкретные, проверяемые, недублирующие гипотезы со своей позиции.'].filter(Boolean).join('\n\n'),
                signal,
                timeoutMs: 120000,
              },
            })
              .then((res) => [{ emp, text: String(res?.text || '').trim() }])
              .catch((e) => {
                if (e?.name === 'AbortError') throw e;
                return [{ emp, text: '' }];
              }),
        };
      }

      const membersDesc = grp.members
        .map((m) => `- roleId="${m.roleId}" (${m.name}, ${m.alias || '@' + m.roleId}): ${m.specialty || 'эксперт'}. ${m.dnaPrompt || ''}`)
        .join('\n');
      return {
        key: 'group',
        fn: () =>
          this._runAgentStep({
            lab,
            node: rootNode,
            cycle: 1,
            phaseKey: 'seed',
            phaseStep: 1,
            phaseTotal: 2,
            stage: `Мозговой штурм · Консилиум (${grp.members.length})`,
            kind: 'thought',
            role: 'panel',
            roleName: grp.members.map((m) => m.name).join(', '),
            icon: '🧩',
            provider: grp.provider,
            model: grp.model,
            effort: grp.effort || '',
            runArgs: {
              staticPrefix: sharedStatic,
              systemPrompt: 'Проведи стартовый R&D мозговой штурм: каждый участник предлагает по 2 конкретные, конкурирующие, экспериментально проверяемые гипотезы.',
              prompt: [
                seedDynamicCtx,
                `Участники консилиума:\n${membersDesc}`,
                'Верни строго JSON: { contributions: [{ roleId, hypotheses: [{ title, hypothesis }], keyRisks }] }.',
              ].filter(Boolean).join('\n\n'),
              jsonMode: true,
              jsonSchema: SEED_PANEL_JSON_SCHEMA,
              signal,
              timeoutMs: 150000,
            },
            formatFeedText: () => '',
          })
            .then((res) => {
              const p = res?.parsedJson || extractJsonPayload(res?.text) || {};
              const contribs = Array.isArray(p.contributions) ? p.contributions : [];
              const totalTok = Number(res?.metrics?.totalTokens || 0);
              const perTok = grp.members.length ? Math.round(totalTok / grp.members.length) : totalTok;
              const meta = formatLabModelMeta(res?.model || grp.model, res?.effort || 'medium');
              return grp.members.map((emp) => {
                const matched = contribs.find((c) => String(c?.roleId || '').trim() === emp.roleId);
                const hypLines = Array.isArray(matched?.hypotheses)
                  ? matched.hypotheses.map((h, i) => `${i + 1}. **${h.title}** — ${h.hypothesis}`)
                  : [];
                const text = hypLines.length
                  ? [...hypLines, matched.keyRisks ? `Риски: ${matched.keyRisks}` : ''].filter(Boolean).join('\n')
                  : String(res?.text || '').trim().slice(0, 1000);
                if (text && lab?.id) {
                  const entry = this.store.appendFeed(lab.id, {
                    cycle: 1,
                    nodeId: rootNode.id,
                    nodeTitle: rootNode.title,
                    stage: `Мозговой штурм · ${emp.name}`,
                    role: emp.roleId,
                    roleName: emp.name,
                    icon: emp.avatar || '🧩',
                    modelId: meta.modelId,
                    modelLabel: meta.modelLabel,
                    effort: meta.effort,
                    kind: 'thought',
                    summary: text.replace(/\s+/g, ' ').slice(0, 220),
                    text,
                    durationMs: Math.round(Number(res?.metrics?.durationMs || 0) / grp.members.length),
                    tokens: perTok,
                    cacheHitPct: Number(res?.metrics?.cacheHitPct || 0),
                  });
                  if (entry) this._emit('lab_feed', { labId: lab.id, entry, activeRun: this.getActiveRunStatus(lab.id) });
                }
                return { emp, text };
              });
            })
            .catch((e) => {
              if (e?.name === 'AbortError') throw e;
              return grp.members.map((emp) => ({ emp, text: '' }));
            }),
      };
    });

    const seedResults = await runWithConcurrency(seedTasks, 3, async (task) => task.fn());
    const allSeedContrib = seedResults.flat().filter((r) => r?.text);
    const archRes = allSeedContrib.find((r) => r.emp?.roleId === 'architect') || { text: '' };
    const uxRes = allSeedContrib.find((r) => r.emp?.roleId === 'ux') || { text: '' };
    const specialistSeedBrief = allSeedContrib
      .filter((r) => r.emp?.roleId !== 'architect' && r.emp?.roleId !== 'ux')
      .map((r) => `\n${r.emp.name} (${r.emp.alias || '@' + r.emp.roleId}):\n${r.text.slice(0, 1200)}`)
      .join('\n')
      .slice(0, 4200);

    const leadActorSeed = this._resolveLabActorRunConfig(baseRoles.lead, cfg.chairmanModel);
    const leadSeedKey = `${lab.id}::${leadActorSeed.provider}::${leadActorSeed.model}`;
    const leadRes = await this._runAgentStep({
      lab,
      node: rootNode,
      cycle: 1,
      phaseKey: 'seed',
      phaseStep: 2,
      phaseTotal: 2,
      stage: 'Сборка стартового дерева гипотез',
      kind: 'verdict',
      role: 'lead',
      roleName: baseRoles.lead?.name || 'Тимлид Neon',
      icon: baseRoles.lead?.avatar || '👑',
      provider: leadActorSeed.provider,
      model: leadActorSeed.model,
      runArgs: {
        staticPrefix: sharedStatic,
        systemPrompt: 'Как Тимлид Neon (научный руководитель Лаборатории), объедини идеи команды в 3-5 стартовых гипотез 1-го уровня и составь начальное Саммари.',
        prompt: [
          seedDynamicCtx,
          seedProjectMemoryBlock,
          archRes?.text ? `\nАрхитектор:\n${archRes.text.slice(0, 1800)}` : '',
          uxRes?.text ? `\nИнженер/UX:\n${uxRes.text.slice(0, 1800)}` : '',
          specialistSeedBrief,
          'Верни строго JSON по схеме: { hypotheses: [{ title, hypothesis, authorRole, priority }], executive, nextSuggestions }.',
        ]
          .filter(Boolean)
          .join('\n'),
        jsonMode: true,
        jsonSchema: SEED_JSON_SCHEMA,
        signal,
        timeoutMs: 300000,
      },
      formatFeedText: (res) => {
        const p = res?.parsedJson || extractJsonPayload(res?.text) || {};
        const items = Array.isArray(p.hypotheses) ? p.hypotheses : [];
        if (!items.length) return String(res?.text || '').trim();
        const lines = items.map((h, i) => `${i + 1}. **${h.title}** — ${h.hypothesis}`);
        return {
          summary: `Сформировано ${items.length} стартовых гипотез для проверки`,
          text: [p.executive || '', '', ...lines].filter(Boolean).join('\n'),
        };
      },
    });
    recordResumeSession(this._leadResumeMap, leadSeedKey, leadRes, null, { usedConvId: '' });

    let parsed = leadRes?.parsedJson || extractJsonPayload(leadRes?.text) || {};
    if ((!Array.isArray(parsed.hypotheses) || !parsed.hypotheses.length) && String(leadRes?.text || '').trim()) {
      try {
        const repairSeed = await this._runAgentStep({
          lab,
          node: rootNode,
          cycle: 1,
          phaseKey: 'seed',
          phaseStep: 2,
          phaseTotal: 2,
          stage: 'Восстановление JSON стартовых гипотез',
          kind: 'verdict',
          role: 'lead',
          roleName: baseRoles.lead?.name || 'Тимлид Neon',
          icon: baseRoles.lead?.avatar || '👑',
          provider: leadActorSeed.provider,
          model:
            leadActorSeed.provider === 'antigravity'
              ? deriveLabStepModel(cfg.teamModel, 'low', this.agyClient?.modelsCache?.models)
              : leadActorSeed.model,
          runArgs: {
            staticPrefix: 'Преобразуй ответ Тимлида в валидный JSON строго по схеме SEED.',
            prompt: `Исходный текст ответа:\n${String(leadRes.text).slice(0, 6000)}\n\nВерни строго JSON по схеме: { hypotheses: [{ title, hypothesis, authorRole, priority }], executive, nextSuggestions }.`,
            jsonMode: true,
            jsonSchema: SEED_JSON_SCHEMA,
            signal,
            timeoutMs: 90000,
          },
        });
        const repaired = repairSeed?.parsedJson || extractJsonPayload(repairSeed?.text);
        if (repaired && Array.isArray(repaired.hypotheses) && repaired.hypotheses.length) {
          parsed = repaired;
        }
      } catch (repairErr) {
        if (repairErr?.name === 'AbortError' || isFatalAuthOrGeoError(repairErr)) throw repairErr;
      }
    }
    const list =
      Array.isArray(parsed.hypotheses) && parsed.hypotheses.length > 0
        ? parsed.hypotheses.slice(0, 5)
        : [
            {
              title: 'Базовый проверенный подход',
              hypothesis: leadRes?.text?.slice(0, 500) || `Проработать прямое решение для: ${lab.goal}`,
              authorRole: 'architect',
              priority: 'high',
            },
          ];

    const reviewersByRole = Object.fromEntries((reviewers || []).map((e) => [e.roleId, e.name]));
    const seedDeadEnds = (seedBlacklist?.refs || []).map((r) => ({ title: r.text, deadReason: r.text }));
    const seedExisting = [...(this.store.getLab(lab.id).nodes || [])];
    const seedRejected = [];
    let seedAddedCount = 0;
    const pushSeedNode = (h) => {
      const added = this.store.addNode(lab.id, {
        parentIds: ['n-root'],
        title: h.title || 'Гипотеза',
        hypothesis: h.hypothesis || h.title,
        authorRole: h.authorRole || 'lead',
        authorName:
          reviewersByRole[h.authorRole] ||
          (h.authorRole === 'architect' ? 'Архитектор' : h.authorRole === 'ux' ? 'UX' : 'Тимлид Neon'),
        priority: h.priority === 'high' ? 'high' : 'normal',
        edgeKind: 'branch',
        targetFiles: Array.isArray(h.targetFiles) ? h.targetFiles : [],
      });
      seedExisting.push(added);
      seedAddedCount += 1;
    };
    for (const h of list) {
      if (this.store.getLab(lab.id).nodes.length >= Number(lab.maxNodes || 40)) break;
      if (seedExisting.length > 0) {
        const isSelfLab = Boolean(this._resolveLabProject(lab)?.isSelf || lab.contextMode === 'self');
        const filterRes = evaluateCalibratedFilter(
          {
            title: h.title,
            hypothesis: h.hypothesis || h.title,
            targetFiles: Array.isArray(h.targetFiles) ? h.targetFiles : [],
            checkCmd: String(h.checkCmd || ''),
          },
          { deadEnds: seedDeadEnds, existing: seedExisting, contextMode: lab.contextMode, isSelf: isSelfLab, isDev: false, minVerifiability: 0.3 }
        );
        if (!filterRes.pass) {
          seedRejected.push(`${h.title} (${filterRes.reason})`);
          continue;
        }
      }
      pushSeedNode(h);
    }
    if (seedAddedCount === 0 && list[0] && this.store.getLab(lab.id).nodes.length < Number(lab.maxNodes || 40)) {
      pushSeedNode(list[0]);
    }
    if (seedRejected.length) {
      this.store.appendFeed(lab.id, {
        cycle: 1,
        role: 'system',
        roleName: 'Фильтр гипотез',
        icon: '🧹',
        kind: 'thought',
        summary: `Отсеяны дубли на старте: ${seedRejected.length}`,
        text: `Фильтр отсеял повторяющиеся стартовые гипотезы: ${seedRejected.join('; ')}`,
      });
    }

    const nextCycle = Number(this.store.getLab(lab.id).completedCycles || 0) + 1;
    this.store.updateLab(lab.id, { completedCycles: nextCycle });
    const latest = this.store.getLab(lab.id);
    const summary = rebuildLabSummaryData(latest, {
      executive: parsed.executive || `Сформировано ${list.length} стартовых гипотез.`,
      nextSuggestions: parsed.nextSuggestions || [],
    });
    this.store.updateLab(lab.id, { summary });
  }

  async _syncSharedWorkspaceForNode(lab) {
    const wt = lab?.worktreePath ? String(lab.worktreePath) : '';
    if (!wt) {
      return {
        sharedIndexText: '',
        baselineRegistry: lab?.baselineRegistry || { version: 1, entries: {} },
        verifiedSources: lab?.verifiedSources || { version: 1, sources: [] },
      };
    }
    return this._withWorktreeLock(wt, async () => {
      ensureSharedHarnessDir(wt, lab);
      const baselineRegistry = loadBaselineRegistry(wt, lab.baselineRegistry);
      let verifiedSources = loadVerifiedSources(wt, lab.verifiedSources);
      if ((!verifiedSources.sources || verifiedSources.sources.length === 0) && (lab.goal || lab.criteria)) {
        const seeded = recordVerifiedSources(verifiedSources, {
          text: `${lab.goal || ''}\n${lab.criteria || ''}`,
          nodeId: 'n-root',
          title: lab.title || 'goal',
        });
        if (seeded.sources.length > 0) {
          verifiedSources = seeded;
          saveVerifiedSources(wt, verifiedSources);
        }
      }
      const sharedIndexText = readSharedIndexForPrompt(wt, 2600);
      return { sharedIndexText, baselineRegistry, verifiedSources };
    }).catch(() => ({
      sharedIndexText: '',
      baselineRegistry: lab?.baselineRegistry || { version: 1, entries: {} },
      verifiedSources: lab?.verifiedSources || { version: 1, sources: [] },
    }));
  }

  async _syncBaselineFromMetrics(lab, node, verifiedMetrics) {
    const raw = verifiedMetrics?.raw;
    if (!raw || typeof raw !== 'object') return;
    const wt = lab?.worktreePath ? String(lab.worktreePath) : '';
    const cacheHitFlag = Boolean(raw.baseline_cache_hit === true);
    let recordedNew = false;

    const baseCfg =
      raw.baseline_config && typeof raw.baseline_config === 'object'
        ? raw.baseline_config
        : null;
    let baseMetrics =
      raw.baseline_metrics && typeof raw.baseline_metrics === 'object'
        ? raw.baseline_metrics
        : raw.summary && typeof raw.summary === 'object'
          ? raw.summary.baseline || raw.summary.control || raw.summary.T6_base || null
          : null;
    if (!baseMetrics) {
      const flatBase = {};
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const m = String(k).match(/^(?:baseline|control|b0|t6(?:_mini)?_base)_(.+)$/i);
        if (m && m[1]) {
          flatBase[m[1]] = v;
        }
      }
      if (Object.keys(flatBase).length > 0) baseMetrics = flatBase;
    }

    if (baseCfg || baseMetrics) {
      const cfgPayload = {
        dataset: baseCfg?.dataset || lab.title || lab.projectName || 'default',
        steps: baseCfg?.steps || raw.steps || 0,
        seeds: baseCfg?.seeds || raw.seeds || [42, 137, 2025],
        gpuModel: baseCfg?.gpuModel || lab.envProfile?.gpuName || '',
        precision: baseCfg?.precision || 'fp16',
        baselineCodeHash: baseCfg?.baselineCodeHash || '',
      };
      const updated = wt
        ? await this._withWorktreeLock(wt, async () => {
            const curReg = loadBaselineRegistry(wt, lab.baselineRegistry);
            const existing = lookupBaselineEntry(curReg, cfgPayload);
            if (existing && !raw.recompute_baseline && !raw.baseline_recorded) {
              return { registry: curReg, cacheHit: true, existingMetrics: existing.metrics };
            }
            if (!baseMetrics) return null;
            const rec = recordBaselineEntry(curReg, {
              hash: String(baseCfg?.hash || raw.baseline_hash || '').trim(),
              config: cfgPayload,
              metrics: baseMetrics,
              nodeId: node.id,
              seedFiles: Array.isArray(raw.seed_files) ? raw.seed_files : [],
            });
            saveBaselineRegistry(wt, rec.registry);
            return { registry: rec.registry, cacheHit: false, recordedMetrics: baseMetrics };
          }).catch(() => null)
        : null;

      if (updated?.cacheHit) {
        if (!cacheHitFlag) {
          this.store.recordHealthStat?.(lab.id, { baselineCacheHitIncrement: 1 });
        }
        const freshLab = this.store.getLab(lab.id);
        if (!freshLab?.baselineMetrics && updated.existingMetrics) {
          this.store.updateLab(lab.id, { baselineMetrics: updated.existingMetrics });
        }
      } else if (updated?.registry) {
        recordedNew = true;
        const freshLab = this.store.getLab(lab.id);
        this.store.updateLab(lab.id, {
          baselineRegistry: updated.registry,
          ...(!freshLab?.baselineMetrics && updated.recordedMetrics ? { baselineMetrics: updated.recordedMetrics } : {}),
        });
      }
    } else if (!lab.baselineMetrics) {
      const curEntries = Object.values(lab?.baselineRegistry?.entries || {}).filter((e) => e?.metrics);
      if (curEntries.length > 0) {
        this.store.updateLab(lab.id, { baselineMetrics: curEntries[curEntries.length - 1].metrics });
      }
    }

    if (cacheHitFlag) {
      this.store.recordHealthStat?.(lab.id, { baselineCacheHitIncrement: 1 });
    } else if (!recordedNew && wt && baseMetrics && !lab.baselineMetrics) {
      this.store.updateLab(lab.id, { baselineMetrics: baseMetrics });
    }
  }

  _createWatchdogFactory(lab, cfg, expDir, isGpu, softTimeoutMs) {
    const hardMaxTimeoutMs = Math.max(softTimeoutMs, softTimeoutMs * 2);
    const hangWindowMs = Math.max(10000, Number(cfg?.labWatchdogHangMs || 300000));
    const gpuIdleThresholdPct = Math.max(0, Math.min(100, Number(cfg?.labWatchdogGpuIdlePct ?? 10)));
    return (onKill) =>
      createHeartbeatWatchdog({
        softTimeoutMs,
        hardMaxTimeoutMs,
        hangWindowMs,
        gpuIdleThresholdPct,
        isGpu,
        probeGpuFn: isGpu && typeof this.resourceScheduler?.probeGpu === 'function'
          ? () => this.resourceScheduler.probeGpu()
          : null,
        watchDir: expDir,
        onExtend: () => {
          this.store.recordHealthStat?.(lab.id, { watchdogExtensionIncrement: 1 });
        },
        onKill: (kind, reason) => {
          if (kind === 'hang_detected') {
            this.store.recordHealthStat?.(lab.id, { watchdogHangKillIncrement: 1 });
          }
          onKill(kind, reason);
        },
      });
  }

  async _runGpuFunnelScript({
    lab,
    node,
    cfg,
    ctx,
    curCycle,
    phaseTotal,
    expDir,
    entrypoint,
    pyBin,
    devTimeoutMs,
    devActor,
    sharedNodeStatic,
    baselineRegistry,
    extraEnv = null,
    signal,
  }) {
    const effectiveWorktreePath = lab.worktreePath;
    const isTwoStage = lab.computeProfile === 'gpu';
    const baseRunEnv = {
      ...buildAugmentedEnv(process.env),
      PYTHONPATH: [
        expDir,
        path.join(effectiveWorktreePath, '_shared'),
        effectiveWorktreePath,
        lab.repoPath,
        process.env.PYTHONPATH,
      ]
        .filter(Boolean)
        .join(path.delimiter),
      QUORUM_EXP_DIR: expDir,
      QUORUM_WORKTREE_DIR: effectiveWorktreePath,
      ...(extraEnv || {}),
    };
    delete baseRunEnv.NODE_TEST_CONTEXT;

    const bin = entrypoint.kind === 'python' ? pyBin : process.execPath;
    const runArgs = [entrypoint.file];
    const execPhase = (phaseName, seedsCsv, stepRatio, extraEnv = null) =>
      execWithHeartbeatWatchdog(bin, runArgs, {
        cwd: expDir,
        env: {
          ...baseRunEnv,
          ...(entrypoint.kind === 'node' ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          QUORUM_LAB_PHASE: phaseName,
          QUORUM_SEEDS: seedsCsv,
          QUORUM_STEP_BUDGET_RATIO: String(stepRatio),
          ...(extraEnv || {}),
        },
        signal,
        softTimeoutMs: devTimeoutMs,
        hardMaxTimeoutMs: Math.max(devTimeoutMs, devTimeoutMs * 2),
        hangWindowMs: Number(cfg?.labWatchdogHangMs || 300000),
        gpuIdleThresholdPct: Number(cfg?.labWatchdogGpuIdlePct ?? 10),
        isGpu: true,
        probeGpuFn: typeof this.resourceScheduler?.probeGpu === 'function'
          ? () => this.resourceScheduler.probeGpu()
          : null,
        scheduler: this.resourceScheduler,
        watchDir: expDir,
        onExtend: () => {
          this.store.recordHealthStat?.(lab.id, { watchdogExtensionIncrement: 1 });
        },
      });

    if (!isTwoStage) {
      if (ctx) {
        ctx.stageLabel = `🧪 Виток ${curCycle}/${lab.targetCycles} [GPU]: ${node.title}`;
        this._emitLiveState(ctx, 'stage');
      }
      const res = await execPhase('full_confirm', '42,137,2025', 1.0);
      if (res.killedKind === 'hang_detected') {
        this.store.recordHealthStat?.(lab.id, { watchdogHangKillIncrement: 1 });
      }
      mergeSeedCheckpointsIntoMetrics(expDir);
      return {
        report: [res.stdout, res.stderr, res.killedReason].filter(Boolean).join('\n').trim(),
        fastScreenCutoff: false,
        fastScreenResult: null,
        phaseBCompleted: Boolean(res.ok),
      };
    }

    // Фаза A: Fast Screen (1 сид, укороченный бюджет шагов)
    if (ctx) {
      ctx.phaseKey = 'gpu_fast_screen';
      ctx.stageLabel = `⚡ Фаза A (Fast Screen, 1 seed): ${node.title}`;
      ctx.lastDetail = `Быстрый скрининг (budget=${Math.round(Number(cfg?.labPhaseAStepRatio || 0.35) * 100)}%)…`;
      this._emitLiveState(ctx, 'stage');
    }
    let resA = await execPhase('fast_screen', '42', Number(cfg?.labPhaseAStepRatio || 0.35));
    if (resA.killedKind === 'hang_detected') {
      this.store.recordHealthStat?.(lab.id, { watchdogHangKillIncrement: 1 });
    }
    let outA = [resA.stdout, resA.stderr, resA.killedReason].filter(Boolean).join('\n').trim();
    const repairNotes = [];
    if (!resA.ok && isTechnicalSalvageError(outA) && !signal?.aborted) {
      try {
        const repairModel =
          devActor.provider === 'antigravity'
            ? deriveLabStepModel(devActor.model, 'medium', this.agyClient?.modelsCache?.models)
            : devActor.model;
        await this._runAgentStep({
          lab,
          node,
          cycle: curCycle,
          phaseKey: 'dev',
          phaseStep: 1,
          phaseTotal,
          stage: `Self-Repair скрипта Фазы A: ${node.title}`,
          kind: 'experiment',
          role: 'developer',
          roleName: 'Разработчик',
          icon: '🔧',
          provider: devActor.provider,
          model: repairModel,
          effort: 'medium',
          runArgs: {
            allowTools: true,
            workspaceDir: effectiveWorktreePath,
            staticPrefix: sharedNodeStatic,
            ...(extraEnv ? { envOverrides: extraEnv } : {}),
            prompt: `Исправь только техническую ошибку запуска/импорта/типа/синтаксиса в ${expDir} (${entrypoint.relPath}):\nХвост traceback:\n${outA.slice(-3000)}`,
            signal,
            timeoutMs: 120000,
          },
        });
        resA = await execPhase('fast_screen', '42', Number(cfg?.labPhaseAStepRatio || 0.35));
        outA = [resA.stdout, resA.stderr, resA.killedReason].filter(Boolean).join('\n').trim();
        repairNotes.push(`Self-Repair: ${resA.ok ? 'PASS' : `exit=${resA.exitCode}`}`);
      } catch (repairErr) {
        if (repairErr?.name === 'AbortError' || isFatalAuthOrGeoError(repairErr)) throw repairErr;
        repairNotes.push(`Self-Repair failed: ${repairErr?.message || repairErr}`);
      }
    }
    if (repairNotes.length) {
      outA = `${repairNotes.join('\n')}\n${outA}`.trim();
    }

    const phaseAStepRatio = Number(cfg?.labPhaseAStepRatio || 0.35);
    mergeSeedCheckpointsIntoMetrics(expDir);
    const phaseAMetrics = extractVerifiedNodeMetrics(expDir, outA, lab.metricSchema, lab.baselineMetrics);
    const fastScreenResult = evaluateFastScreenGate(phaseAMetrics, {
      baselineMetrics: lab.baselineMetrics,
      baselineRegistry,
      metricSchema: lab.metricSchema,
      exitCode: resA.exitCode,
      execLog: outA,
      elapsedMs: resA.elapsedMs,
      stepBudgetRatio: phaseAStepRatio,
      baselineMatchedStep: Boolean(
        phaseAMetrics?.raw?.baseline_matched_step ||
          (Array.isArray(phaseAMetrics?.branchSummary) && phaseAMetrics.branchSummary.length >= 2)
      ),
      maxDegradationPct: Number(cfg?.labFastScreenMaxDegradationPct || 3.0),
    });

    if (!fastScreenResult.passed) {
      this.store.recordHealthStat?.(lab.id, { phaseAEarlyCutoffIncrement: 1 });
      const cutEntry = this.store.appendFeed(lab.id, {
        cycle: curCycle,
        nodeId: node.id,
        nodeTitle: node.title,
        stage: `✂️ Фаза A (Fast Screen) отклонила ветку: ${node.title}`,
        role: 'system',
        roleName: 'Воронка Фаза A',
        icon: '✂️',
        kind: 'experiment',
        summary: fastScreenResult.reason,
        text: [fastScreenResult.reason, outA.slice(0, 2400)].filter(Boolean).join('\n\n'),
      });
      if (cutEntry) {
        this._emit('lab_feed', { labId: lab.id, entry: cutEntry, activeRun: this.getActiveRunStatus(lab.id) });
      }
      return {
        report: `=== ФАЗА A (FAST SCREEN) — РАННЯЯ ОТСЕЧКА ===\n${fastScreenResult.reason}\n\n${outA}`,
        fastScreenCutoff: true,
        fastScreenResult,
        phaseBCompleted: false,
      };
    }

    // Фаза B: Full Confirm (3 сида, полный горизонт)
    this.store.recordHealthStat?.(lab.id, { phaseBConfirmIncrement: 1 });
    if (ctx) {
      ctx.phaseKey = 'gpu_full_confirm';
      ctx.stageLabel = `🔬 Фаза B (Full Confirm, 3 seeds): ${node.title}`;
      ctx.lastDetail = 'Фаза A пройдена — полный прогон 3 сидов (42, 137, 2025)…';
      this._emitLiveState(ctx, 'stage');
    }
    const targetSeeds = [42, 137, 2025];
    const seedCkpts = loadSeedCheckpoints(expDir);
    const doneFullSeeds = new Set(
      (seedCkpts.files || [])
        .map((f) => {
          try {
            const d = JSON.parse(fs.readFileSync(path.join(expDir, f), 'utf8'));
            return d && d.phase === 'full_confirm' ? Number(d.seed) : null;
          } catch {
            return null;
          }
        })
        .filter((s) => Number.isFinite(s))
    );
    const remainingSeeds = targetSeeds.filter((s) => !doneFullSeeds.has(s));
    const resB = remainingSeeds.length > 0
      ? await execPhase('full_confirm', remainingSeeds.join(','), 1.0)
      : { ok: true, exitCode: 0, stdout: `Все 3 full_confirm сида уже на диске: ${targetSeeds.join(',')}`, stderr: '', killedReason: '' };
    if (resB.killedKind === 'hang_detected') {
      this.store.recordHealthStat?.(lab.id, { watchdogHangKillIncrement: 1 });
    }
    const outB = [resB.stdout, resB.stderr, resB.killedReason].filter(Boolean).join('\n').trim();
    mergeSeedCheckpointsIntoMetrics(expDir);
    return {
      report: [
        `=== ФАЗА A (FAST SCREEN): PASS ===\n${fastScreenResult.reason}`,
        `=== ФАЗА B (FULL CONFIRM): ${resB.ok ? 'PASS' : `FAIL (exit=${resB.exitCode})`} ===\n${outB}`,
      ].join('\n\n'),
      fastScreenCutoff: false,
      fastScreenResult,
      phaseBCompleted: Boolean(resB.ok),
    };
  }

  async _runDevAgentPhase({
    lab,
    node,
    cfg,
    curCycle,
    phaseTotal,
    phaseKey,
    stage,
    expDir,
    devPrompt,
    sharedNodeStatic,
    baseRoles,
    devActor,
    devModel,
    devTimeoutMs,
    devStallTimeoutMs,
    salvageTimeoutMs,
    cpuOnly,
    envOverrides,
    enableSoftCap = true,
    useWatchdog = false,
    isGpu = false,
    signal,
  }) {
    const effectiveWorktreePath = lab.worktreePath;
    const devAbortController = new AbortController();
    const onOuterAbort = () => devAbortController.abort();
    if (signal) {
      if (signal.aborted) devAbortController.abort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    let softCapped = false;
    let devToolCalls = 0;
    let hasRunTestCmd = false;
    let testFileFirstSeenAtCall = null;
    const devSoftCapMax = Math.max(2, Number(lab?.devSoftCapMax || this._devSoftCapMaxRuns || 35));
    const devGraceRuns = devSoftCapMax >= 50 ? 16 : devSoftCapMax >= 10 ? 8 : 1;
    let reviewTier = 'full';
    let report = '';
    let failed = false;

    try {
      const devRes = await this._runAgentStep({
        lab,
        node,
        cycle: curCycle,
        phaseKey,
        phaseStep: 1,
        phaseTotal,
        stage,
        kind: 'experiment',
        role: 'developer',
        roleName: baseRoles.executor?.name || 'Разработчик',
        icon: baseRoles.executor?.avatar || '💻',
        provider: devActor.provider,
        model: devModel,
        effort: devActor.effort || '',
        runArgs: {
          allowTools: true,
          workspaceDir: effectiveWorktreePath,
          staticPrefix: sharedNodeStatic,
          prompt: devPrompt,
          signal: devAbortController.signal,
          timeoutMs: devTimeoutMs,
          stallTimeoutMs: devStallTimeoutMs,
          ...(envOverrides ? { envOverrides } : {}),
          ...(useWatchdog ? { heartbeatWatchdog: this._createWatchdogFactory(lab, cfg, expDir, isGpu, devTimeoutMs) } : {}),
          ...(enableSoftCap
            ? {
                onEvent: (desc) => {
                  if (!isLabShellCommandEvent(desc)) return;
                  devToolCalls += 1;
                  if (/\b(?:test|unittest|pytest|node\s+--test)\b/i.test(String(desc?.text || ''))) {
                    hasRunTestCmd = true;
                  }
                  if (softCapped) return;
                  const curFiles = this._listNodeExperimentFiles(effectiveWorktreePath, node.id);
                  const hasTestFile = curFiles.some((f) => isLabTestFile(f));
                  const effectiveHasProgress = hasTestFile && (hasRunTestCmd || devToolCalls >= 2);
                  if (effectiveHasProgress && testFileFirstSeenAtCall === null) {
                    testFileFirstSeenAtCall = devToolCalls;
                  }
                  if (devToolCalls < devSoftCapMax) return;
                  const graceElapsed = effectiveHasProgress && testFileFirstSeenAtCall !== null
                    ? devToolCalls - testFileFirstSeenAtCall >= devGraceRuns
                    : false;
                  if (graceElapsed || devToolCalls >= devSoftCapMax * 2) {
                    softCapped = true;
                    devAbortController.abort();
                  }
                },
              }
            : {}),
        },
      });
      report = String(devRes?.text || '').trim();
    } catch (err) {
      if (err?.name === 'AbortError' && (!softCapped || signal?.aborted)) throw err;
      if (isFatalAuthOrGeoError(err)) throw err;
      failed = true;
      if (softCapped || /таймаут|ETIMEDOUT|timeout|watchdog|завис/i.test(String(err?.message || ''))) {
        this.store.recordHealthStat?.(lab.id, { devTimeoutIncrement: 1 });
      }
      const partialFiles = this._listNodeExperimentFiles(effectiveWorktreePath, node.id);
      let salvage = partialFiles.length
        ? await this._salvageNodeExperimentTests(effectiveWorktreePath, node.id, partialFiles, lab.repoPath, {
            cpuOnly,
            signal,
            timeoutMs: salvageTimeoutMs,
          })
        : null;
      if (salvage && !salvage.ok && isTechnicalSalvageError(salvage.output) && !signal?.aborted) {
        try {
          const repairModel =
            devActor.provider === 'antigravity'
              ? deriveLabStepModel(devActor.model, 'medium', this.agyClient?.modelsCache?.models)
              : devActor.model;
          await this._runAgentStep({
            lab,
            node,
            cycle: curCycle,
            phaseKey: 'dev',
            phaseStep: 1,
            phaseTotal,
            stage: `Self-Repair после ошибки запуска: ${node.title}`,
            kind: 'experiment',
            role: 'developer',
            roleName: baseRoles.executor?.name || 'Разработчик',
            icon: '🔧',
            provider: devActor.provider,
            model: repairModel,
            effort: 'medium',
            runArgs: {
              allowTools: true,
              workspaceDir: effectiveWorktreePath,
              staticPrefix: sharedNodeStatic,
              prompt: [
                `Исправь только техническую ошибку запуска/импорта/типа/синтаксиса в ${expDir} (НЕ переписывай алгоритм с нуля и НЕ подгоняй метрики в assert):`,
                `Файлы: ${this._listNodeExperimentFiles(effectiveWorktreePath, node.id).join(', ')}`,
                `Хвост traceback:\n${String(salvage.output).slice(-3000)}`,
              ].join('\n\n'),
              signal,
              timeoutMs: 120000,
              ...(envOverrides ? { envOverrides } : {}),
            },
          });
          const repairedFiles = this._listNodeExperimentFiles(effectiveWorktreePath, node.id);
          const retrySalvage = await this._salvageNodeExperimentTests(
            effectiveWorktreePath,
            node.id,
            repairedFiles,
            lab.repoPath,
            { cpuOnly, signal, timeoutMs: salvageTimeoutMs }
          );
          if (retrySalvage) salvage = retrySalvage;
        } catch (repairErr) {
          if (repairErr?.name === 'AbortError' || isFatalAuthOrGeoError(repairErr)) throw repairErr;
          salvage = {
            ...(salvage || {}),
            output: `${salvage?.output || ''}\n[Self-Repair error]: ${repairErr?.message || repairErr}`.trim(),
          };
        }
      }
      mergeSeedCheckpointsIntoMetrics(expDir);
      const salvageVerified = extractVerifiedNodeMetrics(expDir, salvage?.output || '', lab.metricSchema, lab.baselineMetrics);
      const salvageMetricsSummary = salvageVerified?.verified ? formatVerifiedMetricsBlock(salvageVerified) : '';
      const devFailTier = salvageVerified?.verified ? 'has_metrics' : classifyDevFailureForReview(partialFiles, salvage);
      reviewTier = devFailTier !== 'has_metrics' ? devFailTier : 'full';
      if (salvage) {
        this.store.recordHealthStat?.(
          lab.id,
          salvage.ok ? { salvagePassIncrement: 1 } : { salvageFailIncrement: 1 }
        );
      }
      const salvageBlock = [
        salvage
          ? [
              `=== АВТО-ПРОВЕРКА ФАЙЛОВ НА ДИСКЕ ПОСЛЕ ТАЙМАУТА АГЕНТА ===`,
              `Статус: ${salvage.ok ? 'PASS' : 'FAIL'} (${salvage.elapsedMs} ms)`,
              `Файлы тестов: ${salvage.testFiles.join(', ')}`,
              salvage.output ? `Вывод:\n${salvage.output}` : '',
            ]
              .filter(Boolean)
              .join('\n')
          : '',
        salvageMetricsSummary ? `=== СОХРАНЁННЫЕ МЕТРИКИ НА ДИСКЕ ===\n${salvageMetricsSummary}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      const rawReason = softCapped
        ? `превышен внутренний лимит шагов команд (${devToolCalls}/${devSoftCapMax})`
        : (err?.message || String(err));
      const headerLine =
        salvage?.ok === true || salvageVerified?.verified
          ? `✅ Данные эксперимента сохранены на диск${salvage?.ok === true ? ` и авто-проверка тестов ПРОЙДЕНА (PASS за ${salvage.elapsedMs}ms)` : ''}. Агент ${softCapped ? 'остановлен по лимиту шагов команд' : 'превысил лимит времени'} (${rawReason}). Судите строго по сохранённому коду и реальным замерам ниже:`
          : `⚠️ Разработка завершилась ${softCapped ? 'по лимиту шагов команд' : 'с ошибкой/таймаутом'}: ${rawReason}`;
      report = [
        headerLine,
        partialFiles.length ? `Сохранены/найдены файлы на диске: ${partialFiles.join(', ')}` : '',
        salvageBlock,
      ]
        .filter(Boolean)
        .join('\n\n');
      if (partialFiles.length > 0) {
        this.store.updateNode(lab.id, node.id, { files: partialFiles, execLog: report });
      }
      if (salvage) {
        const entry = this.store.appendFeed(lab.id, {
          cycle: curCycle,
          nodeId: node.id,
          nodeTitle: node.title,
          stage: `Авто-проверка тестов на диске (${salvage.ok ? 'PASS' : 'FAIL'}, ${salvage.elapsedMs}ms)`,
          role: 'system',
          roleName: 'Авто-проверка тестов',
          icon: '🧪',
          kind: 'experiment',
          summary: `${salvage.ok ? '✅ Тесты на диске прошли' : '❌ Тесты на диске упали'} за ${salvage.elapsedMs}ms`,
          text: salvageBlock,
        });
        if (entry) {
          this._emit('lab_feed', { labId: lab.id, entry, activeRun: this.getActiveRunStatus(lab.id) });
        }
      }
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onOuterAbort);
      }
    }

    return { report, reviewTier, failed, softCapped };
  }

  async _runNodeCycle(lab, node, signal, runCtx = null) {
    const cfg = loadConfig();
    const ctx = runCtx || this.activeRuns.get(lab.id) || null;
    const curCycle = Number(lab.completedCycles || 0) + 1;
    const phaseTotal = lab.codeEnabled ? 3 : 2;
    if (ctx) {
      if (!(ctx.activeNodeIds instanceof Set)) ctx.activeNodeIds = new Set();
      ctx.activeNodeIds.add(node.id);
      ctx.nodeTitle = node.title;
      ctx.phaseKey = lab.codeEnabled ? 'dev' : 'qa';
      ctx.phaseStep = 1;
      ctx.phaseTotal = phaseTotal;
      ctx.stageLabel = `🧪 Виток ${curCycle}/${lab.targetCycles}: ${node.title}`;
    }
    this.store.updateNode(lab.id, node.id, { status: 'running' });
    this._syncActiveNodeIds(lab.id, ctx, node.id);
    this._emit('lab_node_updated', { lab: this.store.getLab(lab.id), nodeId: node.id });
    this._emitLiveState(ctx, 'stage');

    try {
      return await this._runNodeCycleInner(lab, node, signal, { cfg, ctx, curCycle, phaseTotal });
    } finally {
      if (ctx?.activeNodeIds) {
        ctx.activeNodeIds.delete(node.id);
        this._syncActiveNodeIds(lab.id, ctx);
      } else {
        try {
          this.store.updateLab(lab.id, { activeNodeId: null });
        } catch {
          // ignore
        }
      }
    }
  }

  async _runNodeCycleInner(lab, node, signal, { cfg, ctx, curCycle, phaseTotal }) {
    const nodeCycleStartedAt = Date.now();
    let gpuComputeMs = 0;
    let gpuQueueWaitMs = 0;

    const ctxBlock = await this._buildProjectContextBlock(lab);
    if (!lab.envProfile && lab.codeEnabled) {
      const envProfile = await collectLabEnvProfile(lab.worktreePath, lab.repoPath).catch(() => null);
      if (envProfile) {
        this.store.updateLab(lab.id, { envProfile });
        lab = this.store.getLab(lab.id);
      }
    }
    if ((!Array.isArray(lab.metricSchema) || !lab.metricSchema.length) && (lab.criteria || lab.goal)) {
      const metricSchema = deriveLabMetricSchema(lab.criteria, lab.goal);
      if (metricSchema.length) {
        this.store.updateLab(lab.id, { metricSchema });
        lab = this.store.getLab(lab.id);
      }
    }
    if (!lab.memory) {
      const memory = bootstrapLabMemory(lab);
      this.store.updateLab(lab.id, { memory });
      lab = this.store.getLab(lab.id);
    }
    const { sharedIndexText, baselineRegistry, verifiedSources } = await this._syncSharedWorkspaceForNode(lab);
    const projectMemoryBlock = await this._buildProjectMemoryBlock(lab, 2400, `${node.title || ''} ${node.hypothesis || ''}`.slice(0, 320));
    const canonicalBaselineKey = resolveCanonicalBaselineKey(lab, baselineRegistry);
    const baselineRegistryBlock = formatBaselineRegistryForPrompt(baselineRegistry, 1400, {
      canonicalKey: canonicalBaselineKey,
    });
    const envProfileLine = formatEnvProfileForPrompt(lab.envProfile);
    const labMemoryBlock = formatLabMemoryForPrompt(lab.memory);
    const lineage = compactLabLineage(getLabLineage(lab, node.id), 2400);
    const cpuOnly = requiresCpuOnlyExecution(lab);
    const deadEnds = (lab.nodes || [])
      .filter((n) => n.status === 'dead')
      .slice(-8)
      .map((n) => `- ${n.title}: ${String(n.deadReason || n.verdict || 'отклонено').slice(0, 140)}`)
      .join('\n');
    const otherPromising = (lab.nodes || [])
      .filter((n) => n.id !== node.id && (n.status === 'promising' || n.status === 'winner'))
      .sort((a, b) => Number(b.status === 'winner') - Number(a.status === 'winner'))
      .slice(0, 8)
      .map((n) => {
        const met = normalizeLabMetrics(n.metrics).slice(0, 2).map((m) => `${m.label}:${m.value}`).join(', ');
        return `${n.id} ("${n.title}"${met ? ` [${met}]` : ''})`;
      })
      .join(', ');

    const { webScouts, reviewers, baseRoles, department, head } = await this._getCustomLabSpecialists(lab);
    const deptBlock = department
      ? `Работающий отдел: ${department.icon || ''} ${department.name}${department.mission ? ` — ${department.mission}` : ''}${head?.directive ? `\nДиректива руководителя отдела: ${head.directive}` : ''}`
      : '';
    const sharedNodeStatic = [
      'R&D Лаборатория Quorum. Все рассуждения опираются на проверяемые факты и замеры без заглядывания в будущее.',
      envProfileLine,
      deptBlock,
      ctxBlock,
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 28000);
    const parentIds = Array.isArray(node.parentIds) ? node.parentIds : [];
    const parentNodes = parentIds.map((pid) => (lab.nodes || []).find((n) => n.id === pid)).filter(Boolean);
    const incomingEdges = (lab.edges || []).filter((e) => e.to === node.id);
    const isDeepenNode = node.edgeKind === 'deepen' || incomingEdges.some((e) => e.kind === 'deepen');
    const isHybridNode =
      node.edgeKind === 'hybrid' || parentIds.length > 1 || incomingEdges.some((e) => e.kind === 'hybrid');
    const nodeQuery = `${node.title}: ${String(node.hypothesis || '').slice(0, 220)}`;
    const nodeTokens = tokenizeHypothesis(nodeQuery);
    let maxWebSim = 0;
    let bestWebNode = null;
    for (const prev of lab.nodes || []) {
      if (!prev || prev.id === node.id || !prev.webBrief) continue;
      const sim = jaccardSimilarity(nodeTokens, tokenizeHypothesis(`${prev.title}: ${prev.hypothesis || ''}`));
      if (sim > maxWebSim) {
        maxWebSim = sim;
        bestWebNode = prev;
      }
    }
    const webSkipDecision = shouldSkipWebScoutForNode(node, {
      lab,
      verifiedSources,
      parentNodes,
      maxWebSim,
      isDeepenNode,
    });
    const shouldRunWebScout = Boolean(lab?.webResearchEnabled) && !webSkipDecision.skip;
    let nodeWebBrief = shouldRunWebScout
      ? await this._runScientificWebScout(lab, {
          query: nodeQuery,
          node,
          cycle: curCycle,
          stage: `Научная веб-разведка для ветки: ${node.title}`,
          signal,
          extraWebScout: webScouts[0] || null,
          maxWebSim,
        })
      : '';
    if (nodeWebBrief) {
      this.store.updateNode(lab.id, node.id, { webBrief: nodeWebBrief });
    } else {
      if (lab?.webResearchEnabled && webSkipDecision.skip && webSkipDecision.reason !== 'web_disabled') {
        this.store.recordHealthStat?.(lab.id, { webScoutSkippedIncrement: 1 });
      }
      const inheritedBriefs = [];
      if (webSkipDecision.formattedBrief) {
        inheritedBriefs.push(webSkipDecision.formattedBrief);
      }
      for (const p of parentNodes) {
        if (p?.webBrief) inheritedBriefs.push(String(p.webBrief).slice(0, 900));
      }
      if (!inheritedBriefs.length && bestWebNode?.webBrief) {
        inheritedBriefs.push(String(bestWebNode.webBrief).slice(0, 1600));
      }
      if (inheritedBriefs.length) {
        nodeWebBrief = inheritedBriefs.join('\n\n').slice(0, 1800);
      }
    }

    const rawSharedIndex = dedupSharedIndex(sharedIndexText, {
      hasBaselineBlock: Boolean(baselineRegistryBlock),
      hasLabMemory: Boolean(labMemoryBlock),
    });
    const dedupedCtx = dedupPromptBlocks({
      baselineRegistryBlock,
      sharedIndexText: rawSharedIndex,
      lineage,
      labMemoryBlock,
      projectMemoryBlock,
    });
    const devSharedIndexText = dedupedCtx.sharedIndexText;
    const devLineage = dedupedCtx.lineage || lineage;
    const devLabMemoryBlock = dedupedCtx.labMemoryBlock;
    const devProjectMemoryBlock = dedupedCtx.projectMemoryBlock;

    let devReport = '';
    let changedFiles = [];
    let reviewTier = 'full';
    let fastScreenCutoff = false;
    let fastScreenResult = null;
    let phaseBCompleted = false;
    const effectiveWorktreePath = lab.worktreePath;
    let prevCommitSha = '';
    const isGpuPipelineNode = !cpuOnly && isGpuLab(lab);

    if (lab.codeEnabled && effectiveWorktreePath) {
        if (lab.contextMode === 'self') {
          try {
            const headRes = await execFileAsync('git', ['-C', effectiveWorktreePath, 'rev-parse', 'HEAD'], { timeout: 4000 });
            prevCommitSha = String(headRes?.stdout || '').trim();
          } catch {
            prevCommitSha = '';
          }
        }
        const expDir = resolveLabExperimentDir(effectiveWorktreePath, node.id);
        await fsp.mkdir(expDir, { recursive: true });
        const existingExpFiles = this._listNodeExperimentFiles(effectiveWorktreePath, node.id);
        const parentFilesBlocks = parentNodes
          .map((p) => {
            const fl = Array.isArray(p?.files) ? p.files.slice(0, 6) : [];
            return fl.length ? `Файлы родительской ветки "${p.title}" (${p.id}): ${fl.join(', ')}` : '';
          })
          .filter(Boolean);
        const hybridParentsContext =
          parentNodes.length > 1
            ? parentNodes
                .map((p) => {
                  const met = normalizeLabMetrics(p.metrics).slice(0, 3).map((m) => `${m.label}: ${m.value}`).join(', ');
                  return `- [${p.id}] ${p.title}: ${String(p.verdict || p.hypothesis || '').slice(0, 220)}${met ? ` (${met})` : ''}`;
                })
                .join('\n')
            : '';
        const pyBin = resolvePythonExecutable(effectiveWorktreePath, lab.repoPath);
        const { isHeavyHardwareLab, devTimeoutMs, devStallTimeoutMs, salvageTimeoutMs } = resolveLabDevTimeouts(lab, cfg, { cpuOnly });
        const devTimeoutMins = Math.max(1, Math.round(devTimeoutMs / 60000));
        const turingCheck = checkTorchCompileSafety('', { arch: lab.envProfile?.gpuName || '' });
        const turingSafetyHint =
          isGpuPipelineNode && turingCheck.isTuring
            ? 'GPU TURING CC 7.5: не используй torch.compile(..., mode="max-autotune"/"max_autotune_gemm"), предпочитай fp16 вместо bf16, выноси прогрев Triton за окно замера и проверяй префикс _orig_mod.'
            : '';
        const devPrompt = [
          `Проведи практический эксперимент / напиши и запусти мини-прототип или бенчмарк для гипотезы "${node.title}".`,
          `Создавай файлы гипотезы строго в подкаталоге: ${expDir} (переиспользуемый каркас и baseline-кэш находятся в _shared/).`,
          'ГРАНИЦА R&D: НЕ редактируй боевые файлы проекта за пределами experiments/<nodeId> и _shared/ — перенос в боевой код выполняется отдельно после R&D по итогам отчёта/ADR.',
          'КОМПАКТНЫЙ СКОУП (1 ГИПОТЕЗА = 1–2 ВЕТКИ): реализуй строго 1–2 целевые кандидатские конфигурации против общего кэшированного Baseline! ЗАПРЕЩЕНО писать монолитные 40–55 КБ скрипты с перебором 4–7 веток внутри одного узла.',
          cpuOnly
            ? `ОБЯЗАТЕЛЬНО для GPU-изоляции: запускай все Python-скрипты и тесты строго с \`CUDA_VISIBLE_DEVICES="" OMP_NUM_THREADS=4\` через \`${pyBin}\`!`
            : isGpuPipelineNode
              ? `ЕДИНЫЙ GPU-ПРОТОКОЛ: пиши компактную дельту поверх \`_shared/quorum_harness.py\` (не переписывай каркас с нуля). В \`${expDir}/run_experiment.py\` сначала прогони быстрый unit-тест, затем двухступенчатую проверку на GPU: (1) Fast Screen на 1 сиде (\`seed=42\`, ~35% шагов) — остановись досрочно только при NaN/Inf/OOM/краше/превышении VRAM или деградации против равношагового бейзлайна (НЕ сравнивай 35% прогон со 100% кэшированным Baseline!); (2) при прохождении — докрути полные сиды (\`42, 137, 2025\`), сохраняя \`seed_<N>.json\` после каждого сида.`
              : '',
          turingSafetyHint,
          canonicalBaselineKey
            ? `SHARED BASELINE REGISTRY: канонический ключ этой сессии \`QUORUM_BASELINE_HASH=${canonicalBaselineKey}\` (в \`_shared/baseline_registry.json\`). ОБЯЗАТЕЛЬНО переиспользуй сохранённые цифры Baseline и укажи \`"baseline_cache_hit": true\` в metrics.json вместо повторного обучения Baseline с нуля; НЕ выдумывай локальные ключи вроде 5a_b0_* или 1b1_b0_*!`
            : 'SHARED BASELINE REGISTRY: если эталонный Baseline с нужным конфигом уже сохранён в `_shared/baseline_registry.json`, ОБЯЗАТЕЛЬНО переиспользуй его цифры и укажи `baseline_cache_hit: true` в metrics.json вместо повторного обучения Baseline с нуля!',
          isHeavyHardwareLab
            ? `ОГРАНИЧЕНИЕ ОБЪЁМА И БЮДЖЕТА ВРЕМЕНИ: пиши компактный прототип/бенчмарк (1–2 файла), сначала прогони быстрый unit-тест корректности (\`${pyBin} -m unittest\` или \`pytest\`, ≤30–60 сек), затем запусти прогон замеров (лимит шага: ${devTimeoutMins} мин). Печатай прогресс по каждому сиду (\`flush=True\`) и сохраняй \`seed_<N>.json\` + \`metrics.json\` инкрементально после каждого завершённого сида.`
            : `ОГРАНИЧЕНИЕ ОБЪЁМА: пиши компактный прототип/бенчмарк (1–2 файла, до ~220 строк кода), сразу запускай 1 короткий прогон тестов (JS: \`node --test\`, Python: \`${cpuOnly ? 'CUDA_VISIBLE_DEVICES="" OMP_NUM_THREADS=4 ' : ''}${pyBin} -m unittest\` или \`pytest\`) после первой рабочей версии (максимум 1–2 итерации правок; время выполнения теста строго ≤20–30 сек — никаких долгих обучений и переустановки пакетов) и обязательно верни финальный отчёт в течение ${Math.min(10, devTimeoutMins)} минут.`,
          'НАУЧНАЯ ЧЕСТНОСТЬ И РАЗДЕЛЕНИЕ ТЕСТОВ: в `assert` проверяй ТОЛЬКО корректность реализации (формы тензоров/структур, отсутствие NaN/Inf, каузальность, совпадение бюджета FLOPs/VRAM). НЕ ставь жёсткий `assert` на победу метрик качества (`accuracy`/`val_bpb`/`loss`) над бейзлайнами — печатай полную таблицу сравнения в `stdout` и завершай тест с кодом `0`! Отрицательный результат — ценный научный факт; запрещено крутить >2 итераций подбора гиперпараметров ради «зелёного» ассерта — сразу возвращай отчёт с реальными цифрами.',
          'НЕ ЗАПУСКАЙ тяжёлых вложенных циклов agy CLI в коде (если нужен live-тест провайдера — максимум 1–2 коротких вызова; иначе используй оффлайн-симуляцию и реальные фикстуры репозитория, чтобы уложиться в таймаут).',
          ...parentFilesBlocks,
          hybridParentsContext ? `Контекст объединяемых родительских веток:\n${hybridParentsContext}` : '',
          isHybridNode && parentNodes.length >= 2
            ? 'ОБЯЗАТЕЛЬНАЯ АБЛЯЦИЯ ГИБРИДА: на одном и том же бенчмарке и бюджете сравни три варианта — (1) Родитель A, (2) Родитель B, (3) Гибрид A×B — и запиши их метрики в metrics.json / QUORUM_METRICS.'
            : '',
          existingExpFiles.length > 0
            ? `В каталоге уже есть готовые файлы от прошлой попытки (${existingExpFiles.join(
                ', '
              )}). НЕ переписывай их с нуля — запусти существующие тесты/бенчмарк, зафиксируй реальные метрики и правь только при необходимости.`
            : '',
          lab.worktreePath && (fs.existsSync(path.join(lab.worktreePath, '_shared')) || fs.existsSync(path.join(lab.worktreePath, 'experiments', '_shared')))
            ? 'ОБЩИЙ СТЕНД: в _shared/ уже есть общий baseline/harness (_shared/INDEX.md) — импортируй его вместо переписывания обвязки с нуля.'
            : '',
          'МАШИНОЧИТАЕМЫЕ МЕТРИКИ: в конце теста запиши `experiments/' + node.id + '/metrics.json` (JSON-словарь ключевых метрик) ИЛИ выведи в stdout строку `QUORUM_METRICS: {"metric": value}`.',
          devProjectMemoryBlock,
          devSharedIndexText ? `КОМПАКТНЫЙ ИНДЕКС СЕССИИ (_shared/INDEX.md):\n${devSharedIndexText}` : '',
          baselineRegistryBlock,
          nodeWebBrief,
          `\nЦепочка рассуждений:\n${devLineage}`,
          devLabMemoryBlock ? `\n${devLabMemoryBlock}` : deadEnds ? `\nУже отброшенные тупики (не повторять):\n${deadEnds}` : '',
          '\nФОРМАТ ОТВЕТА: начни ответ с короткого блока «ИТОГИ ЗАМЕРОВ» (статус тестов, ключевые цифры замеров, список файлов) в первых 15 строках, а детали пиши ниже.',
        ]
          .filter(Boolean)
          .join('\n');

      const devBaseActor = this._resolveLabActorRunConfig(baseRoles.executor, cfg.teamModel, 'high');
      const devProfile = resolvePhaseModelProfile('developer', {
        baseModel: devBaseActor.model,
        teamModel: cfg.teamModel,
        provider: devBaseActor.provider,
        availableModels: this.agyClient?.modelsCache?.models,
        isHybrid: isHybridNode,
        depth: Number(node.depth || 0),
        pinnedByUser: Boolean(node.pinnedByUser),
        errorRetries: Number(node.errorRetries || 0),
        deriveModelFn: deriveLabStepModel,
      });
      const devActor = { ...devBaseActor, model: devProfile.model, effort: devProfile.effort };
      const devModel = devProfile.model;
      const devPriority = node.pinnedByUser || node.priority === 'high' ? 2 : 0;
      const baselineRegistryPath = effectiveWorktreePath
        ? path.join(effectiveWorktreePath, '_shared', 'baseline_registry.json')
        : '';
      const resourceType = !cpuOnly && isGpuLab(lab) ? 'gpu' : 'cpu';
      const isGpuExec = resourceType === 'gpu';
      const devEnvOverrides = {
        ...(resourceType === 'cpu' ? { CUDA_VISIBLE_DEVICES: '' } : {}),
        ...(canonicalBaselineKey ? { QUORUM_BASELINE_HASH: canonicalBaselineKey } : {}),
        ...(baselineRegistryPath ? { QUORUM_BASELINE_REGISTRY_PATH: baselineRegistryPath } : {}),
      };

      let resourceLease = null;
      let execStartedAt = 0;
      const acquireStartedAt = Date.now();
      const estVramMb = isGpuExec
        ? Math.max(0, Number(node?.vramMb || lab?.envProfile?.estimatedVramMb || 0)) || undefined
        : undefined;
      try {
        resourceLease = await this.resourceScheduler.acquire({
          type: resourceType,
          ownerId: lab.id,
          label: lab.title,
          ...(estVramMb ? { vramMb: estVramMb } : {}),
          priority: devPriority,
          signal,
          onQueueUpdate: (qInfo) => {
            if (!ctx) return;
            ctx.phaseKey = qInfo.state;
            ctx.queueInfo = {
              state: qInfo.state,
              position: qInfo.position,
              queueLength: qInfo.queueLength,
              reason: qInfo.reason,
            };
            ctx.stageLabel =
              qInfo.state === 'waiting_gpu'
                ? `⏳ Очередь GPU #${qInfo.position}: ${node.title}`
                : `⏳ Очередь CPU #${qInfo.position}: ${node.title}`;
            ctx.lastEventAt = new Date().toISOString();
            ctx.lastDetail = qInfo.reason || 'Ожидание освобождения ресурсов ПК…';
            this._emitLiveState(ctx, 'stage');
          },
        });
        if (isGpuExec) {
          gpuQueueWaitMs += Math.max(0, Date.now() - acquireStartedAt);
        }
        execStartedAt = Date.now();
        if (ctx) {
          ctx.queueInfo = null;
          ctx.phaseKey = isGpuExec ? 'gpu_exec' : 'dev';
          ctx.stageLabel = isGpuExec
            ? `🧪 Виток ${curCycle}/${lab.targetCycles} [GPU]: ${node.title}`
            : `🧪 Виток ${curCycle}/${lab.targetCycles}: ${node.title}`;
          ctx.lastEventAt = new Date().toISOString();
          ctx.lastDetail = isGpuExec
            ? 'GPU получен, запуск эксперимента поверх _shared/…'
            : 'Слот CPU получен, запуск эксперимента…';
          this._emitLiveState(ctx, 'stage');
        }
        const devOutcome = await this._runDevAgentPhase({
          lab,
          node,
          cfg,
          curCycle,
          phaseTotal,
          phaseKey: 'dev',
          stage: `Прототип и замеры: ${node.title}`,
          expDir,
          devPrompt,
          sharedNodeStatic,
          baseRoles,
          devActor,
          devModel,
          devTimeoutMs,
          devStallTimeoutMs,
          salvageTimeoutMs,
          cpuOnly,
          envOverrides: devEnvOverrides,
          enableSoftCap: true,
          useWatchdog: false,
          isGpu: isGpuExec,
          signal,
        });
        devReport = devOutcome.report;
        reviewTier = devOutcome.reviewTier;

        // Страховка после softCap/таймаута или если скрипт написан, но метрики ещё не посчитаны на GPU
        if (isGpuExec && !ctx?.softPauseRequested && !signal?.aborted) {
          const entrypoint = discoverGpuExperimentEntrypoint(expDir);
          mergeSeedCheckpointsIntoMetrics(expDir);
          const preMetrics = extractVerifiedNodeMetrics(expDir, devReport, lab.metricSchema, lab.baselineMetrics);
          const preSeeds = loadSeedCheckpoints(expDir).seeds;
          const hasFullSeeds =
            preSeeds.length >= 3 ||
            (Array.isArray(preMetrics?.meta?.seeds) && preMetrics.meta.seeds.length >= 3);
          const needsGpuRun =
            Boolean(entrypoint) &&
            (devOutcome.softCapped || devOutcome.failed
              ? lab.computeProfile === 'gpu'
                ? !hasFullSeeds
                : !preMetrics?.verified
              : !preMetrics?.verified && preSeeds.length === 0);
          if (needsGpuRun) {
            const funnelRes = await this._runGpuFunnelScript({
              lab,
              node,
              cfg,
              ctx,
              curCycle,
              phaseTotal,
              expDir,
              entrypoint,
              pyBin,
              devTimeoutMs,
              devActor,
              sharedNodeStatic,
              baselineRegistry,
              extraEnv: devEnvOverrides,
              signal,
            });
            fastScreenCutoff = funnelRes.fastScreenCutoff;
            fastScreenResult = funnelRes.fastScreenResult;
            phaseBCompleted = funnelRes.phaseBCompleted;
            devReport = [devReport, funnelRes.report].filter(Boolean).join('\n\n');
            if (funnelRes.phaseBCompleted || !funnelRes.fastScreenCutoff) {
              const postMetrics = extractVerifiedNodeMetrics(expDir, devReport, lab.metricSchema, lab.baselineMetrics);
              if (postMetrics?.verified) {
                reviewTier = 'full';
              }
            }
          } else if (preSeeds.length >= 3 || (Array.isArray(preMetrics?.meta?.seeds) && preMetrics.meta.seeds.length >= 3)) {
            phaseBCompleted = true;
          }
        }
      } finally {
        if (isGpuExec && execStartedAt > 0) {
          gpuComputeMs += Math.max(0, Date.now() - execStartedAt);
        }
        resourceLease?.release?.();
        if (isGpuExec) {
          this.resourceScheduler?.invalidateProbeCache?.();
        }
      }

      const worktreeAudit = await this._withWorktreeLock(effectiveWorktreePath, async () => {
        const wtChanged = await this._getWorktreeChangedFiles(effectiveWorktreePath, prevCommitSha);
        const expPrefix = `experiments/${node.id}/`;
        const strayTracked = wtChanged.filter((f) => !f.startsWith('experiments/') && !f.startsWith('_shared/'));
        const diskExpFiles = this._listNodeExperimentFiles(effectiveWorktreePath, node.id);
        const localChangedFiles = [
          ...new Set([
            ...wtChanged.filter((f) => f.startsWith(expPrefix) || (!f.startsWith('experiments/') && !f.startsWith('_shared/'))),
            ...diskExpFiles,
          ]),
        ];
        const cleanupStrayFiles = async (list) => {
          const gitCtx = resolveWorktreeGitContext(effectiveWorktreePath);
          if (!list.length || !gitCtx.isGit) return;
          const toGitRepoRel = (rel) => {
            const clean = String(rel || '').trim().replace(/\\/g, '/');
            if (!clean) return '';
            if (clean.startsWith('../')) return clean.slice(3);
            return gitCtx.relSubdir ? `${gitCtx.relSubdir}/${clean}` : clean;
          };
          const gitRels = list.map(toGitRepoRel).filter(Boolean);
          if (gitRels.length) {
            await execFileAsync('git', ['-C', gitCtx.gitRoot, 'checkout', '--', ...gitRels], {
              timeout: 6000,
            }).catch(() => {});
          }
          for (const rel of list) {
            if (!rel || rel.startsWith('experiments/') || rel.startsWith('_shared/')) continue;
            const gitRel = toGitRepoRel(rel);
            if (!gitRel) continue;
            try {
              const abs = assertPathInside(path.join(gitCtx.gitRoot, gitRel), gitCtx.gitRoot, {
                allowEqual: false,
                mustExist: false,
              });
              if (fs.existsSync(abs)) {
                const tracked = await execFileAsync('git', ['-C', gitCtx.gitRoot, 'ls-files', '--error-unmatch', gitRel], {
                  timeout: 4000,
                })
                  .then(() => true)
                  .catch(() => false);
                if (!tracked) {
                  await fsp.rm(abs, { recursive: true, force: true }).catch(() => {});
                }
              }
            } catch {
              // skip out-of-bounds
            }
          }
        };
        const labProj = this._resolveLabProject(lab);
        try {
          assertLabProtectedCoreClean(lab.contextMode, wtChanged, { isSelf: Boolean(labProj?.isSelf || lab.contextMode === 'self') });
        } catch (err) {
          await cleanupStrayFiles(strayTracked);
          this.store.updateNode(lab.id, node.id, {
            status: 'dead',
            deadReason: err.message,
            verdict: err.message,
            files: localChangedFiles,
          });
          pruneOrphanQueuedNodes(this.store, lab.id);
          this.store.updateLab(lab.id, {
            completedCycles: Number(this.store.getLab(lab.id).completedCycles || 0) + 1,
          });
          return { blocked: true, changedFiles: localChangedFiles };
        }

        await cleanupStrayFiles(strayTracked);
        return { blocked: false, changedFiles: localChangedFiles };
      });
      changedFiles = worktreeAudit.changedFiles;
      if (worktreeAudit.blocked) {
        return;
      }
      if (ctx?.softPauseRequested) {
        this.store.updateNode(lab.id, node.id, {
          status: 'queued',
          files: changedFiles.length ? changedFiles : node.files || [],
          execLog: devReport ? devReport.slice(0, 6000) : node.execLog || '',
        });
        return;
      }
    }

    const expDirForMetrics =
      lab.codeEnabled && effectiveWorktreePath
        ? resolveLabExperimentDir(effectiveWorktreePath, node.id)
        : '';
    if (expDirForMetrics) {
      mergeSeedCheckpointsIntoMetrics(expDirForMetrics);
    }
    const verifiedMetrics = extractVerifiedNodeMetrics(expDirForMetrics, devReport, lab.metricSchema, lab.baselineMetrics);
    if (verifiedMetrics) {
      this.store.updateNode(lab.id, node.id, { verifiedMetrics });
      await this._syncBaselineFromMetrics(lab, node, verifiedMetrics);
    }
    const latestLabAfterMetrics = this.store.getLab(lab.id) || lab;
    const verifiedMetricsBlock = formatVerifiedMetricsBlock(verifiedMetrics);
    const fastFailTriggered = shouldFastFailReview(verifiedMetrics, reviewTier);
    const fastPathGate = evaluateFastPathReviewGate({
      verifiedMetrics,
      reviewTier,
      fastScreenResult,
      baselineMetrics: latestLabAfterMetrics.baselineMetrics,
      baselineRegistry: latestLabAfterMetrics.baselineRegistry || baselineRegistry,
      metricSchema: latestLabAfterMetrics.metricSchema,
      degradationThresholdPct: Number(cfg?.labFastScreenMaxDegradationPct || 3.0),
      depth: Number(node.depth || 1),
      isHybrid: isHybridNode,
    });
    const isFastPathReview = Boolean(fastFailTriggered || fastPathGate.fastPath || fastScreenCutoff);
    this.store.recordHealthStat?.(
      lab.id,
      isFastPathReview ? { fastPathReviewIncrement: 1 } : { fullCouncilReviewIncrement: 1 }
    );
    const isWinnerCandidate = Boolean(
      !isFastPathReview &&
        verifiedMetrics &&
        !verifiedMetrics.hardLimitViolated &&
        Number(verifiedMetrics.beatsBaselineCount || 0) > 0
    );

    const devReportWindow = compactLabReport(devReport, 6400);

    const reviewNodeStatic = [
      sharedNodeStatic,
      `Гипотеза: ${node.title}\n${node.hypothesis}`,
      nodeWebBrief,
      verifiedMetricsBlock,
      devReportWindow ? `Отчёт эксперимента:\n${devReportWindow}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const reviewTasks = [];
    const qaEnabled = reviewTier !== 'empty' && baseRoles.qa?.enabled !== false;
    const qaPhaseName = isFastPathReview ? 'fast_path_qa' : 'qa_standard';
    const qaBaseActor = qaEnabled
      ? this._resolveLabActorRunConfig(baseRoles.qa, cfg.teamModel, isFastPathReview ? 'low' : 'medium')
      : null;
    const qaProfile = qaBaseActor
      ? resolvePhaseModelProfile(qaPhaseName, {
          baseModel: qaBaseActor.model,
          teamModel: cfg.teamModel,
          provider: qaBaseActor.provider,
          availableModels: this.agyClient?.modelsCache?.models,
          isWinnerCandidate: false,
          deriveModelFn: deriveLabStepModel,
        })
      : null;
    const qaActor = qaBaseActor ? { ...qaBaseActor, model: qaProfile.model, effort: qaProfile.effort } : null;
    const qaDna = baseRoles.qa?.dnaPrompt ? ` Профиль (${baseRoles.qa.rating}): ${baseRoles.qa.dnaPrompt}` : '';
    const qaPanelParticipant = qaEnabled
      ? {
          roleId: 'qa',
          name: baseRoles.qa?.name || 'QA / Скептик',
          alias: '@qa',
          avatar: baseRoles.qa?.avatar || '🛡️',
          specialty:
            'QA/Скептик R&D: честность бенчмарков, риски, искажения замеров/утечки (прототипы изолированы в experiments/<nodeId>, перенос в боевой код — после R&D)',
          dnaPrompt: baseRoles.qa?.dnaPrompt || '',
          provider: qaActor.provider,
          model: qaActor.model,
        }
      : null;

    const specListForReview = !isFastPathReview && reviewTier === 'full' ? [...reviewers] : [];
    const reviewRoster =
      qaPanelParticipant && specListForReview.length > 0 &&
      specListForReview.some((e) => {
        const a = this._resolveLabActorRunConfig(e, cfg.teamModel, 'medium');
        return a.provider === qaActor.provider && a.model === qaActor.model;
      })
        ? [qaPanelParticipant, ...specListForReview]
        : specListForReview;
    const qaMergedInPanel = reviewRoster.some((m) => m.roleId === 'qa');

    if (qaEnabled && !qaMergedInPanel) {
      reviewTasks.push({
        key: 'qa',
        fn: () =>
          this._runAgentStep({
            lab,
            node,
            cycle: curCycle,
            phaseKey: 'qa',
            phaseStep: lab.codeEnabled ? 2 : 1,
            phaseTotal,
            stage: `QA-критика и поиск искажений: ${node.title}`,
            kind: 'qa',
            role: 'qa',
            roleName: baseRoles.qa?.name || 'QA / Скептик',
            icon: baseRoles.qa?.avatar || '🛡️',
            provider: qaActor.provider,
            model: qaActor.model,
            effort: qaActor.effort || '',
            runArgs: {
              staticPrefix: sharedNodeStatic,
              systemPrompt:
                'Ты QA/Скептик R&D лаборатории. Проверяй честность бенчмарков и риски, но помни: в Лаборатории прототипы изолированы в experiments/<nodeId>, перенос в боевой код выполняется отдельно после R&D (не требуй боевой интеграции на этом этапе). Если агент Разработчика прервался по таймауту, но авто-проверка тестов на диске завершилась PASS с реальными метриками — оценивай именно эти факты и цифры.' +
                qaDna,
              prompt: [
                `Оцениваю ТОЛЬКО текущий узел "${node.title}".`,
                `Гипотеза: ${node.hypothesis}`,
                nodeWebBrief,
                verifiedMetricsBlock,
                devReportWindow ? `Отчёт эксперимента:\n${devReportWindow}` : '',
                `Выяви риски, искажения замеров или утечки для "${node.title}".`,
              ]
                .filter(Boolean)
                .join('\n\n'),
              signal,
              timeoutMs: 120000,
            },
          }).catch((e) => {
            if (e?.name === 'AbortError') throw e;
            return { text: '' };
          }),
      });
    }

    if (reviewRoster.length > 0) {
      const reviewerGroups = groupReviewersForPanel(reviewRoster, (emp) => {
        if (emp.roleId === 'qa' && qaActor) return qaActor;
        const baseActor = this._resolveLabActorRunConfig(emp, cfg.teamModel, 'medium');
        const profile = resolvePhaseModelProfile('panel_review', {
          baseModel: baseActor.model,
          teamModel: cfg.teamModel,
          provider: baseActor.provider,
          availableModels: this.agyClient?.modelsCache?.models,
          deriveModelFn: deriveLabStepModel,
        });
        return { ...baseActor, model: profile.model, effort: profile.effort };
      });
      for (const grp of reviewerGroups) {
        if (grp.members.length === 1) {
          const emp = grp.members[0];
          reviewTasks.push({
            key: emp.roleId === 'qa' ? 'qa' : 'spec',
            fn: () =>
              this._runAgentStep({
                lab,
                node,
                cycle: curCycle,
                phaseKey: 'qa',
                phaseStep: lab.codeEnabled ? 2 : 1,
                phaseTotal,
                stage: `Экспертиза · ${emp.name}: ${node.title}`,
                kind: 'qa',
                role: emp.roleId,
                roleName: emp.name,
                icon: emp.avatar || '🧩',
                provider: grp.provider,
                model: grp.model,
                effort: grp.effort || 'medium',
                runArgs: {
                  staticPrefix: sharedNodeStatic,
                  systemPrompt: `Ты — ${emp.name} (${emp.alias}) в R&D Лаборатории. Специализация: ${emp.specialty || 'профильный эксперт'}. ${emp.dnaPrompt || ''}`,
                  prompt: [
                    `Гипотеза: ${node.title}\n${node.hypothesis}`,
                    nodeWebBrief,
                    verifiedMetricsBlock,
                    devReportWindow ? `Отчёт эксперимента:\n${devReportWindow}` : '',
                    `Оцени гипотезу "${node.title}" со своей профессиональной позиции.\nДай краткий разбор (до 8 строк): слепые пятна, реальные источники/метрики/риски, конкретные улучшения для дочерних ветвей.`,
                  ]
                    .filter(Boolean)
                    .join('\n\n'),
                  signal,
                  timeoutMs: 120000,
                },
              })
                .then((res) => (emp.roleId === 'qa' ? res : [{ emp, text: String(res?.text || '').trim() }]))
                .catch((e) => {
                  if (e?.name === 'AbortError') throw e;
                  return emp.roleId === 'qa' ? { text: '' } : [{ emp, text: '' }];
                }),
          });
        } else {
          const membersDesc = grp.members
            .map(
              (emp) =>
                `- roleId="${emp.roleId}" (${emp.name}, ${emp.alias}): ${emp.specialty || 'эксперт'}. ${emp.dnaPrompt || ''}`
            )
            .join('\n');
          const nonQaNames = grp.members.filter((m) => m.roleId !== 'qa').map((m) => m.name);
          reviewTasks.push({
            key: 'panel',
            fn: () =>
              this._runAgentStep({
                lab,
                node,
                cycle: curCycle,
                phaseKey: 'qa',
                phaseStep: lab.codeEnabled ? 2 : 1,
                phaseTotal,
                stage: `${qaMergedInPanel ? 'QA + ' : ''}Панель экспертов (${grp.members.length}): ${node.title}`,
                kind: 'qa',
                role: 'panel',
                roleName: (nonQaNames.length ? nonQaNames : grp.members.map((m) => m.name)).join(', '),
                icon: '🧩',
                provider: grp.provider,
                model: grp.model,
                effort: grp.effort || 'medium',
                runArgs: {
                  staticPrefix: sharedNodeStatic,
                  systemPrompt:
                    'Проведи независимую панельную экспертизу гипотезы от имени каждого указанного специалиста (включая QA/Скептика если он в списке — он судит строго по сохранённому коду и реальным замерам в experiments/<nodeId>, без требования интеграции в боевые файлы на этапе Лабы).\n\n' +
                    `Участники панели:\n${membersDesc}`,
                  prompt: [
                    `Оценивай ТОЛЬКО текущий узел "${node.title}".`,
                    `Гипотеза: ${node.hypothesis}`,
                    nodeWebBrief,
                    verifiedMetricsBlock,
                    devReportWindow ? `Отчёт эксперимента:\n${devReportWindow}` : '',
                    `Для КАЖДОГО участника дай краткий профессиональный разбор ИМЕННО гипотезы "${node.title}" (слепые пятна, метрики/риски, улучшения для дочерних ветвей).`,
                    'Верни строго JSON по схеме: { reviews: [{ roleId, critique, blindSpots, improvements }] }.',
                  ]
                    .filter(Boolean)
                    .join('\n\n'),
                  jsonMode: true,
                  jsonSchema: PANEL_REVIEW_JSON_SCHEMA,
                  signal,
                  timeoutMs: 150000,
                },
                formatFeedText: () => '',
              })
                .then((res) => {
                  const panelConvId = '';
                  const p = res?.parsedJson || extractJsonPayload(res?.text) || {};
                  const reviews = Array.isArray(p.reviews) ? p.reviews : [];
                  const totalTok = Number(res?.metrics?.totalTokens || 0);
                  const totalInTok = Number(res?.metrics?.inputTokens || 0);
                  const totalCachedTok = Number(res?.metrics?.cachedTokens || 0);
                  const totalOutTok = Number(res?.metrics?.outputTokens || 0);
                  const totalThinkTok = Number(res?.metrics?.thinkingTokens || 0);
                  const perTok = grp.members.length ? Math.round(totalTok / grp.members.length) : totalTok;
                  const meta = formatLabModelMeta(res?.model || grp.model, res?.effort || 'medium');
                  return grp.members.map((emp, idx) => {
                    const matched =
                      reviews.find((r) => String(r?.roleId || '').trim() === emp.roleId) ||
                      reviews.find((r) => String(r?.roleId || '').toLowerCase().includes(String(emp.roleId || '').toLowerCase()));
                    const text = matched
                      ? [
                          matched.critique || '',
                          matched.blindSpots ? `Слепые пятна: ${matched.blindSpots}` : '',
                          matched.improvements ? `Улучшения: ${matched.improvements}` : '',
                        ]
                          .filter(Boolean)
                          .join('\n')
                      : String(res?.text || '').trim().slice(0, 800);
                    if (text && lab?.id) {
                      const entry = this.store.appendFeed(lab.id, {
                        cycle: curCycle,
                        nodeId: node.id,
                        nodeTitle: node.title,
                        stage: emp.roleId === 'qa' ? `QA-критика и поиск искажений: ${node.title}` : `Экспертиза · ${emp.name}: ${node.title}`,
                        role: emp.roleId,
                        roleName: emp.name,
                        icon: emp.avatar || '🧩',
                        modelId: meta.modelId,
                        modelLabel: meta.modelLabel,
                        effort: meta.effort,
                        kind: 'qa',
                        summary: text.replace(/\s+/g, ' ').slice(0, 220),
                        text,
                        durationMs: Math.round(Number(res?.metrics?.durationMs || 0) / grp.members.length),
                        tokens: perTok,
                        ...(idx === 0
                          ? {
                              inputTokens: totalInTok,
                              cachedTokens: totalCachedTok,
                              outputTokens: totalOutTok,
                              thinkingTokens: totalThinkTok,
                            }
                          : { skipAgentCallCount: true }),
                        cacheHitPct: Number(res?.metrics?.cacheHitPct || 0),
                        isResumed: Boolean(panelConvId),
                      });
                      if (entry) {
                        this._emit('lab_feed', { labId: lab.id, entry, activeRun: this.getActiveRunStatus(lab.id) });
                      }
                    }
                    return { emp, text };
                  });
                })
                .catch((e) => {
                  if (e?.name === 'AbortError') throw e;
                  return grp.members.map((emp) => ({ emp, text: '' }));
                }),
          });
        }
      }
    }

    const reviewResults = reviewTasks.length
      ? await runWithConcurrency(reviewTasks, 3, async (task) => ({
          key: task.key,
          val: await task.fn(),
        }))
      : [];
    if (ctx?.softPauseRequested) {
      this.store.updateNode(lab.id, node.id, {
        status: 'queued',
        files: changedFiles.length ? changedFiles : node.files || [],
        execLog: devReport ? devReport.slice(0, 6000) : node.execLog || '',
      });
      return;
    }
    const panelItems = reviewResults.filter((r) => r.key === 'panel').flatMap((r) => (Array.isArray(r.val) ? r.val : []));
    const panelQa = panelItems.find((item) => item?.emp?.roleId === 'qa');
    const qaRes = panelQa || reviewResults.find((r) => r.key === 'qa')?.val || { text: '' };
    const specialistNodeResults = [
      ...reviewResults.filter((r) => r.key === 'spec').flatMap((r) => (Array.isArray(r.val) ? r.val : [r.val])),
      ...panelItems.filter((item) => item?.emp?.roleId !== 'qa'),
    ].filter(Boolean);

    const specialistNotes = formatSpecialistNotesBudget(specialistNodeResults, 4200);

    const isLargeTree = Number(lab.maxNodes || 40) >= 80;
    const baseMaxChildren = isLargeTree
      ? Number(node.depth || 0) >= 4 ? 1 : 2
      : Number(node.depth || 0) >= 2 ? 1 : 2;
    const maxChildren = isFastPathReview ? Math.min(1, fastPathGate.maxSpawnChildren || 1) : baseMaxChildren;
    const leadEffort =
      reviewTier === 'empty'
        ? 'low'
        : isWinnerCandidate || isHybridNode
          ? ''
          : isFastPathReview || reviewTier !== 'full'
            ? 'low'
            : 'medium';
    const leadBaseActor = this._resolveLabActorRunConfig(baseRoles.lead, cfg.chairmanModel, leadEffort);
    const useFastPathLead = isFastPathReview || reviewTier === 'empty';
    const leadProfile = useFastPathLead
      ? resolvePhaseModelProfile('fast_path_lead', {
          baseModel: leadBaseActor.model,
          teamModel: cfg.teamModel,
          chairmanModel: cfg.chairmanModel,
          provider: leadBaseActor.provider,
          availableModels: this.agyClient?.modelsCache?.models,
          deriveModelFn: deriveLabStepModel,
        })
      : {
          effort: leadEffort,
          model:
            reviewTier === 'empty' && leadBaseActor.provider === 'antigravity'
              ? deriveLabStepModel(leadBaseActor.model || cfg.chairmanModel, 'low', this.agyClient?.modelsCache?.models)
              : leadBaseActor.model,
        };
    const leadActorNode = { ...leadBaseActor, model: leadProfile.model };
    const effectiveLeadEffort = leadProfile.effort || leadEffort;
    const leadModelNode = leadActorNode.model;
    const leadKey = `${lab.id}::${leadActorNode.provider}::${leadModelNode}`;
    const winnerSeedsNote =
      isGpuPipelineNode && lab.computeProfile === 'gpu' ? 'пройдены 3 сида (Фаза B) и ' : '';
    const leadSystemPrompt = [
      'Ты Тимлид Neon — научный руководитель R&D Лаборатории. Вынеси чёткий вердикт, обнови Саммари и жёстко управляй ростом дерева.',
      'ПРАВИЛА СТАТУСОВ, ЧИСТКИ ОЧЕРЕДИ И ВЕТВЛЕНИЯ:',
      `0. Режим цели лаборатории: ${lab.goalMode === 'multi' ? 'multi (пакет независимых улучшений — можно отмечать нескольких winner)' : 'single (конкурс 1 лучшего решения — winner эксклюзивен)'}.`,
      '1. Разработчик в Лаборатории работает строго внутри experiments/<nodeId> и НЕ должен менять боевые файлы — НЕ снижай статус с winner до promising только за отсутствие боевой интеграции! Если сам агент Разработчика упал по таймауту, но блок АВТО-ПРОВЕРКА ФАЙЛОВ НА ДИСКЕ показал PASS с реальными цифрами — засчитывай спасённые тесты и суди по метрикам.',
      `2. Ставь status="winner", если прототип и тесты в experiments/ реально пройдены, численный выигрыш доказан, ${winnerSeedsNote}ограничения соблюдены.`,
      '3. Ставь status="dead", если выигрыш слабый, ограничения нарушены, есть критичный провал в замерах, сработала отсечка Фазы A или ветка дублирует уже более сильный узел.',
      isFastPathReview
        ? `4. РЕЖИМ FAST-PATH REVIEW (${fastPathGate.reason || 'сокращённый разбор'}): опирайся на факты и QA; породи НЕ БОЛЕЕ ${maxChildren} точечной подгипотезы (или оставь spawnChildren: [], если направление тупиковое).`
        : `4. Порождай в spawnChildren НЕ БОЛЕЕ ${maxChildren} действительно новых не дублирующих подгипотез; если ветка уже winner и полностью доказана — оставь spawnChildren: []. Даже при status="dead" из-за перегрузки/таймаута можно предложить 1-2 облегчённые подгипотезы в spawnChildren — система прикрепит их к живому родителю.`,
      '5. Если среди queued-узлов есть явные дубликаты или устаревшие задачи, укажи до 3 их ID в pruneNodeIds и причину в pruneReason — мы закроем их как dead.',
      '6. ПАМЯТЬ И ДОСКА (СТРОГИЙ ТЕЛЕГРАФ): записи в memoryPatch (addBarriers/addBuildingBlocks/addEnvQuirks/addNotes) и nextSuggestions формулируй без воды в формате "Факт | цифра/метрика | файл:строки | ограничение" (<=220 симв.).',
    ].join('\n');
    const freshLabForVerdict = this.store.getLab(lab.id) || lab;
    let usedVerdictSlotKey = leadKey;
    const verdictInputHash = crypto
      .createHash('sha1')
      .update(`${lab.id}:${lab.goal || ''}:${lab.criteria || ''}:${lab.goalMode || 'single'}`)
      .digest('hex')
      .slice(0, 12);
    const leadRes = await this._withExclusiveResume(
      this._leadResumeMap,
      leadKey,
      { maxUses: LEAD_RESUME_WINDOW_USES, maxCtxTokens: LEAD_RESUME_MAX_CTX, inputHash: verdictInputHash },
      (leadConvId, slotKey) => {
        usedVerdictSlotKey = slotKey || leadKey;
        const seenNodeIds = this._leadSeenNodeIds?.get(`${lab.id}::${usedVerdictSlotKey}`);
        const existingTitles =
          leadConvId && seenNodeIds
            ? formatCompactTreeTitles((freshLabForVerdict.nodes || []).filter((n) => !seenNodeIds.has(n.id)), node.id, 30, 10)
            : formatCompactTreeTitles(freshLabForVerdict.nodes, node.id);
        const verdictDedup = dedupPromptBlocks({
          lineage,
          labMemoryBlock: leadConvId ? formatLabMemoryForPrompt(lab.memory, 700) : labMemoryBlock,
          projectMemoryBlock: leadConvId ? '' : projectMemoryBlock,
        });
        return this._runAgentStep({
          lab,
          node,
          cycle: curCycle,
          phaseKey: 'verdict',
          phaseStep: phaseTotal,
          phaseTotal,
          stage: `Вердикт и развитие дерева: ${node.title}`,
          kind: 'verdict',
          role: 'lead',
          roleName: baseRoles.lead?.name || 'Тимлид Neon',
          icon: baseRoles.lead?.avatar || '👑',
          provider: leadActorNode.provider,
          model: leadModelNode,
          effort: effectiveLeadEffort,
          runArgs: {
            staticPrefix: sharedNodeStatic,
            resumeConversationId: leadConvId,
            systemPrompt: leadSystemPrompt,
            prompt: [
              `Вынеси вердикт по гипотезе "${node.title}" (глубина ${Number(node.depth || 0)}).`,
              `\nЦепочка предков:\n${verdictDedup.lineage || lineage}`,
              existingTitles ? `\n${leadConvId ? 'Новые ветки с прошлого шага' : 'Уже существующие ветки'} (не создавай дублей):\n${existingTitles}` : '',
              otherPromising ? `\nДругие перспективные узлы (можно скрестить через hybridWithNodeId): ${otherPromising}` : '',
              verdictDedup.projectMemoryBlock ? `\n${verdictDedup.projectMemoryBlock}` : '',
              verdictDedup.labMemoryBlock ? `\n${verdictDedup.labMemoryBlock}` : '',
              verifiedMetricsBlock ? `\n${verifiedMetricsBlock}` : '',
              devReportWindow ? `\nПрактика/замеры:\n${devReportWindow}` : '',
              qaRes?.text ? `\nКритика QA:\n${qaRes.text.slice(0, 1800)}` : '',
              specialistNotes ? `\nОценки профильных специалистов:\n${specialistNotes}` : '',
              '\nВерни строго JSON по схеме NODE_VERDICT.',
            ]
              .filter(Boolean)
              .join('\n'),
            jsonMode: true,
            jsonSchema: NODE_VERDICT_JSON_SCHEMA,
            signal,
            timeoutMs: 300000,
          },
          formatFeedText: (res) => {
            const p = res?.parsedJson || extractJsonPayload(res?.text) || {};
            if (!p.verdict && !p.status) return String(res?.text || '').trim();
            const stEmoji = p.status === 'winner' ? '🏆 Лидер' : p.status === 'dead' ? '☠️ Тупик' : '🟢 Перспективна';
            const metricsStr = normalizeLabMetrics(p.metrics)
              .map((m) => `${m.label}: ${m.value}`)
              .join(' · ');
            const childrenNames = Array.isArray(p.spawnChildren)
              ? p.spawnChildren.map((c) => c?.title).filter(Boolean)
              : [];
            const prunedCount = Array.isArray(p.pruneNodeIds) ? p.pruneNodeIds.length : 0;
            return {
              summary: `${stEmoji}: ${p.verdict || node.title}`.slice(0, 220),
              text: [
                `Статус: ${stEmoji}`,
                p.verdict || '',
                p.deadReason ? `Причина остановки: ${p.deadReason}` : '',
                metricsStr ? `Метрики: ${metricsStr}` : '',
                childrenNames.length ? `Новые подгипотезы: ${childrenNames.join('; ')}` : '',
                prunedCount > 0 ? `Закрыто дублей/устаревших из очереди: ${prunedCount}` : '',
              ]
                .filter(Boolean)
                .join('\n'),
            };
          },
        });
      }
    );
    if (this._leadSeenNodeIds) {
      const seenKey = `${lab.id}::${usedVerdictSlotKey}`;
      const mergedSeen = new Set(this._leadSeenNodeIds.get(seenKey) || []);
      for (const n of freshLabForVerdict.nodes || []) mergedSeen.add(n.id);
      this._leadSeenNodeIds.set(seenKey, mergedSeen);
    }

    let parsed = leadRes?.parsedJson || extractJsonPayload(leadRes?.text) || {};
    if ((!['promising', 'winner', 'dead'].includes(parsed.status) || !parsed.verdict) && String(leadRes?.text || '').trim()) {
      try {
        const repairRes = await this._runAgentStep({
          lab,
          node,
          cycle: curCycle,
          phaseKey: 'verdict',
          phaseStep: phaseTotal,
          phaseTotal,
          stage: `Восстановление JSON вердикта: ${node.title}`,
          kind: 'verdict',
          role: 'lead',
          roleName: baseRoles.lead?.name || 'Тимлид Neon',
          icon: baseRoles.lead?.avatar || '👑',
          provider: leadActorNode.provider,
          model:
            leadActorNode.provider === 'antigravity'
              ? deriveLabStepModel(cfg.teamModel, 'low', this.agyClient?.modelsCache?.models)
              : leadActorNode.model,
          runArgs: {
            staticPrefix: 'Преобразуй ответ Тимлида в валидный JSON строго по схеме NODE_VERDICT.',
            prompt: `Гипотеза: ${node.title}\nИсходный ответ:\n${String(leadRes.text).slice(0, 6000)}\n\nВерни строго JSON по схеме NODE_VERDICT.`,
            jsonMode: true,
            jsonSchema: NODE_VERDICT_JSON_SCHEMA,
            signal,
            timeoutMs: 90000,
          },
        });
        const repaired = repairRes?.parsedJson || extractJsonPayload(repairRes?.text);
        if (repaired && (repaired.status || repaired.verdict)) {
          parsed = repaired;
        }
      } catch (repairErr) {
        if (repairErr?.name === 'AbortError' || isFatalAuthOrGeoError(repairErr)) throw repairErr;
      }
    }
    parsed = enforceWinnerReproducibility(parsed, {
      isGpu: isGpuPipelineNode && lab.computeProfile === 'gpu',
      codeEnabled: Boolean(lab.codeEnabled),
      phaseBCompleted,
      completedSeedsCount: expDirForMetrics ? loadSeedCheckpoints(expDirForMetrics).seeds.length : 0,
      verifiedMetrics,
      baselineMetrics: latestLabAfterMetrics.baselineMetrics,
      baselineRegistry: latestLabAfterMetrics.baselineRegistry || baselineRegistry,
      reviewTier,
      fastScreenCutoff,
    });
    const status = ['promising', 'winner', 'dead'].includes(parsed.status) ? parsed.status : 'promising';
    const expPrefix = `experiments/${node.id}`;
    const diskFiles = this._listNodeExperimentFiles(effectiveWorktreePath, node.id);
    const nodeFiles = [
      ...new Set([
        ...changedFiles.filter((f) => f.startsWith(expPrefix) || f.includes(node.id)),
        ...diskFiles,
      ]),
    ];

    const mergedMetrics = normalizeLabMetrics(
      Array.isArray(parsed.metrics) && parsed.metrics.length > 0
        ? parsed.metrics
        : verifiedMetrics?.items?.map((m) => ({ label: m.label, value: m.value })) || []
    );
    this.store.updateNode(lab.id, node.id, {
      status,
      exclusiveWinner: lab.goalMode !== 'multi',
      deadReason: status === 'dead' ? parsed.deadReason || parsed.verdict || 'Тупиковая ветка' : '',
      verdict: parsed.verdict || leadRes?.text?.slice(0, 1200) || '',
      metrics: mergedMetrics,
      ...(verifiedMetrics ? { verifiedMetrics } : {}),
      qaCritique: String(qaRes?.text || '').slice(0, 1800),
      files: nodeFiles.length ? nodeFiles : changedFiles.slice(0, 12),
      execLog: devReport.slice(0, 6000),
      funnelPhase: fastScreenCutoff ? 'fast_screen_cutoff' : phaseBCompleted ? 'full_confirm' : '',
      phaseBCompleted,
      fastPathReview: isFastPathReview,
      appendDiscussion: {
        role: 'lead',
        name: 'Тимлид Neon',
        text: parsed.verdict || leadRes?.text?.slice(0, 1200) || '',
      },
    });
    const autoMemPatch = {
      ...(parsed.memoryPatch && typeof parsed.memoryPatch === 'object' ? parsed.memoryPatch : {}),
    };
    if (status === 'dead') {
      autoMemPatch.addBarriers = [
        ...(Array.isArray(autoMemPatch.addBarriers) ? autoMemPatch.addBarriers : []),
        compressTelegraph(`${node.title}: ${parsed.deadReason || parsed.verdict || ''}`, {
          tag: node.id,
          maxChars: 260,
        }),
      ];
    } else if (status === 'winner') {
      autoMemPatch.addBuildingBlocks = [
        ...(Array.isArray(autoMemPatch.addBuildingBlocks) ? autoMemPatch.addBuildingBlocks : []),
        compressTelegraph(`${node.title}: ${parsed.verdict || ''}`, {
          tag: node.id,
          maxChars: 260,
        }),
      ];
    }
    const nextMemory = mergeLabMemory(this.store.getLab(lab.id).memory, autoMemPatch);
    this.store.updateLab(lab.id, { memory: nextMemory });

    if (status === 'winner' && lab.goalMode === 'multi') {
      const supersededList = consolidateMultiWinners(this.store.getLab(lab.id));
      for (const item of supersededList) {
        this.store.updateNode(lab.id, item.nodeId, { supersededBy: item.supersededBy });
      }
    }

    if (Array.isArray(parsed.pruneNodeIds) && parsed.pruneNodeIds.length > 0) {
      applyLabPruneNodes(
        this.store,
        lab.id,
        parsed.pruneNodeIds,
        node.id,
        parsed.pruneReason || 'Закрыто как дубликат / заменено более сильным решением',
        parsed.pruneReasons || null
      );
    }

    if (Array.isArray(parsed.spawnChildren) && parsed.spawnChildren.length > 0) {
      const labSnap = this.store.getLab(lab.id);
      const deadEnds = (labSnap.nodes || []).filter((n) => n.status === 'dead');
      const existing = [...(labSnap.nodes || [])];
      const liveParent =
        status !== 'dead'
          ? node
          : labSnap.nodes.find((n) => (node.parentIds || []).includes(n.id) && n.status !== 'dead') ||
            labSnap.nodes.find((n) => n.id === 'n-root');
      const baseParentId = liveParent?.id || null;
      const baseDepth = Number(liveParent?.depth || 0);

      for (const ch of parsed.spawnChildren.slice(0, maxChildren)) {
        if (!baseParentId) break;
        const curLab = this.store.getLab(lab.id);
        if (curLab.nodes.length >= Number(curLab.maxNodes || 40)) break;
        if (baseDepth + 1 > Number(curLab.maxDepth || 5)) break;
        if (!ch || !ch.title) continue;

        const parentIds = [baseParentId];
        if (ch.hybridWithNodeId) {
          const second = curLab.nodes.find((n) => n.id === ch.hybridWithNodeId && n.status !== 'dead');
          if (second && second.id !== baseParentId) parentIds.push(second.id);
        }
        const childEdgeKind = parentIds.length > 1 ? 'hybrid' : String(ch.edgeKind || '');
        const isSelfLab = Boolean(this._resolveLabProject(curLab)?.isSelf || curLab.contextMode === 'self');
        const filterRes = evaluateCalibratedFilter(
          {
            title: ch.title,
            hypothesis: ch.hypothesis || ch.title,
            parentId: baseParentId,
            parentIds,
            edgeKind: childEdgeKind,
            targetFiles: Array.isArray(ch.targetFiles) ? ch.targetFiles : [],
            checkCmd: String(ch.checkCmd || ''),
          },
          {
            deadEnds,
            existing,
            contextMode: curLab.contextMode,
            isSelf: isSelfLab,
            isDev: false,
            edgeKind: childEdgeKind,
            minVerifiability: 0.3,
          }
        );
        if (!filterRes.pass) continue;

        try {
          const added = this.store.addNode(lab.id, {
            parentIds,
            title: ch.title,
            hypothesis: ch.hypothesis || ch.title,
            authorRole: ch.authorRole || 'lead',
            authorName: 'Тимлид Neon',
            priority: ch.priority === 'high' ? 'high' : 'normal',
            targetFiles: Array.isArray(ch.targetFiles) ? ch.targetFiles : [],
            edgeKind:
              parentIds.length > 1
                ? 'hybrid'
                : ch.edgeKind === 'deepen'
                  ? 'deepen'
                  : 'branch',
          });
          existing.push(added);
        } catch {
          // ignore node cap/depth refusal cleanly
        }
      }
    }

    if (status === 'dead') {
      pruneOrphanQueuedNodes(this.store, lab.id);
    }
    const stoppedBranchIds = applyStoppingRuleToQueuedBranches(this.store, lab.id, {
      noiseThresholdPct: Number(cfg?.labDiminishingReturnsPct ?? 0.15),
    });
    if (stoppedBranchIds.length > 0) {
      this.store.recordHealthStat?.(lab.id, { stoppingRulePrunedIncrement: stoppedBranchIds.length });
    }
    if (effectiveWorktreePath && lab.codeEnabled) {
      await this._withWorktreeLock(effectiveWorktreePath, async () => {
        rebuildSharedIndex(effectiveWorktreePath, this.store.getLab(lab.id));
      }).catch(() => {});
    }

    const totalCycleMs = Math.max(0, Date.now() - nodeCycleStartedAt);
    const activeCycleMs = Math.max(0, totalCycleMs - gpuQueueWaitMs);
    const llmWaitMs = Math.max(0, activeCycleMs - gpuComputeMs);
    this.store.recordHealthStat?.(lab.id, { gpuComputeMs, gpuQueueWaitMs, llmWaitMs });

    const nextCycle = Number(this.store.getLab(lab.id).completedCycles || 0) + 1;
    this.store.updateLab(lab.id, { completedCycles: nextCycle });
    const latest = this.store.getLab(lab.id);
    const summary = rebuildLabSummaryData(latest, {
      executive: parsed.executive,
      nextSuggestions: parsed.nextSuggestions,
    });
    this.store.updateLab(lab.id, { summary });

    const projForSync = this._resolveLabProject(latest);
    if (projForSync && this.knowledgeStore) {
      const memPatchPayload = {
        addRules: Array.isArray(parsed.memoryPatch?.addRules) ? parsed.memoryPatch.addRules : [],
        addBarriers: [...(Array.isArray(parsed.memoryPatch?.addBarriers) ? parsed.memoryPatch.addBarriers : [])],
        addBuildingBlocks: [
          ...(Array.isArray(parsed.memoryPatch?.addBuildingBlocks) ? parsed.memoryPatch.addBuildingBlocks : []),
        ],
        addEnvQuirks: Array.isArray(parsed.memoryPatch?.addEnvQuirks) ? parsed.memoryPatch.addEnvQuirks : [],
        keyFiles: [],
      };
      if (status === 'dead') {
        memPatchPayload.addBarriers.push(
          compressTelegraph(`${node.title}: ${String(parsed.deadReason || parsed.verdict || '')}`, {
            tag: node.id,
            maxChars: 260,
          })
        );
      } else if (status === 'winner') {
        memPatchPayload.addBuildingBlocks.push(
          compressTelegraph(`${node.title}: ${String(parsed.verdict || '')}`, {
            tag: node.id,
            maxChars: 260,
          })
        );
      }
      const hasAnyMemUpdate =
        memPatchPayload.addRules.length ||
        memPatchPayload.addBarriers.length ||
        memPatchPayload.addBuildingBlocks.length ||
        memPatchPayload.addEnvQuirks.length ||
        memPatchPayload.keyFiles.length;
      if (hasAnyMemUpdate) {
        try {
          const knRes = await this.knowledgeStore.patch(
            { id: projForSync.id, path: projForSync.repoPath, name: projForSync.name },
            memPatchPayload,
            {
              updatedBy: `session:${lab.id}`,
              source: { kind: 'session', sessionId: lab.id, nodeId: node.id },
            }
          );
          if (knRes?.changed) {
            this.knowledgeStore
              .exportToProjectRepo(
                { id: projForSync.id, path: projForSync.repoPath, name: projForSync.name },
                this._storageCfg()
              )
              .catch(() => {});
            this._emit('knowledge_updated', { projectId: projForSync.id, knowledge: knRes.knowledge });
          }
        } catch {
          // ignore non-fatal knowledge write errors
        }
      }
    }

    const updatedNodeAfter = this.store.getLab(lab.id).nodes.find((n) => n.id === node.id) || node;
    await this._syncBoardFromSessionOutcome(this.store.getLab(lab.id), {
      parsed,
      node: updatedNodeAfter,
      isConclude: false,
    });
    return { activeCycleMs };
  }

  async _runAutoRebranch(lab, signal) {
    if (!lab || Number(lab.nodes?.length || 0) >= Number(lab.maxNodes || 40)) return 0;
    const cfg = loadConfig();
    const maxDepth = Number(lab.maxDepth || 5);
    const liveParents = (lab.nodes || [])
      .filter((n) => n.status !== 'dead' && n.status !== 'queued' && Number(n.depth || 0) < maxDepth)
      .sort((a, b) => {
        const rank = { winner: 0, promising: 1, root: 2 };
        return (rank[a.status] ?? 3) - (rank[b.status] ?? 3);
      });
    if (!liveParents.length) return 0;

    const ctxBlock = await this._buildProjectContextBlock(lab);
    const seedProjectMemoryBlock = await this._buildProjectMemoryBlock(lab, 2000, `${lab.goal || ''} ${lab.criteria || ''}`.slice(0, 320));
    const parentsSummary = liveParents
      .slice(0, 8)
      .map((n) => `- ${n.id} [${n.status}, depth=${Number(n.depth || 0)}]: ${n.title}`)
      .join('\n');
    const deadSummary = (lab.nodes || [])
      .filter((n) => n.status === 'dead')
      .slice(-8)
      .map((n) => `- ${n.title}: ${String(n.deadReason || n.verdict || '').slice(0, 140)}`)
      .join('\n');
    const suggestions = Array.isArray(lab.summary?.nextSuggestions)
      ? lab.summary.nextSuggestions.map((s) => `- ${s}`).join('\n')
      : '';

    const allTreeTitles = formatCompactTreeTitles(lab.nodes, '', 60, 20);
    const rebranchSharedStatic = [
      'R&D Лаборатория Quorum. Все рассуждения опираются на проверяемые факты и замеры без заглядывания в будущее.',
      ctxBlock,
    ]
      .filter(Boolean)
      .join('\n\n');
    const { baseRoles } = await this._getCustomLabSpecialists(lab);
    const rebranchActorHigh = this._resolveLabActorRunConfig(baseRoles.lead, cfg.chairmanModel, '');
    const rebranchLeadHighKey = `${lab.id}::${rebranchActorHigh.provider}::${rebranchActorHigh.model}`;
    const warmRebranchConvId = resolveResumeCandidate(this._leadResumeMap, rebranchLeadHighKey, {
      maxUses: LEAD_RESUME_MAX_USES,
      maxCtxTokens: LEAD_RESUME_MAX_CTX,
    });
    const rebranchEffort = warmRebranchConvId ? '' : 'medium';
    const rebranchActor = this._resolveLabActorRunConfig(baseRoles.lead, cfg.chairmanModel, rebranchEffort);
    const rebranchModel =
      rebranchEffort && rebranchActor.provider === 'antigravity'
        ? deriveLabStepModel(rebranchActor.model, rebranchEffort, this.agyClient?.modelsCache?.models)
        : rebranchActor.model;
    const rebranchKey = `${lab.id}::${rebranchActor.provider}::${rebranchModel}`;
    const rebranchPrevRec = this._leadResumeMap?.get(rebranchKey) || null;
    const rebranchConvId = resolveResumeCandidate(this._leadResumeMap, rebranchKey, {
      maxUses: LEAD_RESUME_MAX_USES,
      maxCtxTokens: LEAD_RESUME_MAX_CTX,
    });
    let res;
    try {
      res = await this._runAgentStep({
        lab,
        node: liveParents[0],
        cycle: Number(lab.completedCycles || 0) + 1,
        phaseKey: 'rebranch',
        phaseStep: 1,
        phaseTotal: 1,
        stage: 'Пополнение дерева гипотез (Auto-Rebranch)',
        kind: 'thought',
        role: 'lead',
        roleName: baseRoles.lead?.name || 'Тимлид Neon',
        icon: baseRoles.lead?.avatar || '👑',
        provider: rebranchActor.provider,
        model: rebranchModel,
        runArgs: {
          staticPrefix: rebranchSharedStatic,
          resumeConversationId: rebranchConvId,
          systemPrompt:
            'Ты Тимлид Neon — научный руководитель R&D Лаборатории. Очередь ветвей опустела, но цели и витки ещё не исчерпаны. Либо породи 1-3 лёгких (<15 сек теста!) недублирующих ветви от живых родителей, либо поставь done:true если ВСЕ критерии уже полностью доказаны.',
          prompt: [
            seedProjectMemoryBlock,
            lab.summary?.executive ? `Текущее саммари:\n${String(lab.summary.executive).slice(0, 2200)}` : '',
            `\nЖивые узлы-кандидаты в родители (макс. глубина ${maxDepth}):\n${parentsSummary}`,
            !rebranchConvId && allTreeTitles ? `\nВсе узлы дерева (не дублируй):\n${allTreeTitles}` : '',
            suggestions ? `\nРекомендации команды:\n${suggestions}` : '',
            deadSummary ? `\nОтброшенные тупики (учитывать ограничения, не повторять):\n${deadSummary}` : '',
            '\nСформируй 1-3 компактные, быстрые (<15с) проверяемые подгипотезы для продолжения работы до целевых витков. Верни строго JSON по схеме REBRANCH.',
          ]
            .filter(Boolean)
            .join('\n'),
          jsonMode: true,
          jsonSchema: REBRANCH_JSON_SCHEMA,
          signal,
          timeoutMs: 240000,
        },
        formatFeedText: (r) => {
          const p = r?.parsedJson || extractJsonPayload(r?.text) || {};
          if (p.done) return { summary: 'Все критерии полностью закрыты', text: p.reason || 'Auto-Rebranch: цели достигнуты.' };
          const hs = Array.isArray(p.hypotheses) ? p.hypotheses : [];
          return {
            summary: `Auto-Rebranch: добавлено до ${hs.length} новых ветвей для продолжения`,
            text: hs.map((h, i) => `${i + 1}. **${h.title}** — ${h.hypothesis}`).join('\n') || String(r?.text || ''),
          };
        },
      });
      recordResumeSession(this._leadResumeMap, rebranchKey, res, rebranchPrevRec, { usedConvId: rebranchConvId });
    } catch (err) {
      if (err?.name === 'AbortError' || isFatalAuthOrGeoError(err)) throw err;
      return 0;
    }

    const parsed = res?.parsedJson || extractJsonPayload(res?.text) || {};
    if (parsed.done || !Array.isArray(parsed.hypotheses) || parsed.hypotheses.length === 0) {
      return 0;
    }

    let addedCount = 0;
    const snap = this.store.getLab(lab.id);
    const deadEnds = (snap.nodes || []).filter((n) => n.status === 'dead');
    const existing = [...(snap.nodes || [])];
    const byId = new Map(existing.map((n) => [n.id, n]));

    for (const h of parsed.hypotheses.slice(0, 3)) {
      const curLab = this.store.getLab(lab.id);
      if (curLab.nodes.length >= Number(curLab.maxNodes || 40)) break;
      if (!h || !h.title || !h.hypothesis) continue;

      let parent = h.parentId ? byId.get(h.parentId) : null;
      if (!parent || parent.status === 'dead' || Number(parent.depth || 0) >= maxDepth) {
        parent = liveParents[0];
      }
      if (!parent) break;

      const isSelfLab = Boolean(this._resolveLabProject(curLab)?.isSelf || curLab.contextMode === 'self');
      const filterRes = evaluateCalibratedFilter(
        {
          title: h.title,
          hypothesis: h.hypothesis,
          parentId: parent.id,
          targetFiles: Array.isArray(h.targetFiles) ? h.targetFiles : [],
          checkCmd: String(h.checkCmd || ''),
        },
        {
          deadEnds,
          existing,
          contextMode: curLab.contextMode,
          isSelf: isSelfLab,
          minVerifiability: 0.25,
        }
      );
      if (!filterRes.pass) continue;

      const parentIds = [parent.id];
      if (h.hybridWithNodeId) {
        const second = byId.get(h.hybridWithNodeId);
        if (second && second.status !== 'dead' && second.id !== parent.id) {
          parentIds.push(second.id);
        }
      }
      try {
        const added = this.store.addNode(lab.id, {
          parentIds,
          title: h.title,
          hypothesis: h.hypothesis,
          targetFiles: Array.isArray(h.targetFiles) ? h.targetFiles : [],
          authorRole: 'lead',
          authorName: 'Тимлид Neon',
          priority: h.priority === 'high' ? 'high' : 'normal',
          edgeKind: parentIds.length > 1 ? 'hybrid' : 'branch',
        });
        existing.push(added);
        byId.set(added.id, added);
        addedCount += 1;
      } catch {
        // ignore cap/depth refusal
      }
    }
    return addedCount;
  }

  _maybeRunTournamentCrossover(labId) {
    if (this._crossoverInFlight?.has(labId)) {
      return this.store.getLab(labId);
    }
    this._crossoverInFlight?.add(labId);
    let prevLastCross = null;
    let markedCycle = false;
    try {
      const refreshed = this.store.getLab(labId);
      if (Number(refreshed.nodes?.length || 0) >= Number(refreshed.maxNodes || 40)) {
        return refreshed;
      }
      const crossPair = selectTournamentCrossoverPair(refreshed, { everyCycles: 6 });
      if (!crossPair) return refreshed;
      prevLastCross = Number(refreshed.lastCrossoverCycle || 0);
      this.store.updateLab(labId, { lastCrossoverCycle: Number(refreshed.completedCycles || 0) });
      markedCycle = true;
      const crossRes = this.createCrossoverNode(labId, crossPair.parentA.id, crossPair.parentB.id, { auto: true });
      const tcEntry = this.store.appendFeed(labId, {
        cycle: Number(refreshed.completedCycles || 0),
        nodeId: crossRes.node.id,
        stage: `🧬 Tournament Crossover: ${crossPair.parentA.title} × ${crossPair.parentB.title}`.slice(0, 120),
        role: 'lead',
        roleName: 'Тимлид Neon',
        icon: '🧬',
        kind: 'thought',
        summary: `Автоскрещивание 2 сильнейших веток: ${crossPair.parentA.id} × ${crossPair.parentB.id}`,
        text: `Создан гибрид «${crossRes.node.title}» (${crossRes.node.id}) из [${crossPair.parentA.id}] и [${crossPair.parentB.id}] с обязательной абляцией.`,
      });
      if (tcEntry) {
        this._emit('lab_feed', { labId, entry: tcEntry, activeRun: this.getActiveRunStatus(labId) });
      }
      return this.store.getLab(labId);
    } catch {
      if (markedCycle && prevLastCross !== null) {
        try {
          this.store.updateLab(labId, { lastCrossoverCycle: prevLastCross });
        } catch {
          // ignore rollback errors
        }
      }
      return this.store.getLab(labId);
    } finally {
      this._crossoverInFlight?.delete(labId);
    }
  }

  async _runSlidingNodePool(
    labId,
    firstNode,
    signal,
    ctx = null,
    { loopStartedAt = Date.now(), startTokens = 0, startNeonCalls = 0 } = {}
  ) {
    const inFlight = new Map();
    let wakeResolve = null;
    let firstError = null;
    const wake = () => {
      if (wakeResolve) {
        const fn = wakeResolve;
        wakeResolve = null;
        fn();
      }
    };
    if (ctx) ctx._wakePool = wake;

    const launchNode = (curLab, nodeObj) => {
      const nodeStartedAt = Date.now();
      const taskPromise = Promise.resolve()
        .then(() => this._runNodeCycle(curLab, nodeObj, signal, ctx))
        .then((cycleRes) => {
          try {
            const measuredMs =
              cycleRes && Number.isFinite(Number(cycleRes.activeCycleMs)) && Number(cycleRes.activeCycleMs) >= 0
                ? Number(cycleRes.activeCycleMs)
                : Date.now() - nodeStartedAt;
            this.store.recordHealthStat?.(labId, { cycleDurationMs: measuredMs });
            const refreshed = this._maybeRunTournamentCrossover(labId);
            if ((refreshed.contextMode === 'project' && refreshed.repoPath) || refreshed.projectId) {
              const syncRepoPath = this._resolveLabProject(refreshed)?.repoPath || refreshed.repoPath || '';
              syncLabToProjectQuorum(refreshed, syncRepoPath, this._storageCfg()).catch(() => {});
            }
            this._emit('lab_updated', { lab: refreshed, labs: this.listLabs() });
            this._emit('lab_summary_updated', { labId, summary: refreshed.summary });
          } catch {
            // ignore if lab removed
          }
        })
        .catch((err) => {
          if (!firstError) firstError = err;
        })
        .finally(() => {
          inFlight.delete(nodeObj.id);
          wake();
        });
      inFlight.set(nodeObj.id, taskPromise);
    };

    const fillSlots = (initialNode = null) => {
      let pendingInitial = initialNode;
      while (!firstError && !ctx?.abortRequested && !ctx?.softPauseRequested && !signal?.aborted) {
        const curLab = this.store.getLab(labId);
        const cap = resolveEffectivePipelineConcurrency(curLab);
        if (inFlight.size >= cap) break;

        const completedPlusActive = Number(curLab.completedCycles || 0) + inFlight.size;
        if (shouldPauseLabAfterCycle(completedPlusActive, curLab.targetCycles)) break;

        const cfg = loadConfig();
        const budgetLimits = normalizeBudgetLimits(
          curLab.budget || {
            maxTokens: cfg.maxRunTokens,
            maxDurationMs: cfg.maxRunDurationMs,
            maxNeonCalls: cfg.maxNeonCalls,
          }
        );
        const feedEntries = Array.isArray(curLab.feed) ? curLab.feed : [];
        const rawCurTokens = Number(curLab.telemetryTotals?.totalTokens ?? computeLabTelemetry(curLab).totalTokens ?? 0);
        const rawCurNeonCalls = Number(curLab.telemetryTotals?.neonCalls ?? feedEntries.filter((f) => f.role === 'lead').length);
        const hasExplicitLabBudget = Boolean(
          curLab.budget &&
            typeof curLab.budget === 'object' &&
            (Number(curLab.budget.maxTokens ?? curLab.budget.maxRunTokens ?? 0) > 0 ||
              Number(curLab.budget.maxDurationMs ?? curLab.budget.maxRunDurationMs ?? 0) > 0 ||
              Number(curLab.budget.maxNeonCalls ?? 0) > 0)
        );
        const usePerRunDelta = !hasExplicitLabBudget || curLab.budget?.scope === 'run';
        const budgetCheck = checkBudgetStatus({
          usedTokens: usePerRunDelta ? Math.max(0, rawCurTokens - startTokens) : rawCurTokens,
          elapsedMs: Math.max(0, Date.now() - loopStartedAt),
          neonCalls: usePerRunDelta ? Math.max(0, rawCurNeonCalls - startNeonCalls) : rawCurNeonCalls,
          limits: budgetLimits,
        });
        if (budgetCheck.exceeded) break;

        let cand = null;
        if (pendingInitial && !inFlight.has(pendingInitial.id)) {
          cand = pendingInitial;
          pendingInitial = null;
        } else {
          pendingInitial = null;
          cand = selectNextLabNode(curLab, new Set(inFlight.keys()), {
            noiseThresholdPct: Number(cfg?.labDiminishingReturnsPct ?? 0.15),
          });
        }
        if (!cand) break;
        launchNode(curLab, cand);
      }
    };

    try {
      fillSlots(firstNode);
      while (inFlight.size > 0) {
        if (firstError) break;
        const wakePromise = new Promise((res) => {
          wakeResolve = res;
        });
        await Promise.race([...inFlight.values(), wakePromise]);
        if (!firstError) {
          fillSlots(null);
        }
      }
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
      }
      if (firstError) throw firstError;
    } finally {
      if (ctx && ctx._wakePool === wake) {
        ctx._wakePool = null;
      }
      wakeResolve = null;
    }
  }

  async _runLoop(labId, signal, runCtx = null) {
    const ctx = runCtx || this.activeRuns.get(labId) || null;
    let consecutiveRebranches = 0;
    let totalRebranches = 0;
    let consecutiveCycleErrors = 0;
    const loopStartedAt = Date.now();
    const initialLab = this.store.getLab(labId);
    const startTokens = Number(initialLab?.telemetryTotals?.totalTokens ?? computeLabTelemetry(initialLab).totalTokens ?? 0);
    const startNeonCalls = Number(
      initialLab?.telemetryTotals?.neonCalls ??
        (Array.isArray(initialLab?.feed) ? initialLab.feed.filter((f) => f.role === 'lead').length : 0)
    );
    try {
      while (!ctx?.abortRequested && !ctx?.softPauseRequested && !signal?.aborted) {
        const lab = this.store.getLab(labId);
        if (shouldPauseLabAfterCycle(lab.completedCycles, lab.targetCycles)) {
          break;
        }
        const cfg = loadConfig();
        const budgetLimits = normalizeBudgetLimits(
          lab.budget || {
            maxTokens: cfg.maxRunTokens,
            maxDurationMs: cfg.maxRunDurationMs,
            maxNeonCalls: cfg.maxNeonCalls,
          }
        );
        const feedEntries = Array.isArray(lab.feed) ? lab.feed : [];
        const rawCurTokens = Number(lab.telemetryTotals?.totalTokens ?? computeLabTelemetry(lab).totalTokens ?? 0);
        const rawCurNeonCalls = Number(lab.telemetryTotals?.neonCalls ?? feedEntries.filter((f) => f.role === 'lead').length);
        const hasExplicitLabBudget = Boolean(
          lab.budget &&
            typeof lab.budget === 'object' &&
            (Number(lab.budget.maxTokens ?? lab.budget.maxRunTokens ?? 0) > 0 ||
              Number(lab.budget.maxDurationMs ?? lab.budget.maxRunDurationMs ?? 0) > 0 ||
              Number(lab.budget.maxNeonCalls ?? 0) > 0)
        );
        const usePerRunDelta = !hasExplicitLabBudget || lab.budget?.scope === 'run';
        const budgetCheck = checkBudgetStatus({
          usedTokens: usePerRunDelta ? Math.max(0, rawCurTokens - startTokens) : rawCurTokens,
          elapsedMs: Math.max(0, Date.now() - loopStartedAt),
          neonCalls: usePerRunDelta ? Math.max(0, rawCurNeonCalls - startNeonCalls) : rawCurNeonCalls,
          limits: budgetLimits,
        });
        if (budgetCheck.exceeded) {
          this.store.appendFeed(labId, {
            role: 'system',
            roleName: 'Система',
            icon: '⏸️',
            kind: 'error',
            text: `⏸ Лаборатория остановлена по лимиту бюджета: ${budgetCheck.reasons.join(', ')}.`,
          });
          this.store.updateLab(labId, { status: 'paused', activeNodeId: null });
          const pausedLab = this.store.getLab(labId);
          this._emit('lab_paused', { lab: pausedLab, labs: this.listLabs(), reason: 'budget_exceeded' });
          return;
        }
        if (ctx) {
          ctx.cycle = Number(lab.completedCycles || 0) + 1;
        }

        const cycleStartedAt = Date.now();
        let ranPool = false;
        try {
          if ((lab.nodes || []).length <= 1) {
            await this._runSeedCycle(lab, signal, ctx);
          } else {
            const nextNode = selectNextLabNode(lab, null, {
              noiseThresholdPct: Number(cfg?.labDiminishingReturnsPct ?? 0.15),
            });
            if (!nextNode) {
              const maxTotalRebranches = Math.max(4, Math.ceil((lab.targetCycles || 10) / 8));
              if (
                consecutiveRebranches < 3 &&
                totalRebranches < maxTotalRebranches &&
                Number(lab.nodes?.length || 0) < Number(lab.maxNodes || 40) &&
                Number(lab.completedCycles || 0) < Number(lab.targetCycles || 0)
              ) {
                const added = await this._runAutoRebranch(lab, signal);
                if (added > 0) {
                  consecutiveRebranches += 1;
                  totalRebranches += 1;
                  const updated = this.store.getLab(labId);
                  this._emit('lab_updated', { lab: updated, labs: this.listLabs() });
                  continue;
                }
              }
              if (Number(lab.completedCycles || 0) < Number(lab.targetCycles || 0)) {
                const emptyEntry = this.store.appendFeed(labId, {
                  cycle: Number(lab.completedCycles || 0),
                  stage: 'Завершение серии витков: очередь гипотез исчерпана',
                  role: 'system',
                  roleName: 'Система',
                  icon: '⏸️',
                  kind: 'summary',
                  text: `Очередь проверяемых гипотез исчерпана или достигнуты лимиты дерева (${lab.nodes?.length || 0}/${lab.maxNodes || 40} узлов). Лаборатория поставлена на паузу.`,
                });
                if (emptyEntry) {
                  this._emit('lab_feed', { labId, entry: emptyEntry, activeRun: this.getActiveRunStatus(labId) });
                }
              }
              break;
            }
            consecutiveRebranches = 0;
            ranPool = true;
            await this._runSlidingNodePool(labId, nextNode, signal, ctx, { loopStartedAt, startTokens, startNeonCalls });
          }
          consecutiveCycleErrors = 0;
          if (!ranPool) {
            this.store.recordHealthStat?.(labId, { cycleDurationMs: Date.now() - cycleStartedAt });
          }
        } catch (cycleErr) {
          if (cycleErr?.name === 'AbortError' || ctx?.abortRequested || signal?.aborted) {
            throw cycleErr;
          }
          if (isFatalAuthOrGeoError(cycleErr)) {
            const cur = this.store.getLab(labId);
            const runningNodeIds = new Set(
              (cur.nodes || []).filter((n) => n.status === 'running').map((n) => n.id)
            );
            if (cur.activeNodeId) runningNodeIds.add(cur.activeNodeId);
            for (const failedNodeId of runningNodeIds) {
              const activeN = (cur.nodes || []).find((n) => n.id === failedNodeId);
              if (!activeN) continue;
              const diskFiles = cur.worktreePath ? this._listNodeExperimentFiles(cur.worktreePath, failedNodeId) : [];
              this.store.updateNode(labId, failedNodeId, {
                status: 'queued',
                errorRetries: Number(activeN?.errorRetries || 0),
                ...(diskFiles.length ? { files: [...new Set([...(activeN?.files || []), ...diskFiles])] } : {}),
              });
            }
            if (ctx?.activeNodeIds) ctx.activeNodeIds.clear();
            this.store.updateLab(labId, { activeNodeIds: [] });
            throw cycleErr;
          }
          consecutiveCycleErrors += 1;
          this.store.recordHealthStat?.(labId, { cycleErrorIncrement: 1 });
          const cur = this.store.getLab(labId);
          const errMsg = cycleErr?.message || String(cycleErr);
          const runningNodeIds = new Set(
            (cur.nodes || []).filter((n) => n.status === 'running').map((n) => n.id)
          );
          if (cur.activeNodeId) runningNodeIds.add(cur.activeNodeId);
          for (const failedNodeId of runningNodeIds) {
            const activeN = (cur.nodes || []).find((n) => n.id === failedNodeId);
            if (!activeN) continue;
            const diskFiles = cur.worktreePath ? this._listNodeExperimentFiles(cur.worktreePath, failedNodeId) : [];
            const nextRetries = Number(activeN?.errorRetries || 0) + 1;
            const giveUpNode = nextRetries >= 3;
            this.store.updateNode(labId, failedNodeId, {
              status: giveUpNode ? 'dead' : 'queued',
              errorRetries: nextRetries,
              ...(giveUpNode
                ? { deadReason: `Повторяющиеся системные сбои при проверке (${nextRetries}/3): ${errMsg.slice(0, 180)}` }
                : {}),
              ...(diskFiles.length ? { files: [...new Set([...(activeN?.files || []), ...diskFiles])] } : {}),
            });
          }
          if (ctx?.activeNodeIds) ctx.activeNodeIds.clear();
          this.store.updateLab(labId, { activeNodeIds: [] });
          if (consecutiveCycleErrors >= 3) {
            throw cycleErr;
          }
          try {
            const entry = this.store.appendFeed(labId, {
              cycle: Number(cur.completedCycles || 0) + 1,
              nodeId: [...runningNodeIds][0] || cur.activeNodeId || null,
              stage: `Сбой витка (${consecutiveCycleErrors}/3 подряд), продолжаем…`,
              role: 'system',
              roleName: 'Система',
              icon: '⚠️',
              kind: 'error',
              summary: `Сбой витка (${consecutiveCycleErrors}/3): ${errMsg}`.slice(0, 220),
              text: `Виток прервался ошибкой: ${errMsg}. Узел возвращён в очередь (или закрыт после 3 попыток), через 15с переходим дальше.`,
            });
            if (entry) {
              this._emit('lab_feed', { labId, entry, activeRun: this.getActiveRunStatus(labId) });
            }
          } catch {
            // ignore
          }
          await abortableSleep(this._loopErrorCooldownMs, signal);
          continue;
        }

        const refreshed = ranPool ? this.store.getLab(labId) : this._maybeRunTournamentCrossover(labId);
        if ((refreshed.contextMode === 'project' && refreshed.repoPath) || refreshed.projectId) {
          const syncRepoPath = this._resolveLabProject(refreshed)?.repoPath || refreshed.repoPath || '';
          syncLabToProjectQuorum(refreshed, syncRepoPath, this._storageCfg()).catch(() => {});
        }
        this._emit('lab_updated', { lab: refreshed, labs: this.listLabs() });
        this._emit('lab_summary_updated', { labId, summary: refreshed.summary });
      }

      this.store.updateLab(labId, { status: 'paused', activeNodeId: null });
      const finalPaused = this.store.getLab(labId);
      if ((finalPaused.contextMode === 'project' && finalPaused.repoPath) || finalPaused.projectId) {
        const syncRepoPath = this._resolveLabProject(finalPaused)?.repoPath || finalPaused.repoPath || '';
        syncLabToProjectQuorum(finalPaused, syncRepoPath, this._storageCfg()).catch(() => {});
      }
      this._emit('lab_paused', { lab: finalPaused, labs: this.listLabs() });
    } catch (err) {
      const cur = this.store.getLab(labId);
      const resetIds = new Set(
        (cur.nodes || []).filter((n) => n && n.status === 'running').map((n) => n.id)
      );
      if (cur.activeNodeId) resetIds.add(cur.activeNodeId);
      for (const nid of Array.isArray(cur.activeNodeIds) ? cur.activeNodeIds : []) {
        if (nid) resetIds.add(nid);
      }
      for (const nid of resetIds) {
        try {
          const activeN = cur.nodes.find((n) => n.id === nid);
          const diskFiles = cur.worktreePath ? this._listNodeExperimentFiles(cur.worktreePath, nid) : [];
          if (activeN && activeN.status === 'running') {
            this.store.updateNode(labId, activeN.id, {
              status: 'queued',
              ...(diskFiles.length ? { files: [...new Set([...(activeN.files || []), ...diskFiles])] } : {}),
            });
          } else if (diskFiles.length) {
            this.store.updateNode(labId, nid, {
              files: [...new Set([...(activeN?.files || []), ...diskFiles])],
            });
          }
        } catch {
          // ignore
        }
      }
      if (ctx?.activeNodeIds) ctx.activeNodeIds.clear();
      if (err?.name === 'AbortError' || ctx?.abortRequested) {
        this.store.updateLab(labId, { status: 'paused', activeNodeIds: [] });
        this._emit('lab_paused', { lab: this.store.getLab(labId), labs: this.listLabs() });
      } else if (isFatalAuthOrGeoError(err)) {
        const errMsg = err?.message || String(err);
        try {
          const entry = this.store.appendFeed(labId, {
            cycle: Number(cur.completedCycles || 0) + 1,
            nodeId: [...resetIds][0] || cur.activeNodeId || null,
            stage: 'Пауза: ошибка доступа/VPN Antigravity',
            role: 'system',
            roleName: 'Система',
            icon: '⏸️',
            kind: 'summary',
            summary: `Внешний сбой доступа/VPN (${errMsg.slice(0, 140)}). Очередь сохранена.`,
            text: `Лаборатория поставлена на чистую паузу из-за ошибки доступа/геолокации/VPN: ${errMsg}\n\nПроверьте VPN и авторизацию Antigravity, затем нажмите «Продолжить» — все активные узлы сохранены в очереди (queued) без потери прогресса.`,
          });
          if (entry) {
            this._emit('lab_feed', { labId, entry, activeRun: this.getActiveRunStatus(labId) });
          }
        } catch {
          // ignore
        }
        this.store.updateLab(labId, { status: 'paused', activeNodeId: null, activeNodeIds: [], lastError: '' });
        this._emit('lab_paused', { lab: this.store.getLab(labId), labs: this.listLabs() });
      } else {
        const errMsg = err?.message || String(err);
        try {
          const entry = this.store.appendFeed(labId, {
            cycle: Number(cur.completedCycles || 0) + 1,
            nodeId: [...resetIds][0] || cur.activeNodeId || null,
            stage: 'Остановка витка из-за ошибки',
            role: 'system',
            roleName: 'Система',
            icon: '⚠️',
            kind: 'error',
            summary: errMsg.slice(0, 220),
            text: `Виток прервался ошибкой: ${errMsg}`,
          });
          if (entry) {
            this._emit('lab_feed', { labId, entry, activeRun: this.getActiveRunStatus(labId) });
          }
        } catch {
          // ignore
        }
        this.store.updateLab(labId, { status: 'error', activeNodeIds: [], lastError: errMsg });
        this._emit('lab_updated', { lab: this.store.getLab(labId), labs: this.listLabs() });
      }
    } finally {
      if (ctx) {
        ctx.abortRequested = false;
        ctx.softPauseRequested = false;
      }
      if (!ctx || this.activeRuns.get(labId) === ctx) {
        this.activeRuns.delete(labId);
      }
      this._emitLiveState(ctx || { labId }, 'idle');
    }
  }

  async concludeLab(labId) {
    if (this.activeRuns.has(labId)) {
      this.pauseLab(labId);
      await this._waitLabLoopStop(labId, 4000);
      if (this.activeRuns.has(labId)) {
        const err = new Error('Не удалось дождаться остановки цикла лаборатории перед финализацией');
        err.statusCode = 409;
        throw err;
      }
    }
    const cfg = loadConfig();
    const lab = this.store.getLab(labId);
    const snapshotSummary = rebuildLabSummaryData(lab);

    let executive = snapshotSummary.executive;
    let nextSuggestions = snapshotSummary.nextSuggestions;
    const ownsActiveRun = !this.activeRuns.has(labId);
    const proj = this._resolveLabProject(lab);
    const concludeCtx = ownsActiveRun
      ? {
          runId: labId,
          kind: 'lab',
          labId,
          labTitle: lab.title,
          projectId: lab.projectId || null,
          projectName: proj?.name || lab.projectName || '',
          cycle: Number(lab.completedCycles || 0),
          targetCycles: Number(lab.targetCycles || 0),
          nodeId: null,
          nodeTitle: lab.title,
          phaseKey: 'conclude',
          phaseStep: 1,
          phaseTotal: 1,
          stageKey: 'lab_concluding',
          stageLabel: '🏁 Подведение финальных итогов',
          activeRoles: [],
          activeAgents: [],
          startedAt: new Date().toISOString(),
          lastEventAt: new Date().toISOString(),
          lastDetail: 'Формирование итогового саммари…',
          controller: new AbortController(),
          abortRequested: false,
          softPauseRequested: false,
          pausing: false,
          lastProgressEmitAt: 0,
          loopPromise: null,
        }
      : null;
    if (concludeCtx) {
      this.activeRuns.set(labId, concludeCtx);
    }
    const concludeTask = (async () => {
      try {
        const { baseRoles } = await this._getCustomLabSpecialists(lab);
        const concludeActor = this._resolveLabActorRunConfig(baseRoles.lead, cfg.chairmanModel);
        const concludeLeadKey = `${lab.id}::${concludeActor.provider}::${concludeActor.model}`;
        const concludePrevRec = this._leadResumeMap?.get(concludeLeadKey) || null;
        const concludeConvId = resolveResumeCandidate(this._leadResumeMap, concludeLeadKey, {
          maxUses: LEAD_RESUME_MAX_USES,
          maxCtxTokens: LEAD_RESUME_MAX_CTX,
        });
        const concludeCtxBlock = await this._buildProjectContextBlock(lab).catch(() => '');
        const concludeEnvLine = formatEnvProfileForPrompt(lab.envProfile);
        const concludeStaticPrefix = [
          'R&D Лаборатория Quorum. Все рассуждения опираются на проверяемые факты и замеры без заглядывания в будущее.',
          concludeEnvLine,
          concludeCtxBlock,
        ]
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 28000);
        const res = await this._runAgentStep({
          lab,
          node: { id: 'n-root', title: lab.title },
          cycle: Number(lab.completedCycles || 0),
          phaseKey: 'conclude',
          phaseStep: 1,
          phaseTotal: 1,
          stage: 'Финальное резюме исследования',
          kind: 'summary',
          role: 'lead',
          roleName: baseRoles.lead?.name || 'Тимлид Neon',
          icon: baseRoles.lead?.avatar || '👑',
          provider: concludeActor.provider,
          model: concludeActor.model,
          runArgs: {
            staticPrefix: concludeStaticPrefix,
            resumeConversationId: concludeConvId,
            systemPrompt: 'Ты Тимлид Neon. Подведи чёткий финальный итог исследования для пользователя.',
            prompt: `Сформируй финальное резюме исследования "${lab.title}".\nЦель: ${lab.goal}\nТекущий черновик отчёта:\n${snapshotSummary.markdown.slice(0, 4000)}`,
            jsonMode: true,
            jsonSchema: FINAL_SUMMARY_JSON_SCHEMA,
            signal: concludeCtx?.controller?.signal || null,
            timeoutMs: 240000,
          },
          formatFeedText: (r) => {
            const p = r?.parsedJson || extractJsonPayload(r?.text) || {};
            if (!p.executive) return String(r?.text || '').trim();
            return { summary: p.executive.slice(0, 220), text: p.executive };
          },
        });
        recordResumeSession(this._leadResumeMap, concludeLeadKey, res, concludePrevRec, { usedConvId: concludeConvId });
        const parsed = res?.parsedJson || extractJsonPayload(res?.text) || {};
        if (parsed.executive) executive = parsed.executive;
        if (Array.isArray(parsed.nextSuggestions) && parsed.nextSuggestions.length) {
          nextSuggestions = parsed.nextSuggestions;
        }
        if (parsed.recommendedNodeId) {
          const exists = lab.nodes.find((n) => n.id === parsed.recommendedNodeId && n.id !== 'n-root' && n.status !== 'dead');
          if (exists) {
            this.store.updateNode(labId, exists.id, { status: 'winner' });
          }
        }
      } catch {
        // keep deterministic summary on fallback
      } finally {
        if (concludeCtx) {
          if (this.activeRuns.get(labId) === concludeCtx) {
            this.activeRuns.delete(labId);
          }
          this._emitLiveState(concludeCtx, 'idle');
        }
      }
    })();
    if (concludeCtx) {
      concludeCtx.loopPromise = concludeTask;
    }
    await concludeTask;

    const updatedLab = this.store.getLab(labId);
    const finalSummary = rebuildLabSummaryData(updatedLab, {
      executive,
      nextSuggestions,
      isFinal: true,
    });
    this.store.updateLab(labId, { status: 'concluded', activeNodeId: null, summary: finalSummary });

    const cfgRoot = path.resolve(cfg.worktreesDir);
    if (updatedLab.worktreePath && path.resolve(updatedLab.worktreePath).startsWith(cfgRoot + path.sep)) {
      await fsp.mkdir(updatedLab.worktreePath, { recursive: true });
      await fsp.writeFile(path.join(updatedLab.worktreePath, 'LAB_REPORT.md'), finalSummary.markdown, 'utf8');
    }

    const doneLab = this.store.getLab(labId);
    await this._syncBoardFromSessionOutcome(doneLab, { isConclude: true });
    if ((doneLab.contextMode === 'project' && doneLab.repoPath) || doneLab.projectId) {
      const syncRepoPath = this._resolveLabProject(doneLab)?.repoPath || doneLab.repoPath || '';
      await syncLabToProjectQuorum(doneLab, syncRepoPath, this._storageCfg()).catch(() => {});
    }
    this._emit('lab_concluded', { lab: doneLab, labs: this.listLabs() });
    return doneLab;
  }

  addManualNode(labId, payload) {
    const node = this.store.addNode(labId, {
      ...payload,
      authorRole: 'user',
      authorName: 'Вы',
      pinnedByUser: payload?.pinnedByUser !== undefined ? Boolean(payload.pinnedByUser) : true,
    });
    const lab = this.store.getLab(labId);
    this._emit('lab_updated', { lab, labs: this.listLabs() });
    return { node, lab };
  }

  createCrossoverNode(labId, parentIdA, parentIdB, opts = {}) {
    const lab = this.store.getLab(labId);
    const idA = String(parentIdA || '').trim();
    const idB = String(parentIdB || '').trim();
    if (!idA || !idB || idA === idB) {
      throw makeError('Для скрещивания нужно выбрать два разных проверенных узла', 400);
    }
    const parentA = (lab.nodes || []).find((n) => n.id === idA);
    const parentB = (lab.nodes || []).find((n) => n.id === idB);
    const isAliveValidated = (n) => n && n.id !== 'n-root' && (n.status === 'winner' || n.status === 'promising');
    if (!isAliveValidated(parentA) || !isAliveValidated(parentB)) {
      throw makeError('Скрещивать можно только проверенные живые узлы (winner / promising)', 400);
    }
    const title = String(
      opts.title || `Гибрид: ${String(parentA.title || idA).slice(0, 28)} × ${String(parentB.title || idB).slice(0, 28)}`
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
    const hypothesis = String(
      opts.hypothesis ||
        `Объединить сильные стороны «${parentA.title}» (${parentA.id}) и «${parentB.title}» (${parentB.id}) с обязательной абляцией ParentA vs ParentB vs Hybrid A×B.`
    ).trim();
    const node = this.store.addNode(labId, {
      parentIds: [parentA.id, parentB.id],
      edgeKind: 'hybrid',
      title,
      hypothesis,
      priority: 'high',
      pinnedByUser: Boolean(opts.pinnedByUser),
      authorRole: opts.auto ? 'lead' : 'user',
      authorName: opts.auto ? 'Тимлид Neon' : 'Вы',
    });
    const updated = this.store.getLab(labId);
    this._emit('lab_updated', { lab: updated, labs: this.listLabs() });
    return { node, lab: updated };
  }

  updateLabMemory(labId, patch = {}) {
    const lab = this.store.getLab(labId);
    const normList = (arr, cap) => {
      const out = [];
      const seen = new Set();
      for (const item of Array.isArray(arr) ? arr : []) {
        const s = String(item || '').replace(/\s+/g, ' ').trim().slice(0, 180);
        if (!s) continue;
        const k = s.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(s);
      }
      return out.slice(-cap);
    };
    const baseMem = lab.memory && typeof lab.memory === 'object'
      ? {
          envQuirks: [...(lab.memory.envQuirks || [])],
          provenBarriers: [...(lab.memory.provenBarriers || [])],
          workingBuildingBlocks: [...(lab.memory.workingBuildingBlocks || [])],
          notes: [...(lab.memory.notes || [])],
        }
      : { envQuirks: [], provenBarriers: [], workingBuildingBlocks: [], notes: [] };
    if (Array.isArray(patch.envQuirks)) baseMem.envQuirks = normList(patch.envQuirks, 10);
    if (Array.isArray(patch.provenBarriers)) baseMem.provenBarriers = normList(patch.provenBarriers, 16);
    if (Array.isArray(patch.workingBuildingBlocks)) baseMem.workingBuildingBlocks = normList(patch.workingBuildingBlocks, 12);
    if (Array.isArray(patch.notes)) baseMem.notes = normList(patch.notes, 16);

    const removeMatches = (arr, needles) => {
      const dropSet = new Set(
        needles
          .flat()
          .map((v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase())
          .filter(Boolean)
      );
      if (!dropSet.size) return arr;
      return arr.filter((x) => !dropSet.has(String(x || '').replace(/\s+/g, ' ').trim().toLowerCase()));
    };

    baseMem.envQuirks = removeMatches(baseMem.envQuirks, [
      patch.removeQuirk !== undefined ? [patch.removeQuirk] : [],
      Array.isArray(patch.removeQuirks) ? patch.removeQuirks : [],
      Array.isArray(patch.removeEnvQuirks) ? patch.removeEnvQuirks : [],
    ]);
    baseMem.provenBarriers = removeMatches(baseMem.provenBarriers, [
      patch.removeBarrier !== undefined ? [patch.removeBarrier] : [],
      Array.isArray(patch.removeBarriers) ? patch.removeBarriers : [],
    ]);
    baseMem.workingBuildingBlocks = removeMatches(baseMem.workingBuildingBlocks, [
      patch.removeBuildingBlock !== undefined ? [patch.removeBuildingBlock] : [],
      Array.isArray(patch.removeBuildingBlocks) ? patch.removeBuildingBlocks : [],
    ]);
    baseMem.notes = removeMatches(baseMem.notes, [
      patch.removeNote !== undefined ? [patch.removeNote] : [],
      Array.isArray(patch.removeNotes) ? patch.removeNotes : [],
    ]);

    const addQuirks = Array.isArray(patch.addQuirks) ? patch.addQuirks : patch.addEnvQuirks;
    const nextMemory = mergeLabMemory(baseMem, {
      ...(Array.isArray(addQuirks) ? { addEnvQuirks: addQuirks } : {}),
      ...(Array.isArray(patch.addBarriers) ? { addBarriers: patch.addBarriers } : {}),
      ...(Array.isArray(patch.addBuildingBlocks) ? { addBuildingBlocks: patch.addBuildingBlocks } : {}),
      ...(Array.isArray(patch.addNotes) ? { addNotes: patch.addNotes } : {}),
    });
    this.store.updateLab(labId, { memory: nextMemory });
    const latest = this.store.getLab(labId);
    this._emit('lab_updated', { lab: latest, labs: this.listLabs() });
    return { ok: true, memory: nextMemory, lab: latest };
  }

  updateNode(labId, nodeId, patch) {
    const node = this.store.updateNode(labId, nodeId, patch);
    const lab = this.store.getLab(labId);
    const summary = rebuildLabSummaryData(lab);
    this.store.updateLab(labId, { summary });
    const latest = this.store.getLab(labId);
    this._emit('lab_node_updated', { lab: latest, nodeId: node.id });
    return { node, lab: latest };
  }

  _buildExportArtifactDigest(lab, selectedNodes = [], maxTotalChars = 10000) {
    if (!lab?.worktreePath || !fs.existsSync(lab.worktreePath)) return '';
    const base = path.resolve(lab.worktreePath);
    const realBase = fs.realpathSync(base);
    const rawList = (Array.isArray(selectedNodes) ? selectedNodes : []).filter(Boolean);
    const isMulti = rawList.length > 1;
    const nodes = rawList.slice(0, isMulti ? 12 : 4);
    const filesPerNode = isMulti ? 4 : 2;
    const effectiveMaxChars = isMulti ? Math.max(maxTotalChars, 24000) : maxTotalChars;
    const chunks = [];
    let used = 0;

    for (const node of nodes) {
      const files = (Array.isArray(node.files) ? node.files : [])
        .slice()
        .sort((a, b) => Number(/\.test\./i.test(a)) - Number(/\.test\./i.test(b)))
        .slice(0, filesPerNode);
      for (const rel of files) {
        if (used >= effectiveMaxChars) break;
        try {
          const abs = path.resolve(base, String(rel || ''));
          const realFile = assertPathInside(abs, realBase, { allowEqual: false, mustExist: true });
          const raw = fs.readFileSync(realFile, 'utf8');
          const snippet = raw.slice(0, 2200).trim();
          if (!snippet) continue;
          const block = `#### ${rel} (${node.id})\n\`\`\`\n${snippet}${raw.length > 2200 ? '\n// ...' : ''}\n\`\`\``;
          if (used + block.length > effectiveMaxChars && chunks.length > 0) break;
          chunks.push(block);
          used += block.length;
        } catch {
          // ignore unreadable or unsafe paths
        }
      }
    }

    if (!chunks.length) return '';
    return `### Выдержки прототипов:\n${chunks.join('\n\n')}`;
  }

  _resolveLabProject(lab) {
    if (!lab || !this.officeStore) return null;
    if (lab.projectId) {
      try {
        const found = this.officeStore.getProject(lab.projectId);
        if (found) return found;
      } catch {
        return null;
      }
    }
    return null;
  }

  async exportToSwarm(labId, nodeId = '', { allWinners = false, nodeIds = [] } = {}) {
    const lab = this.store.getLab(labId);
    const winners = (lab.nodes || []).filter((n) => n.status === 'winner');
    const summary = lab.summary || rebuildLabSummaryData(lab);
    const pickedList = Array.isArray(nodeIds) && nodeIds.length > 0
      ? (lab.nodes || []).filter((n) => n.id !== 'n-root' && nodeIds.includes(n.id))
      : [];
    const batchNodes = pickedList.length > 0 ? pickedList : allWinners && !nodeId ? winners : [];

    let prompt = '';
    let picked = null;
    if (batchNodes.length > 0) {
      const digest = this._buildExportArtifactDigest(lab, batchNodes);
      const blocks = batchNodes.map((w, idx) => {
        const met = (w.metrics || []).map((m) => `${m.label}: ${m.value}`).join(', ');
        const files = (w.files || []).join(', ');
        return [
          `${idx + 1}. **${w.title}** (${w.id}, статус: ${w.status})`,
          w.verdict ? `   Вердикт: ${w.verdict}` : w.hypothesis ? `   Гипотеза: ${w.hypothesis}` : '',
          met ? `   Метрики: ${met}` : '',
          files ? `   Файлы прототипа: ${files}` : '',
        ]
          .filter(Boolean)
          .join('\n');
      });
      const label = pickedList.length > 0 ? 'выбранных R&D-решений' : 'победивших R&D-решений';
      prompt = [
        `Продолжи исследование и объедини/углуби пакет ${label} из Лаборатории «${lab.title}» (${batchNodes.length} шт.) в experiments/<nodeId>/:`,
        '',
        ...blocks,
        summary.executive ? `\nОбщее саммари лаборатории:\n${summary.executive}` : '',
        digest ? `\n${digest}` : '',
        lab.worktreePath
          ? `\nОтносительные пути исходных прототипов (experiments/<nodeId>/...) в worktree лаборатории ${lab.worktreePath}; ключевые фрагменты кода приложены выше.`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      picked = batchNodes[0];
    } else {
      picked =
        (nodeId && lab.nodes.find((n) => n.id === nodeId)) ||
        winners[0] ||
        lab.nodes.find((n) => n.status === 'promising') ||
        lab.nodes[0];
      const digest = this._buildExportArtifactDigest(lab, picked ? [picked] : []);

      prompt = [
        `Углуби и доведи R&D-прототип на базе решения из Лаборатории «${lab.title}» (строго внутри experiments/<nodeId>/):`,
        picked && picked.id !== 'n-root' ? `Выбранная ветка: ${picked.title}` : '',
        picked?.hypothesis ? `Гипотеза: ${picked.hypothesis}` : '',
        picked?.verdict ? `Вердикт/результат: ${picked.verdict}` : '',
        picked?.metrics?.length
          ? `Метрики: ${picked.metrics.map((m) => `${m.label}: ${m.value}`).join(', ')}`
          : '',
        picked?.files?.length ? `Файлы прототипа: ${picked.files.join(', ')}` : '',
        summary.executive ? `\nСаммари лаборатории:\n${summary.executive}` : '',
        digest ? `\n${digest}` : '',
        lab.worktreePath
          ? `\nОтносительные пути исходного прототипа (experiments/<nodeId>/...) в worktree лаборатории ${lab.worktreePath}; ключевые фрагменты кода приложены выше.`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    }

    const resolvedProj = this._resolveLabProject(lab);
    let projectId = resolvedProj?.id || lab.projectId;
    const targetBranchName = `quorum/lab-${lab.slug}`;
    if (!projectId && lab.worktreePath && this.officeStore) {
      const opened = this.officeStore.ensureProject({
        repoPath: lab.worktreePath,
        name: lab.title,
        branchName: targetBranchName,
      });
      projectId = opened.id;
    }

    const exportedNodes = batchNodes.length > 0 ? batchNodes : picked ? [picked] : [];
    const targetRepoDir = resolvedProj?.repoPath || lab.repoPath || '';
    let importedArtifacts = { importRootRel: '', importRootAbs: '', copiedFiles: [], manifestRel: '', manifestAbs: '' };
    if (exportedNodes.some((n) => Array.isArray(n.files) && n.files.length > 0)) {
      const storageKey = resolvedProj || projectId || lab.projectId || (targetRepoDir ? path.basename(targetRepoDir) : lab.slug || 'lab');
      const targetStorageDir = resolveProjectStorageDir(storageKey, this._storageCfg());
      try {
        importedArtifacts = copyLabArtifactsToTarget(lab, exportedNodes, targetStorageDir, { useQuorumSubdir: false });
      } catch {
        importedArtifacts = { importRootRel: '', importRootAbs: '', copiedFiles: [], manifestRel: '', manifestAbs: '' };
      }
    }
    if (importedArtifacts.copiedFiles.length > 0) {
      const listed = importedArtifacts.copiedFiles
        .slice(0, 30)
        .map((f) => `- ${f.targetRel} (из ${f.sourceRel})`)
        .join('\n');
      const absBase = importedArtifacts.importRootAbs ? path.dirname(importedArtifacts.importRootAbs) : '';
      const manifestLoc = importedArtifacts.manifestAbs || importedArtifacts.manifestRel;
      prompt = `${prompt}\n\n### Артефакты прототипа (централизованное хранилище проекта)\n${absBase ? `Базовый каталог хранилища: ${absBase}\n` : ''}Манифест пакета: ${manifestLoc}\nСлужебные файлы лежат вне git-репозитория; не создавай папку .quorum/ и используй их как референс для экспериментов в experiments/<nodeId>/.\n${listed}`;
    }

    let sessionId = null;
    let followUpSession = null;
    const exportedNodeIds =
      batchNodes.length > 0
        ? batchNodes.map((n) => n.id)
        : picked?.id
          ? [picked.id]
          : [];
    const deptIds = Array.isArray(lab.departmentIds) && lab.departmentIds.length
      ? [...lab.departmentIds]
      : (lab.departmentId ? [lab.departmentId] : []);
    if (projectId || this.store) {
      followUpSession = await this.createLab({
        projectId: projectId || undefined,
        contextMode: projectId ? 'project' : 'sandbox',
        title: `🧪 ${picked?.title || lab.title}`.slice(0, 72),
        goal: prompt,
        departmentIds: deptIds,
      });
      sessionId = followUpSession?.id || null;
    }

    const nextExports = [
      ...(Array.isArray(lab.exports) ? lab.exports : []),
      {
        type: 'followup',
        projectId,
        sessionId,
        nodeIds: exportedNodeIds,
        exportedAt: new Date().toISOString(),
      },
    ];
    this.store.updateLab(lab.id, { exports: nextExports });

    return { ok: true, projectId, sessionId, session: followUpSession, nodeIds: exportedNodeIds, prompt, importedArtifacts };
  }

  async exportToAdr(labId, opts = {}) {
    const lab = this.store.getLab(labId);
    const proj = this._resolveLabProject(lab);
    const repoPath = proj?.repoPath || lab.repoPath || lab.worktreePath;
    if (!repoPath) {
      throw makeError('Нет репозитория проекта для записи ADR', 400);
    }

    const nodes = Array.isArray(lab.nodes) ? lab.nodes : [];
    const requestedIds = Array.isArray(opts.nodeIds) ? opts.nodeIds.filter(Boolean) : [];
    let selectedNodes = [];
    if (requestedIds.length) {
      const idSet = new Set(requestedIds);
      selectedNodes = nodes.filter((n) => idSet.has(n.id));
    } else if (opts.allWinners) {
      selectedNodes = nodes.filter((n) => n.status === 'winner');
    } else if (opts.nodeId) {
      const one = nodes.find((n) => n.id === opts.nodeId);
      if (one) selectedNodes = [one];
    }
    if (!selectedNodes.length) {
      const rank = (n) => (n.status === 'winner' ? 2 : n.status === 'promising' ? 1 : 0);
      const ranked = [...nodes]
        .filter((n) => n.status === 'winner' || n.status === 'promising')
        .sort((a, b) => rank(b) - rank(a));
      if (ranked[0]) selectedNodes = [ranked[0]];
    }

    const summary = lab.summary || rebuildLabSummaryData(lab);
    const title = selectedNodes.length === 1 ? selectedNodes[0].title : lab.title;
    const statusLabel = (st) => (st === 'winner' ? 'победитель' : st === 'promising' ? 'перспективна' : st || 'ветка');
    const decision = [
      summary.executive || '',
      selectedNodes
        .map((n) => {
          const met = normalizeLabMetrics(n.metrics).map((m) => `${m.label}: ${m.value}`).join(', ');
          const body = String(n.verdict || n.hypothesis || '').trim();
          return `### ${n.title} (${statusLabel(n.status)})\n${body}${met ? `\nМетрики: ${met}` : ''}${
            Array.isArray(n.files) && n.files.length ? `\nФайлы: ${n.files.join(', ')}` : ''
          }`;
        })
        .join('\n\n'),
    ]
      .filter(Boolean)
      .join('\n\n');

    const rationaleItems = [
      ...selectedNodes.map((n) => String(n.qaCritique || '').split('\n')[0].trim()).filter(Boolean),
      ...(Array.isArray(summary.nextSuggestions) ? summary.nextSuggestions : []),
    ].slice(0, 6);
    const rationale = rationaleItems.join('\n- ');

    const alternatives = (summary.deadEnds || []).map((d) => `${d.title}: ${d.reason || 'отброшено'}`);
    const exportedNodeIds = selectedNodes.map((n) => n.id);
    const adrMetrics = selectedNodes.flatMap((n) => normalizeLabMetrics(n.metrics)).slice(0, 8);

    const dept = lab.departmentId && this.departmentStore ? this.departmentStore.getDepartment(lab.departmentId) : null;
    const storageDir = proj ? resolveProjectStorageDir(proj, this._storageCfg()) : '';
    const adrRes = await writeProjectAdr({
      repoPath,
      storageDir,
      writeToRepo: Boolean(opts.writeToRepo),
      title,
      status: 'Accepted',
      context: lab.goal || lab.title,
      decision: decision || lab.goal,
      rationale: rationale ? `- ${rationale}` : 'Отобрано в R&D Лаборатории по результатам проверок и метрик.',
      alternatives,
      metrics: adrMetrics.length ? adrMetrics : null,
      trace: {
        labId: lab.id,
        labTitle: lab.title,
        nodeIds: exportedNodeIds,
        departmentId: dept?.id || lab.departmentId || null,
        departmentName: dept?.name || '',
        branchName: lab.worktreePath ? `quorum/lab-${lab.slug}` : '',
      },
    });

    const nextExports = [
      ...(Array.isArray(lab.exports) ? lab.exports : []),
      {
        type: 'adr',
        relativePath: adrRes.relativePath,
        number: adrRes.number,
        nodeIds: exportedNodeIds,
        exportedAt: new Date().toISOString(),
      },
    ];
    this.store.updateLab(lab.id, { exports: nextExports });

    if (proj && this.knowledgeStore) {
      const knRes = await this.knowledgeStore
        .patch(
          { id: proj.id, path: proj.repoPath, name: proj.name },
          { add: [{ section: 'decisions', text: `📄 [ADR-${String(adrRes.number).padStart(3, '0')}] ${adrRes.relativePath}: ${title}`.slice(0, 260) }] },
          { updatedBy: 'Лаборатория (ADR)' }
        )
        .catch(() => null);
      if (knRes?.knowledge) {
        this._emit('knowledge_updated', { projectId: proj.id, knowledge: knRes.knowledge });
      }
    }

    return adrRes;
  }

  async exportToDocs(labId) {
    const lab = this.store.getLab(labId);
    const proj = this._resolveLabProject(lab);
    if (!proj || !this.officeStore || !this.knowledgeStore) {
      throw makeError('Экспорт в Доку доступен для лабораторий, привязанных к проекту', 400);
    }
    const s = lab.summary || rebuildLabSummaryData(lab);
    const add = [];
    if (s.executive) {
      add.push({ section: 'decisions', text: `🧪 [${lab.title}] ${s.executive}`.slice(0, 260) });
    }
    for (const l of (s.leaders || []).slice(0, 2)) {
      add.push({
        section: 'decisions',
        text: `🏆 [${lab.title}] Лидер «${l.title}»: ${l.why || ''}`.slice(0, 260),
      });
    }
    const res = await this.knowledgeStore.patch(
      { id: proj.id, path: proj.repoPath, name: proj.name },
      { add },
      { updatedBy: 'Лаборатория' }
    );
    this._emit('knowledge_updated', { projectId: proj.id, knowledge: res?.knowledge });
    return { ok: true, added: add.length, knowledge: res?.knowledge };
  }

  _extractGapItems(rawText = '') {
    const gaps = [];
    for (const rawLine of String(rawText || '').split(/\r?\n/)) {
      const m = rawLine.match(/^\s*(?:[-*]\s*)?(?:\[?GAP\]?\s*:\s*|GAP\s+[-–—:]\s*)(.+)$/i);
      if (m && m[1]) {
        const clean = m[1].trim();
        if (clean.length >= 6) gaps.push(clean.slice(0, 220));
      }
    }
    return gaps;
  }

  async _syncBoardFromSessionOutcome(lab, { parsed = null, node = null, isConclude = false } = {}) {
    if (!this.boardStore || !lab) return null;
    const proj = this._resolveLabProject(lab);
    if (!proj) return null;

    let boardChanged = false;

    // 1. Автопереход исходной карточки в review
    const shouldMoveToReview = Boolean(lab.sourceCardId && isConclude);
    if (shouldMoveToReview) {
      try {
        const winnerNode =
          (lab.nodes || []).find((n) => n.status === 'winner') ||
          (node?.status === 'winner' || node?.status === 'promising' ? node : null);
        this.boardStore.moveCardToReview(proj, lab.sourceCardId, {
          sessionId: lab.id,
          branchName: lab.branchName || '',
          commitHash: winnerNode?.commitSha || node?.commitSha || '',
          winnerNodeId: winnerNode?.id || node?.id || null,
          resultSummary:
            lab.summary?.executive || parsed?.executive || winnerNode?.verdict || node?.verdict || lab.title,
        });
        boardChanged = true;
      } catch {
        // source card could have been deleted manually
      }
    }

    // 2. Дедуплицированный автосброс nextSuggestions и GAP в backlog (кап <= 2 за цикл, <= 5 за сессию)
    const curAutoCount = Number(lab.autoBoardCardsCount || 0);
    if (curAutoCount < 5) {
      const candidates = [];
      const rawSuggestions = Array.isArray(parsed?.nextSuggestions)
        ? parsed.nextSuggestions
        : Array.isArray(lab.summary?.nextSuggestions)
          ? lab.summary.nextSuggestions
          : [];
      for (const s of rawSuggestions) {
        const clean = String(s || '').trim();
        if (clean.length >= 6) {
          candidates.push({ kind: 'suggestion', text: clean });
        }
      }
      const gapSources = [parsed?.verdict, parsed?.deadReason, node?.verdict, node?.deadReason, node?.qaCritique]
        .filter(Boolean)
        .join('\n');
      for (const g of this._extractGapItems(gapSources)) {
        candidates.push({ kind: 'gap', text: g });
      }

      let addedNow = 0;
      const maxPerStep = Math.min(2, 5 - curAutoCount);
      for (const item of candidates) {
        if (addedNow >= maxPerStep) break;
        const badgePrefix = item.kind === 'gap' ? '🧩 GAP: ' : '✨ ';
        const shortTitle = `${badgePrefix}${item.text}`.replace(/\s+/g, ' ').trim().slice(0, 110);
        const created = this.boardStore.addCardIfUnique(
          proj,
          {
            column: 'backlog',
            title: shortTitle,
            body: `${item.text}\n\nИсточник: сессия "${lab.title}" (${lab.id})${node?.id ? `, узел ${node.id}` : ''}.`,
            runTypeHint: 'research',
            departmentIds: Array.isArray(lab.departmentIds) ? lab.departmentIds : [],
            source: {
              kind: item.kind,
              sessionId: lab.id,
              nodeId: node?.id || null,
            },
          },
          { similarityThreshold: 0.55 }
        );
        if (created) {
          addedNow += 1;
          boardChanged = true;
        }
      }
      if (addedNow > 0) {
        this.store.updateLab(lab.id, { autoBoardCardsCount: curAutoCount + addedNow });
      }
    }

    if (boardChanged) {
      this._emit('board_updated', { projectId: proj.id, cards: this.boardStore.listCards(proj) });
    }
    return { ok: true, boardChanged };
  }

  async launchSessionFromBoardCard(projectId, cardId, overrides = {}) {
    if (!this.boardStore) {
      throw makeError('Хранилище доски не подключено', 500);
    }
    const proj = this.officeStore?.getProject?.(projectId);
    if (!proj) {
      throw makeError(`Проект "${projectId || '<empty>'}" не найден`, 404);
    }
    const card = this.boardStore.getCard(proj, cardId);
    const lockKey = `launch:${proj.id}:${card.id}`;
    if (this._boardActionLocks.has(lockKey)) {
      return this._boardActionLocks.get(lockKey);
    }

    const op = (async () => {
      const latestCard = this.boardStore.getCard(proj, card.id);
      if (latestCard.column === 'in_progress' && latestCard.execution?.sessionId && !overrides.forceNew) {
        try {
          const existingSession = this.store.getLab(latestCard.execution.sessionId);
          return { session: existingSession, card: latestCard, reused: true };
        } catch {
          // session no longer exists, fall through to create a new one
        }
      }

      const goal = String(overrides.goal || [latestCard.title, latestCard.body].filter(Boolean).join('\n\n')).trim();
      const criteria = String(overrides.criteria ?? latestCard.criteria ?? '').trim();
      const departmentIds =
        Array.isArray(overrides.departmentIds) && overrides.departmentIds.length
          ? overrides.departmentIds
          : Array.isArray(latestCard.departmentIds) && latestCard.departmentIds.length
            ? latestCard.departmentIds
            : proj.defaultDepartmentId
              ? [proj.defaultDepartmentId]
              : [];

      const session = await this.createLab({
        title: String(overrides.title || latestCard.title).slice(0, 90),
        goal,
        criteria,
        contextMode:
          overrides.contextMode ||
          (proj.isIncubator ? 'incubator' : proj.isSelf ? 'self' : 'project'),
        goalMode: overrides.goalMode || 'single',
        projectId: proj.id,
        departmentIds,
        sourceCardId: latestCard.id,
        autoStart: Boolean(overrides.autoStart),
      });

      const updatedCard = this.boardStore.markCardLaunched(proj, latestCard.id, {
        sessionId: session.id,
        branchName: session.branchName || '',
      });
      this._emit('board_updated', { projectId: proj.id, cards: this.boardStore.listCards(proj) });
      return { session, card: updatedCard };
    })();

    this._boardActionLocks.set(lockKey, op);
    try {
      return await op;
    } finally {
      if (this._boardActionLocks.get(lockKey) === op) {
        this._boardActionLocks.delete(lockKey);
      }
    }
  }

  async acceptBoardCard(projectId, cardId, { note = '' } = {}) {
    if (!this.boardStore) {
      throw makeError('Хранилище доски не подключено', 500);
    }
    const proj = this.officeStore?.getProject?.(projectId);
    if (!proj) {
      throw makeError(`Проект "${projectId || '<empty>'}" не найден`, 404);
    }
    const card = this.boardStore.getCard(proj, cardId);
    const lockKey = `accept:${proj.id}:${card.id}`;
    if (this._boardActionLocks.has(lockKey)) {
      return this._boardActionLocks.get(lockKey);
    }

    const op = (async () => {
      const latestCard = this.boardStore.getCard(proj, card.id);
      if (latestCard.column === 'done' && latestCard.execution?.status === 'accepted') {
        return { ok: true, card: latestCard, alreadyAccepted: true };
      }
      const commitHash = latestCard.execution?.commitHash || '';

      const updatedCard = this.boardStore.acceptCard(proj, latestCard.id, { note, commitHash });
      this._emit('board_updated', { projectId: proj.id, cards: this.boardStore.listCards(proj) });

      if (this.knowledgeStore) {
        try {
          const knRes = await this.knowledgeStore.patch(
            { id: proj.id, path: proj.repoPath, name: proj.name },
            {
              addBuildingBlocks: [
                `Принята задача «${latestCard.title}»${note ? `: ${String(note).slice(0, 140)}` : ''}`.slice(0, 260),
              ],
            },
            { updatedBy: 'board:accept', source: { kind: 'board', cardId: latestCard.id } }
          );
          if (knRes?.changed) {
            this._emit('knowledge_updated', { projectId: proj.id, knowledge: knRes.knowledge });
          }
        } catch {
          // non-fatal
        }
      }

      return { ok: true, card: updatedCard };
    })();

    this._boardActionLocks.set(lockKey, op);
    try {
      return await op;
    } finally {
      if (this._boardActionLocks.get(lockKey) === op) {
        this._boardActionLocks.delete(lockKey);
      }
    }
  }

  async rejectBoardCard(projectId, cardId, { reason = '' } = {}) {
    if (!this.boardStore) {
      throw makeError('Хранилище доски не подключено', 500);
    }
    const proj = this.officeStore?.getProject?.(projectId);
    if (!proj) {
      throw makeError(`Проект "${projectId || '<empty>'}" не найден`, 404);
    }
    const card = this.boardStore.getCard(proj, cardId);
    const updatedCard = this.boardStore.rejectCard(proj, card.id, { reason });
    this._emit('board_updated', { projectId: proj.id, cards: this.boardStore.listCards(proj) });

    if (this.knowledgeStore && reason) {
      try {
        const knRes = await this.knowledgeStore.patch(
          { id: proj.id, path: proj.repoPath, name: proj.name },
          {
            addBarriers: [`Отклонено «${card.title}»: ${String(reason).slice(0, 180)}`.slice(0, 260)],
          },
          { updatedBy: 'board:reject', source: { kind: 'board', cardId: card.id } }
        );
        if (knRes?.changed) {
          this._emit('knowledge_updated', { projectId: proj.id, knowledge: knRes.knowledge });
        }
      } catch {
        // non-fatal
      }
    }

    return { ok: true, card: updatedCard };
  }

  exportToBoard(labId) {
    const lab = this.store.getLab(labId);
    const resolvedProj = this._resolveLabProject(lab);
    const fallbackId = lab.projectId || this.projectStore?.getActiveProject?.()?.id || '';
    const targetProj =
      resolvedProj || (fallbackId && this.projectStore?.getProject ? this.projectStore.getProject(fallbackId) : null);
    const s = lab.summary || rebuildLabSummaryData(lab);
    const boardPayload = formatTelegraphBoardExport(lab, s);

    if (!this.boardStore || !targetProj) {
      throw makeError('Нет активного проекта для закрепления карточки на Доске', 400);
    }
    const cardData = {
      column: 'backlog',
      title: boardPayload.title,
      body: boardPayload.body || lab.goal.slice(0, 2000),
      criteria: boardPayload.criteria,
      runTypeHint: 'research',
      pinned: true,
      source: { kind: 'node', sessionId: lab.id, nodeId: boardPayload.leaderNodeId },
    };
    const card =
      this.boardStore.addCardIfUnique(targetProj, cardData) ||
      this.boardStore.findMatchingCard?.(targetProj, cardData) ||
      this.boardStore.listCards(targetProj)[0];
    this._emit('board_updated', { projectId: targetProj.id, cards: this.boardStore.listCards(targetProj) });
    return card;
  }
}
