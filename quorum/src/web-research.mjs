import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { atomicWriteJsonSync } from './fs-utils.mjs';
import { jaccardSimilarity, tokenizeHypothesis } from './text-similarity.mjs';

export const DEFAULT_WEB_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WEB_CACHE_MAX_ENTRIES = 300;

export function cleanScientificQuery(query = '') {
  return String(query || '')
    .replace(/^\s*(?:H\d+[a-z]?|\[[A-Z0-9_-]{2,14}\]|Виток\s+\d+|Шаг\s+\d+)\s*(?:\[[A-Z0-9_-]{2,14}\])?\s*[:\-–—]?\s*/gi, '')
    .replace(/["«»`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeQueryKey(query) {
  const cleaned = String(query || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= 180) return cleaned;
  const hash = crypto.createHash('sha256').update(cleaned).digest('hex').slice(0, 16);
  return `${cleaned.slice(0, 140)}#${hash}`;
}

export function getCachedResearch(cacheObj, key, nowMs = Date.now(), ttlMs = DEFAULT_WEB_CACHE_TTL_MS) {
  if (!cacheObj || typeof cacheObj !== 'object' || !key) return null;
  const entry = cacheObj[key];
  if (!entry || typeof entry !== 'object') return null;
  if (nowMs - Number(entry.ts || 0) >= ttlMs) return null;
  return entry.data || null;
}

export function findFuzzyCachedResearch(
  cacheObj,
  { mode = 'general', projectName = '', query = '' } = {},
  nowMs = Date.now(),
  ttlMs = DEFAULT_WEB_CACHE_TTL_MS,
  minSimilarity = String(mode || '').toLowerCase() === 'scientific' ? 0.45 : 0.65
) {
  if (!cacheObj || typeof cacheObj !== 'object' || !query) return null;
  const prefix = `${String(mode || 'general').toLowerCase()}::${String(projectName || '').toLowerCase()}::`;
  const normalizedInput = String(mode || '').toLowerCase() === 'scientific' ? cleanScientificQuery(query) : query;
  const qTokens = tokenizeHypothesis(normalizedInput);
  if (qTokens.size < 3) return null;
  let best = null;
  let bestSim = 0;
  for (const [k, entry] of Object.entries(cacheObj)) {
    if (!k.startsWith(prefix)) continue;
    if (!entry || typeof entry !== 'object' || !entry.data) continue;
    if (nowMs - Number(entry.ts || 0) >= ttlMs) continue;
    const rawQuery = k.slice(prefix.length).replace(/#[0-9a-f]{16}$/i, '');
    const cleanedCandidate = String(mode || '').toLowerCase() === 'scientific' ? cleanScientificQuery(rawQuery) : rawQuery;
    const candTokens = Array.isArray(entry.queryTokens) ? new Set(entry.queryTokens) : tokenizeHypothesis(cleanedCandidate);
    const sim = jaccardSimilarity(qTokens, candTokens);
    if (sim >= minSimilarity && sim > bestSim) {
      bestSim = sim;
      best = entry.data;
    }
  }
  return best;
}

export function setCachedResearch(cacheObj, key, data, nowMs = Date.now(), maxEntries = DEFAULT_WEB_CACHE_MAX_ENTRIES, queryTokens = null) {
  const next = cacheObj && typeof cacheObj === 'object' ? { ...cacheObj } : {};
  next[key] = { ts: nowMs, data, ...(Array.isArray(queryTokens) ? { queryTokens } : {}) };
  const keys = Object.keys(next);
  if (keys.length > maxEntries) {
    keys
      .sort((a, b) => Number(next[a]?.ts || 0) - Number(next[b]?.ts || 0))
      .slice(0, keys.length - maxEntries)
      .forEach((k) => delete next[k]);
  }
  return next;
}

const WEB_RESEARCH_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          insight: { type: 'string' },
          url: { type: 'string' },
        },
        required: ['title', 'insight'],
      },
    },
    suggestedStickers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          column: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
        },
        required: ['title', 'body'],
      },
    },
  },
  required: ['summary', 'findings'],
};

export class WebResearchService {
  constructor({ agyClient, dataDir = '' } = {}) {
    this.agyClient = agyClient;
    this.cacheFile = dataDir ? path.join(path.resolve(String(dataDir)), 'web-cache.json') : '';
    this.cache = {};
    this.inFlight = new Map();
    this._load();
  }

  _resolveCachePath() {
    return this.cacheFile || loadConfig().webCacheFile;
  }

  _load() {
    const file = this._resolveCachePath();
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.cache = parsed;
      }
    } catch {
      this.cache = {};
    }
  }

  _save() {
    atomicWriteJsonSync(this._resolveCachePath(), this.cache);
  }

  async _awaitWithSubscriberSignal(entry, signal) {
    const subscriber = Symbol('web-research-subscriber');
    if (signal?.aborted) {
      const err = new Error('Запрос веб-исследования отменён');
      err.name = 'AbortError';
      err.statusCode = 499;
      throw err;
    }
    entry.subscribers.add(subscriber);
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        entry.subscribers.delete(subscriber);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (entry.subscribers.size === 0) {
          entry.controller.abort();
        }
        const err = new Error('Запрос веб-исследования отменён');
        err.name = 'AbortError';
        err.statusCode = 499;
        reject(err);
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.promise.then(
        (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  async research({
    query,
    projectName = '',
    model = 'gemini-4-hydrogen-high',
    effort = 'low',
    mode = 'general',
    timeoutMs = 120000,
    signal = null,
  } = {}) {
    if (signal?.aborted) {
      const err = new Error('Запрос веб-исследования отменён');
      err.name = 'AbortError';
      err.statusCode = 499;
      throw err;
    }
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) return { summary: '', findings: [], suggestedStickers: [], cached: false, metrics: null };

    const key = normalizeQueryKey(`${mode}::${projectName}::${cleanQuery}`);
    const hit =
      getCachedResearch(this.cache, key, Date.now(), DEFAULT_WEB_CACHE_TTL_MS) ||
      findFuzzyCachedResearch(this.cache, { mode, projectName, query: cleanQuery }, Date.now(), DEFAULT_WEB_CACHE_TTL_MS);
    if (hit) {
      return { ...hit, cached: true, metrics: { durationMs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, cacheHitPct: 100 } };
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return this._awaitWithSubscriberSignal(existing, signal);
    }

    const controller = new AbortController();
    const subscribers = new Set();
    const job = (async () => {
      const isScientific = mode === 'scientific';
      const sysPrompt = isScientific
        ? [
            'Ты — Научный веб-разведчик R&D Лаборатории. Найди в интернете рецензируемые научные статьи (arXiv, SSRN, IEEE, Springer, Quantitative Finance, Physics/Control) и фундаментальные математические подходы из смежных дисциплин (статистическая физика, теория управления, цифровая обработка сигналов, теория информации/энтропия, теория экстремальных значений EVT, стохастический контроль, микроструктура рынка).',
            'КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО предлагать стандартные розничные стратегии и индикаторы из блогов/YouTube (пересечения EMA/RSI/MACD, мартингейл/сетки без стопа и т.п.).',
            'Выдай 4–5 конкретных находок: название статьи/метода, математическая суть / формула, проверяемые метрики, область применимости и реальные URL.',
          ].join('\n')
        : [
            'Ты — Веб-разведчик команды разработки. Найди в интернете актуальные референсы, инженерные практики, UI/UX-паттерны или способы оптимизации по задаче пользователя.',
            'Сделай 2-4 кратких, практичных находки с реальными URL-источниками.',
            'Не пиши воду, не предлагай тяжелые зависимости если можно обойтись простыми паттернами.',
          ].join('\n');

      const aiRes = await this.agyClient.runPrompt({
        model,
        effort: isScientific ? (effort === 'low' ? 'medium' : effort) : effort,
        allowTools: false,
        researchMode: true,
        staticPrefix: `Проект: ${projectName || 'Веб-приложение'}`,
        systemPrompt: sysPrompt,
        prompt: `Поисковый запрос / задача:\n${cleanQuery}`,
        jsonMode: true,
        jsonSchema: WEB_RESEARCH_SCHEMA,
        timeoutMs: Number(timeoutMs) || 120000,
        signal: controller.signal,
      });

      const parsed = aiRes.parsedJson || {};
      const data = {
        summary: String(parsed.summary || aiRes.text || '').trim().slice(0, 1800),
        findings: Array.isArray(parsed.findings) ? parsed.findings.slice(0, isScientific ? 6 : 5) : [],
        suggestedStickers: Array.isArray(parsed.suggestedStickers) ? parsed.suggestedStickers.slice(0, 2) : [],
      };

      // Do not poison 24h cache with empty/failed responses
      if (data.summary || data.findings.length > 0) {
        const tokensSource = isScientific ? cleanScientificQuery(cleanQuery) : cleanQuery;
        const tokensArr = [...tokenizeHypothesis(tokensSource)].slice(0, 32);
        this.cache = setCachedResearch(this.cache, key, data, Date.now(), DEFAULT_WEB_CACHE_MAX_ENTRIES, tokensArr);
        this._save();
      }

      return {
        ...data,
        cached: false,
        model: aiRes.model,
        metrics: aiRes.metrics || null,
      };
    })();

    const entry = { promise: job, controller, subscribers };
    this.inFlight.set(key, entry);
    job
      .finally(() => {
        if (this.inFlight.get(key) === entry) {
          this.inFlight.delete(key);
        }
      })
      .catch(() => {});
    return await this._awaitWithSubscriberSignal(entry, signal);
  }
}
