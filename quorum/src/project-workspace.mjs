import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { assertPathInside, atomicWriteFileAsync } from './fs-utils.mjs';

export const QUORUM_DIR_NAME = '.quorum';

const CYR_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function sanitizeProjectDirKey(raw, fallback = 'project') {
  const fullSlug = translitAndClean(raw);
  if (!fullSlug) return fallback;
  if (fullSlug.length <= 48) return fullSlug;
  const hashMatch = fullSlug.match(/^(.+)-([0-9a-f]{6})$/);
  if (hashMatch) {
    const prefix = hashMatch[1].slice(0, 41).replace(/-+$/g, '') || fallback.slice(0, 41);
    return `${prefix}-${hashMatch[2]}`;
  }
  return fullSlug.slice(0, 48).replace(/-+$/g, '') || fallback;
}

function translitAndClean(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  let translit = '';
  for (const ch of lower) {
    if (CYR_MAP[ch] !== undefined) {
      translit += CYR_MAP[ch];
    } else {
      translit += ch;
    }
  }
  return translit
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function slugifyFileSegment(raw, fallback = 'item') {
  const cleaned = translitAndClean(raw).slice(0, 48);
  return cleaned || fallback;
}

export function resolveProjectStorageDir(projectOrId, cfg = loadConfig()) {
  const baseDir = cfg?.projectsDataDir || path.join(cfg?.dataDir || path.resolve('.data'), 'projects');
  if (projectOrId && typeof projectOrId === 'object') {
    const explicitId = String(projectOrId.id || projectOrId.projectId || '').trim();
    if (explicitId) {
      return path.join(baseDir, sanitizeProjectDirKey(explicitId, 'project'));
    }
    const repo = String(projectOrId.repoPath || '').trim();
    if (repo) {
      const h = crypto.createHash('sha1').update(path.resolve(repo)).digest('hex').slice(0, 6);
      const prefix = slugifyFileSegment(path.basename(repo), 'project').slice(0, 41).replace(/-+$/g, '') || 'project';
      return path.join(baseDir, `${prefix}-${h}`);
    }
  }
  const rawStr = String(projectOrId || '').trim();
  if (rawStr && (path.isAbsolute(rawStr) || rawStr.includes(path.sep))) {
    const h = crypto.createHash('sha1').update(path.resolve(rawStr)).digest('hex').slice(0, 6);
    const prefix = slugifyFileSegment(path.basename(rawStr), 'project').slice(0, 41).replace(/-+$/g, '') || 'project';
    return path.join(baseDir, `${prefix}-${h}`);
  }
  return path.join(baseDir, sanitizeProjectDirKey(rawStr, 'project'));
}

export async function ensureProjectQuorumStructure(projectOrRepo, cfg = loadConfig()) {
  if (!projectOrRepo) return null;
  const qDir = resolveProjectStorageDir(projectOrRepo, cfg);
  await fsp.mkdir(path.join(qDir, 'planers'), { recursive: true });
  await fsp.mkdir(path.join(qDir, 'labs'), { recursive: true });
  return qDir;
}

export async function syncProjectConfigAndBoard(project, cfg = loadConfig()) {
  const repoPath = String(project?.repoPath || '').trim();
  if (!project?.id && (!repoPath || !fs.existsSync(repoPath))) return null;
  const qDir = await ensureProjectQuorumStructure(project, cfg);
  if (!qDir) return null;

  const configPayload = {
    version: 1,
    projectId: project.id,
    name: project.name,
    branchName: project.branchName || '',
    siteUrl: project.siteUrl || '',
    verifyCommand: project.verifyCommand || '',
    defaultDepartmentId: project.defaultDepartmentId || null,
    departmentIds: Array.isArray(project.departmentIds) ? project.departmentIds : [],
    defaultRequireApproval: project.defaultRequireApproval !== false,
    defaultAutoCommit: project.defaultAutoCommit !== false,
    defaultDryRun: Boolean(project.defaultDryRun),
    updatedAt: new Date().toISOString(),
  };

  const boardJsonPath = path.join(qDir, 'board.json');
  const boardMdPath = path.join(qDir, 'board.md');
  const writes = [
    atomicWriteFileAsync(path.join(qDir, 'config.json'), JSON.stringify(configPayload, null, 2)),
  ];

  // Никогда не перезаписываем существующую Доску v2 (BoardStore), инициализируем только при отсутствии файла
  if (!fs.existsSync(boardJsonPath)) {
    const boardPayload = {
      version: 2,
      projectId: project.id,
      updatedAt: new Date().toISOString(),
      cards: [],
    };
    writes.push(atomicWriteFileAsync(boardJsonPath, JSON.stringify(boardPayload, null, 2)));
    if (!fs.existsSync(boardMdPath)) {
      const mdText = `# Доска проекта: ${String(project?.name || project?.id || 'Проект')}\n\n_Карточек пока нет._\n`;
      writes.push(atomicWriteFileAsync(boardMdPath, mdText));
    }
  }

  await Promise.all(writes);
  return qDir;
}

export function readProjectQuorumBootstrap(repoPath, projectId = '', cfg = loadConfig()) {
  const cleanRepo = String(repoPath || '').trim();
  const candidates = [];
  if (projectId) candidates.push(resolveProjectStorageDir(projectId, cfg));
  if (cleanRepo) {
    candidates.push(resolveProjectStorageDir(cleanRepo, cfg));
    candidates.push(path.join(cleanRepo, QUORUM_DIR_NAME));
  }
  const qDir = candidates.find((dir) => dir && fs.existsSync(dir));
  if (!qDir) return null;

  const out = { config: null, stickers: [] };
  try {
    const cfgFile = path.join(qDir, 'config.json');
    if (fs.existsSync(cfgFile)) {
      const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      if (parsed && typeof parsed === 'object') out.config = parsed;
    }
  } catch {
    // ignore malformed config.json
  }
  try {
    const boardFile = path.join(qDir, 'board.json');
    if (fs.existsSync(boardFile)) {
      const parsed = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
      if (Array.isArray(parsed?.stickers)) out.stickers = parsed.stickers;
    }
  } catch {
    // ignore malformed board.json
  }
  return out.config || out.stickers.length ? out : null;
}

async function copyDirIncremental(srcDir, dstDir, depth = 0) {
  if (depth > 4 || !fs.existsSync(srcDir)) return;
  let entries = [];
  try {
    entries = await fsp.readdir(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  await fsp.mkdir(dstDir, { recursive: true });
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === '__pycache__' || ent.name === '.venv') {
      continue;
    }
    const src = path.join(srcDir, ent.name);
    const dst = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      await copyDirIncremental(src, dst, depth + 1);
    } else if (ent.isFile()) {
      try {
        const st = await fsp.stat(src);
        if (st.size > 5 * 1024 * 1024) continue;
        let needCopy = !fs.existsSync(dst);
        if (!needCopy) {
          const dstSt = await fsp.stat(dst);
          if (dstSt.mtimeMs < st.mtimeMs || dstSt.size !== st.size) needCopy = true;
        }
        if (needCopy) {
          await fsp.copyFile(src, dst);
        }
      } catch {
        // skip unreadable file
      }
    }
  }
}

export async function syncLabToProjectQuorum(lab, projectRepoPath = '', cfg = loadConfig()) {
  if (!lab?.id) return null;
  const repoPath = String(projectRepoPath || (lab?.contextMode === 'project' ? lab?.repoPath : '') || '').trim();
  const storageKey = lab.projectId ? { id: lab.projectId, repoPath } : { repoPath, slug: lab.slug };
  if (!lab.projectId && (!repoPath || !fs.existsSync(repoPath))) return null;
  const qDir = await ensureProjectQuorumStructure(storageKey, cfg);
  if (!qDir) return null;

  const folderName = slugifyFileSegment(lab.slug || lab.title || lab.id, lab.id);
  const shortLabId = slugifyFileSegment(String(lab.id).slice(-8), 'lab');
  const dirKey = folderName.includes(shortLabId) ? folderName : `${folderName}-${shortLabId}`;
  const labDir = path.join(qDir, 'labs', dirKey);
  await fsp.mkdir(labDir, { recursive: true });

  const labMetaPath = path.join(labDir, 'lab.json');
  let incomingNodes = Array.isArray(lab.nodes) ? lab.nodes : [];
  let incomingSummary = lab.summary || null;
  if (!incomingNodes.length && fs.existsSync(labMetaPath)) {
    try {
      const existing = JSON.parse(await fsp.readFile(labMetaPath, 'utf8'));
      if (Array.isArray(existing?.nodes) && existing.nodes.length) {
        incomingNodes = existing.nodes;
        if (!incomingSummary && existing.summary) incomingSummary = existing.summary;
      }
    } catch {
      // ignore invalid existing lab.json
    }
  }

  const metaPayload = {
    version: 1,
    id: lab.id,
    title: lab.title,
    goal: lab.goal,
    criteria: lab.criteria,
    status: lab.status,
    goalMode: lab.goalMode,
    completedCycles: lab.completedCycles || 0,
    targetCycles: lab.targetCycles || lab.cyclesPerBatch || 5,
    departmentIds: Array.isArray(lab.departmentIds) ? lab.departmentIds : lab.departmentId ? [lab.departmentId] : [],
    worktreePath: lab.worktreePath || '',
    branchName: lab.branchName || '',
    updatedAt: lab.updatedAt || new Date().toISOString(),
    summary: incomingSummary,
    nodes: incomingNodes.map((n) => ({
      id: n.id,
      depth: n.depth,
      parentIds: n.parentIds,
      title: n.title,
      hypothesis: n.hypothesis,
      status: n.status,
      verdict: n.verdict,
      deadReason: n.deadReason,
      metrics: n.metrics,
      files: n.files,
    })),
  };

  await atomicWriteFileAsync(labMetaPath, JSON.stringify(metaPayload, null, 2));

  const wtReport = lab.worktreePath ? path.join(lab.worktreePath, 'LAB_REPORT.md') : '';
  let wtReportSafe = Boolean(wtReport && fs.existsSync(wtReport));
  if (wtReportSafe) {
    try {
      assertPathInside(wtReport, [lab.worktreePath], { allowEqual: false, mustExist: true });
    } catch {
      wtReportSafe = false;
    }
  }
  if (wtReportSafe) {
    const rawReport = await fsp.readFile(wtReport, 'utf8').catch(() => '');
    if (rawReport) {
      await atomicWriteFileAsync(path.join(labDir, 'LAB_REPORT.md'), rawReport);
    }
  } else {
    const winners = (lab.nodes || []).filter((n) => n.status === 'winner');
    const promising = (lab.nodes || []).filter((n) => n.status === 'promising');
    const md = [
      `# 🧪 ${lab.title}`,
      '',
      `- **Статус:** ${lab.status} (${lab.completedCycles || 0}/${lab.targetCycles || lab.cyclesPerBatch || 5} витков)`,
      `- **Цель:** ${lab.goal || ''}`,
      lab.summary?.executive ? `\n## Итог\n\n${lab.summary.executive}` : '',
      winners.length
        ? `\n## 🏆 Лучшие решения (${winners.length})\n\n${winners.map((n) => `- **${n.title}** — ${n.verdict || n.hypothesis || ''}`).join('\n')}`
        : '',
      promising.length
        ? `\n## 🟢 Перспективные ветки (${promising.length})\n\n${promising.map((n) => `- **${n.title}** — ${n.verdict || n.hypothesis || ''}`).join('\n')}`
        : '',
      '',
    ]
      .filter(Boolean)
      .join('\n');
    await atomicWriteFileAsync(path.join(labDir, 'LAB_REPORT.md'), md);
  }

  if (lab.worktreePath) {
    const expSrc = path.join(lab.worktreePath, 'experiments');
    if (fs.existsSync(expSrc)) {
      await copyDirIncremental(expSrc, path.join(labDir, 'experiments'));
    }
  }

  return labDir;
}

export async function syncAllProjectQuorumData(project, labs = [], cfg = loadConfig()) {
  const repoPath = String(project?.repoPath || '').trim();
  if (!project?.id && (!repoPath || !fs.existsSync(repoPath))) return null;
  await syncProjectConfigAndBoard(project, cfg);
  const projLabs = Array.isArray(labs) ? labs.filter((l) => l.projectId === project.id || (repoPath && l.repoPath === repoPath)) : [];
  for (const lab of projLabs) {
    await syncLabToProjectQuorum({ ...lab, projectId: lab.projectId || project.id }, repoPath, cfg).catch(() => {});
  }
  return resolveProjectStorageDir(project, cfg);
}

export async function removeLabStorageArtifacts(lab, projectRepoPath = '', cfg = loadConfig()) {
  if (!lab?.id) return false;
  const repoPath = String(projectRepoPath || lab?.repoPath || '').trim();
  const storageKey = lab.projectId ? { id: lab.projectId, repoPath } : { repoPath, slug: lab.slug };
  if (!lab.projectId && (!repoPath || !fs.existsSync(repoPath))) return false;
  const qDir = resolveProjectStorageDir(storageKey, cfg);
  const folderName = slugifyFileSegment(lab.slug || lab.title || lab.id, lab.id);
  const shortLabId = slugifyFileSegment(String(lab.id).slice(-8), 'lab');
  const dirKey = folderName.includes(shortLabId) ? folderName : `${folderName}-${shortLabId}`;
  const safeLabId = String(lab.id || 'lab').replace(/[^a-zA-Z0-9._-]/g, '_') || 'lab';
  await fsp.rm(path.join(qDir, 'labs', dirKey), { recursive: true, force: true }).catch(() => {});
  await fsp.rm(path.join(qDir, 'lab-imports', safeLabId), { recursive: true, force: true }).catch(() => {});
  return true;
}
