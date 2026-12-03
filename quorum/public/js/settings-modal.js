import { esc } from './utils.js';

function formatBackupDate(iso) {
  if (!iso) return 'без даты';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function createSettingsModalController({
  $,
  state,
  store,
  api,
  runAction,
  showToast,
  setModalHidden,
  getActiveProject,
  refreshState,
  openOrgModal,
  openConfirmModal,
  renderDeptCheckboxesHtml,
} = {}) {
  let activeSettingsTab = 'project';
  let worktreesReqSeq = 0;

  function switchSettingsTab(tab) {
    const allowed = ['project', 'depts', 'worktrees', 'global', 'backups'];
    activeSettingsTab = allowed.includes(tab) ? tab : 'project';
    document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
      const isAct = btn.getAttribute('data-settings-tab') === activeSettingsTab;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    for (const key of allowed) {
      const pane = $(`#q-settings-pane-${key}`);
      if (pane) pane.hidden = key !== activeSettingsTab;
    }
    const saveBtn = $('#q-save-settings-btn');
    if (saveBtn) {
      saveBtn.hidden = activeSettingsTab !== 'project' && activeSettingsTab !== 'depts';
    }
  }

  function renderWorkspaceRoots() {
    const box = $('#q-ws-roots-list');
    if (!box) return;
    const roots = Array.isArray(state.workspaceRoots) ? state.workspaceRoots : [];
    box.innerHTML = roots.length
      ? roots
          .map(
            (r) => `
            <div class="q-set-list-row">
              <div class="q-set-list-main">
                <span class="q-ws-root-tag">${esc(r.icon || '📁')} ${esc(r.tag || 'Папка')}</span>
                <code class="q-set-code" title="${esc(r.path)}">${esc(r.path)}</code>
              </div>
              <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-del-root="${esc(r.id)}" title="Удалить рабочую папку">🗑️ Убрать</button>
            </div>`
          )
          .join('')
      : '<div class="q-empty" style="padding:12px;">Рабочие папки ещё не добавлены.</div>';

    box.querySelectorAll('[data-del-root]').forEach((btn) => {
      btn.addEventListener('click', () =>
        runAction(async () => {
          const rid = btn.getAttribute('data-del-root');
          const next = (state.workspaceRoots || []).filter((r) => r.id !== rid);
          const res = await api.saveWorkspaceRoots(next);
          state.workspaceRoots = res?.workspaceRoots || next;
          renderWorkspaceRoots();
          showToast('Рабочая папка удалена');
        })
      );
    });
  }

  async function loadWorktrees(proj) {
    const box = $('#q-worktrees-box');
    if (!box) return;
    if (!proj?.id) {
      box.innerHTML = '<div class="q-empty">Проект не выбран</div>';
      return;
    }
    const reqSeq = ++worktreesReqSeq;
    const reqId = proj.id;
    box.innerHTML = '<div class="q-muted-sm">Сканирование git worktree…</div>';
    try {
      const res = await api.listWorktrees(proj.id);
      if (reqSeq !== worktreesReqSeq || getActiveProject()?.id !== reqId) return;
      const wts = Array.isArray(res?.worktrees) ? res.worktrees : [];
      if (!wts.length) {
        box.innerHTML = `<div class="q-empty" style="padding:14px;">${
          res?.warning ? esc(res.warning) : 'Для этого проекта активных worktree не найдено.'
        }</div>`;
        return;
      }
      box.innerHTML = wts
        .map((w) => {
          const isLabsSandbox = String(w.path || '').includes('/_labs/');
          const canPrune = Boolean(w.isManaged && !w.isMain && !isLabsSandbox);
          const badge = w.isMain
            ? '<span class="q-session-badge">Основная</span>'
            : isLabsSandbox
              ? '<span class="q-session-badge">Песочница</span>'
              : w.isManaged
                ? '<span class="q-session-badge st-promising">Quorum</span>'
                : '<span class="q-session-badge">Внешняя</span>';
          return `
            <div class="q-set-list-row">
              <div class="q-set-list-main">
                <div class="q-set-list-top">
                  <strong>🌿 ${esc(w.branch || 'detached HEAD')}</strong>
                  ${badge}
                </div>
                <code class="q-set-code" title="${esc(w.path)}">${esc(w.path || '')}</code>
              </div>
              ${
                canPrune
                  ? `<button type="button" class="q-btn q-btn-xs q-btn-danger" data-prune-wt="${esc(w.path)}" title="Удалить рабочий worktree проекта">🧹 Очистить</button>`
                  : ''
              }
            </div>`;
        })
        .join('');

      box.querySelectorAll('[data-prune-wt]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const wtPath = btn.getAttribute('data-prune-wt');
          if (!wtPath) return;
          openConfirmModal?.({
            title: '🧹 Очистка git worktree',
            targetLabel: wtPath,
            desc1: 'Удалить рабочий worktree этого проекта с диска?',
            desc2: 'Незакоммиченные изменения внутри этого worktree будут потеряны без возможности восстановления.',
            onConfirm: async () => {
              await api.pruneWorktree(proj.id, wtPath);
              showToast('Worktree очищен');
              await loadWorktrees(proj);
            },
          });
        });
      });
    } catch (err) {
      if (reqSeq !== worktreesReqSeq || getActiveProject()?.id !== reqId) return;
      box.innerHTML = `<div class="q-muted-sm">Не удалось загрузить worktree: ${esc(err?.message || err)}</div>`;
    }
  }

  let backupsReqSeq = 0;

  async function loadBackups() {
    const box = $('#q-backups-box');
    if (!box) return;
    const reqSeq = ++backupsReqSeq;
    box.innerHTML = '<div class="q-muted-sm">Загрузка списка снапшотов…</div>';
    try {
      const res = await api.listBackups();
      if (reqSeq !== backupsReqSeq) return;
      const bks = Array.isArray(res?.backups) ? res.backups : [];
      if (!bks.length) {
        box.innerHTML = '<div class="q-empty" style="padding:14px;">Снапшотов состояния пока нет. Создайте первый бэкап вручную.</div>';
        return;
      }
      box.innerHTML = bks
        .slice(0, 12)
        .map((b) => {
          const bid = typeof b === 'string' ? b : b.id || b.name || '';
          const label = typeof b === 'object' && b.label ? b.label : 'snapshot';
          const when = typeof b === 'object' ? formatBackupDate(b.createdAt) : '';
          const filesCnt = typeof b === 'object' && Array.isArray(b.files) ? b.files.length : 0;
          return `
            <div class="q-set-list-row">
              <div class="q-set-list-main">
                <div class="q-set-list-top">
                  <strong>💾 ${esc(bid)}</strong>
                  <span class="q-session-badge">${esc(label)}</span>
                </div>
                <div class="q-muted-sm">${esc(when)}${filesCnt ? ` · файлов: ${filesCnt}` : ''}</div>
              </div>
              <button type="button" class="q-btn q-btn-xs" data-restore-backup="${esc(bid)}" title="Восстановить состояние из этого снапшота">↩️ Восстановить</button>
            </div>`;
        })
        .join('');

      box.querySelectorAll('[data-restore-backup]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const bid = btn.getAttribute('data-restore-backup');
          if (!bid) return;
          openConfirmModal?.({
            title: '↩️ Восстановление из бэкапа',
            targetLabel: bid,
            desc1: 'Восстановить проекты, отделы и сессии из выбранного снапшота?',
            desc2: 'Текущее несохранённое состояние будет заменено данными из снапшота (запуски ИИ должны быть остановлены).',
            onConfirm: async () => {
              await api.restoreBackup(bid);
              setModalHidden('#q-settings-modal', true);
              showToast(`Состояние восстановлено (${bid})`);
            },
          });
        });
      });
    } catch (err) {
      box.innerHTML = `<div class="q-muted-sm">Ошибка загрузки бэкапов: ${esc(err?.message || err)}</div>`;
    }
  }

  function renderModelsSummary() {
    const el = $('#q-settings-models-info');
    if (!el) return;
    el.innerHTML = `
      <div class="q-set-model-pill">
        <span class="q-muted-sm">Руководитель по умолчанию</span>
        <code>${esc(state.chairmanModel || 'не задана')}</code>
      </div>
      <div class="q-set-model-pill">
        <span class="q-muted-sm">Команда по умолчанию</span>
        <code>${esc(state.teamModel || 'не задана')}</code>
      </div>
    `;
  }

  async function open(initialTab = 'project') {
    const proj = getActiveProject();
    const badge = $('#q-settings-proj-badge');
    if (badge) {
      badge.textContent = proj ? proj.name : 'Проект не выбран';
      badge.hidden = !proj;
    }
    const footPath = $('#q-settings-proj-path');
    if (footPath) {
      footPath.textContent = proj?.repoPath || '';
      footPath.title = proj?.repoPath || '';
    }

    const deptsHost = $('#q-settings-proj-depts');
    if (deptsHost) {
      deptsHost.innerHTML = renderDeptCheckboxesHtml(new Set(proj?.departmentIds || []));
      deptsHost.querySelectorAll('.q-dept-chk input').forEach((inp) => {
        inp.closest('.q-dept-chk')?.classList.toggle('is-on', inp.checked);
        inp.addEventListener('change', () => {
          inp.closest('.q-dept-chk')?.classList.toggle('is-on', inp.checked);
        });
      });
    }

    const defDeptSel = $('#q-project-dept-select');
    if (defDeptSel) {
      const selectedDef = proj?.defaultDepartmentId || state.defaultDepartmentId || '';
      defDeptSel.innerHTML = (state.departments || [])
        .map((d) => `<option value="${esc(d.id)}"${d.id === selectedDef ? ' selected' : ''}>${esc(d.icon || '🏢')} ${esc(d.name)}</option>`)
        .join('');
    }

    if ($('#q-branch-input')) $('#q-branch-input').value = proj?.branchName || '';
    if ($('#q-settings-tech-toggle')) $('#q-settings-tech-toggle').checked = Boolean(state.techDetails);

    renderModelsSummary();
    renderWorkspaceRoots();
    switchSettingsTab(initialTab);
    setModalHidden('#q-settings-modal', false);

    void loadWorktrees(proj);
    void loadBackups();
  }

  function bindEvents() {
    document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchSettingsTab(btn.getAttribute('data-settings-tab')));
    });

    $('#q-settings-tech-toggle')?.addEventListener('change', (ev) => {
      const enabled = Boolean(ev.target?.checked);
      store.setTechDetails(enabled);
      showToast(enabled ? 'Технические детали включены' : 'Технические детали скрыты');
    });

    $('#q-settings-open-org-btn')?.addEventListener('click', () => {
      setModalHidden('#q-settings-modal', true);
      openOrgModal?.();
    });
    $('#q-settings-models-org-btn')?.addEventListener('click', () => {
      setModalHidden('#q-settings-modal', true);
      openOrgModal?.();
    });

    $('#q-settings-refresh-wt-btn')?.addEventListener('click', () => {
      void loadWorktrees(getActiveProject());
    });

    $('#q-settings-create-backup-btn')?.addEventListener('click', () =>
      runAction(async () => {
        await api.createBackup('manual');
        await loadBackups();
      }, '💾 Снапшот создан')
    );

    $('#q-save-settings-btn')?.addEventListener('click', () => {
      const proj = getActiveProject();
      if (!proj) return;
      const deptIds = Array.from(document.querySelectorAll('#q-settings-proj-depts input:checked')).map((el) => el.value);
      runAction(async () => {
        await api.updateProject(proj.id, {
          departmentIds: deptIds,
          defaultDepartmentId: $('#q-project-dept-select')?.value || null,
          branchName: $('#q-branch-input')?.value.trim() || '',
        });
        setModalHidden('#q-settings-modal', true);
        await refreshState();
      }, 'Настройки проекта сохранены');
    });

    $('#q-ws-root-add-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const tag = $('#q-ws-root-tag')?.value.trim() || '';
      const rootPath = $('#q-ws-root-path')?.value.trim() || '';
      if (!tag || !rootPath) return;
      runAction(async () => {
        const next = [
          ...(state.workspaceRoots || []),
          {
            id: `root-${Date.now()}`,
            icon: $('#q-ws-root-icon')?.value.trim() || '💼',
            tag,
            path: rootPath,
          },
        ];
        state.workspaceRoots = (await api.saveWorkspaceRoots(next)).workspaceRoots || next;
        if ($('#q-ws-root-tag')) $('#q-ws-root-tag').value = '';
        if ($('#q-ws-root-path')) $('#q-ws-root-path').value = '';
        renderWorkspaceRoots();
        showToast('Рабочая папка добавлена');
      });
    });
  }

  return { open, bindEvents, switchSettingsTab };
}
