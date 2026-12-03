import fsp from 'node:fs/promises';
import path from 'node:path';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const PROJECT_TEMPLATES = {
  blank: {
    id: 'blank',
    label: 'Пустой проект (только README)',
    description: 'Минимальный git-репозиторий без привязанного стека',
    verifyCommand: '',
    files: (displayName, desc) => ({
      'README.md': `# ${displayName}\n\n${desc || 'Новый проект, созданный в Quorum Office.'}\n`,
      '.gitignore': 'node_modules/\n.DS_Store\n.env\n',
    }),
  },
  'static-web': {
    id: 'static-web',
    label: 'Статический сайт (HTML + CSS + JS)',
    description: 'Готовая база с адаптивной разметкой без CORS/сборщика и встроенным превью',
    verifyCommand: 'node --check js/app.js',
    files: (displayName, desc) => {
      const safeTitle = escapeHtml(displayName || 'Project');
      const safeDesc = escapeHtml(desc || 'Стартовый макет проекта готов к доработке командой.');
      return {
        'README.md': `# ${displayName}\n\n${desc || 'Веб-проект на чистом HTML/CSS/JS.'}\n`,
        '.gitignore': 'node_modules/\n.DS_Store\n.env\n',
        'index.html': `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle}</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <main class="container">
    <h1>${safeTitle}</h1>
    <p>${safeDesc}</p>
  </main>
  <script defer src="js/app.js"></script>
</body>
</html>
`,
      'styles.css': `:root { --bg: #faf9f6; --fg: #18181b; --accent: #2563eb; }
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; }
.container { max-width: 960px; margin: 48px auto; padding: 0 20px; }
`,
      'js/app.js': `(function () {
  'use strict';
  document.documentElement.dataset.ready = 'true';
})();
`,
      };
    },
  },
  'node-esm': {
    id: 'node-esm',
    label: 'Node.js 24 ESM + node:test',
    description: 'Лёгкий Node.js ESM проект со встроенным test runner',
    verifyCommand: 'node --test',
    files: (displayName, desc) => ({
      'README.md': `# ${displayName}\n\n${desc || 'Модульный проект на Node.js ESM.'}\n\n\`\`\`bash\nnode --test\n\`\`\`\n`,
      '.gitignore': 'node_modules/\n.DS_Store\n.env\n',
      'package.json': JSON.stringify(
        {
          name: displayName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'quorum-project',
          version: '0.1.0',
          type: 'module',
          scripts: { test: 'node --test', start: 'node src/index.mjs' },
        },
        null,
        2
      ) + '\n',
      'src/index.mjs': `export function greet(name = 'Quorum') {\n  return \`Hello, \${name}!\`;\n}\n`,
      'tests/index.test.mjs': `import assert from 'node:assert/strict';\nimport { describe, it } from 'node:test';\nimport { greet } from '../src/index.mjs';\n\ndescribe('greet', () => {\n  it('greets cleanly', () => {\n    assert.equal(greet('Team'), 'Hello, Team!');\n  });\n});\n`,
    }),
  },
  'python-app': {
    id: 'python-app',
    label: 'Python + unittest',
    description: 'Аккуратная структура Python-приложения со стандартными тестами',
    verifyCommand: 'python3 -m unittest discover -s tests',
    files: (displayName, desc) => ({
      'README.md': `# ${displayName}\n\n${desc || 'Python-проект со стандартными unittest тестами.'}\n`,
      '.gitignore': '__pycache__/\n.venv/\n*.pyc\n.env\n',
      'src/__init__.py': '',
      'src/main.py': `def health() -> dict:\n    return {"ok": True, "service": ${JSON.stringify(String(displayName || 'Project'))}}\n`,
      'tests/test_main.py': `import unittest\nfrom src.main import health\n\n\nclass HealthTest(unittest.TestCase):\n    def test_health(self):\n        self.assertTrue(health()["ok"])\n`,
    }),
  },
};

export async function scaffoldProjectTemplate(targetDir, { templateId = 'blank', displayName = 'Project', description = '' } = {}) {
  const tpl = PROJECT_TEMPLATES[templateId] || PROJECT_TEMPLATES.blank;
  const filesMap = tpl.files(displayName, description);
  const filesCreated = [];

  for (const [relPath, content] of Object.entries(filesMap)) {
    const absPath = path.join(targetDir, relPath);
    await fsp.mkdir(path.dirname(absPath), { recursive: true });
    await fsp.writeFile(absPath, content, 'utf8');
    filesCreated.push(relPath);
  }

  return {
    templateId: tpl.id,
    verifyCommand: tpl.verifyCommand || '',
    filesCreated,
  };
}
