// LiteEditor — stateless DOM/UI helpers shared by the core and the modules.
// No imports from renderer.js (keeps the dependency graph a DAG: ui.js ← modules ← core).
// Everything here is pure DOM: no core state, no window.lite calls.

// Единые точки вывода текста (тосты, confirm/prompt) переводят свои аргументы сами —
// поэтому сообщения всех модулей локализуются без правок в самих модулях.
import { t } from './i18n.js';

const $ = (sel) => document.querySelector(sel);

// Расширение → id языка highlight.js (только из lite-набора common). Неизвестное → null (без подсветки).
const DIFF_LANGS = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript', py: 'python', rb: 'ruby', go: 'go',
  rs: 'rust', java: 'java', php: 'php', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp',
  cs: 'csharp', kt: 'kotlin', swift: 'swift', lua: 'lua', pl: 'perl',
  json: 'json', css: 'css', scss: 'scss', less: 'less', html: 'xml', htm: 'xml',
  xml: 'xml', svg: 'xml', md: 'markdown', markdown: 'markdown', sql: 'sql',
  sh: 'bash', bash: 'bash', zsh: 'bash', yml: 'yaml', yaml: 'yaml', ini: 'ini',
  toml: 'ini', make: 'makefile', dockerfile: 'dockerfile', r: 'r',
};
// Язык по имени файла или строке заголовка диффа ('+++ b/path.ext\t...').
function langForName(s) {
  if (!s) return null;
  const name = String(s).replace(/^[+-]{3}\s+/, '').split('\t')[0].trim();
  const m = name.match(/\.([a-zA-Z0-9]+)$/);
  return (m && DIFF_LANGS[m[1].toLowerCase()]) || null;
}
// highlight.js (~390 КБ с набором common) грузится лениво: в окне редактора он нужен только диффам,
// а раньше разбирался при каждом старте каждого окна. Загрузка стартует в простое после запуска
// (preloadHighlighter) или при первой нужде; пока не загружен — код без подсветки, и renderDiffInto
// перерисует дифф, когда подсветка приедет.
let hljs = null;
let hljsLoading = null;
function loadHighlighter() {
  if (!hljsLoading) hljsLoading = import('highlight.js/lib/common').then((m) => { hljs = m.default; return hljs; });
  return hljsLoading;
}
export function preloadHighlighter() {
  const go = () => { loadHighlighter().catch(() => {}); };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(go, { timeout: 5000 }); else setTimeout(go, 2000);
}
// Подсветить кусок кода (sanitized HTML от hljs); при неизвестном языке/ошибке вернуть null.
function highlightCode(text, lang) {
  if (!lang || !text || !hljs || !hljs.getLanguage(lang)) return null;
  try { return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; }
  catch (_) { return null; }
}

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
// basename that survives both POSIX and Windows separators (for the Windows build).
export function baseName(p) { return String(p).split(/[\\/]/).filter(Boolean).pop() || String(p); }
/** @param {string} html @returns {SVGSVGElement} */
export function svgEl(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return /** @type {SVGSVGElement} */ (t.content.firstChild);
}
// ---------------------------------------------------------------- file-type glyphs
// Значки типов файлов для деревьев (вивер + «Удалённые хосты»): форма одна, тип различается
// цветом — как в деревьях IDE. Цвета намеренно вне темы: это опознавательный признак языка,
// одинаковый во всех темах (та же логика, что у подсветки синтаксиса).
const EXT_COLORS = {
  js: '#e8d44d', jsx: '#e8d44d', mjs: '#e8d44d', cjs: '#e8d44d',
  ts: '#4a9be0', tsx: '#4a9be0',
  py: '#5fa6dd', json: '#cbcb41', md: '#9fb3a9', markdown: '#9fb3a9',
  html: '#e3733b', htm: '#e3733b', css: '#9b6bd6', scss: '#cf6ba0', sass: '#cf6ba0', less: '#6d80c4',
  png: '#b07cd6', jpg: '#b07cd6', jpeg: '#b07cd6', gif: '#b07cd6', webp: '#b07cd6', svg: '#ffb13b',
  sh: '#89e051', bash: '#89e051', zsh: '#89e051', yml: '#dd6c6c', yaml: '#dd6c6c', toml: '#b07a4a',
  lock: '#7a8a82', txt: '#9fb3a9', env: '#e2c08d', sql: '#e38f3b', vue: '#41b883', svelte: '#ff3e00',
  go: '#4ad0e0', rs: '#dd8855', php: '#8892bf', rb: '#cc342d', java: '#e07c3e', kt: '#a97bff', swift: '#f05138',
  c: '#6f9ad3', h: '#6f9ad3', cpp: '#6f9ad3', cc: '#6f9ad3', cs: '#58b05c', lua: '#5382e8', xml: '#e37933',
  conf: '#e2c08d', ini: '#e2c08d', log: '#7a8a82', zip: '#c0a060', gz: '#c0a060', tar: '#c0a060',
};
/** Расширение в нижнем регистре без точки ('app.JS' → 'js'); без расширения → ''. */
export function extOf(name) { if (!name) return ''; const i = String(name).lastIndexOf('.'); return i > 0 ? String(name).slice(i + 1).toLowerCase() : ''; }
function colorFor(name) { return EXT_COLORS[extOf(name)] || '#8aa79a'; }
/** @type {Map<string, SVGSVGElement>} */
const _fileProto = new Map();
/** Значок файла, окрашенный по расширению имени (кэшируется по цвету, отдаётся клон узла). */
export function fileTypeSvg(name) {
  const c = colorFor(name);
  let proto = _fileProto.get(c);
  if (!proto) {
    proto = svgEl(`<svg class="ti" viewBox="0 0 16 16" width="14" height="14">
    <path fill="${c}" opacity="0.95" d="M3.5 1.4h5.1L13 5.3v9.3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V2.4a1 1 0 0 1 1-1z"/>
    <path fill="#06120c" opacity="0.4" d="M8.6 1.4 13 5.3H9.1a.5.5 0 0 1-.5-.5z"/></svg>`);
    _fileProto.set(c, proto);
  }
  return /** @type {SVGSVGElement} */ (proto.cloneNode(true));
}
/** @type {Map<number, SVGSVGElement>} */
const _folderProto = new Map();
/** Значок папки цвета акцента («Оформление»): открытая — светлее закрытой. */
export function folderTypeSvg(open) {
  const k = open ? 1 : 0;
  let proto = _folderProto.get(k);
  if (!proto) {
    const c = open ? 'var(--green-bright)' : 'var(--green)';
    proto = svgEl(`<svg class="ti" viewBox="0 0 16 16" width="14" height="14">
    <path style="fill:${c}" d="M1.4 3.6h4.2l1.2 1.5H14.6a1 1 0 0 1 1 1v6.4a1 1 0 0 1-1 1H1.4a1 1 0 0 1-1-1V4.6a1 1 0 0 1 1-1z"/></svg>`);
    _folderProto.set(k, proto);
  }
  return /** @type {SVGSVGElement} */ (proto.cloneNode(true));
}
// ---------------------------------------------------------------- icon set
// One consistent line-icon family (Lucide-ish): 24-grid, currentColor stroke, rounded.
// Inner markup only; icon() wraps it. Fill-based glyphs set their own fill/stroke.
// Exported: ядру нужен сам словарь (menuRow проверяет «glyph — имя иконки или текст?»).
export const ICONS = {
  star: '<path d="M12 3.2l2.6 5.27 5.82.85-4.21 4.1.99 5.79L12 16.48 6.8 19.21l.99-5.79-4.21-4.1 5.82-.85z"/>',
  users: '<path d="M16 19v-1.5a4 4 0 0 0-4-4H6.5a4 4 0 0 0-4 4V19"/><circle cx="9.25" cy="7" r="3.5"/><path d="M21.5 19v-1.5a4 4 0 0 0-3-3.87"/><path d="M16.5 3.63a4 4 0 0 1 0 7.74"/>',
  'dots-v': '<circle cx="12" cy="5" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.5" fill="currentColor" stroke="none"/>',
  'chevron-right': '<path d="M9 5l7 7-7 7"/>',
  'chevron-down': '<path d="M5 9l7 7 7-7"/>',
  'chevron-up': '<path d="M5 15l7-7 7 7"/>',
  'chevron-left': '<path d="M15 5l-7 7 7 7"/>',
  pencil: '<path d="M4 20h4L18.5 9.5a2 2 0 0 0-2.83-2.83L5 17v3z"/><path d="M13.5 6.5l4 4"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  'eye-off': '<path d="M4 4l16 16"/><path d="M9.9 5.2A9.3 9.3 0 0 1 12 5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-3 3.6M6.4 7.4A16 16 0 0 0 2.5 12S6 18.5 12 18.5a8.7 8.7 0 0 0 3.5-.7"/><path d="M9.8 9.9a3 3 0 0 0 4.2 4.2"/>',
  note: '<path d="M5.5 3.5h8L19 9v10.5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z"/><path d="M13 3.5V9h5.5"/><path d="M8 13h7M8 16.5h4.5"/>',
  git: '<circle cx="6.5" cy="6" r="2.3"/><circle cx="6.5" cy="18" r="2.3"/><circle cx="17.5" cy="9" r="2.3"/><path d="M6.5 8.3v7.4M17.5 11.3c0 3.2-3.3 3.9-6.4 3.9"/>',
  // «Граф Git»: две дорожки снизу вверх, правая ответвляется от левой и уходит вбок, потом вверх
  gitgraph: '<path d="M7 21V3"/><path d="M7 17c0-3 10-3 10-6V3"/><circle cx="7" cy="7" r="2" fill="currentColor"/><circle cx="17" cy="7" r="2" fill="currentColor"/><circle cx="7" cy="17" r="2" fill="currentColor"/>',
  tag: '<path d="M3.5 12.3V4.5a1 1 0 0 1 1-1h7.8l8.2 8.2a1.4 1.4 0 0 1 0 2l-6.6 6.6a1.4 1.4 0 0 1-2 0z"/><circle cx="8.3" cy="8.3" r="1.4"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2H18.5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2z"/>',
  palette: '<path d="M12 3a9 9 0 1 0 0 18c1.2 0 2-.9 2-2 0-.6-.3-1-.6-1.4-.3-.4-.6-.8-.6-1.3 0-.9.7-1.6 1.6-1.6H16a5 5 0 0 0 5-5c0-3.6-3.6-6.7-9-6.7z"/><circle cx="7.5" cy="11" r="1" fill="currentColor" stroke="none"/><circle cx="11" cy="7.5" r="1" fill="currentColor" stroke="none"/><circle cx="15.5" cy="8.5" r="1" fill="currentColor" stroke="none"/>',
  'arrow-right': '<path d="M4 12h15M13 6l6 6-6 6"/>',
  archive: '<rect x="3.5" y="4.5" width="17" height="4" rx="1"/><path d="M5 8.5v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-10M10 12h4"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/>',
  // замок «защитить версию от ротации» в истории CLAUDE.md (Lucide lock / unlock)
  lock: '<rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  unlock: '<rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 7.4-2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M20 11.5a8 8 0 1 0-2.1 6.1"/><path d="M20 4.5v6h-6"/>',
  save: '<path d="M5.5 4.5h10L20 9v10.5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1z"/><path d="M8 4.5v4.5h7M8 20v-5.5h8V20"/>',
  diff: '<path d="M12 4.5v7M8.5 8h7M6 19h12"/>',
  maximize: '<path d="M4 9V5.5a1 1 0 0 1 1-1H9M20 9V5.5a1 1 0 0 0-1-1H15M4 15v3.5a1 1 0 0 0 1 1H9M20 15v3.5a1 1 0 0 1-1 1H15"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M7 10l3 2.5-3 2.5M13 15h4"/>',
  columns: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M13 4.5v15"/>',
  eraser: '<path d="M15.5 5l3.5 3.5a1.8 1.8 0 0 1 0 2.6L12 18.5H7l-2.5-2.5a1.8 1.8 0 0 1 0-2.6l8.4-8.4a1.8 1.8 0 0 1 2.6 0z"/><path d="M8.5 11.5l4 4M5 20.5h14"/>',
  trash: '<path d="M4.5 7h15M9.5 7V4.8a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1V7M6.5 7l.8 12.2a1 1 0 0 0 1 .95h7.4a1 1 0 0 0 1-.95L18.5 7"/>',
  search: '<circle cx="11" cy="11" r="6.3"/><path d="M20 20l-3.8-3.8"/>',
  check: '<path d="M5 12.5l4.2 4.2L19 7"/>',
  download: '<path d="M12 4v10.5M8 11l4 4 4-4M5 19.5h14"/>',
  upload: '<path d="M12 20V9.5M8 13l4-4 4 4M5 4.5h14"/>',
  sliders: '<path d="M4 8h9M17 8h3M4 16h3M11 16h9"/><circle cx="15" cy="8" r="2.1"/><circle cx="9" cy="16" r="2.1"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5.5a2 2 0 0 1 2-2H16"/>',
  play: '<path d="M7 5l12 7-12 7z" fill="currentColor" stroke="none"/>',
  paperclip: '<path d="M20 11.5l-8 8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.8 1.8 0 0 1-2.5-2.5l7.8-7.8"/>',
  'dots-h': '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
  'list-tree': '<path d="M9 5h11M12 12h8M15 19h5"/><path d="M4.5 4v13.5a1.5 1.5 0 0 0 1.5 1.5h6"/><path d="M6 11.5h4.5"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  skip: '<path d="M6 5l9 7-9 7z" fill="currentColor" stroke="none"/><rect x="16.5" y="5" width="2.4" height="14" rx="1" fill="currentColor" stroke="none"/>',
  compress: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  warning: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  file: '<path d="M6 3.5h7L18.5 9v10.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z"/><path d="M12.5 3.5V9H18"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 2.6 14.6 0 17M12 3.5c-2.6 2.4-2.6 14.6 0 17"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  clipboard: '<rect x="6" y="4.5" width="12" height="16" rx="2"/><rect x="9" y="3" width="6" height="3.4" rx="1"/>',
  chat: '<path d="M4.5 5.5h15a1 1 0 0 1 1 1v8.5a1 1 0 0 1-1 1H9.5L5 19.5V16a1 1 0 0 1-1-1V6.5a1 1 0 0 1 .5-1z"/><path d="M8 9.5h8M8 12.5h5"/>',
  quorum: '<circle cx="12" cy="5.5" r="2.2"/><circle cx="6" cy="17" r="2.2"/><circle cx="18" cy="17" r="2.2"/><path d="M10.8 7.4L7.2 15.1M13.2 7.4l3.6 7.7M8.2 17h7.6"/>',
  key: '<circle cx="8" cy="15" r="3.5"/><path d="M10.5 12.5L19 4M16 7l2.5 2.5M14 9l2.5 2.5"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
  pause: '<rect x="7" y="5" width="3.4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.6" y="5" width="3.4" height="14" rx="1" fill="currentColor" stroke="none"/>',
  volume: '<path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z" fill="currentColor" stroke="none"/><path d="M15.8 9.2a4 4 0 0 1 0 5.6"/><path d="M18.4 6.6a7.6 7.6 0 0 1 0 10.8"/>',
  box: '<path d="M12 2.8l8.2 4.6v9.2L12 21.2 3.8 16.6V7.4z"/><path d="M3.8 7.4l8.2 4.6 8.2-4.6M12 12v9.2"/>',
  layers: '<path d="M12 3l8.5 4.5L12 12 3.5 7.5z"/><path d="M3.5 12L12 16.5 20.5 12M3.5 16.5L12 21l8.5-4.5"/>',
  database: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.66 3.13 3 7 3s7-1.34 7-3V6"/><path d="M5 12c0 1.66 3.13 3 7 3s7-1.34 7-3"/>',
  rabbit: '<path d="M13 16a3 3 0 0 1 2.24 5"/><path d="M18 12h.01"/><path d="M18 21h-8a4 4 0 0 1-4-4 7 7 0 0 1 7-7h.2L9.6 6.4a1 1 0 1 1 2.8-2.8L15.8 7h.2c3.3 0 6 2.7 6 6v1a2 2 0 0 1-2 2h-1a3 3 0 0 0-3 3"/><path d="M20 8.54V4a2 2 0 1 0-4 0v3"/><path d="M7.612 12.524a3 3 0 1 0-1.6 4.3"/>',
  kafka: '<circle cx="17.5" cy="5" r="2.5"/><circle cx="17.5" cy="19" r="2.5"/><circle cx="6" cy="12" r="2.5"/><path d="M8.2 10.8l7-4.3"/><path d="M8.2 13.2l7 4.3"/>',
  jira: '<path d="M12 2.8l8.4 8.4a1.2 1.2 0 0 1 0 1.7L12 21.2l-8.4-8.3a1.2 1.2 0 0 1 0-1.7z"/><path d="M12 8.2l3.9 3.85L12 15.9l-3.9-3.85z"/>',
  power: '<path d="M12 4v8"/><path d="M7.5 7.5a6.5 6.5 0 1 0 9 0"/>',
  flag: '<path d="M6 21V4.5h11l-2 4 2 4H6"/>',
  graph: '<rect x="3" y="4" width="6" height="5" rx="1.5"/><rect x="3" y="15" width="6" height="5" rx="1.5"/><rect x="15" y="9.5" width="6" height="5" rx="1.5"/><path d="M9 6.5h2.5a1.5 1.5 0 0 1 1.5 1.5v2.5M9 17.5h2.5a1.5 1.5 0 0 0 1.5-1.5v-2.5M13 12h2"/>',
  help: '<circle cx="12" cy="12" r="8.5"/><path d="M9.5 9.3a2.6 2.6 0 1 1 3.6 2.4c-.85.35-1.1 1-1.1 1.8"/><circle cx="12" cy="16.7" r="1" fill="currentColor" stroke="none"/>',
  scissors: '<circle cx="6" cy="6.5" r="2.4"/><circle cx="6" cy="17.5" r="2.4"/><path d="M8.1 7.9L20 18M8.1 16.1L20 6M13.5 12.4l-1.8 1.6"/>',
  wrench: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.2L4 16.8 7.2 20l5.3-5.3a4 4 0 0 0 5.2-5.4l-2.6 2.6-2.3-.3-.3-2.3z"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="M5 18l4.5-4.5 3 3L16 13l3 3.5"/>',
  braces: '<path d="M8 4.5c-2 0-2.5 1-2.5 3v1.5C5.5 10.5 5 11 3.5 11M3.5 11c1.5 0 2 .5 2 2v3c0 2 .5 3 2.5 3"/><path d="M16 4.5c2 0 2.5 1 2.5 3v1.5c0 1.5.5 2 2 2M20.5 11c-1.5 0-2 .5-2 2v3c0 2-.5 3-2.5 3"/>',
  // --- «Обработка текста»: панель форматирования / закладки / история / формулы ---
  bold: '<path d="M7 5h6.5a3.5 3.5 0 0 1 0 7H7zM7 12h7.5a3.5 3.5 0 0 1 0 7H7z"/>',
  italic: '<path d="M10 5h7M7 19h7M14.5 5l-5 14"/>',
  strikethrough: '<path d="M4 12h16"/><path d="M7.5 8c0-2 2-3.2 4.5-3.2 2 0 3.4.7 4 2M16 15c0 2.2-1.8 3.6-4.6 3.6-2 0-3.5-.6-4.3-1.8"/>',
  heading: '<path d="M6 5v14M18 5v14M6 12h12"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r="1.3" fill="currentColor" stroke="none"/>',
  'list-ordered': '<path d="M10 6h10M10 12h10M10 18h10"/><path d="M4 5h1.4v3.7M3.7 8.7h1.7"/><path d="M3.6 14.4c0-.6.5-1 1.1-1s1.1.4 1.1 1c0 1-2.1 1.4-2.1 2.6h2.2"/>',
  quote: '<path d="M5 5v14M9 8h10M9 12h10M9 16h6"/>',
  link: '<path d="M9.5 14.5l5-5M8 11.5l-1.8 1.8a3.5 3.5 0 0 0 5 5l1.8-1.8M16 12.5l1.8-1.8a3.5 3.5 0 0 0-5-5L11 7.5"/>',
  'external-link': '<path d="M14 4h6v6M20 4l-9 9M20 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4.5"/>',
  table: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17M3.5 14.5h17M9 4.5v15"/>',
  code: '<path d="M9 8l-4 4 4 4M15 8l4 4-4 4"/>',
  bookmark: '<path d="M7 4.5h10a1 1 0 0 1 1 1V20l-6-3.2L6 20V5.5a1 1 0 0 1 1-1z"/>',
  sigma: '<path d="M16.5 5h-9l5 7-5 7h9.5"/>',
  // «Обработка текста» (Obsidian-редизайн, PR #6): тулбар/пилл/сайдбар
  underline: '<path d="M7 5v6a5 5 0 0 0 10 0V5"/><path d="M6 19h12"/>',
  undo: '<path d="M4 9.5h10a5 5 0 0 1 0 10H9"/><path d="M8 5.5l-4 4 4 4"/>',
  redo: '<path d="M20 9.5H10a5 5 0 0 0 0 10h5"/><path d="M16 5.5l4 4-4 4"/>',
  'align-left': '<path d="M4 6h16M4 10h10M4 14h16M4 18h10"/>',
  'align-center': '<path d="M4 6h16M7 10h10M4 14h16M7 18h10"/>',
  'align-right': '<path d="M4 6h16M10 10h10M4 14h16M10 18h10"/>',
  'align-justify': '<path d="M4 6h16M4 10h16M4 14h16M4 18h16"/>',
  'list-ol': '<path d="M10 6h10M10 12h10M10 18h10"/><path d="M4 5h1.4v3.7M3.7 8.7h1.7"/><path d="M3.6 14.4c0-.6.5-1 1.1-1s1.1.4 1.1 1c0 1-2.1 1.4-2.1 2.6h2.2"/>',
  'columns-2': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M12 4.5v15"/>',
  'table-insert': '<rect x="3.5" y="4.5" width="13.5" height="15" rx="2"/><path d="M3.5 9.5H17M9 4.5v15"/><path d="M18.5 14.5v6M15.5 17.5h6"/>',
  panels: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M14.5 4.5v15"/>',
  'drag-handle': '<circle cx="9" cy="6" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.2" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.2" fill="currentColor" stroke="none"/>',
  formula: '<path d="M16.5 5h-9l5 7-5 7h9.5"/>',
  send: '<path d="M20.5 3.5L10.5 13.5"/><path d="M20.5 3.5l-6.5 17-3.5-7.5-7.5-3.5z"/>',
  'obs-new-file': '<path d="M13.5 3.5H7a1 1 0 0 0-1 1v15a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V8z"/><path d="M13.5 3.5V8H18"/><path d="M12 11.5v5M9.5 14h5"/>',
  'obs-new-folder': '<path d="M3.5 6.5a1 1 0 0 1 1-1h4.6l2 2.5h8.4a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z"/><path d="M12 11.5v5M9.5 14h5"/>',
  'obs-sort': '<path d="M11 7h9M11 12h6M11 17h4"/><path d="M6 5v14M3.5 16.5L6 19l2.5-2.5"/>',
  'obs-collapse': '<path d="M6 13.5l6-6 6 6"/><path d="M6 19.5l6-6 6 6"/>',
  history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3.5 4.5v4h4"/><path d="M12 8v4.2l3 1.8"/>',
  minus: '<path d="M5 12h14"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="7.6" r="1" fill="currentColor" stroke="none"/>',
  sparkles: '<path d="M12 4l1.6 4.4L18 10l-4.4 1.6L12 16l-1.6-4.4L6 10l4.4-1.6z"/><path d="M18 14l.8 2.2L21 17l-2.2.8L18 20l-.8-2.2L15 17l2.2-.8z"/>',
  unfold: '<path d="M8 4h8M8 20h8"/><path d="M12 9.5l-2.5-2.5M12 9.5l2.5-2.5"/><path d="M12 14.5l-2.5 2.5M12 14.5l2.5 2.5"/>',
  fold: '<path d="M8 12h8"/><path d="M12 6.5l-2.5 2.5M12 6.5l2.5 2.5"/><path d="M12 17.5l-2.5-2.5M12 17.5l2.5-2.5"/>',
  pin: '<path d="M12 16.5V22M8.5 4.5h7l-1 5 2.5 2.5H7l2.5-2.5z"/>',
  // оболочка «Графит» (v1.1.199+): подвал боковой карточки, чипы нижней полосы, окно синхронизации
  gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  github: '<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/>',
  'panel-left': '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>',
  bell: '<path d="M6.5 9.5a5.5 5.5 0 0 1 11 0c0 5.5 2.5 7 2.5 7H4s2.5-1.5 2.5-7"/><path d="M10.2 20a2 2 0 0 0 3.6 0"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2.5 19.5h19"/>',
  server: '<rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/><path d="M8 7.5h.01M8 16.5h.01"/>',
  swap: '<path d="M7 8h12l-3.5-3.5M17 16H5l3.5 3.5"/>',
  'folder-plus': '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z"/><path d="M12 10.5v5M9.5 13h5"/>',
  cmd: '<path d="M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z"/>',
  keyboard: '<rect x="2.5" y="5.5" width="19" height="13" rx="2"/><path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01M7.5 13h.01M11 13h.01M14.5 13h.01M8 15.5h8"/>',
  square: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  locate: '<circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="2"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>',
  'split-right': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M12 4.5v15"/><path d="M15 9.5h2.5M15 12.5h2.5"/>',
  'wrap-text': '<path d="M4 6h16M4 12h13a3 3 0 1 1 0 6h-5"/><path d="M14 16l-2 2 2 2"/><path d="M4 18h5"/>',
  replace: '<rect x="3.5" y="4" width="11" height="6" rx="1.5"/><rect x="9.5" y="14" width="11" height="6" rx="1.5"/><path d="M6 10v5a2 2 0 0 0 2 2h1.5M18 14V9a2 2 0 0 0-2-2h-1.5"/>',
  filter: '<path d="M4 5h16l-6.2 7.2v5.3l-3.6 2v-7.3z"/>',
  wand: '<path d="M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8L19 13M17.8 6.2L19 5M3 21l9-9M12.2 6.2L11 5"/>',
  'arrow-up': '<path d="M12 19V5M6 11l6-6 6 6"/>',
  'arrow-down': '<path d="M12 5v14M6 13l6 6 6-6"/>',
  'corner-up-left': '<path d="M9 14L4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>',
  'file-text': '<path d="M6 3.5h7L18.5 9v10.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z"/><path d="M12.5 3.5V9H18"/><path d="M8.5 13h7M8.5 16.5h4.5"/>',
  'file-plus': '<path d="M6 3.5h7L18.5 9v10.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z"/><path d="M12.5 3.5V9H18"/><path d="M11.75 11.5v6M8.75 14.5h6"/>',
  edit: '<path d="M4 20h4L18.5 9.5a2 2 0 0 0-2.83-2.83L5 17v3z"/><path d="M13.5 6.5l4 4"/><path d="M13 20h7"/>',
  map: '<path d="M3.5 6.5l5.5-2 6 2 5.5-2v13l-5.5 2-6-2-5.5 2z"/><path d="M9 4.5v13M15 6.5v13"/>',
  bug: '<rect x="7.5" y="8" width="9" height="12" rx="4.5"/><path d="M9.5 8V6.5a2.5 2.5 0 0 1 5 0V8M12 12v8M4 13h3.5M16.5 13H20M5 8.5l2.8 1.8M19 8.5l-2.8 1.8M5 18.5l2.8-1.8M19 18.5l-2.8-1.8"/>',
  plug: '<path d="M12 22v-5"/><path d="M9 8V2M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  tablet: '<rect x="4" y="2.5" width="16" height="19" rx="2"/><path d="M12 18h.01"/>',
  smartphone: '<rect x="6" y="2.5" width="12" height="19" rx="2"/><path d="M12 18h.01"/>',
};
/** @type {Map<string, SVGSVGElement>} */
const _iconProto = new Map();
export function icon(name, size = 16) {
  const key = `${name}:${size}`;
  let proto = _iconProto.get(key);
  if (!proto) {
    proto = svgEl(`<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`);
    _iconProto.set(key, proto);
  }
  return /** @type {SVGSVGElement} */ (proto.cloneNode(true));
}
// Button carrying a single icon (replaces the old emoji-in-textContent buttons).
export function iconBtn(cls, name, title, size) {
  const b = el('button', cls);
  b.appendChild(icon(name, size));
  if (title) b.title = title;
  return b;
}
// Fill the static [data-icon] buttons defined in index.html (titlebar / pane toolbars).
export function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((node) => {
    if (!(node instanceof HTMLElement) || node.querySelector('svg.ic')) return; // already done
    node.appendChild(icon(node.dataset.icon, +node.dataset.iconSize || 16));
  });
}

// ---------------------------------------------------------------- toasts
// Сборщик ошибок фронта: ядро прокидывает сюда lite.log (см. renderer.js), чтобы КАЖДЫЙ
// error-тост любого модуля попадал в лог редактора без правок в модулях. ui.js при этом
// остаётся чистым DOM (window.lite не импортируется — колбэк инъектируется сверху). DAG цел.
let _errSink = null;
export function setErrorSink(fn) { _errSink = typeof fn === 'function' ? fn : null; }

export function toast(msg, opts = {}) {
  // module-kit/GUIDE.md обещает пользовательским модулям kind: 'error', ядро пишет 'err' —
  // принимаем оба, иначе ошибки модулей не красились и не попадали в лог.
  const kind = opts.kind === 'error' ? 'err' : opts.kind;
  if (kind === 'err' && _errSink && !opts.silent) { try { _errSink(String(msg)); } catch (_) {} }  // в лог — исходный текст
  const box = el('div', 'toast' + (kind ? ' ' + kind : ''));
  box.appendChild(el('span', 'toast-msg', t(msg)));
  if (opts.actionLabel) {
    const b = el('button', 'toast-act', t(opts.actionLabel));
    b.onclick = () => { box.remove(); opts.action && opts.action(); };
    box.appendChild(b);
  }
  $('#toasts').appendChild(box);
  requestAnimationFrame(() => box.classList.add('show'));
  setTimeout(() => { box.classList.remove('show'); setTimeout(() => box.remove(), 250); }, opts.ttl || 4000);
}

// Render a unified diff string into a container, line-classed like the viewer's diff.
// fileName (optional) задаёт язык подсветки; иначе берётся из строки '+++ ' в диффе.
export function renderDiffInto(view, text, fileName) {
  // Подсветка ещё не загружена — рисуем без неё и перерисовываем тот же дифф, когда загрузится
  // (если в этом контейнере к тому времени не нарисовали другой).
  if (!hljs) {
    const token = view.__diffToken = {};
    loadHighlighter().then(() => { if (view.__diffToken === token && view.isConnected) renderDiffInto(view, text, fileName); }, () => {});
  } else view.__diffToken = null;
  view.innerHTML = '';
  if (!text || !text.trim()) { view.appendChild(el('div', 'diff-empty', 'Нет изменений относительно HEAD.')); return; }
  let lang = fileName ? langForName(fileName) : null;
  for (const ln of text.split('\n')) {
    let cls = '';
    if (ln.startsWith('@@')) cls = 'hunk';
    else if (ln.startsWith('+++') || ln.startsWith('---') || ln.startsWith('diff ') || ln.startsWith('index ') || ln.startsWith('\\')) {
      cls = 'meta';
      if (!lang && ln.startsWith('+++')) lang = langForName(ln);
    } else if (ln.startsWith('+')) cls = 'add';
    else if (ln.startsWith('-')) cls = 'del';
    const row = el('div', 'diff-line ' + cls);
    if (cls === 'add' || cls === 'del' || cls === '') { // содержимое кода — подсветить, маркер +/-/пробел отдельно
      row.appendChild(el('span', 'diff-mark', ln.slice(0, 1) || ' '));
      const code = el('span', 'diff-code');
      const body = ln.slice(1);
      const hl = highlightCode(body, lang);
      if (hl != null) code.innerHTML = hl; else code.textContent = body;
      row.appendChild(code);
    } else row.textContent = ln || ' ';
    view.appendChild(row);
  }
}

// ---------------------------------------------------------------- modals
// onClose runs on EVERY close path (button, Esc, overlay-click) exactly once — so
// callers can release listeners/refs they attached (e.g. a queue's onChange) without
// leaking when the user dismisses via Esc or backdrop instead of the explicit button.
export function makeModal(innerHtml, onClose) {
  const overlay = el('div', 'modal-overlay');
  const m = el('div', 'modal');
  m.innerHTML = innerHtml;
  m.tabIndex = -1;
  overlay.appendChild(m);
  $('#modal-root').appendChild(overlay);
  // Фокус — в модалку: Esc ловится на m, а открытая кликом по меню модалка оставляла фокус на body
  // (Esc не закрывал), открытая поверх терминала — в xterm (клавиши уходили в PTY под оверлеем).
  // Поле, которое вызывающий фокусирует сам (обычно через setTimeout), перехватит фокус позже.
  const prevFocus = document.activeElement;
  try { m.focus({ preventScroll: true }); } catch (_) {}
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();   // только СВОЙ оверлей — иначе закрытие вложенной модалки снесло бы родителя мимо его close()/onClose (#modal-root:empty прячет контейнер сам)
    // вложенная модалка: вернуть фокус в родительскую, иначе её Esc перестал бы работать
    if (prevFocus instanceof HTMLElement && prevFocus.isConnected && prevFocus.closest('.modal')) { try { prevFocus.focus({ preventScroll: true }); } catch (_) {} }
    if (onClose) { try { onClose(); } catch (_) {} }
  };
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  m.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  return { overlay, m, close };
}
// makeModal закрывает модалку по Esc и по клику мимо неё — в обход вопроса «Закрыть без сохранения?»:
// набранный текст пропадал молча (а Esc жмут рефлекторно — снять выделение, закрыть поиск). Пока есть
// несохранённое (isDirty()), оба пути ведут в ask(). Слушатели в фазе захвата и stopImmediatePropagation —
// срабатывают раньше makeModal и обработчиков полей внутри модалки.
export function guardDirtyClose(overlay, m, isDirty, ask) {
  m.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isDirty()) return;
    e.preventDefault(); e.stopImmediatePropagation(); ask();
  }, true);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target !== overlay || !isDirty()) return;
    e.stopImmediatePropagation(); ask();
  }, true);
}
// Optional middle button (altLabel/onAlt) turns this into a 3-way prompt
// (e.g. Save / Don't save / Cancel).
export function showConfirm(title, text, yesLabel, onYes, altLabel, onAlt) {
  const { m, close } = makeModal(`
    <h2 class="cm-title"></h2>
    <div class="about-desc cm-text"></div>
    <div class="modal-actions">
      <button class="btn" id="cm-no">Отмена</button>
      <button class="btn" id="cm-alt" style="display:none"></button>
      <button class="btn primary" id="cm-yes"></button>
    </div>`);
  m.querySelector('.cm-title').textContent = t(title);
  m.querySelector('.cm-text').textContent = t(text);
  m.querySelector('#cm-yes').textContent = t(yesLabel);
  m.querySelector('#cm-no').onclick = close;
  m.querySelector('#cm-yes').onclick = () => { close(); onYes(); };
  if (altLabel) {
    const alt = m.querySelector('#cm-alt');
    alt.style.display = ''; alt.textContent = t(altLabel);
    alt.onclick = () => { close(); onAlt && onAlt(); };
  }
  setTimeout(() => m.querySelector('#cm-yes').focus(), 30);
}

// small single-input prompt modal; onOk(value) may return {error} to keep the dialog open
export function showPrompt(title, label, initial, onOk) {
  const { m, close } = makeModal(`
    <h2></h2>
    <div class="field"><label></label><input type="text" id="pr-in" autocomplete="off" spellcheck="false"></div>
    <div class="err" id="pr-err"></div>
    <div class="modal-actions"><button class="btn" id="pr-cancel">Отмена</button><button class="btn primary" id="pr-ok">Ок</button></div>`);
  m.querySelector('h2').textContent = t(title);
  m.querySelector('label').textContent = t(label);
  const inp = m.querySelector('#pr-in'); inp.value = initial || '';
  const err = m.querySelector('#pr-err');
  setTimeout(() => { inp.focus(); inp.select(); }, 30);
  m.querySelector('#pr-cancel').onclick = close;
  // Пока асинхронный onOk в работе, повторный Enter/клик «Ок» не должен запускать его ещё раз
  // (двойное создание раздела/ветки/папки).
  let busy = false;
  const ok = async () => {
    if (busy) return;
    const v = inp.value.trim();
    if (!v) { err.textContent = t('Введи имя'); return; }
    busy = true;
    let res;
    try { res = await onOk(v); } finally { busy = false; }
    if (res && res.error) { err.textContent = t(res.error); return; }
    close();
  };
  m.querySelector('#pr-ok').onclick = ok;
  m.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ok(); } });
}

// Fix text typed in the wrong layout (e.g. "ghbdtn" → "привет") by physical key
// position. Direction is auto-detected from which alphabet dominates the text.
const US_RU_BASE = {
  '`': 'ё', q: 'й', w: 'ц', e: 'у', r: 'к', t: 'е', y: 'н', u: 'г', i: 'ш', o: 'щ', p: 'з', '[': 'х', ']': 'ъ',
  a: 'ф', s: 'ы', d: 'в', f: 'а', g: 'п', h: 'р', j: 'о', k: 'л', l: 'д', ';': 'ж', "'": 'э',
  z: 'я', x: 'ч', c: 'с', v: 'м', b: 'и', n: 'т', m: 'ь', ',': 'б', '.': 'ю', '/': '.',
};
const US_RU = {};
for (const [k, v] of Object.entries(US_RU_BASE)) {
  US_RU[k] = v;
  if (/[a-z]/.test(k)) US_RU[k.toUpperCase()] = v.toUpperCase();
}
Object.assign(US_RU, { '{': 'Х', '}': 'Ъ', ':': 'Ж', '"': 'Э', '<': 'Б', '>': 'Ю' }); // shifted punctuation keys
const RU_US = {};
for (const [k, v] of Object.entries(US_RU)) if (!(v in RU_US)) RU_US[v] = k;
export function convertLayout(text) {
  let lat = 0, cyr = 0;
  for (const ch of text) { if (/[a-z]/i.test(ch)) lat++; else if (/[а-яё]/i.test(ch)) cyr++; }
  const map = lat >= cyr ? US_RU : RU_US;
  let out = '';
  for (const ch of text) out += (map[ch] || ch);
  return out;
}
export function applyLayoutSwap(ta) {
  const s = ta.selectionStart, e = ta.selectionEnd;
  if (s !== e) { // convert only the selection if there is one
    ta.value = ta.value.slice(0, s) + convertLayout(ta.value.slice(s, e)) + ta.value.slice(e);
    ta.setSelectionRange(s, e);
  } else {
    ta.value = convertLayout(ta.value);
  }
  ta.focus();
}

// ---------------------------------------------------------------- выпадающие меню (#menu-layer)
let _menuAnchor = null;
const _menuLayer = () => document.querySelector('#menu-layer');

/** Закрывает активное выпадающее меню и снимает подсветку с кнопки-источника. */
export function closeMenus() {
  const ml = _menuLayer();
  if (ml) ml.innerHTML = '';
  if (_menuAnchor) { _menuAnchor.classList.remove('on', 'menu-open'); _menuAnchor = null; }
}

/** Привязывает глобальные обработчики закрытия выпадающих меню (клик вне, Escape, resize). */
export function initMenus() {
  document.addEventListener('click', closeMenus);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenus(); });
  window.addEventListener('resize', closeMenus);
}

/** Фиксирует элемент-якорь активного меню (для последующего снятия класса в closeMenus). */
export function setMenuAnchor(anchor, cls = 'on') {
  _menuAnchor = anchor || null;
  if (anchor && cls) anchor.classList.add(cls);
}

/** Открывает меню от кнопки: повторный клик по той же кнопке закрывает меню и возвращает false. */
export function menuFrom(anchor) {
  const ml = _menuLayer();
  if (_menuAnchor === anchor && ml && ml.firstChild) { closeMenus(); return false; }
  closeMenus();
  _menuAnchor = anchor;
  anchor.classList.add('on');
  return true;
}

/** Размещает выпадающее меню в координатах (x, y) с удержанием внутри вьюпорта. */
export function placeMenu(dd, x, y) {
  const ml = _menuLayer();
  if (!ml) return;
  ml.appendChild(dd);
  dd.style.left = x + 'px';
  dd.style.top = y + 'px';
  const r = dd.getBoundingClientRect();
  if (r.right > window.innerWidth - 8) dd.style.left = Math.max(8, window.innerWidth - 8 - r.width) + 'px';
  if (r.bottom > window.innerHeight - 8) dd.style.top = Math.max(8, window.innerHeight - 8 - r.height) + 'px';
}

/** Размещает выпадающее меню над элементом-якорем. */
export function placeMenuAbove(dd, anchor, alignRight) {
  const ml = _menuLayer();
  if (!ml) return;
  ml.appendChild(dd);
  const r = anchor.getBoundingClientRect(), w = dd.offsetWidth, h = dd.offsetHeight;
  const x = alignRight ? r.right - w : r.left;
  dd.style.left = Math.max(8, Math.min(x, window.innerWidth - w - 8)) + 'px';
  dd.style.top = Math.max(8, r.top - h - 6) + 'px';
}

/** Размещает выпадающее меню под элементом-якорем. */
export function placeMenuBelow(dd, anchor) {
  const ml = _menuLayer();
  if (!ml) return;
  ml.appendChild(dd);
  const r = anchor.getBoundingClientRect(), w = dd.offsetWidth;
  dd.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
  dd.style.top = (r.bottom + 6) + 'px';
}

/** Строит строку выпадающего меню с опциональной иконкой, хоткеем и подписью. */
export function menuRow(glyph, text, onClick, cls, opts = {}) {
  const row = el('div', 'menu-row' + (cls ? ' ' + cls : ''));
  const ic = el('span', 'menu-ic');
  if (glyph && ICONS[glyph]) ic.appendChild(icon(glyph, 16));
  else if (glyph) ic.textContent = glyph;
  row.appendChild(ic); row.appendChild(el('span', null, text));
  if (opts.kbd) row.appendChild(el('span', 'menu-kbd', opts.kbd));
  if (opts.desc) { const d = el('span', 'menu-desc', opts.desc); d.title = opts.desc; row.appendChild(d); }
  if (opts.badge) row.appendChild(el('span', 'menu-badge', opts.badge));
  if (opts.ext) { const e = el('span', 'menu-ext'); e.appendChild(icon('external-link', 13)); row.appendChild(e); }
  if (opts.title) row.title = opts.title;
  if (onClick) row.addEventListener('click', onClick);
  return row;
}
