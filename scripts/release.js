// Organise built Linux artifacts from dist-release/ into release/ubuntu/ with
// the naming <Name>_<version>_<YYYYMMDDHHMM> and a per-OS readme.
// Build first:  npm run dist:linux
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const NAME = 'LiteEditor';
const version = pkg.version.replace(/-alpha$/, '');     // 1.0.11-alpha -> 1.0.11
const distDir = path.join(root, 'dist-release');

const d = new Date();
const p = (n) => String(n).padStart(2, '0');
const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
const human = `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;

function newest(re) {
  if (!fs.existsSync(distDir)) return null;
  const files = fs.readdirSync(distDir).filter((f) => re.test(f))
    .map((f) => ({ f, m: fs.statSync(path.join(distDir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files.length ? files[0].f : null;
}
function place(srcName, osDir, ext, readme) {
  if (!srcName) { console.log(`  пропуск ${osDir}: артефакт не найден в dist-release/`); return; }
  const outDir = path.join(root, 'release', osDir);
  fs.mkdirSync(outDir, { recursive: true });
  const target = `${NAME}_${version}_${stamp}${ext}`;
  fs.copyFileSync(path.join(distDir, srcName), path.join(outDir, target));
  fs.writeFileSync(path.join(outDir, 'readme.md'), readme(target));
  console.log(`  ${osDir}/${target}`);
}

const ubuntuReadme = (file) => `# LiteEditor ${version} — Ubuntu (x64)

Собрано: ${human}. Версия: \`alpha v${version}\`.

## Установка
Двойной клик по \`${file}\` (откроется «Установка приложений») — или в терминале:

\`\`\`bash
sudo dpkg -i "${file}"
sudo apt -f install      # если ругнётся на зависимости
\`\`\`

## Запуск
Иконка **LiteEditorAI** в меню приложений, либо команда \`liteeditor-ai\` в терминале.
Установленный \`.deb\` работает с включённой песочницей Chromium и аппаратным ускорением GPU (для запуска в VM/контейнере без GPU или userns доступны \`LITE_NO_GPU=1\` и \`ELECTRON_DISABLE_SANDBOX=1\` / \`--no-sandbox\`).

## Удаление
\`\`\`bash
sudo apt remove liteeditor-ai
\`\`\`

Требуется Ubuntu 22.04+/64-бит.
`;

console.log(`release ${NAME} v${version} (${stamp}):`);
place(newest(/\.deb$/), 'ubuntu', '.deb', ubuntuReadme);
place(newest(/\.tar\.gz$/), 'ubuntu', '-linux-x64.tar.gz', ubuntuReadme);
console.log('готово.');
