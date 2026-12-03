import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { formatMarkdown } from '../public/js/markdown.js';
import { isRoleAllowedByProfile, loadProjectProfile } from '../src/project-profile.mjs';
import { createQuorumApp, resolvePreviewFilePath } from '../src/server.mjs';

const tempDirs = [];
const activeServers = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-api-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.QUORUM_DATA_DIR;
  delete process.env.QUORUM_PROJECTS_ROOT;
  delete process.env.QUORUM_AUTH_TOKEN;
  delete process.env.QUORUM_EMBEDDED_MODE;
  delete process.env.QUORUM_ALLOW_ANY_REPO;
  delete process.env.QUORUM_DISABLE_IPV6;
  delete process.env.QUORUM_SELF_REPO_DIR;
  delete process.env.QUORUM_SELF_DEV_READONLY;
  while (activeServers.length) {
    const srv = activeServers.pop();
    await new Promise((resolve) => srv.close(resolve));
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Quorum HTTP Server API integration', () => {
  it('serves health, state, project open, session & sticker CRUD and rejects invalid paths', async () => {
    const dataDir = makeTempDir();
    const projectsRoot = makeTempDir();
    const repoPath = path.join(projectsRoot, 'demo-app');
    fs.mkdirSync(path.join(repoPath, '.git'), { recursive: true });
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = projectsRoot;
    const app = createQuorumApp({ skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, 'quorum');
    assert.ok(health.version);

    const openRes = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath, name: 'Demo App' }),
    }).then((r) => r.json());
    assert.equal(openRes.ok, true, `Expected openRes.ok=true, got: ${JSON.stringify(openRes)}`);
    assert.equal(openRes.isSelfMode, false);
    const pid = openRes.activeProjectId;

    const removedSelf = await fetch(`${base}/api/self/status`);
    assert.equal(removedSelf.status, 404);

    // Create, rename, delete unified session + board card CRUD
    const createdSess = await fetch(`${base}/api/projects/${pid}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API Test Room', goal: 'Test session' }),
    }).then((r) => r.json());
    assert.equal(createdSess.session.title, 'API Test Room');

    const renamed = await fetch(`${base}/api/sessions/${createdSess.session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API Room v2' }),
    }).then((r) => r.json());
    assert.equal(renamed.session.title, 'API Room v2');

    // Create, move, delete board card
    const stk = await fetch(`${base}/api/projects/${pid}/board`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ column: 'backlog', title: 'Cache Prompt', body: 'Static first' }),
    }).then((r) => r.json());
    assert.equal(stk.card.column, 'backlog');

    const moved = await fetch(`${base}/api/projects/${pid}/board/${stk.card.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ column: 'review', pinned: true }),
    }).then((r) => r.json());
    assert.equal(moved.card.column, 'review');
    assert.equal(moved.card.pinned, true);

    await fetch(`${base}/api/projects/${pid}/board/${stk.card.id}`, { method: 'DELETE' });
    await fetch(`${base}/api/sessions/${createdSess.session.id}`, { method: 'DELETE' });

    // Security check: disallowed repo path -> 403
    const forbidden = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: '/etc' }),
    });
    assert.equal(forbidden.status, 403);

    // Favicon check: should not 404
    const fav = await fetch(`${base}/favicon.ico`);
    assert.equal(fav.status, 204);
  });

  it('creates new external projects from scratch and serves isolated live preview', async () => {
    const dataDir = makeTempDir();
    const projectsRoot = makeTempDir();
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = projectsRoot;

    // Pure security checks for resolvePreviewFilePath
    const sampleRoot = path.join(projectsRoot, 'demo-root');
    assert.equal(resolvePreviewFilePath(sampleRoot, 'styles.css'), path.join(sampleRoot, 'styles.css'));
    assert.equal(resolvePreviewFilePath(sampleRoot, '../secret'), null);
    assert.equal(resolvePreviewFilePath(sampleRoot, '%2e%2e/secret'), null);

    const app = createQuorumApp({ skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const created = await fetch(`${base}/api/projects/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nordic Preview', description: 'Кофейня тестовая' }),
    }).then((r) => r.json());

    assert.equal(created.ok, true);
    assert.equal(created.isSelfMode, false);
    assert.equal(created.activeProject.name, 'Nordic Preview');
    assert.ok(fs.existsSync(path.join(created.activeProject.repoPath, '.git')));
    assert.ok((created.board || []).some((s) => s.title.includes('Бриф проекта')));

    const previewUrl = `${base}/preview/${created.activeProjectId}/`;
    const placeholder = await fetch(previewUrl).then((r) => r.text());
    assert.match(placeholder, /Проект готов|Проект создан/);

    fs.writeFileSync(path.join(created.activeProject.repoPath, 'index.html'), '<h1>Hello Nordic</h1>', 'utf8');
    const liveHtml = await fetch(previewUrl).then((r) => r.text());
    assert.match(liveHtml, /Hello Nordic/);

    const traversal = await fetch(`${base}/preview/${created.activeProjectId}/%2e%2e%2fetc/passwd`);
    assert.equal(traversal.status, 403);
  });
});

describe('Quorum Talent, Knowledge, Security & Incubator API', () => {
  it('serves talent pool, dynamic hiring and project knowledge endpoints', async () => {
    const dataDir = makeTempDir();
    const projectsRoot = makeTempDir();
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = projectsRoot;
    const mockAgy = {
      listModels: async () => ({ models: [] }),
      runPrompt: async () => ({
        ok: true,
        text: '{"summary":"Mock research","findings":[{"title":"CWV","insight":"LCP < 2.5s","url":"https://web.dev"}],"suggestedStickers":[]}',
        parsedJson: {
          summary: 'Mock research',
          findings: [{ title: 'CWV', insight: 'LCP < 2.5s', url: 'https://web.dev' }],
          suggestedStickers: [],
        },
        model: 'gemini-4-hydrogen-low',
        metrics: { durationMs: 50, inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedTokens: 0, cacheHitPct: 0 },
      }),
    };
    const app = createQuorumApp({ skipAgyModelsOnHealth: true, agyClient: mockAgy });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const createdProj = await fetch(`${base}/api/projects/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'TalentHost', template: 'node-esm' }),
    }).then((r) => r.json());
    const pid = createdProj.activeProjectId;

    const talentRes = await fetch(`${base}/api/talent`).then((r) => r.json());
    assert.equal(talentRes.ok, true);
    assert.ok(talentRes.talent.activeEmployees.some((e) => e.roleId === 'researcher'));

    const settingsRes = await fetch(`${base}/api/talent/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hireMode: 'auto', duelMode: 'off' }),
    }).then((r) => r.json());
    assert.equal(settingsRes.talent.settings.hireMode, 'auto');
    assert.equal(settingsRes.talent.settings.duelMode, 'off');

    const hiredRes = await fetch(`${base}/api/talent/hire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'SEO Аудитор', alias: '@seo', specialty: 'Core Web Vitals', temporary: true }),
    });
    assert.equal(hiredRes.status, 201);
    const hired = await hiredRes.json();
    assert.equal(hired.employee.alias, '@seo');

    const finalized = await fetch(`${base}/api/talent/${hired.employee.id}/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'keep' }),
    }).then((r) => r.json());
    assert.equal(finalized.employee.status, 'active');

    const knowRes = await fetch(`${base}/api/projects/${pid}/memory`).then((r) => r.json());
    assert.equal(knowRes.ok, true);
    assert.ok(knowRes.memory.stack.some((s) => s.file === 'package.json'));

    const patched = await fetch(`${base}/api/projects/${pid}/memory/patch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: [{ section: 'architecture', text: 'API тест базы знаний' }] }),
    }).then((r) => r.json());
    assert.ok(patched.memory.sections.architecture.some((i) => i.text === 'API тест базы знаний'));

    const sessRes = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: pid, title: 'Проверка unified sessions', goal: 'Тест /api/sessions', runType: 'research' }),
    });
    assert.equal(sessRes.status, 201);
    const sessJson = await sessRes.json();
    assert.equal(sessJson.ok, true);
    assert.equal(sessJson.session.runType, 'research');
    await fetch(`${base}/api/abort`, { method: 'POST', body: '{}' });
    await new Promise((r) => setTimeout(r, 80));

    const pruned = await fetch(`${base}/api/projects/${pid}/memory/patch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ remove: [{ section: 'architecture', text: 'API тест базы знаний' }] }),
    }).then((r) => r.json());
    assert.equal(pruned.memory.sections.architecture.length, 0);

    // Quorum v4 endpoints: DNA update, presets, talent export/import, worktrees, backups
    const empUx = talentRes.talent.activeEmployees.find((e) => e.roleId === 'ux');
    const dnaRes = await fetch(`${base}/api/talent/${empUx.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ specialty: 'UX v4', dnaPrompt: 'Держи 320px без скролла' }),
    }).then((r) => r.json());
    assert.equal(dnaRes.employee.specialty, 'UX v4');

    const presetRes = await fetch(`${base}/api/talent/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: 'web-studio' }),
    }).then((r) => r.json());
    assert.equal(presetRes.preset, 'web-studio');

    const expRes = await fetch(`${base}/api/talent/export`).then((r) => r.json());
    assert.ok(Array.isArray(expRes.snapshot.employees));

    const impRes = await fetch(`${base}/api/talent/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot: expRes.snapshot }),
    }).then((r) => r.json());
    assert.equal(impRes.ok, true);

    const wtRes = await fetch(`${base}/api/projects/${pid}/worktrees`).then((r) => r.json());
    assert.equal(wtRes.ok, true);
    assert.ok(Array.isArray(wtRes.worktrees));

    const bkpCreated = await fetch(`${base}/api/backups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'api-test' }),
    }).then((r) => r.json());
    assert.equal(bkpCreated.ok, true);

    const bkpList = await fetch(`${base}/api/backups`).then((r) => r.json());
    assert.ok(bkpList.backups.some((b) => b.id === bkpCreated.backup.id));

    const bkpRestore = await fetch(`${base}/api/backups/${encodeURIComponent(bkpCreated.backup.id)}/restore`, {
      method: 'POST',
      body: '{}',
    }).then((r) => r.json());
    assert.equal(bkpRestore.ok, true);
  });

  it('enforces QUORUM_AUTH_TOKEN, QUORUM_EMBEDDED_MODE and QUORUM_ALLOW_ANY_REPO', async () => {
    const dataDir = makeTempDir();
    const externalRepo = makeTempDir();
    fs.mkdirSync(path.join(externalRepo, '.git'));
    fs.writeFileSync(path.join(externalRepo, 'package.json'), '{"name":"ext-app"}', 'utf8');

    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = path.join(dataDir, 'strict-root');
    fs.mkdirSync(process.env.QUORUM_PROJECTS_ROOT, { recursive: true });
    process.env.QUORUM_AUTH_TOKEN = 'secret-test-token-42';
    process.env.QUORUM_EMBEDDED_MODE = '1';
    process.env.QUORUM_ALLOW_ANY_REPO = '1';

    const app = createQuorumApp({ skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // /api/health requires token when QUORUM_AUTH_TOKEN is configured and returns waitingApproval
    const unauthHealth = await fetch(`${base}/api/health`);
    assert.equal(unauthHealth.status, 401);
    const healthRes = await fetch(`${base}/api/health`, {
      headers: { 'X-Quorum-Token': 'secret-test-token-42' },
    }).then((r) => r.json());
    assert.equal(healthRes.ok, true);
    assert.equal(typeof healthRes.waitingApproval, 'boolean');

    // /api/state without token -> 401
    const unauth = await fetch(`${base}/api/state`);
    assert.equal(unauth.status, 401);

    // wrong header -> 401
    const wrongHdr = await fetch(`${base}/api/state`, { headers: { 'X-Quorum-Token': 'wrong' } });
    assert.equal(wrongHdr.status, 401);

    // valid X-Quorum-Token header -> 200 and embedded flags
    const stateRes = await fetch(`${base}/api/state`, {
      headers: { 'X-Quorum-Token': 'secret-test-token-42' },
    }).then((r) => r.json());
    assert.equal(stateRes.embeddedMode, true);

    // GET /?token=... sets quorum_auth cookie and strips token via 302 redirect
    const rootRes = await fetch(`${base}/?token=secret-test-token-42`, { redirect: 'manual' });
    assert.equal(rootRes.status, 302);
    const setCookie = rootRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('quorum_auth=secret-test-token-42'));

    // cookie authenticates subsequent /api/state
    const cookieRes = await fetch(`${base}/api/state`, {
      headers: { Cookie: 'quorum_auth=secret-test-token-42' },
    });
    assert.equal(cookieRes.status, 200);

    // /api/self/* is completely removed (404)
    const selfRes = await fetch(`${base}/api/self/open`, {
      method: 'POST',
      headers: { 'X-Quorum-Token': 'secret-test-token-42', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(selfRes.status, 404);

    // allowAnyRepo permits opening git repo outside projectsRoot
    const addProj = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'X-Quorum-Token': 'secret-test-token-42', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'External App', repoPath: externalRepo }),
    });
    assert.equal(addProj.status, 200);
    const projJson = await addProj.json();
    const opened = projJson.projects.find((p) => p.id === projJson.activeProjectId);
    assert.equal(opened?.repoPath, externalRepo);

    // Redirect from /?token=...&tab=lab&view=tree preserves query params while stripping token
    const qRes = await fetch(`${base}/?token=secret-test-token-42&tab=lab&view=tree`, { redirect: 'manual' });
    assert.equal(qRes.status, 302);
    assert.equal(qRes.headers.get('location'), '/?tab=lab&view=tree');
  });

  it('enforces Host whitelist, CSRF headers, preview CSP/escaping/symlinks, and includes labs in /api/state', async () => {
    const dataDir = makeTempDir();
    const projectsRoot = makeTempDir();
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = projectsRoot;

    const app = createQuorumApp({ skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // Host whitelist rejects evil host (via http.request since fetch overrides forbidden Host header)
    const badHostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/api/health', method: 'GET', headers: { Host: 'evil.example.com' } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostStatus, 403);

    // CSRF Origin and Sec-Fetch-Site checks
    const badOrigin = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);

    const badFetchSite = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badFetchSite.status, 403);

    const badFormCt = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    });
    assert.equal(badFormCt.status, 415);

    // /api/self/* endpoints are absent (404)
    const badSelfVerify = await fetch(`${base}/api/self/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePath: '/etc' }),
    });
    assert.equal(badSelfVerify.status, 404);

    // Preview escapes project name, sets CSP, rejects POST (405), and blocks symlink outside project
    const created = await fetch(`${base}/api/projects/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Site <img src=x onerror=alert(1)>' }),
    }).then((r) => r.json());
    const pid = created.activeProjectId;

    const previewPlaceholder = await fetch(`${base}/preview/${pid}/`);
    assert.equal(previewPlaceholder.status, 200);
    assert.ok(previewPlaceholder.headers.get('content-security-policy')?.includes("frame-ancestors 'self'"));
    const pHtml = await previewPlaceholder.text();
    assert.doesNotMatch(pHtml, /<img src=x onerror=alert\(1\)>/);
    assert.match(pHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);

    const postPreview = await fetch(`${base}/preview/${pid}/`, { method: 'POST' });
    assert.equal(postPreview.status, 405);

    // Symlink escape inside preview root must return 403
    const repoPath = created.activeProject.repoPath;
    fs.writeFileSync(path.join(repoPath, 'index.html'), '<h1>OK</h1>');
    const outsideFile = path.join(dataDir, 'secret-preview.txt');
    fs.writeFileSync(outsideFile, 'SECRET');
    fs.symlinkSync(outsideFile, path.join(repoPath, 'escape.txt'));
    const symRes = await fetch(`${base}/preview/${pid}/escape.txt`);
    assert.equal(symRes.status, 403);

    // /api/state returns labs & labActiveRun
    const stateJson = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.ok(Array.isArray(stateJson.labs));
    assert.equal(typeof stateJson.labActiveRun, 'object');

    // HTTP 400 on malformed JSON, non-object JSON root, and invalid URI encoding
    const badJson = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(badJson.status, 400);

    const arrayJson = await fetch(`${base}/api/projects/${pid}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[]',
    });
    assert.equal(arrayJson.status, 400);
    const arrayErr = await arrayJson.json();
    assert.match(String(arrayErr.error || ''), /объектом/i);

    const badUri = await fetch(`${base}/api/sessions/%E0%A4%A`);
    assert.equal(badUri.status, 400);

    // GET /api/sessions/:id returns session without mutating, POST /api/sessions/:id/select activates project
    const firstSess = await fetch(`${base}/api/projects/${pid}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Первая сессия', goal: 'Goal 1' }),
    }).then((r) => r.json());
    const secondSess = await fetch(`${base}/api/projects/${pid}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Вторая сессия', goal: 'Goal 2' }),
    }).then((r) => r.json());
    const firstSessId = firstSess.session.id;
    const secondSessId = secondSess.session.id;

    const selFirst = await fetch(`${base}/api/sessions/${firstSessId}/select`, { method: 'POST', body: '{}' }).then((r) => r.json());
    assert.equal(selFirst.ok, true);
    assert.equal(selFirst.session.id, firstSessId);
    const getSecond = await fetch(`${base}/api/sessions/${secondSessId}`);
    assert.equal(getSecond.status, 200);
    const selSecond = await fetch(`${base}/api/sessions/${secondSessId}/select`, { method: 'POST', body: '{}' }).then((r) => r.json());
    assert.equal(selSecond.ok, true);
    assert.equal(selSecond.session.id, secondSessId);

    // HEAD /index.html streams empty body with Content-Length > 0
    const headStatic = await fetch(`${base}/index.html`, { method: 'HEAD' });
    assert.equal(headStatic.status, 200);
    assert.ok(Number(headStatic.headers.get('content-length') || 0) > 100);
    assert.equal(await headStatic.text(), '');

    // Project profile (.quorum.json)
    const profileDir = makeTempDir();
    fs.writeFileSync(
      path.join(profileDir, '.quorum.json'),
      JSON.stringify({
        verifyCommand: 'npm test',
        ignorePaths: ['vendor/', 'dist/'],
        enabledRoles: ['lead', 'ux', '@fmcg'],
      }),
      'utf8'
    );
    const prof = loadProjectProfile(profileDir);
    assert.equal(prof.verifyCommand, 'npm test');
    assert.deepEqual(prof.ignorePaths, ['vendor/', 'dist/']);
    assert.equal(isRoleAllowedByProfile('fmcg', '@fmcg', prof), true);
    assert.equal(isRoleAllowedByProfile('osint', '@osint', prof), false);
    assert.equal(isRoleAllowedByProfile('architect', '@arch', prof), false);
    assert.equal(isRoleAllowedByProfile('lead', '@lead', prof), true);

    // formatMarkdown inline code protection, markdown links, CRLF
    const mdHtml = formatMarkdown('Строка 1\r\nКод `npm run **fast** https://raw.example.com` и [Документация](https://docs.example.com)');
    assert.match(mdHtml, /<code>npm run \*\*fast\*\* https:\/\/raw\.example\.com<\/code>/);
    assert.doesNotMatch(mdHtml, /<strong>fast<\/strong>/);
    assert.match(mdHtml, /<a href="https:\/\/docs\.example\.com"[^>]*>Документация<\/a>/);

    // Wave 3 Session API: PATCH concurrency, POST crossover, PATCH memory
    const w3LabRes = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API Wave3', goal: 'Test endpoints', codeEnabled: false, webResearchEnabled: false }),
    }).then((r) => r.json());
    assert.equal(w3LabRes.ok, true);
    const w3LabId = w3LabRes.session.id;

    const p1 = await fetch(`${base}/api/sessions/${w3LabId}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Parent A', hypothesis: 'A' }),
    }).then((r) => r.json());
    const p2 = await fetch(`${base}/api/sessions/${w3LabId}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Parent B', hypothesis: 'B' }),
    }).then((r) => r.json());
    const pDead = await fetch(`${base}/api/sessions/${w3LabId}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Dead C', hypothesis: 'C' }),
    }).then((r) => r.json());

    await fetch(`${base}/api/sessions/${w3LabId}/nodes/${p1.node.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'winner' }),
    });
    await fetch(`${base}/api/sessions/${w3LabId}/nodes/${p2.node.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'promising' }),
    });
    await fetch(`${base}/api/sessions/${w3LabId}/nodes/${pDead.node.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'dead' }),
    });

    const badCross = await fetch(`${base}/api/sessions/${w3LabId}/crossover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentIds: [p1.node.id, pDead.node.id] }),
    });
    assert.equal(badCross.status, 400);

    const okCross = await fetch(`${base}/api/sessions/${w3LabId}/crossover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentIds: [p1.node.id, p2.node.id] }),
    });
    assert.equal(okCross.status, 201);
    const crossJson = await okCross.json();
    assert.equal(crossJson.node.edgeKind, 'hybrid');

    const memRes = await fetch(`${base}/api/sessions/${w3LabId}/memory`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ addQuirks: ['CPU-only env'], addBarriers: ['No gain from linear proj'] }),
    });
    assert.equal(memRes.status, 200);

    const concRes = await fetch(`${base}/api/sessions/${w3LabId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ concurrency: 2 }),
    });
    assert.equal(concRes.status, 200);
    const refreshedW3 = await fetch(`${base}/api/sessions/${w3LabId}`).then((r) => r.json());
    assert.equal(refreshedW3.session.concurrency, 1);
    assert.ok(refreshedW3.session.memory.envQuirks.includes('CPU-only env'));
    assert.ok(refreshedW3.session.memory.provenBarriers.includes('No gain from linear proj'));
  });

  it('supports selfMode in QUORUM_SELF_REPO_DIR isolated from regular projects with same repoPath', async () => {
    const dataDir = makeTempDir();
    const projectsRoot = makeTempDir();
    const sharedRepo = path.join(projectsRoot, 'lite-host');
    const selfSubdir = path.join(sharedRepo, 'quorum');
    fs.mkdirSync(selfSubdir, { recursive: true });
    execFileSync('git', ['init', sharedRepo], { stdio: 'ignore' });

    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = projectsRoot;
    process.env.QUORUM_EMBEDDED_MODE = '1';
    process.env.QUORUM_SELF_REPO_DIR = selfSubdir;

    const app = createQuorumApp({ skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // Open regular project first at sharedRepo and at selfSubdir
    const regRes = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: selfSubdir, name: 'Regular Quorum Subdir' }),
    });
    assert.equal(regRes.status, 200);
    const regState = await regRes.json();
    const regularId = regState.activeProjectId;
    assert.notEqual(regularId, 'quorum-self');
    assert.equal(regState.isSelfMode, false);

    // Now switch to selfMode
    const selfRes = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selfMode: true }),
    });
    assert.equal(selfRes.status, 200);
    const selfState = await selfRes.json();
    assert.equal(selfState.activeProjectId, 'quorum-self');
    assert.equal(selfState.isSelfMode, true);
    assert.equal(selfState.selfDevEnabled, true);
    assert.equal(selfState.activeProject?.isSelf, true);
    assert.equal(selfState.activeProject?.branchName, 'quorum/self-evolve');
    assert.equal(selfState.activeProject?.repoPath, selfSubdir);

    // Regular project remains intact alongside quorum-self
    assert.equal(selfState.projects.length, 2);
    assert.ok(selfState.projects.some((p) => p.id === regularId && !p.isSelf));

    // resolveGitRoot finds parent git root for subdir
    const gitRootInfo = await app.workspaceGit.resolveGitRoot(selfSubdir);
    assert.equal(gitRootInfo?.gitRoot, sharedRepo);
    assert.equal(gitRootInfo?.relSubdir, 'quorum');

    // Quiet open with activate: false registers another repo without changing activeProjectId
    const secondRepo = path.join(projectsRoot, 'quiet-project');
    fs.mkdirSync(secondRepo, { recursive: true });
    execFileSync('git', ['init', secondRepo], { stdio: 'ignore' });
    const quietRes = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: secondRepo, name: 'Quiet Project', activate: false }),
    });
    assert.equal(quietRes.status, 200);
    const quietState = await quietRes.json();
    assert.equal(quietState.activeProjectId, 'quorum-self');
    assert.ok(quietState.openedProject?.id);
    assert.equal(path.resolve(quietState.openedProject.repoPath), path.resolve(secondRepo));
    assert.notEqual(quietState.openedProject.id, 'quorum-self');
  });

  it('supports global Incubator mode in QUORUM_DATA_DIR/incubator, sandbox labs, and promoting to a new git project', async () => {
    const dataDir = makeTempDir();
    const projectsRoot = makeTempDir();
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = projectsRoot;
    process.env.QUORUM_EMBEDDED_MODE = '1';

    const app = createQuorumApp({ skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const openRes = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ incubatorMode: true }),
    });
    assert.equal(openRes.status, 200);
    const openState = await openRes.json();
    assert.equal(openState.activeProjectId, 'quorum-incubator');
    assert.equal(openState.isIncubatorMode, true);
    assert.equal(path.resolve(openState.activeProject?.repoPath || ''), path.resolve(path.join(dataDir, 'incubator')));
    assert.ok(fs.existsSync(path.join(dataDir, 'incubator', 'README.md')));

    const stkRes = await fetch(`${base}/api/projects/quorum-incubator/board`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Идея из инкубатора', body: 'Проверить гипотезу X', column: 'backlog', pinned: true }),
    });
    assert.equal(stkRes.status, 201);

    const labRes = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'quorum-incubator',
        title: 'Incubator R&D',
        goal: 'Validate concept before creating repo',
        contextMode: 'project',
      }),
    });
    assert.equal(labRes.status, 201);
    const labJson = await labRes.json();
    assert.equal(labJson.session.projectId, 'quorum-incubator');
    assert.equal(labJson.session.contextMode, 'sandbox');

    const promoteRes = await fetch(`${base}/api/incubator/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Incubated App',
        description: 'Born in incubator',
        template: 'node-esm',
        sessionId: labJson.session.id,
        copyBoard: true,
      }),
    });
    assert.equal(promoteRes.status, 201);
    const promo = await promoteRes.json();
    assert.equal(promo.ok, true);
    assert.ok(promo.repoPath.startsWith(projectsRoot + path.sep));
    assert.ok(fs.existsSync(path.join(promo.repoPath, 'IDEA.md')));
    assert.ok(fs.existsSync(path.join(promo.repoPath, 'package.json')));
    assert.ok(fs.existsSync(path.join(promo.repoPath, '.git')));
    assert.ok((promo.board || []).some((s) => s.title === 'Идея из инкубатора'));
  });

  it('adopts existing project session into global Incubator via POST /api/incubator/adopt-session (clone & move)', async () => {
    const dataDir = makeTempDir();
    const projectsRoot = makeTempDir();
    const legacyRepo = path.join(projectsRoot, 'fmcg-legacy-radar');
    fs.mkdirSync(path.join(legacyRepo, 'experiments', 'n-1'), { recursive: true });
    fs.writeFileSync(path.join(legacyRepo, 'WINNERS.md'), '# Winners\n- n-1\n', 'utf8');
    fs.writeFileSync(path.join(legacyRepo, 'experiments', 'n-1', 'proto.mjs'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['init', legacyRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', legacyRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', legacyRepo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    execFileSync('git', ['-C', legacyRepo, 'add', '-A'], { stdio: 'ignore' });
    execFileSync('git', ['-C', legacyRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });

    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = projectsRoot;
    process.env.QUORUM_EMBEDDED_MODE = '1';

    const app = createQuorumApp({ skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const openRes = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: legacyRepo, name: 'fmcg-legacy-radar' }),
    });
    assert.equal(openRes.status, 200);
    const openState = await openRes.json();

    const createLabRes = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: openState.activeProjectId,
        title: 'FMCG Trends Research',
        goal: 'Predict retail trends 2-16 weeks ahead',
        contextMode: 'project',
      }),
    });
    assert.equal(createLabRes.status, 201);
    const createdLab = (await createLabRes.json()).session;
    fs.mkdirSync(path.join(createdLab.worktreePath, 'experiments', 'n-1'), { recursive: true });
    fs.writeFileSync(path.join(createdLab.worktreePath, 'experiments', 'n-1', 'proto.mjs'), 'export const wt = 1;\n', 'utf8');

    // Clone into Incubator: keeps original session and creates new sandboxed clone under quorum-incubator
    const cloneRes = await fetch(`${base}/api/incubator/adopt-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: createdLab.id, mode: 'clone', title: 'FMCG Cloned To Incubator' }),
    });
    assert.equal(cloneRes.status, 201);
    const cloneJson = await cloneRes.json();
    assert.equal(cloneJson.ok, true);
    assert.notEqual(cloneJson.session.id, createdLab.id);
    assert.equal(cloneJson.session.projectId, 'quorum-incubator');
    assert.equal(cloneJson.session.contextMode, 'sandbox');
    assert.equal(cloneJson.session.title, 'FMCG Cloned To Incubator');
    assert.equal(cloneJson.adoptedFrom?.labId, createdLab.id);
    assert.equal(cloneJson.adoptedFrom?.mode, 'clone');
    assert.ok(fs.statSync(path.join(cloneJson.sandboxDir, '.git')).isDirectory());
    assert.ok(fs.existsSync(path.join(cloneJson.sandboxDir, 'experiments', 'n-1', 'proto.mjs')));
    assert.ok(fs.existsSync(path.join(cloneJson.sandboxDir, 'WINNERS.md')));

    // Original is still attached to legacy project and can be moved
    const moveRes = await fetch(`${base}/api/incubator/adopt-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: createdLab.id, mode: 'move' }),
    });
    assert.equal(moveRes.status, 200);
    const moveJson = await moveRes.json();
    assert.equal(moveJson.ok, true);
    assert.equal(moveJson.session.id, createdLab.id);
    assert.equal(moveJson.session.projectId, 'quorum-incubator');
    assert.equal(moveJson.session.contextMode, 'sandbox');
    assert.equal(moveJson.session.nodes.length, createdLab.nodes.length);
    assert.ok(fs.statSync(path.join(moveJson.sandboxDir, '.git')).isDirectory());
    assert.ok(fs.existsSync(path.join(moveJson.sandboxDir, 'experiments', 'n-1', 'proto.mjs')));
    assert.ok(fs.existsSync(path.join(moveJson.sandboxDir, 'WINNERS.md')));

    const incLabsRes = await fetch(`${base}/api/sessions?projectId=quorum-incubator`);
    assert.equal(incLabsRes.status, 200);
    const incLabs = await incLabsRes.json();
    assert.ok(incLabs.sessions.some((l) => l.id === createdLab.id));
    assert.ok(incLabs.sessions.some((l) => l.id === cloneJson.session.id));

    // Moving an already-incubator session returns 400
    const dupMoveRes = await fetch(`${base}/api/incubator/adopt-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: createdLab.id, mode: 'move' }),
    });
    assert.equal(dupMoveRes.status, 400);
  });

  it('Wave F (#1, #2, #4): blocks cross-port CSRF, MIME bypass, selfDevReadOnly bypasses and .git raw leak', async () => {
    const dataDir = makeTempDir();
    const projectsRoot = makeTempDir();
    const fakeSelfRepo = makeTempDir();
    execFileSync('git', ['init'], { cwd: fakeSelfRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: fakeSelfRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: fakeSelfRepo });
    fs.writeFileSync(path.join(fakeSelfRepo, 'package.json'), '{"name":"self-demo"}\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: fakeSelfRepo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: fakeSelfRepo });

    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_PROJECTS_ROOT = projectsRoot;
    process.env.QUORUM_SELF_REPO_DIR = fakeSelfRepo;
    process.env.QUORUM_SELF_DEV_READONLY = '1';

    const app = createQuorumApp({ skipAgyModelsOnHealth: true });
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // #1: Cross-port Origin & Sec-Fetch-Site: same-site & Content-Type MIME essence bypass
    const crossPortOrigin = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(crossPortOrigin.status, 403);

    const sameSite = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'same-site', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(sameSite.status, 403);

    const mimeBypass = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: {
        Origin: base,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'text/plain; charset=application/json',
      },
      body: JSON.stringify({ repoPath: fakeSelfRepo }),
    });
    assert.equal(mimeBypass.status, 415);

    // #2a: Opening selfRepoDir without selfMode must reuse quorum-self (isSelf: true) and keep selfDevReadOnly
    const openSelfDup = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: {
        Origin: base,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ repoPath: fakeSelfRepo }),
    });
    assert.equal(openSelfDup.status, 200);
    const openSelfJson = await openSelfDup.json();
    assert.equal(openSelfJson.openedProject?.id, 'quorum-self');
    assert.equal(openSelfJson.openedProject?.isSelf, true);

    const writeSelfRes = await fetch(`${base}/api/files/write`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'quorum-self', path: 'evil.txt', content: 'x' }),
    });
    assert.equal(writeSelfRes.status, 403);

    const syncAgentsRes = await fetch(`${base}/api/projects/quorum-self/memory/sync-agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(syncAgentsRes.status, 403);

    // #2b: Creating a self session is blocked (403) and exporting ADR with writeToRepo=true on an existing self session is also blocked (403)
    const createSelfSessRes = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Blocked Self Session',
        goal: 'Should fail when selfDevReadOnly=1',
        contextMode: 'self',
        projectId: 'quorum-self',
      }),
    });
    assert.equal(createSelfSessRes.status, 403);

    const existingSelfSess = app.labStore.createLab({
      title: 'Existing Self Session',
      goal: 'Check ADR read-only guard',
      contextMode: 'self',
      projectId: 'quorum-self',
      repoPath: fakeSelfRepo,
    });
    const nAdr = app.labStore.addNode(existingSelfSess.id, { parentIds: ['n-root'], title: 'Winner Choice' });
    app.labStore.updateNode(existingSelfSess.id, nAdr.id, { status: 'winner', verdict: 'Approved' });

    const adrBlocked = await fetch(`${base}/api/sessions/${existingSelfSess.id}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'adr', nodeId: nAdr.id, writeToRepo: true }),
    });
    assert.equal(adrBlocked.status, 403);

    // #4: /api/files/raw must block .git/* files just like /api/files/read
    const rawGitConfig = await fetch(`${base}/api/files/raw?projectId=quorum-self&path=.git/config`);
    assert.equal(rawGitConfig.status, 403);
  });
});
