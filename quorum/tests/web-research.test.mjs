import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  DEFAULT_WEB_CACHE_TTL_MS,
  WebResearchService,
  getCachedResearch,
  normalizeQueryKey,
  setCachedResearch,
} from '../src/web-research.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-web-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.QUORUM_DATA_DIR;
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('WebResearchService & cache TTL', () => {
  it('respects 24h TTL and evicts oldest beyond maxEntries', () => {
    const key = normalizeQueryKey('  Light   Mode  Tokens ');
    assert.equal(key, 'light mode tokens');

    let cache = setCachedResearch({}, key, { summary: 'cached' }, 1000, 2);
    assert.deepEqual(getCachedResearch(cache, key, 1000 + 5000, DEFAULT_WEB_CACHE_TTL_MS), { summary: 'cached' });
    assert.equal(getCachedResearch(cache, key, 1000 + DEFAULT_WEB_CACHE_TTL_MS + 1, DEFAULT_WEB_CACHE_TTL_MS), null);

    cache = setCachedResearch(cache, 'k2', { summary: '2' }, 2000, 2);
    cache = setCachedResearch(cache, 'k3', { summary: '3' }, 3000, 2);
    assert.equal(Object.keys(cache).length, 2);
    assert.equal(getCachedResearch(cache, key, 3500, DEFAULT_WEB_CACHE_TTL_MS), null);
  });

  it('uses isolated researchMode=true and serves subsequent identical queries from cache', async () => {
    process.env.QUORUM_DATA_DIR = makeTempDir();
    let calls = 0;
    const mockAgy = {
      async runPrompt(opts) {
        calls += 1;
        assert.equal(opts.researchMode, true);
        assert.equal(opts.allowTools, false);
        assert.equal(opts.effort, 'low');
        return {
          model: 'gemini-4-hydrogen-high',
          parsedJson: {
            summary: 'Use Stripe light surfaces',
            findings: [{ title: 'Stripe Air', insight: 'Soft mesh gradient', url: 'https://stripe.com' }],
            suggestedStickers: [{ column: 'idea', title: 'Mesh UI', body: 'Use subtle gradients' }],
          },
          metrics: { durationMs: 1200, inputTokens: 100, outputTokens: 50, cachedTokens: 0, totalTokens: 150, cacheHitPct: 0 },
        };
      },
    };

    const svc = new WebResearchService({ agyClient: mockAgy });
    const r1 = await svc.research({ query: 'light mode UI', projectName: 'Quorum' });
    assert.equal(r1.cached, false);
    assert.equal(r1.findings.length, 1);
    assert.equal(calls, 1);

    const r2 = await svc.research({ query: '  light   mode ui ', projectName: 'Quorum' });
    assert.equal(r2.cached, true);
    assert.equal(r2.summary, 'Use Stripe light surfaces');
    assert.equal(calls, 1);
  });

  it('hashes long query keys (>180 chars), skips caching empty responses, and deduplicates in-flight requests', async () => {
    process.env.QUORUM_DATA_DIR = makeTempDir();
    const prefix = 'very_long_query_prefix_'.repeat(9); // > 200 chars
    const keyA = normalizeQueryKey(`${prefix}tail_alpha`);
    const keyB = normalizeQueryKey(`${prefix}tail_beta`);
    assert.notEqual(keyA, keyB);
    assert.ok(keyA.length <= 210);

    let callSeq = 0;
    let releaseConcurrent;
    const gate = new Promise((r) => {
      releaseConcurrent = r;
    });
    const mockAgy = {
      async runPrompt({ prompt }) {
        callSeq += 1;
        if (prompt.includes('empty_case')) {
          return {
            model: 'gemini-4-hydrogen-high',
            parsedJson: { summary: '', findings: [], suggestedStickers: [] },
            metrics: { durationMs: 10, totalTokens: 5, cacheHitPct: 0 },
          };
        }
        await gate;
        return {
          model: 'gemini-4-hydrogen-high',
          parsedJson: {
            summary: 'Concurrent result',
            findings: [{ title: 'T1', insight: 'D1', url: 'https://example.com' }],
            suggestedStickers: [],
          },
          metrics: { durationMs: 20, totalTokens: 15, cacheHitPct: 0 },
        };
      },
    };

    const svc = new WebResearchService({ agyClient: mockAgy });
    const empty1 = await svc.research({ query: 'empty_case query', projectName: 'Q' });
    assert.equal(empty1.cached, false);
    const empty2 = await svc.research({ query: 'empty_case query', projectName: 'Q' });
    assert.equal(empty2.cached, false);
    assert.equal(callSeq, 2);

    const p1 = svc.research({ query: 'shared concurrent topic', projectName: 'Q' });
    const p2 = svc.research({ query: '  shared   concurrent topic ', projectName: 'Q' });
    releaseConcurrent();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(callSeq, 3);
    assert.equal(res1.summary, 'Concurrent result');
    assert.equal(res2.summary, 'Concurrent result');
  });

  it('Wave1 p.5: uses 0.45 fuzzy threshold & strips hypothesis prefixes in scientific mode, and puts projectName into staticPrefix', async () => {
    process.env.QUORUM_DATA_DIR = makeTempDir();
    const seenOpts = [];
    const svc = new WebResearchService({
      agyClient: {
        async runPrompt(opts) {
          seenOpts.push(opts);
          return {
            model: 'gemini-4-hydrogen-medium',
            parsedJson: { summary: 'BitNet EWGS findings', findings: [{ title: 'Paper', insight: 'Gain' }], suggestedStickers: [] },
            metrics: { durationMs: 50, totalTokens: 100, cacheHitPct: 0 },
          };
        },
      },
    });
    const r1 = await svc.research({
      query: 'H1 [STE]: gradient clipping ternary BitNet linear backward propagation calibration',
      projectName: 'BitNet-16M',
      mode: 'scientific',
    });
    assert.equal(r1.cached, false);
    assert.match(String(seenOpts[0].staticPrefix || ''), /BitNet-16M/);

    // Variation with H1b prefix & extra modifier should hit at ~0.5 similarity (<0.65 but >=0.45)
    const r2 = await svc.research({
      query: 'H1b [STE]: gradient clipping ternary BitNet linear schedule optimization warmup',
      projectName: 'BitNet-16M',
      mode: 'scientific',
    });
    assert.equal(r2.cached, true);
    assert.equal(seenOpts.length, 1);

    // Wave B #21: custom dataDir cache isolation + independent subscriber abort during inFlight dedup
    const isolatedCacheDir = makeTempDir();
    let releaseShared;
    const sharedGate = new Promise((r) => {
      releaseShared = r;
    });
    const svcIso = new WebResearchService({
      dataDir: isolatedCacheDir,
      agyClient: {
        async runPrompt() {
          await sharedGate;
          return {
            model: 'gemini-4-hydrogen-medium',
            parsedJson: { summary: 'Shared inFlight ok', findings: [{ title: 'F', insight: 'I' }], suggestedStickers: [] },
            metrics: { durationMs: 10, totalTokens: 20, cacheHitPct: 0 },
          };
        },
      },
    });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const req1 = svcIso.research({ query: 'parallel cancel test', projectName: 'Iso', signal: c1.signal });
    const req2 = svcIso.research({ query: 'parallel cancel test', projectName: 'Iso', signal: c2.signal });
    c1.abort();
    await assert.rejects(() => req1, (err) => err?.name === 'AbortError');
    releaseShared();
    const res2 = await req2;
    assert.equal(res2.summary, 'Shared inFlight ok');
    assert.equal(fs.existsSync(path.join(isolatedCacheDir, 'web-cache.json')), true, 'cache must live inside custom dataDir');
  });

  it('does not emit unhandledRejection when inFlight research rejects (e.g. timeout)', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const svc = new WebResearchService({
        dataDir: makeTempDir(),
        agyClient: {
          async runPrompt() {
            throw new Error('Вызов Antigravity превысил таймаут 120000ms');
          },
        },
      });
      await assert.rejects(
        () => svc.research({ query: 'timeout crash regression', projectName: 'Self' }),
        /120000ms/
      );
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0);
      assert.equal(svc.inFlight.size, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
