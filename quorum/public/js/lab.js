import { formatMarkdown } from './markdown.js';
import { bindPanelResizer } from './panel-resizer.js';
import {
  DEFAULT_WINDOW_SIZE,
  clampWindowState,
  createWindowState,
  followTailWindow,
  renderWindowSentinelHtml,
  shiftWindowDown,
  shiftWindowUp,
  sliceWindowItems,
} from './sliding-window.js';
import {
  captureFormDraft,
  esc,
  formatDurationCompact,
  formatTokensCompact,
  restoreFormDraft,
} from './utils.js';

export const LAB_CARD_W = 264;
export const LAB_CARD_H = 116;
export const LAB_COL_GAP = 72;
export const LAB_ROW_GAP = 24;
export const LAB_PADDING = 32;
export const LAB_DEPT_COL_OFFSET = 442;
export const LAB_DEPT_CARD_W = 376;
const LAB_DEPT_CARD_DEFAULT_H = 200;
const LAB_DEPT_CARD_GAP = 14;
const LAB_DEPT_SLOT_H = 38;
export const LAB_MIN_SCALE = 0.2;
export const LAB_MAX_SCALE = 2.5;

export function computeSessionRoleCallCounts(lab = null) {
  const byRole = new Map();
  const byName = new Map();
  let total = 0;
  for (const item of Array.isArray(lab?.feed) ? lab.feed : []) {
    if (!item || typeof item !== 'object') continue;
    const role = String(item.role || '').trim().toLowerCase();
    const roleName = String(item.roleName || '').trim().toLowerCase();
    const kind = String(item.kind || '').trim().toLowerCase();
    if (role === 'user' || role === 'system' || kind === 'directive' || kind === 'system') continue;
    if (!role && !roleName) continue;
    total += 1;
    if (role) byRole.set(role, (byRole.get(role) || 0) + 1);
    if (roleName) byName.set(roleName, (byName.get(roleName) || 0) + 1);
  }
  return { byRole, byName, total };
}

export function getEmployeeSessionCallCount(emp = null, callCounts = null) {
  if (!emp || !callCounts) return 0;
  const roleKey = String(emp.roleId || '').trim().toLowerCase();
  if (roleKey && callCounts.byRole?.has(roleKey)) {
    return Number(callCounts.byRole.get(roleKey) || 0);
  }
  const nameKey = String(emp.name || '').trim().toLowerCase();
  if (nameKey && callCounts.byName?.has(nameKey)) {
    return Number(callCounts.byName.get(nameKey) || 0);
  }
  if (emp.isChairman && callCounts.byRole?.has('lead')) {
    return Number(callCounts.byRole.get('lead') || 0);
  }
  return 0;
}

export function matchEmployeeActiveRun(emp = null, activeRun = null, isRunning = false) {
  if (!isRunning || !activeRun || !emp) return { working: false, action: '' };
  const roleKey = String(emp.roleId || '').trim().toLowerCase();
  const nameKey = String(emp.name || '').trim().toLowerCase();
  const agents = Array.isArray(activeRun.activeAgents) ? activeRun.activeAgents : [];
  for (const ag of agents) {
    if (!ag || typeof ag !== 'object') continue;
    const agRole = String(ag.role || ag.roleId || '').trim().toLowerCase();
    const agName = String(ag.roleName || '').trim().toLowerCase();
    if ((roleKey && agRole === roleKey) || (nameKey && agName === nameKey)) {
      return {
        working: true,
        action: String(ag.lastAction || ag.stage || activeRun.stageLabel || '').trim(),
      };
    }
  }
  const activeRoles = Array.isArray(activeRun.activeRoles) ? activeRun.activeRoles : [];
  if (roleKey && activeRoles.some((r) => String(r || '').trim().toLowerCase() === roleKey)) {
    return {
      working: true,
      action: String(activeRun.lastDetail || activeRun.stageLabel || '').trim(),
    };
  }
  return { working: false, action: '' };
}

export function computeFigmaWheelViewport(
  curVp = { x: 16, y: 16, scale: 1 },
  wheelEv = {},
  rect = { left: 0, top: 0 },
  { minScale = LAB_MIN_SCALE, maxScale = LAB_MAX_SCALE } = {}
) {
  const modeScale = wheelEv.deltaMode === 1 ? 28 : wheelEv.deltaMode === 2 ? 320 : 1;
  const dx = (Number(wheelEv.deltaX) || 0) * modeScale;
  const dy = (Number(wheelEv.deltaY) || 0) * modeScale;
  const vp = {
    x: Number(curVp?.x) || 0,
    y: Number(curVp?.y) || 0,
    scale: Number(curVp?.scale) || 1,
  };

  if (wheelEv.ctrlKey || wheelEv.metaKey) {
    const clampedDy = Math.max(-180, Math.min(180, dy));
    const factor = Math.exp(-clampedDy * 0.0022);
    const prevScale = vp.scale || 1;
    const nextScale = Math.max(minScale, Math.min(maxScale, Number((prevScale * factor).toFixed(3))));
    if (nextScale === prevScale) return vp;
    const cx = (Number(wheelEv.clientX) || 0) - (Number(rect?.left) || 0);
    const cy = (Number(wheelEv.clientY) || 0) - (Number(rect?.top) || 0);
    const ratio = nextScale / prevScale;
    return {
      x: Math.round(cx - (cx - vp.x) * ratio),
      y: Math.round(cy - (cy - vp.y) * ratio),
      scale: nextScale,
    };
  }

  if (wheelEv.shiftKey) {
    const horizDelta = Math.abs(dx) >= Math.abs(dy) && dx !== 0 ? dx : dy;
    return {
      ...vp,
      x: Math.round(vp.x - horizDelta),
    };
  }

  return {
    ...vp,
    x: Math.round(vp.x - dx),
    y: Math.round(vp.y - dy),
  };
}

const NODE_STATUS_META = {
  root: { icon: '🎯', label: 'Вопрос', cls: 'st-root' },
  queued: { icon: '🔵', label: 'В очереди', cls: 'st-queued' },
  running: { icon: '🟣', label: 'Проверяется', cls: 'st-running' },
  promising: { icon: '🟢', label: 'Перспективно', cls: 'st-promising' },
  winner: { icon: '🏆', label: 'Лучший', cls: 'st-winner' },
  dead: { icon: '⚫', label: 'Не подошло', cls: 'st-dead' },
};

const LAB_STATUS_RU = {
  idle: 'Готова к старту',
  running: 'Идёт исследование',
  paused: 'На паузе',
  concluded: 'Завершена',
  error: 'Ошибка',
};

const CONTEXT_RU = {
  sandbox: '📁 Отдельная папка',
  project: '📂 В проекте',
  self: '🧬 Внутри Quorum',
  incubator: '💡 Инкубатор идей',
};

const STATUS_SORT_WEIGHT = { winner: 0, promising: 1, running: 2, queued: 3, root: 0, dead: 4 };

export function filterCollapsedSubtrees(nodes = [], edges = [], collapsedIds = null) {
  const list = Array.isArray(nodes) ? nodes : [];
  const edgeList = Array.isArray(edges) ? edges : [];
  const collapsed = collapsedIds instanceof Set ? collapsedIds : new Set(Array.isArray(collapsedIds) ? collapsedIds : []);
  const childrenByParent = new Map();
  for (const n of list) {
    for (const pid of n.parentIds || []) {
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid).push(n.id);
    }
  }
  if (!collapsed.size) {
    return { visibleNodes: list, visibleEdges: edgeList, hiddenCountByNode: new Map(), childrenByParent };
  }

  const byId = new Map(list.map((n) => [n.id, n]));
  const hiddenIds = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of list) {
      if (hiddenIds.has(n.id) || n.id === 'n-root') continue;
      const parents = Array.isArray(n.parentIds) ? n.parentIds.filter((pid) => byId.has(pid)) : [];
      if (!parents.length) continue;
      const allParentsBlocked = parents.every((pid) => collapsed.has(pid) || hiddenIds.has(pid));
      if (allParentsBlocked) {
        hiddenIds.add(n.id);
        changed = true;
      }
    }
  }

  const hiddenCountByNode = new Map();
  for (const cid of collapsed) {
    const visited = new Set();
    const stack = [...(childrenByParent.get(cid) || [])];
    while (stack.length) {
      const cur = stack.pop();
      if (visited.has(cur) || !hiddenIds.has(cur)) continue;
      visited.add(cur);
      for (const next of childrenByParent.get(cur) || []) stack.push(next);
    }
    if (visited.size > 0) hiddenCountByNode.set(cid, visited.size);
  }

  const visibleNodes = list.filter((n) => !hiddenIds.has(n.id));
  const visibleIds = new Set(visibleNodes.map((n) => n.id));
  const visibleEdges = edgeList.filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to));
  return { visibleNodes, visibleEdges, hiddenCountByNode, childrenByParent };
}

export function computeLabLayout(nodes = [], edges = [], opts = {}) {
  const cardW = opts.cardW || LAB_CARD_W;
  const rootCardW = Math.max(cardW, opts.rootCardW || 312);
  const cardH = opts.cardH || LAB_CARD_H;
  const colGap = opts.colGap || LAB_COL_GAP;
  const rowGap = opts.rowGap || LAB_ROW_GAP;
  const pad = opts.padding || LAB_PADDING;
  const offsetX = Math.max(0, Number(opts.offsetX || 0));

  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { positions: new Map(), width: 640, height: 360, paths: [] };
  }

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const byDepth = new Map();
  let maxDepth = 0;

  for (const n of nodes) {
    const d = Math.max(0, Number(n.depth || 0));
    if (d > maxDepth) maxDepth = d;
    if (!byDepth.has(d)) byDepth.set(d, []);
    byDepth.get(d).push(n);
  }

  const positions = new Map();

  for (let d = 0; d <= maxDepth; d += 1) {
    const col = byDepth.get(d) || [];
    const barycenterOf = (node) => {
      const pCenters = (node.parentIds || [])
        .map((pid) => {
          const p = positions.get(pid);
          return p ? p.y + (p.h || cardH) / 2 : null;
        })
        .filter((v) => v !== null);
      if (!pCenters.length) return 0;
      return pCenters.reduce((sum, v) => sum + v, 0) / pCenters.length;
    };
    const orderIndex = new Map(col.map((n, idx) => [n.id, idx]));
    col.sort((a, b) => {
      const ya = barycenterOf(a);
      const yb = barycenterOf(b);
      if (Math.abs(ya - yb) > 0.5) return ya - yb;
      const ca = String(a.createdAt || '');
      const cb = String(b.createdAt || '');
      if (ca !== cb) return ca.localeCompare(cb);
      return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
    });

    const readHeight = (id) => {
      if (opts.nodeHeights instanceof Map) return Number(opts.nodeHeights.get(id) || 0);
      if (opts.nodeHeights && typeof opts.nodeHeights === 'object') return Number(opts.nodeHeights[id] || 0);
      return 0;
    };

    const colW = d === 0 ? rootCardW : cardW;
    const x = d === 0 ? pad + offsetX : pad + offsetX + rootCardW + colGap + (d - 1) * (cardW + colGap);
    let cursorY = pad;
    for (const node of col) {
      let desiredY = cursorY;
      const parentYs = (node.parentIds || [])
        .map((pid) => (positions.has(pid) ? positions.get(pid).y : null))
        .filter((v) => v !== null);
      if (parentYs.length > 0) {
        const avgParentY = parentYs.reduce((sum, v) => sum + v, 0) / parentYs.length;
        if (avgParentY > desiredY) desiredY = avgParentY;
      }
      const h = Math.max(cardH, Math.ceil(readHeight(node.id) || cardH));
      const y = Math.max(cursorY, desiredY);
      positions.set(node.id, { x, y, w: colW, h });
      cursorY = y + h + rowGap;
    }
  }

  // Выравниваем высоту столбцов: центрируем одиночный root относительно высоты всей схемы
  let maxBottom = 0;
  let maxRight = 0;
  for (const pos of positions.values()) {
    maxRight = Math.max(maxRight, pos.x + pos.w);
    maxBottom = Math.max(maxBottom, pos.y + pos.h);
  }
  const rootCol = byDepth.get(0) || [];
  if (rootCol.length === 1 && positions.size > 1) {
    const rPos = positions.get(rootCol[0].id);
    const totalInnerH = maxBottom - pad;
    const centeredY = Math.max(pad, pad + (totalInnerH - rPos.h) / 2);
    positions.set(rootCol[0].id, { ...rPos, y: centeredY });
  }

  const paths = [];
  for (const edge of edges || []) {
    const fromPos = positions.get(edge.from);
    const toPos = positions.get(edge.to);
    if (!fromPos || !toPos) continue;
    const toNode = byId.get(edge.to);
    const fromNode = byId.get(edge.from);
    const x1 = fromPos.x + fromPos.w;
    const y1 = fromPos.y + fromPos.h / 2;
    const x2 = toPos.x;
    const y2 = toPos.y + toPos.h / 2;
    const dx = Math.max(32, (x2 - x1) * 0.5);
    const dPath = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    paths.push({
      from: edge.from,
      to: edge.to,
      kind: edge.kind || 'branch',
      d: dPath,
      isDead: Boolean(toNode?.status === 'dead' || fromNode?.status === 'dead'),
      isWinner: Boolean(toNode?.status === 'winner'),
      isRunning: Boolean(toNode?.status === 'running'),
    });
  }

  return {
    positions,
    width: Math.max(640, maxRight + pad),
    height: Math.max(380, maxBottom + pad),
    paths,
  };
}

function collectAncestorSet(nodes = [], nodeId = '') {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const set = new Set();
  const walk = (id) => {
    if (!id || set.has(id)) return;
    set.add(id);
    const n = byId.get(id);
    if (!n) return;
    for (const pid of n.parentIds || []) walk(pid);
  };
  walk(nodeId);
  return set;
}

function buildBreadcrumbs(nodes = [], nodeId = '') {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const chain = [];
  const seen = new Set();
  const walk = (id) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const cur = byId.get(id);
    if (!cur) return;
    for (const pid of cur.parentIds || []) walk(pid);
    chain.push(cur);
  };
  walk(nodeId);
  return chain;
}

export function formatElapsedSec(isoOrMs) {
  if (!isoOrMs) return '00:00';
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs));
  if (!Number.isFinite(ts) || ts <= 0) return '00:00';
  const totalSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function buildAgentChipsHtml(activeAgents = []) {
  if (!Array.isArray(activeAgents) || activeAgents.length === 0) {
    return `<span class="q-lab-agent-chip is-wait"><span class="q-lab-spinner"></span><span>Подготовка следующего шага…</span></span>`;
  }
  return activeAgents
    .map(
      (a) => `
        <span class="q-lab-agent-chip" data-agent-chip="${esc(a.id)}">
          <span class="q-lab-spinner"></span>
          <span class="q-lab-agent-role">${esc(a.icon || '🤖')} ${esc(a.roleName || a.role)}</span>
          <span class="q-lab-model-pill" title="${esc(`${a.modelLabel || ''} (${a.effort || 'Default'})`)}">${esc(
            a.badge || a.modelLabel || 'Antigravity'
          )}</span>
          <span class="q-lab-timer" data-lab-timer data-since="${esc(a.startedAt || '')}">${esc(
            formatElapsedSec(a.startedAt)
          )}</span>
          <span class="q-lab-agent-act" data-lab-agent-action="${esc(a.id)}">${esc(a.lastAction || '')}</span>
        </span>`
    )
    .join('');
}

function renderAgentActionsHtml(actions = []) {
  if (!Array.isArray(actions) || actions.length === 0) return '';
  return actions
    .slice(-6)
    .map(
      (st) =>
        `<div class="q-lab-typing-step"><span>${esc(formatClock(st.ts))}</span><span>${esc(st.text)}</span></div>`
    )
    .join('');
}

function buildTypingCardsHtml(activeAgents = [], activeRun = null) {
  if (!Array.isArray(activeAgents) || activeAgents.length === 0) {
    if (!activeRun?.running) return '';
    return `
      <div class="q-lab-typing-card">
        <div class="q-lab-typing-top">
          <span class="q-lab-spinner"></span>
          <strong>Оркестратор Лаборатории</strong>
          <span class="q-lab-timer" data-lab-timer data-since="${esc(activeRun.lastEventAt || activeRun.startedAt || '')}">${esc(
            formatElapsedSec(activeRun.lastEventAt || activeRun.startedAt)
          )}</span>
        </div>
        <div class="q-lab-typing-act" data-lab-node-action>${esc(activeRun.lastDetail || activeRun.stageLabel || 'Подготовка…')}</div>
      </div>`;
  }
  return activeAgents
    .map(
      (a) => `
        <div class="q-lab-typing-card">
          <div class="q-lab-typing-top">
            <span class="q-lab-spinner"></span>
            <strong>${esc(a.icon || '🤖')} ${esc(a.roleName || a.role)}</strong>
            <span class="q-lab-model-pill">${esc(a.modelLabel || a.badge || 'Antigravity')} · ${esc(a.effort || 'Default')}</span>
            <span class="q-lab-timer" data-lab-timer data-since="${esc(a.startedAt || '')}">${esc(
              formatElapsedSec(a.startedAt)
            )}</span>
          </div>
          ${a.stage ? `<div class="q-lab-typing-stage">${esc(a.stage)}</div>` : ''}
          <div class="q-lab-typing-act" data-lab-agent-action="${esc(a.id)}">${esc(a.lastAction || 'Думает…')}</div>
          <div class="q-lab-typing-steps" data-lab-agent-steps="${esc(a.id)}">${renderAgentActionsHtml(a.actions)}</div>
        </div>`
    )
    .join('');
}

function formatClock(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function renderLabChatMessagesHtml({
  lab,
  chosenId = '',
  chatFilterNodeOnly = false,
  activeRun = null,
  windowState = null,
  allOpen = false,
}) {
  const allFeed = Array.isArray(lab?.feed) ? lab.feed : [];
  const filtered =
    chatFilterNodeOnly && chosenId
      ? allFeed.filter((m) => m.nodeId === chosenId || m.kind === 'directive')
      : allFeed;
  const win = windowState ? clampWindowState(windowState, filtered.length) : createWindowState(filtered.length);
  const sliced = sliceWindowItems(filtered, win);
  const visibleFeed = sliced.items;
  const topSentinel = renderWindowSentinelHtml({
    dir: 'up',
    start: sliced.start,
    end: sliced.end,
    total: sliced.total,
    remaining: sliced.prevCount,
  });
  const bottomSentinel = renderWindowSentinelHtml({
    dir: 'down',
    start: sliced.start,
    end: sliced.end,
    total: sliced.total,
    remaining: sliced.nextCount,
  });

  const cardsHtml =
    visibleFeed.length > 0
      ? visibleFeed
          .map((m, idx) => {
            const absIdx = sliced.start + idx;
            const isUser = m.role === 'user' || m.kind === 'directive';
            const modelPill =
              !isUser && (m.modelLabel || m.effort)
                ? `<span class="q-lab-model-pill" title="${esc(m.modelId || '')}">${esc(
                    m.modelLabel || 'Antigravity'
                  )} · ${esc(m.effort || 'Default')}</span>`
                : '';
            const metricBits = [];
            if (m.durationMs > 0) metricBits.push(`${(m.durationMs / 1000).toFixed(1)}с`);
            if (m.tokens > 0) {
              metricBits.push(m.tokens >= 1000 ? `${(m.tokens / 1000).toFixed(1)}k ток` : `${m.tokens} ток`);
            }
            if (m.cacheHitPct > 0) metricBits.push(`кэш ${m.cacheHitPct}%`);
            const metricsStr = metricBits.join(' · ');
            const rawTxt = String(m.text || m.summary || '');
            const isLong = rawTxt.length > 160 || rawTxt.includes('\n');
            const firstLine = rawTxt.split('\n')[0];
            const preview = isLong ? `${firstLine.slice(0, 150).trim()}…` : rawTxt;
            const stepsHtml =
              Array.isArray(m.steps) && m.steps.length > 0
                ? `<details class="q-lab-chat-steps"${allOpen ? ' open' : ''}>
                     <summary>Шаги агента (${m.steps.length})</summary>
                     <ul>${m.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
                   </details>`
                : '';
            return `
              <article class="q-lab-chat-msg ${isUser ? 'is-user' : ''} kind-${esc(m.kind || 'thought')}" data-msg-idx="${absIdx}">
                <div class="q-lab-chat-head">
                  <span class="q-lab-chat-who">${esc(m.icon || '🤖')} <strong>${esc(m.roleName || m.role)}</strong></span>
                  ${modelPill}
                  <span class="q-lab-chat-time">${esc(formatClock(m.ts))}</span>
                </div>
                <div class="q-lab-chat-meta">
                  ${m.cycle ? `<span class="q-lab-chat-tag">Виток ${Number(m.cycle)}</span>` : ''}
                  ${
                    m.nodeId
                      ? `<button type="button" class="q-lab-crumb" data-focus-node="${esc(m.nodeId)}">🌿 ${esc(
                          m.nodeTitle || m.nodeId
                        )}</button>`
                      : ''
                  }
                  ${m.stage ? `<span class="q-muted-sm">${esc(m.stage)}</span>` : ''}
                </div>
                ${
                  isLong
                    ? `<div class="q-lab-chat-body q-lab-md">${formatMarkdown(preview)}</div>
                       <details class="q-lab-chat-more"${allOpen ? ' open' : ''}>
                         <summary>Подробный ответ участника (${rawTxt.length} симв.)</summary>
                         <div class="q-lab-chat-body is-full q-lab-md">${formatMarkdown(rawTxt)}</div>
                       </details>`
                    : `<div class="q-lab-chat-body q-lab-md">${formatMarkdown(rawTxt)}</div>`
                }
                ${stepsHtml}
                ${metricsStr ? `<div class="q-lab-chat-foot">${esc(metricsStr)}</div>` : ''}
              </article>`;
          })
          .join('')
      : `<div class="q-empty" style="padding:18px 8px">
           ${
             lab?.status === 'error' && lab?.lastError
               ? `<div class="q-lab-chat-msg kind-error" style="text-align:left"><strong>⚠️ Прошлый виток завершился ошибкой</strong><div class="q-lab-chat-body">${esc(
                   lab.lastError
                 )}</div></div>`
               : activeRun?.running && activeRun.labId === lab?.id
                 ? 'Агенты уже работают — первые мысли появятся здесь сразу после завершения шага, а текущий прогресс виден ниже.'
                 : 'Лента рассуждений пока пуста. Запустите витки исследования — здесь будут публиковаться мысли моделей и результаты экспериментов.'
           }
         </div>`;

  const listHtml = visibleFeed.length > 0 ? `${topSentinel}${cardsHtml}${bottomSentinel}` : cardsHtml;

  const typingHtml =
    activeRun?.running && activeRun.labId === lab?.id
      ? `<div class="q-lab-typing-list" data-lab-typing-list>${buildTypingCardsHtml(activeRun.activeAgents || [], activeRun)}</div>`
      : '';

  return { listHtml, typingHtml, filteredCount: filtered.length, totalCount: allFeed.length, windowState: win };
}

function computeLabDeptCardsLayout(deptIds = [], rootPos = null, deptHeights = null, deptMemberCounts = null) {
  const x = 24;
  const w = LAB_DEPT_CARD_W;
  const readH = (id) => {
    if (deptHeights instanceof Map && deptHeights.has(id)) {
      return Math.max(76, Number(deptHeights.get(id) || LAB_DEPT_CARD_DEFAULT_H));
    }
    if (deptMemberCounts instanceof Map && deptMemberCounts.has(id)) {
      const cnt = Math.max(1, Number(deptMemberCounts.get(id) || 1));
      return 114 + cnt * 66;
    }
    return LAB_DEPT_CARD_DEFAULT_H;
  };
  const heights = deptIds.map((id) => readH(id));
  const totalCardsH = heights.reduce((sum, h) => sum + h, 0) + Math.max(0, deptIds.length - 1) * LAB_DEPT_CARD_GAP;
  const totalStackH = totalCardsH + (deptIds.length > 0 ? LAB_DEPT_CARD_GAP : 0) + LAB_DEPT_SLOT_H;
  const rootCy = rootPos ? rootPos.y + (rootPos.h || LAB_CARD_H) / 2 : 180;
  let cursorY = Math.max(24, Math.round(rootCy - totalStackH / 2));

  const targetX = rootPos ? rootPos.x : LAB_PADDING + LAB_DEPT_COL_OFFSET;
  const targetY = rootCy;
  const cards = deptIds.map((deptId, idx) => {
    const h = heights[idx];
    const y = cursorY;
    cursorY += h + LAB_DEPT_CARD_GAP;
    const x1 = x + w;
    const y1 = Math.round(y + h / 2);
    const dx = Math.max(36, (targetX - x1) * 0.5);
    const dPath = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${targetX - dx} ${targetY}, ${targetX} ${targetY}`;
    return { deptId, x, y, w, h, dPath };
  });

  const addSlot = { x, y: cursorY, w, h: LAB_DEPT_SLOT_H };
  const hubPos = {
    x: Math.round((x + w + targetX) / 2),
    y: Math.max(12, Math.round(targetY - 26)),
  };
  return {
    cards,
    addSlot,
    hubPos,
    minHeight: Math.max(240, cursorY + LAB_DEPT_SLOT_H + 24),
  };
}

export function reflowLabLayout(container) {
  if (!container) return;
  const meta = container.__labReflowState;
  const stageEl = container.querySelector('#q-lab-stage');
  const svgEl = stageEl?.querySelector('.q-lab-svg');
  if (!meta || !stageEl) return;

  const nodeHeights = new Map();
  stageEl.querySelectorAll('.q-lab-node[data-node-id]').forEach((el) => {
    const id = el.getAttribute('data-node-id');
    const h = el.offsetHeight;
    if (id && h > 0) nodeHeights.set(id, h);
  });
  if (nodeHeights.size === 0) return;

  const deptHeights = new Map();
  stageEl.querySelectorAll('.q-lab-dept-card[data-lab-dept-card]').forEach((el) => {
    const id = el.getAttribute('data-lab-dept-card');
    const h = el.offsetHeight;
    if (id && h > 0) deptHeights.set(id, h);
  });

  const offsetX = Math.max(0, Number(meta.deptOffsetX || 0));
  const layout = computeLabLayout(meta.renderNodes, meta.renderEdges, { nodeHeights, offsetX });
  const rootPos = layout.positions.get('n-root') || null;
  const deptLayout = offsetX > 0 ? computeLabDeptCardsLayout(meta.labDeptIds || [], rootPos, deptHeights) : null;
  const finalH = Math.max(layout.height, deptLayout?.minHeight || 0);

  const wPx = `${layout.width}px`;
  const hPx = `${finalH}px`;
  if (stageEl.style.width !== wPx) stageEl.style.width = wPx;
  if (stageEl.style.height !== hPx) stageEl.style.height = hPx;

  if (svgEl) {
    const wStr = String(layout.width);
    const hStr = String(finalH);
    const vb = `0 0 ${wStr} ${hStr}`;
    if (svgEl.getAttribute('width') !== wStr) svgEl.setAttribute('width', wStr);
    if (svgEl.getAttribute('height') !== hStr) svgEl.setAttribute('height', hStr);
    if (svgEl.getAttribute('viewBox') !== vb) svgEl.setAttribute('viewBox', vb);
  }

  stageEl.querySelectorAll('.q-lab-node[data-node-id]').forEach((el) => {
    const pos = layout.positions.get(el.getAttribute('data-node-id'));
    if (!pos) return;
    const leftPx = `${pos.x}px`;
    const topPx = `${pos.y}px`;
    if (el.style.left !== leftPx) el.style.left = leftPx;
    if (el.style.top !== topPx) el.style.top = topPx;
  });

  if (deptLayout) {
    for (const dc of deptLayout.cards) {
      const cardEl = stageEl.querySelector(`.q-lab-dept-card[data-lab-dept-card="${CSS.escape(dc.deptId)}"]`);
      if (cardEl) {
        cardEl.style.left = `${dc.x}px`;
        cardEl.style.top = `${dc.y}px`;
      }
      const dPathEl = svgEl?.querySelector(`.q-lab-dept-edge[data-dept-edge="${CSS.escape(dc.deptId)}"]`);
      if (dPathEl && dPathEl.getAttribute('d') !== dc.dPath) {
        dPathEl.setAttribute('d', dc.dPath);
      }
    }
    const slotEl = stageEl.querySelector('#q-lab-canvas-add-dept, .q-lab-dept-locked-note');
    if (slotEl) {
      slotEl.style.left = `${deptLayout.addSlot.x}px`;
      slotEl.style.top = `${deptLayout.addSlot.y}px`;
    }
    const hubEl = stageEl.querySelector('.q-lab-dept-hub');
    if (hubEl) {
      hubEl.style.left = `${deptLayout.hubPos.x}px`;
      hubEl.style.top = `${deptLayout.hubPos.y}px`;
    }
  }

  if (svgEl) {
    const pathMap = new Map(layout.paths.map((p) => [`${p.from}->${p.to}`, p.d]));
    svgEl.querySelectorAll('.q-lab-edge[data-edge-from][data-edge-to]').forEach((pathEl) => {
      const key = `${pathEl.getAttribute('data-edge-from')}->${pathEl.getAttribute('data-edge-to')}`;
      const d = pathMap.get(key);
      if (d && pathEl.getAttribute('d') !== d) {
        pathEl.setAttribute('d', d);
      }
    });
  }
}

export function centerStageOnNode(container, nodeId, curVp = { x: 16, y: 16, scale: 1 }, onViewportChange = null) {
  if (!container || !nodeId) return curVp;
  const vpEl = container.querySelector('#q-lab-viewport');
  const stageEl = container.querySelector('#q-lab-stage');
  const card = stageEl?.querySelector(`.q-lab-node[data-node-id="${CSS.escape(nodeId)}"]`);
  if (!vpEl || !stageEl || !card) return curVp;

  const scale = Number(curVp?.scale || 1);
  const cardCx = parseFloat(card.style.left || '0') + card.offsetWidth / 2;
  const cardCy = parseFloat(card.style.top || '0') + card.offsetHeight / 2;
  const nextVp = {
    x: Math.round(vpEl.clientWidth / 2 - cardCx * scale),
    y: Math.round(vpEl.clientHeight / 2 - cardCy * scale),
    scale,
  };
  stageEl.style.transform = `translate(${nextVp.x}px,${nextVp.y}px) scale(${nextVp.scale})`;
  onViewportChange?.(nextVp);
  return nextVp;
}

export function updateLabLiveWidgets(container, { lab = null, activeRun = null } = {}) {
  if (!container) return;
  container.querySelectorAll('[data-lab-timer]').forEach((el) => {
    const since = el.getAttribute('data-since');
    if (since) el.textContent = formatElapsedSec(since);
  });

  const runForThisLab = Boolean(lab && activeRun?.running && activeRun.labId === lab.id);
  container.querySelectorAll('.q-lab-dept-card[data-lab-dept-card]').forEach((cardEl) => {
    let anyWorking = false;
    cardEl.querySelectorAll('.q-lab-dept-row[data-emp-role]').forEach((rowEl) => {
      const roleId = rowEl.getAttribute('data-emp-role') || '';
      const name = rowEl.getAttribute('data-emp-name') || '';
      const ws = matchEmployeeActiveRun({ roleId, name }, activeRun, runForThisLab);
      rowEl.classList.toggle('is-working', ws.working);
      if (ws.working) anyWorking = true;
      const pillEl = rowEl.querySelector('.q-lab-dept-working-pill');
      if (pillEl) pillEl.hidden = !ws.working;
      const actEl = rowEl.querySelector('[data-emp-live-act]');
      if (actEl) {
        actEl.textContent = ws.working ? ws.action || 'Выполняет шаг…' : '';
        actEl.hidden = !ws.working;
      }
    });
    cardEl.classList.toggle('has-working', anyWorking);
  });

  if (!runForThisLab) return;

  const phaseEl = container.querySelector('[data-lab-phase-label]');
  if (phaseEl && activeRun.stageLabel) {
    phaseEl.textContent = activeRun.stageLabel;
  }

  const agents = Array.isArray(activeRun.activeAgents) ? activeRun.activeAgents : [];
  const chipsWrap = container.querySelector('[data-lab-agent-chips]');
  if (chipsWrap) {
    const curIds = Array.from(chipsWrap.querySelectorAll('[data-agent-chip]')).map((n) => n.getAttribute('data-agent-chip'));
    const nextIds = agents.map((a) => a.id);
    if (curIds.length !== nextIds.length || curIds.some((id, idx) => id !== nextIds[idx])) {
      chipsWrap.innerHTML = buildAgentChipsHtml(agents);
    } else {
      for (const a of agents) {
        const actEl = chipsWrap.querySelector(`[data-lab-agent-action="${CSS.escape(a.id)}"]`);
        if (actEl) actEl.textContent = a.lastAction || '';
      }
    }
  }

  const typingList = container.querySelector('[data-lab-typing-list]');
  if (typingList) {
    const curIds = Array.from(typingList.querySelectorAll('[data-lab-agent-action]')).map((n) =>
      n.getAttribute('data-lab-agent-action')
    );
    const nextIds = agents.map((a) => a.id);
    if (curIds.length !== nextIds.length || curIds.some((id, idx) => id !== nextIds[idx])) {
      typingList.innerHTML = buildTypingCardsHtml(agents, activeRun);
    } else {
      for (const a of agents) {
        const actEl = typingList.querySelector(`[data-lab-agent-action="${CSS.escape(a.id)}"]`);
        if (actEl) actEl.textContent = a.lastAction || 'Думает…';
        const stepsEl = typingList.querySelector(`[data-lab-agent-steps="${CSS.escape(a.id)}"]`);
        if (stepsEl) stepsEl.innerHTML = renderAgentActionsHtml(a.actions);
      }
    }
  }

  const detailText =
    (agents[0]?.lastAction && `${agents[0].roleName}: ${agents[0].lastAction}`) ||
    activeRun.lastDetail ||
    activeRun.stageLabel ||
    '';
  container.querySelectorAll('[data-lab-node-action]').forEach((el) => {
    if (detailText) el.textContent = detailText;
  });
}

function formatLabTelemetryPill(lab) {
  const cached = lab?.summary?.telemetry;
  let totalTokens = Number(cached?.totalTokens || 0);
  let totalDurationMs = Number(cached?.totalDurationMs || 0);
  let agentCalls = Number(cached?.agentCalls || 0);
  let uniqueFilesCount = Number(cached?.uniqueFilesCount || 0);
  if (!cached) {
    for (const item of lab?.feed || []) {
      const tok = Number(item?.tokens || item?.usage?.totalTokens || 0);
      const dur = Number(item?.durationMs || 0);
      if (Number.isFinite(tok) && tok > 0) totalTokens += tok;
      if (Number.isFinite(dur) && dur > 0) totalDurationMs += dur;
      if (tok > 0 || dur > 0) agentCalls += 1;
    }
    const files = new Set();
    for (const n of lab?.nodes || []) {
      for (const f of n?.files || []) {
        const clean = String(f || '').trim();
        if (clean) files.add(clean);
      }
    }
    uniqueFilesCount = files.size;
  }
  const bits = [];
  if (totalTokens > 0) bits.push(`⚡ ${formatTokensCompact(totalTokens)}`);
  const durStr = formatDurationCompact(totalDurationMs);
  if (durStr) bits.push(`⏱️ ${durStr}`);
  if (uniqueFilesCount > 0) bits.push(`📄 ${uniqueFilesCount} файл.`);
  if (agentCalls > 0) bits.push(`🤖 ${agentCalls}`);
  if (bits.length === 0) return '';
  return `<span class="q-lab-tel-pill" title="Суммарные ресурсы и артефакты лаборатории">${esc(bits.join(' · '))}</span>`;
}

export function formatLabHealthPill(lab) {
  const hs = lab?.healthStats;
  const tt = lab?.telemetryTotals;
  if (!hs && !tt) return '';
  const bits = [];
  const timeouts = Number(hs?.devTimeouts || 0);
  const salvPass = Number(hs?.salvagePasses || 0);
  const salvFail = Number(hs?.salvageFails || 0);
  const errs = Number(hs?.cycleErrors || 0);
  const gpuSharePct = Number(hs?.gpuComputeSharePct || 0);
  const gpuComputeMs = Number(hs?.totalGpuComputeMs || 0);
  const blHits = Number(hs?.baselineCacheHits || 0);
  const cutoffsA = Number(hs?.phaseAEarlyCutoffs || 0);
  const fastRevs = Number(hs?.fastPathReviews || 0);
  const fastRevPct = Number(hs?.fastPathReviewPct || 0);
  const webSkipped = Number(hs?.webScoutSkipped || 0);
  if (timeouts > 0) bits.push(`⏱️ TO: ${timeouts}`);
  if (salvPass > 0 || salvFail > 0) bits.push(`🛟 ${salvPass}/${salvFail}`);
  if (errs > 0) bits.push(`⚠️ ${errs}`);
  if (gpuComputeMs > 0 && gpuSharePct > 0) bits.push(`🎮 GPU ${gpuSharePct}%`);
  if (blHits > 0) bits.push(`♻️ BL:${blHits}`);
  if (cutoffsA > 0) bits.push(`✂️ ФазаA:${cutoffsA}`);
  if (fastRevs > 0 && fastRevPct > 0) bits.push(`⚡ FastRev:${fastRevPct}%`);
  if (webSkipped > 0) bits.push(`🔎 Кэш:${webSkipped}`);
  const inTok = Number(tt?.inputTokens || 0);
  const totTok = Number(tt?.totalTokens || 0);
  const cachedTok = Number(tt?.cachedTokens || 0);
  const cacheDenom = inTok > 0 ? inTok + cachedTok : totTok > 0 ? totTok + cachedTok : 0;
  if (cacheDenom > 0 && cachedTok > 0) {
    const pct = Math.min(100, Math.round((cachedTok / cacheDenom) * 100));
    bits.push(`⚡ кэш ${pct}%`);
  }
  if (!bits.length) return '';
  return `<span class="q-lab-health-pill" title="Надёжность прогонов, ускорение R&D и кэш (таймауты, GPU%, Baseline-кэш, Фаза A, Fast-Path, KV-кэш)">${esc(bits.join(' · '))}</span>`;
}

export function buildLabLeaderboardRows(lab) {
  const nodes = Array.isArray(lab?.nodes) ? lab.nodes : [];
  const candidates = nodes.filter((n) => n && n.id !== 'n-root' && (n.status === 'winner' || n.status === 'promising'));
  if (!candidates.length) return { columns: [], rows: [] };

  const populatedKeys = new Set();
  for (const n of candidates) {
    for (const it of Array.isArray(n.verifiedMetrics?.items) ? n.verifiedMetrics.items : []) {
      const k = String(it.key || it.label || '').toLowerCase().trim();
      if (k) populatedKeys.add(k);
    }
    for (const m of Array.isArray(n.metrics) ? n.metrics : []) {
      const k = String(m.label || '').toLowerCase().trim();
      if (k) populatedKeys.add(k);
    }
  }

  const schemaCols = Array.isArray(lab?.metricSchema)
    ? lab.metricSchema
        .slice(0, 4)
        .map((s) => ({
          key: String(s.key || s.label || '').toLowerCase(),
          label: String(s.label || s.key || ''),
          direction: s.direction === 'min' || s.direction === 'lower' ? 'min' : 'max',
        }))
        .filter((c) => c.key && (populatedKeys.size === 0 || populatedKeys.has(c.key)))
    : [];

  const cols = [...schemaCols];
  const seenKeys = new Set(cols.map((c) => c.key));
  if (cols.length < 4) {
    for (const n of candidates) {
      const vItems = Array.isArray(n.verifiedMetrics?.items) ? n.verifiedMetrics.items : [];
      for (const it of vItems) {
        const k = String(it.key || it.label || '').toLowerCase();
        if (!k || seenKeys.has(k)) continue;
        seenKeys.add(k);
        cols.push({
          key: k,
          label: String(it.label || it.key || k),
          direction: /loss|bpb|latency|time|vram|error|nan|cost/i.test(k) ? 'min' : 'max',
        });
        if (cols.length >= 4) break;
      }
      if (cols.length >= 4) break;
      const mItems = Array.isArray(n.metrics) ? n.metrics : [];
      for (const m of mItems) {
        const k = String(m.label || '').toLowerCase().trim();
        if (!k || seenKeys.has(k)) continue;
        seenKeys.add(k);
        cols.push({
          key: k,
          label: String(m.label || k),
          direction: /loss|bpb|latency|time|vram|error|nan|cost/i.test(k) ? 'min' : 'max',
        });
        if (cols.length >= 4) break;
      }
      if (cols.length >= 4) break;
    }
  }

  const rows = candidates.map((n) => {
    const vItems = Array.isArray(n.verifiedMetrics?.items) ? n.verifiedMetrics.items : [];
    const mItems = Array.isArray(n.metrics) ? n.metrics : [];
    const cellByKey = new Map();
    for (const it of vItems) {
      const k = String(it.key || it.label || '').toLowerCase();
      cellByKey.set(k, {
        text: String(it.value ?? ''),
        numValue: it.numValue !== undefined && it.numValue !== null ? Number(it.numValue) : null,
        status: it.status || 'neutral',
      });
    }
    for (const m of mItems) {
      const k = String(m.label || '').toLowerCase().trim();
      if (cellByKey.has(k)) continue;
      const raw = String(m.value ?? '');
      const numMatch = raw.match(/[-+]?\d+(?:\.\d+)?/);
      cellByKey.set(k, {
        text: raw,
        numValue: numMatch ? Number(numMatch[0]) : null,
        status: 'neutral',
      });
    }
    const cells = cols.map((c) => cellByKey.get(c.key) || { text: '—', numValue: null, status: 'neutral' });
    return {
      nodeId: n.id,
      title: n.title || n.id,
      status: n.status,
      supersededBy: n.supersededBy || null,
      metricsVerified: Boolean(n.verifiedMetrics?.verified),
      hardLimitViolated: Boolean(n.verifiedMetrics?.hardLimitViolated),
      beatsBaselineCount: Number(n.verifiedMetrics?.beatsBaselineCount || 0),
      cells,
    };
  });

  const firstDir = cols[0]?.direction || 'max';
  rows.sort((a, b) => {
    const rankStatus = (r) => (r.status === 'winner' ? (r.supersededBy ? 1 : 2) : 0);
    const stDiff = rankStatus(b) - rankStatus(a);
    if (stDiff !== 0) return stDiff;
    const verA = a.metricsVerified && !a.hardLimitViolated ? 1 : 0;
    const verB = b.metricsVerified && !b.hardLimitViolated ? 1 : 0;
    if (verB !== verA) return verB - verA;
    if (b.beatsBaselineCount !== a.beatsBaselineCount) return b.beatsBaselineCount - a.beatsBaselineCount;
    const nA = a.cells[0]?.numValue;
    const nB = b.cells[0]?.numValue;
    if (Number.isFinite(nA) && Number.isFinite(nB) && nA !== nB) {
      return firstDir === 'min' ? nA - nB : nB - nA;
    }
    return String(a.title).localeCompare(String(b.title), 'ru');
  });

  return { columns: cols, rows };
}

function formatLabModelShort(modelId = '') {
  const s = String(modelId || '').toLowerCase();
  const family = /neon/i.test(s) ? 'Neon' : /hydrogen/i.test(s) ? 'Hydrogen' : modelId ? String(modelId) : 'Hydrogen';
  const tier = /high/i.test(s) ? 'High' : /medium/i.test(s) ? 'Med' : /low/i.test(s) ? 'Low' : '';
  return tier && (family === 'Neon' || family === 'Hydrogen') ? `${family} (${tier})` : family;
}

const PROVIDER_SHORT_RU = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
};

function formatLabActorModelBadge(emp, fallbackModelId = '') {
  const prov = String(emp?.provider || '').trim().toLowerCase();
  const customModel = String(emp?.model || '').trim();
  const shortModel = formatLabModelShort(customModel || fallbackModelId);
  if (prov && prov !== 'antigravity') {
    const provLabel = PROVIDER_SHORT_RU[prov] || prov;
    return customModel ? `${provLabel} · ${shortModel}` : provLabel;
  }
  if (prov === 'antigravity' && customModel) {
    return `${PROVIDER_SHORT_RU.antigravity} · ${shortModel}`;
  }
  return shortModel;
}

export function renderLabView(container, ctx) {
  if (!container) return;
  if (typeof document !== 'undefined') document.body?.classList.remove('q-col-resizing');
  if (typeof container.__disposeParamsClose === 'function') {
    container.__disposeParamsClose();
    container.__disposeParamsClose = null;
  }
  if (typeof container.__labCleanupKeyListeners === 'function') {
    container.__labCleanupKeyListeners();
    container.__labCleanupKeyListeners = null;
  }
  if (container.__labResizeObserver) {
    try {
      container.__labResizeObserver.disconnect();
    } catch {
      // ignore
    }
    container.__labResizeObserver = null;
  }
  const {
    labs = [],
    lab = null,
    departments = [],
    talent = null,
    chairmanModel = 'gemini-4-neon-high',
    teamModel = 'gemini-4-hydrogen-high',
    projectDepartmentIds = [],
    projectName = '',
    isIncubatorMode = false,
    sideCollapsed = false,
    deptPaletteOpen = false,
    activeRun = null,
    selectedNodeId = '',
    sideTab = 'inspector',
    chatFilterNodeOnly = false,
    hideDead = false,
    collapsedIds = null,
    viewport = { x: 16, y: 16, scale: 1 },
    onViewportChange,
    onSelectLab,
    onToggleSideCollapsed,
    onToggleDeptPalette,
    onUpdateLabDepartments,
    onOpenDeptDrawer,
    onOpenQuickNewDept,
    onOpenNewLabModal,
    onDeleteLab,
    onRunCycles,
    onResumeLab,
    onPauseLab,
    onStopLab,
    onConcludeLab,
    onAddDirective,
    onSelectNode,
    onToggleCollapseNode,
    onOpenSummaryModal,
    onChangeGoalMode,
    onUpdateLabGoal,
    onChangeComputeProfile,
    onAdoptToIncubator,
    onCrossoverNodes,
    onToggleHideDead,
    onRunNodeNow,
    onSetSideTab,
    onToggleChatFilter,
    onDeepenNode,
    onAddChildNode,
    onMarkNodeStatus,
    onToSwarm,
    onOpenFile,
  } = ctx;

  if (container.__labReflowRafId && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(container.__labReflowRafId);
    container.__labReflowRafId = null;
  }

  if (!lab) {
    const emptyText =
      'Задайте открытую исследовательскую задачу — команда построит интерактивное дерево гипотез слева направо, проверит варианты кодом/бенчмарками в песочнице, отсеет тупики и соберёт сводный Блок Саммари.';
    container.innerHTML = `
      <div class="q-lab-empty">
        <div class="q-lab-empty-card">
          <div class="q-lab-empty-title">🧪 Лаборатория R&amp;D${projectName ? ` · ${esc(projectName)}` : ''}</div>
          <p>${emptyText}</p>
          <div class="q-lab-empty-actions">
            ${
              labs.length > 0
                ? `<select id="q-lab-pick-empty" class="q-lab-select">${labs
                    .map((l) => `<option value="${esc(l.id)}">${esc(l.title)} (${l.completedCycles} в.)</option>`)
                    .join('')}</select>
                   <button type="button" class="q-btn q-btn-ghost" id="q-lab-open-picked">Открыть</button>`
                : ''
            }
            <button type="button" class="q-btn q-btn-primary" id="q-lab-empty-new">+ Новая лаборатория</button>
          </div>
        </div>
      </div>`;

    container.querySelector('#q-lab-empty-new')?.addEventListener('click', () => onOpenNewLabModal?.());
    container.querySelector('#q-lab-open-picked')?.addEventListener('click', () => {
      const sel = container.querySelector('#q-lab-pick-empty');
      if (sel?.value) onSelectLab?.(sel.value);
    });
    return;
  }

  const labNodes = Array.isArray(lab.nodes) ? lab.nodes : [];
  const chosenId = selectedNodeId && labNodes.some((n) => n.id === selectedNodeId)
    ? selectedNodeId
    : lab.activeNodeId || labNodes.find((n) => n.status === 'winner')?.id || labNodes[0]?.id || '';
  const selectedNode = labNodes.find((n) => n.id === chosenId) || null;
  const highlightedAncestors = chosenId ? collectAncestorSet(labNodes, chosenId) : new Set();

  const labRunActive = Boolean(activeRun?.running && activeRun.labId === lab.id);
  const isRunning = lab.status === 'running' || labRunActive;
  const goalLocked = Boolean(
    isRunning ||
      (lab.status && lab.status !== 'idle') ||
      Number(lab.completedCycles || 0) > 0 ||
      labNodes.length > 1
  );
  const activeAgents = labRunActive && Array.isArray(activeRun.activeAgents) ? activeRun.activeAgents : [];
  const showSeedGhost = isRunning && labNodes.length <= 1;
  const rawNodes = showSeedGhost
    ? [
        ...labNodes,
        {
          id: '__seed-ghost__',
          parentIds: ['n-root'],
          depth: 1,
          title: 'Генерация стартовых гипотез…',
          hypothesis:
            activeAgents[0]?.lastAction ||
            activeRun?.lastDetail ||
            'Команда изучает задачу и формирует конкурентные гипотезы 1-го уровня',
          status: 'running',
          isGhost: true,
          createdAt: new Date().toISOString(),
        },
      ]
    : labNodes;
  const preNodes = hideDead
    ? rawNodes.filter((n) => n.status !== 'dead' || n.id === chosenId || n.id === 'n-root')
    : rawNodes;
  const preNodeIds = new Set(preNodes.map((n) => n.id));
  const rawEdges = showSeedGhost
    ? [...(lab.edges || []), { from: 'n-root', to: '__seed-ghost__', kind: 'branch' }]
    : lab.edges || [];
  const preEdges = hideDead
    ? rawEdges.filter((e) => preNodeIds.has(e.from) && preNodeIds.has(e.to))
    : rawEdges;
  const {
    visibleNodes: renderNodes,
    visibleEdges: renderEdges,
    hiddenCountByNode,
    childrenByParent,
  } = filterCollapsedSubtrees(preNodes, preEdges, collapsedIds);
  const collapsedSet = collapsedIds instanceof Set ? collapsedIds : new Set(Array.isArray(collapsedIds) ? collapsedIds : []);
  const deptById = new Map((departments || []).map((d) => [d.id, d]));
  const rawLabDeptIds = Array.isArray(lab.departmentIds) && lab.departmentIds.length
    ? lab.departmentIds
    : lab.departmentId
      ? [lab.departmentId]
      : departments[0]?.id
        ? [departments[0].id]
        : [];
  const labDeptIds = [...new Set(rawLabDeptIds.filter((did) => deptById.has(did)))];
  if (!labDeptIds.length && departments[0]?.id) labDeptIds.push(departments[0].id);
  const labDepts = labDeptIds.map((did) => deptById.get(did)).filter(Boolean);
  const deptOffsetX = labDepts.length > 0 || departments.length > 0 ? LAB_DEPT_COL_OFFSET : 0;
  const deptMemberCounts = new Map(
    labDepts.map((d) => [d.id, (d.members || []).filter((m) => m.enabled !== false).length])
  );
  const layout = computeLabLayout(renderNodes, renderEdges, { offsetX: deptOffsetX });
  const rootPos = layout.positions.get('n-root') || null;
  const deptLayout = deptOffsetX > 0 ? computeLabDeptCardsLayout(labDeptIds, rootPos, null, deptMemberCounts) : null;
  const stageHeight = Math.max(layout.height, deptLayout?.minHeight || 0);

  const summary = lab.summary || {};
  const counts = {
    verified: labNodes.filter((n) => n.status === 'promising' || n.status === 'winner').length,
    winners: labNodes.filter((n) => n.status === 'winner').length,
    queued: labNodes.filter((n) => n.status === 'queued' || n.status === 'running').length,
    dead: labNodes.filter((n) => n.status === 'dead').length,
    depth1Total: labNodes.filter((n) => Number(n.depth) === 1).length,
    depth1Done: labNodes.filter((n) => Number(n.depth) === 1 && ['winner', 'promising', 'dead'].includes(n.status)).length,
  };

  const feedCount = Array.isArray(lab.feed) ? lab.feed.length : 0;
  const activeSideTab = sideTab === 'chat' ? 'chat' : 'inspector';
  const prevLabIdForWin = container.dataset?.renderedLabId || '';
  const isNewLabForWin = prevLabIdForWin !== String(lab.id || '');
  const prevChatScrollForWin = container.querySelector('#q-lab-chat-scroll');
  const chatNearBottomForWin =
    !prevChatScrollForWin ||
    prevChatScrollForWin.scrollHeight - prevChatScrollForWin.scrollTop - prevChatScrollForWin.clientHeight < 80;
  if (!container.__labChatWinMap) container.__labChatWinMap = new Map();
  const labChatWinKey = `${lab.id}::${chatFilterNodeOnly ? chosenId : 'all'}`;
  const labFilteredFeed =
    chatFilterNodeOnly && chosenId
      ? (lab.feed || []).filter((m) => m.nodeId === chosenId || m.kind === 'directive')
      : lab.feed || [];
  const prevLabWin = container.__labChatWinMap.get(labChatWinKey) || null;
  const labChatWin =
    labFilteredFeed.length <= DEFAULT_WINDOW_SIZE
      ? createWindowState(labFilteredFeed.length)
      : prevLabWin
        ? followTailWindow(prevLabWin, labFilteredFeed.length, {
            isPinnedToBottom: isNewLabForWin || (chatNearBottomForWin && !prevLabWin.hasNext),
          })
        : createWindowState(labFilteredFeed.length);
  container.__labChatWinMap.set(labChatWinKey, labChatWin);

  const inspectorTabHtml = selectedNode
    ? (() => {
        const stMeta = NODE_STATUS_META[selectedNode.status] || NODE_STATUS_META.queued;
        const crumbs = buildBreadcrumbs(labNodes, selectedNode.id);
        const filesHtml = (selectedNode.files || [])
          .map(
            (f) =>
              `<button type="button" class="q-link-btn q-lab-file-btn" data-open-file="${esc(f)}" data-repo-path="${esc(
                lab.worktreePath || ''
              )}">📄 ${esc(f)}</button>`
          )
          .join('');
        const isNodeRunning = selectedNode.status === 'running' || (labRunActive && activeRun?.nodeId === selectedNode.id);
        const lockMutations = isNodeRunning;
        const inspBannerHtml = isNodeRunning
          ? `
            <div class="q-lab-insp-live">
              <div class="q-lab-insp-live-top">
                <span class="q-lab-spinner"></span>
                <strong>Вариант проверяется сейчас</strong>
                <span class="q-lab-timer" data-lab-timer data-since="${esc(activeAgents[0]?.startedAt || activeRun?.startedAt || '')}">${esc(
                  formatElapsedSec(activeAgents[0]?.startedAt || activeRun?.startedAt)
                )}</span>
              </div>
              <div class="q-lab-insp-live-agents" data-lab-agent-chips>${buildAgentChipsHtml(activeAgents)}</div>
              <div class="q-lab-insp-live-hint">Дождитесь завершения шага или нажмите «⏸ Пауза», чтобы изменить статус вручную.</div>
            </div>`
          : '';
        return `
            ${inspBannerHtml}
            <div class="q-lab-insp-head">
              <span class="q-lab-node-badge ${esc(stMeta.cls)}">${stMeta.icon} ${esc(stMeta.label)}</span>
              <span class="q-muted-sm">Уровень ${selectedNode.depth}</span>
              ${selectedNode.verifiedMetrics?.verified ? '<span class="q-metric-pill is-verified" title="Метрики подтверждены кодом">✓ код</span>' : ''}
              ${selectedNode.verifiedMetrics?.hardLimitViolated ? '<span class="q-metric-pill is-violated" title="Нарушен жёсткий лимит">⚠️ лимит</span>' : ''}
              ${selectedNode.supersededBy ? `<span class="q-session-badge" title="Заменено более новым победителем">↪ ${esc(selectedNode.supersededBy)}</span>` : ''}
              ${selectedNode.id !== 'n-root' ? '<button type="button" class="q-btn q-btn-xs q-btn-ghost" data-focus-node="n-root" style="margin-left:auto;">🎯 К цели</button>' : ''}
            </div>
            ${
              crumbs.length > 1
                ? `<div class="q-lab-crumbs">
                     ${crumbs
                       .map(
                         (c, idx) =>
                           `${idx > 0 ? '<span>→</span>' : ''}<button type="button" class="q-lab-crumb" data-focus-node="${esc(
                             c.id
                           )}">${esc(c.title)}</button>`
                       )
                       .join('')}
                   </div>`
                : ''
            }
            ${
              selectedNode.id === 'n-root' || Number(selectedNode.depth) === 0
                ? `<div class="q-focus-card" style="margin-bottom:10px;">
                     ${
                       goalLocked
                         ? `<div class="q-lab-insp-block">
                              <div class="q-lab-insp-lbl">Текст стартовой цели</div>
                              <div class="q-lab-goal-ro">${esc(lab.goal || selectedNode.hypothesis || '')}</div>
                            </div>
                            ${
                              String(lab.criteria || '').trim()
                                ? `<div class="q-lab-insp-block">
                                     <div class="q-lab-insp-lbl">Критерии успеха и ограничения</div>
                                     <div class="q-lab-goal-ro is-criteria">${esc(lab.criteria)}</div>
                                   </div>`
                                : ''
                            }
                            <div class="q-lab-insp-metrics"><span class="q-metric-pill">${
                              lab.goalMode === 'multi' ? '🧩 Режим: Набор решений' : '🏆 Режим: 1 лучшее'
                            }</span></div>
                            <div class="q-lab-insp-lock-note">🔒 Цель зафиксирована после запуска — уточнения отправляйте директивой в чат.</div>`
                         : `<label class="q-field">
                              <span>Текст стартовой цели</span>
                              <textarea id="q-lab-root-goal-in" class="q-lab-root-goal-ta" rows="10" maxlength="10000">${esc(lab.goal || selectedNode.hypothesis || '')}</textarea>
                            </label>
                            <label class="q-field">
                              <span>Критерии успеха и ограничения</span>
                              <textarea id="q-lab-root-criteria-in" class="q-lab-root-criteria-ta" rows="4" maxlength="2000" placeholder="Например: точность >= 95%, простота внедрения...">${esc(lab.criteria || '')}</textarea>
                            </label>
                            <div class="q-field">
                              <span>Режим результата</span>
                              <div class="q-root-mode-seg" role="group" aria-label="Режим результата">
                                <button type="button" class="q-root-mode-btn${lab.goalMode !== 'multi' ? ' active' : ''}" data-root-insp-mode="single">🏆 1 лучшее</button>
                                <button type="button" class="q-root-mode-btn${lab.goalMode === 'multi' ? ' active' : ''}" data-root-insp-mode="multi">🧩 Набор решений</button>
                              </div>
                              <input type="hidden" id="q-lab-root-mode-in" value="${lab.goalMode === 'multi' ? 'multi' : 'single'}">
                            </div>`
                     }
                     <div style="display:flex;flex-wrap:wrap;gap:6px;">
                       ${goalLocked ? '' : '<button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-lab-save-goal-btn">💾 Сохранить цель</button>'}
                       <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-jump-chat-btn">💬 Ход рассуждений</button>
                       <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-jump-summary-btn">📊 Итог</button>
                     </div>
                   </div>`
                : `<div class="q-lab-insp-block">
                     <div class="q-lab-insp-lbl">Гипотеза / суть</div>
                     <div class="q-lab-insp-txt">${esc(selectedNode.hypothesis || '')}</div>
                   </div>`
            }
            ${
              selectedNode.metrics?.length
                ? `<div class="q-lab-insp-metrics">${selectedNode.metrics
                    .map((m) => `<span class="q-metric-pill">${esc(m.label)}: <strong>${esc(m.value)}</strong></span>`)
                    .join('')}</div>`
                : ''
            }
            ${
              selectedNode.verdict
                ? `<div class="q-lab-insp-block">
                     <div class="q-lab-insp-lbl">Вердикт</div>
                     <div class="q-lab-insp-txt q-lab-md">${formatMarkdown(selectedNode.verdict)}</div>
                   </div>`
                : ''
            }
            ${
              selectedNode.qaCritique
                ? `<div class="q-lab-insp-block">
                     <div class="q-lab-insp-lbl">🛡️ Критика QA</div>
                     <div class="q-lab-insp-txt q-lab-md">${formatMarkdown(selectedNode.qaCritique)}</div>
                   </div>`
                : ''
            }
            ${
              selectedNode.deadReason
                ? `<div class="q-lab-insp-block is-dead">
                     <div class="q-lab-insp-lbl">Причина остановки ветки</div>
                     <div class="q-lab-insp-txt">${esc(selectedNode.deadReason)}</div>
                   </div>`
                : ''
            }
            ${
              filesHtml
                ? `<div class="q-lab-insp-block">
                     <div class="q-lab-insp-lbl">Файлы эксперимента</div>
                     <div class="q-lab-insp-files">${filesHtml}</div>
                   </div>`
                : ''
            }
            ${
              selectedNode.execLog
                ? `<details class="q-lab-exec-details">
                     <summary>Вывод эксперимента и замеров</summary>
                     <pre class="q-diff-pre">${esc(selectedNode.execLog)}</pre>
                   </details>`
                : ''
            }
            ${
              selectedNode.id !== 'n-root'
                ? `<div class="q-lab-insp-actions">
                     ${
                       selectedNode.status !== 'dead'
                         ? `${
                             selectedNode.status === 'queued'
                               ? `<button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-lab-node-run-now" ${
                                   isRunning ? 'disabled title="Дождитесь окончания шага или нажмите Пауза"' : ''
                                 }>▶ Проверить сейчас</button>`
                               : `<button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-lab-node-deepen" ${
                                   isRunning ? 'disabled title="Дождитесь окончания шага или нажмите Пауза"' : ''
                                 }>🌿 Углубить ветку</button>`
                           }
                            <button type="button" class="q-btn q-btn-xs q-btn-approve" id="q-lab-node-winner" ${
                              lockMutations ? 'disabled title="Дождитесь окончания проверки или нажмите Пауза"' : ''
                            }>🏆 Отметить лучшим</button>
                            <button type="button" class="q-btn q-btn-xs q-btn-danger" id="q-lab-node-dead" ${
                              lockMutations ? 'disabled title="Дождитесь окончания проверки или нажмите Пауза"' : ''
                            }>✕ Не подошло</button>`
                         : `<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-node-revive">♻️ Вернуть в работу</button>`
                     }
                     <button type="button" class="q-btn q-btn-xs" id="q-lab-node-swarm">🧪 Новая сессия на базе ветки</button>
                   </div>
                   ${(() => {
                     if (selectedNode.status !== 'winner' && selectedNode.status !== 'promising') return '';
                     const partners = (lab.nodes || []).filter(
                       (n) => n && n.id !== 'n-root' && n.id !== selectedNode.id && (n.status === 'winner' || n.status === 'promising')
                     );
                     if (!partners.length) return '';
                     return `
                       <div class="q-lab-crossover-row">
                         <select id="q-lab-crossover-partner" class="q-lab-select" title="Второй родитель для гибрида">
                           ${partners
                             .map((p) => `<option value="${esc(p.id)}">${p.status === 'winner' ? '🏆 ' : ''}${esc(p.title)}</option>`)
                             .join('')}
                         </select>
                         <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-node-crossover-btn" ${
                           lockMutations ? 'disabled' : ''
                         }>🧬 Скрестить</button>
                       </div>`;
                   })()}
                   ${
                     lockMutations
                       ? '<div class="q-lab-insp-lock-note">Идёт автоматическая проверка — менять статус можно на паузе</div>'
                       : ''
                   }`
                : ''
            }
            ${
              selectedNode.status !== 'dead'
                ? `<form class="q-lab-add-child" id="q-lab-add-child-form">
                     <input type="text" id="q-lab-child-title" required maxlength="90" placeholder="${
                       isRunning ? 'Подвесить идею в очередь на следующий виток...' : 'Подвесить свою идею справа...'
                     }">
                     <button type="submit" class="q-btn q-btn-xs">➕ Добавить</button>
                   </form>`
                : ''
            }`;
      })()
    : '<div class="q-empty">Выберите узел на схеме</div>';

  const allChatDetailsOpen = Boolean(container.__labAllChatDetailsOpen);
  const chatTabHtml =
    activeSideTab === 'chat'
      ? (() => {
          const chatData = renderLabChatMessagesHtml({
            lab,
            chosenId,
            chatFilterNodeOnly,
            activeRun,
            windowState: labChatWin,
            allOpen: allChatDetailsOpen,
          });
          return `
    <div class="q-lab-chat-wrap">
      <div class="q-lab-chat-bar">
        <span class="q-muted-sm">${chatFilterNodeOnly && selectedNode ? `Фильтр: ${esc(selectedNode.title)}` : 'Все узлы и вводные'}</span>
        <div style="display:flex;gap:6px;align-items:center;">
          <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-feed-toggle-all" data-expanded="${allChatDetailsOpen ? '1' : '0'}">${allChatDetailsOpen ? '▴ Свернуть все' : '▾ Развернуть все'}</button>
          <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-chat-filter-btn">${
            chatFilterNodeOnly ? 'Показать все' : 'Только выбранный узел'
          }</button>
        </div>
      </div>
      <div class="q-lab-chat-scroll" id="q-lab-chat-scroll">
        <div class="q-lab-chat-list" id="q-lab-chat-list">${chatData.listHtml}</div>
        ${chatData.typingHtml}
      </div>
      <form class="q-lab-chat-composer" id="q-lab-directive-form">
        <textarea id="q-lab-directive-input" rows="2" maxlength="600" placeholder="Дать директиву командам или скорректировать курс поиска..."></textarea>
        <div class="q-lab-chat-composer-foot">
          <span class="q-muted-sm">${esc(labDepts.map((d) => `${d.icon || '🏢'} ${d.name}`).join(' · '))}</span>
          <button type="submit" class="q-btn q-btn-xs q-btn-primary">Отправить в лабораторию</button>
        </div>
      </form>
    </div>`;
        })()
      : '';

  const sideHeadTitle = activeSideTab === 'chat'
    ? '💬 Ход рассуждений'
    : (selectedNode?.id === 'n-root' ? '🎯 Стартовая цель' : (selectedNode?.title || '🌿 Инспектор'));
  const sideHeadMeta = activeSideTab === 'chat'
    ? `Отделы: ${labDepts.map((d) => `${d.icon || '🏢'} ${d.name}`).join(' + ') || '—'}`
    : (selectedNode ? `Уровень ${selectedNode.depth} · ${lab.goalMode === 'multi' ? 'Набор решений' : '1 лучшее решение'}` : 'Выберите узел на схеме');

  const sidePanelHtml = `
    <aside class="q-lab-side">
      <div class="q-resize-handle is-left" id="q-resize-lab-side" role="separator" aria-orientation="vertical" aria-label="Изменить ширину правой панели" title="Потяните, чтобы изменить ширину панели · двойной клик — сбросить"></div>
      <div class="q-lab-side-collapsed-rail">
        <button type="button" class="q-icon-btn" id="q-lab-side-expand-btn" title="Развернуть инспектор и ход рассуждений" aria-label="Развернуть правую панель">«</button>
        <span class="q-rail-label">Инспектор</span>
      </div>
      <div class="q-lab-side-head">
        <div class="q-focus-head-main">
          <div class="q-focus-title">${esc(sideHeadTitle)}</div>
          <div class="q-focus-meta">${esc(sideHeadMeta)}</div>
        </div>
        <button type="button" class="q-icon-btn q-lab-side-collapse-btn" id="q-lab-side-collapse-btn" title="Свернуть правую панель" aria-label="Свернуть правую панель">»</button>
      </div>
      <div class="q-lab-side-tabs">
        <button type="button" class="q-lab-side-tab ${activeSideTab === 'inspector' ? 'active' : ''}" data-side-tab="inspector">🌿 Инспектор</button>
        <button type="button" class="q-lab-side-tab ${activeSideTab === 'chat' ? 'active' : ''}" data-side-tab="chat">
          ${isRunning ? '<span class="q-lab-live-dot"></span>' : ''}💬 Ход рассуждений
          <span class="q-tab-badge" id="q-lab-feed-badge"${feedCount ? '' : ' hidden'}>${feedCount}</span>
        </button>
      </div>
      <div class="q-lab-side-body ${activeSideTab === 'chat' ? 'is-chat' : 'q-lab-inspector'}">
        ${activeSideTab === 'chat' ? chatTabHtml : inspectorTabHtml}
      </div>
    </aside>`;

  const nodesHtml = renderNodes
    .map((n) => {
      const pos = layout.positions.get(n.id);
      if (!pos) return '';
      const meta = NODE_STATUS_META[n.status] || NODE_STATUS_META.queued;
      const isSelected = !n.isGhost && n.id === chosenId;
      const onPath = !n.isGhost && highlightedAncestors.has(n.id);
      if (n.id === 'n-root' || Number(n.depth) === 0) {
        const goalTxt = String(lab.goal || n.hypothesis || n.title || '').trim();
        const criteriaTxt = String(lab.criteria || '').trim();
        const collapseBtnHtml =
          (childrenByParent.get(n.id)?.length || 0) > 0
            ? `<button type="button" class="q-lab-collapse-btn" data-toggle-collapse="${esc(n.id)}" title="${
                collapsedSet.has(n.id) ? 'Развернуть дочерние ветки' : 'Свернуть поддерево'
              }">${collapsedSet.has(n.id) ? `▸ +${hiddenCountByNode.get(n.id) || 0}` : '▾'}</button>`
            : '';
        return `
          <article
            class="q-lab-node st-root is-goal-root${isSelected ? ' is-selected' : ''}${onPath ? ' on-path' : ''}"
            data-node-id="${esc(n.id)}"
            style="left:${pos.x}px;top:${pos.y}px;width:${pos.w}px;min-height:178px;height:auto"
          >
            <div class="q-lab-node-top">
              <span class="q-lab-node-st">🎯 Цель</span>
              <span class="q-source-badge" title="${esc(CONTEXT_RU[lab.contextMode] || lab.contextMode || '')}" style="max-width:128px;">${esc(
                CONTEXT_RU[lab.contextMode] || '📁 Папка'
              )}</span>
              ${collapseBtnHtml}
            </div>
            <div class="q-lab-goal-root-text">${esc(goalTxt)}</div>
            <div class="q-root-mode-seg" role="group" aria-label="Режим результата">
              <button type="button" class="q-root-mode-btn${lab.goalMode !== 'multi' ? ' active' : ''}" data-root-goal-mode="single" ${goalLocked ? 'disabled' : ''}>🏆 1 лучшее</button>
              <button type="button" class="q-root-mode-btn${lab.goalMode === 'multi' ? ' active' : ''}" data-root-goal-mode="multi" ${goalLocked ? 'disabled' : ''}>🧩 Набор решений</button>
            </div>
            <div class="q-block-foot">
              <span>${criteriaTxt ? 'Критерии заданы' : 'Без критериев'}</span>
              <span>${goalLocked ? 'клик → обзор' : 'клик → ред.'}</span>
            </div>
          </article>`;
      }
      const isActiveCard = n.status === 'running' || n.isGhost;
      const primaryAgent = isActiveCard ? activeAgents[0] || null : null;
      const phaseKey = activeRun?.phaseKey || (n.isGhost ? 'seed' : 'dev');
      const isQueueWait = phaseKey === 'waiting_gpu' || phaseKey === 'waiting_cpu';
      const cardStepperHtml =
        isActiveCard && !n.isGhost
          ? isQueueWait
            ? `
            <div class="q-lab-stepper">
              <span class="is-on" title="${esc(activeRun?.lastDetail || '')}">${
                phaseKey === 'waiting_gpu' ? '⏳ Очередь GPU' : '⏳ Очередь CPU'
              }${activeRun?.queueInfo?.position ? ` #${activeRun.queueInfo.position}` : ''}</span>
            </div>`
            : `
            <div class="q-lab-stepper">
              <span class="${phaseKey === 'dev' ? 'is-on' : phaseKey === 'qa' || phaseKey === 'verdict' ? 'is-done' : ''}">1 Код</span>
              <span class="${phaseKey === 'qa' ? 'is-on' : phaseKey === 'verdict' ? 'is-done' : ''}">2 QA</span>
              <span class="${phaseKey === 'verdict' ? 'is-on' : ''}">3 Вердикт</span>
            </div>`
          : '';
      const liveCardActionHtml = isActiveCard
        ? `<div class="q-lab-node-live-act" data-lab-node-action>${esc(
            primaryAgent?.lastAction || activeRun?.lastDetail || n.hypothesis || 'Думает…'
          )}</div>`
        : `<div class="q-lab-node-sub">${esc(n.deadReason || n.verdict || n.hypothesis || '')}</div>`;

      const filesCount = Array.isArray(n.files) ? n.files.length : 0;
      const metricsPills = (n.metrics || [])
        .slice(0, 2)
        .map((m) => `<span class="q-lab-card-metric">${esc(m.label)}: ${esc(m.value)}</span>`);
      if (n.edgeKind === 'hybrid') {
        metricsPills.push(`<span class="q-lab-card-metric">🧬 Гибрид</span>`);
      } else if (n.edgeKind === 'deepen') {
        metricsPills.push(`<span class="q-lab-card-metric">🔬 Глубже</span>`);
      }
      if (filesCount > 0) {
        metricsPills.push(`<span class="q-lab-card-metric is-files">📄 ${filesCount} ф.</span>`);
      }
      const metricsHtml = metricsPills.join('');
      return `
        <article
          class="q-lab-node ${esc(meta.cls)}${n.isGhost ? ' st-ghost-running' : ''}${isSelected ? ' is-selected' : ''}${onPath ? ' on-path' : ''}"
          data-node-id="${esc(n.id)}"
          style="left:${pos.x}px;top:${pos.y}px;width:${pos.w}px;min-height:${pos.h}px"
        >
          <div class="q-lab-node-top">
            <span class="q-lab-node-st">${
              isActiveCard ? `<span class="q-lab-spinner is-sm"></span> ${esc(n.isGhost ? 'Разведка' : 'В работе')}` : `${meta.icon} ${esc(meta.label)}`
            }</span>
            ${
              isActiveCard && primaryAgent
                ? `<span class="q-lab-model-pill">${esc(primaryAgent.badge)}</span>`
                : n.priority === 'high'
                  ? '<span class="q-lab-pri">★</span>'
                  : ''
            }
            ${
              isActiveCard
                ? `<span class="q-lab-timer" data-lab-timer data-since="${esc(primaryAgent?.startedAt || activeRun?.startedAt || '')}">${esc(
                    formatElapsedSec(primaryAgent?.startedAt || activeRun?.startedAt)
                  )}</span>`
                : ''
            }
            ${
              !n.isGhost && (childrenByParent.get(n.id)?.length || 0) > 0
                ? `<button type="button" class="q-lab-collapse-btn" data-toggle-collapse="${esc(n.id)}" title="${
                    collapsedSet.has(n.id) ? 'Развернуть дочерние ветки' : 'Свернуть поддерево'
                  }">${collapsedSet.has(n.id) ? `▸ +${hiddenCountByNode.get(n.id) || 0}` : '▾'}</button>`
                : ''
            }
          </div>
          <div class="q-lab-node-title">${esc(n.title)}</div>
          ${cardStepperHtml}
          ${liveCardActionHtml}
          ${metricsHtml ? `<div class="q-lab-node-metrics">${metricsHtml}</div>` : ''}
        </article>`;
    })
    .join('');

  const liveFloatHtml = isRunning
    ? `
      <div class="q-lab-float-live">
        <span class="q-lab-spinner is-sm"></span>
        <span data-lab-phase-label>${esc(
          activeRun?.stageLabel || `Шаг ${Math.max(1, Number(lab.completedCycles || 0) + 1)} из ${lab.targetCycles || lab.cyclesPerBatch}`
        )}</span>
        ${
          activeSideTab !== 'chat' && !sideCollapsed
            ? '<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-open-chat-btn">💬 Мысли →</button>'
            : ''
        }
      </div>`
    : '';

  const errorBannerHtml =
    !isRunning && (lab.status === 'error' || lab.lastError)
      ? `
      <div class="q-lab-error-banner">
        <span class="q-lab-err-text"><strong>⚠️ Ошибка шага:</strong> ${esc(
          lab.lastError || 'Непредвиденный сбой выполнения'
        )}</span>
        <button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-lab-retry-btn">🔄 Повторить шаг</button>
      </div>`
      : '';

  const pathsHtml = layout.paths
    .map((p) => {
      const isActivePath = highlightedAncestors.has(p.to) && highlightedAncestors.has(p.from);
      const cls = [
        'q-lab-edge',
        p.kind === 'hybrid' ? 'is-hybrid' : '',
        p.isDead ? 'is-dead' : '',
        p.isWinner ? 'is-winner' : '',
        p.isRunning ? 'is-running' : '',
        isActivePath ? 'on-path' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `<path class="${cls}" data-edge-from="${esc(p.from)}" data-edge-to="${esc(p.to)}" d="${p.d}" />`;
    })
    .join('');

  const prevLabId = container.dataset?.renderedLabId || '';
  const prevNodeId = container.dataset?.renderedNodeId || '';
  const isNewLab = prevLabId !== String(lab.id || '');
  const isSameNode = !isNewLab && prevNodeId === String(selectedNode?.id || '');
  const draftSelectors = ['#q-lab-directive-input', '#q-lab-node-search', '#q-lab-cycles-input'];
  if (isSameNode) {
    draftSelectors.push('#q-lab-child-title');
    if (!goalLocked) {
      draftSelectors.push('#q-lab-root-goal-in', '#q-lab-root-criteria-in', '#q-lab-root-mode-in');
    }
  }
  const labDraft = captureFormDraft(container, draftSelectors);
  const prevChatScroll = container.querySelector('#q-lab-chat-scroll');
  const chatWasNearBottom =
    !prevChatScroll ||
    prevChatScroll.scrollHeight - prevChatScroll.scrollTop - prevChatScroll.clientHeight < 80;
  const prevChatScrollTop = prevChatScroll?.scrollTop || 0;
  const prevSideBody = container.querySelector('.q-lab-side-body');
  const prevSideScrollTop = prevSideBody?.scrollTop || 0;
  const prevExecOpen = Boolean(container.querySelector('.q-lab-exec-details')?.open);
  const nodeSearchOptionsHtml = (lab.nodes || [])
    .map((n) => `<option value="${esc(n.title)}">${esc(n.id)}</option>`)
    .join('');

  const activeEmployees = Array.isArray(talent?.activeEmployees) ? talent.activeEmployees : [];
  const empById = new Map(activeEmployees.map((e) => [e.id, e]));
  const empByRole = new Map(activeEmployees.map((e) => [e.roleId, e]));
  const deptPosById = new Map((deptLayout?.cards || []).map((c) => [c.deptId, c]));
  const departmentsLocked = Boolean(isRunning);

  const sessionCallCounts = computeSessionRoleCallCounts(lab);

  const deptPathsHtml =
    deptLayout?.cards
      .map((dc) => `<path class="q-lab-dept-edge" data-dept-edge="${esc(dc.deptId)}" d="${dc.dPath}" />`)
      .join('') || '';

  const deptCardsHtml = deptLayout
    ? labDepts
        .map((dept) => {
          const dc = deptPosById.get(dept.id);
          if (!dc) return '';
          const members = (dept.members || [])
            .filter((m) => m.enabled !== false)
            .map((m) => {
              const emp = (m.employeeId && empById.get(m.employeeId)) || (m.roleId && empByRole.get(m.roleId));
              return emp ? { emp, localDnaOverride: m.localDnaOverride || '' } : null;
            })
            .filter(Boolean);
          let deptHasWorking = false;
          let deptCallsTotal = 0;
          const seenDeptCallRoles = new Set();
          const rosterHtml = members
            .map(({ emp, localDnaOverride }) => {
              const isLead = emp.isChairman || emp.roleId === 'lead';
              const modelName = formatLabActorModelBadge(emp, isLead ? chairmanModel : teamModel);
              const desc = String(localDnaOverride || emp.specialty || 'Участник команды').trim();
              const callCount = getEmployeeSessionCallCount(emp, sessionCallCounts);
              const roleDedupKey = String(emp.roleId || emp.name || '').trim().toLowerCase();
              if (callCount > 0 && roleDedupKey && !seenDeptCallRoles.has(roleDedupKey)) {
                seenDeptCallRoles.add(roleDedupKey);
                deptCallsTotal += callCount;
              }
              const workState = matchEmployeeActiveRun(emp, activeRun, isRunning);
              if (workState.working) deptHasWorking = true;
              return `
                <div class="q-lab-dept-row${isLead ? ' is-lead' : ''}${workState.working ? ' is-working' : ''}" data-emp-role="${esc(emp.roleId || '')}" data-emp-name="${esc(emp.name || '')}">
                  <div class="q-lab-dept-row-top">
                    <span class="q-lab-dept-row-name">${esc(emp.avatar || '🧩')} ${esc(emp.name)}</span>
                    <span class="q-lab-dept-row-right">
                      <span class="q-lab-dept-working-pill"${workState.working ? '' : ' hidden'} title="Сотрудник сейчас выполняет шаг"><span class="q-lab-dept-pulse-dot" aria-hidden="true"></span>в работе</span>
                      <span class="q-lab-dept-row-calls${callCount > 0 ? ' has-calls' : ''}" data-emp-calls title="Вызван за эту сессию: ${callCount}">×${callCount}</span>
                      <span class="q-lab-dept-row-model">${esc(modelName)}</span>
                    </span>
                  </div>
                  <div class="q-lab-dept-row-live-act" data-emp-live-act${workState.working ? '' : ' hidden'}>${
                    workState.working ? esc(workState.action || 'Выполняет шаг…') : ''
                  }</div>
                  <div class="q-lab-dept-row-desc" title="${esc(desc)}">${esc(desc)}</div>
                </div>`;
            })
            .join('');
          return `
            <article class="q-lab-dept-card${deptHasWorking ? ' has-working' : ''}" data-lab-dept-card="${esc(dept.id)}" style="left:${dc.x}px;top:${dc.y}px;width:${dc.w}px">
              <div class="q-lab-dept-card-head">
                <span class="q-lab-dept-card-title" title="${esc(dept.name)}">${esc(dept.icon || '🏢')} ${esc(dept.name)}</span>
                <span class="q-lab-dept-card-meta">
                  <span class="q-lab-dept-cnt">${members.length}</span>
                  ${deptCallsTotal > 0 ? `<span class="q-lab-dept-calls-sum" title="Всего вызовов сотрудников отдела за сессию">⚡ ${deptCallsTotal}</span>` : ''}
                </span>
                <div class="q-lab-dept-card-acts">
                  ${
                    !departmentsLocked
                      ? `<button type="button" class="q-icon-btn" data-lab-dept-edit="${esc(dept.id)}" title="Настроить состав отдела">⚙️</button>`
                      : ''
                  }
                  ${
                    !departmentsLocked && labDepts.length > 1
                      ? `<button type="button" class="q-icon-btn" data-lab-dept-remove="${esc(dept.id)}" title="Убрать с канваса">✕</button>`
                      : ''
                  }
                </div>
              </div>
              ${dept.mission ? `<div class="q-lab-dept-card-mission" title="${esc(dept.mission)}">${esc(dept.mission)}</div>` : ''}
              <div class="q-lab-dept-roster">${rosterHtml || '<div class="q-muted-sm">Нет активных специалистов</div>'}</div>
              <span class="q-lab-dept-port" aria-hidden="true"></span>
            </article>`;
        })
        .join('') +
      (departmentsLocked
        ? `<div class="q-lab-dept-locked-note" style="left:${deptLayout.addSlot.x}px;top:${deptLayout.addSlot.y}px;width:${deptLayout.addSlot.w}px" title="После первого запуска добавлять или менять отделы на старте нельзя">🔒 Состав отделов зафиксирован после старта</div>`
        : `<button type="button" class="q-lab-dept-add-slot" id="q-lab-canvas-add-dept" style="left:${deptLayout.addSlot.x}px;top:${deptLayout.addSlot.y}px;width:${deptLayout.addSlot.w}px" title="Подключить ещё отдел к исследованию (кликом или перетаскиванием)">➕ Добавить отдел на канвас</button>`) +
      (labDepts.length >= 2
        ? `<div class="q-lab-dept-hub" style="left:${deptLayout.hubPos.x}px;top:${deptLayout.hubPos.y}px">👑 Главный · ${labDepts.length} отд.</div>`
        : '')
    : '';

  const projDeptSet = new Set(Array.isArray(projectDepartmentIds) ? projectDepartmentIds : []);
  const paletteItemsHtml = (departments || [])
    .map((d) => {
      const onCanvas = labDeptIds.includes(d.id);
      const inProj = projDeptSet.has(d.id);
      const activeCnt = (d.members || []).filter((m) => m.enabled !== false).length;
      return `
        <div class="q-lab-pal-item${onCanvas ? ' is-on' : ''}" draggable="${departmentsLocked ? 'false' : 'true'}" data-drag-lab-dept="${esc(d.id)}">
          <span class="q-lab-pal-handle" title="Перетащите на канвас">⋮⋮</span>
          <div class="q-lab-pal-info">
            <div class="q-lab-pal-name">${esc(d.icon || '🏢')} ${esc(d.name)}${inProj ? ' <span class="q-muted-sm">· в проекте</span>' : ''}</div>
            <div class="q-lab-pal-meta">${activeCnt} спец.${d.mission ? ` · ${esc(d.mission.slice(0, 48))}` : ''}</div>
          </div>
          <button type="button" class="q-btn q-btn-xs ${onCanvas ? 'q-btn-approve' : 'q-btn-primary'}" data-lab-palette-toggle="${esc(d.id)}" ${
            departmentsLocked || (onCanvas && labDeptIds.length <= 1) ? 'disabled' : ''
          }>${onCanvas ? '✓ На канвасе' : '+ На канвас'}</button>
        </div>`;
    })
    .join('');

  const deptPaletteHtml =
    !departmentsLocked && deptPaletteOpen && departments.length
      ? `
      <aside class="q-lab-dept-palette" id="q-lab-dept-palette" aria-label="Отделы для исследования">
        <div class="q-lab-pal-head">
          <strong>🏢 Отделы исследования (${labDepts.length})</strong>
          <div style="display:flex;gap:4px;">
            <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-palette-new-dept">+ Новый</button>
            <button type="button" class="q-icon-btn" id="q-lab-palette-close" title="Закрыть панель">✕</button>
          </div>
        </div>
        <div class="q-lab-pal-sub">Подключайте или убирайте отделы на паузе — они синхронизируются с текущим канвасом.</div>
        <div class="q-lab-pal-list">${paletteItemsHtml}</div>
      </aside>`
      : '';

  const deptsToolbarBtnHtml =
    departments.length > 0
      ? departmentsLocked
        ? `<span class="q-session-badge" id="q-lab-depts-locked" title="Во время активного шага состав отделов заблокирован — поставьте на паузу">🔒 Отделы (${labDepts.length})</span>`
        : `<button type="button" class="q-btn q-btn-xs q-btn-ghost ${deptPaletteOpen ? 'active' : ''}" id="q-lab-depts-btn" title="Подключить или убрать отделы на канвасе">🏢 Отделы (${labDepts.length})</button>`
      : '';

  container.innerHTML = `
    <div class="q-lab-root">
      <div class="q-lab-toolbar">
        <div class="q-lab-tb-row q-lab-tb-row-top">
          <div class="q-lab-tb-title-wrap">
            <span class="q-lab-title-inline" title="${esc(lab.title)}">🧪 ${esc(lab.title)}</span>
          </div>
          <div class="q-lab-tb-status-wrap">
            <span class="q-session-badge st-${esc(lab.status)}">${esc(LAB_STATUS_RU[lab.status] || lab.status)} · ${lab.completedCycles}/${lab.targetCycles || lab.cyclesPerBatch}</span>
            ${
              isRunning && (activeRun?.phaseKey === 'waiting_gpu' || activeRun?.phaseKey === 'waiting_cpu')
                ? `<span class="q-lab-health-pill" title="${esc(activeRun?.lastDetail || '')}">${
                    activeRun.phaseKey === 'waiting_gpu' ? '⏳ Очередь GPU' : '⏳ Очередь CPU'
                  }${activeRun?.queueInfo?.position ? ` #${activeRun.queueInfo.position}` : ''}</span>`
                : ''
            }
            ${formatLabHealthPill(lab)}
          </div>
        </div>

        <div class="q-lab-tb-row q-lab-tb-row-bot">
          <div class="q-lab-tb-actions">
            ${(() => {
              const completedCnt = Number(lab.completedCycles || 0);
              const targetCnt = Number(lab.targetCycles || 0);
              const remaining = Math.max(0, targetCnt - completedCnt);
              if (isRunning) {
                if (activeRun?.pausing) {
                  return `
                    <span class="q-session-badge st-paused">⏳ Пауза после ответа…</span>
                    <button type="button" class="q-btn q-btn-xs q-btn-danger" id="q-lab-stop-btn" title="Досрочно остановить работу прямо сейчас">⏹ Стоп</button>
                  `;
                }
                return `
                  <button type="button" class="q-btn q-btn-xs" id="q-lab-pause-btn" title="Дождаться ответа текущего сотрудника и поставить на паузу">⏸ Пауза</button>
                  <button type="button" class="q-btn q-btn-xs q-btn-danger" id="q-lab-stop-btn" title="Досрочно остановить исследование прямо сейчас">⏹ Стоп</button>
                `;
              }
              if (lab.status === 'idle' && completedCnt === 0) {
                return `
                  <label class="q-lab-cycles-lbl" title="Сколько шагов выполнить">
                    <span>Шагов:</span>
                    <input type="number" id="q-lab-cycles-input" class="q-lab-cycles-in" min="1" max="100" value="${Number(lab.cyclesPerBatch || 5)}">
                  </label>
                  <button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-lab-run-btn" title="Запустить на указанное количество шагов">▶ Старт</button>
                `;
              }
              if (remaining > 0 && lab.status !== 'concluded') {
                return `
                  <button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-lab-resume-btn" title="Продолжить оставшиеся шаги с места паузы (${completedCnt}/${targetCnt})">▶ Продолжить (${completedCnt}/${targetCnt})</button>
                `;
              }
              return `
                <label class="q-lab-cycles-lbl" title="Добавить шагов к исследованию">
                  <span>+ Шагов:</span>
                  <input type="number" id="q-lab-cycles-input" class="q-lab-cycles-in" min="1" max="100" value="${Number(lab.cyclesPerBatch || 5)}">
                </label>
                <button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-lab-run-btn" title="Запустить указанное число новых шагов">▶ Старт</button>
              `;
            })()}
            ${deptsToolbarBtnHtml}
          </div>

          <div class="q-lab-tb-utils">
            <button type="button" class="q-btn q-btn-xs ${counts.winners > 0 ? 'q-btn-approve' : ''}" id="q-lab-toggle-summary">📊 Итог${counts.winners > 0 ? ` (${counts.winners})` : ''}</button>
            <div class="q-lab-params-wrap">
              <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-params-btn" aria-expanded="false">⚙ Параметры ▾</button>
              <div class="q-lab-params-pop" id="q-lab-params-pop" hidden>
                <label class="q-field">
                  <span>Ресурсный профиль (GPU / CPU)</span>
                  <select id="q-lab-compute-profile" class="q-lab-select" style="max-width:100%">
                    <option value="auto"${!lab.computeProfile || lab.computeProfile === 'auto' ? ' selected' : ''}>🤖 Auto (умный планировщик)</option>
                    <option value="gpu"${lab.computeProfile === 'gpu' ? ' selected' : ''}>🎮 GPU (приоритет VRAM)</option>
                    <option value="cpu"${lab.computeProfile === 'cpu' ? ' selected' : ''}>🧠 CPU (без GPU / параллельно)</option>
                  </select>
                </label>
                <div class="q-more-actions">
                  ${
                    counts.dead > 0
                      ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost q-more-item ${hideDead ? 'is-active' : ''}" id="q-lab-hide-dead-btn">${
                          hideDead ? `👁️ Показать отклонённые (${counts.dead})` : `👁️ Скрыть отклонённые (${counts.dead})`
                        }</button>`
                      : ''
                  }
                  ${
                    !isIncubatorMode && lab.contextMode !== 'sandbox' && typeof onAdoptToIncubator === 'function'
                      ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost q-more-item" id="q-lab-adopt-incubator-btn" ${isRunning ? 'disabled' : ''}>💡 Перенести в Инкубатор</button>`
                      : ''
                  }
                  <button type="button" class="q-btn q-btn-xs q-btn-ghost q-more-item" id="q-lab-conclude-btn" ${isRunning ? 'disabled' : ''}>🏁 Завершить и подвести итог</button>
                  <div class="q-more-divider"></div>
                  <button type="button" class="q-btn q-btn-xs q-btn-danger q-more-item" id="q-lab-del-btn">🗑️ Удалить сессию</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      ${errorBannerHtml}

      <div class="q-lab-body${sideCollapsed ? ' side-collapsed' : ''}">
        <div class="q-lab-canvas-pane">
          ${liveFloatHtml}
          ${deptPaletteHtml}
          <div class="q-lab-viewport" id="q-lab-viewport">
            <div
              class="q-lab-stage"
              id="q-lab-stage"
              style="width:${layout.width}px;height:${stageHeight}px;transform:translate(${viewport.x}px,${viewport.y}px) scale(${viewport.scale})"
            >
              <svg class="q-lab-svg" width="${layout.width}" height="${stageHeight}" viewBox="0 0 ${layout.width} ${stageHeight}">
                ${deptPathsHtml}
                ${pathsHtml}
              </svg>
              <div class="q-lab-nodes">
                ${deptCardsHtml}
                ${nodesHtml}
              </div>
            </div>
          </div>

          <div class="q-lab-float-bottom">
            <div class="q-lab-float-zoom" title="Колесо: сдвиг · Shift+колесо: влево/вправо · Ctrl+колесо: зум к курсору · Space или СКМ: перетаскивание">
              <button type="button" class="q-icon-btn" id="q-lab-zoom-out" title="Отдалить (Ctrl+-)">−</button>
              <button type="button" class="q-icon-btn" id="q-lab-zoom-reset" title="Масштаб 100% (Ctrl+1)">${Math.round((Number(viewport?.scale) || 1) * 100)}%</button>
              <button type="button" class="q-icon-btn" id="q-lab-zoom-in" title="Приблизить (Ctrl+=)">+</button>
              <button type="button" class="q-icon-btn" id="q-lab-zoom-center" title="Перейти к активному варианту">🎯</button>
              <button type="button" class="q-icon-btn" id="q-lab-zoom-fit" title="Вместить всё дерево на экран (Ctrl+0)">⊡</button>
              <input type="search" id="q-lab-node-search" list="q-lab-nodes-datalist" class="q-lab-node-search" style="margin-left:4px;" placeholder="🔍 Найти..." title="Перейти к варианту на схеме">
              <datalist id="q-lab-nodes-datalist">${nodeSearchOptionsHtml}</datalist>
            </div>
          </div>
        </div>
        ${sidePanelHtml}
      </div>
    </div>`;

  if (container.dataset) {
    container.dataset.renderedLabId = String(lab.id || '');
    container.dataset.renderedNodeId = String(selectedNode?.id || '');
  }
  restoreFormDraft(container, labDraft);
  const restoredModeVal = container.querySelector('#q-lab-root-mode-in')?.value;
  if (restoredModeVal === 'single' || restoredModeVal === 'multi') {
    container.querySelectorAll('[data-root-insp-mode]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-root-insp-mode') === restoredModeVal);
    });
  }

  // Wire toolbar & controls
  container.querySelector('#q-lab-depts-btn')?.addEventListener('click', () => onToggleDeptPalette?.());
  container.querySelector('#q-lab-canvas-add-dept')?.addEventListener('click', (e) => {
    e.stopPropagation();
    onToggleDeptPalette?.();
  });
  container.querySelector('#q-lab-palette-close')?.addEventListener('click', () => onToggleDeptPalette?.());
  container.querySelector('#q-lab-palette-new-dept')?.addEventListener('click', () => onOpenQuickNewDept?.());

  container.querySelectorAll('[data-lab-dept-edit]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onOpenDeptDrawer?.(btn.getAttribute('data-lab-dept-edit'));
    });
  });

  container.querySelectorAll('[data-lab-dept-remove]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isRunning) return;
      const did = btn.getAttribute('data-lab-dept-remove');
      const next = labDeptIds.filter((x) => x !== did);
      if (next.length > 0) onUpdateLabDepartments?.(lab.id, next);
    });
  });

  container.querySelectorAll('[data-lab-palette-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (isRunning) return;
      const did = btn.getAttribute('data-lab-palette-toggle');
      if (!did) return;
      const exists = labDeptIds.includes(did);
      const next = exists ? labDeptIds.filter((x) => x !== did) : [...labDeptIds, did];
      if (next.length > 0) onUpdateLabDepartments?.(lab.id, next);
    });
  });

  container.querySelectorAll('[data-drag-lab-dept]').forEach((item) => {
    item.addEventListener('dragstart', (ev) => {
      const did = item.getAttribute('data-drag-lab-dept');
      if (did && ev.dataTransfer) {
        ev.dataTransfer.setData('text/lab-dept-id', did);
        ev.dataTransfer.effectAllowed = 'copy';
      }
    });
  });

  const labVpDropEl = container.querySelector('#q-lab-viewport');
  const labAddSlotEl = container.querySelector('#q-lab-canvas-add-dept');
  if (labVpDropEl && !departmentsLocked) {
    labVpDropEl.addEventListener('dragover', (ev) => {
      if (ev.dataTransfer?.types?.includes('text/lab-dept-id')) {
        ev.preventDefault();
        labAddSlotEl?.classList.add('is-drop-over');
      }
    });
    labVpDropEl.addEventListener('dragleave', (ev) => {
      if (!labVpDropEl.contains(ev.relatedTarget)) {
        labAddSlotEl?.classList.remove('is-drop-over');
      }
    });
    labVpDropEl.addEventListener('drop', (ev) => {
      const did = ev.dataTransfer?.getData('text/lab-dept-id');
      labAddSlotEl?.classList.remove('is-drop-over');
      if (!did) return;
      ev.preventDefault();
      if (!labDeptIds.includes(did)) {
        onUpdateLabDepartments?.(lab.id, [...labDeptIds, did]);
      }
    });
  }

  container.querySelector('#q-lab-compute-profile')?.addEventListener('change', (e) => onChangeComputeProfile?.(lab.id, e.target.value));
  container.querySelector('#q-lab-adopt-incubator-btn')?.addEventListener('click', () => onAdoptToIncubator?.(lab.id));
  container.querySelectorAll('[data-root-goal-mode]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (goalLocked) return;
      const mode = btn.getAttribute('data-root-goal-mode');
      if (mode) onChangeGoalMode?.(lab.id, mode);
    });
  });
  container.querySelectorAll('[data-root-insp-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (goalLocked) return;
      const m = btn.getAttribute('data-root-insp-mode') === 'multi' ? 'multi' : 'single';
      const hiddenIn = container.querySelector('#q-lab-root-mode-in');
      if (hiddenIn) hiddenIn.value = m;
      container.querySelectorAll('[data-root-insp-mode]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
    });
  });
  container.querySelector('#q-lab-save-goal-btn')?.addEventListener('click', () => {
    if (goalLocked) return;
    const goal = String(container.querySelector('#q-lab-root-goal-in')?.value || '').trim();
    const criteria = String(container.querySelector('#q-lab-root-criteria-in')?.value || '').trim();
    const goalMode = container.querySelector('#q-lab-root-mode-in')?.value || lab.goalMode || 'single';
    if (!goal) return;
    onUpdateLabGoal?.(lab.id, { goal, criteria, goalMode });
  });
  container.querySelector('#q-lab-jump-chat-btn')?.addEventListener('click', () => onSetSideTab?.('chat'));
  container.querySelector('#q-lab-jump-summary-btn')?.addEventListener('click', () => {
    onOpenSummaryModal?.();
  });
  container.querySelector('#q-lab-hide-dead-btn')?.addEventListener('click', () => onToggleHideDead?.());
  container.querySelector('#q-lab-del-btn')?.addEventListener('click', () => {
    onDeleteLab?.(lab.id);
  });
  const paramsBtn = container.querySelector('#q-lab-params-btn');
  const paramsPop = container.querySelector('#q-lab-params-pop');
  const closeParamsPop = () => {
    if (paramsPop) paramsPop.hidden = true;
    paramsBtn?.setAttribute('aria-expanded', 'false');
    paramsBtn?.classList.remove('active');
  };
  paramsBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (!paramsPop) return;
    const willOpen = paramsPop.hidden;
    paramsPop.hidden = !willOpen;
    paramsBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    paramsBtn.classList.toggle('active', willOpen);
  });
  if (typeof document !== 'undefined') {
    const onDocClick = (ev) => {
      if (paramsPop && !paramsPop.hidden && !ev.target?.closest?.('.q-lab-params-wrap')) {
        closeParamsPop();
      }
    };
    const onDocKey = (ev) => {
      if (ev.key === 'Escape' && paramsPop && !paramsPop.hidden) {
        closeParamsPop();
      }
    };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onDocKey);
    container.__disposeParamsClose = () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKey);
    };
  }
  container.querySelector('#q-lab-side-collapse-btn')?.addEventListener('click', () => onToggleSideCollapsed?.());
  container.querySelector('.q-lab-side-collapsed-rail')?.addEventListener('click', () => onToggleSideCollapsed?.());
  bindPanelResizer({
    handleEl: container.querySelector('#q-resize-lab-side'),
    panelEl: container.querySelector('.q-lab-side'),
    containerEl: container.querySelector('.q-lab-body'),
    panelKey: 'labSide',
    edge: 'left',
  });
  container.querySelector('#q-lab-run-btn')?.addEventListener('click', () => {
    const val = Number(container.querySelector('#q-lab-cycles-input')?.value || lab.cyclesPerBatch || 5);
    onRunCycles?.(lab.id, val);
  });
  container.querySelector('#q-lab-resume-btn')?.addEventListener('click', () => {
    onResumeLab?.(lab.id);
  });
  container.querySelector('#q-lab-retry-btn')?.addEventListener('click', () => {
    onResumeLab ? onResumeLab(lab.id) : onRunCycles?.(lab.id, 1);
  });
  container.querySelector('#q-lab-pause-btn')?.addEventListener('click', () => onPauseLab?.(lab.id));
  container.querySelector('#q-lab-stop-btn')?.addEventListener('click', () => onStopLab?.(lab.id));
  container.querySelector('#q-lab-conclude-btn')?.addEventListener('click', () => onConcludeLab?.(lab.id));
  container.querySelector('#q-lab-toggle-summary')?.addEventListener('click', () => {
    onOpenSummaryModal?.();
  });

  const directiveForm = container.querySelector('#q-lab-directive-form');
  const directiveInput = container.querySelector('#q-lab-directive-input');
  directiveForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (directiveForm.dataset?.submitting === '1') return;
    const txt = String(directiveInput?.value || '').trim();
    if (!txt) return;
    if (directiveForm.dataset) directiveForm.dataset.submitting = '1';
    const submitBtn = directiveForm.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const ok = await onAddDirective?.(lab.id, txt);
      if (ok !== false && ok !== null) {
        if (directiveInput && String(directiveInput.value || '').trim() === txt) {
          directiveInput.value = '';
        }
        const curInput = container.querySelector('#q-lab-directive-input');
        if (curInput && String(curInput.value || '').trim() === txt) {
          curInput.value = '';
        }
      }
    } finally {
      if (directiveForm.dataset) delete directiveForm.dataset.submitting;
      if (submitBtn && submitBtn.isConnected !== false) submitBtn.disabled = false;
    }
  });
  directiveInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      directiveForm?.requestSubmit?.();
    }
  });

  // Right side tabs & chat filter
  container.querySelectorAll('[data-side-tab]').forEach((btn) => {
    btn.addEventListener('click', () => onSetSideTab?.(btn.getAttribute('data-side-tab')));
  });
  container.querySelector('#q-lab-open-chat-btn')?.addEventListener('click', () => onSetSideTab?.('chat'));
  container.querySelector('#q-lab-chat-filter-btn')?.addEventListener('click', () => onToggleChatFilter?.());
  const toggleAllBtn = container.querySelector('#q-lab-feed-toggle-all');
  toggleAllBtn?.addEventListener('click', () => {
    const nextExp = toggleAllBtn.getAttribute('data-expanded') !== '1';
    container.__labAllChatDetailsOpen = nextExp;
    toggleAllBtn.setAttribute('data-expanded', nextExp ? '1' : '0');
    toggleAllBtn.textContent = nextExp ? '▴ Свернуть все' : '▾ Развернуть все';
    container.querySelectorAll('#q-lab-chat-list details.q-lab-chat-more, #q-lab-chat-list details.q-lab-chat-steps').forEach((d) => {
      d.open = nextExp;
    });
  });

  const chatScroll = container.querySelector('#q-lab-chat-scroll');
  const wireLabChatInteractions = (curLab, curChosenId, curFilterOnly, curWin) => {
    const listEl = container.querySelector('#q-lab-chat-list');
    if (!listEl) return;
    listEl.querySelectorAll('[data-focus-node]').forEach((btn) => {
      if (btn.dataset.wiredFocus === '1') return;
      btn.dataset.wiredFocus = '1';
      btn.addEventListener('click', () => onSelectNode?.(btn.getAttribute('data-focus-node')));
    });
    listEl.querySelectorAll('[data-win-dir]').forEach((btn) => {
      btn.addEventListener('click', () => {
        shiftLabChatWindow(btn.getAttribute('data-win-dir'), curLab, curChosenId, curFilterOnly);
      });
    });
    container.__labChatWinState = { lab: curLab, chosenId: curChosenId, chatFilterNodeOnly: curFilterOnly, win: curWin };
  };

  const shiftLabChatWindow = (dir, curLab = lab, curChosenId = chosenId, curFilterOnly = chatFilterNodeOnly) => {
    const listEl = container.querySelector('#q-lab-chat-list');
    const sc = container.querySelector('#q-lab-chat-scroll');
    if (!listEl || !curLab) return;
    const filtered =
      curFilterOnly && curChosenId
        ? (curLab.feed || []).filter((m) => m.nodeId === curChosenId || m.kind === 'directive')
        : curLab.feed || [];
    const key = `${curLab.id}::${curFilterOnly ? curChosenId : 'all'}`;
    const curWin = container.__labChatWinMap.get(key) || createWindowState(filtered.length);
    let nextWin = curWin;
    if (dir === 'up') nextWin = shiftWindowUp(curWin, filtered.length);
    else if (dir === 'down') nextWin = shiftWindowDown(curWin, filtered.length);
    else if (dir === 'tail') nextWin = followTailWindow(curWin, filtered.length, { isPinnedToBottom: true });
    if (nextWin.start === curWin.start && nextWin.end === curWin.end) return;

    let anchorIdx = null;
    let anchorTop = 0;
    if (sc && dir !== 'tail') {
      const scRect = sc.getBoundingClientRect();
      const cards = Array.from(listEl.querySelectorAll('.q-lab-chat-msg[data-msg-idx]'));
      const pick =
        dir === 'up'
          ? cards.find((c) => c.getBoundingClientRect().bottom > scRect.top + 4) || cards[0]
          : [...cards].reverse().find((c) => c.getBoundingClientRect().top < scRect.bottom - 4) || cards[cards.length - 1];
      if (pick) {
        anchorIdx = pick.getAttribute('data-msg-idx');
        anchorTop = pick.getBoundingClientRect().top - scRect.top;
      }
    }

    container.__labChatWinMap.set(key, nextWin);
    const nextData = renderLabChatMessagesHtml({
      lab: curLab,
      chosenId: curChosenId,
      chatFilterNodeOnly: curFilterOnly,
      activeRun,
      windowState: nextWin,
      allOpen: Boolean(container.__labAllChatDetailsOpen),
    });
    listEl.innerHTML = nextData.listHtml;
    wireLabChatInteractions(curLab, curChosenId, curFilterOnly, nextData.windowState);

    if (sc) {
      if (dir === 'tail') {
        sc.scrollTop = sc.scrollHeight;
      } else if (anchorIdx !== null) {
        const target = listEl.querySelector(`.q-lab-chat-msg[data-msg-idx="${anchorIdx}"]`);
        if (target) {
          sc.scrollTop += target.getBoundingClientRect().top - sc.getBoundingClientRect().top - anchorTop;
        }
      }
    }
  };

  container.__refreshLabChatWindow = ({ lab: nextLab = lab, chosenId: nextChosenId = chosenId, chatFilterNodeOnly: nextFilter = chatFilterNodeOnly, activeRun: nextRun = activeRun } = {}) => {
    if (!nextLab) return false;
    const feedCountNext = Array.isArray(nextLab.feed) ? nextLab.feed.length : 0;
    const feedBadge = container.querySelector('#q-lab-feed-badge');
    if (feedBadge) {
      feedBadge.textContent = String(feedCountNext);
      feedBadge.hidden = feedCountNext === 0;
    }
    const listEl = container.querySelector('#q-lab-chat-list');
    const sc = container.querySelector('#q-lab-chat-scroll');
    if (!listEl) {
      const inspectorActive = Boolean(
        container.querySelector('[data-side-tab="inspector"].active') ||
        container.querySelector('.q-lab-side-body.q-lab-inspector')
      );
      if (inspectorActive) {
        updateLabLiveWidgets(container, { lab: nextLab, activeRun: nextRun });
        return true;
      }
      return false;
    }
    const filtered =
      nextFilter && nextChosenId
        ? (nextLab.feed || []).filter((m) => m.nodeId === nextChosenId || m.kind === 'directive')
        : nextLab.feed || [];
    const key = `${nextLab.id}::${nextFilter ? nextChosenId : 'all'}`;
    const nearBottom = !sc || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 70;
    const curWin = container.__labChatWinMap.get(key) || createWindowState(filtered.length);
    const nextWin = followTailWindow(curWin, filtered.length, {
      isPinnedToBottom: nearBottom && !curWin.hasNext,
    });
    container.__labChatWinMap.set(key, nextWin);
    const nextData = renderLabChatMessagesHtml({
      lab: nextLab,
      chosenId: nextChosenId,
      chatFilterNodeOnly: nextFilter,
      activeRun: nextRun,
      windowState: nextWin,
      allOpen: Boolean(container.__labAllChatDetailsOpen),
    });
    listEl.innerHTML = nextData.listHtml;
    wireLabChatInteractions(nextLab, nextChosenId, nextFilter, nextData.windowState);
    updateLabLiveWidgets(container, { lab: nextLab, activeRun: nextRun });
    if (sc && nearBottom && !nextData.windowState.hasNext) {
      sc.scrollTop = sc.scrollHeight;
    }
    return true;
  };

  if (chatScroll && activeSideTab === 'chat') {
    wireLabChatInteractions(lab, chosenId, chatFilterNodeOnly, labChatWin);
    if (isNewLab || (chatWasNearBottom && !labChatWin.hasNext)) {
      chatScroll.scrollTop = chatScroll.scrollHeight;
    } else {
      chatScroll.scrollTop = prevChatScrollTop;
    }
    let lastShiftAt = 0;
    let scrollRaf = false;
    chatScroll.addEventListener('scroll', () => {
      if (scrollRaf) return;
      scrollRaf = true;
      const run = () => {
        scrollRaf = false;
        if (!chatScroll.isConnected) return;
        const now = Date.now();
        if (now - lastShiftAt < 180) return;
        const st = container.__labChatWinState;
        if (!st || !st.win) return;
        if (chatScroll.scrollTop <= 72 && st.win.hasPrev) {
          lastShiftAt = now;
          shiftLabChatWindow('up', st.lab, st.chosenId, st.chatFilterNodeOnly);
        } else if (
          chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight <= 72 &&
          st.win.hasNext
        ) {
          lastShiftAt = now;
          shiftLabChatWindow('down', st.lab, st.chosenId, st.chatFilterNodeOnly);
        }
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 16);
    });
  }
  const sideBodyEl = container.querySelector('.q-lab-side-body');
  if (sideBodyEl && !isNewLab && prevSideScrollTop > 0) {
    sideBodyEl.scrollTop = prevSideScrollTop;
  }
  const execDetailsEl = container.querySelector('.q-lab-exec-details');
  if (execDetailsEl && !isNewLab && prevExecOpen) {
    execDetailsEl.open = true;
  }

  // Collapse subtrees toggle
  container.querySelectorAll('[data-toggle-collapse]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onToggleCollapseNode?.(btn.getAttribute('data-toggle-collapse'));
    });
  });

  // Focus node links
  container.querySelectorAll('[data-focus-node]').forEach((btn) => {
    if (btn.dataset.wiredFocus === '1') return;
    btn.dataset.wiredFocus = '1';
    btn.addEventListener('click', () => onSelectNode?.(btn.getAttribute('data-focus-node')));
  });

  // Graph node click
  container.querySelectorAll('.q-lab-node').forEach((card) => {
    card.addEventListener('click', (e) => {
      e.stopPropagation();
      const nid = card.getAttribute('data-node-id');
      if (nid === '__seed-ghost__') {
        onSetSideTab?.('chat');
        return;
      }
      onSelectNode?.(nid);
    });
  });

  // Inspector actions
  container.querySelector('#q-lab-node-run-now')?.addEventListener('click', () => onRunNodeNow?.(lab.id, chosenId));
  container.querySelector('#q-lab-node-deepen')?.addEventListener('click', () => onDeepenNode?.(lab.id, chosenId));
  container.querySelector('#q-lab-node-winner')?.addEventListener('click', () => onMarkNodeStatus?.(lab.id, chosenId, 'winner'));
  container.querySelector('#q-lab-node-dead')?.addEventListener('click', () => onMarkNodeStatus?.(lab.id, chosenId, 'dead'));
  container.querySelector('#q-lab-node-revive')?.addEventListener('click', () => onMarkNodeStatus?.(lab.id, chosenId, 'queued'));
  container.querySelector('#q-lab-node-swarm')?.addEventListener('click', () => onToSwarm?.(lab.id, chosenId));
  container.querySelector('#q-lab-node-crossover-btn')?.addEventListener('click', () => {
    const partnerId = container.querySelector('#q-lab-crossover-partner')?.value || '';
    if (partnerId && chosenId) onCrossoverNodes?.(lab.id, chosenId, partnerId);
  });
  container.querySelectorAll('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', () =>
      onOpenFile?.({
        path: btn.getAttribute('data-open-file'),
        repoPath: btn.getAttribute('data-repo-path'),
      })
    );
  });

  container.querySelector('#q-lab-add-child-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = container.querySelector('#q-lab-child-title');
    const txt = String(inp?.value || '').trim();
    if (!txt) return;
    inp.value = '';
    onAddChildNode?.(lab.id, chosenId, txt);
  });

  // Pan & zoom on canvas (Figma-style)
  const vpEl = container.querySelector('#q-lab-viewport');
  const stageEl = container.querySelector('#q-lab-stage');
  const zoomResetBtn = container.querySelector('#q-lab-zoom-reset');
  const applyVp = (nextVp) => {
    if (stageEl) {
      stageEl.style.transform = `translate(${nextVp.x}px,${nextVp.y}px) scale(${nextVp.scale})`;
    }
    if (zoomResetBtn) {
      zoomResetBtn.textContent = `${Math.round((Number(nextVp?.scale) || 1) * 100)}%`;
    }
    onViewportChange?.(nextVp);
  };

  let curVp = { ...viewport };
  const zoomByFactorAt = (factor, cx = null, cy = null) => {
    const prevScale = curVp.scale || 1;
    const nextScale = Math.max(LAB_MIN_SCALE, Math.min(LAB_MAX_SCALE, Number((prevScale * factor).toFixed(3))));
    if (nextScale === prevScale) return;
    const vw = vpEl ? vpEl.clientWidth || 600 : 600;
    const vh = vpEl ? vpEl.clientHeight || 400 : 400;
    const anchorX = cx !== null ? cx : vw / 2;
    const anchorY = cy !== null ? cy : vh / 2;
    const ratio = nextScale / prevScale;
    curVp = {
      x: Math.round(anchorX - (anchorX - curVp.x) * ratio),
      y: Math.round(anchorY - (anchorY - curVp.y) * ratio),
      scale: nextScale,
    };
    applyVp(curVp);
  };
  const jumpToSearchMatch = () => {
    const inp = container.querySelector('#q-lab-node-search');
    const q = String(inp?.value || '').trim().toLowerCase();
    if (!q) return;
    const nodes = lab.nodes || [];
    const hit =
      nodes.find((n) => String(n.id).toLowerCase() === q) ||
      nodes.find((n) => String(n.title || '').toLowerCase() === q) ||
      nodes.find((n) => String(n.title || '').toLowerCase().includes(q));
    if (hit) {
      onSelectNode?.(hit.id);
      curVp = centerStageOnNode(container, hit.id, curVp, onViewportChange);
    }
  };
  container.querySelector('#q-lab-node-search')?.addEventListener('change', jumpToSearchMatch);
  container.querySelector('#q-lab-node-search')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      jumpToSearchMatch();
    }
  });

  container.querySelector('#q-lab-zoom-in')?.addEventListener('click', () => zoomByFactorAt(1.18));
  container.querySelector('#q-lab-zoom-out')?.addEventListener('click', () => zoomByFactorAt(1 / 1.18));
  container.querySelector('#q-lab-zoom-reset')?.addEventListener('click', () => {
    curVp = { x: 16, y: 16, scale: 1 };
    applyVp(curVp);
  });
  container.querySelector('#q-lab-zoom-center')?.addEventListener('click', () => {
    curVp = centerStageOnNode(container, lab.activeNodeId || chosenId || 'n-root', curVp, onViewportChange);
  });
  const fitAllToViewport = () => {
    if (!vpEl || !stageEl) return;
    const vw = Math.max(300, vpEl.clientWidth - 24);
    const vh = Math.max(200, vpEl.clientHeight - 24);
    const curW = Math.max(layout.width, stageEl.offsetWidth || layout.width);
    const curH = Math.max(layout.height, stageEl.offsetHeight || layout.height);
    const fitScale = Math.max(LAB_MIN_SCALE, Math.min(1.05, Math.min(vw / curW, vh / curH)));
    curVp = { x: 12, y: 12, scale: Number(fitScale.toFixed(2)) };
    applyVp(curVp);
  };
  container.querySelector('#q-lab-zoom-fit')?.addEventListener('click', fitAllToViewport);

  // Адаптивная перестройка координат карточек и SVG-связей под реальную высоту каждой карточки
  container.__labReflowState = { renderNodes, renderEdges, deptOffsetX, labDeptIds };
  reflowLabLayout(container);
  if (typeof requestAnimationFrame === 'function') {
    container.__labReflowRafId = requestAnimationFrame(() => {
      container.__labReflowRafId = null;
      reflowLabLayout(container);
    });
  }
  if (typeof ResizeObserver === 'function' && stageEl) {
    let rafPending = false;
    const ro = new ResizeObserver(() => {
      if (rafPending) return;
      rafPending = true;
      const run = () => {
        rafPending = false;
        reflowLabLayout(container);
      };
      if (typeof requestAnimationFrame === 'function') container.__labReflowRafId = requestAnimationFrame(run);
      else setTimeout(run, 16);
    });
    stageEl.querySelectorAll('.q-lab-node[data-node-id], .q-lab-dept-card[data-lab-dept-card]').forEach((nodeEl) => ro.observe(nodeEl));
    container.__labResizeObserver = ro;
  }

  if (vpEl) {
    let dragging = false;
    let movedDuringDrag = false;
    let resetDragTimer = null;
    let spacePanActive = false;
    let startX = 0;
    let startY = 0;
    let origX = 0;
    let origY = 0;

    const clearResetDragTimer = () => {
      if (resetDragTimer) {
        clearTimeout(resetDragTimer);
        resetDragTimer = null;
      }
    };

    vpEl.addEventListener('pointerdown', (e) => {
      const isMiddle = e.button === 1;
      const isLeft = e.button === 0;
      const onCard = Boolean(e.target.closest('.q-lab-node, .q-lab-dept-card, .q-lab-dept-add-slot'));
      if (onCard && !isMiddle && !spacePanActive) return;
      if (!isMiddle && !isLeft) return;
      if (isMiddle) e.preventDefault();
      clearResetDragTimer();
      dragging = true;
      movedDuringDrag = false;
      startX = e.clientX;
      startY = e.clientY;
      origX = curVp.x;
      origY = curVp.y;
      vpEl.classList.add('is-panning');
      vpEl.setPointerCapture?.(e.pointerId);
    });
    vpEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) movedDuringDrag = true;
      curVp = { ...curVp, x: origX + dx, y: origY + dy };
      applyVp(curVp);
    });
    const endPan = () => {
      if (!dragging) return;
      dragging = false;
      vpEl.classList.remove('is-panning');
      clearResetDragTimer();
      if (movedDuringDrag) {
        resetDragTimer = setTimeout(() => {
          movedDuringDrag = false;
          resetDragTimer = null;
        }, 0);
      }
    };
    vpEl.addEventListener('pointerup', endPan);
    vpEl.addEventListener('pointercancel', () => {
      endPan();
      clearResetDragTimer();
      movedDuringDrag = false;
    });
    vpEl.addEventListener(
      'click',
      (e) => {
        if (movedDuringDrag) {
          e.stopPropagation();
          e.preventDefault();
          clearResetDragTimer();
          movedDuringDrag = false;
        }
      },
      true
    );
    vpEl.addEventListener(
      'wheel',
      (e) => {
        const scrollBox = e.target?.closest?.('.q-lab-goal-root-text');
        if (scrollBox && scrollBox.scrollHeight > scrollBox.clientHeight + 2 && !e.ctrlKey && !e.metaKey) {
          return;
        }
        e.preventDefault();
        curVp = computeFigmaWheelViewport(curVp, e, vpEl.getBoundingClientRect());
        applyVp(curVp);
      },
      { passive: false }
    );

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const isEditableTarget = (tgt) => {
        if (!tgt) return false;
        const tag = String(tgt.tagName || '').toLowerCase();
        if (
          tag === 'input' ||
          tag === 'textarea' ||
          tag === 'select' ||
          tag === 'button' ||
          tag === 'summary' ||
          tag === 'a' ||
          Boolean(tgt.isContentEditable)
        ) {
          return true;
        }
        return Boolean(tgt.closest?.('button, summary, a, [role="button"], [tabindex]:not([tabindex="-1"])'));
      };
      const onKeyDown = (e) => {
        const sessionsTab = typeof document !== 'undefined' ? document.querySelector('#q-tab-sessions') : null;
        const modalOpen = typeof document !== 'undefined' ? Boolean(document.body?.classList?.contains('q-modal-open')) : false;
        if (
          container.hidden ||
          !vpEl.isConnected ||
          vpEl.offsetParent === null ||
          sessionsTab?.hidden ||
          modalOpen ||
          isEditableTarget(e.target)
        ) {
          return;
        }
        if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          spacePanActive = true;
          vpEl.classList.add('is-space-pan');
          e.preventDefault();
          return;
        }
        if (e.ctrlKey || e.metaKey) {
          if (e.key === '0') {
            e.preventDefault();
            fitAllToViewport();
          } else if (e.key === '1') {
            e.preventDefault();
            curVp = { x: 16, y: 16, scale: 1 };
            applyVp(curVp);
          } else if (e.key === '=' || e.key === '+') {
            e.preventDefault();
            zoomByFactorAt(1.18);
          } else if (e.key === '-' || e.key === '_') {
            e.preventDefault();
            zoomByFactorAt(1 / 1.18);
          }
        }
      };
      const onKeyUp = (e) => {
        if (e.code === 'Space') {
          spacePanActive = false;
          vpEl.classList.remove('is-space-pan');
        }
      };
      const onBlur = () => {
        spacePanActive = false;
        vpEl.classList.remove('is-space-pan');
      };
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onBlur);
      container.__labCleanupKeyListeners = () => {
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('keyup', onKeyUp);
        window.removeEventListener('blur', onBlur);
      };
    }
  }
}

export function renderLabSummaryModal(container, ctx = {}) {
  if (!container) return;
  const {
    lab = null,
    departments = [],
    headBadgesEl = null,
    footEl = null,
    onClose,
    onFocusNode,
    onToSwarm,
    onToDocs,
    onToBoard,
    onToAdr,
    onCopySummary,
    onOpenFile,
    onUpdateMemory,
  } = ctx;
  if (container.__labResizeObserver) {
    try {
      container.__labResizeObserver.disconnect();
    } catch {
      // ignore
    }
    container.__labResizeObserver = null;
  }
  if (container.__labReflowRafId && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(container.__labReflowRafId);
    container.__labReflowRafId = null;
  }

  if (!lab) {
    container.innerHTML = '<div class="q-empty">Лаборатория не выбрана.</div>';
    if (headBadgesEl) headBadgesEl.innerHTML = '';
    if (footEl) footEl.innerHTML = '';
    return;
  }

  const summary = lab.summary || {};
  const nodes = Array.isArray(lab.nodes) ? lab.nodes : [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const verifiedNodes = nodes.filter((n) => n.status === 'winner' || n.status === 'promising');
  const winnersCount = nodes.filter((n) => n.status === 'winner').length;
  const queuedNodes = nodes.filter((n) => n.status === 'queued' || n.status === 'running');
  const deadNodes = nodes.filter((n) => n.status === 'dead');
  const depth1Total = nodes.filter((n) => Number(n.depth) === 1).length;
  const depth1Done = nodes.filter((n) => Number(n.depth) === 1 && ['winner', 'promising', 'dead'].includes(n.status)).length;

  const comparison = Array.isArray(summary.comparison) ? summary.comparison : [];
  const prevSameLab = container.dataset?.summaryLabId === String(lab.id || '');
  const existingPicks = prevSameLab ? Array.from(container.querySelectorAll('.q-lab-sum-pick')) : [];
  const defaultSelectedIds =
    prevSameLab && existingPicks.length > 0
      ? new Set(existingPicks.filter((cb) => cb.checked).map((cb) => cb.value))
      : new Set(comparison.filter((r) => r.status === 'winner').map((r) => r.nodeId));
  const leaderboard = buildLabLeaderboardRows(lab);
  const leaderboardHtml =
    leaderboard.rows.length > 0
      ? `
      <div class="q-lab-leaderboard-wrap">
        <table class="q-lab-leaderboard">
          <thead>
            <tr>
              <th>Ветка</th>
              <th>Статус</th>
              <th>Проверка</th>
              ${leaderboard.columns.map((c) => `<th>${esc(c.label)}</th>`).join('')}
            </tr>
          </thead>
          <tbody>
            ${leaderboard.rows
              .map((r) => {
                const stMeta = NODE_STATUS_META[r.status] || NODE_STATUS_META.promising;
                const badge = r.hardLimitViolated
                  ? '<span class="q-metric-pill is-violated">⚠️ лимит</span>'
                  : r.metricsVerified
                    ? '<span class="q-metric-pill is-verified">✓ код</span>'
                    : '<span class="q-muted-sm">текст</span>';
                const supBadge = r.supersededBy ? ` <span class="q-muted-sm">(↪ ${esc(r.supersededBy)})</span>` : '';
                return `
                  <tr class="${r.status === 'winner' ? 'is-win' : ''}${r.supersededBy ? ' is-superseded' : ''}">
                    <td><button type="button" class="q-link-btn" data-modal-focus-node="${esc(r.nodeId)}">${esc(r.title)}</button>${supBadge}</td>
                    <td><span class="q-lab-node-badge ${esc(stMeta.cls)}">${stMeta.icon} ${esc(stMeta.label)}</span></td>
                    <td>${badge}</td>
                    ${r.cells
                      .map((c) => `<td class="q-lab-lb-cell ${c.status === 'better' ? 'is-good' : c.status === 'worse' ? 'is-bad' : ''}">${esc(c.text)}</td>`)
                      .join('')}
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`
      : '';

  const branchesHtml =
    comparison.length > 0
      ? comparison
          .map((row) => {
            const fullNode = nodeById.get(row.nodeId) || {};
            const stMeta = NODE_STATUS_META[row.status] || NODE_STATUS_META.queued;
            const metricsList = Array.isArray(fullNode.metrics) ? fullNode.metrics : [];
            const filesList = Array.isArray(fullNode.files) ? fullNode.files : [];
            const checkedAttr = defaultSelectedIds.has(row.nodeId) ? ' checked' : '';
            const verPill = fullNode.verifiedMetrics?.hardLimitViolated
              ? '<span class="q-metric-pill is-violated">⚠️ лимит</span>'
              : fullNode.verifiedMetrics?.verified
                ? '<span class="q-metric-pill is-verified">✓ код</span>'
                : '';
            const supPill = fullNode.supersededBy
              ? `<span class="q-session-badge">↪ ${esc(fullNode.supersededBy)}</span>`
              : '';
            return `
              <article class="q-lab-sum-card ${row.status === 'winner' ? 'is-win' : ''}" data-branch-status="${esc(row.status)}">
                <div class="q-lab-sum-card-head">
                  <div class="q-lab-sum-card-left">
                    <label class="q-lab-sum-pick-lbl" title="Отметить для новой R&D-сессии или сравнения (2)">
                      <input type="checkbox" class="q-lab-sum-pick" value="${esc(row.nodeId)}"${checkedAttr}>
                    </label>
                    <span class="q-lab-node-badge ${esc(stMeta.cls)}">${stMeta.icon} ${esc(stMeta.label)}</span>
                    ${verPill}
                    ${supPill}
                    <strong class="q-lab-sum-card-title">${esc(row.title)}</strong>
                  </div>
                  <div class="q-lab-sum-card-btns">
                    <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-modal-focus-node="${esc(row.nodeId)}">🎯 На схеме</button>
                    <button type="button" class="q-btn q-btn-xs q-btn-primary" data-modal-to-swarm="${esc(row.nodeId)}">🧪 В новую сессию</button>
                  </div>
                </div>
                ${
                  fullNode.hypothesis
                    ? `<div class="q-lab-sum-card-hyp">${esc(fullNode.hypothesis)}</div>`
                    : ''
                }
                <div class="q-lab-sum-card-verdict q-lab-md">${formatMarkdown(
                  fullNode.verdict || row.verdict || 'Вердикт ещё формируется.'
                )}</div>
                ${
                  metricsList.length > 0
                    ? `<div class="q-lab-sum-card-metrics">${metricsList
                        .map((m) => `<span class="q-metric-pill">${esc(m.label)}: <strong>${esc(m.value)}</strong></span>`)
                        .join('')}</div>`
                    : row.metricsSummary
                      ? `<div class="q-lab-sum-card-metrics"><span class="q-metric-pill">${esc(row.metricsSummary)}</span></div>`
                      : ''
                }
                ${
                  filesList.length > 0
                    ? `<div class="q-lab-sum-card-files">${filesList
                        .map(
                          (f) =>
                            `<button type="button" class="q-link-btn q-lab-file-btn" data-open-file="${esc(
                              f
                            )}" data-repo-path="${esc(lab.worktreePath || '')}">📄 ${esc(f)}</button>`
                        )
                        .join('')}</div>`
                    : ''
                }
              </article>`;
          })
          .join('')
      : '<div class="q-empty">Пока нет проверенных веток — запустите несколько витков, и здесь появятся результаты с метриками.</div>';

  const deadEnds = Array.isArray(summary.deadEnds) ? summary.deadEnds : [];
  const nextSuggestions = Array.isArray(summary.nextSuggestions) ? summary.nextSuggestions : [];
  const promisingOnlyCount = comparison.filter((r) => r.status === 'promising').length;
  const mem = lab.memory && typeof lab.memory === 'object' ? lab.memory : null;
  const memQuirks = Array.isArray(mem?.envQuirks) ? mem.envQuirks : [];
  const memBarriers = Array.isArray(mem?.provenBarriers) ? mem.provenBarriers : [];
  const memBlocks = Array.isArray(mem?.workingBuildingBlocks) ? mem.workingBuildingBlocks : [];
  const memCount = memQuirks.length + memBarriers.length + memBlocks.length;

  const deptById = new Map((Array.isArray(departments) ? departments : []).map((d) => [d.id, d]));
  const labDeptIds = Array.isArray(lab.departmentIds) && lab.departmentIds.length
    ? lab.departmentIds
    : lab.departmentId
      ? [lab.departmentId]
      : [];
  const labDepts = labDeptIds.map((did) => deptById.get(did)).filter(Boolean);
  const modeLabel = lab.goalMode === 'multi' ? '🧩 Набор решений' : '🏆 1 лучшее';
  const doneCycles = Number(lab.completedCycles || 0);
  const targetCycles = Number(lab.targetCycles || lab.cyclesPerBatch || 0);

  if (headBadgesEl) {
    headBadgesEl.innerHTML = `
      <span class="q-session-badge">${esc(CONTEXT_RU[lab.contextMode] || lab.contextMode)}</span>
      <span class="q-session-badge st-${esc(lab.status)}">${esc(LAB_STATUS_RU[lab.status] || lab.status)}</span>
      <span class="q-metric-pill">${modeLabel}</span>
      ${labDepts.map((d) => `<span class="q-dept-chip">${esc(d.icon || '🏢')} ${esc(d.name)}</span>`).join('')}
      ${formatLabTelemetryPill(lab)}
      ${formatLabHealthPill(lab)}
    `;
  }

  const ctaSelectedBtnHtml = comparison.length > 0
    ? `<button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-lab-modal-selected-swarm" ${
        defaultSelectedIds.size === 0 ? 'disabled' : ''
      }>🧪 Продолжить выбранные (${defaultSelectedIds.size})</button>`
    : `<button type="button" class="q-btn q-btn-xs q-btn-primary" id="q-lab-modal-to-swarm">🧪 Новая сессия по итогу</button>`;
  const ctaLeaderBtnHtml = comparison.length > 0 && winnersCount <= 1
    ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-modal-to-swarm">🏆 Продолжить лидера</button>`
    : winnersCount > 1
      ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-modal-all-winners-swarm">🏆 Объединить лидеров (${winnersCount})</button>`
      : '';

  const goalText = String(lab.goal || '').trim();
  const goalCriteriaHtml = lab.criteria
    ? `<div class="q-muted-sm" style="margin-top:6px;"><strong>Критерии приёмки:</strong> ${esc(lab.criteria)}</div>`
    : '';
  const goalBoxHtml = goalText
    ? goalText.length > 450
      ? `<div class="q-lab-sum-goal-box">
           <div class="q-lab-sum-goal-preview"><strong>🎯 Стартовая цель:</strong> ${esc(goalText.slice(0, 360).trim())}…</div>
           <details class="q-feed-details" id="q-lab-sum-goal-details" style="margin-top:8px;">
             <summary>Показать цель и критерии полностью (${goalText.length} симв.)</summary>
             <div style="margin-top:6px;white-space:pre-wrap;">${esc(goalText)}</div>
             ${goalCriteriaHtml}
           </details>
         </div>`
      : `<div class="q-lab-sum-goal-box">
           <div><strong>🎯 Стартовая цель:</strong> ${esc(goalText)}</div>
           ${goalCriteriaHtml}
         </div>`
    : '';

  const summaryModalScroll = container.scrollTop || 0;
  container.innerHTML = `
    <div class="q-lab-sum-modal-top">
      <div class="q-lab-sum-actions">
        ${
          comparison.length > 1
            ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-modal-diff-btn" ${
                defaultSelectedIds.size !== 2 ? 'disabled title="Отметьте ровно 2 ветки чекбоксами для сравнения"' : ''
              }>⚖️ Сравнить (2)</button>`
            : ''
        }
        ${lab.projectId ? '<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-modal-to-docs">📚 В Базу знаний</button>' : ''}
        <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-modal-to-board">📌 На Доску</button>
        <button type="button" class="q-btn q-btn-xs q-btn-ghost q-tech-only" id="q-lab-modal-to-adr">📄 В журнал (ADR)</button>
        ${!footEl ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-modal-copy-md">📋 Копировать отчёт</button>` : ''}
      </div>
    </div>

    <div id="q-lab-sum-diff-panel" class="q-lab-diff-panel" hidden></div>

    <div class="q-lab-sum-kpis">
      <div class="q-lab-kpi"><div class="q-lab-kpi-val">${doneCycles} / ${targetCycles || '?'}</div><div class="q-lab-kpi-lbl">Прогресс / Витки</div></div>
      <div class="q-lab-kpi"><div class="q-lab-kpi-val" style="font-size:15px;">${modeLabel}</div><div class="q-lab-kpi-lbl">Режим отбора</div></div>
      <div class="q-lab-kpi"><div class="q-lab-kpi-val">🏆 ${winnersCount} · 🟢 ${verifiedNodes.length}</div><div class="q-lab-kpi-lbl">Лидеры и перспективные</div></div>
      <div class="q-lab-kpi"><div class="q-lab-kpi-val">${labDepts.length || 1} отд. · ${deadNodes.length}</div><div class="q-lab-kpi-lbl">Отделы и тупики</div></div>
    </div>

    ${goalBoxHtml}

    <section class="q-lab-sum-section">
      <div class="q-lab-sum-h">📋 Главный вывод</div>
      <div class="q-lab-sum-exec-full q-lab-md">${formatMarkdown(
        summary.executive || 'Исследование ещё формирует итоговый вывод.'
      )}</div>
    </section>

    <section class="q-lab-sum-section">
      <div class="q-lab-sum-head-row">
        <div class="q-lab-sum-h">🏆 Проверенные ветки и лидеры (${comparison.length})</div>
        ${
          comparison.length > 0 || deadEnds.length > 0
            ? `<div class="q-lab-sum-filters">
                 <button type="button" class="q-lab-sum-filter-btn is-active" data-sum-filter="all">Все (${comparison.length})</button>
                 <button type="button" class="q-lab-sum-filter-btn" data-sum-filter="winner">🏆 Лидеры (${winnersCount})</button>
                 <button type="button" class="q-lab-sum-filter-btn" data-sum-filter="promising">🟢 Перспективные (${promisingOnlyCount})</button>
                 ${
                   deadEnds.length > 0
                     ? `<button type="button" class="q-lab-sum-filter-btn" data-sum-filter="dead">☠️ Тупики (${deadEnds.length})</button>`
                     : ''
                 }
               </div>`
            : ''
        }
      </div>
      ${leaderboardHtml}
      <div class="q-lab-sum-cards">${branchesHtml}</div>
    </section>

    <section class="q-lab-sum-section">
      <details class="q-lab-memory-box" ${memCount > 0 ? 'open' : ''}>
        <summary>🧠 Память лаборатории (${memCount})</summary>
        ${
          memCount === 0
            ? '<div class="q-muted-sm" style="margin-top:6px;">Записи памяти накопятся после завершения проверок (особенности среды, доказанные тупики и рабочие решения). Вы также можете добавить правило вручную:</div>'
            : ''
        }
        <div class="q-lab-memory-cols">
          <div class="q-lab-memory-group">
            <strong>⚙️ Среда (${memQuirks.length})</strong>
            ${
              memQuirks.length
                ? memQuirks
                    .map(
                      (q) =>
                        `<div class="q-lab-memory-item"><span>${esc(q)}</span><button type="button" class="q-icon-btn" data-mem-remove="quirk" data-mem-val="${esc(
                          q
                        )}" title="Удалить">✕</button></div>`
                    )
                    .join('')
                : '<div class="q-muted-sm">Пусто</div>'
            }
          </div>
          <div class="q-lab-memory-group">
            <strong>🧱 Барьеры (${memBarriers.length})</strong>
            ${
              memBarriers.length
                ? memBarriers
                    .map(
                      (b) =>
                        `<div class="q-lab-memory-item"><span>${esc(b)}</span><button type="button" class="q-icon-btn" data-mem-remove="barrier" data-mem-val="${esc(
                          b
                        )}" title="Удалить">✕</button></div>`
                    )
                    .join('')
                : '<div class="q-muted-sm">Пусто</div>'
            }
          </div>
          <div class="q-lab-memory-group">
            <strong>🧩 Кирпичики (${memBlocks.length})</strong>
            ${
              memBlocks.length
                ? memBlocks
                    .map(
                      (w) =>
                        `<div class="q-lab-memory-item"><span>${esc(w)}</span><button type="button" class="q-icon-btn" data-mem-remove="block" data-mem-val="${esc(
                          w
                        )}" title="Удалить">✕</button></div>`
                    )
                    .join('')
                : '<div class="q-muted-sm">Пусто</div>'
            }
          </div>
        </div>
        <form class="q-lab-memory-form" id="q-lab-memory-add-form">
          <select id="q-lab-memory-cat" class="q-lab-select">
            <option value="quirk">⚙️ Особенность среды</option>
            <option value="barrier">🧱 Доказанный барьер</option>
            <option value="block">🧩 Рабочий модуль</option>
          </select>
          <input type="text" id="q-lab-memory-text" maxlength="180" style="flex:1 1 220px;" placeholder="Добавить факт в память лаборатории...">
          <button type="submit" class="q-btn q-btn-xs q-btn-ghost">➕ Запомнить</button>
        </form>
      </details>
    </section>

    ${
      nextSuggestions.length > 0
        ? `
      <section class="q-lab-sum-section">
        <div class="q-lab-sum-h">🧭 Что можно копать дальше</div>
        <ul class="q-lab-sum-list is-spacious">${nextSuggestions.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
      </section>`
        : ''
    }

    ${
      deadEnds.length > 0
        ? `
      <section class="q-lab-sum-section q-lab-sum-dead-section">
        <div class="q-lab-sum-h">☠️ Отброшенные тупики (${deadEnds.length})</div>
        <div class="q-lab-sum-dead-list">
          ${deadEnds
            .map((d) => {
              const deadNodeId = String(d.nodeId || d.id || '').trim();
              return `
            <div class="q-lab-sum-dead-card">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                <strong>${esc(d.title)}</strong>
                ${deadNodeId ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost" data-modal-focus-node="${esc(deadNodeId)}">🎯 На схеме</button>` : ''}
              </div>
              <div class="q-lab-sum-dead-reason">${esc(d.reason || 'Тупиковая ветка')}</div>
            </div>`;
            })
            .join('')}
        </div>
      </section>`
        : ''
    }

    ${
      summary.markdown
        ? `
      <details class="q-lab-exec-details">
        <summary>📄 Полный Markdown-отчёт (LAB_REPORT.md)</summary>
        <pre class="q-diff-pre">${esc(summary.markdown)}</pre>
      </details>`
        : ''
    }
  `;

  if (footEl) {
    footEl.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-modal-copy-md">📋 Копировать отчёт</button>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        ${ctaLeaderBtnHtml}
        ${ctaSelectedBtnHtml}
        <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-sum-modal-foot-close">Закрыть</button>
      </div>
    `;
  }

  const modalRoot = container.closest('.q-lab-sum-modal') || container;
  const syncSelectedBtn = () => {
    const pickedIds = Array.from(container.querySelectorAll('.q-lab-sum-pick:checked')).map((el) => el.value);
    const btn = modalRoot.querySelector('#q-lab-modal-selected-swarm');
    if (btn) {
      btn.textContent = `🧪 Продолжить выбранные (${pickedIds.length})`;
      btn.disabled = pickedIds.length === 0;
    }
    const diffBtn = modalRoot.querySelector('#q-lab-modal-diff-btn');
    if (diffBtn) {
      diffBtn.disabled = pickedIds.length !== 2;
    }
    return pickedIds;
  };
  if (container.dataset) container.dataset.summaryLabId = String(lab.id || '');
  container.scrollTop = summaryModalScroll;
  syncSelectedBtn();
  container.querySelector('#q-lab-sum-goal-details')?.addEventListener('toggle', (ev) => {
    const prevEl = container.querySelector('.q-lab-sum-goal-preview');
    if (prevEl) prevEl.hidden = Boolean(ev.currentTarget.open);
  });
  container.querySelectorAll('.q-lab-sum-pick').forEach((chk) => {
    chk.addEventListener('change', syncSelectedBtn);
  });
  modalRoot.querySelector('#q-lab-modal-selected-swarm')?.addEventListener('click', () => {
    const nodeIds = syncSelectedBtn();
    if (nodeIds.length > 0) onToSwarm?.(lab.id, '', { nodeIds });
  });
  modalRoot.querySelector('#q-lab-modal-diff-btn')?.addEventListener('click', () => {
    const diffPanel = container.querySelector('#q-lab-sum-diff-panel');
    if (!diffPanel) return;
    const pickedIds = syncSelectedBtn();
    if (pickedIds.length !== 2) {
      diffPanel.hidden = true;
      return;
    }
    if (!diffPanel.hidden && diffPanel.dataset.pairKey === pickedIds.join('|')) {
      diffPanel.hidden = true;
      return;
    }
    const pairNodes = pickedIds.map((id) => nodeById.get(id)).filter(Boolean);
    if (pairNodes.length !== 2) return;
    diffPanel.dataset.pairKey = pickedIds.join('|');
    diffPanel.innerHTML = `
      <div class="q-lab-sum-head-row">
        <strong>⚖️ Сравнение двух веток</strong>
        <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-lab-diff-close-btn">✕ Закрыть</button>
      </div>
      <div class="q-lab-diff-grid">
        ${pairNodes
          .map((n) => {
            const mets = (Array.isArray(n.verifiedMetrics?.items) && n.verifiedMetrics.items.length ? n.verifiedMetrics.items : n.metrics || [])
              .map((m) => `<span class="q-metric-pill">${esc(m.label)}: <strong>${esc(m.value)}</strong></span>`)
              .join(' ');
            const fls = (n.files || []).map((f) => `<code>${esc(f)}</code>`).join(' ');
            return `
              <div class="q-lab-diff-col">
                <div><strong>${esc(n.title)}</strong> <span class="q-muted-sm">(${esc(n.id)})</span></div>
                ${mets ? `<div style="margin:6px 0;display:flex;gap:4px;flex-wrap:wrap;">${mets}</div>` : ''}
                <div class="q-lab-md" style="margin-top:6px;">${formatMarkdown(n.verdict || n.hypothesis || '')}</div>
                ${n.qaCritique ? `<div class="q-muted-sm" style="margin-top:6px;"><strong>QA:</strong> ${esc(n.qaCritique.slice(0, 420))}</div>` : ''}
                ${fls ? `<div class="q-muted-sm" style="margin-top:6px;">${fls}</div>` : ''}
              </div>`;
          })
          .join('')}
      </div>`;
    diffPanel.hidden = false;
    diffPanel.querySelector('#q-lab-diff-close-btn')?.addEventListener('click', () => {
      diffPanel.hidden = true;
    });
  });

  container.querySelectorAll('[data-sum-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-sum-filter');
      container.querySelectorAll('[data-sum-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
      container.querySelectorAll('.q-lab-sum-card[data-branch-status]').forEach((card) => {
        const st = card.getAttribute('data-branch-status');
        card.style.display = mode === 'all' || st === mode ? '' : 'none';
      });
      const deadSection = container.querySelector('.q-lab-sum-dead-section');
      if (deadSection) {
        deadSection.style.display = mode === 'all' || mode === 'dead' ? '' : 'none';
      }
    });
  });

  container.querySelector('#q-lab-memory-add-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const cat = container.querySelector('#q-lab-memory-cat')?.value || 'quirk';
    const inp = container.querySelector('#q-lab-memory-text');
    const val = String(inp?.value || '').trim();
    if (!val) return;
    inp.value = '';
    const patch =
      cat === 'barrier'
        ? { addBarriers: [val] }
        : cat === 'block'
          ? { addBuildingBlocks: [val] }
          : { addQuirks: [val] };
    onUpdateMemory?.(lab.id, patch);
  });

  container.querySelectorAll('[data-mem-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.getAttribute('data-mem-remove');
      const val = btn.getAttribute('data-mem-val') || '';
      if (!val) return;
      const patch =
        kind === 'barrier'
          ? { removeBarrier: val }
          : kind === 'block'
            ? { removeBuildingBlock: val }
            : { removeQuirk: val };
      onUpdateMemory?.(lab.id, patch);
    });
  });

  modalRoot.querySelector('#q-lab-modal-all-winners-swarm')?.addEventListener('click', () =>
    onToSwarm?.(lab.id, '', { allWinners: true })
  );
  modalRoot.querySelector('#q-lab-modal-to-swarm')?.addEventListener('click', () => onToSwarm?.(lab.id, ''));
  modalRoot.querySelector('#q-lab-modal-to-docs')?.addEventListener('click', () => onToDocs?.(lab.id));
  modalRoot.querySelector('#q-lab-modal-to-adr')?.addEventListener('click', () => onToAdr?.(lab.id));
  modalRoot.querySelector('#q-lab-modal-to-board')?.addEventListener('click', () => onToBoard?.(lab.id));
  modalRoot.querySelector('#q-lab-modal-copy-md')?.addEventListener('click', () => onCopySummary?.(summary.markdown || ''));
  modalRoot.querySelector('#q-lab-sum-modal-foot-close')?.addEventListener('click', () => onClose?.());

  container.querySelectorAll('[data-modal-focus-node]').forEach((btn) => {
    btn.addEventListener('click', () => onFocusNode?.(btn.getAttribute('data-modal-focus-node')));
  });
  container.querySelectorAll('[data-modal-to-swarm]').forEach((btn) => {
    btn.addEventListener('click', () => onToSwarm?.(lab.id, btn.getAttribute('data-modal-to-swarm')));
  });
  container.querySelectorAll('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', () =>
      onOpenFile?.({
        path: btn.getAttribute('data-open-file'),
        repoPath: btn.getAttribute('data-repo-path'),
      })
    );
  });
}
