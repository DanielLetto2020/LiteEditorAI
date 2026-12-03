export const SESSION_RUN_TYPES = new Set(['research']);
export const ALL_EDGE_KINDS = new Set([
  'branch',
  'deepen',
  'hybrid',
]);

function cleanRelPathList(rawList = [], limit = 30) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const clean = String(item || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.startsWith('.git/')) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

export function normalizeTargetFiles(rawFiles = []) {
  return cleanRelPathList(rawFiles, 40);
}

/**
 * Проверяет, пересекаются ли или не заданы targetFiles у двух узлов (для безопасного параллелизма).
 */
export function hasTargetFilesConflict(nodeA = {}, nodeB = {}) {
  const filesA = normalizeTargetFiles(nodeA?.targetFiles);
  const filesB = normalizeTargetFiles(nodeB?.targetFiles);
  if (!filesA.length || !filesB.length) return true;
  for (const a of filesA) {
    const aNorm = a.replace(/\/+$/, '');
    for (const b of filesB) {
      const bNorm = b.replace(/\/+$/, '');
      if (aNorm === bNorm) return true;
      if (aNorm.startsWith(`${bNorm}/`) || bNorm.startsWith(`${aNorm}/`)) return true;
    }
  }
  return false;
}
