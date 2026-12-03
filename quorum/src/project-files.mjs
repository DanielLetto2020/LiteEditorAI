import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { assertPathInside, atomicWriteFileAsync } from './fs-utils.mjs';
import { makeError } from './errors.mjs';

const MAX_READ_BYTES = 512 * 1024;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const SKIPPED_TREE_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache']);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico', '.bmp']);

const RAW_MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
};

function toPosixRel(rootResolved, targetResolved) {
  const rel = path.relative(rootResolved, targetResolved);
  if (!rel || rel === '.') return '';
  return rel.split(path.sep).join('/');
}

function assertNotGitPath(relPosix) {
  if (!relPosix) return;
  if (
    relPosix === '.git' ||
    relPosix.startsWith('.git/') ||
    relPosix.includes('/.git/') ||
    relPosix.endsWith('/.git')
  ) {
    throw makeError('Операции изменения внутри служебного каталога .git запрещены', 403);
  }
}

export function resolveSafeProjectPath(
  projectRoot,
  relPath = '',
  { allowRoot = false, mustExist = false, blockGit = true, quorumStorageDir = '' } = {}
) {
  const cleanRel = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim();

  const isQuorumVirtual = Boolean(
    quorumStorageDir && (cleanRel === '.quorum' || cleanRel.startsWith('.quorum/'))
  );

  if (isQuorumVirtual) {
    const qBase = path.resolve(String(quorumStorageDir));
    if (mustExist && !fs.existsSync(qBase)) {
      throw makeError('Каталог данных проекта Quorum не найден', 404);
    }
    if (!fs.existsSync(qBase)) {
      fs.mkdirSync(qBase, { recursive: true });
    }
    const realQBase = fs.realpathSync(qBase);
    const subRel = cleanRel === '.quorum' ? '' : cleanRel.slice('.quorum/'.length);
    if (!subRel) {
      if (!allowRoot) {
        throw makeError('Нельзя изменять или удалять корневой каталог .quorum', 403);
      }
      return { absPath: realQBase, relPath: '.quorum', realBase: realQBase, isQuorumVirtual: true };
    }
    const candidate = path.resolve(realQBase, subRel);
    if (candidate !== realQBase && !candidate.startsWith(realQBase + path.sep)) {
      throw makeError(`Доступ за пределы каталога .quorum запрещён: ${cleanRel}`, 403);
    }
    const verifiedPath = assertPathInside(candidate, realQBase, { allowEqual: allowRoot, mustExist });
    const innerRel = toPosixRel(realQBase, verifiedPath);
    return {
      absPath: verifiedPath,
      relPath: innerRel ? `.quorum/${innerRel}` : '.quorum',
      realBase: realQBase,
      isQuorumVirtual: true,
    };
  }

  const baseStr = String(projectRoot || '').trim();
  if (!baseStr) {
    throw makeError('У активного проекта не указан путь к каталогу', 400);
  }
  const baseResolved = path.resolve(baseStr);
  if (!fs.existsSync(baseResolved)) {
    throw makeError(`Каталог проекта не найден: ${baseResolved}`, 404);
  }
  const realBase = fs.realpathSync(baseResolved);

  if (!cleanRel) {
    if (!allowRoot) {
      throw makeError('Не указан путь к файлу или папке', 400);
    }
    return { absPath: realBase, relPath: '', realBase, isQuorumVirtual: false };
  }

  const candidate = path.resolve(realBase, cleanRel);
  if (candidate !== realBase && !candidate.startsWith(realBase + path.sep)) {
    throw makeError(`Доступ за пределы каталога проекта запрещён: ${cleanRel}`, 403);
  }

  const verifiedPath = assertPathInside(candidate, realBase, { allowEqual: allowRoot, mustExist });

  const relPosix = toPosixRel(realBase, verifiedPath);
  if (blockGit) assertNotGitPath(relPosix);

  return { absPath: verifiedPath, relPath: relPosix, realBase, isQuorumVirtual: false };
}

/**
 * Resolves an entry path while verifying parent containment without dereferencing a terminal symlink,
 * so delete/move operate on the symlink itself rather than its target.
 */
function resolveSafeEntryPathNoFollow(
  projectRoot,
  relPath = '',
  { mustExist = false, blockGit = true, quorumStorageDir = '' } = {}
) {
  const cleanRel = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim();

  const isQuorumVirtual = Boolean(
    quorumStorageDir && (cleanRel === '.quorum' || cleanRel.startsWith('.quorum/'))
  );

  let realBase;
  let subRelOrCleanRel;
  if (isQuorumVirtual) {
    const qBase = path.resolve(String(quorumStorageDir));
    if (mustExist && !fs.existsSync(qBase)) {
      throw makeError('Каталог данных проекта Quorum не найден', 404);
    }
    if (!fs.existsSync(qBase)) {
      fs.mkdirSync(qBase, { recursive: true });
    }
    realBase = fs.realpathSync(qBase);
    subRelOrCleanRel = cleanRel === '.quorum' ? '' : cleanRel.slice('.quorum/'.length);
    if (!subRelOrCleanRel) {
      throw makeError('Нельзя изменять или удалять корневой каталог .quorum', 403);
    }
  } else {
    const baseStr = String(projectRoot || '').trim();
    if (!baseStr) {
      throw makeError('У активного проекта не указан путь к каталогу', 400);
    }
    const baseResolved = path.resolve(baseStr);
    if (!fs.existsSync(baseResolved)) {
      throw makeError(`Каталог проекта не найден: ${baseResolved}`, 404);
    }
    realBase = fs.realpathSync(baseResolved);
    subRelOrCleanRel = cleanRel;
    if (!subRelOrCleanRel) {
      throw makeError('Не указан путь к файлу или папке', 400);
    }
  }

  const candidate = path.resolve(realBase, subRelOrCleanRel);
  if (candidate !== realBase && !candidate.startsWith(realBase + path.sep)) {
    throw makeError(`Доступ за пределы каталога проекта запрещён: ${cleanRel}`, 403);
  }

  const entryName = path.basename(candidate);
  if (!entryName || entryName === '.' || entryName === '..') {
    throw makeError(`Недопустимое имя пути: ${cleanRel}`, 403);
  }

  const verifiedParent = assertPathInside(path.dirname(candidate), realBase, {
    allowEqual: true,
    mustExist: false,
  });
  const absPath = path.join(verifiedParent, entryName);
  if (absPath === realBase || !absPath.startsWith(realBase + path.sep)) {
    throw makeError(`Доступ за пределы каталога проекта запрещён: ${cleanRel}`, 403);
  }

  const innerRel = toPosixRel(realBase, absPath);
  const relPosix = isQuorumVirtual ? `.quorum/${innerRel}` : innerRel;
  if (!isQuorumVirtual && blockGit) {
    assertNotGitPath(relPosix);
  }

  let lstatInfo = null;
  try {
    lstatInfo = fs.lstatSync(absPath);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw makeError(`Доступ к пути запрещён: ${err.message}`, 403);
    }
  }

  if (!lstatInfo) {
    if (mustExist) {
      throw makeError(`Путь не найден: ${relPosix}`, 404);
    }
    return { absPath, relPath: relPosix, realBase, isQuorumVirtual, isSymlink: false, exists: false };
  }

  if (lstatInfo.isSymbolicLink()) {
    return { absPath, relPath: relPosix, realBase, isQuorumVirtual, isSymlink: true, exists: true };
  }

  const verifiedReal = assertPathInside(absPath, realBase, { allowEqual: false, mustExist: true });
  const verifiedInner = toPosixRel(realBase, verifiedReal);
  const verifiedRelPosix = isQuorumVirtual ? `.quorum/${verifiedInner}` : verifiedInner;
  if (!isQuorumVirtual && blockGit) {
    assertNotGitPath(verifiedRelPosix);
  }
  return { absPath: verifiedReal, relPath: verifiedRelPosix, realBase, isQuorumVirtual, isSymlink: false, exists: true };
}

function normalizeTreeMaxDepth(maxDepth, fallback = 4) {
  const num = Number(maxDepth);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(16, Math.trunc(num)));
}

async function walkTreeDir(dirPath, realBase, currentRel, depth, maxDepth, showHidden, { skipRepoQuorum = false } = {}) {
  const safeMaxDepth = normalizeTreeMaxDepth(maxDepth, 4);
  let rawEntries = [];
  try {
    rawEntries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const dirs = [];
  const files = [];
  for (const ent of rawEntries) {
    if (skipRepoQuorum && !currentRel && ent.name === '.quorum') continue;
    if (!showHidden && ent.name.startsWith('.') && ent.name !== '.quorum') continue;
    if (ent.name === '.git') continue;
    const full = path.join(dirPath, ent.name);
    const childRel = currentRel ? `${currentRel}/${ent.name}` : ent.name;

    let realChild = full;
    try {
      realChild = fs.realpathSync(full);
      if (realChild !== realBase && !realChild.startsWith(realBase + path.sep)) {
        continue;
      }
    } catch {
      continue;
    }

    if (ent.isDirectory()) {
      const skipped = SKIPPED_TREE_DIRS.has(ent.name);
      const node = {
        name: ent.name,
        path: childRel,
        type: 'dir',
        isQuorum: childRel === '.quorum' || childRel.startsWith('.quorum/'),
        skipped,
        children:
          skipped || depth >= safeMaxDepth
            ? null
            : await walkTreeDir(realChild, realBase, childRel, depth + 1, safeMaxDepth, showHidden),
      };
      dirs.push(node);
    } else if (ent.isFile()) {
      let size = 0;
      let mtimeMs = 0;
      try {
        const st = await fsp.stat(realChild);
        size = st.size;
        mtimeMs = Math.round(st.mtimeMs || 0);
      } catch {
        // ignore stat errors
      }
      files.push({
        name: ent.name,
        path: childRel,
        type: 'file',
        ext: path.extname(ent.name).toLowerCase(),
        size,
        mtimeMs,
        isQuorum: childRel.startsWith('.quorum/'),
      });
    }
  }

  dirs.sort((a, b) => {
    if (a.name === '.quorum') return -1;
    if (b.name === '.quorum') return 1;
    return a.name.localeCompare(b.name, 'ru');
  });
  files.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return [...dirs, ...files];
}

export async function listProjectTree(
  projectRoot,
  { relPath = '', maxDepth = 4, showHidden = true, quorumStorageDir = '' } = {}
) {
  const { absPath, relPath: rootRel, realBase, isQuorumVirtual } = resolveSafeProjectPath(projectRoot, relPath, {
    allowRoot: true,
    mustExist: true,
    blockGit: false,
    quorumStorageDir,
  });

  const st = await fsp.stat(absPath);
  if (!st.isDirectory()) {
    throw makeError(`"${rootRel}" не является директорией`, 400);
  }
  const safeMaxDepth = normalizeTreeMaxDepth(maxDepth, 4);
  const hasVirtualQ = Boolean(!rootRel && quorumStorageDir && fs.existsSync(quorumStorageDir));
  const tree = await walkTreeDir(absPath, realBase, rootRel, 0, safeMaxDepth, showHidden, {
    skipRepoQuorum: hasVirtualQ,
  });

  if (hasVirtualQ && !isQuorumVirtual) {
    try {
      const realQBase = fs.realpathSync(quorumStorageDir);
      const qChildren =
        safeMaxDepth >= 1
          ? await walkTreeDir(realQBase, realQBase, '.quorum', 1, safeMaxDepth, true)
          : null;
      tree.unshift({
        name: '.quorum',
        path: '.quorum',
        type: 'dir',
        isQuorum: true,
        skipped: false,
        children: qChildren,
      });
    } catch {
      // ignore missing storage
    }
  }

  return { rootPath: realBase, relPath: rootRel, tree };
}

export async function readProjectFile(projectRoot, relPath, { quorumStorageDir = '' } = {}) {
  const { absPath, relPath: cleanRel } = resolveSafeProjectPath(projectRoot, relPath, {
    allowRoot: false,
    mustExist: true,
    blockGit: true,
    quorumStorageDir,
  });
  const st = await fsp.stat(absPath);
  if (!st.isFile()) {
    throw makeError(`"${cleanRel}" не является файлом`, 400);
  }
  const ext = path.extname(cleanRel).toLowerCase();
  const isImage = IMAGE_EXTS.has(ext);
  const mime = RAW_MIME_MAP[ext] || 'application/octet-stream';

  if (isImage && ext !== '.svg') {
    return {
      path: cleanRel,
      absPath,
      name: path.basename(cleanRel),
      ext,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs || 0),
      isImage: true,
      isBinary: true,
      mime,
      truncated: false,
      content: '',
      lineCount: 0,
    };
  }

  const fh = await fsp.open(absPath, 'r');
  let bytesRead = 0;
  let buf;
  try {
    buf = Buffer.allocUnsafe(MAX_READ_BYTES + 1);
    const res = await fh.read(buf, 0, MAX_READ_BYTES + 1, 0);
    bytesRead = res.bytesRead;
  } finally {
    await fh.close().catch(() => {});
  }

  const truncated = bytesRead > MAX_READ_BYTES;
  const slice = buf.subarray(0, Math.min(bytesRead, MAX_READ_BYTES));
  const sampleLen = Math.min(slice.length, 4096);
  let hasNull = false;
  for (let i = 0; i < sampleLen; i++) {
    if (slice[i] === 0) {
      hasNull = true;
      break;
    }
  }
  if (hasNull) {
    return {
      path: cleanRel,
      absPath,
      name: path.basename(cleanRel),
      ext,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs || 0),
      isImage,
      isBinary: true,
      mime,
      truncated: false,
      content: '',
      lineCount: 0,
    };
  }

  const content = slice.toString('utf8');
  return {
    path: cleanRel,
    absPath,
    name: path.basename(cleanRel),
    ext,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs || 0),
    isImage,
    isBinary: false,
    mime,
    truncated,
    content,
    lineCount: content ? content.split('\n').length : 0,
  };
}

export async function writeProjectFile(projectRoot, relPath, content = '', { quorumStorageDir = '' } = {}) {
  const { absPath, relPath: cleanRel } = resolveSafeProjectPath(projectRoot, relPath, {
    allowRoot: false,
    mustExist: false,
    blockGit: true,
    quorumStorageDir,
  });
  const text = String(content ?? '');
  await atomicWriteFileAsync(absPath, text);
  const st = await fsp.stat(absPath);
  return { ok: true, path: cleanRel, size: st.size, mtimeMs: Math.round(st.mtimeMs || 0) };
}

export async function createProjectDir(projectRoot, relPath, { quorumStorageDir = '' } = {}) {
  const { absPath, relPath: cleanRel } = resolveSafeProjectPath(projectRoot, relPath, {
    allowRoot: false,
    mustExist: false,
    blockGit: true,
    quorumStorageDir,
  });
  await fsp.mkdir(absPath, { recursive: true });
  return { ok: true, path: cleanRel };
}

export async function moveProjectEntry(projectRoot, fromRel, toRel, { quorumStorageDir = '' } = {}) {
  const src = resolveSafeEntryPathNoFollow(projectRoot, fromRel, {
    mustExist: true,
    blockGit: true,
    quorumStorageDir,
  });
  const dst = resolveSafeEntryPathNoFollow(projectRoot, toRel, {
    mustExist: false,
    blockGit: true,
    quorumStorageDir,
  });
  if (Boolean(src.isQuorumVirtual) !== Boolean(dst.isQuorumVirtual)) {
    throw makeError('Нельзя переносить файлы между виртуальным пространством .quorum и каталогом проекта', 403);
  }
  if (src.absPath === dst.absPath) {
    return { ok: true, from: src.relPath, to: dst.relPath };
  }
  if (dst.absPath.startsWith(src.absPath + path.sep)) {
    throw makeError('Нельзя перенести папку внутрь самой себя', 400);
  }
  if (dst.exists) {
    throw makeError(`Целевой путь уже существует: ${dst.relPath}`, 409);
  }
  await fsp.mkdir(path.dirname(dst.absPath), { recursive: true });
  await fsp.rename(src.absPath, dst.absPath);
  return { ok: true, from: src.relPath, to: dst.relPath };
}

export async function deleteProjectEntry(projectRoot, relPath, { quorumStorageDir = '' } = {}) {
  const { absPath, relPath: cleanRel, isSymlink } = resolveSafeEntryPathNoFollow(projectRoot, relPath, {
    mustExist: true,
    blockGit: true,
    quorumStorageDir,
  });
  if (isSymlink) {
    await fsp.unlink(absPath);
  } else {
    await fsp.rm(absPath, { recursive: true, force: false });
  }
  return { ok: true, path: cleanRel };
}

export async function uploadProjectFiles(projectRoot, dirRel = '', files = [], { quorumStorageDir = '' } = {}) {
  const baseDir = resolveSafeProjectPath(projectRoot, dirRel, {
    allowRoot: true,
    mustExist: false,
    blockGit: true,
    quorumStorageDir,
  });
  if (!Array.isArray(files) || !files.length) {
    throw makeError('Нет файлов для загрузки', 400);
  }
  const prepared = [];
  let totalBytes = 0;

  for (const f of files.slice(0, 50)) {
    const rawName = path.basename(String(f?.name || '').replace(/\\/g, '/')).trim();
    if (!rawName || rawName === '.' || rawName === '..' || rawName.includes('/')) {
      throw makeError(`Недопустимое имя файла: "${f?.name || ''}"`, 400);
    }
    const targetRel = baseDir.relPath ? `${baseDir.relPath}/${rawName}` : rawName;
    const dst = resolveSafeProjectPath(projectRoot, targetRel, {
      allowRoot: false,
      mustExist: false,
      blockGit: true,
      quorumStorageDir,
    });
    const b64 = String(f?.contentBase64 || '').replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(b64, 'base64');
    totalBytes += buf.length;
    if (totalBytes > MAX_UPLOAD_BYTES) {
      throw makeError('Превышен общий размер загрузки (макс. 20 МБ)', 413);
    }
    prepared.push({ rawName, dst, buf });
  }

  await fsp.mkdir(baseDir.absPath, { recursive: true });
  const saved = [];
  for (const item of prepared) {
    await atomicWriteFileAsync(item.dst.absPath, item.buf);
    saved.push({ name: item.rawName, path: item.dst.relPath, size: item.buf.length });
  }
  return { ok: true, saved };
}

export function getRawFileMime(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return RAW_MIME_MAP[ext] || 'application/octet-stream';
}

export async function openInSystemExplorer(projectRoot, relPath = '', { quorumStorageDir = '' } = {}) {
  const { absPath, relPath: cleanRel } = resolveSafeProjectPath(projectRoot, relPath, {
    allowRoot: true,
    mustExist: true,
    blockGit: false,
    quorumStorageDir,
  });
  const st = await fsp.stat(absPath);
  const dirToOpen = st.isDirectory() ? absPath : path.dirname(absPath);

  if (process.platform === 'linux') {
    const child = spawn('xdg-open', [dirToOpen], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } else if (process.platform === 'darwin') {
    const child = spawn('open', [dirToOpen], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } else if (process.platform === 'win32') {
    const child = spawn('explorer', [dirToOpen], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } else {
    await new Promise((resolve) => execFile('xdg-open', [dirToOpen], { timeout: 2000 }, () => resolve()));
  }
  return { ok: true, path: cleanRel, openedDir: dirToOpen };
}
