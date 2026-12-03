import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig } from './config.mjs';
import {
  INCUBATOR_PROJECT_ID,
  makeError,
  resolveIncubatorDir,
  sanitizeBranchName,
} from './errors.mjs';
import {
  assertPathInside,
  computeRepoWorktreeSlug,
  resolveWorktreeGitContext,
} from './fs-utils.mjs';
import { loadProjectProfile } from './project-profile.mjs';
import { scaffoldProjectTemplate } from './project-templates.mjs';
import {
  readProjectQuorumBootstrap,
  syncProjectConfigAndBoard,
} from './project-workspace.mjs';

const execFileAsync = promisify(execFile);

function resolveRealOrAbsPath(targetPath) {
  if (!targetPath) return '';
  const abs = path.resolve(String(targetPath));
  try {
    return fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}

export function buildQuorumGitEnv() {
  return {
    ...process.env,
    LC_ALL: 'C',
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'Quorum Workspace',
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'workspace@quorum.local',
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'Quorum Workspace',
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'workspace@quorum.local',
  };
}

export function sanitizeProjectSlug(rawName) {
  const raw = String(rawName || '').trim();
  if (!raw || raw.includes('..') || /[\\/]/.test(raw)) {
    throw makeError('Некорректное имя проекта (без слэшей и "..")', 400);
  }
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!slug || !/^[a-z0-9][a-z0-9_-]*$/.test(slug)) {
    throw makeError('Используйте латиницу, цифры, "-" или "_" для имени папки проекта', 400);
  }
  return slug;
}

export function sanitizeCommitTitle(rawTitle) {
  const clean = String(rawTitle || 'apply council iteration improvements')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\b(ai|llm|gemini|neon|hydrogen|claude|antigravity|ии)\b/gi, '')
    .replace(/—/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 68);
  return clean || 'apply iteration updates';
}

export function parseWorktreePorcelain(stdout = '', targetBranch = '') {
  const blocks = String(stdout || '').trim().split(/\r?\n\r?\n/).filter(Boolean);
  const needle = `refs/heads/${targetBranch}`;
  for (const blk of blocks) {
    const wt = blk.match(/^worktree\s+(.+)$/m)?.[1]?.trim() || '';
    const br = blk.match(/^branch\s+(.+)$/m)?.[1]?.trim() || '';
    if (wt && br === needle) return wt;
  }
  return '';
}

export async function resolveGitRoot(rawRepoPath) {
  if (!rawRepoPath) return null;
  const resolved = path.resolve(String(rawRepoPath));
  if (!fs.existsSync(resolved)) return null;
  if (fs.existsSync(path.join(resolved, '.git'))) {
    return { gitRoot: resolved, relSubdir: '' };
  }
  const gitEnv = { ...process.env, LC_ALL: 'C' };
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', resolved, 'rev-parse', '--show-toplevel'],
      { env: gitEnv, timeout: 3000 }
    );
    const gitRoot = path.resolve(String(stdout || '').trim());
    if (
      gitRoot &&
      fs.existsSync(path.join(gitRoot, '.git')) &&
      (resolved === gitRoot || resolved.startsWith(gitRoot + path.sep))
    ) {
      return { gitRoot, relSubdir: path.relative(gitRoot, resolved) };
    }
  } catch {
    // not inside a git repo
  }
  return null;
}

/**
 * Создаёт аннотированный git backup tag перед merge (`quorum/backup-<slug>-<ts>`).
 */
export async function createGitBackupTag(gitRoot, slug = 'session', targetRef = 'HEAD') {
  const gitEnv = buildQuorumGitEnv();
  const cleanSlug =
    String(slug || 'session')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'session';
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const rand = crypto.randomBytes(2).toString('hex');
  const tag = `quorum/backup-${cleanSlug}-${stamp}-${rand}`;

  const { stdout: shaOut } = await execFileAsync(
    'git',
    ['-C', gitRoot, 'rev-parse', targetRef],
    { env: gitEnv, timeout: 4000 }
  );
  const sha = String(shaOut || '').trim();
  await execFileAsync(
    'git',
    ['-C', gitRoot, 'tag', '-a', tag, sha, '-m', `Quorum safety backup before merge (${cleanSlug})`],
    { env: gitEnv, timeout: 6000 }
  );
  return { tag, sha };
}

/**
 * Возвращает полный diff и статистику между двумя git ref (baseRef..targetRef).
 */
export async function getBranchDiff(repoPath, baseRef = 'main', targetRef = '', { maxDiffBytes = 60000 } = {}) {
  const gitInfo = await resolveGitRoot(repoPath);
  if (!gitInfo) {
    return {
      ok: true,
      branchExists: false,
      baseRef,
      targetRef,
      commits: '',
      diffStat: '',
      numstat: '',
      diffText: '',
    };
  }
  const gitRoot = gitInfo.gitRoot;
  const gitEnv = buildQuorumGitEnv();
  let resolvedBase = String(baseRef || '').trim();
  if (!resolvedBase) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', gitRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        env: gitEnv,
        timeout: 4000,
      });
      resolvedBase = String(stdout || 'main').trim() || 'main';
    } catch {
      resolvedBase = 'main';
    }
  }
  const cleanTarget = String(targetRef || '').trim();
  if (!cleanTarget) {
    return {
      ok: true,
      branchExists: false,
      baseRef: resolvedBase,
      targetRef: '',
      commits: '',
      diffStat: '',
      numstat: '',
      diffText: '',
    };
  }

  let branchExists = false;
  try {
    await execFileAsync('git', ['-C', gitRoot, 'rev-parse', '--verify', '--quiet', cleanTarget], {
      env: gitEnv,
      timeout: 4000,
    });
    branchExists = true;
  } catch {
    branchExists = false;
  }
  if (!branchExists) {
    return {
      ok: true,
      branchExists: false,
      baseRef: resolvedBase,
      targetRef: cleanTarget,
      commits: '',
      diffStat: '',
      numstat: '',
      diffText: '',
    };
  }

  const range = `${resolvedBase}..${cleanTarget}`;
  const [commitsRes, statRes, numstatRes, diffRes] = await Promise.all([
    execFileAsync('git', ['-C', gitRoot, 'log', range, '--oneline'], { env: gitEnv, timeout: 6000 }).catch(() => ({
      stdout: '',
    })),
    execFileAsync('git', ['-C', gitRoot, 'diff', '--stat', range], { env: gitEnv, timeout: 6000 }).catch(() => ({
      stdout: '',
    })),
    execFileAsync('git', ['-C', gitRoot, 'diff', '--numstat', range], { env: gitEnv, timeout: 6000 }).catch(() => ({
      stdout: '',
    })),
    execFileAsync('git', ['-C', gitRoot, 'diff', range], {
      env: gitEnv,
      timeout: 8000,
      maxBuffer: 2 * 1024 * 1024,
    }).catch(() => ({ stdout: '' })),
  ]);

  return {
    ok: true,
    branchExists: true,
    baseRef: resolvedBase,
    targetRef: cleanTarget,
    commits: String(commitsRes.stdout || '').trim(),
    diffStat: String(statRes.stdout || '').trim(),
    numstat: String(numstatRes.stdout || '').trim(),
    diffText: String(diffRes.stdout || '').slice(0, maxDiffBytes),
  };
}

/**
 * Прокидывает symlink node_modules из основного репозитория в worktree (если есть в источнике и отсутствует в worktree).
 */
export async function ensureWorktreeDepsSymlinks(sourceRepoPath, worktreePath) {
  const srcRoot = sourceRepoPath ? path.resolve(String(sourceRepoPath)) : '';
  const dstRoot = worktreePath ? path.resolve(String(worktreePath)) : '';
  if (!srcRoot || !dstRoot || srcRoot === dstRoot) {
    return { linked: false, reason: 'same_or_empty' };
  }
  const srcNm = path.join(srcRoot, 'node_modules');
  const dstNm = path.join(dstRoot, 'node_modules');
  if (!fs.existsSync(srcNm)) {
    return { linked: false, reason: 'source_missing' };
  }
  try {
    await fsp.lstat(dstNm);
    return { linked: false, reason: 'already_exists' };
  } catch {
    // dstNm не существует — продолжаем создание symlink
  }
  await fsp.symlink(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
  // Гарантируем, что git не воспримет symlink node_modules как untracked-файл (если .gitignore его не покрывает)
  try {
    const gitEnv = buildQuorumGitEnv();
    let ignored = false;
    try {
      await execFileAsync('git', ['-C', dstRoot, 'check-ignore', '-q', 'node_modules'], { env: gitEnv, timeout: 3000 });
      ignored = true;
    } catch {
      ignored = false;
    }
    if (!ignored) {
      const { stdout: commonDirRaw } = await execFileAsync(
        'git',
        ['-C', dstRoot, 'rev-parse', '--git-common-dir'],
        { env: gitEnv, timeout: 3000 }
      );
      const commonDirStr = String(commonDirRaw || '').trim();
      if (commonDirStr) {
        const commonDir = path.isAbsolute(commonDirStr) ? commonDirStr : path.resolve(dstRoot, commonDirStr);
        const excludePath = path.join(commonDir, 'info', 'exclude');
        await fsp.mkdir(path.dirname(excludePath), { recursive: true });
        const cur = fs.existsSync(excludePath) ? await fsp.readFile(excludePath, 'utf8') : '';
        if (!cur.split(/\r?\n/).some((line) => /^\/?node_modules$/.test(line.trim()))) {
          const suffix = cur && !cur.endsWith('\n') ? '\n' : '';
          await fsp.appendFile(excludePath, `${suffix}node_modules\n`, 'utf8');
        }
      }
    }
  } catch {
    // non-fatal
  }
  return { linked: true, linkPath: dstNm, targetPath: srcNm };
}

/**
 * Аккуратно отвязывает symlink node_modules внутри worktree перед удалением каталога, не затрагивая оригинал.
 */
async function unlinkWorktreeDepsSymlinks(dirPath) {
  if (!dirPath) return;
  const candidate = path.join(path.resolve(String(dirPath)), 'node_modules');
  try {
    const st = await fsp.lstat(candidate);
    if (st.isSymbolicLink()) {
      await fsp.unlink(candidate);
    }
  } catch {
    // отсутствует — ничего делать не нужно
  }
}

/**
 * Создаёт временный изолированный git worktree для параллельной подзадачи (`subtask`).
 */
export async function createTempSubtaskWorktree(repoPath, baseBranch, subtaskBranch, cfg = loadConfig()) {
  const gitInfo = await resolveGitRoot(repoPath);
  if (!gitInfo) {
    throw makeError('Временный worktree доступен только для git-репозитория', 400);
  }
  const gitRoot = gitInfo.gitRoot;
  const gitEnv = buildQuorumGitEnv();
  const repoSlug = computeRepoWorktreeSlug(path.resolve(repoPath));
  const cleanSub = String(subtaskBranch || `quorum/sub-${crypto.randomBytes(3).toString('hex')}`)
    .replace(/[^a-zA-Z0-9/_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const wtSlug = `${cleanSub.replace(/[^a-zA-Z0-9_-]+/g, '-')}-${crypto.randomBytes(2).toString('hex')}`;
  const wtRootPath = path.join(cfg.worktreesDir, '_subtasks', repoSlug, wtSlug);
  await fsp.mkdir(path.dirname(wtRootPath), { recursive: true });

  await execFileAsync('git', ['-C', gitRoot, 'worktree', 'prune'], { env: gitEnv, timeout: 6000 }).catch(() => {});
  await execFileAsync(
    'git',
    ['-C', gitRoot, 'worktree', 'add', '-B', cleanSub, wtRootPath, baseBranch],
    {
      env: gitEnv,
      timeout: 12000,
    }
  );

  const worktreePath = gitInfo.relSubdir ? path.join(wtRootPath, gitInfo.relSubdir) : wtRootPath;
  await ensureWorktreeDepsSymlinks(repoPath, worktreePath).catch(() => {});
  if (worktreePath !== wtRootPath) {
    await ensureWorktreeDepsSymlinks(gitRoot, wtRootPath).catch(() => {});
  }

  return {
    gitRoot,
    branchName: cleanSub,
    gitRootPath: wtRootPath,
    worktreePath,
  };
}

/**
 * Удаляет временный worktree подзадачи после коммита в её подветку.
 */
export async function removeTempWorktree(repoPath, wtRootPath, branchName = '') {
  if (!wtRootPath) return;
  await unlinkWorktreeDepsSymlinks(wtRootPath);
  const gitInfo = await resolveGitRoot(repoPath);
  if (gitInfo?.relSubdir) {
    await unlinkWorktreeDepsSymlinks(path.join(wtRootPath, gitInfo.relSubdir));
  }
  const gitEnv = buildQuorumGitEnv();
  if (gitInfo?.gitRoot) {
    await execFileAsync('git', ['-C', gitInfo.gitRoot, 'worktree', 'remove', '--force', wtRootPath], {
      env: gitEnv,
      timeout: 10000,
    }).catch(() => {});
    await execFileAsync('git', ['-C', gitInfo.gitRoot, 'worktree', 'prune'], {
      env: gitEnv,
      timeout: 6000,
    }).catch(() => {});
    if (branchName) {
      await execFileAsync('git', ['-C', gitInfo.gitRoot, 'branch', '-D', branchName], {
        env: gitEnv,
        timeout: 4000,
      }).catch(() => {});
    }
  }
  await fsp.rm(wtRootPath, { recursive: true, force: true }).catch(() => {});
}

/**
 * Сервис управления проектами и изолированными git worktrees для R&D-лабораторий.
 */
export class WorkspaceGitService {
  constructor({ projectStore, boardStore = null, sessionStore = null, hub = null } = {}) {
    this.projectStore = projectStore;
    this.boardStore = boardStore;
    this.sessionStore = sessionStore;
    this.hub = hub;
  }

  _storageCfg() {
    if (typeof this.projectStore?._storageCfg === 'function') {
      return this.projectStore._storageCfg();
    }
    return loadConfig();
  }

  _emit(event, payload) {
    this.hub?.broadcast?.(event, payload);
  }

  _log(level, scope, msg) {
    this.hub?.log?.(level, scope, msg);
  }

  resolveGitRoot(rawRepoPath) {
    return resolveGitRoot(rawRepoPath);
  }

  getEffectiveWorkspaceRoots() {
    const cfg = loadConfig();
    const custom = this.projectStore?.getWorkspaceRoots?.() || [];
    if (custom.length > 0) return custom;
    return [
      {
        id: 'root-default',
        path: path.resolve(cfg.projectsRoot),
        tag: 'Проекты',
        icon: '📁',
        isDefault: true,
      },
    ];
  }

  ensureIncubatorDir() {
    const cfg = this._storageCfg();
    const incDir = resolveIncubatorDir(cfg);
    fs.mkdirSync(incDir, { recursive: true });
    const readme = path.join(incDir, 'README.md');
    if (!fs.existsSync(readme)) {
      fs.writeFileSync(
        readme,
        '# Quorum Инкубатор идей\n\nПространство LiteEditor для проработки идей и R&D-сессий до создания отдельного проекта.\n',
        'utf8'
      );
    }
    return incDir;
  }

  assertAllowedRepo(rawRepoPath, { allowNonGit = false } = {}) {
    const cfg = loadConfig();
    const raw = rawRepoPath || cfg.defaultRepo;
    if (!raw) throw makeError('Путь репозитория не указан', 400);
    const candidate = path.resolve(String(raw));
    if (!cfg.allowAnyRepo) {
      const dynamicRoots = (this.projectStore?.getWorkspaceRoots?.() || []).map((r) => r.path);
      const incDir = resolveIncubatorDir(this._storageCfg());
      const allowedRoots = [...new Set([...(cfg.allowedRoots || []), ...dynamicRoots, incDir])];
      const allowed = allowedRoots.some((root) => {
        try {
          assertPathInside(candidate, path.resolve(root), { allowEqual: true, mustExist: false });
          return true;
        } catch {
          return false;
        }
      });
      if (!allowed) {
        throw makeError(`Путь репозитория вне разрешённой песочницы: ${candidate}`, 403);
      }
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
      throw makeError(`Директория проекта не найдена: ${candidate}`, 400);
    }
    if (!cfg.embeddedMode && !allowNonGit && !resolveWorktreeGitContext(candidate).isGit) {
      throw makeError(`В директории нет .git репозитория: ${candidate}`, 400);
    }
    return candidate;
  }

  async ensureWorktree(repoPath, rawBranchName) {
    const resolvedRepo = path.resolve(String(repoPath || ''));
    const gitInfo = await resolveGitRoot(resolvedRepo);
    if (!gitInfo) {
      throw makeError(`В ${path.basename(resolvedRepo)} не инициализирован Git (git init)`, 400);
    }
    const gitRoot = gitInfo.gitRoot;
    const toTargetPath = (baseWt) => (gitInfo.relSubdir ? path.join(baseWt, gitInfo.relSubdir) : baseWt);

    const cfg = this._storageCfg();
    const repoSlug = computeRepoWorktreeSlug(resolvedRepo);
    const branchName = sanitizeBranchName(rawBranchName, repoSlug);
    const branchSlug = branchName.replace(/[^a-zA-Z0-9_-]+/g, '-');
    const wtRootPath = path.join(cfg.worktreesDir, repoSlug, branchSlug);
    await fsp.mkdir(path.dirname(wtRootPath), { recursive: true });

    const gitEnv = buildQuorumGitEnv();
    const { stdout: baseOut } = await execFileAsync(
      'git',
      ['-C', gitRoot, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { env: gitEnv, timeout: 8000 }
    );
    const baseBranch = String(baseOut || 'main').trim() || 'main';

    await execFileAsync('git', ['-C', gitRoot, 'worktree', 'prune'], { env: gitEnv, timeout: 8000 }).catch(() => {});

    try {
      const { stdout: wtListOut } = await execFileAsync('git', ['-C', gitRoot, 'worktree', 'list', '--porcelain'], {
        env: gitEnv,
        timeout: 6000,
      });
      const existingWtPath = parseWorktreePorcelain(wtListOut, branchName);
      const wtRoot = resolveRealOrAbsPath(cfg.worktreesDir);
      const realExistingWtPath = resolveRealOrAbsPath(existingWtPath);
      if (
        existingWtPath &&
        realExistingWtPath.startsWith(wtRoot + path.sep) &&
        fs.existsSync(path.join(existingWtPath, '.git'))
      ) {
        const resolvedWtBase = path.resolve(existingWtPath);
        const reusedTarget = toTargetPath(resolvedWtBase);
        await ensureWorktreeDepsSymlinks(resolvedRepo, reusedTarget).catch(() => {});
        if (reusedTarget !== resolvedWtBase) {
          await ensureWorktreeDepsSymlinks(gitRoot, resolvedWtBase).catch(() => {});
        }
        return {
          branchName,
          baseBranch,
          worktreePath: reusedTarget,
          gitRootPath: resolvedWtBase,
          reused: true,
        };
      }
    } catch {
      // continue to add/recreate
    }

    if (fs.existsSync(path.join(wtRootPath, '.git'))) {
      try {
        const { stdout: wtBranch } = await execFileAsync(
          'git',
          ['-C', wtRootPath, 'rev-parse', '--abbrev-ref', 'HEAD'],
          { env: gitEnv, timeout: 8000 }
        );
        if (String(wtBranch || '').trim() === branchName) {
          const reusedTarget = toTargetPath(wtRootPath);
          await ensureWorktreeDepsSymlinks(resolvedRepo, reusedTarget).catch(() => {});
          if (reusedTarget !== wtRootPath) {
            await ensureWorktreeDepsSymlinks(gitRoot, wtRootPath).catch(() => {});
          }
          return {
            branchName,
            baseBranch,
            worktreePath: reusedTarget,
            gitRootPath: wtRootPath,
            reused: true,
          };
        }
      } catch {
        // recreate below
      }
      await unlinkWorktreeDepsSymlinks(wtRootPath);
      if (gitInfo.relSubdir) await unlinkWorktreeDepsSymlinks(path.join(wtRootPath, gitInfo.relSubdir));
      await execFileAsync('git', ['-C', gitRoot, 'worktree', 'remove', '--force', wtRootPath], {
        env: gitEnv,
        timeout: 10000,
      }).catch(() => {});
      await fsp.rm(wtRootPath, { recursive: true, force: true }).catch(() => {});
      await execFileAsync('git', ['-C', gitRoot, 'worktree', 'prune'], { env: gitEnv, timeout: 8000 }).catch(() => {});
    } else if (fs.existsSync(wtRootPath)) {
      await unlinkWorktreeDepsSymlinks(wtRootPath);
      await fsp.rm(wtRootPath, { recursive: true, force: true }).catch(() => {});
    }

    let branchExists = false;
    try {
      await execFileAsync('git', ['-C', gitRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
        env: gitEnv,
        timeout: 8000,
      });
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      await execFileAsync('git', ['-C', gitRoot, 'worktree', 'add', wtRootPath, branchName], {
        env: gitEnv,
        timeout: 15000,
      });
    } else {
      await execFileAsync('git', ['-C', gitRoot, 'worktree', 'add', '-b', branchName, wtRootPath, baseBranch], {
        env: gitEnv,
        timeout: 15000,
      });
    }

    const finalWorktreePath = toTargetPath(wtRootPath);
    await ensureWorktreeDepsSymlinks(resolvedRepo, finalWorktreePath).catch(() => {});
    if (finalWorktreePath !== wtRootPath) {
      await ensureWorktreeDepsSymlinks(gitRoot, wtRootPath).catch(() => {});
    }

    return {
      branchName,
      baseBranch,
      worktreePath: finalWorktreePath,
      gitRootPath: wtRootPath,
      reused: false,
    };
  }

  async listProjectWorktrees(projectId) {
    const project = this.projectStore.getProject(projectId);
    const gitEnv = buildQuorumGitEnv();
    try {
      const gitInfo = await resolveGitRoot(project.repoPath);
      const gitRoot = gitInfo?.gitRoot || project.repoPath;
      const { stdout } = await execFileAsync('git', ['-C', gitRoot, 'worktree', 'list', '--porcelain'], {
        env: gitEnv,
        timeout: 6000,
      });
      const cfg = this._storageCfg();
      const realWtRoot = resolveRealOrAbsPath(cfg.worktreesDir);
      const realGitRoot = resolveRealOrAbsPath(gitRoot);
      const blocks = String(stdout || '').trim().split(/\r?\n\r?\n/).filter(Boolean);
      const worktrees = [];
      for (const blk of blocks) {
        const wtPath = blk.match(/^worktree\s+(.+)$/m)?.[1]?.trim() || '';
        const branchLine = blk.match(/^branch\s+(.+)$/m)?.[1]?.trim() || '';
        const branch = branchLine.replace(/^refs\/heads\//, '');
        const realWtPath = resolveRealOrAbsPath(wtPath);
        const isManaged = Boolean(realWtPath && realWtRoot && realWtPath.startsWith(realWtRoot + path.sep));
        const isMain = Boolean(realWtPath && realGitRoot && realWtPath === realGitRoot);
        worktrees.push({ path: wtPath, branch, isManaged, isMain });
      }
      return { ok: true, worktrees };
    } catch (err) {
      return { ok: true, worktrees: [], warning: err.message };
    }
  }

  async pruneProjectWorktree(projectId, worktreePath) {
    const project = this.projectStore.getProject(projectId);
    const cfg = this._storageCfg();
    const allowedBase = path.resolve(cfg.worktreesDir);
    const realTarget = assertPathInside(String(worktreePath || ''), allowedBase, {
      allowEqual: false,
      mustExist: false,
    });
    const labsRoot = path.resolve(allowedBase, '_labs');
    const realLabsRoot = fs.existsSync(labsRoot) ? fs.realpathSync(labsRoot) : labsRoot;
    if (realTarget === realLabsRoot || realTarget.startsWith(realLabsRoot + path.sep)) {
      throw makeError('Удаление песочниц _labs через очистку проекта запрещено', 403);
    }

    const listed = await this.listProjectWorktrees(projectId);
    const matchesProjectWorktree = (listed.worktrees || []).some((w) => {
      if (!w.isManaged || !w.path) return false;
      try {
        const realW = fs.existsSync(w.path) ? fs.realpathSync(w.path) : path.resolve(w.path);
        return realW === realTarget;
      } catch {
        return false;
      }
    });
    const repoSlug = computeRepoWorktreeSlug(project.repoPath);
    const projectWtBase = path.resolve(allowedBase, repoSlug);
    const realProjectWtBase = fs.existsSync(projectWtBase) ? fs.realpathSync(projectWtBase) : projectWtBase;
    if (!matchesProjectWorktree && !realTarget.startsWith(realProjectWtBase + path.sep)) {
      throw makeError('Указанный worktree не принадлежит выбранному проекту', 403);
    }

    const gitInfo = await resolveGitRoot(project.repoPath);
    const gitRoot = gitInfo?.gitRoot || project.repoPath;
    const gitEnv = buildQuorumGitEnv();
    await execFileAsync('git', ['-C', gitRoot, 'worktree', 'remove', '--force', realTarget], {
      env: gitEnv,
      timeout: 10000,
    }).catch(() => {});
    await fsp.rm(realTarget, { recursive: true, force: true }).catch(() => {});
    await execFileAsync('git', ['-C', gitRoot, 'worktree', 'prune'], {
      env: gitEnv,
      timeout: 6000,
    }).catch(() => {});
    return this.listProjectWorktrees(projectId);
  }

  async listLocalProjects() {
    const cfg = loadConfig();
    const roots = this.getEffectiveWorkspaceRoots();
    const projects = [];
    const seenPaths = new Set();
    const gitEnv = buildQuorumGitEnv();

    for (let rootIdx = 0; rootIdx < roots.length; rootIdx++) {
      const root = roots[rootIdx];
      const entries = await fsp.readdir(root.path, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const fullPath = path.resolve(path.join(root.path, ent.name));
        if (seenPaths.has(fullPath)) continue;
        if (!fs.existsSync(path.join(fullPath, '.git'))) continue;
        seenPaths.add(fullPath);

        let currentBranch = 'main';
        try {
          const { stdout } = await execFileAsync(
            'git',
            ['-C', fullPath, 'rev-parse', '--abbrev-ref', 'HEAD'],
            { env: gitEnv, timeout: 3000 }
          );
          currentBranch = String(stdout || 'main').trim() || 'main';
        } catch {
          // ignore
        }
        const existing = Object.values(this.projectStore?.state?.projects || {}).find(
          (p) => !p.isSelf && path.resolve(p.repoPath || '') === fullPath
        );
        projects.push({
          id: existing?.id || null,
          name: ent.name,
          path: fullPath,
          rootId: root.id,
          tag: root.tag || 'Проекты',
          rootIcon: root.icon || '📁',
          rootIdx,
          currentBranch,
          isSelf: false,
          isDefault: cfg.defaultRepo ? fullPath === path.resolve(cfg.defaultRepo) : false,
        });
      }
    }

    projects.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (a.rootIdx !== b.rootIdx) return a.rootIdx - b.rootIdx;
      return a.name.localeCompare(b.name);
    });
    return projects;
  }

  openProject(params = {}) {
    const cfg = loadConfig();
    let isIncubator = Boolean(params.incubatorMode || params.isIncubator || params.projectId === INCUBATOR_PROJECT_ID);
    let isSelf = !isIncubator && Boolean(params.selfMode || params.isSelf);
    let targetRepo = isIncubator
      ? this.ensureIncubatorDir()
      : isSelf
        ? params.repoPath || cfg.selfRepoDir
        : params.repoPath || cfg.defaultRepo;
    let resolvedName = params.name || '';
    let resolvedBranch = params.branchName || '';

    if (!isSelf && !isIncubator && !params.repoPath && params.projectId) {
      const byId = this.projectStore.getProject(String(params.projectId));
      isIncubator = Boolean(byId.isIncubator);
      isSelf = !isIncubator && Boolean(byId.isSelf);
      targetRepo = isIncubator ? this.ensureIncubatorDir() : isSelf ? byId.repoPath || cfg.selfRepoDir : byId.repoPath;
      if (!resolvedName) resolvedName = byId.name || '';
      if (!resolvedBranch) resolvedBranch = byId.branchName || '';
    }

    const repoPath = this.assertAllowedRepo(targetRepo, { allowNonGit: isSelf || isIncubator });
    const profile = loadProjectProfile(repoPath);
    const activate = params.activate !== false;
    const project = this.projectStore.ensureProject({
      repoPath,
      name: resolvedName || (isIncubator ? 'Инкубатор идей' : isSelf ? 'Quorum (Саморазвитие)' : path.basename(repoPath)),
      branchName: resolvedBranch || (isIncubator ? 'quorum/incubator' : isSelf ? 'quorum/self-evolve' : undefined),
      siteUrl: params.siteUrl,
      isSelf,
      isIncubator,
      activate,
    });
    if (profile?.verifyCommand && !project.verifyCommand) {
      this.projectStore.updateProjectSettings(project.id, { verifyCommand: profile.verifyCommand });
    }
    const boot = readProjectQuorumBootstrap(repoPath, project.id, this._storageCfg());
    if (boot) {
      if (
        boot.config &&
        (!project.departmentIds || !project.departmentIds.length) &&
        Array.isArray(boot.config.departmentIds) &&
        boot.config.departmentIds.length
      ) {
        this.projectStore.updateProjectSettings(project.id, {
          departmentIds: boot.config.departmentIds,
          defaultDepartmentId: boot.config.defaultDepartmentId || boot.config.departmentIds[0],
        });
      }
      if (this.boardStore && Array.isArray(boot.stickers) && boot.stickers.length) {
        for (const st of boot.stickers) {
          this.boardStore.addCardIfUnique(project, st);
        }
      }
    }
    const latestProj = this.projectStore.getProject(project.id);
    syncProjectConfigAndBoard(latestProj, this._storageCfg()).catch(() => {});
    this._emit('project_updated', { project: this.projectStore.summarizeProject(latestProj) });
    return latestProj;
  }

  async createProject({
    name,
    description = '',
    template = 'blank',
    departmentIds = [],
    defaultDepartmentId = '',
    rootId = '',
    activate = true,
  } = {}) {
    const rawName = String(name || '').trim();
    const slug = sanitizeProjectSlug(rawName);
    const roots = this.getEffectiveWorkspaceRoots();
    const cleanRootId = String(rootId || '').trim();
    const chosenRoot = cleanRootId ? roots.find((r) => r.id === cleanRootId) : roots[0];
    if (cleanRootId && !chosenRoot) {
      throw makeError(`Рабочая папка "${cleanRootId}" не найдена`, 404);
    }
    const rootResolved = path.resolve(chosenRoot.path);
    const targetDir = path.resolve(rootResolved, slug);
    if (!targetDir.startsWith(rootResolved + path.sep)) {
      throw makeError(`Недопустимый путь для проекта: ${targetDir}`, 403);
    }
    if (fs.existsSync(targetDir)) {
      throw makeError(`Папка проекта уже существует: ${slug}`, 409);
    }

    const displayName = rawName.replace(/\s+/g, ' ').slice(0, 64) || slug;
    const descClean = String(description || '').trim();
    await fsp.mkdir(targetDir, { recursive: true });
    const scaffolded = await scaffoldProjectTemplate(targetDir, {
      templateId: template,
      displayName,
      description: descClean,
    });

    const gitEnv = buildQuorumGitEnv();
    try {
      try {
        await execFileAsync('git', ['-C', targetDir, 'init', '-b', 'main'], { env: gitEnv, timeout: 6000 });
      } catch {
        await execFileAsync('git', ['-C', targetDir, 'init'], { env: gitEnv, timeout: 6000 });
        await execFileAsync('git', ['-C', targetDir, 'checkout', '-b', 'main'], { env: gitEnv, timeout: 6000 });
      }
      await execFileAsync('git', ['-C', targetDir, 'add', '-A'], { env: gitEnv, timeout: 6000 });
      await execFileAsync('git', ['-C', targetDir, 'commit', '-m', 'chore: init project'], { env: gitEnv, timeout: 8000 });
    } catch (err) {
      await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {});
      throw makeError(`Не удалось инициализировать git в ${slug}: ${err.message}`, 500);
    }

    const project = this.projectStore.ensureProject({
      repoPath: targetDir,
      name: displayName,
      branchName: `quorum/${slug}`,
      siteUrl: '',
      activate: activate !== false,
    });
    const cleanDeptIds = [
      ...new Set((Array.isArray(departmentIds) ? departmentIds : []).map((id) => String(id || '').trim()).filter(Boolean)),
    ].slice(0, 16);
    const resolvedDefaultDept = String(defaultDepartmentId || '').trim() || cleanDeptIds[0] || '';
    if (resolvedDefaultDept && !cleanDeptIds.includes(resolvedDefaultDept)) {
      cleanDeptIds.unshift(resolvedDefaultDept);
    }
    this.projectStore.updateProjectSettings(project.id, {
      siteUrl: `/preview/${project.id}/`,
      verifyCommand: scaffolded.verifyCommand || '',
      ...(cleanDeptIds.length > 0 ? { departmentIds: cleanDeptIds } : {}),
      ...(resolvedDefaultDept ? { defaultDepartmentId: resolvedDefaultDept } : {}),
    });
    if (descClean && this.boardStore) {
      this.boardStore.addCardIfUnique(project, {
        column: 'backlog',
        title: `Бриф проекта: ${displayName}`,
        body: descClean.slice(0, 600),
        runTypeHint: 'research',
        pinned: true,
      });
    }
    const fullProj = this.projectStore.getProject(project.id);
    syncProjectConfigAndBoard(fullProj, this._storageCfg()).catch(() => {});
    this._log('success', 'PROJ', `Создан новый проект "${displayName}" (${targetDir})`);
    this._emit('project_updated', { project: this.projectStore.summarizeProject(fullProj) });
    return fullProj;
  }

  async promoteIncubatorToProject({
    name,
    description = '',
    template = 'blank',
    parentDir = '',
    rootId = '',
    sessionId = '',
    labId = '',
    copyBoard = true,
    departmentIds = [],
    defaultDepartmentId = '',
    activate = true,
  } = {}) {
    const rawName = String(name || '').trim();
    if (!rawName) throw makeError('Укажите название нового проекта (name)', 400);
    const slug = sanitizeProjectSlug(rawName);
    const cfg = loadConfig();
    let rootResolved = '';
    if (parentDir && String(parentDir).trim()) {
      const candidateRoot = path.resolve(String(parentDir).trim());
      if (!fs.existsSync(candidateRoot) || !fs.statSync(candidateRoot).isDirectory()) {
        throw makeError(`Родительский каталог не найден: ${candidateRoot}`, 400);
      }
      if (!cfg.allowAnyRepo) {
        const dynamicRoots = (this.projectStore?.getWorkspaceRoots?.() || []).map((r) => r.path);
        const allowedRoots = [...new Set([...(cfg.allowedRoots || []), ...dynamicRoots])];
        const ok = allowedRoots.some((r) => {
          try {
            assertPathInside(candidateRoot, path.resolve(r), { allowEqual: true, mustExist: false });
            return true;
          } catch {
            return false;
          }
        });
        if (!ok) {
          throw makeError(`Каталог вне разрешённой песочницы: ${candidateRoot}`, 403);
        }
      }
      rootResolved = candidateRoot;
    } else {
      const roots = this.getEffectiveWorkspaceRoots();
      const cleanRootId = String(rootId || '').trim();
      const chosenRoot = cleanRootId ? roots.find((r) => r.id === cleanRootId) : roots[0];
      if (cleanRootId && !chosenRoot) {
        throw makeError(`Рабочая папка "${cleanRootId}" не найдена`, 404);
      }
      rootResolved = path.resolve(chosenRoot.path);
    }

    const targetDir = path.resolve(rootResolved, slug);
    try {
      assertPathInside(targetDir, rootResolved, { allowEqual: false, mustExist: false });
    } catch {
      throw makeError(`Недопустимый путь для проекта: ${targetDir}`, 403);
    }
    if (fs.existsSync(targetDir)) {
      throw makeError(`Папка проекта уже существует: ${slug}`, 409);
    }

    const displayName = rawName.replace(/\s+/g, ' ').slice(0, 64) || slug;
    const descClean = String(description || '').trim();
    const tplMap = { web: 'static-web', node: 'node-esm', python: 'python-app' };
    const resolvedTemplate = tplMap[template] || template || 'blank';

    const incProj =
      this.projectStore.state.projects[INCUBATOR_PROJECT_ID] ||
      Object.values(this.projectStore.state.projects).find((p) => Boolean(p.isIncubator)) ||
      null;

    const targetSessionId = String(sessionId || labId || '').trim();
    let labObj = null;
    if (targetSessionId && this.sessionStore?.getLab) {
      const candLab = this.sessionStore.getLab(targetSessionId);
      const isIncubatorSession =
        candLab &&
        ((incProj && candLab.projectId === incProj.id) ||
          candLab.projectId === 'quorum-incubator' ||
          candLab.contextMode === 'sandbox' ||
          candLab.contextMode === 'incubator');
      if (!isIncubatorSession) {
        throw makeError('Можно вырастить проект только из сессии Инкубатора идей', 403);
      }
      labObj = candLab;
    }

    await fsp.mkdir(targetDir, { recursive: true });
    const copiedFiles = [];
    const scaffolded = await scaffoldProjectTemplate(targetDir, {
      templateId: resolvedTemplate,
      displayName,
      description: descClean,
    });
    copiedFiles.push(...(scaffolded.filesCreated || []));

    const ideaSections = [
      `# ${displayName}`,
      '',
      '> Выращено из пространства **Quorum Инкубатор идей**.',
    ];
    if (descClean) {
      ideaSections.push('', '## Описание идеи', '', descClean);
    }
    if (labObj) {
      ideaSections.push('', `## Результаты сессии: ${labObj.title || labObj.id}`, '');
      if (labObj.goal) ideaSections.push(`**Цель:** ${labObj.goal}`, '');
      if (labObj.summary?.executive) {
        ideaSections.push('### Главный вывод', '', String(labObj.summary.executive).trim(), '');
      }
      if (labObj.summary?.markdown) {
        ideaSections.push(String(labObj.summary.markdown).trim().slice(0, 12000), '');
      }
      const bestNodes = (labObj.nodes || [])
        .filter((n) => n && (n.status === 'winner' || n.status === 'promising'))
        .sort((a, b) => (a.status === 'winner' ? 0 : 1) - (b.status === 'winner' ? 0 : 1));
      if (labObj.worktreePath && fs.existsSync(labObj.worktreePath) && bestNodes.length) {
        let realWt = '';
        try {
          realWt = fs.realpathSync(labObj.worktreePath);
        } catch {
          realWt = '';
        }
        const protoDir = path.join(targetDir, 'docs', 'incubator-prototype');
        for (const n of bestNodes.slice(0, 24)) {
          for (const rel of Array.isArray(n.files) ? n.files.slice(0, 8) : []) {
            const safeRel = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
            if (!safeRel || safeRel.includes('..')) continue;
            const srcAbs = path.resolve(labObj.worktreePath, safeRel);
            try {
              const realSrc = fs.realpathSync(srcAbs);
              if (!realWt || !realSrc.startsWith(realWt + path.sep)) continue;
              if (!fs.statSync(realSrc).isFile()) continue;
              const relSub = safeRel.replace(/^experiments\/[^/]+\//, '');
              const destAbs = assertPathInside(
                path.resolve(protoDir, path.basename(n.id), relSub),
                protoDir,
                { allowEqual: false, mustExist: false }
              );
              await fsp.mkdir(path.dirname(destAbs), { recursive: true });
              await fsp.copyFile(realSrc, destAbs);
              copiedFiles.push(path.relative(targetDir, destAbs).replace(/\\/g, '/'));
            } catch {
              // skip unreadable file
            }
          }
        }
      }
    }

    await fsp.writeFile(path.join(targetDir, 'IDEA.md'), `${ideaSections.join('\n')}\n`, 'utf8');
    copiedFiles.push('IDEA.md');

    const gitEnv = buildQuorumGitEnv();
    try {
      try {
        await execFileAsync('git', ['-C', targetDir, 'init', '-b', 'main'], { env: gitEnv, timeout: 6000 });
      } catch {
        await execFileAsync('git', ['-C', targetDir, 'init'], { env: gitEnv, timeout: 6000 });
        await execFileAsync('git', ['-C', targetDir, 'checkout', '-b', 'main'], { env: gitEnv, timeout: 6000 });
      }
      await execFileAsync('git', ['-C', targetDir, 'add', '-A'], { env: gitEnv, timeout: 6000 });
      await execFileAsync('git', ['-C', targetDir, 'commit', '-m', 'chore: init project from incubator'], {
        env: gitEnv,
        timeout: 8000,
      });
    } catch (err) {
      await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {});
      throw makeError(`Не удалось инициализировать git в ${slug}: ${err.message}`, 500);
    }

    const project = this.projectStore.ensureProject({
      repoPath: targetDir,
      name: displayName,
      branchName: `quorum/${slug}`,
      siteUrl: '',
      activate: activate !== false,
    });
    const cleanDeptIds = [
      ...new Set((Array.isArray(departmentIds) ? departmentIds : []).map((id) => String(id || '').trim()).filter(Boolean)),
    ].slice(0, 16);
    const resolvedDefaultDept = String(defaultDepartmentId || '').trim() || cleanDeptIds[0] || '';
    if (resolvedDefaultDept && !cleanDeptIds.includes(resolvedDefaultDept)) {
      cleanDeptIds.unshift(resolvedDefaultDept);
    }
    this.projectStore.updateProjectSettings(project.id, {
      siteUrl: `/preview/${project.id}/`,
      verifyCommand: scaffolded.verifyCommand || '',
      ...(cleanDeptIds.length > 0 ? { departmentIds: cleanDeptIds } : {}),
      ...(resolvedDefaultDept ? { defaultDepartmentId: resolvedDefaultDept } : {}),
    });

    if (copyBoard && incProj && this.boardStore) {
      const incCards = this.boardStore.listCards(incProj).slice(0, 40);
      for (const card of incCards) {
        this.boardStore.addCardIfUnique(project, {
          column: card.column || 'backlog',
          title: card.title,
          body: card.body || '',
          pinned: Boolean(card.pinned),
          source: { kind: 'migrated', sessionId: card.execution?.sessionId || null },
        });
      }
    }
    if (descClean && this.boardStore) {
      this.boardStore.addCardIfUnique(project, {
        column: 'backlog',
        title: `Бриф проекта: ${displayName}`,
        body: descClean.slice(0, 600),
        runTypeHint: 'research',
        pinned: true,
      });
    }

    const fullProj = this.projectStore.getProject(project.id);
    syncProjectConfigAndBoard(fullProj, this._storageCfg()).catch(() => {});
    this._emit('project_updated', { project: this.projectStore.summarizeProject(fullProj) });
    return {
      ok: true,
      project: this.projectStore.summarizeProject(fullProj),
      repoPath: targetDir,
      copiedFiles: [...new Set(copiedFiles)],
    };
  }
}
