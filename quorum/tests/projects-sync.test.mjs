import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DepartmentStore } from '../src/department-store.mjs';
import { LabStore } from '../src/lab-store.mjs';
import { ProjectStore } from '../src/project-store.mjs';
import { createQuorumApp } from '../src/server.mjs';

function makeMockAgy() {
  return {
    getProvidersCatalog: async () => ({ providers: [{ id: 'antigravity', label: 'Antigravity', models: [] }] }),
    getCachedModels: () => ({ cached: true, agyAvailable: true, models: [] }),
    abortAll: () => {},
  };
}

function makeHttpRequester(baseUrl, token) {
  return async (method, reqPath, body = null) => {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: {
        'x-quorum-token': token,
        ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, headers: res.headers, json, text };
  };
}

describe('HTTP API v3: projects sync, board v2, memory v2, unified /api/sessions, preview', () => {
  let tmpRoot;
  let dataDir;
  let repoA;
  let repoB;
  let app;
  let server;
  let request;
  let prevEnv;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-v3-http-'));
    dataDir = path.join(tmpRoot, 'quorum-data');
    const projectsDir = path.join(tmpRoot, 'projects');
    repoA = path.join(projectsDir, 'alpha');
    repoB = path.join(projectsDir, 'beta');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    for (const dir of [repoA, repoB]) {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: path.basename(dir), version: '1.0.0' }), 'utf8');
      fs.writeFileSync(path.join(dir, 'index.html'), `<h1>Base ${path.basename(dir)}</h1>`, 'utf8');
      execFileSync('git', ['init', dir], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
    }

    prevEnv = {
      QUORUM_DATA_DIR: process.env.QUORUM_DATA_DIR,
      QUORUM_PROJECTS_ROOT: process.env.QUORUM_PROJECTS_ROOT,
      QUORUM_AUTH_TOKEN: process.env.QUORUM_AUTH_TOKEN,
      QUORUM_ALLOW_ANY_REPO: process.env.QUORUM_ALLOW_ANY_REPO,
      QUORUM_SELF_DEV_READONLY: process.env.QUORUM_SELF_DEV_READONLY,
    };
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = projectsDir;
    process.env.QUORUM_AUTH_TOKEN = 'test-v3-token';
    process.env.QUORUM_ALLOW_ANY_REPO = '1';
    process.env.QUORUM_SELF_DEV_READONLY = '1';

    const projectStore = new ProjectStore(dataDir);
    const labStore = new LabStore(path.join(dataDir, 'sessions.json'));
    const departmentStore = new DepartmentStore(path.join(dataDir, 'departments.json'));
    projectStore.ensureProject({ repoPath: repoA, name: 'Alpha', activate: true });

    app = createQuorumApp({
      projectStore,
      labStore,
      departmentStore,
      dataDir,
      agyClient: makeMockAgy(),
      skipAgyModelsOnHealth: true,
    });
    server = http.createServer(app.requestHandler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    app.setBoundPort(port);
    request = makeHttpRequester(`http://127.0.0.1:${port}`, 'test-v3-token');
  });

  after(async () => {
    app?.closeSseClients?.();
    app?.projectStore?.flush?.();
    app?.labStore?.flush?.();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    for (const [k, v] of Object.entries(prevEnv || {})) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('POST /api/projects/sync preserves activeProjectId and marks detached projects without deleting sessions', async () => {
    const stateBefore = await request('GET', '/api/state');
    const initialActiveId = stateBefore.json.activeProjectId;
    assert.ok(initialActiveId);

    const sync1 = await request('POST', '/api/projects/sync', {
      projects: [
        { id: 'le-alpha', name: 'Alpha Editor', path: repoA, accent: '#38bdf8', cat: 'work' },
        { id: 'le-beta', name: 'Beta Editor', path: repoB, accent: '#34d399', cat: 'pet' },
      ],
    });
    assert.equal(sync1.status, 200);
    assert.equal(sync1.json.ok, true);
    assert.equal(sync1.json.activeProjectId, initialActiveId);

    const betaProj = sync1.json.projects.find((p) => path.resolve(p.repoPath) === path.resolve(repoB));
    assert.ok(betaProj, 'Beta synced into Quorum');
    assert.equal(betaProj.liteEditorId, 'le-beta');
    assert.equal(betaProj.syncedFromEditor, true);
    assert.equal(betaProj.detachedFromEditor, false);
    assert.ok(sync1.json.projects.some((p) => p.isIncubator), 'Incubator guaranteed');

    // Create a session inside Beta, then remove Beta from next sync payload
    const sessBeta = await request('POST', '/api/sessions', {
      projectId: betaProj.id,
      title: 'Beta Session',
      goal: 'Keep me on detach',
      runType: 'dev',
    });
    assert.equal(sessBeta.status, 201);
    const betaSessId = sessBeta.json.session.id;

    const sync2 = await request('POST', '/api/projects/sync', {
      projects: [{ id: 'le-alpha', name: 'Alpha Editor', path: repoA }],
    });
    assert.equal(sync2.status, 200);
    assert.equal(sync2.json.activeProjectId, initialActiveId);
    const detachedBeta = sync2.json.projects.find((p) => p.id === betaProj.id);
    assert.equal(detachedBeta.detachedFromEditor, true);

    const betaDetails = await request('GET', `/api/projects/${encodeURIComponent(betaProj.id)}`);
    assert.equal(betaDetails.status, 200);
    assert.ok(betaDetails.json.sessions.some((s) => s.id === betaSessId), 'Detached project keeps its sessions');

    // Categories/groups, sectionOrder, accordions, favOrder sync & per-project sessionsCount enrichment in /api/state
    const syncCat = await request('POST', '/api/projects/sync', {
      projects: [
        { id: 'le-alpha', name: 'Alpha Editor', path: repoA, category: 'личное', favorite: true },
        { id: 'le-beta', name: 'Beta Editor', path: repoB, category: 'аутсорс-заказы' },
      ],
      categories: ['аутсорс-заказы', 'личное', 'games'],
      sectionOrder: ['__fav', 'личное', 'аутсорс-заказы', 'Все'],
      accordions: { __fav: false, личное: true, 'аутсорс-заказы': true },
      favOrder: ['le-alpha'],
    });
    assert.equal(syncCat.status, 200);
    assert.deepEqual(syncCat.json.projectGroups, ['аутсорс-заказы', 'личное', 'games']);
    assert.deepEqual(syncCat.json.sectionOrder, ['__fav', 'личное', 'аутсорс-заказы', 'Все']);
    assert.deepEqual(syncCat.json.accordions, { __fav: false, личное: true, 'аутсорс-заказы': true });
    assert.deepEqual(syncCat.json.favOrder, ['le-alpha']);

    const stateAfterCat = await request('GET', '/api/state');
    assert.equal(stateAfterCat.status, 200);
    assert.deepEqual(stateAfterCat.json.projectGroups, ['аутсорс-заказы', 'личное', 'games']);
    assert.deepEqual(stateAfterCat.json.sectionOrder, ['__fav', 'личное', 'аутсорс-заказы', 'Все']);
    assert.deepEqual(stateAfterCat.json.accordions, { __fav: false, личное: true, 'аутсорс-заказы': true });
    assert.deepEqual(stateAfterCat.json.favOrder, ['le-alpha']);
    const alphaInState = stateAfterCat.json.projects.find((p) => path.resolve(p.repoPath) === path.resolve(repoA));
    const betaInState = stateAfterCat.json.projects.find((p) => p.id === betaProj.id);
    assert.equal(alphaInState.cat, 'личное');
    assert.equal(alphaInState.favorite, true);
    assert.equal(betaInState.cat, 'аутсорс-заказы');
    assert.ok(betaInState.sessionsCount >= 1, 'beta project reports sessionsCount >= 1');

    // Moving project out of group (category: null) clears cat
    const syncClearCat = await request('POST', '/api/projects/sync', {
      projects: [
        { id: 'le-alpha', name: 'Alpha Editor', path: repoA, category: null },
        { id: 'le-beta', name: 'Beta Editor', path: repoB, category: 'аутсорс-заказы' },
      ],
      categories: ['аутсорс-заказы', 'личное', 'games'],
    });
    assert.equal(syncClearCat.status, 200);
    const alphaCleared = syncClearCat.json.projects.find((p) => p.id === alphaInState.id);
    assert.equal(alphaCleared.cat, null);
  });

  it('Board v2 & Memory v2 HTTP endpoints work end-to-end with reject->barrier & promote-from-session', async () => {
    const syncRes = await request('POST', '/api/projects/sync', {
      projects: [{ id: 'le-alpha', name: 'Alpha Editor', path: repoA }],
    });
    const alphaId = syncRes.json.projects.find((p) => path.resolve(p.repoPath) === path.resolve(repoA)).id;

    // Board add -> list -> patch -> launch -> reject (records barrier in memory) -> delete
    const added = await request('POST', `/api/projects/${encodeURIComponent(alphaId)}/board`, {
      title: 'Добавить кеш запросов',
      body: 'Кешировать ответы API на 30 секунд',
      priority: 'high',
      runTypeHint: 'dev',
    });
    assert.equal(added.status, 201);
    const cardId = added.json.card.id;

    const launched = await request('POST', `/api/projects/${encodeURIComponent(alphaId)}/board/${encodeURIComponent(cardId)}/launch`, {
      autoStart: false,
    });
    assert.equal(launched.status, 201);
    assert.equal(launched.json.card.column, 'in_progress');
    assert.ok(launched.json.session.id);

    const rejected = await request('POST', `/api/projects/${encodeURIComponent(alphaId)}/board/${encodeURIComponent(cardId)}/reject`, {
      reason: 'Stale cache breaks live status badges',
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.card.column, 'rejected');

    const memAfterReject = await request('GET', `/api/projects/${encodeURIComponent(alphaId)}/memory`);
    assert.equal(memAfterReject.status, 200);
    assert.ok(
      memAfterReject.json.knowledge.shelves.barriers.some((x) => x.text.includes('Stale cache breaks live status badges')),
      'Reject reason saved into memory barriers'
    );

    const patchedMem = await request('POST', `/api/projects/${encodeURIComponent(alphaId)}/memory/patch`, {
      addRules: ['Never bypass CSRF host validation'],
      pin: ['Never bypass CSRF host validation'],
    });
    assert.equal(patchedMem.status, 200);
    assert.equal(patchedMem.json.changed, true);

    const rescanMem = await request('POST', `/api/projects/${encodeURIComponent(alphaId)}/memory/rescan`, {});
    assert.equal(rescanMem.status, 200);
    assert.ok(rescanMem.json.knowledge.stack.length >= 1);

    const agentsSync = await request('POST', `/api/projects/${encodeURIComponent(alphaId)}/memory/sync-agents`, {});
    assert.equal(agentsSync.status, 200);
    assert.ok(fs.existsSync(path.join(repoA, 'AGENTS.md')));

    const deletedCard = await request('DELETE', `/api/projects/${encodeURIComponent(alphaId)}/board/${encodeURIComponent(cardId)}`);
    assert.equal(deletedCard.status, 200);
  });

  it('Unified /api/sessions/*, /api/incubator/adopt-session, and /preview/:projectId/?sessionId=', async () => {
    const syncRes = await request('POST', '/api/projects/sync', {
      projects: [{ id: 'le-alpha', name: 'Alpha Editor', path: repoA }],
    });
    const alphaId = syncRes.json.projects.find((p) => path.resolve(p.repoPath) === path.resolve(repoA)).id;

    const created = await request('POST', '/api/sessions', {
      projectId: alphaId,
      title: 'Unified R&D Session',
      goal: 'Compare layout engines',
      runType: 'research',
      goalMode: 'multi',
    });
    assert.equal(created.status, 201);
    const sid = created.json.session.id;

    const listAll = await request('GET', `/api/sessions?projectId=${encodeURIComponent(alphaId)}`);
    assert.equal(listAll.status, 200);
    assert.ok(listAll.json.sessions.some((s) => s.id === sid));

    const dirRes = await request('POST', `/api/sessions/${encodeURIComponent(sid)}/directive`, {
      text: 'Prefer pure SVG renderer',
    });
    assert.equal(dirRes.status, 200);
    assert.ok(dirRes.json.session.userDirectives.some((d) => d.text === 'Prefer pure SVG renderer'));

    const nodeRes = await request('POST', `/api/sessions/${encodeURIComponent(sid)}/nodes`, {
      title: 'SVG Variant',
      hypothesis: 'Render graph via inline SVG',
      edgeKind: 'milestone',
      targetFiles: ['src/graph.js'],
    });
    assert.equal(nodeRes.status, 201);
    const nodeId = nodeRes.json.node.id;

    const updNode = await request('PATCH', `/api/sessions/${encodeURIComponent(sid)}/nodes/${encodeURIComponent(nodeId)}`, {
      status: 'winner',
      verdict: 'Fast and deterministic',
    });
    assert.equal(updNode.status, 200);
    assert.equal(updNode.json.node.status, 'winner');

    const promRes = await request('POST', `/api/projects/${encodeURIComponent(alphaId)}/memory/promote-from-session`, {
      sessionId: sid,
      nodeIds: [nodeId],
    });
    assert.equal(promRes.status, 200);

    // Put a session-specific index.html inside session worktree and serve via /preview/:id/?sessionId=
    const wtDir = created.json.session.worktreePath;
    fs.writeFileSync(path.join(wtDir, 'index.html'), `<h1>Session Preview ${sid}</h1>`, 'utf8');

    const prevRes = await request('GET', `/preview/${encodeURIComponent(alphaId)}/?sessionId=${encodeURIComponent(sid)}`);
    assert.equal(prevRes.status, 200);
    assert.match(prevRes.text, new RegExp(`Session Preview ${sid}`));
    const csp = String(prevRes.headers.get('content-security-policy') || '');
    assert.match(csp, /\bsandbox\b/);
    assert.equal(/\ballow-same-origin\b/i.test(csp), false, 'PREVIEW_CSP must not grant allow-same-origin');

    // Wave A #9: re-syncing server sync payload must NOT create duplicate quorum-self/incubator or clobber liteEditorId
    const resyncRes = await request('POST', '/api/projects/sync', { projects: syncRes.json.projects });
    assert.equal(resyncRes.status, 200);
    const selfCount = resyncRes.json.projects.filter((p) => p.repoPath && p.id !== 'quorum-self' && p.name === 'Quorum (Саморазвитие)').length;
    assert.equal(selfCount, 0, 're-sync must skip system self project');
    const alphaAfter = resyncRes.json.projects.find((p) => p.id === alphaId);
    assert.equal(alphaAfter?.liteEditorId, 'le-alpha', 're-sync must preserve original liteEditorId');

    const filesRes = await request('GET', `/api/sessions/${encodeURIComponent(sid)}/files`);
    assert.equal(filesRes.status, 200);
    assert.ok(filesRes.json.files.includes('index.html'));

    const readRes = await request('GET', `/api/sessions/${encodeURIComponent(sid)}/file?path=index.html`);
    assert.equal(readRes.status, 200);
    assert.match(readRes.json.file.content, new RegExp(`Session Preview ${sid}`));

    const clonedInc = await request('POST', '/api/incubator/adopt-session', {
      sessionId: sid,
      mode: 'clone',
      title: 'Incubator Adopted Copy',
    });
    assert.equal(clonedInc.status, 201);
    assert.equal(clonedInc.json.session.projectId, 'quorum-incubator');
    assert.equal(clonedInc.json.session.contextMode, 'sandbox');

    // Wave B #25: POST /api/projects/create returns non-undefined project & createdProject
    const createdProjRes = await request('POST', '/api/projects/create', { name: 'gamma-waveb', initGit: false });
    assert.equal(createdProjRes.status, 201);
    assert.equal(createdProjRes.json.project?.name, 'gamma-waveb');
    assert.equal(createdProjRes.json.createdProject?.id, createdProjRes.json.project?.id);

    // Removed Dev endpoints return 404, and runType='dev' normalizes safely to 'research'
    const deadEndpoints = [
      ['GET', `/api/sessions/${encodeURIComponent(sid)}/diff`],
      ['POST', `/api/sessions/${encodeURIComponent(sid)}/verify`],
      ['POST', `/api/sessions/${encodeURIComponent(sid)}/merge`],
      ['POST', `/api/sessions/${encodeURIComponent(sid)}/rollback`],
      ['POST', `/api/sessions/${encodeURIComponent(sid)}/discard`],
      ['GET', `/api/sessions/${encodeURIComponent(sid)}/blocks/registry`],
      ['POST', `/api/sessions/${encodeURIComponent(sid)}/blocks`],
      ['POST', `/api/sessions/${encodeURIComponent(sid)}/tracks/t-1/action`],
      ['POST', `/api/sessions/${encodeURIComponent(sid)}/nodes/n-1/answer`],
      ['POST', `/api/sessions/${encodeURIComponent(sid)}/integrate`],
    ];
    for (const [m, p] of deadEndpoints) {
      const r = await request(m, p, m === 'POST' ? {} : undefined);
      assert.equal(r.status, 404, `Removed Dev endpoint ${m} ${p} must return 404`);
    }
    const devNormRes = await request('POST', '/api/sessions', {
      projectId: alphaId,
      title: 'Normalized legacy dev req',
      goal: 'Stay R&D',
      runType: 'dev',
    });
    assert.equal(devNormRes.status, 201);
    assert.equal(devNormRes.json.session.runType, 'research');
    assert.equal(devNormRes.json.session.devConfig, null);
  });
});
