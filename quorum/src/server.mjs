import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyClient } from './agy-client.mjs';
import { AiProviderRouter, buildAugmentedEnv } from './ai-provider-router.mjs';
import { BoardStore } from './board-store.mjs';
import { loadConfig } from './config.mjs';
import { DepartmentStore } from './department-store.mjs';
import { makeError, sanitizeBranchName } from './errors.mjs';
import { assertPathInside, computeRepoWorktreeSlug } from './fs-utils.mjs';
import { LabEngine } from './lab-engine.mjs';
import { LabStore } from './lab-store.mjs';
import { migrateQuorumDataV2ToV3 } from './migrate-v3.mjs';
import {
  createProjectDir,
  deleteProjectEntry,
  getRawFileMime,
  listProjectTree,
  moveProjectEntry,
  openInSystemExplorer,
  readProjectFile,
  resolveSafeProjectPath,
  uploadProjectFiles,
  writeProjectFile,
} from './project-files.mjs';
import { ProjectKnowledgeStore } from './project-knowledge.mjs';
import { ProjectStore } from './project-store.mjs';
import { resolveProjectStorageDir, syncAllProjectQuorumData } from './project-workspace.mjs';
import { EventBus, QuorumHub } from './quorum-hub.mjs';
import { activeProcessGroups, installSidecarShutdownHook } from './resource-scheduler.mjs';
import { TalentPool } from './talent-pool.mjs';
import { WebResearchService } from './web-research.mjs';
import { WorkspaceGitService } from './workspace-git.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
Object.assign(process.env, buildAugmentedEnv(process.env));
const ALLOWED_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', 'quorum.localhost']);
const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const PREVIEW_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; frame-ancestors 'self'";

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function extractHostName(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end !== -1 ? host.slice(0, end + 1) : host;
  }
  return host.split(':')[0];
}

function parseBoundedDepth(raw, fallback = 4, min = 1, max = 6) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function safeTokenEqual(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (!strA || !strB) return false;
  const bufA = Buffer.from(strA, 'utf8');
  const bufB = Buffer.from(strB, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export function resolveProjectPreviewRoot(project, worktreePath = '', source = 'auto') {
  const candidates = [];
  if (source === 'main') {
    if (project?.repoPath) candidates.push({ dir: project.repoPath, src: 'main' });
  } else {
    if (worktreePath) candidates.push({ dir: worktreePath, src: 'worktree' });
    if (project?.repoPath) candidates.push({ dir: project.repoPath, src: 'main' });
  }

  for (const item of candidates) {
    const base = path.resolve(String(item.dir));
    if (!fsSync.existsSync(base)) continue;
    for (const sub of ['', 'public', 'dist']) {
      const rootDir = sub ? path.join(base, sub) : base;
      if (fsSync.existsSync(path.join(rootDir, 'index.html'))) {
        return { rootDir, hasIndex: true, source: item.src };
      }
    }
  }

  if (source !== 'main' && worktreePath && fsSync.existsSync(worktreePath)) {
    return { rootDir: path.resolve(worktreePath), hasIndex: false, source: 'worktree' };
  }
  return project?.repoPath
    ? { rootDir: path.resolve(String(project.repoPath)), hasIndex: false, source: 'main' }
    : { rootDir: '', hasIndex: false, source: 'main' };
}

export function resolvePreviewFilePath(rootDir, reqSubPath = 'index.html') {
  if (!rootDir || !String(rootDir).trim()) return null;
  const resolvedRoot = path.resolve(String(rootDir));
  let decoded;
  try {
    decoded = decodeURIComponent(String(reqSubPath || ''));
  } catch {
    return null;
  }
  if (String(reqSubPath || '').includes('..') || decoded.includes('..')) {
    return null;
  }
  const normalized = path.posix.normalize('/' + decoded.replace(/\\/g, '/'));
  const rel = normalized.replace(/^\/+/, '') || 'index.html';
  const fullPath = path.resolve(resolvedRoot, rel);
  if (fullPath !== resolvedRoot && !fullPath.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  return fullPath;
}

function decodePathParam(raw) {
  try {
    return decodeURIComponent(String(raw || ''));
  } catch {
    throw makeError('Некорректное кодирование параметра URL', 400);
  }
}

function sendJson(res, statusCode, payload, headOnly = false) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(headOnly ? undefined : body);
}

function streamFileResponse(req, res, realPath, st, headers) {
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fsSync.createReadStream(realPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Read Error');
    } else {
      res.destroy();
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const buf = Buffer.concat(chunks);
  if (!buf.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw makeError('Некорректный JSON в теле запроса', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeError('Тело JSON должно быть объектом', 400);
  }
  return parsed;
}

function writeSse(res, event, data) {
  if (!res || res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function parseCookies(req) {
  const out = {};
  const header = String(req?.headers?.cookie || '');
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function isAuthorizedRequest(req, urlObj, authToken) {
  if (!authToken) return true;
  const tokenHeader = String(req?.headers?.['x-quorum-token'] || '');
  const cookies = parseCookies(req);
  if (safeTokenEqual(tokenHeader, authToken) || safeTokenEqual(cookies.quorum_auth, authToken)) return true;
  const queryToken = urlObj?.searchParams?.get('token') || '';
  if (req?.method === 'GET' && safeTokenEqual(queryToken, authToken)) return true;
  return false;
}

function normalizeHostWithPort(rawHost) {
  const clean = String(rawHost || '').trim();
  if (!clean) return '';
  try {
    return new URL(`http://${clean}`).host.toLowerCase();
  } catch {
    return clean.toLowerCase();
  }
}

function isSelfRepoProject(targetProj) {
  if (!targetProj) return false;
  if (targetProj.isSelf) return true;
  const selfDir = loadConfig().selfRepoDir;
  if (!selfDir || !targetProj.repoPath) return false;
  try {
    assertPathInside(targetProj.repoPath, [selfDir], { allowEqual: true, mustExist: false });
    return true;
  } catch {
    return false;
  }
}

function validateCsrfAndHost(req) {
  const hostHeader = req?.headers?.host;
  const reqHostPort = hostHeader ? normalizeHostWithPort(hostHeader) : '';
  if (hostHeader) {
    const hostName = extractHostName(hostHeader);
    if (!ALLOWED_LOCAL_HOSTS.has(hostName)) {
      return { ok: false, status: 403, error: `Forbidden Host: ${hostName}` };
    }
  }
  const method = String(req?.method || 'GET').toUpperCase();
  if (!MUTATING_METHODS.has(method)) return { ok: true };
  const origin = String(req?.headers?.origin || '').trim();
  if (origin) {
    try {
      const originUrl = new URL(origin);
      const originHost = originUrl.hostname.toLowerCase();
      if (!ALLOWED_LOCAL_HOSTS.has(originHost) && !ALLOWED_LOCAL_HOSTS.has(`[${originHost}]`)) {
        return { ok: false, status: 403, error: `Forbidden CSRF Origin: ${origin}` };
      }
      if (reqHostPort && originUrl.host.toLowerCase() !== reqHostPort) {
        return { ok: false, status: 403, error: `Forbidden Cross-Port CSRF Origin: ${origin}` };
      }
    } catch {
      return { ok: false, status: 403, error: 'Forbidden invalid Origin header' };
    }
  }
  const fetchSite = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) {
    return { ok: false, status: 403, error: `Forbidden Sec-Fetch-Site: ${fetchSite}` };
  }
  const ct = String(req?.headers?.['content-type'] || '').toLowerCase();
  const ctEssence = ct.split(';')[0].trim();
  if (ctEssence === 'application/x-www-form-urlencoded' || ctEssence === 'multipart/form-data') {
    return { ok: false, status: 415, error: 'Unsupported Media Type: JSON required' };
  }
  const isBrowserRequest = Boolean(origin || fetchSite);
  const hasBody = Number(req?.headers?.['content-length'] || 0) > 0 || Boolean(req?.headers?.['transfer-encoding']);
  if (isBrowserRequest && hasBody && ctEssence !== 'application/json') {
    return { ok: false, status: 415, error: 'Content-Type: application/json required' };
  }
  return { ok: true };
}

export function createQuorumApp(deps = {}) {
  const cfg0 = loadConfig();
  const rawAgyClient = deps.agyClient || new AgyClient();
  const agyClient = new AiProviderRouter({ agyClient: rawAgyClient });
  const ssePingIntervalMs = Math.max(15, Number(deps.ssePingIntervalMs || 15000));
  const dataDir =
    deps.dataDir ||
    deps.projectStore?._storageCfg?.()?.dataDir ||
    deps.store?._storageCfg?.()?.dataDir ||
    deps.labStore?.customDataDir ||
    cfg0.dataDir;

  if (
    !deps.projectStore &&
    !deps.store &&
    !deps.skipAutoMigrate &&
    fsSync.existsSync(path.join(dataDir, 'office.json')) &&
    !fsSync.existsSync(path.join(dataDir, 'projects.json'))
  ) {
    try {
      migrateQuorumDataV2ToV3(dataDir, { dryRun: false, archiveLegacy: true });
    } catch (migErr) {
      console.error('[quorum] Auto-migration v2->v3 failed:', migErr?.message || migErr);
    }
  }

  const bus = deps.bus || new EventBus();
  const projectStore = deps.projectStore || deps.store || new ProjectStore(dataDir);
  const boardStore = deps.boardStore || new BoardStore(dataDir);
  const labStore = deps.labStore || new LabStore(dataDir);
  const departmentStore =
    deps.departmentStore || new DepartmentStore({ filePath: path.join(dataDir, 'departments.json') });
  const talentPool =
    deps.talentPool || new TalentPool({ filePath: path.join(dataDir, 'talent-pool.json') });
  const knowledgeStore = deps.knowledgeStore || new ProjectKnowledgeStore({ knowledgeDir: path.join(dataDir, 'knowledge') });
  const webResearch = deps.webResearch || new WebResearchService({ agyClient, dataDir });
  const sseClients = new Set();
  let boundPort = null;

  const hub =
    deps.hub ||
    new QuorumHub({
      projectStore,
      boardStore,
      sessionStore: labStore,
      departmentStore,
      talentPool,
      knowledgeStore,
      bus,
    });

  const workspaceGit =
    deps.workspaceGit ||
    new WorkspaceGitService({
      projectStore,
      boardStore,
      sessionStore: labStore,
      hub,
    });

  const labEngine =
    deps.labEngine ||
    new LabEngine({
      agyClient,
      labStore,
      projectStore,
      boardStore,
      workspaceGit,
      webResearch,
      talentPool,
      departmentStore,
      knowledgeStore,
      broadcast: (ev, data) => hub.broadcast(ev, data),
      onLog: (lvl, src, txt) => hub.log(lvl, src, txt),
    });

  hub.workspaceGit = workspaceGit;
  hub.sessionEngine = labEngine;

  const collectActiveRuns = () => {
    const runs = typeof labEngine.listActiveRuns === 'function'
      ? labEngine.listActiveRuns()
      : (() => {
          const r = labEngine.getActiveRunStatus?.();
          return r?.running ? [{ ...r, active: true }] : [];
        })();
    return runs.filter((r) => !r?.abortRequested);
  };

  async function handleApi(req, res, urlObj) {
    const method = req.method || 'GET';
    const pathname = urlObj.pathname;

    if (method === 'GET' && pathname === '/api/providers') {
      sendJson(res, 200, { ok: true, ...(await agyClient.getProvidersCatalog()) });
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && pathname === '/api/health') {
      const cfg = loadConfig();
      let agyAvailable = false;
      let models = [];
      if (method === 'GET' && !deps.skipAgyModelsOnHealth) {
        const snap = agyClient.getCachedModels({ triggerRefresh: true });
        agyAvailable = snap.cached ? snap.agyAvailable : true;
        models = snap.models;
      } else {
        const snap = agyClient.getCachedModels?.({ triggerRefresh: false }) || null;
        agyAvailable = snap ? Boolean(snap.agyAvailable) : true;
        models = Array.isArray(snap?.models) && snap.models.length ? snap.models : [cfg.chairmanModel, cfg.teamModel];
      }
      const activeRuns = collectActiveRuns();
      sendJson(
        res,
        200,
        {
          ok: true,
          service: 'quorum',
          port: boundPort || cfg.port,
          embeddedMode: cfg.embeddedMode,
          selfDevReadOnly: Boolean(cfg.selfDevReadOnly),
          version: cfg.appVersion || 'embedded',
          canaryMode: false,
          chairmanModel: cfg.chairmanModel,
          teamModel: cfg.teamModel,
          defaultRepo: cfg.defaultRepo,
          defaultSiteUrl: cfg.defaultSiteUrl,
          agyAvailable,
          models,
          activeRuns,
          waitingApproval: false,
          activeRun: activeRuns[0] || labEngine.getActiveRunStatus(),
          telemetrySummary: hub.getTelemetrySummary(),
        },
        method === 'HEAD'
      );
      return;
    }

    if (method === 'GET' && pathname === '/api/system/resources') {
      const snapshot = await labEngine.resourceScheduler.getSnapshot({ force: true });
      sendJson(res, 200, { ok: true, ...snapshot });
      return;
    }

    if (method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, await hub.getStateSnapshot());
      return;
    }

    if (method === 'GET' && pathname === '/api/projects') {
      const projects = await workspaceGit.listLocalProjects();
      const rawCatalog = projectStore.listProjects().map((p) => projectStore.summarizeProject(p));
      const catalog = hub.enrichProjectsWithSessionCounts(rawCatalog);
      sendJson(res, 200, {
        ok: true,
        projects,
        catalog,
        ...projectStore.getProjectLayout(),
        workspaceRoots: hub.getEffectiveWorkspaceRoots(),
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/projects/sync') {
      const body = await readJsonBody(req);
      const list = Array.isArray(body?.projects) ? body.projects : [];
      const categories = Array.isArray(body?.categories) ? body.categories : undefined;
      const sectionOrder = Array.isArray(body?.sectionOrder) ? body.sectionOrder : undefined;
      const accordions = body?.accordions && typeof body.accordions === 'object' ? body.accordions : undefined;
      const favOrder = Array.isArray(body?.favOrder) ? body.favOrder : undefined;
      const syncRes = projectStore.syncEditorProjects(list, {
        ensureSelf: body?.ensureSelf !== false,
        categories,
        sectionOrder,
        accordions,
        favOrder,
      });
      const enrichedSyncRes = {
        ...syncRes,
        projects: hub.enrichProjectsWithSessionCounts(syncRes.projects),
      };
      hub.broadcast('projects_synced', enrichedSyncRes);
      sendJson(res, 200, { ok: true, ...enrichedSyncRes });
      return;
    }

    if (method === 'PUT' && pathname === '/api/settings/workspace-roots') {
      const body = await readJsonBody(req);
      const { workspaceRoots } = hub.updateWorkspaceRoots(body.workspaceRoots);
      const projects = await workspaceGit.listLocalProjects();
      sendJson(res, 200, { ok: true, workspaceRoots, projects });
      return;
    }

    if (method === 'POST' && pathname === '/api/projects/open') {
      const body = await readJsonBody(req);
      const opened = workspaceGit.openProject(body);
      const st = await hub.getStateSnapshot();
      st.openedProject = opened || null;
      sendJson(res, 200, st);
      return;
    }

    if (method === 'POST' && pathname === '/api/projects/create') {
      const body = await readJsonBody(req);
      const created = await workspaceGit.createProject(body);
      const st = await hub.getStateSnapshot();
      const createdProj = created?.project || created || null;
      sendJson(res, 201, { ...st, createdProject: createdProj, project: createdProj });
      return;
    }

    if (method === 'POST' && pathname === '/api/incubator/promote') {
      const body = await readJsonBody(req);
      const promoted = await workspaceGit.promoteIncubatorToProject(body);
      const st = await hub.getStateSnapshot();
      sendJson(res, 201, {
        ...st,
        project: promoted.project,
        repoPath: promoted.repoPath,
        copiedFiles: promoted.copiedFiles,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/incubator/adopt-session') {
      const body = await readJsonBody(req);
      const targetSessionId = body?.sessionId || body?.labId;
      const adoptMode = body?.mode === 'clone' ? 'clone' : 'move';
      const adopted = await labEngine.adoptLabToIncubator(targetSessionId, {
        mode: adoptMode,
        title: body?.title,
      });
      const sessionsList = labEngine.listLabs();
      sendJson(res, adoptMode === 'clone' ? 201 : 200, {
        ok: true,
        session: adopted.lab,
        lab: adopted.lab,
        sandboxDir: adopted.sandboxDir,
        adoptedFrom: adopted.adoptedFrom,
        sessions: sessionsList,
        labs: sessionsList,
      });
      return;
    }

    // Project Files Explorer & Viewer API
    if (pathname.startsWith('/api/files/')) {
      const resolveFilesTargetProject = (body = null) => {
        const reqPid = String(urlObj.searchParams.get('projectId') || body?.projectId || '').trim();
        const target = reqPid ? projectStore.getProject(reqPid) : projectStore.getActiveProject();
        if (!target?.repoPath) {
          throw makeError('Сначала выберите или откройте проект', 400);
        }
        return { targetProj: target, quorumStorageDir: resolveProjectStorageDir(target.id, hub._storageCfg()) };
      };
      const assertSelfDevWritable = (targetProj, relPath, quorumStorageDir, actionLabel, { allowRoot = false } = {}) => {
        if (!isSelfRepoProject(targetProj) || !loadConfig().selfDevReadOnly) return;
        const resolved = resolveSafeProjectPath(targetProj.repoPath, relPath, {
          allowRoot,
          mustExist: false,
          blockGit: true,
          quorumStorageDir,
        });
        if (!resolved.isQuorumVirtual) {
          throw makeError(`В установленной версии Quorum ${actionLabel} исходников саморазвития отключено (только чтение)`, 403);
        }
      };

      if (method === 'GET' && pathname === '/api/files/tree') {
        const { targetProj, quorumStorageDir } = resolveFilesTargetProject();
        const relPath = urlObj.searchParams.get('path') || '';
        const depth = parseBoundedDepth(urlObj.searchParams.get('depth'), 4, 1, 6);
        if (!relPath) {
          const projLabs = labStore.listFullLabs({ projectId: targetProj.id });
          await syncAllProjectQuorumData(targetProj, projLabs, hub._storageCfg()).catch(() => {});
        }
        const resTree = await listProjectTree(targetProj.repoPath, { relPath, maxDepth: depth, quorumStorageDir });
        sendJson(res, 200, {
          ok: true,
          projectId: targetProj.id,
          projectName: targetProj.name,
          isSelf: Boolean(targetProj.isSelf),
          ...resTree,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/files/read') {
        const { targetProj, quorumStorageDir } = resolveFilesTargetProject();
        const relPath = urlObj.searchParams.get('path') || '';
        const data = await readProjectFile(targetProj.repoPath, relPath, { quorumStorageDir });
        sendJson(res, 200, { ok: true, projectId: targetProj.id, ...data });
        return;
      }

      if (method === 'GET' && pathname === '/api/files/raw') {
        const { targetProj, quorumStorageDir } = resolveFilesTargetProject();
        const relPath = urlObj.searchParams.get('path') || '';
        const { absPath } = resolveSafeProjectPath(targetProj.repoPath, relPath, {
          allowRoot: false,
          mustExist: true,
          blockGit: true,
          quorumStorageDir,
        });
        const st = await fs.stat(absPath);
        if (!st.isFile()) throw makeError('Указанный путь не является файлом', 400);
        const download = urlObj.searchParams.get('download') === '1';
        const ext = path.extname(absPath).toLowerCase();
        const headers = {
          'Content-Type': getRawFileMime(absPath),
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        };
        if (ext === '.html' || ext === '.htm' || ext === '.svg') {
          headers['Content-Security-Policy'] = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";
        }
        if (download) {
          headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(absPath))}`;
        }
        streamFileResponse(req, res, absPath, st, headers);
        return;
      }

      if (method === 'PUT' && pathname === '/api/files/write') {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        const { targetProj, quorumStorageDir } = resolveFilesTargetProject(body);
        assertSelfDevWritable(targetProj, body.path || '', quorumStorageDir, 'редактирование');
        sendJson(res, 200, await writeProjectFile(targetProj.repoPath, body.path, body.content, { quorumStorageDir }));
        return;
      }

      if (method === 'POST' && pathname === '/api/files/mkdir') {
        const body = await readJsonBody(req);
        const { targetProj, quorumStorageDir } = resolveFilesTargetProject(body);
        assertSelfDevWritable(targetProj, body.path || '', quorumStorageDir, 'создание папок в');
        sendJson(res, 201, await createProjectDir(targetProj.repoPath, body.path, { quorumStorageDir }));
        return;
      }

      if (method === 'POST' && pathname === '/api/files/move') {
        const body = await readJsonBody(req);
        const { targetProj, quorumStorageDir } = resolveFilesTargetProject(body);
        assertSelfDevWritable(targetProj, body.from || '', quorumStorageDir, 'перемещение');
        assertSelfDevWritable(targetProj, body.to || '', quorumStorageDir, 'перемещение');
        sendJson(res, 200, await moveProjectEntry(targetProj.repoPath, body.from, body.to, { quorumStorageDir }));
        return;
      }

      if (method === 'DELETE' && pathname === '/api/files/delete') {
        const { targetProj, quorumStorageDir } = resolveFilesTargetProject();
        const relPath = urlObj.searchParams.get('path') || '';
        assertSelfDevWritable(targetProj, relPath, quorumStorageDir, 'удаление');
        sendJson(res, 200, await deleteProjectEntry(targetProj.repoPath, relPath, { quorumStorageDir }));
        return;
      }

      if (method === 'POST' && pathname === '/api/files/upload') {
        const body = await readJsonBody(req, 26 * 1024 * 1024);
        const { targetProj, quorumStorageDir } = resolveFilesTargetProject(body);
        assertSelfDevWritable(targetProj, body.dir || '', quorumStorageDir, 'загрузка в', { allowRoot: true });
        sendJson(res, 201, await uploadProjectFiles(targetProj.repoPath, body.dir || '', body.files || [], { quorumStorageDir }));
        return;
      }

      if (method === 'POST' && pathname === '/api/files/open-explorer') {
        const body = await readJsonBody(req);
        const { targetProj, quorumStorageDir } = resolveFilesTargetProject(body);
        sendJson(res, 200, await openInSystemExplorer(targetProj.repoPath, body.path || '', { quorumStorageDir }));
        return;
      }
    }

    const projMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (projMatch) {
      const pid = decodePathParam(projMatch[1]);
      if (method === 'GET') {
        const proj = projectStore.getProject(pid);
        const sessions = labEngine.listLabs({ projectId: pid });
        const boardCards = boardStore.listCards(proj);
        let memory = null;
        try {
          const knRes = await hub.getProjectKnowledge(pid);
          memory = knRes?.knowledge || null;
        } catch {
          // non-fatal
        }
        sendJson(res, 200, { ok: true, project: projectStore.summarizeProject(proj), sessions, boardCards, memory });
        return;
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        sendJson(res, 200, hub.updateProject(pid, body));
        return;
      }
    }

    const projSessionsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/sessions$/);
    if (method === 'POST' && projSessionsMatch) {
      const body = await readJsonBody(req);
      const session = await labEngine.createLab({ ...body, projectId: decodePathParam(projSessionsMatch[1]) });
      sendJson(res, 201, { ok: true, session, lab: session, sessions: labEngine.listLabs() });
      return;
    }

    // Unified Sessions v3 API (/api/sessions*)
    if (method === 'GET' && pathname === '/api/sessions') {
      const projectId = urlObj.searchParams.get('projectId') || '';
      const contextMode = urlObj.searchParams.get('contextMode') || '';
      const runType = urlObj.searchParams.get('runType') || '';
      const sessions = labEngine.listLabs({ projectId, contextMode, runType });
      sendJson(res, 200, { ok: true, sessions, activeRun: labEngine.getActiveRunStatus() });
      return;
    }

    if (method === 'POST' && pathname === '/api/sessions') {
      const body = await readJsonBody(req);
      const session = await labEngine.createLab(body);
      sendJson(res, 201, { ok: true, session, lab: session, sessions: labEngine.listLabs() });
      return;
    }

    const sessSelectMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/select$/);
    if (method === 'POST' && sessSelectMatch) {
      const sid = decodePathParam(sessSelectMatch[1]);
      const lab = labEngine.getLab(sid);
      if (lab.projectId && projectStore.state?.projects?.[lab.projectId]) {
        projectStore.setActiveProject?.(lab.projectId);
      }
      sendJson(res, 200, { ok: true, projectId: lab.projectId || '', session: lab });
      return;
    }

    const sessFilesMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/files$/);
    if (method === 'GET' && sessFilesMatch) {
      const sid = decodePathParam(sessFilesMatch[1]);
      const session = labEngine.getLab(sid);
      if (!session.worktreePath || !fsSync.existsSync(session.worktreePath)) {
        sendJson(res, 200, { ok: true, worktreePath: session.worktreePath || '', tree: [], files: [] });
        return;
      }
      const relPath = urlObj.searchParams.get('path') || '';
      const maxDepth = parseBoundedDepth(urlObj.searchParams.get('depth'), 4, 1, 8);
      const treeRes = await listProjectTree(session.worktreePath, { relPath, maxDepth, showHidden: false });
      const flatFiles = [];
      const walkItems = (nodes = []) => {
        for (const item of nodes) {
          if (flatFiles.length >= 400) break;
          if (item.type === 'file') flatFiles.push(item.path);
          else if (Array.isArray(item.children)) walkItems(item.children);
        }
      };
      walkItems(treeRes.tree || []);
      sendJson(res, 200, { ok: true, worktreePath: session.worktreePath, tree: treeRes.tree || [], files: flatFiles });
      return;
    }

    const sessFileMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/file$/);
    if (method === 'GET' && sessFileMatch) {
      const sid = decodePathParam(sessFileMatch[1]);
      const relPath = urlObj.searchParams.get('path') || '';
      const file = await labEngine.readLabFile(sid, relPath);
      sendJson(res, 200, { ok: true, ...file, file });
      return;
    }

    const sessNodeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/nodes\/([^/]+)$/);
    if (method === 'PATCH' && sessNodeMatch) {
      const body = await readJsonBody(req);
      const resNode = labEngine.updateNode(decodePathParam(sessNodeMatch[1]), decodePathParam(sessNodeMatch[2]), body);
      sendJson(res, 200, { ok: true, ...resNode });
      return;
    }

    const sessActionV3Match = pathname.match(
      /^\/api\/sessions\/([^/]+)\/(run|pause|stop|directive|conclude|nodes|crossover|export|memory)$/
    );
    if (sessActionV3Match) {
      const sid = decodePathParam(sessActionV3Match[1]);
      const action = sessActionV3Match[2];
      const body = method === 'POST' || method === 'PATCH' ? await readJsonBody(req) : {};
      if (method === 'POST' && action === 'run') {
        sendJson(res, 202, await labEngine.startCycles(sid, body));
        return;
      }
      if (method === 'POST' && action === 'pause') {
        sendJson(res, 200, labEngine.pauseLab(sid, { mode: body.mode === 'hard' ? 'hard' : 'soft' }));
        return;
      }
      if (method === 'POST' && action === 'stop') {
        sendJson(res, 200, labEngine.stopLab(sid));
        return;
      }
      if (method === 'POST' && action === 'directive') {
        const text = String(body.text ?? body.directive ?? '').trim();
        if (!text) throw makeError('Текст директивы не может быть пустым', 400);
        const updated = labStore.appendDirective(sid, text);
        const lastEntry = updated.feed?.[updated.feed.length - 1] || null;
        if (lastEntry) hub.broadcast('lab_feed', { labId: sid, entry: lastEntry });
        hub.broadcast('lab_updated', { lab: updated, labs: labEngine.listLabs() });
        sendJson(res, 200, { ok: true, session: updated, lab: updated });
        return;
      }
      if (method === 'POST' && action === 'conclude') {
        const lab = await labEngine.concludeLab(sid);
        sendJson(res, 200, { ok: true, session: lab, lab, sessions: labEngine.listLabs() });
        return;
      }
      if (method === 'POST' && action === 'nodes') {
        sendJson(res, 201, { ok: true, ...labEngine.addManualNode(sid, body) });
        return;
      }
      if (method === 'POST' && action === 'crossover') {
        const parentIdA = body.parentIdA || (Array.isArray(body.parentIds) ? body.parentIds[0] : '');
        const parentIdB = body.parentIdB || (Array.isArray(body.parentIds) ? body.parentIds[1] : '');
        const resCross = labEngine.createCrossoverNode(sid, parentIdA, parentIdB, {
          title: body.title,
          hypothesis: body.hypothesis,
          pinnedByUser: body.pinnedByUser !== false,
        });
        sendJson(res, 201, { ok: true, ...resCross, sessions: labEngine.listLabs() });
        return;
      }
      if (method === 'PATCH' && action === 'memory') {
        sendJson(res, 200, labEngine.updateLabMemory(sid, body));
        return;
      }
      if (method === 'POST' && action === 'export') {
        const target = String(body.target || '').trim();
        if (target === 'board') {
          sendJson(res, 201, { ok: true, target, item: labEngine.exportToBoard(sid) });
          return;
        }
        if (target === 'docs') {
          sendJson(res, 200, await labEngine.exportToDocs(sid));
          return;
        }
        if (target === 'adr') {
          if (body.writeToRepo && loadConfig().selfDevReadOnly) {
            const sess = labEngine.getLab(sid);
            const targetProj = sess?.projectId ? projectStore.getProject(sess.projectId) : projectStore.getActiveProject();
            if (sess?.contextMode === 'self' || isSelfRepoProject(targetProj)) {
              throw makeError('В установленной версии Quorum запись ADR в репозиторий саморазвития отключена (только чтение)', 403);
            }
          }
          sendJson(
            res,
            201,
            await labEngine.exportToAdr(sid, {
              nodeId: body.nodeId || '',
              allWinners: Boolean(body.allWinners),
              nodeIds: Array.isArray(body.nodeIds) ? body.nodeIds : [],
              writeToRepo: Boolean(body.writeToRepo),
            })
          );
          return;
        }
        if (target === 'memory') {
          const sess = labEngine.getLab(sid);
          const proj = sess.projectId ? projectStore.getProject(sess.projectId) : projectStore.getActiveProject();
          if (!proj) throw makeError('Проект сессии не найден', 404);
          const nodeIds =
            Array.isArray(body.nodeIds) && body.nodeIds.length
              ? body.nodeIds
              : body.nodeId
                ? [body.nodeId]
                : [];
          const prom = await knowledgeStore.promoteFromSession(
            { id: proj.id, path: proj.repoPath, name: proj.name },
            sess,
            { nodeIds, cfg: hub._storageCfg() }
          );
          if (prom?.knowledge) hub.broadcast('knowledge_updated', { projectId: proj.id, knowledge: prom.knowledge });
          sendJson(res, 200, { ok: true, target, ...(prom || {}) });
          return;
        }
        if (target === 'followup' || target === 'swarm') {
          sendJson(
            res,
            200,
            await labEngine.exportToSwarm(sid, body.nodeId || '', {
              allWinners: Boolean(body.allWinners),
              nodeIds: Array.isArray(body.nodeIds) ? body.nodeIds : [],
            })
          );
          return;
        }
        throw makeError('Некорректный target экспорта (ожидается board | memory | docs | adr | followup)', 400);
      }
    }

    const sessMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessMatch) {
      const sid = decodePathParam(sessMatch[1]);
      if (method === 'GET') {
        const session = labEngine.getLab(sid);
        sendJson(res, 200, { ok: true, projectId: session.projectId || '', session, lab: session, activeRun: labEngine.getActiveRunStatus(sid) });
        return;
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = labEngine.updateLabConfig(sid, body);
        sendJson(res, 200, { ok: true, session: updated, lab: updated, sessions: labEngine.listLabs(), labs: labEngine.listLabs() });
        return;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, await labEngine.deleteLab(sid));
        return;
      }
    }

    // Talent Pool API
    if (method === 'GET' && pathname === '/api/talent') {
      sendJson(res, 200, { ok: true, talent: await hub.getTalentState() });
      return;
    }
    if (method === 'PATCH' && pathname === '/api/talent/settings') {
      sendJson(res, 200, await hub.updateTalentSettings(await readJsonBody(req)));
      return;
    }
    if (method === 'POST' && pathname === '/api/talent/hire') {
      sendJson(res, 201, await hub.hireTalent(await readJsonBody(req)));
      return;
    }
    if (method === 'POST' && pathname === '/api/talent/preset') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await hub.applyTalentPreset(body.presetId));
      return;
    }
    if (method === 'GET' && pathname === '/api/talent/export') {
      sendJson(res, 200, await hub.exportTalent());
      return;
    }
    if (method === 'POST' && pathname === '/api/talent/import') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await hub.importTalent(body.snapshot || body));
      return;
    }
    const talentPatchMatch = pathname.match(/^\/api\/talent\/([^/]+)$/);
    if (method === 'PATCH' && talentPatchMatch) {
      const empId = decodePathParam(talentPatchMatch[1]);
      if (empId !== 'settings') {
        sendJson(res, 200, await hub.updateTalentEmployee(empId, await readJsonBody(req)));
        return;
      }
    }
    const proposalDecideMatch = pathname.match(/^\/api\/talent\/proposals\/([^/]+)\/decide$/);
    if (method === 'POST' && proposalDecideMatch) {
      const body = await readJsonBody(req);
      sendJson(res, 200, await hub.decideHireProposal(decodePathParam(proposalDecideMatch[1]), body.decision));
      return;
    }
    const talentFinalizeMatch = pathname.match(/^\/api\/talent\/([^/]+)\/finalize$/);
    if (method === 'POST' && talentFinalizeMatch) {
      const body = await readJsonBody(req);
      sendJson(res, 200, await hub.finalizeTempTalent(decodePathParam(talentFinalizeMatch[1]), body.action || 'keep'));
      return;
    }
    const talentRetireMatch = pathname.match(/^\/api\/talent\/([^/]+)\/retire$/);
    if (method === 'POST' && talentRetireMatch) {
      const body = await readJsonBody(req);
      sendJson(res, 200, await hub.retireTalent(decodePathParam(talentRetireMatch[1]), body.reason));
      return;
    }

    // Departments API
    if (pathname === '/api/departments') {
      if (method === 'GET') {
        sendJson(res, 200, await hub.getDepartmentState());
        return;
      }
      if (method === 'POST') {
        sendJson(res, 201, await hub.createDepartment(await readJsonBody(req)));
        return;
      }
    }
    const deptCloneMatch = pathname.match(/^\/api\/departments\/([^/]+)\/clone$/);
    if (method === 'POST' && deptCloneMatch) {
      sendJson(res, 201, await hub.cloneDepartment(decodePathParam(deptCloneMatch[1]), await readJsonBody(req)));
      return;
    }
    const deptHireMatch = pathname.match(/^\/api\/departments\/([^/]+)\/members\/hire$/);
    if (method === 'POST' && deptHireMatch) {
      sendJson(res, 201, await hub.hireDepartmentMember(decodePathParam(deptHireMatch[1]), await readJsonBody(req)));
      return;
    }
    const deptItemMatch = pathname.match(/^\/api\/departments\/([^/]+)$/);
    if (deptItemMatch) {
      const did = decodePathParam(deptItemMatch[1]);
      if (method === 'GET') {
        await hub.getDepartmentState();
        const dept = departmentStore.getDepartment(did);
        if (!dept) throw makeError(`Отдел "${did}" не найден`, 404);
        sendJson(res, 200, { ok: true, department: dept });
        return;
      }
      if (method === 'PATCH') {
        sendJson(res, 200, await hub.updateDepartment(did, await readJsonBody(req)));
        return;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, await hub.deleteDepartment(did));
        return;
      }
    }

    // Board v2 API (/api/projects/:id/board*)
    const projBoardMatch = pathname.match(/^\/api\/projects\/([^/]+)\/board$/);
    if (projBoardMatch) {
      const pid = decodePathParam(projBoardMatch[1]);
      const proj = projectStore.getProject(pid);
      if (method === 'GET') {
        const column = urlObj.searchParams.get('column') || '';
        sendJson(res, 200, { ok: true, projectId: proj.id, cards: boardStore.listCards(proj, { column }) });
        return;
      }
      if (method === 'POST') {
        const card = boardStore.addCard(proj, await readJsonBody(req));
        const cards = boardStore.listCards(proj);
        hub.broadcast('board_updated', { projectId: proj.id, cards });
        sendJson(res, 201, { ok: true, card, cards });
        return;
      }
    }
    const projBoardCardActionMatch = pathname.match(/^\/api\/projects\/([^/]+)\/board\/([^/]+)\/(launch|accept|reject)$/);
    if (method === 'POST' && projBoardCardActionMatch) {
      const pid = decodePathParam(projBoardCardActionMatch[1]);
      const cardId = decodePathParam(projBoardCardActionMatch[2]);
      const action = projBoardCardActionMatch[3];
      const body = await readJsonBody(req);
      if (action === 'launch') {
        sendJson(res, 201, { ok: true, ...(await labEngine.launchSessionFromBoardCard(pid, cardId, body)) });
        return;
      }
      if (action === 'accept') {
        sendJson(res, 200, await labEngine.acceptBoardCard(pid, cardId, { note: String(body.note || '') }));
        return;
      }
      if (action === 'reject') {
        sendJson(res, 200, await labEngine.rejectBoardCard(pid, cardId, { reason: String(body.reason || '') }));
        return;
      }
    }
    const projBoardCardMatch = pathname.match(/^\/api\/projects\/([^/]+)\/board\/([^/]+)$/);
    if (projBoardCardMatch) {
      const pid = decodePathParam(projBoardCardMatch[1]);
      const cardId = decodePathParam(projBoardCardMatch[2]);
      const proj = projectStore.getProject(pid);
      if (method === 'PATCH') {
        const card = boardStore.updateCard(proj, cardId, await readJsonBody(req));
        const cards = boardStore.listCards(proj);
        hub.broadcast('board_updated', { projectId: proj.id, cards });
        sendJson(res, 200, { ok: true, card, cards });
        return;
      }
      if (method === 'DELETE') {
        boardStore.deleteCard(proj, cardId);
        const cards = boardStore.listCards(proj);
        hub.broadcast('board_updated', { projectId: proj.id, cards });
        sendJson(res, 200, { ok: true, deletedId: cardId, cards });
        return;
      }
    }

    // Memory v2 API (/api/projects/:id/memory*)
    const projMemMatch = pathname.match(/^\/api\/projects\/([^/]+)\/memory$/);
    if (method === 'GET' && projMemMatch) {
      const knRes = await hub.getProjectKnowledge(decodePathParam(projMemMatch[1]));
      sendJson(res, 200, { ...knRes, memory: knRes.knowledge });
      return;
    }
    const projMemRescanMatch = pathname.match(/^\/api\/projects\/([^/]+)\/memory\/rescan$/);
    if (method === 'POST' && projMemRescanMatch) {
      const resScan = await hub.rescanProjectKnowledge(decodePathParam(projMemRescanMatch[1]));
      sendJson(res, 200, { ...resScan, memory: resScan.knowledge });
      return;
    }
    const projMemPatchMatch = pathname.match(/^\/api\/projects\/([^/]+)\/memory\/patch$/);
    if (method === 'POST' && projMemPatchMatch) {
      const body = await readJsonBody(req);
      const resPatch = await hub.patchProjectKnowledge(decodePathParam(projMemPatchMatch[1]), body, body.updatedBy || 'user');
      sendJson(res, 200, { ...resPatch, memory: resPatch.knowledge });
      return;
    }
    const projMemSyncAgentsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/memory\/sync-agents$/);
    if (method === 'POST' && projMemSyncAgentsMatch) {
      const pid = decodePathParam(projMemSyncAgentsMatch[1]);
      const p = projectStore.getProject(pid);
      if (isSelfRepoProject(p) && loadConfig().selfDevReadOnly) {
        throw makeError('В установленной версии Quorum запись AGENTS.md в саморазвитии отключена (только чтение)', 403);
      }
      sendJson(res, 200, await hub.syncProjectAgentsMd(pid));
      return;
    }
    const projMemPromoteMatch = pathname.match(/^\/api\/projects\/([^/]+)\/memory\/promote-from-session$/);
    if (method === 'POST' && projMemPromoteMatch) {
      const proj = projectStore.getProject(decodePathParam(projMemPromoteMatch[1]));
      const body = await readJsonBody(req);
      const sessionId = String(body?.sessionId || body?.labId || '').trim();
      if (!sessionId) throw makeError('Не указан sessionId', 400);
      const sess = labEngine.getLab(sessionId);
      if (sess.projectId && sess.projectId !== proj.id) {
        throw makeError(`Сессия «${sessionId}» не принадлежит проекту «${proj.id}»`, 403);
      }
      const resPromote = await knowledgeStore.promoteFromSession(
        { id: proj.id, name: proj.name, path: proj.repoPath },
        sess,
        { nodeIds: Array.isArray(body?.nodeIds) ? body.nodeIds : [], cfg: hub._storageCfg() }
      );
      if (resPromote?.knowledge) hub.broadcast('knowledge_updated', { projectId: proj.id, knowledge: resPromote.knowledge });
      sendJson(res, 200, { ok: true, ...(resPromote || {}), memory: resPromote?.knowledge || null });
      return;
    }

    // Worktrees & Backups
    const projWorktreesMatch = pathname.match(/^\/api\/projects\/([^/]+)\/worktrees$/);
    if (method === 'GET' && projWorktreesMatch) {
      sendJson(res, 200, await workspaceGit.listProjectWorktrees(decodePathParam(projWorktreesMatch[1])));
      return;
    }
    const projWorktreesPruneMatch = pathname.match(/^\/api\/projects\/([^/]+)\/worktrees\/prune$/);
    if (method === 'POST' && projWorktreesPruneMatch) {
      const body = await readJsonBody(req);
      sendJson(res, 200, await workspaceGit.pruneProjectWorktree(decodePathParam(projWorktreesPruneMatch[1]), body.worktreePath));
      return;
    }
    if (method === 'GET' && pathname === '/api/backups') {
      sendJson(res, 200, await hub.listBackups());
      return;
    }
    if (method === 'POST' && pathname === '/api/backups') {
      const body = await readJsonBody(req);
      sendJson(res, 201, await hub.createBackup(body.label || 'manual'));
      return;
    }
    const backupRestoreMatch = pathname.match(/^\/api\/backups\/([^/]+)\/restore$/);
    if (method === 'POST' && backupRestoreMatch) {
      sendJson(res, 200, await hub.restoreBackup(decodePathParam(backupRestoreMatch[1])));
      return;
    }

    if (method === 'POST' && pathname === '/api/abort') {
      const body = await readJsonBody(req);
      const targetRunId = String(body?.runId || body?.sessionId || body?.labId || '').trim();
      const targetProjectId = String(body?.projectId || '').trim();
      const abortAll = body?.all === true || (!targetRunId && !targetProjectId);
      const lab = labEngine.abortActiveRun(
        targetRunId
          ? { runId: targetRunId, labId: body?.labId }
          : { all: abortAll, projectId: targetProjectId }
      );
      sendJson(res, 200, { ok: true, aborted: Boolean(lab.aborted), labId: lab.labId || null, activeRuns: collectActiveRuns() });
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      req.socket?.setTimeout?.(0);
      let closed = false;
      let unsubscribe = () => {};
      let keepAlive = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (keepAlive) clearInterval(keepAlive);
        sseClients.delete(res);
        unsubscribe();
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);

      const initState = await hub.getStateSnapshot();
      if (closed || req.destroyed || res.destroyed || res.writableEnded) {
        cleanup();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.flushHeaders?.();
      sseClients.add(res);
      writeSse(res, 'init', initState);

      unsubscribe = hub.subscribe((ev, data) => {
        if (ev === 'stage_change' || ev === 'lab_progress') {
          writeSse(res, ev, { ...(data && typeof data === 'object' ? data : {}), activeRuns: collectActiveRuns() });
          return;
        }
        writeSse(res, ev, data);
      });
      keepAlive = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) {
          cleanup();
          return;
        }
        const ok = writeSse(res, 'ping', {});
        if (!ok) cleanup();
      }, ssePingIntervalMs);
      keepAlive.unref?.();
      return;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  async function handleStatic(req, res, urlObj) {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }
    if (urlObj.pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
      res.end();
      return;
    }
    let reqPath = path.posix.normalize(urlObj.pathname === '/' ? '/index.html' : urlObj.pathname);
    if (reqPath.includes('..')) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    const filePath = path.join(PUBLIC_DIR, reqPath.replace(/^\/+/, ''));
    if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    try {
      const realPath = assertPathInside(filePath, PUBLIC_DIR, { allowEqual: false, mustExist: true });
      const st = await fs.stat(realPath);
      if (!st.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(realPath).toLowerCase();
      streamFileResponse(req, res, realPath, st, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; object-src 'none'",
        'X-Content-Type-Options': 'nosniff',
      });
    } catch (err) {
      const status = err?.statusCode === 403 ? 403 : 404;
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(status === 403 ? 'Forbidden' : 'Not Found');
    }
  }

  async function handlePreview(req, res, urlObj) {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }
    const match = urlObj.pathname.match(/^\/preview\/([^/]+)(\/.*)?$/);
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    let projectId;
    try {
      projectId = decodePathParam(match[1]);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    if (!match[2]) {
      res.writeHead(302, { Location: `/preview/${encodeURIComponent(projectId)}/${urlObj.search || ''}` });
      res.end();
      return;
    }
    let project;
    try {
      project = projectStore.getProject(projectId);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Project not found');
      return;
    }

    const cfg = hub._storageCfg();
    const sessionIdParam = String(urlObj.searchParams.get('sessionId') || '').trim();
    const unifiedSess = sessionIdParam ? labStore.state?.labs?.[sessionIdParam] : null;
    const isSessOwned = Boolean(
      unifiedSess &&
        (unifiedSess.projectId === project.id ||
          (unifiedSess.contextMode === 'incubator' && project.isIncubator) ||
          (unifiedSess.contextMode === 'self' && project.isSelf))
    );
    const repoSlug = computeRepoWorktreeSlug(project.repoPath);
    const branchSlug = sanitizeBranchName(project.branchName, project.name).replace(/[^a-zA-Z0-9_-]+/g, '-');
    const defaultWt = path.join(cfg.worktreesDir, repoSlug, branchSlug);
    const worktreePath = isSessOwned && unifiedSess?.worktreePath ? unifiedSess.worktreePath : fsSync.existsSync(defaultWt) ? defaultWt : '';
    const sourceParam = urlObj.searchParams.get('src') || (isSessOwned ? 'worktree' : 'auto');

    const { rootDir, hasIndex } = resolveProjectPreviewRoot(project, worktreePath, sourceParam);
    const subPath = match[2].replace(/^\/+/, '') || 'index.html';
    const filePath = resolvePreviewFilePath(rootDir, subPath);
    if (!filePath) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    if (!hasIndex && subPath === 'index.html') {
      const safeName = escapeHtml(project.name);
      const placeholderHtml = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${safeName} — Quorum Preview</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:linear-gradient(135deg,#f8fafc,#eef2ff);font-family:system-ui,sans-serif;color:#1e293b}.card{max-width:460px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px;box-shadow:0 10px 30px rgba(15,23,42,.06);text-align:center}h1{margin:0 0 8px;font-size:18px}p{margin:0;color:#64748b;font-size:14px;line-height:1.5}code{background:#f1f5f9;padding:2px 6px;border-radius:6px;font-size:12px}</style></head><body><div class="card"><h1>📁 ${safeName}</h1><p>Проект готов. Как только в рабочей ветке сессии появится <code>index.html</code>, живой превью-сайт откроется здесь.</p></div></body></html>`;
      const buf = Buffer.from(placeholderHtml, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': PREVIEW_CSP,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : buf);
      return;
    }

    try {
      let realFinal = assertPathInside(filePath, rootDir, { allowEqual: false, mustExist: true });
      let st = await fs.stat(realFinal);
      if (st.isDirectory()) {
        if (!urlObj.pathname.endsWith('/')) {
          res.writeHead(302, { Location: `${urlObj.pathname}/${urlObj.search || ''}` });
          res.end();
          return;
        }
        realFinal = assertPathInside(path.join(realFinal, 'index.html'), rootDir, { allowEqual: false, mustExist: true });
        st = await fs.stat(realFinal);
      }
      if (!st.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(realFinal).toLowerCase();
      streamFileResponse(req, res, realFinal, st, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': PREVIEW_CSP,
        'X-Content-Type-Options': 'nosniff',
      });
    } catch (err) {
      const status = err?.statusCode === 403 ? 403 : 404;
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(status === 403 ? 'Forbidden' : 'Not Found');
    }
  }

  function requestHandler(req, res) {
    const cfg = loadConfig();
    const sec = validateCsrfAndHost(req);
    if (!sec.ok) {
      sendJson(res, sec.status, { error: sec.error });
      return;
    }
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host || `${cfg.host}:${cfg.port || 80}`}`);
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' });
      return;
    }
    if (cfg.authToken) {
      if (!isAuthorizedRequest(req, urlObj, cfg.authToken)) {
        sendJson(res, 401, { error: 'Unauthorized: invalid Quorum token' });
        return;
      }
      if (req.method === 'GET' && safeTokenEqual(urlObj.searchParams.get('token'), cfg.authToken)) {
        const cleanParams = new URLSearchParams(urlObj.searchParams);
        cleanParams.delete('token');
        const qs = cleanParams.toString();
        res.writeHead(302, {
          'Set-Cookie': `quorum_auth=${encodeURIComponent(cfg.authToken)}; HttpOnly; SameSite=Lax; Path=/`,
          Location: `${urlObj.pathname || '/'}${qs ? `?${qs}` : ''}`,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
    }
    if (urlObj.pathname.startsWith('/api/')) {
      handleApi(req, res, urlObj).catch((err) => {
        const status = err.statusCode || 500;
        if (!res.headersSent) sendJson(res, status, { error: err.message || 'Internal server error' });
        else res.end();
      });
      return;
    }
    if (urlObj.pathname.startsWith('/preview/')) {
      handlePreview(req, res, urlObj).catch(() => {
        if (!res.headersSent) { res.writeHead(500); res.end('Preview error'); }
      });
      return;
    }
    handleStatic(req, res, urlObj).catch(() => {
      if (!res.headersSent) { res.writeHead(500); res.end('Internal server error'); }
    });
  }

  return {
    requestHandler,
    agyClient,
    hub,
    projectStore,
    store: projectStore,
    boardStore,
    workspaceGit,
    departmentStore,
    talentPool,
    knowledgeStore,
    labStore,
    labEngine,
    webResearch,
    setBoundPort: (p) => { boundPort = p; },
    closeSseClients: () => {
      for (const client of sseClients) {
        try { client.end(); } catch { /* ignore */ }
      }
      sseClients.clear();
    },
  };
}

export function startServer() {
  const cfg = loadConfig();
  const app = createQuorumApp();
  const serverV4 = http.createServer(app.requestHandler);
  serverV4.headersTimeout = 15000;
  serverV4.keepAliveTimeout = 65000;
  let serverV6 = null;

  const rawPref = Number(process.env.QUORUM_PREFERRED_PORT || 0);
  const preferredPort =
    cfg.port === 0 && Number.isInteger(rawPref) && rawPref >= 1024 && rawPref <= 65535 ? rawPref : 0;
  let tryingPreferred = preferredPort > 0;

  const onListening = () => {
    const addr = serverV4.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : cfg.port;
    app.setBoundPort(actualPort);
    console.log(`[quorum] Listening on http://${cfg.host}:${actualPort} (http://quorum.localhost:${actualPort})`);
    console.log(`[quorum] READY_JSON ${JSON.stringify({ port: actualPort, host: cfg.host })}`);

    if (!cfg.disableIpv6 && (cfg.host === '127.0.0.1' || cfg.host === 'localhost')) {
      serverV6 = http.createServer(app.requestHandler);
      serverV6.headersTimeout = 15000;
      serverV6.keepAliveTimeout = 65000;
      serverV6.on('error', (err) => {
        if (err.code !== 'EADDRINUSE' && err.code !== 'EAFNOSUPPORT' && err.code !== 'EADDRNOTAVAIL') {
          console.warn('[quorum] IPv6 listener warning:', err.message);
        }
      });
      serverV6.listen(actualPort, '::1', () => {
        console.log(`[quorum] IPv6 loopback ready on http://[::1]:${actualPort}`);
      });
    }
  };

  serverV4.once('listening', onListening);

  serverV4.on('error', (err) => {
    if (tryingPreferred && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
      console.warn(`[quorum] Preferred port ${preferredPort} unavailable (${err.code}), falling back to ephemeral port`);
      tryingPreferred = false;
      serverV4.listen(0, cfg.host);
      return;
    }
    console.error(`[quorum] HTTP server error (${cfg.host}:${cfg.port}):`, err.message);
    if (err.code === 'EADDRINUSE' || err.code === 'EACCES') process.exit(1);
  });

  serverV4.listen(tryingPreferred ? preferredPort : cfg.port, cfg.host);

  const disposePgHook = installSidecarShutdownHook({ activePgids: activeProcessGroups });
  const onUnhandledRejection = (reason) => {
    const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
    console.error('[quorum] Unhandled promise rejection (kept alive):', msg);
  };
  process.on('unhandledRejection', onUnhandledRejection);
  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off('unhandledRejection', onUnhandledRejection);
    console.log(`[quorum] Received ${sig}, shutting down gracefully...`);
    const forceExit = setTimeout(() => process.exit(0), 5000);
    forceExit.unref?.();
    try {
      app.closeSseClients();
      app.labEngine?.abortActiveRun?.({ all: true });
      app.agyClient?.abortAll?.();
      for (const pid of [...activeProcessGroups]) {
        try { process.kill(process.platform !== 'win32' ? -pid : pid, 'SIGKILL'); } catch { /* ignore */ }
        activeProcessGroups.delete(pid);
      }
      disposePgHook();
      await new Promise((r) => setTimeout(r, 150));
      app.projectStore?.flush?.();
      app.departmentStore?.flush?.();
      app.labStore?.flush?.();
      await Promise.all([
        new Promise((r) => serverV4.close(() => r())),
        serverV6 ? new Promise((r) => serverV6.close(() => r())) : Promise.resolve(),
      ]);
    } finally {
      process.exit(0);
    }
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  return { serverV4, app };
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  startServer();
}
