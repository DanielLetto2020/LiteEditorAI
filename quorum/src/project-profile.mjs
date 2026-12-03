import fs from 'node:fs';
import path from 'node:path';

/**
 * Load optional `.quorum.json` project profile from target repository root.
 */
export function loadProjectProfile(repoPath) {
  const cleanRepo = String(repoPath || '').trim();
  if (!cleanRepo) return null;
  const profilePath = path.join(path.resolve(cleanRepo), '.quorum.json');
  if (!fs.existsSync(profilePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const normList = (arr, limit = 24) =>
      Array.isArray(arr) ? [...new Set(arr.map((v) => String(v || '').trim()).filter(Boolean))].slice(0, limit) : [];
    return {
      stack: String(raw.stack || '').trim().slice(0, 80),
      verifyCommand: String(raw.verifyCommand || '').trim().slice(0, 240),
      ignorePaths: normList(raw.ignorePaths, 40),
      commitPolicy: String(raw.commitPolicy || '').trim().slice(0, 120),
      defaultDepartment: String(raw.defaultDepartment || '').trim().slice(0, 64),
      enabledRoles: normList(raw.enabledRoles, 24),
      disabledRoles: normList(raw.disabledRoles, 24),
    };
  } catch {
    return null;
  }
}

export function isRoleAllowedByProfile(roleId, alias, profile) {
  if (!profile) return true;
  const rid = String(roleId || '').trim().toLowerCase();
  const al = String(alias || '').trim().toLowerCase();
  const match = (list) =>
    list.some((item) => {
      const clean = item.toLowerCase();
      return clean === rid || clean === al || clean.replace(/^@+/, '') === rid;
    });
  if (Array.isArray(profile.disabledRoles) && profile.disabledRoles.length > 0 && match(profile.disabledRoles)) {
    return false;
  }
  if (Array.isArray(profile.enabledRoles) && profile.enabledRoles.length > 0) {
    return match(profile.enabledRoles);
  }
  return true;
}
