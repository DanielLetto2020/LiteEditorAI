import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteJsonSync,
  assertPathInside,
} from './fs-utils.mjs';
import {
  reapProcessGroup,
  trackProcessGroup,
  untrackProcessGroup,
} from './resource-scheduler.mjs';
import { jaccardSimilarity, tokenizeHypothesis } from './text-similarity.mjs';

export const SHARED_DIR_NAME = '_shared';
export const BASELINE_REGISTRY_REL = '_shared/baseline_registry.json';
export const VERIFIED_SOURCES_REL = '_shared/verified_sources.json';
export const SHARED_INDEX_REL = '_shared/INDEX.md';
export const SHARED_HARNESS_REL = '_shared/quorum_harness.py';

export const DEFAULT_FUNNEL_CONFIG = Object.freeze({
  phaseASeeds: [42],
  phaseAStepRatio: 0.35,
  phaseBSeeds: [42, 137, 2025],
  maxDegradationPct: 3.0,
  requiredWinnerSeeds: 3,
});

const PRIMARY_METRIC_PRIORITY = [
  'val_bpb',
  'bpb',
  'val_loss',
  'loss',
  'perplexity',
  'ppl',
  'accuracy',
  'acc',
  'f1',
  'score',
  'mqar',
  'tok_s',
  'tokens_per_sec',
];

const OPEN_SEARCH_HINT_RE =
  /(?:найти\s+стать|поиск\s+литератур|открыт\w*\s+поиск|open\s*search|survey|literature\s+review|неизвестн\w*\s+формул|нужны\s+формул|missing\s+formula)/i;

const QUORUM_HARNESS_PY = `"""Shared R&D harness for Quorum Lab: baseline registry, seed checkpoints, and CUDA VRAM/tok/s."""
import json
import os
import time
import uuid
from pathlib import Path

def save_seed_checkpoint(exp_dir, seed, metrics):
    exp_path = Path(exp_dir)
    exp_path.mkdir(parents=True, exist_ok=True)
    payload = dict(metrics or {})
    payload["seed"] = int(seed)
    payload["phase"] = os.environ.get("QUORUM_LAB_PHASE", payload.get("phase", "full_confirm"))
    payload["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    out = exp_path / f"seed_{int(seed)}.json"
    tmp = exp_path / f".seed_{int(seed)}.json.tmp.{os.getpid()}"
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(out)
    return out

def load_completed_seeds(exp_dir, seeds):
    exp_path = Path(exp_dir)
    done = {}
    for s in seeds:
        f = exp_path / f"seed_{int(s)}.json"
        if f.exists():
            try:
                done[int(s)] = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                pass
    return done

def _registry_path(worktree_root):
    return Path(worktree_root) / "_shared" / "baseline_registry.json"

def load_baseline_registry(worktree_root):
    p = _registry_path(worktree_root)
    if not p.exists():
        return {"version": 1, "entries": {}}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("entries"), dict):
            return data
    except Exception:
        pass
    return {"version": 1, "entries": {}}

def lookup_baseline(worktree_root, config_hash):
    reg = load_baseline_registry(worktree_root)
    return reg.get("entries", {}).get(str(config_hash))

def record_baseline(worktree_root, config_hash, config, metrics, node_id=""):
    reg = load_baseline_registry(worktree_root)
    reg.setdefault("entries", {})[str(config_hash)] = {
        "hash": str(config_hash),
        "config": dict(config or {}),
        "metrics": dict(metrics or {}),
        "nodeId": str(node_id or ""),
        "recordedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    p = _registry_path(worktree_root)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f".{p.name}.tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}")
    tmp.write_text(json.dumps(reg, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(p)
    return reg["entries"][str(config_hash)]

def measure_vram_and_tps(fn, tokens_count=0):
    t0 = time.perf_counter()
    res = fn()
    dt = max(1e-6, time.perf_counter() - t0)
    peak_mb = 0.0
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.synchronize()
            peak_mb = float(torch.cuda.max_memory_allocated()) / (1024.0 * 1024.0)
    except Exception:
        pass
    tps = float(tokens_count) / dt if tokens_count else 0.0
    return {"result": res, "elapsed_sec": dt, "tok_s": tps, "peak_vram_mb": peak_mb}
`;

function atomicWriteTextSync(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, Buffer.from(String(text || ''), 'utf8'));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export function normalizeBaselineConfig({
  baselineCodeHash = '',
  baselineCodePath = '',
  dataset = '',
  steps = 0,
  seeds = [42, 137, 2025],
  gpuModel = '',
  precision = 'fp16',
  extra = null,
} = {}) {
  let resolvedCodeHash = String(baselineCodeHash || '').trim();
  if (!resolvedCodeHash && baselineCodePath && fs.existsSync(baselineCodePath)) {
    try {
      const buf = fs.readFileSync(baselineCodePath);
      resolvedCodeHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    } catch {
      resolvedCodeHash = '';
    }
  }
  const normSeeds = (Array.isArray(seeds) ? seeds : String(seeds || '').split(','))
    .map((s) => String(s).trim())
    .filter(Boolean)
    .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  return {
    baselineCodeHash: resolvedCodeHash,
    dataset: String(dataset || '').trim(),
    steps: Number.isFinite(Number(steps)) ? Math.max(0, Math.round(Number(steps))) : 0,
    seeds: normSeeds,
    gpuModel: String(gpuModel || '').replace(/\s+/g, ' ').trim().toLowerCase(),
    precision: String(precision || 'fp16').trim().toLowerCase(),
    ...(extra && typeof extra === 'object' ? { extra } : {}),
  };
}

export function computeBaselineConfigHash(config = {}) {
  const norm = normalizeBaselineConfig(config);
  const canonical = JSON.stringify(norm);
  const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return `bl_${digest}`;
}

export function loadBaselineRegistry(worktreePath = '', fallbackRegistry = null) {
  const empty = { version: 1, entries: {} };
  if (worktreePath) {
    const file = path.join(path.resolve(String(worktreePath)), BASELINE_REGISTRY_REL);
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
          return { version: 1, entries: { ...parsed.entries } };
        }
      } catch {
        // fallback below
      }
    }
  }
  if (fallbackRegistry && typeof fallbackRegistry === 'object' && fallbackRegistry.entries && typeof fallbackRegistry.entries === 'object') {
    return { version: 1, entries: { ...fallbackRegistry.entries } };
  }
  return empty;
}

export function saveBaselineRegistry(worktreePath = '', registry = { version: 1, entries: {} }) {
  if (!worktreePath) return null;
  const file = path.join(path.resolve(String(worktreePath)), BASELINE_REGISTRY_REL);
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    entries: registry?.entries && typeof registry.entries === 'object' ? registry.entries : {},
  };
  atomicWriteJsonSync(file, payload, { trailingNewline: true });
  return payload;
}

export function lookupBaselineEntry(registry, configOrHash) {
  const entries = registry?.entries && typeof registry.entries === 'object' ? registry.entries : null;
  if (!entries || !configOrHash) return null;
  if (typeof configOrHash === 'string') {
    return entries[configOrHash] || null;
  }
  const hash = configOrHash.hash ? String(configOrHash.hash) : computeBaselineConfigHash(configOrHash);
  return entries[hash] || null;
}

export function recordBaselineEntry(
  registry,
  {
    hash = '',
    config = {},
    metrics = {},
    seedFiles = [],
    artifacts = [],
    nodeId = '',
    sanityCheckedAt = '',
  } = {}
) {
  const next = {
    version: 1,
    entries: { ...(registry?.entries && typeof registry.entries === 'object' ? registry.entries : {}) },
  };
  const resolvedHash = String(hash || '').trim() || computeBaselineConfigHash(config);
  const prev = next.entries[resolvedHash] || null;
  const entry = {
    hash: resolvedHash,
    config: normalizeBaselineConfig(config),
    metrics: metrics && typeof metrics === 'object' ? { ...metrics } : {},
    seedFiles: Array.isArray(seedFiles) ? [...new Set(seedFiles.map(String))].slice(0, 12) : [],
    artifacts: Array.isArray(artifacts) ? [...new Set(artifacts.map(String))].slice(0, 16) : [],
    nodeId: String(nodeId || prev?.nodeId || ''),
    recordedAt: prev?.recordedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...(sanityCheckedAt ? { sanityCheckedAt } : prev?.sanityCheckedAt ? { sanityCheckedAt: prev.sanityCheckedAt } : {}),
  };
  next.entries[resolvedHash] = entry;
  return { hash: resolvedHash, entry, registry: next, isNew: !prev };
}

export function resolveCanonicalBaselineKey(lab = {}, baselineRegistry = null) {
  const entries = Object.values(baselineRegistry?.entries || {}).filter((e) => e && e.hash);
  if (entries.length > 0) {
    const scored = [...entries].sort((a, b) => {
      const seedsA = Math.max(Array.isArray(a?.config?.seeds) ? a.config.seeds.length : 0, Array.isArray(a?.seedFiles) ? a.seedFiles.length : 0);
      const seedsB = Math.max(Array.isArray(b?.config?.seeds) ? b.config.seeds.length : 0, Array.isArray(b?.seedFiles) ? b.seedFiles.length : 0);
      const fullA = seedsA >= 3 ? 1 : 0;
      const fullB = seedsB >= 3 ? 1 : 0;
      if (fullA !== fullB) return fullB - fullA;
      const tsA = Date.parse(a?.updatedAt || a?.recordedAt || '') || 0;
      const tsB = Date.parse(b?.updatedAt || b?.recordedAt || '') || 0;
      return tsB - tsA;
    });
    return String(scored[0].hash);
  }
  const gpuName = String(lab?.envProfile?.gpuName || '');
  const precision = /turing|2080|2070|2060|1660/i.test(gpuName) ? 'fp16' : 'auto';
  return computeBaselineConfigHash({
    dataset: lab?.goal || lab?.title || 'default',
    steps: 0,
    seeds: [42, 137, 2025],
    gpuModel: gpuName || 'cpu',
    precision,
  });
}

export function formatBaselineRegistryForPrompt(registry = null, maxChars = 1600, { canonicalKey = '' } = {}) {
  const entries = Object.values(registry?.entries || {});
  const cleanKey = String(canonicalKey || '').trim();
  if (!entries.length && !cleanKey) return '';
  const lines = ['SHARED BASELINE REGISTRY (_shared/baseline_registry.json) — ОБЯЗАТЕЛЬНО переиспользуй при совпадении конфига:'];
  if (cleanKey) {
    lines.push(
      `КАНОНИЧЕСКИЙ КЛЮЧ BASELINE СЕССИИ: QUORUM_BASELINE_HASH=${cleanKey} (запрещено выдумывать локальные префиксы вроде 5a_b0_* / 1b1_b0_* — читай и пиши в _shared/baseline_registry.json строго под этим ключом)`
    );
  }
  for (const e of entries.slice(-6)) {
    const cfg = e.config || {};
    const met = Object.entries(e.metrics || {})
      .filter(([, v]) => typeof v === 'number' || typeof v === 'string')
      .slice(0, 6)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    lines.push(
      `- [${e.hash}] ds=${cfg.dataset || '?'} steps=${cfg.steps || '?'} prec=${cfg.precision || '?'} seeds=[${(cfg.seeds || []).join(',')}]${e.nodeId ? ` (от ${e.nodeId})` : ''}: ${met || 'recorded'}`
    );
  }
  return lines.join('\n').slice(0, maxChars);
}

function readShortModuleSummary(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').slice(0, 600);
    const firstComment = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && (l.startsWith('"""') || l.startsWith('#') || l.startsWith('//') || l.startsWith('/*') || l.startsWith('export ')));
    return firstComment ? firstComment.replace(/^[#/*"\s]+|[*"/\s]+$/g, '').slice(0, 100) : 'shared module';
  } catch {
    return 'shared module';
  }
}

export function rebuildSharedIndex(worktreePath = '', lab = null) {
  if (!worktreePath) return '';
  const wt = path.resolve(String(worktreePath));
  const sharedDir = path.join(wt, SHARED_DIR_NAME);
  fs.mkdirSync(sharedDir, { recursive: true });

  const moduleDirs = [sharedDir, path.join(wt, 'experiments', '_shared')];
  const modules = [];
  for (const dir of moduleDirs) {
    if (!fs.existsSync(dir)) continue;
    let ents = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      ents = [];
    }
    for (const ent of ents) {
      if (!ent.isFile()) continue;
      if (!/\.(py|mjs|js|cjs|ts)$/i.test(ent.name)) continue;
      const rel = path.relative(wt, path.join(dir, ent.name)).split(path.sep).join('/');
      modules.push(`- \`${rel}\`: ${readShortModuleSummary(path.join(dir, ent.name))}`);
    }
  }

  const reg = loadBaselineRegistry(wt, lab?.baselineRegistry || null);
  const regEntries = Object.values(reg.entries || {});
  const nodes = Array.isArray(lab?.nodes) ? lab.nodes : [];
  const winnersAndPromising = nodes
    .filter((n) => n && n.id !== 'n-root' && (n.status === 'winner' || n.status === 'promising'))
    .sort((a, b) => Number(b.status === 'winner') - Number(a.status === 'winner'))
    .slice(0, 6);
  const deadNodes = nodes.filter((n) => n && n.status === 'dead').slice(-5);

  const sections = [
    `# _shared/INDEX.md — Компактный индекс сессии${lab?.title ? `: ${lab.title}` : ''}`,
    '',
    '## Правило работы поверх общего каркаса',
    '- Не переписывай даталоадер, замер VRAM/tok/s и baseline с нуля — импортируй готовые модули из `_shared/`.',
    '- Пиши ТОЛЬКО дельту текущей гипотезы в `experiments/<nodeId>/` с поддержкой `QUORUM_LAB_PHASE=fast_screen|full_confirm` и сохранением `seed_<N>.json`.',
    '',
    '## Готовые модули (`_shared/`)',
    modules.length ? modules.slice(0, 12).join('\n') : '- (пока нет пользовательских модулей, доступен `_shared/quorum_harness.py`)',
    '',
    '## Сохранённые Baseline-хэши (`_shared/baseline_registry.json`)',
    regEntries.length
      ? regEntries
          .slice(-6)
          .map((e) => {
            const met = Object.entries(e.metrics || {})
              .filter(([, v]) => typeof v === 'number' || typeof v === 'string')
              .slice(0, 4)
              .map(([k, v]) => `${k}=${v}`)
              .join(', ');
            return `- \`${e.hash}\` (steps=${e.config?.steps || '?'}, prec=${e.config?.precision || '?'}, seeds=[${(e.config?.seeds || []).join(',')}]): ${met || 'ok'}`;
          })
          .join('\n')
      : '- (эталонные baseline-замеры ещё не записаны — первый узел обязан сохранить Baseline в реестр)',
    '',
    '## Актуальные лидеры (`winner` / `promising`)',
    winnersAndPromising.length
      ? winnersAndPromising
          .map((n) => {
            const met = Array.isArray(n.metrics)
              ? n.metrics.slice(0, 3).map((m) => `${m.label}=${m.value}`).join(', ')
              : '';
            const files = Array.isArray(n.files) && n.files.length ? ` | файлы: ${n.files.slice(0, 3).join(', ')}` : '';
            return `- [${n.id}:${n.status}] ${n.title}${met ? ` (${met})` : ''}${files}`;
          })
          .join('\n')
      : '- (лидеров пока нет)',
  ];

  if (deadNodes.length) {
    sections.push(
      '',
      '## Недавние отклонённые ветки (`dead`)',
      deadNodes
        .map((n) => `- [${n.id}] ${n.title}: ${String(n.deadReason || n.verdict || '').slice(0, 100)}`)
        .join('\n')
    );
  }

  const content = sections.join('\n').slice(0, 3600) + '\n';
  atomicWriteTextSync(path.join(wt, SHARED_INDEX_REL), content);
  return content;
}

export function ensureSharedHarnessDir(worktreePath = '', lab = null) {
  if (!worktreePath) return { sharedDir: '', indexText: '' };
  const wt = path.resolve(String(worktreePath));
  const sharedDir = path.join(wt, SHARED_DIR_NAME);
  fs.mkdirSync(sharedDir, { recursive: true });

  const regFile = path.join(wt, BASELINE_REGISTRY_REL);
  if (!fs.existsSync(regFile)) {
    const initialReg =
      lab?.baselineRegistry && typeof lab.baselineRegistry === 'object'
        ? lab.baselineRegistry
        : { version: 1, entries: {} };
    saveBaselineRegistry(wt, initialReg);
  }

  const harnessFile = path.join(wt, SHARED_HARNESS_REL);
  if (!fs.existsSync(harnessFile)) {
    atomicWriteTextSync(harnessFile, QUORUM_HARNESS_PY);
  }

  const indexText = rebuildSharedIndex(wt, lab);
  return { sharedDir, indexText };
}

export function readSharedIndexForPrompt(worktreePath = '', maxChars = 2800) {
  if (!worktreePath) return '';
  const file = path.join(path.resolve(String(worktreePath)), SHARED_INDEX_REL);
  if (!fs.existsSync(file)) return '';
  try {
    return fs.readFileSync(file, 'utf8').trim().slice(0, maxChars);
  } catch {
    return '';
  }
}

export function loadSeedCheckpoints(expDir = '') {
  if (!expDir || !fs.existsSync(expDir)) {
    return { seeds: [], bySeed: {}, files: [] };
  }
  let entries = [];
  try {
    entries = fs.readdirSync(expDir, { withFileTypes: true });
  } catch {
    return { seeds: [], bySeed: {}, files: [] };
  }
  const bySeed = {};
  const seeds = [];
  const files = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const m = ent.name.match(/^seed_(-?\d+)\.json$/i);
    if (!m) continue;
    const seedNum = Number(m[1]);
    const full = path.join(expDir, ent.name);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        seeds.push(seedNum);
        bySeed[seedNum] = parsed;
        files.push(ent.name);
      }
    } catch {
      // ignore corrupted/partial seed file
    }
  }
  seeds.sort((a, b) => a - b);
  return { seeds, bySeed, files: files.sort() };
}

export function mergeSeedCheckpointsIntoMetrics(expDir = '') {
  const { seeds, bySeed, files } = loadSeedCheckpoints(expDir);
  if (!seeds.length || !expDir) return null;

  const numericSums = new Map();
  const numericCounts = new Map();
  let lastPhase = '';
  let anyTestsFailed = false;
  let extraStringFields = {};

  for (const s of seeds) {
    const rec = bySeed[s];
    if (rec.phase) lastPhase = String(rec.phase);
    if (rec.tests_passed === false || rec.ok === false) anyTestsFailed = true;
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'seed' || k === 'updated_at' || k === 'phase') continue;
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) {
          extraStringFields[k] = String(v);
          continue;
        }
        numericSums.set(k, (numericSums.get(k) || 0) + v);
        numericCounts.set(k, (numericCounts.get(k) || 0) + 1);
      } else if (
        typeof v === 'boolean' &&
        ['tests_passed', 'baseline_cache_hit', 'recompute_baseline', 'baseline_recorded'].includes(k) &&
        extraStringFields[k] === undefined
      ) {
        extraStringFields[k] = v;
      } else if (typeof v === 'string' && extraStringFields[k] === undefined) {
        extraStringFields[k] = v;
      }
    }
  }

  const aggregated = { ...extraStringFields };
  for (const [k, sum] of numericSums.entries()) {
    const cnt = numericCounts.get(k) || 1;
    aggregated[k] = Number((sum / cnt).toFixed(6));
  }
  if (anyTestsFailed) aggregated.tests_passed = false;
  aggregated.seeds = seeds;
  aggregated.completed_seeds = seeds;
  aggregated.completed_runs = seeds.length;
  if (lastPhase) aggregated.phase = lastPhase;
  aggregated.seed_files = files;

  const metricsPath = path.join(expDir, 'metrics.json');
  let existing = null;
  if (fs.existsSync(metricsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch {
      existing = null;
    }
  }

  const existingRuns = Number(existing?.completed_runs || (Array.isArray(existing?.seeds) ? existing.seeds.length : 0));
  if (!existing || seeds.length >= existingRuns) {
    const merged = { ...(existing || {}), ...aggregated };
    atomicWriteJsonSync(metricsPath, merged, { trailingNewline: true });
    return merged;
  }
  return existing;
}

export function discoverGpuExperimentEntrypoint(expDir = '') {
  if (!expDir || !fs.existsSync(expDir)) return null;
  const planPath = path.join(expDir, 'run_plan.json');
  if (fs.existsSync(planPath)) {
    try {
      const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
      const entryRel = String(plan?.entrypoint || plan?.script || '').trim();
      if (entryRel) {
        const resolved = assertPathInside(path.resolve(expDir, entryRel), expDir, { allowEqual: false, mustExist: true });
        const ext = path.extname(resolved).toLowerCase();
        if (ext === '.py') return { kind: 'python', file: resolved, relPath: path.relative(expDir, resolved) };
        if (['.mjs', '.js', '.cjs'].includes(ext)) {
          return { kind: 'node', file: resolved, relPath: path.relative(expDir, resolved) };
        }
      }
    } catch {
      // fall through to auto-discovery
    }
  }

  let files = [];
  try {
    files = fs
      .readdirSync(expDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    return null;
  }

  const pyExact = files.find((f) => /^(?:run_experiment|experiment|train|main)\.py$/i.test(f));
  const pyBench = pyExact || files.find((f) => /^(?:bench|run|eval)[^/]*\.py$/i.test(f));
  if (pyBench) {
    return { kind: 'python', file: path.join(expDir, pyBench), relPath: pyBench };
  }
  const jsBench = files.find((f) => /^(?:run_experiment|bench|run|eval)[^/]*\.(?:mjs|js|cjs)$/i.test(f));
  if (jsBench) {
    return { kind: 'node', file: path.join(expDir, jsBench), relPath: jsBench };
  }
  return null;
}

function inferMetricDirection(key = '', metricSchema = []) {
  const low = String(key || '').toLowerCase();
  const spec = (Array.isArray(metricSchema) ? metricSchema : []).find(
    (s) => String(s?.key || '').toLowerCase() === low || String(s?.label || '').toLowerCase() === low
  );
  if (spec?.direction === 'min' || spec?.direction === 'max') return spec.direction;
  if (/(?:loss|bpb|ppl|perplexity|latency|time|vram|error|err|nan|cost|время|задерж|ошибк|потер|памят|расход)/i.test(low)) return 'min';
  return 'max';
}

export function extractPrimaryMetricValue(rawObj = null, metricSchema = []) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  const schemaKeys = (Array.isArray(metricSchema) ? metricSchema : [])
    .map((s) => String(s?.key || '').toLowerCase())
    .filter(Boolean);
  const candidates = [...new Set([...schemaKeys, ...PRIMARY_METRIC_PRIORITY])];

  const entries = Object.entries(rawObj);
  for (const target of candidates) {
    for (const [k, v] of entries) {
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      const low = k.toLowerCase();
      if (/^(?:baseline|control|ref|b0|t6(?:_mini)?_base)(?:_|$)/i.test(low)) continue;
      if (low === target || low.endsWith(`_${target}`)) {
        return { key: low, value: v, direction: inferMetricDirection(low, metricSchema) };
      }
    }
  }
  return null;
}

export function computePrimaryMetricDegradationPct(verifiedMetrics = null, baselineMetrics = null, metricSchema = []) {
  if (!verifiedMetrics) return null;
  const raw = verifiedMetrics.raw && typeof verifiedMetrics.raw === 'object' ? verifiedMetrics.raw : {};
  const branches = Array.isArray(verifiedMetrics.branchSummary) ? verifiedMetrics.branchSummary : [];

  if (branches.length >= 2) {
    const baseBranch = branches.find((b) => /base|baseline|ctrl|control|ref/i.test(b.branch));
    const candBranch = branches.find((b) => b !== baseBranch && /cand|hybrid|new|exp|proposed/i.test(b.branch)) ||
      branches.find((b) => b !== baseBranch);
    if (baseBranch && candBranch) {
      const schemaKeys = (Array.isArray(metricSchema) ? metricSchema : []).map((s) => String(s?.key || '').toLowerCase());
      const prio = [...new Set([...schemaKeys, ...PRIMARY_METRIC_PRIORITY])];
      for (const mKey of prio) {
        const bm = (baseBranch.metrics || []).find((m) => String(m.key || '').toLowerCase() === mKey);
        const cm = (candBranch.metrics || []).find((m) => String(m.key || '').toLowerCase() === mKey);
        if (bm && cm && Number.isFinite(Number(bm.value)) && Number.isFinite(Number(cm.value)) && Number(bm.value) !== 0) {
          const bVal = Number(bm.value);
          const cVal = Number(cm.value);
          const dir = inferMetricDirection(mKey, metricSchema);
          const relDeltaPct = ((cVal - bVal) / Math.abs(bVal)) * 100;
          const degradationPct = dir === 'min' ? relDeltaPct : -relDeltaPct;
          return {
            key: mKey,
            direction: dir,
            candidateVal: cVal,
            baselineVal: bVal,
            degradationPct: Number(degradationPct.toFixed(4)),
            improvementPct: Number((-degradationPct).toFixed(4)),
          };
        }
      }
    }
  }

  const baseObj = baselineMetrics && typeof baselineMetrics === 'object' ? baselineMetrics : {};
  const items = Array.isArray(verifiedMetrics.items) ? verifiedMetrics.items : [];
  const schemaKeys = (Array.isArray(metricSchema) ? metricSchema : []).map((s) => String(s?.key || '').toLowerCase());
  const prio = [...new Set([...schemaKeys, ...PRIMARY_METRIC_PRIORITY])];

  for (const key of prio) {
    const item = items.find((i) => i.key === key && i.numValue !== null) ||
      (typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? { key, numValue: raw[key] } : null);
    const bValRaw = baseObj[key];
    if (item && Number.isFinite(Number(bValRaw)) && Number(bValRaw) !== 0) {
      const cVal = Number(item.numValue);
      const bVal = Number(bValRaw);
      const dir = inferMetricDirection(key, metricSchema);
      const relDeltaPct = ((cVal - bVal) / Math.abs(bVal)) * 100;
      const degradationPct = dir === 'min' ? relDeltaPct : -relDeltaPct;
      return {
        key,
        direction: dir,
        candidateVal: cVal,
        baselineVal: bVal,
        degradationPct: Number(degradationPct.toFixed(4)),
        improvementPct: Number((-degradationPct).toFixed(4)),
      };
    }
  }

  for (const it of items) {
    if (it.numValue === null || it.delta === null) continue;
    const bVal = it.numValue - it.delta;
    if (!Number.isFinite(bVal) || bVal === 0) continue;
    const dir = inferMetricDirection(it.key, metricSchema);
    const relDeltaPct = ((it.numValue - bVal) / Math.abs(bVal)) * 100;
    const degradationPct = dir === 'min' ? relDeltaPct : -relDeltaPct;
    return {
      key: it.key,
      direction: dir,
      candidateVal: it.numValue,
      baselineVal: bVal,
      degradationPct: Number(degradationPct.toFixed(4)),
      improvementPct: Number((-degradationPct).toFixed(4)),
    };
  }
  return null;
}

function resolveComparisonBaseline(baselineMetrics = null, baselineRegistry = null) {
  if (baselineMetrics && typeof baselineMetrics === 'object' && Object.keys(baselineMetrics).length > 0) {
    return baselineMetrics;
  }
  const entries = Object.values(baselineRegistry?.entries || {});
  if (!entries.length) return null;
  const latest = entries[entries.length - 1];
  return latest?.metrics && typeof latest.metrics === 'object' ? latest.metrics : null;
}

export function evaluateFastScreenGate(
  verifiedMetrics = null,
  {
    baselineMetrics = null,
    baselineRegistry = null,
    metricSchema = [],
    exitCode = 0,
    execLog = '',
    elapsedMs = 0,
    maxPhaseADurationMs = 0,
    maxVramMb = 0,
    stepBudgetRatio = 1.0,
    baselineMatchedStep = false,
    maxDegradationPct = DEFAULT_FUNNEL_CONFIG.maxDegradationPct,
  } = {}
) {
  if (Number(exitCode) !== 0 || verifiedMetrics?.raw?.tests_passed === false || verifiedMetrics?.raw?.ok === false) {
    return {
      passed: false,
      failureKind: 'test_fail',
      degradationPct: null,
      reason: `Фаза A провалена: unit-тесты или скрипт завершились с ошибкой (exitCode=${exitCode})`,
    };
  }

  const raw = verifiedMetrics?.raw || {};
  const hasNanInRaw = Object.values(raw).some((v) => typeof v === 'number' && !Number.isFinite(v));
  const hasNanInLog = /\b(?:loss|val_bpb|bpb|grad_norm)\s*[:=]\s*(?:nan|inf|-inf)\b/i.test(String(execLog || ''));
  if (verifiedMetrics?.hardLimitViolated || hasNanInRaw || hasNanInLog) {
    return {
      passed: false,
      failureKind: 'nan_or_hard_limit',
      degradationPct: null,
      reason: verifiedMetrics?.violations?.length
        ? `Фаза A провалена: нарушение ограничений / NaN (${verifiedMetrics.violations.join('; ')})`
        : 'Фаза A провалена: обнаружен NaN/Inf или нарушение жёсткого ограничения',
    };
  }

  const peakVram = Number(raw.peak_vram_mb ?? raw.vram_mb ?? raw.max_vram_mb ?? 0);
  if (maxVramMb > 0 && Number.isFinite(peakVram) && peakVram > maxVramMb) {
    return {
      passed: false,
      failureKind: 'budget_exceeded',
      degradationPct: null,
      reason: `Фаза A провалена: превышен бюджет VRAM (${Math.round(peakVram)} MB > ${maxVramMb} MB)`,
    };
  }
  if (maxPhaseADurationMs > 0 && Number(elapsedMs) > maxPhaseADurationMs) {
    return {
      passed: false,
      failureKind: 'budget_exceeded',
      degradationPct: null,
      reason: `Фаза A провалена: превышен бюджет времени (${Math.round(elapsedMs)}ms > ${maxPhaseADurationMs}ms)`,
    };
  }

  const isPartialStepBudget = Number(stepBudgetRatio || 1) < 0.85 && !baselineMatchedStep;
  const baseForCmp = isPartialStepBudget ? null : resolveComparisonBaseline(baselineMetrics, baselineRegistry);
  const cmp = computePrimaryMetricDegradationPct(verifiedMetrics, baseForCmp, metricSchema);
  if (cmp && cmp.degradationPct > Number(maxDegradationPct || 3.0)) {
    return {
      passed: false,
      failureKind: 'baseline_regression',
      degradationPct: cmp.degradationPct,
      reason: `Фаза A провалена: просадка ${cmp.key} на ${cmp.degradationPct}% хуже Baseline (порог ${maxDegradationPct}%)`,
    };
  }

  return {
    passed: true,
    failureKind: '',
    degradationPct: cmp ? cmp.degradationPct : null,
    reason: 'Фаза A (Fast Screen) пройдена',
  };
}

export function enforceWinnerReproducibility(
  parsedVerdict = {},
  {
    isGpu = false,
    codeEnabled = true,
    phaseBCompleted = false,
    completedSeedsCount = 0,
    verifiedMetrics = null,
    baselineMetrics = null,
    baselineRegistry = null,
    reviewTier = 'full',
    fastScreenCutoff = false,
    requiredSeeds = DEFAULT_FUNNEL_CONFIG.requiredWinnerSeeds,
  } = {}
) {
  const out = { ...(parsedVerdict && typeof parsedVerdict === 'object' ? parsedVerdict : {}) };
  if (fastScreenCutoff) {
    out.status = 'dead';
    out.downgraded = parsedVerdict?.status !== 'dead';
    out.downgradeReason = 'Отсечено на Фазе A (Fast Screen)';
    return out;
  }
  if (out.status !== 'winner') {
    return { ...out, downgraded: false, downgradeReason: '' };
  }

  if (verifiedMetrics?.hardLimitViolated) {
    out.status = 'dead';
    out.downgraded = true;
    out.downgradeReason = `Нельзя присвоить winner при нарушении hard limit: ${(verifiedMetrics.violations || []).join('; ')}`;
    out.verdict = `${out.verdict || ''}\n[Проверка воспроизводимости]: ${out.downgradeReason}`.trim();
    return out;
  }

  if (reviewTier !== 'full') {
    out.status = 'promising';
    out.downgraded = true;
    out.downgradeReason = 'Статус winner запрещён при сокращённом/неполном review';
    out.verdict = `${out.verdict || ''}\n[Проверка воспроизводимости]: ${out.downgradeReason}`.trim();
    return out;
  }

  const metaSeeds = Array.isArray(verifiedMetrics?.meta?.seeds) ? verifiedMetrics.meta.seeds.length : 0;
  const completedRuns = Number(verifiedMetrics?.meta?.completed_runs || 0);
  const rawSeeds = Array.isArray(verifiedMetrics?.raw?.seeds) ? verifiedMetrics.raw.seeds.length : 0;
  const rawNSeeds = Number(
    verifiedMetrics?.raw?.n_seeds ??
      verifiedMetrics?.meta?.n_seeds ??
      verifiedMetrics?.raw?.num_seeds ??
      verifiedMetrics?.raw?.completed_runs ??
      0
  );
  const effectiveSeeds = Math.max(Number(completedSeedsCount || 0), metaSeeds, completedRuns, rawSeeds, rawNSeeds);

  const hasBaselineEvidence = Boolean(
    resolveComparisonBaseline(baselineMetrics, baselineRegistry) ||
      Number(verifiedMetrics?.beatsBaselineCount || 0) > 0 ||
      (Array.isArray(verifiedMetrics?.branchSummary) && verifiedMetrics.branchSummary.length >= 2) ||
      verifiedMetrics?.raw?.baseline_cache_hit === true ||
      Boolean(verifiedMetrics?.raw?.baseline_hash)
  );

  if (isGpu && codeEnabled) {
    if (!phaseBCompleted && effectiveSeeds < Number(requiredSeeds || 3)) {
      out.status = 'promising';
      out.downgraded = true;
      out.downgradeReason = `Требуется Фаза B (Full Confirm) на ${requiredSeeds} сидах; сейчас подтверждено сидов: ${effectiveSeeds}`;
      out.verdict = `${out.verdict || ''}\n[Проверка воспроизводимости]: ${out.downgradeReason}`.trim();
      return out;
    }
    if (!hasBaselineEvidence) {
      out.status = 'promising';
      out.downgraded = true;
      out.downgradeReason = 'Не зафиксировано честное сравнение с Baseline';
      out.verdict = `${out.verdict || ''}\n[Проверка воспроизводимости]: ${out.downgradeReason}`.trim();
      return out;
    }
  }

  return { ...out, downgraded: false, downgradeReason: '' };
}

export function createHeartbeatWatchdog({
  softTimeoutMs = 3600000,
  hardMaxTimeoutMs = 7200000,
  hangWindowMs = 300000,
  gpuIdleThresholdPct = 10,
  checkIntervalMs = 15000,
  isGpu = true,
  probeGpuFn = null,
  watchDir = '',
  nowFn = () => Date.now(),
  onKill = () => {},
  onExtend = () => {},
} = {}) {
  const startedAt = nowFn();
  const safeSoftMs = Math.max(50, Number(softTimeoutMs || 3600000));
  const safeHardMs = Math.max(safeSoftMs, Number(hardMaxTimeoutMs || safeSoftMs * 2));
  const safeHangMs = Math.max(20, Number(hangWindowMs || 300000));
  const safeCheckMs = Math.max(10, Number(checkIntervalMs || 15000));
  const safeIdlePct = Math.max(0, Math.min(100, Number(gpuIdleThresholdPct ?? 10)));

  let lastActivityAt = startedAt;
  let lastExtensionAt = 0;
  let extensions = 0;
  let consecutiveIdleTicks = 0;
  let lastGpuUtilPct = null;
  let hangDetected = false;
  let stopped = false;
  let checking = false;
  let timer = null;

  const inspectWatchDirMtime = () => {
    if (!watchDir || !fs.existsSync(watchDir)) return 0;
    let newest = 0;
    try {
      for (const name of fs.readdirSync(watchDir)) {
        if (!/^(?:seed_-?\d+\.json|metrics\.json|.*\.log)$/i.test(name)) continue;
        const st = fs.statSync(path.join(watchDir, name));
        if (st.mtimeMs > newest) newest = st.mtimeMs;
      }
    } catch {
      // ignore fs errors
    }
    return newest;
  };

  const tick = async () => {
    if (stopped || checking) return;
    checking = true;
    try {
      const now = nowFn();
      const dirMtime = inspectWatchDirMtime();
      if (dirMtime > lastActivityAt) {
        lastActivityAt = dirMtime;
        consecutiveIdleTicks = 0;
      }

      if (now - startedAt >= safeHardMs) {
        stopped = true;
        clearTimer();
        onKill('hard_ceiling', `Превышен жёсткий потолок времени (${safeHardMs}ms)`);
        return;
      }

      const silentMs = now - lastActivityAt;
      let gpuActive = false;
      if (isGpu && typeof probeGpuFn === 'function' && (silentMs >= safeHangMs || now - startedAt >= safeSoftMs)) {
        try {
          const res = await probeGpuFn();
          const gpus = Array.isArray(res?.gpus) ? res.gpus : [];
          if (gpus.length > 0) {
            lastGpuUtilPct = Math.max(...gpus.map((g) => Number(g?.utilPct || 0)));
            gpuActive = lastGpuUtilPct >= safeIdlePct;
          }
        } catch {
          // treat failed probe conservatively as unknown/idle
        }
      }

      if (gpuActive) {
        consecutiveIdleTicks = 0;
      } else if (silentMs >= safeHangMs) {
        consecutiveIdleTicks += 1;
        const requiredIdleTicks = isGpu && typeof probeGpuFn === 'function' ? 2 : 1;
        if (consecutiveIdleTicks >= requiredIdleTicks) {
          hangDetected = true;
          stopped = true;
          clearTimer();
          onKill(
            'hang_detected',
            `Зависание процесса: нет прогресса в логе ${Math.round(silentMs / 1000)}с и GPU util ${lastGpuUtilPct ?? 0}% < ${safeIdlePct}%`
          );
          return;
        }
      }

      if (now - startedAt >= safeSoftMs) {
        const logFresh = silentMs < safeHangMs;
        if (gpuActive || logFresh) {
          if (lastExtensionAt === 0 || now - lastExtensionAt >= safeCheckMs) {
            lastExtensionAt = now;
            extensions += 1;
            onExtend({ extensions, silentMs, gpuUtilPct: lastGpuUtilPct });
          }
        } else {
          stopped = true;
          clearTimer();
          onKill('soft_timeout_idle', `Истёк таймаут ${safeSoftMs}ms при неактивном процессе`);
        }
      }
    } finally {
      checking = false;
    }
  };

  function clearTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    touch() {
      lastActivityAt = nowFn();
      consecutiveIdleTicks = 0;
    },
    tick,
    start() {
      if (stopped || timer) return this;
      timer = setInterval(() => {
        void tick();
      }, safeCheckMs);
      timer.unref?.();
      return this;
    },
    stop() {
      stopped = true;
      clearTimer();
    },
    getStats() {
      return {
        extensions,
        hangDetected,
        lastActivityAt,
        lastGpuUtilPct,
      };
    },
  };
}

export function execWithHeartbeatWatchdog(
  bin,
  args = [],
  {
    cwd = process.cwd(),
    env = process.env,
    signal = null,
    softTimeoutMs = 3600000,
    hardMaxTimeoutMs = 7200000,
    hangWindowMs = 300000,
    gpuIdleThresholdPct = 10,
    checkIntervalMs = 15000,
    isGpu = true,
    probeGpuFn = null,
    scheduler = null,
    watchDir = '',
    maxBuffer = 2 * 1024 * 1024,
    onOutput = null,
    onExtend = null,
  } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Операция отменена');
      err.name = 'AbortError';
      err.statusCode = 499;
      reject(err);
      return;
    }

    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killedReason = '';
    let killedKind = '';

    const child = spawn(bin, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child?.pid) trackProcessGroup(child.pid);

    const watchdog = createHeartbeatWatchdog({
      softTimeoutMs,
      hardMaxTimeoutMs,
      hangWindowMs,
      gpuIdleThresholdPct,
      checkIntervalMs,
      isGpu,
      probeGpuFn,
      watchDir,
      onExtend,
      onKill: (kind, reason) => {
        killedKind = kind;
        killedReason = reason;
        void reapProcessGroup(child?.pid, { isGpu, probeGpuFn, scheduler, timeoutMs: 800 });
      },
    }).start();

    const cleanup = () => {
      watchdog.stop();
      if (child?.pid) untrackProcessGroup(child.pid);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void reapProcessGroup(child?.pid, { isGpu, probeGpuFn, scheduler, timeoutMs: 800 });
      const err = new Error('Операция отменена пользователем');
      err.name = 'AbortError';
      err.statusCode = 499;
      reject(err);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      watchdog.touch();
      if (stdout.length < maxBuffer) {
        stdout += chunk.slice(0, maxBuffer - stdout.length);
      }
      try {
        onOutput?.('stdout', chunk);
      } catch {
        // ignore observer errors
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      watchdog.touch();
      if (stderr.length < maxBuffer) {
        stderr += chunk.slice(0, maxBuffer - stderr.length);
      }
      try {
        onOutput?.('stderr', chunk);
      } catch {
        // ignore observer errors
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: false,
        exitCode: -1,
        stdout,
        stderr: [stderr, err?.message].filter(Boolean).join('\n'),
        elapsedMs: Date.now() - startedAt,
        killedReason: err?.message || 'spawn_error',
        killedKind: 'spawn_error',
        watchdogStats: watchdog.getStats(),
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const exitCode = Number.isInteger(code) ? code : -1;
      resolve({
        ok: exitCode === 0 && !killedReason,
        exitCode,
        stdout,
        stderr,
        elapsedMs: Date.now() - startedAt,
        killedReason,
        killedKind,
        watchdogStats: watchdog.getStats(),
      });
    });
  });
}

export function evaluateFastPathReviewGate({
  verifiedMetrics = null,
  reviewTier = 'full',
  fastScreenResult = null,
  baselineMetrics = null,
  baselineRegistry = null,
  metricSchema = [],
  degradationThresholdPct = 3.0,
  depth = 1,
  isHybrid = false,
} = {}) {
  if (fastScreenResult && fastScreenResult.passed === false) {
    return {
      fastPath: true,
      severity: 'hard_fail',
      maxSpawnChildren: 1,
      reason: fastScreenResult.reason || 'Отсечка Фазы A (Fast Screen)',
    };
  }
  if (reviewTier !== 'full') {
    return {
      fastPath: true,
      severity: 'hard_fail',
      maxSpawnChildren: 1,
      reason: `Сокращённый разбор: сбой разработки (${reviewTier})`,
    };
  }
  if (verifiedMetrics?.hardLimitViolated) {
    return {
      fastPath: true,
      severity: 'hard_fail',
      maxSpawnChildren: 1,
      reason: `Нарушение жёстких ограничений / NaN: ${(verifiedMetrics.violations || []).join('; ')}`,
    };
  }

  const baseForCmp = resolveComparisonBaseline(baselineMetrics, baselineRegistry);
  const cmp = computePrimaryMetricDegradationPct(verifiedMetrics, baseForCmp, metricSchema);
  if (cmp && cmp.degradationPct >= Number(degradationThresholdPct || 3.0)) {
    const hasParetoWin = Number(verifiedMetrics?.beatsBaselineCount || 0) >= 2;
    if (!hasParetoWin) {
      return {
        fastPath: true,
        severity: 'degradation',
        maxSpawnChildren: 1,
        reason: `Деградация ключевой метрики ${cmp.key} на ${cmp.degradationPct}% (>= ${degradationThresholdPct}%)`,
      };
    }
  }

  if (Number(verifiedMetrics?.worseThanBaselineCount || 0) > 0 && Number(verifiedMetrics?.beatsBaselineCount || 0) === 0) {
    return {
      fastPath: true,
      severity: 'degradation',
      maxSpawnChildren: 1,
      reason: 'Все замеры уступают Baseline без улучшений',
    };
  }

  if (
    Number(depth || 1) >= 2 &&
    !isHybrid &&
    verifiedMetrics?.verified &&
    Number(verifiedMetrics?.beatsBaselineCount || 0) === 0 &&
    baselineMetrics
  ) {
    return {
      fastPath: true,
      severity: 'no_gain',
      maxSpawnChildren: 1,
      reason: 'Глубокая ветка (>=2) без измеримого прироста против Baseline',
    };
  }

  return {
    fastPath: false,
    severity: 'normal',
    maxSpawnChildren: 2,
    reason: '',
  };
}

export function resolvePhaseModelProfile(
  phase = '',
  {
    baseModel = '',
    chairmanModel = '',
    teamModel = '',
    provider = 'antigravity',
    availableModels = null,
    isWinnerCandidate = false,
    isHybrid = false,
    depth = 0,
    pinnedByUser = false,
    errorRetries = 0,
    deriveModelFn = null,
  } = {}
) {
  const normPhase = String(phase || '').trim().toLowerCase();
  const normProvider = String(provider || 'antigravity').trim().toLowerCase() || 'antigravity';
  const isAgy = normProvider === 'antigravity';
  const applyEffortModel = (modelId, effort) => {
    if (normProvider !== 'antigravity' || typeof deriveModelFn !== 'function') return modelId;
    return deriveModelFn(modelId, effort, availableModels);
  };

  if (['developer', 'code_prep', 'gpu_exec'].includes(normPhase)) {
    const devModel = baseModel || (isAgy ? teamModel : '');
    const useV2Medium = Number(depth || 0) >= 2 && !isHybrid && !pinnedByUser && Number(errorRetries || 0) === 0;
    if (useV2Medium) {
      return { effort: 'medium', model: applyEffortModel(devModel, 'medium') };
    }
    return { effort: 'high', model: devModel };
  }

  if (
    ['inventor', 'seed_inventor', 'lead_hybrid', 'lead_winner', 'qa_winner'].includes(normPhase) ||
    (normPhase === 'lead' && (isWinnerCandidate || isHybrid)) ||
    (normPhase === 'qa' && isWinnerCandidate)
  ) {
    const rawModel = isAgy
      ? (normPhase.startsWith('lead') ? chairmanModel || baseModel : baseModel || teamModel)
      : (baseModel || '');
    return { effort: 'high', model: rawModel };
  }

  if (['fast_path_qa', 'fast_path_lead', 'index_update', 'log_summary', 'json_repair'].includes(normPhase)) {
    const srcModel = isAgy
      ? (normPhase === 'fast_path_lead' ? teamModel || chairmanModel || baseModel : teamModel || baseModel)
      : (baseModel || '');
    return { effort: 'low', model: applyEffortModel(srcModel, 'low') };
  }

  const medModel = baseModel || (isAgy ? teamModel : '');
  return { effort: 'medium', model: applyEffortModel(medModel, 'medium') };
}

export function extractSourceRefs(text = '') {
  const raw = String(text || '');
  const urls = [];
  const arxivIds = [];
  const urlMatches = raw.match(/https?:\/\/[^\s)>\]"'`]+/gi) || [];
  for (const u of urlMatches) {
    const clean = u.replace(/[.,;:!?]+$/, '');
    if (clean) urls.push(clean);
    const axFromUrl = clean.match(/arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}(?:v\d+)?)/i);
    if (axFromUrl) arxivIds.push(axFromUrl[1].replace(/v\d+$/i, ''));
  }
  const axMatches = raw.matchAll(/\barxiv\s*[:#]?\s*(\d{4}\.\d{4,5})(?:v\d+)?\b/gi);
  for (const m of axMatches) {
    arxivIds.push(m[1]);
  }
  return {
    urls: [...new Set(urls)],
    arxivIds: [...new Set(arxivIds)],
  };
}

export function loadVerifiedSources(worktreePath = '', fallback = null) {
  const empty = { version: 1, sources: [] };
  if (worktreePath) {
    const file = path.join(path.resolve(String(worktreePath)), VERIFIED_SOURCES_REL);
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && Array.isArray(parsed.sources)) {
          return { version: 1, sources: [...parsed.sources] };
        }
      } catch {
        // fallback below
      }
    }
  }
  if (fallback && typeof fallback === 'object' && Array.isArray(fallback.sources)) {
    return { version: 1, sources: [...fallback.sources] };
  }
  return empty;
}

export function saveVerifiedSources(worktreePath = '', storeObj = { version: 1, sources: [] }) {
  if (!worktreePath) return null;
  const file = path.join(path.resolve(String(worktreePath)), VERIFIED_SOURCES_REL);
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    sources: Array.isArray(storeObj?.sources) ? storeObj.sources.slice(-120) : [],
  };
  atomicWriteJsonSync(file, payload, { trailingNewline: true });
  return payload;
}

export function recordVerifiedSources(storeObj = null, { findings = [], text = '', nodeId = '', title = '' } = {}) {
  const next = {
    version: 1,
    sources: Array.isArray(storeObj?.sources) ? storeObj.sources.map((s) => ({ ...s })) : [],
  };
  const keyOf = (item) => {
    if (item.arxivId) return `arxiv:${item.arxivId}`;
    if (item.url) return `url:${item.url.toLowerCase()}`;
    return `title:${String(item.title || '').toLowerCase().slice(0, 80)}`;
  };
  const byKey = new Map(next.sources.map((s) => [keyOf(s), s]));
  const addItem = (item) => {
    const k = keyOf(item);
    if (!k || k === 'title:') return;
    if (byKey.has(k)) return;
    const tokens = [...tokenizeHypothesis(`${item.title || ''} ${item.insight || ''}`)].slice(0, 32);
    const entry = {
      title: String(item.title || '').slice(0, 200),
      url: String(item.url || '').slice(0, 360),
      arxivId: String(item.arxivId || '').slice(0, 32),
      insight: String(item.insight || '').slice(0, 600),
      nodeId: String(nodeId || ''),
      queryTokens: tokens,
      verifiedAt: new Date().toISOString(),
    };
    byKey.set(k, entry);
    next.sources.push(entry);
  };

  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || typeof f !== 'object') continue;
    const refs = extractSourceRefs(`${f.url || ''} ${f.title || ''} ${f.insight || ''}`);
    addItem({
      title: f.title || f.url || '',
      url: f.url || refs.urls[0] || '',
      arxivId: refs.arxivIds[0] || '',
      insight: f.insight || '',
    });
  }

  const textRefs = extractSourceRefs(text);
  for (const ax of textRefs.arxivIds) {
    addItem({ title: title || `arXiv:${ax}`, url: `https://arxiv.org/abs/${ax}`, arxivId: ax, insight: String(text || '').slice(0, 260) });
  }
  for (const u of textRefs.urls) {
    addItem({ title: title || u, url: u, arxivId: '', insight: String(text || '').slice(0, 260) });
  }

  return next;
}

export function shouldSkipWebScoutForNode(
  node,
  {
    lab = null,
    verifiedSources = null,
    parentNodes = [],
    maxWebSim = 0,
    isDeepenNode = false,
  } = {}
) {
  if (!lab?.webResearchEnabled) {
    return { skip: true, reason: 'web_disabled', formattedBrief: '' };
  }
  const inheritedText = [
    ...(Array.isArray(parentNodes) ? parentNodes.map((p) => p?.webBrief || '') : []),
  ]
    .filter(Boolean)
    .join('\n');
  if (isDeepenNode || Number(maxWebSim || 0) >= 0.35 || Number(node?.depth || 0) > 3) {
    return { skip: true, reason: 'inherited_or_deepen', formattedBrief: inheritedText.slice(0, 1800) };
  }

  const queryText = `${node?.title || ''} ${node?.hypothesis || ''}`.trim();
  if (OPEN_SEARCH_HINT_RE.test(queryText)) {
    return { skip: false, reason: 'open_search_or_formula_needed', formattedBrief: '' };
  }

  const sources = Array.isArray(verifiedSources?.sources) ? verifiedSources.sources : [];

  const nodeRefs = extractSourceRefs(queryText);
  const knownUrls = new Set(sources.map((s) => String(s.url || '').toLowerCase()).filter(Boolean));
  const knownArxiv = new Set(sources.map((s) => String(s.arxivId || '')).filter(Boolean));
  const parentRefs = extractSourceRefs(inheritedText);
  for (const u of parentRefs.urls) knownUrls.add(u.toLowerCase());
  for (const a of parentRefs.arxivIds) knownArxiv.add(a);

  const hasExplicitRefs = nodeRefs.urls.length > 0 || nodeRefs.arxivIds.length > 0;
  if (hasExplicitRefs) {
    const allUrlsKnown = nodeRefs.urls.every((u) => knownUrls.has(u.toLowerCase()));
    const allArxivKnown = nodeRefs.arxivIds.every((a) => knownArxiv.has(a));
    if (allUrlsKnown && allArxivKnown) {
      const matched = sources.filter(
        (s) =>
          (s.arxivId && nodeRefs.arxivIds.includes(s.arxivId)) ||
          (s.url && nodeRefs.urls.includes(s.url.toLowerCase()))
      );
      const formattedBrief = matched.length
        ? `Верифицированные источники из кэша сессии (verified_sources.json):\n${matched
            .map((m) => `- ${m.title}${m.url ? ` (${m.url})` : ''}: ${m.insight}`)
            .join('\n')}`
        : inheritedText.slice(0, 1800);
      return { skip: true, reason: 'sources_already_verified', formattedBrief };
    }
    return { skip: false, reason: 'unverified_source_ref', formattedBrief: '' };
  }

  const hasLocalCodeTarget =
    /\.(?:mjs|js|ts|py|rs|go|css)\b|(?:^|\s)(?:src|lib|tests|public)\//i.test(queryText) ||
    (Array.isArray(node?.targetFiles) && node.targetFiles.length > 0);
  const needsExternalOrGpuWeb = /(?:cuda|triton|torch\.compile|oom|arxiv|paper|стать|формул|open\s*search)/i.test(
    queryText
  );
  if (hasLocalCodeTarget && !needsExternalOrGpuWeb) {
    return {
      skip: true,
      reason: 'local_code_audit_no_web_needed',
      formattedBrief: inheritedText.slice(0, 1200),
    };
  }

  const qTokens = tokenizeHypothesis(queryText);
  if (sources.length > 0 && qTokens.size >= 2) {
    const scored = sources
      .map((s) => {
        const sTokens = Array.isArray(s.queryTokens) && s.queryTokens.length
          ? new Set(s.queryTokens)
          : tokenizeHypothesis(`${s.title || ''} ${s.insight || ''}`);
        return { s, sim: jaccardSimilarity(qTokens, sTokens) };
      })
      .filter((x) => x.sim >= 0.3)
      .sort((a, b) => b.sim - a.sim);
    if (scored.length >= 2 || (scored.length >= 1 && scored[0].sim >= 0.45)) {
      const formattedBrief = `Кэш верифицированных источников сессии:\n${scored
        .slice(0, 4)
        .map((x) => `- ${x.s.title}${x.s.url ? ` (${x.s.url})` : ''}: ${x.s.insight}`)
        .join('\n')}`;
      return { skip: true, reason: 'topic_covered_by_session_cache', formattedBrief };
    }
  }

  return { skip: false, reason: 'novel_hypothesis', formattedBrief: '' };
}

export function computeDepthDecayPenalty(depth = 0) {
  const d = Number(depth || 0);
  if (d <= 4) return 0;
  return (d - 4) * 15;
}

function resolveNodePrimaryScalar(node, metricSchema = []) {
  if (!node) return null;
  const fromRaw = extractPrimaryMetricValue(node.verifiedMetrics?.raw || null, metricSchema);
  if (fromRaw) return fromRaw;
  for (const it of Array.isArray(node.verifiedMetrics?.items) ? node.verifiedMetrics.items : []) {
    if (it && it.numValue !== null && Number.isFinite(Number(it.numValue))) {
      return {
        key: String(it.key || it.label || 'metric').toLowerCase(),
        value: Number(it.numValue),
        direction: inferMetricDirection(it.key || it.label, metricSchema),
      };
    }
  }
  for (const m of Array.isArray(node.metrics) ? node.metrics : []) {
    const rawNum = Number.parseFloat(String(m?.value || '').replace(/[^\d.+-]/g, ''));
    if (Number.isFinite(rawNum)) {
      return {
        key: String(m.label || 'metric').toLowerCase(),
        value: rawNum,
        direction: inferMetricDirection(m.label, metricSchema),
      };
    }
  }
  return null;
}

export function evaluateBranchDiminishingReturns(
  lab,
  node,
  { noiseThresholdPct = 0.15, consecutiveCount = 2 } = {}
) {
  if (!lab || !node || !Array.isArray(lab.nodes)) {
    return { shouldStop: false, consecutiveSmallGains: [], reason: '' };
  }
  if (node.edgeKind === 'hybrid' || (Array.isArray(node.parentIds) && node.parentIds.length >= 2)) {
    return { shouldStop: false, consecutiveSmallGains: [], reason: '' };
  }
  const byId = new Map(lab.nodes.map((n) => [n.id, n]));
  const chain = [];
  let cur = node;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.id !== node.id && cur.id !== 'n-root' && (cur.status === 'promising' || cur.status === 'winner')) {
      const prim = resolveNodePrimaryScalar(cur, lab.metricSchema);
      if (prim && prim.value !== 0) chain.unshift({ node: cur, prim });
    }
    const pid = Array.isArray(cur.parentIds) ? cur.parentIds[0] : '';
    cur = pid ? byId.get(pid) : null;
  }

  if (lab?.baselineMetrics && chain.length >= consecutiveCount) {
    const firstKey = chain[0]?.prim?.key;
    const baseValRaw = firstKey ? lab.baselineMetrics[firstKey] : null;
    if (Number.isFinite(Number(baseValRaw)) && Number(baseValRaw) !== 0 && Number(chain[0]?.node?.depth || 0) === 1) {
      chain.unshift({
        node: { id: 'n-root', depth: 0 },
        prim: { key: firstKey, value: Number(baseValRaw), direction: chain[0].prim.direction },
      });
    }
  }

  if (chain.length < consecutiveCount + 1) {
    return { shouldStop: false, consecutiveSmallGains: [], reason: '' };
  }

  const gains = [];
  for (let i = 1; i < chain.length; i += 1) {
    const prev = chain[i - 1];
    const curr = chain[i];
    if (prev.prim.key !== curr.prim.key) {
      gains.length = 0;
      continue;
    }
    const relPct = ((curr.prim.value - prev.prim.value) / Math.abs(prev.prim.value)) * 100;
    const gainPct = prev.prim.direction === 'min' ? -relPct : relPct;
    gains.push(Number(gainPct.toFixed(4)));
  }

  if (gains.length >= consecutiveCount) {
    const tail = gains.slice(-consecutiveCount);
    const threshold = Number(noiseThresholdPct ?? 0.15);
    if (tail.every((g) => g < threshold)) {
      return {
        shouldStop: true,
        consecutiveSmallGains: tail,
        reason: `Stopping rule: ${consecutiveCount} последовательных потомка дали прирост [${tail.map((g) => `${g}%`).join(', ')}] ниже порога шума ${threshold}%`,
      };
    }
  }
  return { shouldStop: false, consecutiveSmallGains: [], reason: '' };
}

export function applyStoppingRuleToQueuedBranches(store, labId, { noiseThresholdPct = 0.15, consecutiveCount = 2 } = {}) {
  if (!store || !labId) return [];
  const lab = store.getLab(labId);
  const pruned = [];
  for (const node of [...(lab?.nodes || [])]) {
    if (!node || node.status !== 'queued' || node.pinnedByUser) continue;
    if (node.edgeKind === 'branch' && Number(node.depth || 0) <= 1) continue;
    const res = evaluateBranchDiminishingReturns(lab, node, { noiseThresholdPct, consecutiveCount });
    if (res.shouldStop) {
      store.updateNode(labId, node.id, {
        status: 'dead',
        deadReason: res.reason,
        verdict: res.reason,
      });
      pruned.push(node.id);
    }
  }
  return pruned;
}
