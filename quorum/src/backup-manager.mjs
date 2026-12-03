import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { assertPathInside, atomicWriteFileAsync } from './fs-utils.mjs';
import { makeError } from './errors.mjs';

const BACKUP_CORE_FILES = ['projects.json', 'sessions.json', 'labs.json', 'talent-pool.json', 'departments.json'];

export function isSafeBackupId(id) {
  if (!id || id.includes('..') || !/^[a-z0-9._-]+$/i.test(id)) return false;
  return true;
}

async function copyIfExists(src, dst) {
  if (!fs.existsSync(src)) return false;
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  await fsp.copyFile(src, dst);
  return true;
}

export async function createRollingBackup({
  dataDir,
  backupsDir,
  maxSnapshots = 10,
  label = 'manual',
}) {
  if (!dataDir || !backupsDir) {
    throw makeError('Не указаны каталоги dataDir/backupsDir для резервного копирования', 400);
  }
  await fsp.mkdir(backupsDir, { recursive: true });
  const cleanLabel = String(label || 'manual')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20) || 'manual';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const id = `snap-${stamp}-${cleanLabel}-${crypto.randomBytes(2).toString('hex')}`;
  const snapDir = path.join(backupsDir, id);
  await fsp.mkdir(snapDir, { recursive: true });

  const files = [];
  for (const fileName of BACKUP_CORE_FILES) {
    if (await copyIfExists(path.join(dataDir, fileName), path.join(snapDir, fileName))) {
      files.push(fileName);
    }
  }

  const knowledgeSrc = path.join(dataDir, 'knowledge');
  if (fs.existsSync(knowledgeSrc)) {
    const entries = await fsp.readdir(knowledgeSrc, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      if (await copyIfExists(path.join(knowledgeSrc, ent.name), path.join(snapDir, 'knowledge', ent.name))) {
        files.push(`knowledge/${ent.name}`);
      }
    }
  }

  const projectsSrc = path.join(dataDir, 'projects');
  if (fs.existsSync(projectsSrc)) {
    const projEntries = await fsp.readdir(projectsSrc, { withFileTypes: true }).catch(() => []);
    for (const projEnt of projEntries) {
      if (!projEnt.isDirectory()) continue;
      const projDir = path.join(projectsSrc, projEnt.name);
      for (const rootFile of ['config.json', 'board.json', 'board.md', 'knowledge.md']) {
        if (await copyIfExists(path.join(projDir, rootFile), path.join(snapDir, 'projects', projEnt.name, rootFile))) {
          files.push(`projects/${projEnt.name}/${rootFile}`);
        }
      }
      for (const subName of ['planers', 'decisions']) {
        const subSrc = path.join(projDir, subName);
        if (!fs.existsSync(subSrc)) continue;
        const subFiles = await fsp.readdir(subSrc, { withFileTypes: true }).catch(() => []);
        for (const sf of subFiles) {
          if (!sf.isFile()) continue;
          if (await copyIfExists(path.join(subSrc, sf.name), path.join(snapDir, 'projects', projEnt.name, subName, sf.name))) {
            files.push(`projects/${projEnt.name}/${subName}/${sf.name}`);
          }
        }
      }
    }
  }

  const meta = {
    id,
    label: cleanLabel,
    createdAt: new Date().toISOString(),
    files,
  };
  await atomicWriteFileAsync(path.join(snapDir, 'meta.json'), JSON.stringify(meta, null, 2));

  // Ротация старых снапшотов
  const entries = await fsp.readdir(backupsDir, { withFileTypes: true }).catch(() => []);
  const snaps = entries
    .filter((e) => e.isDirectory() && e.name.startsWith('snap-'))
    .map((e) => e.name)
    .sort()
    .reverse();

  if (snaps.length > maxSnapshots) {
    for (const oldName of snaps.slice(maxSnapshots)) {
      await fsp.rm(path.join(backupsDir, oldName), { recursive: true, force: true }).catch(() => {});
    }
  }

  return meta;
}

export async function listBackups({ backupsDir }) {
  if (!backupsDir || !fs.existsSync(backupsDir)) return [];
  const entries = await fsp.readdir(backupsDir, { withFileTypes: true }).catch(() => []);
  const snaps = entries
    .filter((e) => e.isDirectory() && e.name.startsWith('snap-'))
    .map((e) => e.name)
    .sort()
    .reverse();

  const out = [];
  for (const name of snaps) {
    const metaPath = path.join(backupsDir, name, 'meta.json');
    try {
      const raw = await fsp.readFile(metaPath, 'utf8');
      out.push(JSON.parse(raw));
    } catch {
      out.push({ id: name, label: 'snapshot', createdAt: null, files: [] });
    }
  }
  return out;
}

export async function restoreBackup({ backupId, dataDir, backupsDir }) {
  if (!isSafeBackupId(backupId)) {
    throw makeError(`Недопустимый идентификатор бэкапа: ${backupId}`, 400);
  }
  const snapDir = path.resolve(backupsDir, backupId);
  if (!snapDir.startsWith(path.resolve(backupsDir) + path.sep) || !fs.existsSync(snapDir)) {
    throw makeError(`Бэкап не найден: ${backupId}`, 404);
  }
  const realSnapDir = assertPathInside(snapDir, backupsDir, { allowEqual: false, mustExist: true });

  const restored = [];
  for (const fileName of BACKUP_CORE_FILES) {
    const src = path.join(realSnapDir, fileName);
    const dest = path.join(dataDir, fileName);
    if (fs.existsSync(src)) {
      const realSrc = assertPathInside(src, realSnapDir, { allowEqual: false, mustExist: true });
      const buf = await fsp.readFile(realSrc);
      await atomicWriteFileAsync(dest, buf);
      restored.push(fileName);
    } else if (fs.existsSync(dest)) {
      await fsp.unlink(dest).catch(() => {});
    }
  }

  const knowSnapDir = path.join(realSnapDir, 'knowledge');
  if (fs.existsSync(knowSnapDir)) {
    const realKnowSnap = assertPathInside(knowSnapDir, realSnapDir, { allowEqual: false, mustExist: true });
    const entries = await fsp.readdir(realKnowSnap, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const realSrc = assertPathInside(path.join(realKnowSnap, ent.name), realKnowSnap, {
        allowEqual: false,
        mustExist: true,
      });
      const buf = await fsp.readFile(realSrc);
      await atomicWriteFileAsync(path.join(dataDir, 'knowledge', ent.name), buf);
      restored.push(`knowledge/${ent.name}`);
    }
  }

  const projSnapDir = path.join(realSnapDir, 'projects');
  if (fs.existsSync(projSnapDir)) {
    const realProjSnap = assertPathInside(projSnapDir, realSnapDir, { allowEqual: false, mustExist: true });
    const projDirs = await fsp.readdir(realProjSnap, { withFileTypes: true }).catch(() => []);
    const resolvedDataDir = path.resolve(dataDir);
    for (const pd of projDirs) {
      if (!pd.isDirectory() || pd.name.includes('..')) continue;
      const projSrc = assertPathInside(path.join(realProjSnap, pd.name), realProjSnap, { allowEqual: false, mustExist: true });
      const items = await fsp.readdir(projSrc, { withFileTypes: true }).catch(() => []);
      for (const it of items) {
        if (it.isFile()) {
          const realSrc = assertPathInside(path.join(projSrc, it.name), projSrc, { allowEqual: false, mustExist: true });
          const dstPath = assertPathInside(path.join(resolvedDataDir, 'projects', pd.name, it.name), resolvedDataDir, { allowEqual: false });
          const buf = await fsp.readFile(realSrc);
          await atomicWriteFileAsync(dstPath, buf);
          restored.push(`projects/${pd.name}/${it.name}`);
        } else if (it.isDirectory() && ['planers', 'decisions'].includes(it.name)) {
          const subSrc = assertPathInside(path.join(projSrc, it.name), projSrc, { allowEqual: false, mustExist: true });
          const subItems = await fsp.readdir(subSrc, { withFileTypes: true }).catch(() => []);
          for (const si of subItems) {
            if (!si.isFile()) continue;
            const realSrc = assertPathInside(path.join(subSrc, si.name), subSrc, { allowEqual: false, mustExist: true });
            const dstPath = assertPathInside(path.join(resolvedDataDir, 'projects', pd.name, it.name, si.name), resolvedDataDir, { allowEqual: false });
            const buf = await fsp.readFile(realSrc);
            await atomicWriteFileAsync(dstPath, buf);
            restored.push(`projects/${pd.name}/${it.name}/${si.name}`);
          }
        }
      }
    }
  }

  return { ok: true, backupId, restored };
}
