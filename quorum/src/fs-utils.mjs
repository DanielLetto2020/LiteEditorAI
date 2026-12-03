import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

function makePathError(message, statusCode = 403) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function resolveRealRoot(rootDir) {
  const resolved = path.resolve(String(rootDir || ''));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function resolveRealWithNonexistentTail(resolvedTarget) {
  const missingParts = [];
  let cur = resolvedTarget;
  while (true) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        try {
          const realExisting = fs.realpathSync(cur);
          return missingParts.length ? path.join(realExisting, ...missingParts.reverse()) : realExisting;
        } catch {
          throw makePathError(`Битая символическая ссылка запрещена: ${resolvedTarget}`, 403);
        }
      }
      const realExisting = fs.realpathSync(cur);
      return missingParts.length ? path.join(realExisting, ...missingParts.reverse()) : realExisting;
    } catch (err) {
      if (err && err.statusCode) throw err;
      if (err && err.code !== 'ENOENT') {
        throw makePathError(`Невозможно проверить путь: ${err.message}`, 403);
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolvedTarget;
      }
      missingParts.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Verify that `targetPath` resolves (via realpath) inside one of `allowedRoots`.
 */
export function assertPathInside(targetPath, allowedRoots, { allowEqual = false, mustExist = false } = {}) {
  const rawTarget = String(targetPath || '').trim();
  if (!rawTarget) {
    throw makePathError('Путь не указан', 403);
  }

  const rootsList = (Array.isArray(allowedRoots) ? allowedRoots : [allowedRoots])
    .filter((r) => Boolean(String(r || '').trim()))
    .map(resolveRealRoot);

  if (!rootsList.length) {
    throw makePathError('Не заданы разрешённые корневые каталоги', 403);
  }

  const resolvedTarget = path.resolve(rawTarget);
  let realTarget;

  let lstatInfo = null;
  try {
    lstatInfo = fs.lstatSync(resolvedTarget);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw makePathError(`Доступ к пути запрещён: ${err.message}`, 403);
    }
  }

  if (lstatInfo) {
    try {
      realTarget = fs.realpathSync(resolvedTarget);
    } catch {
      throw makePathError(`Невозможно разрешить путь: ${resolvedTarget}`, 403);
    }
  } else {
    if (mustExist) {
      throw makePathError(`Путь не найден: ${resolvedTarget}`, 404);
    }
    realTarget = resolveRealWithNonexistentTail(resolvedTarget);
  }

  const inside = rootsList.some((realRoot) => {
    if (allowEqual && realTarget === realRoot) return true;
    return realTarget.startsWith(realRoot + path.sep);
  });

  if (!inside) {
    throw makePathError(`Доступ за пределы разрешённого каталога запрещён: ${resolvedTarget}`, 403);
  }

  return realTarget;
}

export function backupCorruptJsonSync(filePath) {
  if (!filePath) return '';
  try {
    if (!fs.existsSync(filePath)) return '';
    const backupPath = `${filePath}.corrupt.${Date.now()}`;
    fs.copyFileSync(filePath, backupPath);
    return backupPath;
  } catch {
    return '';
  }
}

export function atomicWriteJsonSync(filePath, data, { trailingNewline = false, compact = false } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const jsonStr = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  const payload = jsonStr + (trailingNewline ? '\n' : '');
  const buf = Buffer.from(payload, 'utf8');
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function atomicWriteFileAsync(filePath, content, { shouldCommit = null } = {}) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  let fh = null;
  try {
    fh = await fsp.open(tmp, 'w');
    await fh.writeFile(content);
    await fh.sync();
    await fh.close();
    fh = null;
    if (typeof shouldCommit === 'function' && !shouldCommit()) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return false;
    }
    await fsp.rename(tmp, filePath);
    return true;
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export const PROTECTED_CORE_PATHS = [
  'scripts/self-verify.mjs',
  'scripts/mutation-test.mjs',
  'src/agy-client.mjs',
  'src/config.mjs',
  'src/backup-manager.mjs',
];

export function findProtectedCoreViolations(changedFiles = []) {
  const protectedSet = new Set(PROTECTED_CORE_PATHS);
  const violations = new Set();
  for (const raw of changedFiles) {
    const stripped = String(raw || '')
      .trim()
      .replace(/^(?:[MADRCU?!]{1,2}\s+)/, '');
    if (!stripped) continue;
    const parts = stripped.includes(' -> ') ? stripped.split(/\s+->\s+/) : [stripped];
    for (const part of parts) {
      const cleaned = String(part || '')
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .replace(/^\.\//, '')
        .replace(/\\/g, '/');
      if (cleaned === '..' || cleaned.startsWith('../') || protectedSet.has(cleaned)) {
        violations.add(cleaned);
      }
    }
  }
  return [...violations];
}

export function computeRepoWorktreeSlug(repoPath = '') {
  const resolved = path.resolve(String(repoPath || ''));
  const baseSlug = path.basename(resolved).replace(/[^a-zA-Z0-9_-]+/g, '-');
  const repoHash = crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 6);
  return `${baseSlug}-${repoHash}`;
}

export function resolveWorktreeGitContext(targetDir = '') {
  const raw = String(targetDir || '').trim();
  if (!raw) return { isGit: false, gitRoot: '', relSubdir: '' };
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved)) return { isGit: false, gitRoot: '', relSubdir: '' };
  let cur = resolved;
  for (let i = 0; i < 12; i += 1) {
    if (fs.existsSync(path.join(cur, '.git'))) {
      const rel = path.relative(cur, resolved).split(path.sep).join('/');
      return { isGit: true, gitRoot: cur, relSubdir: rel === '.' ? '' : rel };
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return { isGit: false, gitRoot: '', relSubdir: '' };
}

export function buildSelfDevHostContractsDigest() {
  return [
    '📡 КОНТРАКТ ХОСТА LITEEDITOR (read-only для ориентира в Саморазвитии):',
    '- Запись и правки кода разрешены ТОЛЬКО внутри папки quorum/ (попытка менять ../main.js или Protected Core блокируется).',
    '- Хост-процесс (lib/quorum-service.js) запускает quorum/src/server.mjs через ELECTRON_RUN_AS_NODE=1 с QUORUM_EMBEDDED=1, QUORUM_AUTH_TOKEN (обязателен для всех /api/* включая /api/health), QUORUM_DATA_DIR=~/.LiteEditorAI/quorum-data, QUORUM_SELF_REPO_DIR.',
    '- Health-ответ GET /api/health: { ok, embeddedMode, port, selfDevReadOnly, agyAvailable, activeRuns, waitingApproval, telemetrySummary }.',
    '- Webview-мост (lib/quorum-webview-preload.js -> window.quorumHost.post -> renderer/modules/quorum.js -> lib/ipc/quorum.js):',
    '  * Исходящие: quorum:ready {mode}, quorum:repoChanged {repoPath,name,isSelf,isIncubator}, quorum:runsChanged {count,waitingApproval,runs}, quorum:openFile {relPath,worktreePath,repoPath,line,col}, quorum:activity {}, quorum:copy {text}, quorum:applySelfUpdate {preMergeSha,repoPath}.',
    '  * Входящие: quorum:theme, quorum:switchProject, quorum:projectsList, quorum:draft.',
  ].join('\n');
}
