import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import { loadConfig } from './config.mjs';

const execFileAsync = promisify(execFile);

let prevProcStat = null;
let cachedCpuCount = 0;

const MAX_AUTOTUNE_RE = /torch\.compile\s*\([^)]*mode\s*=\s*['"]max-autotune(?:-no-cudagraphs)?['"]|max_autotune_gemm/i;
const COMPILE_RE = /torch\.compile/i;
const BF16_RE = /\b(bf16|bfloat16)\b/i;

export const activeProcessGroups = new Set();

export function trackProcessGroup(pid) {
  const num = Number(pid);
  if (Number.isInteger(num) && num > 0) {
    activeProcessGroups.add(num);
  }
}

export function untrackProcessGroup(pid) {
  const num = Number(pid);
  if (Number.isInteger(num) && num > 0) {
    activeProcessGroups.delete(num);
  }
}

export function checkTorchCompileSafety(command = '', { smCount = 48, computeCapability = null, arch = null } = {}) {
  const cmd = String(command || '');
  const ccStr = computeCapability == null ? '' : String(computeCapability).trim();
  const isTuring = ccStr === '7.5' || /turing|rtx\s*20\d\d|titan\s*rtx|\bt4\b/i.test(String(arch || ''));
  const hasCompile = COMPILE_RE.test(cmd);
  const hasMaxAutotune = MAX_AUTOTUNE_RE.test(cmd);
  const usesBf16 = BF16_RE.test(cmd);
  const blocked = (smCount <= 48 || isTuring) && hasMaxAutotune;

  const warnings = [];
  if (isTuring && usesBf16) {
    warnings.push('Turing CC 7.5 lacks native bf16 tensor cores; prefer fp16 over bf16');
  }
  if (hasCompile) {
    warnings.push('Run Triton/torch.compile warmup outside the benchmark measurement window');
    warnings.push('Check state_dict keys for _orig_mod. prefix when saving/loading compiled models');
  }

  return {
    safe: !blocked,
    blocked,
    smCount,
    computeCapability: ccStr || (isTuring ? '7.5' : null),
    isTuring,
    hasMaxAutotune,
    checkOrigModPrefix: hasCompile,
    warnings,
    reason: blocked ? `max_autotune_gemm disabled on <=48 SM / Turing CC 7.5 GPUs (smCount=${smCount})` : null,
  };
}

export async function reapProcessGroup(
  pid,
  {
    isGpu = false,
    probeGpuFn = null,
    scheduler = null,
    baselineFreeMb = null,
    minRecoveredMb = 0,
    timeoutMs = 1500,
    pollMs = 50,
    killFn = (p, s) => process.kill(p, s),
  } = {}
) {
  const num = Number(pid);
  if (Number.isInteger(num) && num > 0) {
    let killedGroup = false;
    if (process.platform !== 'win32') {
      try {
        killFn(-num, 'SIGKILL');
        killedGroup = true;
      } catch {
        // fallback to direct pid
      }
    }
    if (!killedGroup) {
      try {
        killFn(num, 'SIGKILL');
      } catch {
        // already dead
      }
    }
    activeProcessGroups.delete(num);
  }
  if (isGpu) {
    scheduler?.invalidateProbeCache?.();
  }
  let polls = 0;
  let freeMb = null;
  if (isGpu && typeof probeGpuFn === 'function') {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs || 1500));
    const stepMs = Math.max(15, Number(pollMs || 50));
    while (true) {
      polls += 1;
      try {
        const gRes = await probeGpuFn();
        const g0 = Array.isArray(gRes?.gpus) ? gRes.gpus[0] : null;
        if (g0 && Number.isFinite(Number(g0.freeMb))) {
          freeMb = Number(g0.freeMb);
          const recoveredEnough =
            baselineFreeMb == null || freeMb >= Number(baselineFreeMb) + Math.max(0, Number(minRecoveredMb || 0));
          if (recoveredEnough) break;
        } else {
          break;
        }
      } catch {
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, stepMs));
    }
    scheduler?.invalidateProbeCache?.();
  }
  return { reaped: true, polls, freeMb };
}

export function installSidecarShutdownHook({
  activePgids = activeProcessGroups,
  onShutdown = null,
  target = process,
  killFn = (p, s) => process.kill(p, s),
} = {}) {
  let fired = false;
  const onExit = (code) => {
    if (fired) return;
    fired = true;
    for (const pid of [...activePgids]) {
      const targetPid = process.platform !== 'win32' ? -pid : pid;
      try {
        killFn(targetPid, 'SIGKILL');
      } catch {
        try {
          killFn(pid, 'SIGKILL');
        } catch {
          // already dead
        }
      }
      activePgids.delete(pid);
    }
    try {
      onShutdown?.('exit', code);
    } catch {
      // ignore
    }
  };
  target.once('exit', onExit);
  return function dispose() {
    if (typeof target.off === 'function') target.off('exit', onExit);
    else target.removeListener?.('exit', onExit);
    return fired;
  };
}

async function parseProcStatSample() {
  try {
    const raw = await fsp.readFile('/proc/stat', 'utf8');
    const first = raw.split(/\r?\n/)[0] || '';
    if (!first.startsWith('cpu ')) return null;
    const nums = first
      .trim()
      .split(/\s+/)
      .slice(1)
      .map((v) => Number(v) || 0);
    if (nums.length < 4) return null;
    const idle = (nums[3] || 0) + (nums[4] || 0);
    const total = nums.reduce((acc, n) => acc + n, 0);
    return { idle, total };
  } catch {
    return null;
  }
}

export async function probeGpuMetrics({ execFn = execFileAsync, timeoutMs = 2500 } = {}) {
  try {
    const { stdout } = await execFn(
      'nvidia-smi',
      ['--query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.free,memory.total', '--format=csv,noheader,nounits'],
      { timeout: timeoutMs }
    ).catch(() =>
      execFn(
        'nvidia-smi',
        ['--query-gpu=index,name,utilization.gpu,memory.used,memory.free,memory.total', '--format=csv,noheader,nounits'],
        { timeout: timeoutMs }
      )
    );
    const lines = String(stdout || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const gpus = [];
    for (const line of lines) {
      const parts = line.split(',').map((s) => s.trim());
      if (parts.length < 6) continue;
      const hasUuid = parts.length >= 7 && parts[1].startsWith('GPU-');
      const offset = hasUuid ? 1 : 0;
      const index = Number.parseInt(parts[0], 10);
      const uuid = hasUuid ? parts[1] : '';
      const name = parts[1 + offset] || `GPU ${index}`;
      const utilPct = Number.parseFloat(parts[2 + offset]);
      const usedMb = Number.parseFloat(parts[3 + offset]);
      const freeMb = Number.parseFloat(parts[4 + offset]);
      const totalMb = Number.parseFloat(parts[5 + offset]);
      gpus.push({
        index: Number.isFinite(index) ? index : gpus.length,
        ...(uuid ? { uuid } : {}),
        name,
        utilPct: Number.isFinite(utilPct) ? Math.max(0, Math.min(100, Math.round(utilPct))) : 0,
        usedMb: Number.isFinite(usedMb) ? Math.max(0, Math.round(usedMb)) : 0,
        freeMb: Number.isFinite(freeMb) ? Math.max(0, Math.round(freeMb)) : 0,
        totalMb: Number.isFinite(totalMb) ? Math.max(0, Math.round(totalMb)) : 0,
        computeApps: [],
      });
    }
    if (gpus.length > 0) {
      try {
        const appsRes = await execFn(
          'nvidia-smi',
          ['--query-compute-apps=gpu_uuid,pid,used_memory', '--format=csv,noheader,nounits'],
          { timeout: Math.min(1500, timeoutMs) }
        );
        for (const appLine of String(appsRes?.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
          const ap = appLine.split(',').map((s) => s.trim());
          if (ap.length < 3) continue;
          const [gpuUuid, pidRaw, memRaw] = ap;
          const pid = Number.parseInt(pidRaw, 10);
          const usedMb = Number.parseFloat(memRaw);
          if (!Number.isFinite(pid)) continue;
          const targetGpu = gpus.find((g) => g.uuid && g.uuid === gpuUuid) || (gpus.length === 1 ? gpus[0] : null);
          targetGpu?.computeApps.push({
            pid,
            usedMb: Number.isFinite(usedMb) ? Math.max(0, Math.round(usedMb)) : 0,
          });
        }
      } catch {
        // compute-apps optional
      }
    }
    return { available: gpus.length > 0, gpus };
  } catch {
    return { available: false, gpus: [] };
  }
}

export async function probeCpuRamMetrics() {
  if (!cachedCpuCount) {
    cachedCpuCount = Math.max(1, os.cpus()?.length || 1);
  }
  const cpuCount = cachedCpuCount;
  const load1 = Number(os.loadavg()?.[0] || 0);
  const totalRamMb = Math.max(1, Math.round(os.totalmem() / (1024 * 1024)));
  const freeRamMb = Math.max(0, Math.round(os.freemem() / (1024 * 1024)));

  let cpuUtilPct = Math.min(100, Math.max(0, Math.round((load1 / cpuCount) * 100)));
  const curSample = await parseProcStatSample();
  if (curSample && prevProcStat && curSample.total > prevProcStat.total) {
    const dTotal = curSample.total - prevProcStat.total;
    const dIdle = Math.max(0, curSample.idle - prevProcStat.idle);
    cpuUtilPct = Math.min(100, Math.max(0, Math.round(((dTotal - dIdle) / dTotal) * 100)));
  }
  if (curSample) {
    prevProcStat = curSample;
  }

  return {
    cpuCount,
    load1: Number(load1.toFixed(2)),
    cpuUtilPct,
    freeRamMb,
    totalRamMb,
  };
}

export class ResourceScheduler {
  constructor(opts = {}) {
    const underNodeTest = Boolean(process.env.NODE_TEST_CONTEXT && !opts.forceHostProbe);
    this.probeGpu =
      typeof opts.probeGpu === 'function'
        ? opts.probeGpu
        : underNodeTest
          ? async () => ({ available: false, gpus: [] })
          : () => probeGpuMetrics();
    this.probeCpuRam =
      typeof opts.probeCpuRam === 'function'
        ? opts.probeCpuRam
        : underNodeTest
          ? async () => ({
              cpuCount: Math.max(1, os.cpus()?.length || 4),
              load1: 0,
              cpuUtilPct: 10,
              freeRamMb: 16384,
              totalRamMb: 32768,
            })
          : () => probeCpuRamMetrics();
    this.pollIntervalMs = Math.max(10, Number(opts.pollIntervalMs || 2500));
    this.snapshotCacheMs = Math.max(0, Number(opts.snapshotCacheMs ?? 3000));
    this.waiterCacheMs = Math.max(0, Number(opts.waiterCacheMs ?? Math.min(this.snapshotCacheMs, 900)));
    this.probeTimeoutMs = Math.max(50, Number(opts.probeTimeoutMs ?? 2500));
    this.liveCudaReserveMb = Math.max(0, Number(opts.liveCudaReserveMb ?? 896));
    this.cudaContextOverheadMb = Math.max(0, Number(opts.cudaContextOverheadMb ?? 400));
    this.thinkMaxSlots = Math.max(1, Number(opts.thinkMaxSlots ?? 4));
    this.thinkMinSlots = Math.max(1, Math.min(2, this.thinkMaxSlots));
    this.thinkWidth = this.thinkMaxSlots;
    this.agingStepMs = Math.max(10, Number(opts.agingStepMs ?? 15000));
    this.agingMaxBoost = Math.max(0, Number(opts.agingMaxBoost ?? 5));
    this._thresholdsOverride = opts;

    this.activeGpu = new Map();
    this.activeCpu = new Map();
    this.activeThink = new Map();
    this.gpuQueue = [];
    this.cpuQueue = [];
    this.thinkQueue = [];
    this._cachedSnapshot = null;
    this._cachedAt = 0;
    this._inFlightMetrics = null;
    this._inFlightForceProbe = null;
    this._pollTimer = null;
    this._draining = false;
    this._cleanThinkStreak = 0;
    this.probeStats = { calls: 0, cacheHits: 0, coalesced: 0, timeouts: 0, errors: 0, fallbacks: 0 };
  }

  invalidateProbeCache() {
    this._cachedSnapshot = null;
    this._cachedAt = 0;
  }

  reportThinkSignal({ rateLimited = false, eventLoopLagMs = 0, clean = false } = {}) {
    const prev = this.thinkWidth;
    if (rateLimited) {
      this.thinkWidth = Math.min(this.thinkWidth, this.thinkMinSlots);
      this._cleanThinkStreak = 0;
    } else if (Number(eventLoopLagMs || 0) > 40) {
      this.thinkWidth = Math.max(this.thinkMinSlots, this.thinkWidth - 1);
      this._cleanThinkStreak = 0;
    } else if (clean) {
      this._cleanThinkStreak += 1;
      if (this._cleanThinkStreak >= 3) {
        this.thinkWidth = Math.min(this.thinkMaxSlots, this.thinkWidth + 1);
        this._cleanThinkStreak = 0;
      }
    }
    if (this.thinkWidth > prev && this.thinkQueue.length > 0) {
      void this._drainQueues(false);
    }
    return this.thinkWidth;
  }

  _thresholds() {
    const cfg = loadConfig();
    const o = this._thresholdsOverride || {};
    const cpuCores = Math.max(1, os.cpus()?.length || 1);
    const autoCpuMax = Math.max(2, Math.min(4, Math.floor(cpuCores / 2) || 2));
    return {
      gpuMaxSlots: Math.max(1, Number(o.gpuMaxSlots || 1)),
      gpuMinFreeVramMb: Math.max(0, Number(o.gpuMinFreeVramMb ?? cfg.gpuMinFreeMb ?? 2048)),
      gpuMaxUtilPct: Math.max(1, Math.min(100, Number(o.gpuMaxUtilPct ?? cfg.gpuMaxUtil ?? 80))),
      cpuMaxSlots: Math.max(1, Number(o.cpuMaxSlots || cfg.maxCpuLabs || autoCpuMax)),
      cpuMaxUtilPct: Math.max(1, Math.min(100, Number(o.cpuMaxUtilPct ?? cfg.cpuMaxUtil ?? 85))),
      minFreeRamMb: Math.max(0, Number(o.minFreeRamMb ?? cfg.minFreeRamMb ?? 2048)),
      thinkMaxSlots: this.thinkMaxSlots,
    };
  }

  _buildLocalFallbackCpuRam() {
    const cpuCount = Math.max(1, os.cpus()?.length || 1);
    const totalRamMb = Math.max(1, Math.round(os.totalmem() / (1024 * 1024)));
    const freeRamMb = Math.max(0, Math.round(os.freemem() / (1024 * 1024)));
    return { cpuCount, load1: 0, cpuUtilPct: 0, freeRamMb, totalRamMb, fallback: true };
  }

  async _readLiveMetrics(force = false) {
    const now = Date.now();
    if (force) {
      if (this._inFlightForceProbe) {
        this.probeStats.coalesced += 1;
        return this._inFlightForceProbe;
      }
    } else {
      const hasWaiters = this.gpuQueue.length > 0 || this.cpuQueue.length > 0;
      const effectiveCacheMs = hasWaiters ? Math.min(this.snapshotCacheMs, this.waiterCacheMs) : this.snapshotCacheMs;
      if (this._cachedSnapshot && effectiveCacheMs > 0 && now - this._cachedAt < effectiveCacheMs) {
        this.probeStats.cacheHits += 1;
        return this._cachedSnapshot;
      }
      if (this._inFlightForceProbe || this._inFlightMetrics) {
        this.probeStats.coalesced += 1;
        return this._inFlightForceProbe || this._inFlightMetrics;
      }
    }

    this.probeStats.calls += 1;
    let timer = null;
    const rawProbe = (async () => {
      const [gpuRes, cpuRes] = await Promise.allSettled([
        Promise.resolve().then(() => this.probeGpu()),
        Promise.resolve().then(() => this.probeCpuRam()),
      ]);
      const gpuFailed = gpuRes.status === 'rejected';
      const cpuFailed = cpuRes.status === 'rejected';
      if (gpuFailed || cpuFailed) {
        this.probeStats.errors += 1;
        this.probeStats.fallbacks += 1;
      }
      const gpu = gpuRes.status === 'fulfilled' && gpuRes.value && typeof gpuRes.value === 'object'
        ? gpuRes.value
        : { available: false, gpus: [], fallback: true };
      const cpuRam = cpuRes.status === 'fulfilled' && cpuRes.value && typeof cpuRes.value === 'object'
        ? cpuRes.value
        : this._buildLocalFallbackCpuRam();
      return {
        ts: new Date().toISOString(),
        gpu,
        cpuRam,
        fallback: Boolean(gpuFailed || cpuFailed),
      };
    })();

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('Resource probe timeout');
        err.name = 'ProbeTimeoutError';
        reject(err);
      }, this.probeTimeoutMs);
      timer.unref?.();
    });

    const probePromise = Promise.race([rawProbe, timeoutPromise])
      .then((snap) => {
        if (!snap.fallback) {
          this._cachedSnapshot = snap;
          this._cachedAt = Date.now();
        }
        return snap;
      })
      .catch((err) => {
        if (err?.name === 'ProbeTimeoutError') {
          this.probeStats.timeouts += 1;
        } else {
          this.probeStats.errors += 1;
        }
        this.probeStats.fallbacks += 1;
        return {
          ts: new Date().toISOString(),
          gpu: { available: false, gpus: [], fallback: true },
          cpuRam: this._buildLocalFallbackCpuRam(),
          fallback: true,
        };
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
        if (force) {
          if (this._inFlightForceProbe === probePromise) this._inFlightForceProbe = null;
        } else if (this._inFlightMetrics === probePromise) {
          this._inFlightMetrics = null;
        }
      });

    if (force) {
      this._inFlightForceProbe = probePromise;
    } else {
      this._inFlightMetrics = probePromise;
    }
    return probePromise;
  }

  _canStartThink() {
    if (this.activeThink.size >= this.thinkWidth) {
      return {
        ok: false,
        reason: `Достигнут лимит параллельных Think-фаз (${this.activeThink.size}/${this.thinkWidth})`,
      };
    }
    return { ok: true, reason: '' };
  }

  _canStartGpu(entry, metrics, th) {
    if (this.activeGpu.size >= th.gpuMaxSlots) {
      const holders = [...this.activeGpu.values()].map((h) => h.label || h.ownerId).filter(Boolean);
      return { ok: false, reason: `GPU занят другой лабораторией (${holders.join(', ') || 'активный слот'})` };
    }
    const gpus = Array.isArray(metrics?.gpu?.gpus) ? metrics.gpu.gpus : [];
    if (metrics?.gpu?.available && gpus.length > 0) {
      const reqVramMb = entry?.vramMb != null && Number(entry.vramMb) > 0 ? Number(entry.vramMb) : null;
      const needVram = reqVramMb !== null ? reqVramMb : Number(entry?.minFreeVramMb ?? th.gpuMinFreeVramMb);
      let activeReservedMb = 0;
      for (const h of this.activeGpu.values()) {
        activeReservedMb += Math.max(0, Number(h?.vramMb || 0));
      }
      const suitable = gpus.find((g) => {
        const totalMb = Number(g.totalMb || 0);
        const freeMb = Number(g.freeMb || 0);
        const measuredUsed = Math.max(0, Number(g.usedMb ?? (totalMb > 0 ? totalMb - freeMb : 0)));
        const utilPct = Number(g.utilPct || 0);
        const baseEffectiveFree =
          reqVramMb !== null
            ? freeMb - this.liveCudaReserveMb
            : Math.max(0, freeMb - Math.min(this.liveCudaReserveMb, 512));
        const effectiveFree = Math.max(0, baseEffectiveFree - activeReservedMb);
        const lazyCudaGuardFailed =
          reqVramMb !== null &&
          activeReservedMb > 0 &&
          totalMb > 0 &&
          Math.max(measuredUsed, activeReservedMb) + reqVramMb + this.cudaContextOverheadMb > totalMb;
        if (effectiveFree < needVram || utilPct > th.gpuMaxUtilPct || lazyCudaGuardFailed) return false;
        if (entry?.strict) {
          const ignorePids = Array.isArray(entry.ignorePids) ? entry.ignorePids : [];
          const apps = Array.isArray(g.computeApps) ? g.computeApps : [];
          const heavyForeign = apps.some((a) => Number(a?.usedMb || 0) > 256 && !ignorePids.includes(a.pid));
          if (heavyForeign) return false;
        }
        return true;
      });
      if (!suitable) {
        const primary = gpus[0];
        return {
          ok: false,
          reason: `GPU загружен внешним процессом (util ${primary.utilPct}%, свободно ${primary.freeMb} MB VRAM, требуется ≥ ${needVram} MB и ≤ ${th.gpuMaxUtilPct}%)`,
        };
      }
    }
    return { ok: true, reason: '' };
  }

  _canStartCpu(entry, metrics, th) {
    if (entry?.strict && this.activeCpu.size > 0) {
      return {
        ok: false,
        reason: `Strict CPU-бенчмарк ожидает освобождения всех CPU-слотов (${this.activeCpu.size} занято)`,
      };
    }
    if ([...this.activeGpu.values()].some((h) => h.strict)) {
      return {
        ok: false,
        reason: 'Ожидание завершения активного strict GPU-бенчмарка',
      };
    }
    if ([...this.activeCpu.values()].some((h) => h.strict)) {
      return {
        ok: false,
        reason: 'Ожидание завершения активного strict CPU-бенчмарка',
      };
    }
    if (this.activeCpu.size >= th.cpuMaxSlots) {
      return {
        ok: false,
        reason: `Достигнут лимит параллельных CPU-лабораторий (${this.activeCpu.size}/${th.cpuMaxSlots})`,
      };
    }
    const cpuUtil = Number(metrics?.cpuRam?.cpuUtilPct || 0);
    const freeRamMb = Number(metrics?.cpuRam?.freeRamMb || 0);
    if (cpuUtil > th.cpuMaxUtilPct) {
      return {
        ok: false,
        reason: `Высокая нагрузка CPU (${cpuUtil}% > ${th.cpuMaxUtilPct}%)`,
      };
    }
    if (th.minFreeRamMb > 0 && freeRamMb < th.minFreeRamMb) {
      return {
        ok: false,
        reason: `Недостаточно свободной RAM (${freeRamMb} MB < ${th.minFreeRamMb} MB)`,
      };
    }
    return { ok: true, reason: '' };
  }

  _effectivePriority(entry, now = Date.now()) {
    const base = Number(entry?.priority || 0);
    const waited = Math.max(0, now - Number(entry?.enqueuedAt || now));
    const boost = Math.min(this.agingMaxBoost, Math.floor(waited / this.agingStepMs));
    return base + boost;
  }

  _pickBestQueueIndex(queue, now = Date.now()) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    let bestEnqueuedAt = Infinity;
    for (let i = 0; i < queue.length; i += 1) {
      const item = queue[i];
      if (!item || item.cancelled) continue;
      const score = this._effectivePriority(item, now);
      const enq = Number(item.enqueuedAt || 0);
      if (score > bestScore || (score === bestScore && enq < bestEnqueuedAt)) {
        bestIdx = i;
        bestScore = score;
        bestEnqueuedAt = enq;
      }
    }
    return bestIdx;
  }

  _pruneCancelled(queue) {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (!queue[i] || queue[i].cancelled) queue.splice(i, 1);
    }
  }

  _ensurePollTimer() {
    if (this._pollTimer) return;
    if (this.gpuQueue.length === 0 && this.cpuQueue.length === 0 && this.thinkQueue.length === 0) return;
    this._pollTimer = setInterval(() => {
      void this._drainQueues(false);
    }, this.pollIntervalMs);
    this._pollTimer.unref?.();
  }

  _stopPollTimerIfIdle() {
    if (this.gpuQueue.length === 0 && this.cpuQueue.length === 0 && this.thinkQueue.length === 0 && this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  async _drainQueues(forceProbe = false) {
    if (this._draining) {
      this._drainPending = true;
      return;
    }
    if (this.gpuQueue.length === 0 && this.cpuQueue.length === 0 && this.thinkQueue.length === 0) {
      this._stopPollTimerIfIdle();
      return;
    }
    this._draining = true;
    this._drainPending = false;
    try {
      const th = this._thresholds();
      const now = Date.now();

      this._pruneCancelled(this.thinkQueue);
      while (this.thinkQueue.length > 0) {
        const idx = this._pickBestQueueIndex(this.thinkQueue, now);
        if (idx < 0) break;
        const check = this._canStartThink();
        if (!check.ok) {
          this._notifyQueuePositions(this.thinkQueue, 'waiting_think', check.reason, null);
          break;
        }
        const [chosen] = this.thinkQueue.splice(idx, 1);
        this._grantEntry(chosen, 'think', null);
      }

      if (this.gpuQueue.length > 0 || this.cpuQueue.length > 0) {
        const metrics = await this._readLiveMetrics(forceProbe);

        this._pruneCancelled(this.gpuQueue);
        const drainMetrics = metrics
          ? {
              ...metrics,
              gpu: metrics.gpu
                ? {
                    ...metrics.gpu,
                    gpus: Array.isArray(metrics.gpu.gpus) ? metrics.gpu.gpus.map((g) => ({ ...g })) : [],
                  }
                : metrics.gpu,
            }
          : metrics;
        while (this.gpuQueue.length > 0) {
          const idx = this._pickBestQueueIndex(this.gpuQueue, now);
          if (idx < 0) break;
          const head = this.gpuQueue[idx];
          const check = this._canStartGpu(head, drainMetrics, th);
          if (!check.ok) {
            this._notifyQueuePositions(this.gpuQueue, 'waiting_gpu', check.reason, drainMetrics);
            break;
          }
          this.gpuQueue.splice(idx, 1);
          this._grantEntry(head, 'gpu', drainMetrics);
        }

        this._pruneCancelled(this.cpuQueue);
        while (this.cpuQueue.length > 0) {
          const idx = this._pickBestQueueIndex(this.cpuQueue, now);
          if (idx < 0) break;
          const head = this.cpuQueue[idx];
          const check = this._canStartCpu(head, metrics, th);
          if (!check.ok) {
            this._notifyQueuePositions(this.cpuQueue, 'waiting_cpu', check.reason, metrics);
            break;
          }
          this.cpuQueue.splice(idx, 1);
          this._grantEntry(head, 'cpu', metrics);
        }
      }
    } finally {
      this._draining = false;
      this._stopPollTimerIfIdle();
      if (this._drainPending) {
        this._drainPending = false;
        this._drainQueues(false);
      }
    }
  }

  _notifyQueuePositions(queue, stateName, headReason, metrics) {
    for (let i = 0; i < queue.length; i += 1) {
      const item = queue[i];
      if (!item || item.cancelled) continue;
      try {
        item.onQueueUpdate?.({
          state: stateName,
          position: i + 1,
          queueLength: queue.length,
          reason: i === 0 ? headReason : `Позиция в очереди #${i + 1}: ${headReason}`,
          snapshot: metrics,
        });
      } catch {
        // ignore listener errors
      }
    }
  }

  _grantEntry(entry, type, metrics) {
    const activeMap = type === 'gpu' ? this.activeGpu : (type === 'think' ? this.activeThink : this.activeCpu);
    const token = Symbol(entry.ownerId || type);
    const startedAt = new Date().toISOString();
    activeMap.set(token, {
      ownerId: entry.ownerId || '',
      label: entry.label || '',
      vramMb: Math.max(0, Number(entry.vramMb || 0)),
      startedAt,
      strict: Boolean(entry.strict),
    });
    if (type === 'gpu') {
      this.invalidateProbeCache();
    }
    entry.cleanupWaiters?.();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeMap.delete(token);
      if (type === 'gpu') {
        this.invalidateProbeCache();
      }
      void this._drainQueues(type === 'gpu');
    };
    entry.resolve({ release, type, snapshot: metrics });
  }

  async acquire({
    type = 'cpu',
    ownerId = '',
    label = '',
    minFreeVramMb = undefined,
    vramMb = undefined,
    priority = 0,
    strict = false,
    ignorePids = [],
    queueTimeoutMs = 0,
    signal = null,
    onQueueUpdate = null,
  } = {}) {
    const kind = type === 'gpu' ? 'gpu' : (type === 'think' ? 'think' : 'cpu');
    if (signal?.aborted) {
      const err = new Error('Операция отменена');
      err.name = 'AbortError';
      throw err;
    }

    const th = this._thresholds();
    const probeEntry = { ownerId, label, minFreeVramMb, vramMb, priority, strict, ignorePids };
    const queue = kind === 'gpu' ? this.gpuQueue : (kind === 'think' ? this.thinkQueue : this.cpuQueue);

    if (kind === 'think') {
      if (queue.length === 0) {
        const check = this._canStartThink();
        if (check.ok) {
          return new Promise((resolve) => {
            this._grantEntry({ ownerId, label, resolve, cleanupWaiters: null }, 'think', null);
          });
        }
      }
      return this._enqueueWaiter('think', queue, probeEntry, null, null, queueTimeoutMs, signal, onQueueUpdate);
    }

    const metrics = await this._readLiveMetrics(kind === 'gpu');
    if (signal?.aborted) {
      const err = new Error('Операция отменена');
      err.name = 'AbortError';
      throw err;
    }
    if (queue.length === 0) {
      const check = kind === 'gpu'
        ? this._canStartGpu(probeEntry, metrics, th)
        : this._canStartCpu(probeEntry, metrics, th);
      if (check.ok) {
        return new Promise((resolve) => {
          this._grantEntry(
            { ownerId, label, vramMb: probeEntry.vramMb, strict: Boolean(strict), resolve, cleanupWaiters: null },
            kind,
            metrics
          );
        });
      }
    }

    return this._enqueueWaiter(kind, queue, probeEntry, metrics, th, queueTimeoutMs, signal, onQueueUpdate);
  }

  _enqueueWaiter(kind, queue, opts, metrics, th, queueTimeoutMs, signal, onQueueUpdate) {
    return new Promise((resolve, reject) => {
      let timeoutTimer = null;
      const entry = {
        ownerId: opts.ownerId,
        label: opts.label,
        minFreeVramMb: opts.minFreeVramMb,
        vramMb: opts.vramMb,
        priority: Number(opts.priority || 0),
        strict: Boolean(opts.strict),
        ignorePids: Array.isArray(opts.ignorePids) ? opts.ignorePids : [],
        enqueuedAt: Date.now(),
        onQueueUpdate,
        cancelled: false,
        resolve,
        reject,
        cleanupWaiters: null,
      };
      const removeFromQueue = () => {
        entry.cancelled = true;
        const idx = queue.indexOf(entry);
        if (idx !== -1) queue.splice(idx, 1);
        this._stopPollTimerIfIdle();
      };
      const onAbort = () => {
        removeFromQueue();
        entry.cleanupWaiters?.();
        const err = new Error('Операция отменена');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const qTimeout = Math.max(0, Number(queueTimeoutMs || 0));
      if (qTimeout > 0) {
        timeoutTimer = setTimeout(() => {
          removeFromQueue();
          entry.cleanupWaiters?.();
          const err = new Error(`Истёк таймаут ожидания в очереди (${qTimeout} мс)`);
          err.name = 'QueueTimeoutError';
          reject(err);
        }, qTimeout);
        timeoutTimer.unref?.();
      }
      entry.cleanupWaiters = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      queue.push(entry);

      const stateName = kind === 'gpu' ? 'waiting_gpu' : (kind === 'think' ? 'waiting_think' : 'waiting_cpu');
      const check = kind === 'think'
        ? this._canStartThink()
        : kind === 'gpu'
          ? this._canStartGpu(entry, metrics, th)
          : this._canStartCpu(entry, metrics, th);
      const reason = check.ok ? `Ожидание очереди (${queue.length})` : check.reason;
      try {
        onQueueUpdate?.({
          state: stateName,
          position: queue.length,
          queueLength: queue.length,
          reason,
          snapshot: metrics,
        });
      } catch {
        // ignore listener errors
      }
      this._ensurePollTimer();
      if (check.ok) {
        void this._drainQueues(false);
      }
    });
  }

  async getSnapshot({ force = false } = {}) {
    const metrics = await this._readLiveMetrics(force);
    const th = this._thresholds();
    return {
      ...metrics,
      thresholds: th,
      thinkWidth: this.thinkWidth,
      probeStats: { ...this.probeStats },
      active: {
        gpu: [...this.activeGpu.values()],
        cpu: [...this.activeCpu.values()],
        think: [...this.activeThink.values()],
      },
      queued: {
        gpu: this.gpuQueue.filter((e) => !e.cancelled).map((e, i) => ({ ownerId: e.ownerId, label: e.label, position: i + 1 })),
        cpu: this.cpuQueue.filter((e) => !e.cancelled).map((e, i) => ({ ownerId: e.ownerId, label: e.label, position: i + 1 })),
        think: this.thinkQueue.filter((e) => !e.cancelled).map((e, i) => ({ ownerId: e.ownerId, label: e.label, position: i + 1 })),
      },
    };
  }
}
