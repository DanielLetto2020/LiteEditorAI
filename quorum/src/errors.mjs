import path from 'node:path';
import { loadConfig } from './config.mjs';

export const INCUBATOR_PROJECT_ID = 'quorum-incubator';

export function resolveIncubatorDir(cfg = loadConfig()) {
  return path.resolve(cfg.dataDir, 'incubator');
}

export function makeError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function formatTimeLabel(isoStr) {
  try {
    return new Intl.DateTimeFormat('ru-RU', {
      timeZone: 'Europe/Moscow',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(isoStr));
  } catch {
    return String(isoStr || '').slice(11, 19);
  }
}

export function sanitizeBranchName(rawBranch, repoName = 'site') {
  const cleaned = String(rawBranch || '')
    .trim()
    .replace(/[^a-zA-Z0-9/_.-]+/g, '-')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.\.+/g, '.');
  const fallback = `quorum/${repoName.replace(/[^a-zA-Z0-9_-]+/g, '-') || 'site'}`;
  if (!cleaned || ['main', 'master', 'head'].includes(cleaned.toLowerCase())) {
    return fallback;
  }
  return cleaned;
}
