import { api } from './api.js';
import { esc } from './utils.js';

const LANG_EXT_MAP = {
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'js',
  '.ts': 'js',
  '.tsx': 'js',
  '.py': 'py',
  '.json': 'json',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'html',
  '.svg': 'html',
  '.css': 'css',
  '.scss': 'css',
  '.md': 'md',
  '.markdown': 'md',
  '.sh': 'sh',
  '.bash': 'sh',
  '.zsh': 'sh',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'yaml',
  '.sql': 'sql',
  '.rs': 'clike',
  '.go': 'clike',
  '.c': 'clike',
  '.h': 'clike',
  '.cpp': 'clike',
};

const JS_KEYWORDS = new Set([
  'import', 'export', 'from', 'as', 'default', 'async', 'await', 'function', 'return',
  'const', 'let', 'var', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
  'continue', 'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'super',
  'this', 'typeof', 'instanceof', 'in', 'of', 'true', 'false', 'null', 'undefined',
]);

const PY_KEYWORDS = new Set([
  'import', 'from', 'as', 'def', 'return', 'class', 'if', 'elif', 'else', 'for', 'while',
  'break', 'continue', 'try', 'except', 'finally', 'raise', 'with', 'pass', 'yield',
  'lambda', 'async', 'await', 'and', 'or', 'not', 'in', 'is', 'True', 'False', 'None',
]);

const CLIKE_KEYWORDS = new Set([
  'fn', 'func', 'pub', 'struct', 'enum', 'impl', 'trait', 'let', 'mut', 'const', 'var',
  'type', 'interface', 'package', 'import', 'return', 'if', 'else', 'for', 'while',
  'switch', 'case', 'break', 'continue', 'defer', 'go', 'true', 'false', 'nil', 'null',
]);

const SQL_KEYWORDS = new Set([
  'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'on', 'group', 'by',
  'order', 'limit', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create',
  'table', 'index', 'as', 'and', 'or', 'not', 'null', 'true', 'false',
]);

function highlightLineTokens(line, lang) {
  if (!line) return '';
  if (lang === 'md') {
    if (/^\s*#{1,6}\s/.test(line)) return `<span class="tok-kw">${esc(line)}</span>`;
    if (/^\s*>\s/.test(line)) return `<span class="tok-com">${esc(line)}</span>`;
    if (/^\s*[-*+]\s/.test(line) || /^\s*\d+\.\s/.test(line)) {
      return esc(line).replace(/`([^`]+)`/g, '<span class="tok-str">`$1`</span>');
    }
    return esc(line).replace(/`([^`]+)`/g, '<span class="tok-str">`$1`</span>');
  }

  if (lang === 'html') {
    return esc(line)
      .replace(/(&lt;!--[\s\S]*?--&gt;)/g, '<span class="tok-com">$1</span>')
      .replace(/(&lt;\/?)([A-Za-z0-9:-]+)/g, '$1<span class="tok-kw">$2</span>')
      .replace(/(&quot;(?:(?!&quot;).)*&quot;|&#39;(?:(?!&#39;).)*&#39;)/g, '<span class="tok-str">$1</span>');
  }

  const kwSet =
    lang === 'py'
      ? PY_KEYWORDS
      : lang === 'clike'
        ? CLIKE_KEYWORDS
        : lang === 'sql'
          ? SQL_KEYWORDS
          : lang === 'js'
            ? JS_KEYWORDS
            : null;

  let out = '';
  let i = 0;
  const len = line.length;
  while (i < len) {
    const ch = line[i];
    const two = line.slice(i, i + 2);

    // Comments
    if ((lang === 'js' || lang === 'css' || lang === 'clike') && two === '//') {
      out += `<span class="tok-com">${esc(line.slice(i))}</span>`;
      break;
    }
    if ((lang === 'js' || lang === 'css' || lang === 'clike' || lang === 'sql') && two === '/*') {
      const end = line.indexOf('*/', i + 2);
      const chunk = end !== -1 ? line.slice(i, end + 2) : line.slice(i);
      out += `<span class="tok-com">${esc(chunk)}</span>`;
      i += chunk.length;
      continue;
    }
    if ((lang === 'py' || lang === 'sh' || lang === 'yaml') && ch === '#') {
      out += `<span class="tok-com">${esc(line.slice(i))}</span>`;
      break;
    }
    if (lang === 'sql' && two === '--') {
      out += `<span class="tok-com">${esc(line.slice(i))}</span>`;
      break;
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < len) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      const strTok = line.slice(i, j);
      const cls = lang === 'json' && /^\s*:/.test(line.slice(j)) ? 'tok-prop' : 'tok-str';
      out += `<span class="${cls}">${esc(strTok)}</span>`;
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < len && /[0-9a-fA-FxXoObB._]/.test(line[j])) j += 1;
      out += `<span class="tok-num">${esc(line.slice(i, j))}</span>`;
      i = j;
      continue;
    }

    // Identifiers / Keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$-]/.test(line[j])) j += 1;
      const word = line.slice(i, j);
      if (lang === 'json' && (word === 'true' || word === 'false' || word === 'null')) {
        out += `<span class="tok-kw">${esc(word)}</span>`;
      } else if (kwSet && (kwSet.has(word) || (lang === 'sql' && kwSet.has(word.toLowerCase())))) {
        out += `<span class="tok-kw">${esc(word)}</span>`;
      } else if (lang === 'css' && line[j] === ':') {
        out += `<span class="tok-prop">${esc(word)}</span>`;
      } else {
        out += esc(word);
      }
      i = j;
      continue;
    }

    out += esc(ch);
    i += 1;
  }
  return out;
}

const MAX_HIGHLIGHT_CHARS = 120_000;
const MAX_HIGHLIGHT_LINES = 3000;
const MAX_UPLOAD_TOTAL_BYTES = 20 * 1024 * 1024;

export function canEditFileEntry(file) {
  return Boolean(file && !file.isBinary && !file.truncated);
}

export function shouldHighlightCode(code = '') {
  const str = String(code || '');
  if (str.length > MAX_HIGHLIGHT_CHARS) return false;
  let lines = 1;
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > MAX_HIGHLIGHT_LINES) return false;
    }
  }
  return true;
}

export function hasDragFilesType(dt) {
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  return types.includes('Files') || Boolean(dt.files && dt.files.length > 0);
}

export function isUploadWithinLimit(fileList, maxBytes = MAX_UPLOAD_TOTAL_BYTES) {
  let total = 0;
  for (const f of Array.from(fileList || [])) {
    total += Number(f?.size || 0);
    if (total > maxBytes) return false;
  }
  return true;
}

export function highlightCodeWithLines(code = '', ext = '') {
  const text = String(code || '');
  if (!shouldHighlightCode(text)) {
    return `<pre class="q-fv-plain-pre">${esc(text)}</pre>`;
  }
  const lang = LANG_EXT_MAP[String(ext || '').toLowerCase()] || 'txt';
  const lines = text.split(/\r?\n/);
  const rows = lines
    .map(
      (line, idx) =>
        `<tr><td class="q-code-ln">${idx + 1}</td><td class="q-code-src">${highlightLineTokens(line, lang) || ' '}</td></tr>`
    )
    .join('');
  return `<table class="q-code-table"><tbody>${rows}</tbody></table>`;
}

function formatBytesShort(bytes = 0) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function getFileIcon(node) {
  if (node.type === 'dir') {
    if (node.path === '.quorum') return '🏛️';
    if (node.path === '.quorum/labs') return '🧪';
    if (node.path === '.quorum/planers') return '💬';
    return '📁';
  }
  const ext = node.ext || '';
  if (ext === '.md') return '📝';
  if (ext === '.json') return '📋';
  if (['.js', '.mjs', '.ts', '.tsx', '.py', '.go', '.rs'].includes(ext)) return '📜';
  if (['.html', '.css'].includes(ext)) return '🎨';
  if (['.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif'].includes(ext)) return '🖼️';
  return '📄';
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const comma = res.indexOf(',');
      resolve(comma !== -1 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error('Ошибка чтения файла'));
    reader.readAsDataURL(file);
  });
}

export function createFileExplorerController({
  showToast,
  getActiveProject = null,
  isEmbedded = null,
  onOpenInHost = null,
  setModalHidden = null,
}) {
  const els = {
    modal: document.getElementById('q-files-modal'),
    closeBtn: document.getElementById('q-files-close'),
    title: document.getElementById('q-files-modal-title'),
    searchInput: document.getElementById('q-files-search'),
    refreshBtn: document.getElementById('q-files-refresh-btn'),
    newFileBtn: document.getElementById('q-files-new-file-btn'),
    newDirBtn: document.getElementById('q-files-new-dir-btn'),
    uploadBtn: document.getElementById('q-files-upload-btn'),
    uploadInput: document.getElementById('q-files-upload-input'),
    openExplorerBtn: document.getElementById('q-files-explorer-btn'),
    treeWrap: document.getElementById('q-files-tree'),
    viewerWrap: document.getElementById('q-files-viewer'),
  };

  const defaultExpandedDirs = () => new Set(['.quorum', '.quorum/planers', '.quorum/labs']);

  const fvState = {
    tree: [],
    projectId: '',
    projectName: '',
    isSelf: false,
    rootPath: '',
    expandedDirs: defaultExpandedDirs(),
    selectedPath: '',
    selectedDir: '',
    currentFile: null,
    editMode: false,
    dirty: false,
    draftContent: '',
    filterQuery: '',
    dragSourcePath: '',
  };

  let treeReqSeq = 0;
  let fileReqSeq = 0;
  let activePromptClose = null;

  const isOpen = () => Boolean(els.modal && !els.modal.hidden);

  function setExplorerHidden(hidden) {
    if (typeof setModalHidden === 'function') {
      setModalHidden('#q-files-modal', Boolean(hidden));
    } else if (els.modal) {
      els.modal.hidden = Boolean(hidden);
    }
  }

  function askInlinePathPrompt({ title = 'Введите путь', label = 'Путь / имя:', initialValue = '', confirmLabel = 'Применить' } = {}) {
    if (typeof document === 'undefined' || !els.modal) return Promise.resolve(null);
    if (typeof activePromptClose === 'function') {
      activePromptClose();
      activePromptClose = null;
    }
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'q-fv-inline-prompt-backdrop';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;padding:16px;';
      overlay.innerHTML = `
        <form class="q-fv-inline-prompt" style="width:min(440px,100%);background:var(--surface,#181c22);color:var(--text,#f1f5f9);border:1px solid var(--border,#334155);border-radius:10px;padding:16px;box-shadow:var(--shadow-float,0 16px 40px rgba(0,0,0,0.4));display:flex;flex-direction:column;gap:10px;">
          <strong style="font-size:14px;">${esc(title)}</strong>
          <label class="q-muted-sm" style="display:flex;flex-direction:column;gap:6px;">
            <span>${esc(label)}</span>
            <input type="text" class="q-fv-inline-prompt-input" value="${esc(initialValue)}" style="width:100%;padding:7px 10px;border-radius:6px;border:1px solid var(--border,#334155);background:var(--surface-code,#0f172a);color:var(--text,#f1f5f9);font:inherit;" />
          </label>
          <div style="display:flex;justify-content:flex-end;gap:8px;">
            <button type="button" class="q-btn q-btn-xs q-btn-ghost q-fv-inline-cancel">Отмена</button>
            <button type="submit" class="q-btn q-btn-xs q-btn-primary">${esc(confirmLabel)}</button>
          </div>
        </form>`;
      const form = overlay.querySelector('form');
      const inp = overlay.querySelector('.q-fv-inline-prompt-input');
      const finish = (val) => {
        document.removeEventListener('keydown', onKey, true);
        if (activePromptClose === cancel) activePromptClose = null;
        overlay.remove();
        resolve(val);
      };
      const cancel = () => finish(null);
      const onKey = (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          cancel();
        }
      };
      activePromptClose = cancel;
      overlay.addEventListener('click', (ev) => { if (ev.target === overlay) cancel(); });
      overlay.querySelector('.q-fv-inline-cancel')?.addEventListener('click', cancel);
      form?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        finish(inp?.value || '');
      });
      document.addEventListener('keydown', onKey, true);
      els.modal.appendChild(overlay);
      inp?.focus();
      inp?.select?.();
    });
  }

  function askInlineConfirm({ title = 'Подтверждение', message = '', confirmLabel = 'Подтвердить', danger = false } = {}) {
    if (typeof document === 'undefined' || !els.modal) return Promise.resolve(false);
    if (typeof activePromptClose === 'function') {
      activePromptClose();
      activePromptClose = null;
    }
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'q-fv-inline-prompt-backdrop';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;padding:16px;';
      overlay.innerHTML = `
        <div class="q-fv-inline-prompt" style="width:min(440px,100%);background:var(--surface,#181c22);color:var(--text,#f1f5f9);border:1px solid var(--border,#334155);border-radius:10px;padding:16px;box-shadow:var(--shadow-float,0 16px 40px rgba(0,0,0,0.4));display:flex;flex-direction:column;gap:10px;">
          <strong style="font-size:14px;">${esc(title)}</strong>
          <div class="q-muted-sm" style="line-height:1.45;">${esc(message)}</div>
          <div style="display:flex;justify-content:flex-end;gap:8px;">
            <button type="button" class="q-btn q-btn-xs q-btn-ghost q-fv-inline-cancel">Отмена</button>
            <button type="button" class="q-btn q-btn-xs ${danger ? 'q-btn-danger' : 'q-btn-primary'} q-fv-inline-confirm">${esc(confirmLabel)}</button>
          </div>
        </div>`;
      const finish = (val) => {
        document.removeEventListener('keydown', onKey, true);
        if (activePromptClose === cancel) activePromptClose = null;
        overlay.remove();
        resolve(Boolean(val));
      };
      const cancel = () => finish(false);
      const onKey = (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          cancel();
        }
      };
      activePromptClose = cancel;
      overlay.addEventListener('click', (ev) => { if (ev.target === overlay) cancel(); });
      overlay.querySelector('.q-fv-inline-cancel')?.addEventListener('click', cancel);
      overlay.querySelector('.q-fv-inline-confirm')?.addEventListener('click', () => finish(true));
      document.addEventListener('keydown', onKey, true);
      els.modal.appendChild(overlay);
      overlay.querySelector('.q-fv-inline-confirm')?.focus();
    });
  }

  function remapMovedPath(currentPath, fromPath, toPath) {
    if (!currentPath || !fromPath) return currentPath || '';
    if (currentPath === fromPath) return toPath;
    if (currentPath.startsWith(`${fromPath}/`)) {
      return `${toPath}${currentPath.slice(fromPath.length)}`;
    }
    return currentPath;
  }

  function syncModalHeader() {
    if (!els.title) return;
    els.title.textContent = fvState.isSelf
      ? '🧬 Файлы Quorum (Саморазвитие)'
      : `📁 Файлы проекта: ${fvState.projectName || 'Проект'}`;
    els.title.title = fvState.rootPath || '';
  }

  function resetProjectViewState(project = null) {
    treeReqSeq += 1;
    fileReqSeq += 1;
    const p = project || (typeof getActiveProject === 'function' ? getActiveProject() : null);
    fvState.projectId = String(p?.id || '');
    fvState.projectName = String(p?.name || '');
    fvState.isSelf = Boolean(p?.isSelf);
    fvState.rootPath = String(p?.repoPath || '');
    fvState.tree = [];
    fvState.expandedDirs = defaultExpandedDirs();
    fvState.selectedPath = '';
    fvState.selectedDir = '';
    fvState.currentFile = null;
    fvState.editMode = false;
    fvState.dirty = false;
    fvState.draftContent = '';
    fvState.filterQuery = '';
    fvState.dragSourcePath = '';
    if (els.searchInput) els.searchInput.value = '';
    syncModalHeader();
    renderTree();
    renderViewer();
  }

  async function close() {
    if (!els.modal) return;
    if (fvState.dirty && !(await askInlineConfirm({ title: 'Несохранённые изменения', message: 'Есть несохранённые изменения в файле. Закрыть без сохранения?', confirmLabel: 'Закрыть', danger: true }))) {
      return;
    }
    if (typeof activePromptClose === 'function') {
      activePromptClose();
      activePromptClose = null;
    }
    fvState.dirty = false;
    fvState.editMode = false;
    setExplorerHidden(true);
  }

  async function refreshTree() {
    if (!els.treeWrap) return;
    const curProj = typeof getActiveProject === 'function' ? getActiveProject() : null;
    const targetPid = fvState.projectId || String(curProj?.id || '');
    const mySeq = ++treeReqSeq;
    syncModalHeader();
    els.treeWrap.innerHTML = '<div class="q-muted-sm" style="padding:12px;">Загрузка дерева файлов...</div>';
    try {
      const data = await api.getFilesTree('', 5, targetPid);
      if (mySeq !== treeReqSeq) return;
      const prevRoot = fvState.rootPath;
      const prevPid = fvState.projectId;
      const nextRoot = data.rootPath || '';
      const nextPid = String(data.projectId || targetPid || '');
      fvState.tree = Array.isArray(data.tree) ? data.tree : [];
      fvState.projectId = nextPid;
      fvState.projectName = data.projectName || '';
      fvState.isSelf = Boolean(data.isSelf ?? curProj?.isSelf);
      fvState.rootPath = nextRoot;
      if ((prevRoot && nextRoot !== prevRoot) || (prevPid && nextPid && nextPid !== prevPid)) {
        fvState.selectedPath = '';
        fvState.selectedDir = '';
        fvState.currentFile = null;
        fvState.editMode = false;
        fvState.dirty = false;
        fvState.draftContent = '';
        fvState.filterQuery = '';
        fvState.expandedDirs = defaultExpandedDirs();
        if (els.searchInput) els.searchInput.value = '';
        renderViewer();
      }
      syncModalHeader();
      renderTree();
    } catch (err) {
      if ((err?.name === 'AbortError' && !err?.isTimeout) || mySeq !== treeReqSeq) return;
      fvState.tree = [];
      fvState.currentFile = null;
      fvState.selectedPath = '';
      renderViewer();
      els.treeWrap.innerHTML = `<div class="q-muted-sm" style="padding:12px;color:var(--st-danger-fg);">${esc(err.message)}</div>`;
    }
  }

  async function openFile(relPath) {
    if (!relPath) return;
    if (fvState.dirty && relPath !== fvState.selectedPath) {
      if (!(await askInlineConfirm({ title: 'Несохранённые изменения', message: 'Есть несохранённые изменения. Переключиться на другой файл без сохранения?', confirmLabel: 'Переключить', danger: true }))) return;
    }
    const mySeq = ++fileReqSeq;
    fvState.selectedPath = relPath;
    const slashIdx = relPath.lastIndexOf('/');
    fvState.selectedDir = slashIdx !== -1 ? relPath.slice(0, slashIdx) : '';
    fvState.editMode = false;
    fvState.dirty = false;
    renderTree();
    if (els.viewerWrap) {
      els.viewerWrap.innerHTML = '<div class="q-muted-sm" style="padding:16px;">Открытие файла...</div>';
    }
    try {
      const data = await api.readProjectFile(relPath, fvState.projectId);
      if (mySeq !== fileReqSeq) return;
      fvState.currentFile = data;
      fvState.draftContent = data.content || '';
      renderViewer();
    } catch (err) {
      if ((err?.name === 'AbortError' && !err?.isTimeout) || mySeq !== fileReqSeq) return;
      fvState.currentFile = null;
      if (els.viewerWrap) {
        els.viewerWrap.innerHTML = `<div class="q-empty">${esc(err.message)}</div>`;
      }
    }
  }

  function renderTree() {
    if (!els.treeWrap) return;
    const q = fvState.filterQuery.trim().toLowerCase();

    const filterNodes = (nodes) => {
      if (!q) return nodes;
      const out = [];
      for (const n of nodes) {
        if (n.type === 'dir') {
          const matchedKids = filterNodes(Array.isArray(n.children) ? n.children : []);
          if (n.name.toLowerCase().includes(q) || matchedKids.length > 0) {
            out.push({ ...n, children: matchedKids });
          }
        } else if (n.name.toLowerCase().includes(q) || n.path.toLowerCase().includes(q)) {
          out.push(n);
        }
      }
      return out;
    };

    const renderNodes = (nodes, depth = 0) => {
      if (!nodes.length) return '';
      return nodes
        .map((n) => {
          const pad = 8 + depth * 14;
          const isDir = n.type === 'dir';
          const isExp = isDir && (q ? true : fvState.expandedDirs.has(n.path));
          const isSel = !isDir && fvState.selectedPath === n.path;
          const isSelDir = isDir && fvState.selectedDir === n.path && !fvState.selectedPath;
          const badge =
            n.path === '.quorum'
              ? '<span class="q-ft-badge">Quorum</span>'
              : n.path === '.quorum/labs'
                ? '<span class="q-ft-badge">Лабы</span>'
                : n.path === '.quorum/planers'
                  ? '<span class="q-ft-badge">Планёрки</span>'
                  : '';
          const row = `
            <div
              class="q-ft-row${isSel || isSelDir ? ' active' : ''}${n.isQuorum ? ' is-quorum' : ''}"
              style="padding-left:${pad}px;"
              data-ft-path="${esc(n.path)}"
              data-ft-type="${esc(n.type)}"
              draggable="true"
              title="${esc(n.path)}"
            >
              <span class="q-ft-caret">${isDir ? (n.skipped ? '·' : isExp ? '▾' : '▸') : ''}</span>
              <span class="q-ft-icon">${getFileIcon(n)}</span>
              <span class="q-ft-name">${esc(n.name)}</span>
              ${badge}
              ${!isDir ? `<span class="q-ft-size">${formatBytesShort(n.size)}</span>` : ''}
            </div>`;
          const childrenHtml = isDir && isExp && Array.isArray(n.children) ? renderNodes(n.children, depth + 1) : '';
          return row + childrenHtml;
        })
        .join('');
    };

    const filtered = filterNodes(fvState.tree);
    els.treeWrap.innerHTML = `
      <div class="q-ft-root-drop" data-ft-dir="">
        <span>📂 Корень проекта (можно перетащить файлы сюда)</span>
      </div>
      ${
        filtered.length
          ? renderNodes(filtered, 0)
          : '<div class="q-muted-sm" style="padding:12px;">Файлы не найдены</div>'
      }
    `;

    els.treeWrap.querySelectorAll('.q-ft-row').forEach((row) => {
      const nodePath = row.getAttribute('data-ft-path') || '';
      const nodeType = row.getAttribute('data-ft-type');
      row.addEventListener('click', async () => {
        if (nodeType === 'dir') {
          if (fvState.dirty && !(await askInlineConfirm({ title: 'Несохранённые изменения', message: 'Есть несохранённые изменения. Переключиться на папку без сохранения?', confirmLabel: 'Переключить', danger: true }))) return;
          fvState.dirty = false;
          fvState.editMode = false;
          fvState.selectedDir = nodePath;
          fvState.selectedPath = '';
          if (fvState.expandedDirs.has(nodePath)) {
            fvState.expandedDirs.delete(nodePath);
          } else {
            fvState.expandedDirs.add(nodePath);
          }
          renderTree();
          renderViewer();
        } else {
          await openFile(nodePath);
        }
      });
      row.addEventListener('dragstart', (ev) => {
        fvState.dragSourcePath = nodePath;
        ev.dataTransfer?.setData('text/plain', nodePath);
      });
      row.addEventListener('dragend', () => {
        fvState.dragSourcePath = '';
        row.classList.remove('is-drop-target');
      });
      if (nodeType === 'dir') {
        row.addEventListener('dragover', (ev) => {
          if (fvState.dragSourcePath || hasDragFilesType(ev.dataTransfer)) {
            ev.preventDefault();
            row.classList.add('is-drop-target');
          }
        });
        row.addEventListener('dragleave', () => row.classList.remove('is-drop-target'));
        row.addEventListener('drop', async (ev) => {
          ev.preventDefault();
          row.classList.remove('is-drop-target');
          await handleDropIntoDir(nodePath, ev.dataTransfer);
        });
      }
    });

    const rootDrop = els.treeWrap.querySelector('.q-ft-root-drop');
    rootDrop?.addEventListener('click', async () => {
      if (fvState.dirty && !(await askInlineConfirm({ title: 'Несохранённые изменения', message: 'Есть несохранённые изменения. Перейти к корню проекта без сохранения?', confirmLabel: 'Перейти', danger: true }))) return;
      fvState.dirty = false;
      fvState.editMode = false;
      fvState.selectedDir = '';
      fvState.selectedPath = '';
      renderTree();
      renderViewer();
    });
    rootDrop?.addEventListener('dragover', (ev) => {
      if (fvState.dragSourcePath || hasDragFilesType(ev.dataTransfer)) {
        ev.preventDefault();
        rootDrop.classList.add('is-drop-target');
      }
    });
    rootDrop?.addEventListener('dragleave', () => rootDrop.classList.remove('is-drop-target'));
    rootDrop?.addEventListener('drop', async (ev) => {
      ev.preventDefault();
      rootDrop.classList.remove('is-drop-target');
      await handleDropIntoDir('', ev.dataTransfer);
    });
  }

  async function handleDropIntoDir(targetDir, dt) {
    if (!dt) return;
    if (dt.files && dt.files.length > 0) {
      await uploadLocalFiles(targetDir, dt.files);
      return;
    }
    const fromPath = fvState.dragSourcePath || dt.getData('text/plain') || '';
    fvState.dragSourcePath = '';
    if (!fromPath || fromPath === targetDir) return;
    const baseName = fromPath.split('/').pop();
    const toPath = targetDir ? `${targetDir}/${baseName}` : baseName;
    if (fromPath === toPath) return;
    if ((fromPath === fvState.selectedPath || fvState.selectedPath.startsWith(`${fromPath}/`)) && fvState.dirty) {
      if (!(await askInlineConfirm({ title: 'Несохранённые изменения', message: 'Есть несохранённые изменения в файле. Перенести без сохранения?', confirmLabel: 'Перенести', danger: true }))) return;
      fvState.dirty = false;
      fvState.editMode = false;
    }
    try {
      await api.moveProjectFile(fromPath, toPath, fvState.projectId);
      const nextSelectedFile = remapMovedPath(fvState.selectedPath, fromPath, toPath);
      const fileWasMoved = Boolean(nextSelectedFile && nextSelectedFile !== fvState.selectedPath);
      fvState.selectedPath = nextSelectedFile;
      fvState.selectedDir = remapMovedPath(fvState.selectedDir, fromPath, toPath);
      if (fvState.currentFile?.path) {
        fvState.currentFile = { ...fvState.currentFile, path: remapMovedPath(fvState.currentFile.path, fromPath, toPath) };
      }
      if (targetDir) fvState.expandedDirs.add(targetDir);
      await refreshTree();
      if (fileWasMoved) await openFile(nextSelectedFile);
      else renderViewer();
      showToast(`📦 Перенесено → ${toPath}`);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function uploadLocalFiles(targetDir, fileList) {
    const selected = Array.from(fileList || []).slice(0, 25);
    if (!selected.length) return;
    if (!isUploadWithinLimit(selected)) {
      showToast('⚠️ Суммарный размер файлов превышает лимит 20 МБ');
      return;
    }
    const items = [];
    try {
      for (const file of selected) {
        const contentBase64 = await fileToBase64(file);
        items.push({ name: file.name, contentBase64 });
      }
    } catch (err) {
      showToast(err?.message || 'Ошибка чтения файла перед загрузкой');
      return;
    }
    if (!items.length) return;
    try {
      const res = await api.uploadProjectFiles(targetDir || '', items, fvState.projectId);
      if (targetDir) fvState.expandedDirs.add(targetDir);
      await refreshTree();
      showToast(`⬆️ Загружено файлов: ${res.saved?.length || items.length}`);
      if (res.saved?.[0]?.path) {
        await openFile(res.saved[0].path);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderViewer() {
    if (!els.viewerWrap) return;
    const f = fvState.currentFile;
    if (!f || !fvState.selectedPath) {
      const activeDir = fvState.selectedDir || '(корень проекта)';
      els.viewerWrap.innerHTML = `
        <div class="q-fv-placeholder">
          <div>
            <strong>📂 Выбрана папка: <code>${esc(activeDir)}</code></strong>
            <p class="q-muted-sm">Выберите файл в дереве слева для просмотра с подсветкой кода и редактирования, либо перетащите сюда файлы с компьютера для загрузки в эту папку.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${
              fvState.selectedDir
                ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-fv-dir-rename">✏️ Переименовать папку</button>
                   <button type="button" class="q-btn q-btn-xs q-btn-danger" id="q-fv-dir-delete">🗑️ Удалить папку</button>`
                : ''
            }
            <button type="button" class="q-btn q-btn-xs" id="q-fv-dir-explorer">🖥️ Открыть папку в проводнике</button>
          </div>
        </div>
      `;
      els.viewerWrap.querySelector('#q-fv-dir-explorer')?.addEventListener('click', async () => {
        try {
          await api.openProjectExplorer(fvState.selectedDir || '', fvState.projectId);
          showToast('🖥️ Папка открыта в проводнике');
        } catch (err) {
          showToast(err.message);
        }
      });
      els.viewerWrap.querySelector('#q-fv-dir-rename')?.addEventListener('click', async () => {
        const nextPath = await askInlinePathPrompt({
          title: '✏️ Переименовать / перенести папку',
          label: 'Новый путь / имя папки:',
          initialValue: fvState.selectedDir,
          confirmLabel: 'Переименовать',
        });
        if (!nextPath || nextPath.trim() === fvState.selectedDir) return;
        try {
          const oldDir = fvState.selectedDir;
          const nextDir = nextPath.trim();
          await api.moveProjectFile(oldDir, nextDir, fvState.projectId);
          fvState.selectedDir = nextDir;
          fvState.selectedPath = remapMovedPath(fvState.selectedPath, oldDir, nextDir);
          if (fvState.currentFile?.path) {
            fvState.currentFile = { ...fvState.currentFile, path: remapMovedPath(fvState.currentFile.path, oldDir, nextDir) };
          }
          await refreshTree();
          renderViewer();
          showToast('📁 Папка перенесена/переименована');
        } catch (err) {
          showToast(err.message);
        }
      });
      els.viewerWrap.querySelector('#q-fv-dir-delete')?.addEventListener('click', async () => {
        if (!(await askInlineConfirm({ title: 'Удалить папку', message: `Удалить папку «${fvState.selectedDir}» со всем содержимым?`, confirmLabel: 'Удалить', danger: true }))) return;
        try {
          await api.deleteProjectFile(fvState.selectedDir, fvState.projectId);
          fvState.selectedDir = '';
          await refreshTree();
          renderViewer();
          showToast('🗑️ Папка удалена');
        } catch (err) {
          showToast(err.message);
        }
      });
      return;
    }

    const canEdit = canEditFileEntry(f);
    const rawUrl = api.getFileRawUrl(f.path, false, fvState.projectId);
    const dlUrl = api.getFileRawUrl(f.path, true, fvState.projectId);
    const openAbsPath = String(
      f.absPath || (!String(f.path || '').startsWith('.quorum/') && fvState.rootPath ? `${fvState.rootPath.replace(/\/+$/, '')}/${f.path}` : '')
    ).trim();
    const canOpenInHost = Boolean(typeof isEmbedded === 'function' && isEmbedded() && typeof onOpenInHost === 'function' && openAbsPath);

    let bodyHtml = '';
    if (f.isImage && f.isBinary) {
      bodyHtml = `<div class="q-fv-image-wrap"><img src="${esc(rawUrl)}" alt="${esc(f.name)}" /></div>`;
    } else if (f.isBinary) {
      bodyHtml = `<div class="q-empty">Бинарный файл (${formatBytesShort(f.size)}). Можно скачать кнопкой выше.</div>`;
    } else if (fvState.editMode) {
      bodyHtml = `
        <textarea class="q-fv-editor" id="q-fv-editor-area" spellcheck="false">${esc(fvState.draftContent)}</textarea>
      `;
    } else {
      bodyHtml = `
        <div class="q-fv-code-scroll">
          ${highlightCodeWithLines(f.content || '', f.ext || '')}
        </div>
      `;
    }

    els.viewerWrap.innerHTML = `
      <div class="q-fv-bar">
        <div class="q-fv-path">
          <code>${esc(f.path)}</code>
          <span class="q-muted-sm">${formatBytesShort(f.size)}${f.lineCount ? ` · ${f.lineCount} стр.` : ''}${f.truncated ? ' (показаны первые 512 КБ)' : ''}${fvState.dirty ? ' · ● не сохранено' : ''}</span>
        </div>
        <div class="q-fv-actions">
          ${
            canEdit
              ? fvState.editMode
                ? `<button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-fv-save-btn">💾 Сохранить</button>
                   <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-fv-cancel-edit-btn">👁️ Просмотр</button>`
                : `<button type="button" class="q-btn q-btn-xs" id="q-fv-edit-btn">✏️ Редактировать</button>`
              : ''
          }
          ${canOpenInHost ? '<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-fv-open-host-btn" title="Открыть в редакторе LiteEditor">↗ В редактор</button>' : ''}
          <a class="q-btn q-btn-xs q-btn-ghost" href="${esc(dlUrl)}" download>⬇️ Скачать</a>
          <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-fv-move-btn">📦 Перенести</button>
          <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-fv-open-dir-btn" title="Открыть содержащую папку в проводнике">🖥️</button>
          <button type="button" class="q-btn q-btn-xs q-btn-danger" id="q-fv-del-btn" title="Удалить файл">🗑️</button>
        </div>
      </div>
      <div class="q-fv-body">${bodyHtml}</div>
    `;

    els.viewerWrap.querySelector('#q-fv-open-host-btn')?.addEventListener('click', () => {
      if (openAbsPath) onOpenInHost?.({ absPath: openAbsPath });
    });

    const area = els.viewerWrap.querySelector('#q-fv-editor-area');
    if (area) {
      area.addEventListener('input', () => {
        fvState.draftContent = area.value;
        if (!fvState.dirty) {
          fvState.dirty = true;
          const metaEl = els.viewerWrap.querySelector('.q-fv-path .q-muted-sm');
          if (metaEl && !metaEl.textContent.includes('● не сохранено')) {
            metaEl.textContent = `${metaEl.textContent} · ● не сохранено`;
          }
        }
      });
      area.addEventListener('keydown', (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
          ev.preventDefault();
          saveCurrentFile();
        }
      });
    }

    els.viewerWrap.querySelector('#q-fv-edit-btn')?.addEventListener('click', () => {
      fvState.editMode = true;
      fvState.draftContent = f.content || '';
      fvState.dirty = false;
      renderViewer();
    });
    els.viewerWrap.querySelector('#q-fv-cancel-edit-btn')?.addEventListener('click', async () => {
      if (fvState.dirty && !(await askInlineConfirm({ title: 'Отмена правок', message: 'Отменить несохранённые правки?', confirmLabel: 'Отменить правки', danger: true }))) return;
      fvState.editMode = false;
      fvState.dirty = false;
      renderViewer();
    });
    els.viewerWrap.querySelector('#q-fv-save-btn')?.addEventListener('click', saveCurrentFile);
    els.viewerWrap.querySelector('#q-fv-move-btn')?.addEventListener('click', async () => {
      if (fvState.dirty && !(await askInlineConfirm({ title: 'Несохранённые изменения', message: 'Есть несохранённые изменения в файле. Перенести без сохранения?', confirmLabel: 'Перенести', danger: true }))) return;
      const nextPath = await askInlinePathPrompt({
        title: '📦 Перенести / переименовать файл',
        label: 'Новый путь / имя файла в проекте:',
        initialValue: f.path,
        confirmLabel: 'Перенести',
      });
      if (!nextPath || nextPath.trim() === f.path) return;
      try {
        fvState.dirty = false;
        fvState.editMode = false;
        await api.moveProjectFile(f.path, nextPath.trim(), fvState.projectId);
        fvState.selectedPath = nextPath.trim();
        await refreshTree();
        await openFile(fvState.selectedPath);
        showToast(`📦 Перенесено → ${fvState.selectedPath}`);
      } catch (err) {
        showToast(err.message);
      }
    });
    els.viewerWrap.querySelector('#q-fv-open-dir-btn')?.addEventListener('click', async () => {
      try {
        await api.openProjectExplorer(f.path, fvState.projectId);
        showToast('🖥️ Папка с файлом открыта');
      } catch (err) {
        showToast(err.message);
      }
    });
    els.viewerWrap.querySelector('#q-fv-del-btn')?.addEventListener('click', async () => {
      if (!(await askInlineConfirm({ title: 'Удалить файл', message: `Удалить файл «${f.path}»?`, confirmLabel: 'Удалить', danger: true }))) return;
      try {
        await api.deleteProjectFile(f.path, fvState.projectId);
        fvState.currentFile = null;
        fvState.selectedPath = '';
        fvState.dirty = false;
        fvState.editMode = false;
        await refreshTree();
        renderViewer();
        showToast('🗑️ Файл удалён');
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  async function saveCurrentFile() {
    const savedPath = fvState.selectedPath;
    if (!savedPath) return;
    const savedContent = fvState.draftContent;
    try {
      await api.writeProjectFile(savedPath, savedContent, fvState.projectId);
      const unchanged = fvState.selectedPath === savedPath && fvState.draftContent === savedContent;
      if (unchanged) {
        fvState.dirty = false;
        if (fvState.currentFile) {
          fvState.currentFile.content = savedContent;
          fvState.currentFile.lineCount = savedContent ? savedContent.split('\n').length : 0;
        }
        renderViewer();
      }
      await refreshTree();
      showToast(`💾 Файл сохранён: ${savedPath}`);
    } catch (err) {
      showToast(err.message);
    }
  }

  function wire() {
    if (!els.modal) return;
    els.closeBtn?.addEventListener('click', close);
    els.modal.addEventListener('click', (ev) => {
      if (ev.target === els.modal) close();
    });
    els.searchInput?.addEventListener('input', () => {
      fvState.filterQuery = els.searchInput.value || '';
      renderTree();
    });
    els.refreshBtn?.addEventListener('click', refreshTree);
    els.openExplorerBtn?.addEventListener('click', async () => {
      try {
        await api.openProjectExplorer(fvState.selectedPath || fvState.selectedDir || '', fvState.projectId);
        showToast('🖥️ Открыто в системном проводнике');
      } catch (err) {
        showToast(err.message);
      }
    });
    els.newFileBtn?.addEventListener('click', async () => {
      const base = fvState.selectedDir ? `${fvState.selectedDir}/` : '';
      const rel = await askInlinePathPrompt({
        title: '📄 Создать файл',
        label: 'Путь к новому файлу:',
        initialValue: `${base}note.md`,
        confirmLabel: 'Создать',
      });
      if (!rel || !rel.trim()) return;
      try {
        await api.writeProjectFile(rel.trim(), '', fvState.projectId);
        await refreshTree();
        await openFile(rel.trim());
        fvState.editMode = true;
        renderViewer();
      } catch (err) {
        showToast(err.message);
      }
    });
    els.newDirBtn?.addEventListener('click', async () => {
      const base = fvState.selectedDir ? `${fvState.selectedDir}/` : '';
      const rel = await askInlinePathPrompt({
        title: '📁 Создать папку',
        label: 'Имя / путь новой папки:',
        initialValue: `${base}new-folder`,
        confirmLabel: 'Создать',
      });
      if (!rel || !rel.trim()) return;
      try {
        await api.mkdirProject(rel.trim(), fvState.projectId);
        fvState.expandedDirs.add(rel.trim());
        await refreshTree();
        showToast(`📁 Папка создана: ${rel.trim()}`);
      } catch (err) {
        showToast(err.message);
      }
    });
    els.uploadBtn?.addEventListener('click', () => els.uploadInput?.click());
    els.uploadInput?.addEventListener('change', async (ev) => {
      const files = ev.target.files;
      if (files && files.length) {
        await uploadLocalFiles(fvState.selectedDir || '', files);
      }
      ev.target.value = '';
    });
    els.viewerWrap?.addEventListener('dragover', (ev) => {
      if (hasDragFilesType(ev.dataTransfer)) ev.preventDefault();
    });
    els.viewerWrap?.addEventListener('drop', async (ev) => {
      if (ev.dataTransfer?.files?.length) {
        ev.preventDefault();
        await uploadLocalFiles(fvState.selectedDir || '', ev.dataTransfer.files);
      }
    });
  }

  wire();

  return {
    open: async (initialPath = '', project = null) => {
      if (!els.modal) return;
      const targetProj = project || (typeof getActiveProject === 'function' ? getActiveProject() : null);
      const nextPid = String(targetProj?.id || '');
      if (nextPid && nextPid !== fvState.projectId) {
        resetProjectViewState(targetProj);
      } else {
        fvState.projectId = nextPid;
        fvState.projectName = String(targetProj?.name || fvState.projectName || '');
        fvState.isSelf = Boolean(targetProj?.isSelf ?? fvState.isSelf);
        syncModalHeader();
      }
      setExplorerHidden(false);
      await refreshTree();
      if (initialPath) {
        await openFile(initialPath);
      } else {
        renderViewer();
      }
    },
    onProjectChanged: (project = null) => {
      const wasOpen = isOpen();
      resetProjectViewState(project);
      if (wasOpen && project?.id) {
        void refreshTree();
      }
    },
    close,
    isOpen,
  };
}
