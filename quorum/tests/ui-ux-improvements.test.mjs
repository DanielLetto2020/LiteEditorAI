import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_WINDOW_SIZE,
  DEFAULT_WINDOW_STEP,
  createWindowState,
  shiftWindowUp,
  shiftWindowDown,
  followTailWindow,
  sliceWindowItems,
} from '../public/js/sliding-window.js';
import {
  LAB_DEPT_CARD_W,
  LAB_DEPT_COL_OFFSET,
  computeFigmaWheelViewport,
  computeSessionRoleCallCounts,
  getEmployeeSessionCallCount,
  matchEmployeeActiveRun,
  renderLabChatMessagesHtml,
} from '../public/js/lab.js';
import {
  RAIL_FAV_KEY,
  buildProjectAccordionSections,
  getProjectBadgeInfo,
  isSectionCollapsed,
} from '../public/js/projects-rail.js';
import {
  PANEL_WIDTH_DEFAULTS,
  clampPanelWidth,
  computeResizedWidth,
  loadSavedPanelWidth,
  savePanelWidth,
} from '../public/js/panel-resizer.js';
import { computeReadableContrastColor } from '../public/js/shell-bridge.js';
import { applySseEvent, createSseSync } from '../public/js/sse-sync.js';
import { formatMarkdown } from '../public/js/markdown.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('UI/UX Improvements (7 items)', () => {
  it('1 & 3. Sliding window holds 20 items, shifts by 10, unloads opposite side, and limits lab chat DOM', () => {
    assert.equal(DEFAULT_WINDOW_SIZE, 20);
    assert.equal(DEFAULT_WINDOW_STEP, 10);

    let win = createWindowState(50);
    assert.deepEqual({ start: win.start, end: win.end, total: win.total, hasPrev: win.hasPrev, hasNext: win.hasNext }, {
      start: 30,
      end: 50,
      total: 50,
      hasPrev: true,
      hasNext: false,
    });

    win = shiftWindowUp(win, 50);
    assert.equal(win.start, 20);
    assert.equal(win.end, 40);
    assert.equal(win.end - win.start, 20);
    assert.equal(win.hasPrev, true);
    assert.equal(win.hasNext, true);

    win = shiftWindowUp(win, 50);
    assert.equal(win.start, 10);
    assert.equal(win.end, 30);

    win = shiftWindowUp(win, 50);
    assert.equal(win.start, 0);
    assert.equal(win.end, 20);
    assert.equal(win.hasPrev, false);
    assert.equal(win.hasNext, true);

    win = shiftWindowDown(win, 50);
    assert.equal(win.start, 10);
    assert.equal(win.end, 30);
    assert.equal(win.end - win.start, 20);

    win = shiftWindowDown(win, 50);
    assert.equal(win.start, 20);
    assert.equal(win.end, 40);

    win = shiftWindowDown(win, 50);
    assert.equal(win.start, 30);
    assert.equal(win.end, 50);
    assert.equal(win.hasNext, false);

    const pinned = followTailWindow(createWindowState(50), 51, { isPinnedToBottom: true });
    assert.equal(pinned.start, 31);
    assert.equal(pinned.end, 51);
    assert.equal(pinned.end - pinned.start, 20);

    const unpinned = followTailWindow({ start: 10, end: 30, windowSize: 20, stepSize: 10 }, 51, { isPinnedToBottom: false });
    assert.equal(unpinned.start, 10);
    assert.equal(unpinned.end, 30);
    assert.equal(unpinned.hasNext, true);

    const allItems = Array.from({ length: 60 }, (_, i) => ({
      id: `m-${i}`,
      role: 'lead',
      roleName: 'Lead',
      text: `Message #${i}`,
      ts: '2026-11-30T10:00:00.000Z',
    }));
    const sliced = sliceWindowItems(allItems, { start: 20, end: 40 });
    assert.equal(sliced.items.length, 20);
    assert.equal(sliced.prevCount, 20);
    assert.equal(sliced.nextCount, 20);

    const tailChat = renderLabChatMessagesHtml({ lab: { id: 'l1', feed: allItems } });
    const tailCards = (tailChat.listHtml.match(/class="q-lab-chat-msg/g) || []).length;
    assert.equal(tailCards, 20, 'lab chat must render at most 20 cards at tail');
    assert.ok(tailChat.listHtml.includes('data-win-dir="up"'));

    const midChat = renderLabChatMessagesHtml({
      lab: { id: 'l1', feed: allItems },
      windowState: { start: 20, end: 40, windowSize: 20, stepSize: 10 },
    });
    assert.equal((midChat.listHtml.match(/class="q-lab-chat-msg/g) || []).length, 20);
    assert.ok(midChat.listHtml.includes('data-win-dir="up"'));
    assert.ok(midChat.listHtml.includes('data-win-dir="down"'));
  });

  it('5. Figma-style canvas wheel panning (vertical, Shift+wheel horizontal) and Ctrl+wheel zoom-to-cursor', () => {
    const vp0 = { x: 100, y: 100, scale: 1 };
    const rect = { left: 0, top: 0 };

    const panY = computeFigmaWheelViewport(vp0, { ctrlKey: false, metaKey: false, shiftKey: false, deltaX: 0, deltaY: 100 }, rect);
    assert.equal(panY.scale, 1);
    assert.equal(panY.x, 100);
    assert.equal(panY.y, 0);

    const panX = computeFigmaWheelViewport(vp0, { ctrlKey: false, metaKey: false, shiftKey: true, deltaX: 0, deltaY: 120 }, rect);
    assert.equal(panX.scale, 1);
    assert.equal(panX.x, -20);
    assert.equal(panX.y, 100);

    const zoomed = computeFigmaWheelViewport(vp0, { ctrlKey: true, metaKey: false, shiftKey: false, deltaX: 0, deltaY: -100, clientX: 400, clientY: 300 }, rect);
    assert.ok(zoomed.scale > 1, 'Ctrl+wheel up must zoom in');
    const worldBeforeX = (400 - vp0.x) / vp0.scale;
    const worldAfterX = (400 - zoomed.x) / zoomed.scale;
    assert.ok(Math.abs(worldBeforeX - worldAfterX) < 1.5, 'zoom must anchor to cursor X');
    const worldBeforeY = (300 - vp0.y) / vp0.scale;
    const worldAfterY = (300 - zoomed.y) / zoomed.scale;
    assert.ok(Math.abs(worldBeforeY - worldAfterY) < 1.5, 'zoom must anchor to cursor Y');
  });

  it('1, 2, 4, 6, 7. v3 unified sidebar, 3 project tabs (no teams tab), direct team modal, 2-row toolbar, canvas clip, wider dept cards', () => {
    const html = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
    const railSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/projects-rail.js'), 'utf8');
    const labSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/lab.js'), 'utf8');
    const shellCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/calm-shell.css'), 'utf8');
    const viewsCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/calm-views.css'), 'utf8');
    const teamSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/team.js'), 'utf8');

    // 1. Unified sidebar (projects + groups + inline sessions) & 3 project tabs (no duplicate teams tab)
    assert.match(html, /id="q-projects-rail"/);
    assert.match(html, /id="q-projects-rail-body"/);
    assert.ok(!html.includes('id="q-left-panel"'), 'separate second sessions panel must be unified into rail');
    assert.match(railSrc, /id="q-sessions-list"/);
    assert.match(railSrc, /id="q-rail-back-btn"/);
    assert.match(railSrc, /railView === 'sessions'/);
    assert.match(railSrc, /q-pr-acc-head/);
    assert.match(html, /id="q-new-session-btn"/);
    assert.match(html, /id="q-resource-monitor"/);
    assert.match(html, /data-proj-tab="sessions"/);
    assert.match(html, /data-proj-tab="board"/);
    assert.match(html, /data-proj-tab="memory"/);
    assert.ok(!html.includes('data-proj-tab="teams"'), 'duplicate teams subheader tab must be removed');
    assert.ok(!html.includes('id="q-tab-teams"'), 'duplicate teams tab pane must be removed');
    assert.match(html, /id="q-org-settings-modal"/);
    assert.ok(!html.includes('id="q-toggle-sidebar-btn"'), 'legacy topbar burger toggle must be removed');
    assert.ok(!html.includes('id="q-header-crumb"'), 'header must not duplicate active tab/view crumb');

    // app.js stays modular (< 1200 lines)
    assert.ok(appSrc.split('\n').length < 1200, `app.js must stay < 1200 lines (got ${appSrc.split('\n').length})`);

    // 2. 2-step custom delete modal wired for v3 sessions and cards
    assert.match(html, /id="q-confirm-delete-modal"/);
    assert.match(html, /id="q-confirm-del-step1"/);
    assert.match(html, /id="q-confirm-del-step2"/);
    assert.match(appSrc, /function openDeleteConfirmModal/);
    assert.match(appSrc, /api\.deleteSessionV3/);

    // Sidebar title wrapping, no duplicate team strip, 2-row toolbar & canvas clipping
    assert.match(shellCss, /\.q-session-item-title[\s\S]*?white-space:\s*normal/);
    assert.equal(LAB_DEPT_CARD_W, 376);
    assert.equal(LAB_DEPT_COL_OFFSET, 442);
    assert.match(labSrc, /deptOffsetX\s*=\s*[\s\S]*LAB_DEPT_COL_OFFSET/);
    assert.ok(!labSrc.includes('q-lab-team-strip'), 'duplicate team strip above canvas must be removed');
    assert.match(labSrc, /q-lab-tb-row-top/);
    assert.match(labSrc, /q-lab-tb-row-bot/);
    const viewportCss = viewsCss.match(/\.q-lab-viewport\s*\{[\s\S]*?\}/)?.[0] || '';
    const canvasPaneCss = viewsCss.match(/\.q-lab-canvas-pane\s*\{[\s\S]*?\}/)?.[0] || '';
    const toolbarCss = viewsCss.match(/\.q-lab-toolbar\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.match(viewportCss, /overflow:\s*hidden/);
    assert.match(canvasPaneCss, /overflow:\s*hidden/);
    assert.match(toolbarCss, /z-index:\s*20/);

    // 6. Direct team catalog modal button in header-right without duplicate burger dropdown & clear exit
    const headerRightBlock = html.match(/<div class="q-header-right">[\s\S]*?<\/header>/)?.[0] || '';
    assert.ok(!headerRightBlock.includes('id="q-global-menu-btn"'), 'duplicate burger button must be removed');
    assert.ok(!headerRightBlock.includes('id="q-global-menu-pop"'), 'duplicate burger popover must be removed');
    assert.match(headerRightBlock, /id="q-open-team-btn"/);
    assert.match(headerRightBlock, /id="q-team-dept-count"/);
    assert.match(headerRightBlock, /id="q-open-settings-btn"/);
    assert.match(html, /id="q-org-modal-close"/, 'org modal must render close X button');
    assert.match(html, /id="q-org-modal-foot-close"/, 'org modal must render explicit footer close button');
    assert.ok(!teamSrc.includes('id="q-team-close-btn"'), 'legacy fullscreen return button inside org modal must stay removed');
    assert.match(appSrc, /#q-open-team-btn['"]\)?\?\.addEventListener\('click'/, 'header team button must toggle org settings modal');
    assert.match(appSrc, /renderTeamInto\(\$\('#q-view-team'\),\s*\$\('#q-org-modal-tabs'\),\s*\(\)\s*=>\s*setModalHidden\('#q-org-settings-modal',\s*true\)/);

    // 7. Health pill uses theme tokens, not hardcoded #f4f6f9 or --surface-2
    const pillBlock = viewsCss.match(/\.q-lab-health-pill\s*\{[\s\S]*?\}/)?.[0] || '';
    assert.ok(pillBlock, '.q-lab-health-pill rule must exist');
    assert.ok(!pillBlock.includes('#f4f6f9') && !pillBlock.includes('--surface-2'), 'health pill must not use light-only #f4f6f9 or undefined --surface-2');
    assert.match(pillBlock, /var\(--surface-subtle\)/);
    assert.match(pillBlock, /var\(--text\)/);
  });

  it('Computes per-session role call counts, active working state, and project group/session badges', () => {
    const lab = {
      id: 'lab-1',
      feed: [
        { role: 'user', text: 'Goal' },
        { role: 'system', kind: 'system', text: 'Boot' },
        { role: 'lead', roleName: 'Тимлид Neon', kind: 'directive', text: 'Skip directive' },
        { role: 'architect', roleName: 'Архитектор', kind: 'thought', text: 'A1' },
        { role: 'architect', roleName: 'Архитектор', kind: 'thought', text: 'A2' },
        { role: 'qa', roleName: 'QA-инженер', kind: 'verdict', text: 'Q1' },
        { role: 'custom_alias', roleName: 'Олег (Security)', kind: 'thought', text: 'S1' },
      ],
    };
    const counts = computeSessionRoleCallCounts(lab);
    assert.equal(counts.total, 4);
    assert.equal(getEmployeeSessionCallCount({ roleId: 'architect', name: 'Архитектор' }, counts), 2);
    assert.equal(getEmployeeSessionCallCount({ roleId: 'qa', name: 'QA-инженер' }, counts), 1);
    assert.equal(getEmployeeSessionCallCount({ roleId: 'security_custom', name: 'Олег (Security)' }, counts), 1);
    assert.equal(getEmployeeSessionCallCount({ roleId: 'developer', name: 'Разработчик' }, counts), 0);

    const activeRun = {
      running: true,
      labId: 'lab-1',
      stageLabel: 'Проверка гипотезы',
      activeRoles: ['qa'],
      activeAgents: [{ role: 'architect', roleName: 'Архитектор', lastAction: 'Проектирует модули' }],
    };
    assert.deepEqual(
      matchEmployeeActiveRun({ roleId: 'architect', name: 'Архитектор' }, activeRun, true),
      { working: true, action: 'Проектирует модули' }
    );
    assert.deepEqual(
      matchEmployeeActiveRun({ roleId: 'qa', name: 'QA-инженер' }, activeRun, true),
      { working: true, action: 'Проверка гипотезы' }
    );
    assert.deepEqual(
      matchEmployeeActiveRun({ roleId: 'architect', name: 'Архитектор' }, activeRun, false),
      { working: false, action: '' }
    );

    const grouped = buildProjectAccordionSections(
      [
        { id: 'p1', liteEditorId: 'le-1', name: 'Zeta', cat: 'games', favorite: false },
        { id: 'p2', liteEditorId: 'le-2', name: 'AlphaFav', cat: 'личное', favorite: true },
        { id: 'p5', liteEditorId: 'le-5', name: 'ZebraFav', cat: 'games', favorite: true },
        { id: 'p3', liteEditorId: 'le-3', name: 'Beta', cat: null, favorite: false },
        { id: 'p4', liteEditorId: 'le-4', name: 'Gamma', cat: 'личное', favorite: false },
        { id: 'p6', liteEditorId: 'le-6', name: 'Old', cat: 'Архив', favorite: false },
      ],
      {
        projectGroups: ['личное', 'games', 'Архив'],
        sectionOrder: [RAIL_FAV_KEY, 'личное', 'games', 'Все'],
        favOrder: ['le-5', 'le-2'],
      }
    );
    assert.deepEqual(
      grouped.map((g) => ({ key: g.key, label: g.label, ids: g.items.map((x) => x.id) })),
      [
        { key: RAIL_FAV_KEY, label: 'Избранное', ids: ['p5', 'p2'] },
        { key: 'личное', label: 'личное', ids: ['p4'] },
        { key: 'games', label: 'games', ids: ['p1'] },
        { key: 'Все', label: 'Все', ids: ['p3'] },
        { key: 'Архив', label: 'Архив', ids: ['p6'] },
      ]
    );

    assert.equal(isSectionCollapsed(RAIL_FAV_KEY, { hasFavorites: true, accordions: { __fav: false, личное: true } }), false);
    assert.equal(isSectionCollapsed('личное', { hasFavorites: true, accordions: { __fav: false, личное: true } }), true);
    assert.equal(
      isSectionCollapsed('личное', {
        hasFavorites: true,
        accordions: { личное: true },
        groupOverrides: { личное: false },
      }),
      false
    );
    assert.equal(isSectionCollapsed('личное', { hasFavorites: true, accordions: { личное: true }, searchActive: true }), false);

    assert.equal(getProjectBadgeInfo({ id: 'p2', sessionsCount: 0 }, [], [{ id: 's1', projectId: 'p2' }]).sessionsCount, 1);
    assert.equal(getProjectBadgeInfo({ id: 'p3', sessionsCount: 0 }, [], [{ id: 's1', projectId: 'p2' }]).sessionsCount, 0);
  });

  it('Resizable left menu and lab right panel persist widths in localStorage', () => {
    assert.equal(PANEL_WIDTH_DEFAULTS.left.key, 'quorum-left-width');
    assert.equal(PANEL_WIDTH_DEFAULTS.labSide.key, 'quorum-lab-side-width');

    // clampPanelWidth bounds + viewport cap + invalid fallback
    assert.equal(clampPanelWidth('', { min: 200, max: 560, def: 260 }), 260);
    assert.equal(clampPanelWidth('not-a-num', { min: 200, max: 560, def: 260 }), 260);
    assert.equal(clampPanelWidth(120, { min: 200, max: 560, def: 260 }), 200);
    assert.equal(clampPanelWidth(900, { min: 200, max: 560, def: 260 }), 560);
    assert.equal(clampPanelWidth(500, { min: 200, max: 560, def: 260, viewportWidth: 800 }), 440);

    // computeResizedWidth direction for left menu (edge=right) vs right panel (edge=left)
    assert.equal(
      computeResizedWidth({ startWidth: 260, deltaX: 80, edge: 'right', min: 200, max: 560, def: 260 }),
      340
    );
    assert.equal(
      computeResizedWidth({ startWidth: 360, deltaX: -90, edge: 'left', min: 280, max: 760, def: 360 }),
      450
    );
    assert.equal(
      computeResizedWidth({ startWidth: 360, deltaX: 60, edge: 'left', min: 280, max: 760, def: 360 }),
      300
    );

    // localStorage persistence round-trip & garbage resilience
    const mem = new Map();
    const storage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
    };
    savePanelWidth('left', 345.7, storage);
    savePanelWidth('labSide', 480, storage);
    assert.equal(mem.get('quorum-left-width'), '346');
    assert.equal(loadSavedPanelWidth('left', storage), 346);
    assert.equal(loadSavedPanelWidth('labSide', storage), 480);
    mem.set('quorum-left-width', 'corrupted');
    assert.equal(loadSavedPanelWidth('left', storage), PANEL_WIDTH_DEFAULTS.left.def);

    // HTML, JS & CSS wiring checks
    const html = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
    const bootSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/boot.js'), 'utf8');
    const labSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/lab.js'), 'utf8');
    const canvasV3Css = fs.readFileSync(path.join(ROOT_DIR, 'public/css/canvas-v3.css'), 'utf8');
    const viewsCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/calm-views.css'), 'utf8');

    assert.match(html, /id="q-resize-left"/);
    assert.match(html, /\/js\/boot\.js/);
    assert.match(bootSrc, /quorum-left-width/);
    assert.match(bootSrc, /q-embedded/);
    assert.match(labSrc, /id="q-resize-lab-side"/);
    assert.match(labSrc, /bindPanelResizer/);
    assert.match(canvasV3Css, /var\(--q-left-width/);
    assert.match(viewsCss, /var\(--q-lab-side-width/);
  });

  it('Right inspector collapse CSS, readable button contrast, 5-tab settings modal, and deduplicated lab params', () => {
    const html = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
    const labSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/lab.js'), 'utf8');
    const settingsSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/settings-modal.js'), 'utf8');
    const shellCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/calm-shell.css'), 'utf8');
    const viewsCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/calm-views.css'), 'utf8');
    const canvasV3Css = fs.readFileSync(path.join(ROOT_DIR, 'public/css/canvas-v3.css'), 'utf8');

    // 1. Right inspector collapse CSS & hidden rail when expanded
    assert.match(viewsCss, /\.q-lab-body\.side-collapsed\b/);
    assert.match(viewsCss, /\.q-lab-side-collapsed-rail\s*\{[\s\S]*?display:\s*none/);
    assert.match(viewsCss, /\.q-lab-body\.side-collapsed\s+\.q-lab-side-collapsed-rail\s*\{[\s\S]*?display:\s*flex/);
    assert.match(canvasV3Css, /\.q-lab-body:not\(\.side-collapsed\)/);
    assert.ok(!canvasV3Css.includes('is-side-collapsed'), 'must not use wrong .is-side-collapsed selector');

    // 2. Contrast calculation & approve button readability (no mint background with white text)
    assert.equal(computeReadableContrastColor('#3ecf8e'), '#0c1210');
    assert.equal(computeReadableContrastColor('#4c6ef5'), '#ffffff');
    assert.match(shellCss, /\.q-btn-primary[\s\S]*?var\(--accent-contrast/);
    assert.match(shellCss, /\.q-btn-approve\s*\{[\s\S]*?var\(--st-success-bg\)/);

    // 3. 5-tab settings modal + modular settings-modal.js + correct ProjectStore keys
    assert.match(html, /data-settings-tab="project"/);
    assert.match(html, /data-settings-tab="depts"/);
    assert.match(html, /data-settings-tab="worktrees"/);
    assert.match(html, /data-settings-tab="global"/);
    assert.match(html, /data-settings-tab="backups"/);
    assert.match(settingsSrc, /export function createSettingsModalController/);
    assert.match(settingsSrc, /q-branch-input/);
    assert.match(settingsSrc, /defaultDepartmentId/);

    // 4. Deduplicated lab toolbar/params & single-thread concurrency cleanup
    assert.ok(!labSrc.includes('id="q-lab-scope-toggle"'), 'duplicate q-lab-scope-toggle must be removed');
    assert.ok(!labSrc.includes('id="q-lab-goal-mode"'), 'duplicate q-lab-goal-mode must be removed');
    assert.ok(!labSrc.includes('id="q-lab-concurrency"'), 'duplicate q-lab-concurrency in params popover must be removed');
    assert.ok(!labSrc.includes('id="q-lab-concurrency-top"'), 'top concurrency selector must be removed in single-thread mode');
    assert.ok(!labSrc.includes('id="q-lab-new-btn"'), 'duplicate q-lab-new-btn must be removed');
    assert.ok(!appSrc.includes('onChangeConcurrency'), 'onChangeConcurrency wiring must be removed');

    // 5. Wave A #7 & #8 & #9: delegated sidebar events (no 2^N bindDynamicEvents), escaped labDepts, no re-sync loop in app.js
    const railSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/projects-rail.js'), 'utf8');
    assert.ok(!railSrc.includes('bindDynamicEvents'), 'projects-rail.js must use delegated handlers instead of re-binding bindDynamicEvents');
    assert.match(railSrc, /__railDelegated/);
    assert.match(labSrc, /\$\{esc\(labDepts\.map\(/, 'labDepts must be HTML-escaped in composer footer');
    assert.ok(!appSrc.includes('onProjectsList: async (payload) => {\n      await api.syncProjects'), 'onProjectsList must not re-sync projects back');
  });

  it('Wave C (#29-#42): SSE sync, shell-bridge theme reset, CSS layout fixes & app.js < 1200 lines', async () => {
    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
    const labSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/lab.js'), 'utf8');
    const storeSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/store.js'), 'utf8');
    const shellCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/calm-shell.css'), 'utf8');
    const viewsCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/calm-views.css'), 'utf8');
    const canvasV3Css = fs.readFileSync(path.join(ROOT_DIR, 'public/css/canvas-v3.css'), 'utf8');
    const baseCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/base.css'), 'utf8');

    // app.js stays modular < 1200 lines
    assert.ok(appSrc.split('\n').length < 1200, `app.js must stay < 1200 lines (got ${appSrc.split('\n').length})`);

    // #29 SSE events & activeRun filtering
    const { applySseEvent } = await import('../public/js/sse-sync.js');
    const state = {
      activeProjectId: 'p1',
      activeSessionId: 's1',
      activeSession: { id: 's1', projectId: 'p1', nodes: [], feed: [] },
      activeTab: 'sessions',
      activeRuns: [],
      projects: [],
      departments: [],
      allSessions: [],
      sessions: [],
    };
    let liveWidgetArg = null;
    let teamRendered = 0;
    const callbacks = {
      renderHeader: () => {},
      renderRail: () => {},
      renderCanvasTab: () => {},
      renderActiveView: () => {},
      renderAllTeamContainers: () => { teamRendered += 1; },
      shellBridge: { postRunsChanged: () => {} },
      updateLabLiveWidgets: (_el, payload) => { liveWidgetArg = payload; },
    };
    applySseEvent({ state, ui: {}, callbacks }, 'lab_progress', {
      labId: 's2',
      activeRun: { labId: 's2', running: true },
      activeRuns: [{ labId: 's2', running: true }],
    });
    assert.equal(liveWidgetArg.activeRun, null, 'activeRun from other session must not bleed into current canvas');
    applySseEvent({ state, ui: {}, callbacks }, 'departments_updated', {
      defaultDepartmentId: 'd-new',
      departments: [{ id: 'd-new', name: 'New' }],
    });
    assert.equal(state.defaultDepartmentId, 'd-new');
    assert.equal(teamRendered, 1);

    // #36 store.setTechDetails toggles body class
    assert.match(storeSrc, /classList\.toggle\('show-tech-details'/);
    assert.match(appSrc, /classList\.toggle\('show-tech-details'/);
    assert.match(appSrc, /state\.activeSession\?\.branchName/);

    // #38 applyHostTheme removes stale CSS vars omitted by next theme
    const { applyHostTheme } = await import('../public/js/shell-bridge.js');
    const origDoc = globalThis.document;
    const origLs = globalThis.localStorage;
    const removed = [];
    const setProps = new Map();
    globalThis.localStorage = { setItem: () => {} };
    globalThis.document = {
      documentElement: {
        dataset: { theme: 'dark' },
        setAttribute: () => {},
        style: {
          setProperty: (k, v) => setProps.set(k, v),
          removeProperty: (k) => removed.push(k),
        },
      },
    };
    try {
      applyHostTheme({ scheme: 'dark', bg: '#111111' });
      assert.equal(setProps.get('--bg'), '#111111');
      assert.ok(removed.includes('--accent'), 'omitted --accent must be removed on theme change');
    } finally {
      globalThis.document = origDoc;
      globalThis.localStorage = origLs;
    }

    // #41 __disposeParamsClose runs before if (!lab) return
    const disposeIdx = labSrc.indexOf('__disposeParamsClose');
    const noLabIdx = labSrc.indexOf('if (!lab) {');
    assert.ok(disposeIdx > 0 && disposeIdx < noLabIdx, '__disposeParamsClose must run before if (!lab) return');

    // #42a-#42d & #42f CSS invariants
    assert.match(shellCss, /\.q-resize-handle\.is-right\s*\{[^}]*right:\s*0;/);
    assert.match(shellCss, /\.q-resize-handle\.is-left\s*\{[^}]*left:\s*0;/);
    assert.ok(!shellCss.includes('--shadow-lg'), 'calm-shell.css must not reference undefined --shadow-lg');
    assert.match(viewsCss, /\.q-board-col-head\s*\{[^}]*border-top:\s*3px\s+solid/);
    assert.match(canvasV3Css, /\.q-board-scroll\s*\{/);
    assert.match(canvasV3Css, /@media \(max-width: 980px\)/);

    // Wave F (#5, #6): escape repoPath in rail title and keep .q-global-menu-pop for header runs popover
    const railSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/projects-rail.js'), 'utf8');
    assert.match(railSrc, /esc\(proj\.repoPath\)/);
    assert.match(shellCss, /\.q-global-menu-wrap\s*\{/);
    assert.match(shellCss, /\.q-global-menu-pop\s*\{[^}]*position:\s*absolute;/s);
    assert.match(shellCss, /\.q-global-menu-pop\[hidden\]\s*\{/);
  });

  it('Wave H (#26): resolves late shellBridge via getShellBridge in sse-sync and posts runsChanged', () => {
    let lateBridge = null;
    const postedRuns = [];
    const state = { activeRuns: [], activeSessionId: 'lab-1', activeTab: 'sessions' };
    const ui = { sse: null, lastSseEventAt: 0 };

    const listeners = {};
    const prevEventSource = globalThis.EventSource;
    globalThis.EventSource = class MockEventSource {
      addEventListener(type, fn) {
        listeners[type] = fn;
      }
      close() {}
    };
    try {
      const connectSse = createSseSync({
        state,
        ui,
        getLabContainer: () => null,
        getShellBridge: () => lateBridge,
      });
      connectSse();
      lateBridge = {
        postRunsChanged: (runs) => postedRuns.push(runs),
      };
      listeners.lab_progress({
        data: JSON.stringify({ labId: 'lab-1', running: true, step: 2 }),
      });
      assert.equal(postedRuns.length, 1);
      assert.equal(postedRuns[0][0].labId, 'lab-1');

      applySseEvent(
        { state, ui, callbacks: { getShellBridge: () => lateBridge } },
        'init',
        { activeRuns: [{ labId: 'lab-2', running: true }] }
      );
      assert.equal(postedRuns.length, 2);
      assert.equal(postedRuns[1][0].labId, 'lab-2');
    } finally {
      if (prevEventSource === undefined) delete globalThis.EventSource;
      else globalThis.EventSource = prevEventSource;
    }
  });

  it('Wave H (#30, #33, #36, #37): incremental lab_feed, api timeout error, DOM confirms in file-viewer, scoped keydown & app.js < 1200 lines', async () => {
    // #30: lab_feed calls __refreshLabChatWindow without falling back to renderCanvasTab
    let refreshCalls = 0;
    let fallbackRenderCalls = 0;
    const mockStageEl = {
      __refreshLabChatWindow: () => {
        refreshCalls += 1;
        return true;
      },
    };
    const sseState = {
      activeSessionId: 'lab-30',
      activeSession: { id: 'lab-30', feed: [] },
      activeTab: 'sessions',
      activeRuns: [],
    };
    applySseEvent(
      {
        state: sseState,
        ui: {},
        labContainerEl: mockStageEl,
        callbacks: { renderCanvasTab: () => { fallbackRenderCalls += 1; } },
      },
      'lab_feed',
      { labId: 'lab-30', entry: { kind: 'thought', text: 'hello' } }
    );
    assert.equal(refreshCalls, 1);
    assert.equal(fallbackRenderCalls, 0);

    // #33: api.js marks timeout aborts with isTimeout = true so callers distinguish timeout from abortKey cancel
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (_url, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    try {
      const { api } = await import('../public/js/api.js');
      await assert.rejects(
        () => api.getHealth(),
        (err) => err?.name === 'TimeoutError' && err?.isTimeout === true
      );
      const apiSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/api.js'), 'utf8');
      assert.match(apiSrc, /tErr\.isTimeout\s*=\s*true/);
    } finally {
      globalThis.fetch = prevFetch;
    }

    // #36 & #37 & <1200 lines guard
    const fvSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/file-viewer.js'), 'utf8');
    assert.equal(/\bwindow\.confirm\s*\(/.test(fvSrc), false, 'file-viewer.js must not use native window.confirm');
    assert.match(fvSrc, /function askInlineConfirm\b/);

    const labSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/lab.js'), 'utf8');
    assert.match(labSrc, /q-modal-open/);
    assert.match(labSrc, /button, summary, a/);

    const appLines = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8').split('\n').length;
    assert.ok(appLines < 1200, `quorum/public/app.js must remain < 1200 lines (got ${appLines})`);
  });

  it('Wave H (#38-#42): sanitized rail accent, zero dev reviewCount badge, roleId fallback, responsive & CSS completeness', () => {
    const proj = { id: 'p-39', repoPath: '/tmp/p39', name: 'P39' };
    const info = getProjectBadgeInfo(proj, [], [
      { id: 's-res', projectId: 'p-39', runType: 'research', status: 'concluded' },
    ]);
    assert.equal(info.sessionsCount, 1);
    assert.equal(info.reviewCount, 0);

    // #38: projects-rail sanitizes selectedProj.accent
    const railSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/projects-rail.js'), 'utf8');
    assert.match(railSrc, /const safeAccent = sanitizeSafeAccent\(selectedProj\.accent\)/);

    // #42: team.js includes data-role-id fallback matching
    const teamSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/team.js'), 'utf8');
    assert.match(teamSrc, /data-role-id=/);
    assert.match(teamSrc, /m\.employeeId === eid \|\| \(rid && m\.roleId === rid\)/);

    // #40 & #41: CSS responsive and missing classes
    const canvasV3Css = fs.readFileSync(path.join(ROOT_DIR, 'public/css/canvas-v3.css'), 'utf8');
    const viewsCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/calm-views.css'), 'utf8');
    const shellCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/calm-shell.css'), 'utf8');
    const baseCss = fs.readFileSync(path.join(ROOT_DIR, 'public/css/base.css'), 'utf8');

    assert.match(canvasV3Css, /\.q-strikes\s*\{/);
    assert.equal(/\.q-strike-dots\s*\{/.test(canvasV3Css), false, 'typo class .q-strike-dots must be replaced by .q-strikes');
    assert.match(canvasV3Css, /\.q-lab-sum-kpis\s*\{/);
    assert.match(canvasV3Css, /\.q-lab-stepper > span\.is-done\s*\{/);
    assert.match(canvasV3Css, /grid-template-rows:\s*minmax\(280px,\s*1fr\)\s*minmax\(240px,\s*42vh\)/);
    assert.match(canvasV3Css, /\.q-workspace-v3\.is-rail-collapsed\s+\.q-projects-rail\s+\.q-pr-sessions-pane/);
    assert.match(viewsCss, /\.q-metric-pill\s*\{/);
    assert.match(shellCss, /\.q-session-item-top\s*\{[^}]*display:\s*flex;/s);
    assert.match(baseCss, /\.q-ext-link\s*\{/);
  });

  it('Wave I Part 2 (#59-#62): live activeRuns override, markdown entity boundary, and app.js < 1200 lines', () => {
    const staleProj = { id: 'p-stale', repoPath: '/tmp/p-stale', runningSessionsCount: 2 };
    assert.equal(
      getProjectBadgeInfo(staleProj, [], []).runningCount,
      0,
      'live empty activeRuns must drop stale runningCount to 0'
    );
    assert.equal(
      getProjectBadgeInfo(staleProj, null, []).runningCount,
      2,
      'non-array activeRuns should fall back to runningSessionsCount'
    );

    const html = formatMarkdown('Check "https://example.com/a?x=1&y=2" and <https://example.org>');
    assert.match(html, /href="https:\/\/example\.com\/a\?x=1&amp;y=2"/);
    assert.equal(/href="[^"]*&quot;/.test(html), false, 'URL auto-linker must not swallow &quot;');
    assert.match(html, /href="https:\/\/example\.org"/);
    assert.equal(/href="[^"]*&gt;/.test(html), false, 'URL auto-linker must not swallow &gt;');

    const appLines = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8').split('\n').length;
    assert.ok(appLines < 1200, `quorum/public/app.js must remain < 1200 lines (got ${appLines})`);
  });
});
