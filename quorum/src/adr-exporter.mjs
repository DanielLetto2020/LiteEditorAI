import fs from 'node:fs';
import path from 'node:path';
import { makeError } from './errors.mjs';
import { assertPathInside, atomicWriteFileAsync } from './fs-utils.mjs';

const CYR_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

export function slugifyAdrTitle(title = '') {
  const translit = String(title || '')
    .toLowerCase()
    .split('')
    .map((ch) => (CYR_MAP[ch] !== undefined ? CYR_MAP[ch] : ch))
    .join('');
  const slug = translit
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'decision';
}

export function findNextAdrNumber(decisionsDir) {
  if (!decisionsDir || !fs.existsSync(decisionsDir)) return 1;
  let maxNum = 0;
  for (const name of fs.readdirSync(decisionsDir)) {
    const m = /^ADR-(\d+)-/i.exec(name);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > maxNum) maxNum = n;
    }
  }
  return maxNum + 1;
}

export function buildAdrMarkdown({
  number = 1,
  title = 'Архитектурное решение',
  status = 'Accepted',
  date = new Date().toISOString().slice(0, 10),
  context = '',
  decision = '',
  rationale = '',
  alternatives = [],
  metrics = [],
  trace = {},
} = {}) {
  const numPad = String(Math.max(1, Number(number) || 1)).padStart(3, '0');
  const lines = [
    `# ADR-${numPad}: ${String(title || '').trim()}`,
    '',
    `- **Статус:** ${status}`,
    `- **Дата:** ${date}`,
    '',
    '## Контекст',
    String(context || 'Решение принято по результатам анализа команды.').trim(),
    '',
    '## Решение',
    String(decision || title || '').trim(),
  ];

  if (rationale) {
    lines.push('', '## Обоснование', String(rationale).trim());
  }

  if (Array.isArray(metrics) && metrics.length > 0) {
    lines.push('', '## Метрики и бенчмарки');
    for (const m of metrics) {
      if (typeof m === 'string') lines.push(`- ${m}`);
      else if (m?.label) lines.push(`- **${m.label}:** ${m.value ?? ''}`);
    }
  }

  if (Array.isArray(alternatives) && alternatives.length > 0) {
    lines.push('', '## Рассмотренные альтернативы и отклонённое');
    for (const alt of alternatives) {
      if (typeof alt === 'string') lines.push(`- ${alt}`);
      else if (alt?.idea || alt?.title) {
        lines.push(`- **${alt.idea || alt.title}:** ${alt.reason || 'Отклонено'}`);
      }
    }
  }

  const traceRows = [
    trace.missionId ? `- **Mission ID:** \`${trace.missionId}\`` : '',
    trace.departmentName || trace.departmentId
      ? `- **Отдел:** ${trace.departmentName ? `${trace.departmentName} ` : ''}${trace.departmentId ? `\`${trace.departmentId}\`` : ''}`
      : '',
    Array.isArray(trace.departmentChain) && trace.departmentChain.length
      ? `- **Цепочка отделов:** ${trace.departmentChain.map((d) => `\`${d}\``).join(' → ')}`
      : '',
    trace.labId ? `- **Lab ID:** \`${trace.labId}\`${trace.labTitle ? ` (${trace.labTitle})` : ''}` : '',
    Array.isArray(trace.nodeIds) && trace.nodeIds.length
      ? `- **Node IDs:** ${trace.nodeIds.map((id) => `\`${id}\``).join(', ')}`
      : trace.nodeId
        ? `- **Node ID:** \`${trace.nodeId}\``
        : '',
    trace.sessionId ? `- **Session ID:** \`${trace.sessionId}\`` : '',
    trace.swarmId ? `- **Run ID:** \`${trace.swarmId}\`` : '',
    trace.branchName ? `- **Branch:** \`${trace.branchName}\`` : '',
    trace.commitHash ? `- **Commit SHA:** \`${trace.commitHash}\`` : '',
  ].filter(Boolean);

  if (traceRows.length > 0) {
    lines.push('', '## Трассируемость', ...traceRows);
  }

  return `${lines.join('\n')}\n`;
}

export async function writeProjectAdr({
  repoPath = '',
  storageDir = '',
  writeToRepo = false,
  title,
  status = 'Accepted',
  date = new Date().toISOString().slice(0, 10),
  context = '',
  decision = '',
  rationale = '',
  alternatives = [],
  metrics = [],
  trace = {},
} = {}) {
  const useCentralized = Boolean(storageDir && !writeToRepo);
  const rawRoot = String(useCentralized ? storageDir : repoPath || '').trim();
  if (!rawRoot) {
    throw makeError('Не указан каталог проекта или хранилища для записи ADR', 400);
  }
  const baseRoot = path.resolve(rawRoot);
  const decisionsDir = useCentralized
    ? path.join(baseRoot, 'decisions')
    : path.join(baseRoot, 'docs', 'decisions');
  const number = findNextAdrNumber(decisionsDir);
  const numPad = String(number).padStart(3, '0');
  const slug = slugifyAdrTitle(title);
  const fileName = `ADR-${numPad}-${slug}.md`;
  const targetPath = assertPathInside(path.join(decisionsDir, fileName), baseRoot, { allowEqual: false });
  const markdown = buildAdrMarkdown({
    number,
    title,
    status,
    date,
    context,
    decision,
    rationale,
    alternatives,
    metrics,
    trace,
  });

  await atomicWriteFileAsync(targetPath, markdown);
  const relativePath = useCentralized
    ? `.quorum/decisions/${fileName}`
    : path.join('docs', 'decisions', fileName).split(path.sep).join('/');
  return {
    ok: true,
    number,
    fileName,
    relativePath,
    fullPath: targetPath,
    centralized: useCentralized,
    markdown,
  };
}
