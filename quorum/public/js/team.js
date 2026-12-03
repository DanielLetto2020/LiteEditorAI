import { captureFormDraft, esc, restoreFormDraft } from './utils.js';

function renderStrikeDots(strikes = 0, maxStrikes = 3) {
  const s = Math.max(0, Math.min(maxStrikes, Number(strikes) || 0));
  const dots = [];
  for (let i = 0; i < maxStrikes; i++) {
    dots.push(`<span class="q-strike-dot${i < s ? ' is-hit' : ''}"></span>`);
  }
  return `<span class="q-strikes" title="Страйки: ${s} из ${maxStrikes}">${dots.join('')} <span>${s}/${maxStrikes}</span></span>`;
}

const DEFAULT_PROVIDER_LIST = [
  { id: 'antigravity', label: 'Antigravity', icon: '🏛️', available: true, defaultModel: 'gemini-4-hydrogen-high', models: [] },
  { id: 'codex', label: 'OpenAI Codex', icon: '⚡', available: true, defaultModel: 'gpt-6-astra', models: [] },
  { id: 'claude', label: 'Claude Code', icon: '🟠', available: true, defaultModel: 'sonnet', models: [] },
];

function getProviderList(providersCatalog) {
  return Array.isArray(providersCatalog?.providers) && providersCatalog.providers.length
    ? providersCatalog.providers
    : DEFAULT_PROVIDER_LIST;
}

function formatEmpProviderModelLabel(emp, providersCatalog) {
  const provId = String(emp?.provider || '').trim().toLowerCase();
  const modelId = String(emp?.model || '').trim();
  if (!provId && !modelId) return 'По умолчанию (Antigravity)';
  const p = getProviderList(providersCatalog).find((x) => x.id === (provId || 'antigravity'));
  const pText = p ? `${p.icon} ${p.label}` : provId || 'Antigravity';
  return modelId ? `${pText} · ${modelId}` : pText;
}

function renderProviderModelPicker({
  scopeAttr = '',
  provider = '',
  model = '',
  providersCatalog = null,
  label = 'Подписка и модель ИИ',
} = {}) {
  const providers = getProviderList(providersCatalog);
  const curProv = String(provider || '').trim().toLowerCase();
  const lookupProv = curProv || 'antigravity';
  const curModel = String(model || '').trim();
  const pObj = providers.find((x) => x.id === lookupProv) || providers[0];
  const models = Array.isArray(pObj?.models) ? pObj.models : [];

  const provOptions = [
    `<option value=""${!curProv ? ' selected' : ''}>🌐 По умолчанию (общая Antigravity)</option>`,
    ...providers.map(
      (p) =>
        `<option value="${esc(p.id)}"${curProv === p.id ? ' selected' : ''}>${esc(p.icon)} ${esc(p.label)}${
          p.available === false ? ' (CLI не найден)' : ''
        }</option>`
    ),
  ].join('');

  const modelOptionsHtml = models
    .map(
      (m) => `
      <button type="button" class="q-model-opt${m.id === curModel ? ' active' : ''}" data-pick-model="${esc(m.id)}" data-pick-label="${esc(m.label || m.id)}">
        <span class="q-model-opt-lbl">${esc(m.label || m.id)}</span>
        <code class="q-model-opt-id">${esc(m.id)}</code>
      </button>`
    )
    .join('');

  return `
    <div class="q-model-picker" ${scopeAttr}>
      <div class="q-model-picker-head">${esc(label)}</div>
      <div class="q-model-picker-grid">
        <select class="q-pm-provider" aria-label="Подписка ИИ">${provOptions}</select>
        <div class="q-pm-combo">
          <div class="q-pm-input-row">
            <input type="text" class="q-pm-model" value="${esc(curModel)}" placeholder="Поиск модели (${esc(pObj?.defaultModel || 'по умолчанию')})..." autocomplete="off" />
            <button type="button" class="q-btn q-btn-xs q-btn-ghost q-pm-clear" title="Сбросить на модель по умолчанию">✕</button>
          </div>
          <div class="q-model-dropdown" hidden>
            ${modelOptionsHtml || '<div class="q-muted-sm" style="padding:6px 8px;">Введите ID модели вручную или оставьте пустым</div>'}
          </div>
        </div>
      </div>
    </div>
  `;
}

function wireProviderModelPickers(rootEl, providersCatalog) {
  const providers = getProviderList(providersCatalog);
  const byId = new Map(providers.map((p) => [p.id, p]));

  rootEl.querySelectorAll('.q-model-picker').forEach((picker) => {
    const provSel = picker.querySelector('.q-pm-provider');
    const modelInput = picker.querySelector('.q-pm-model');
    const clearBtn = picker.querySelector('.q-pm-clear');
    const dropdown = picker.querySelector('.q-model-dropdown');
    if (!provSel || !modelInput || !dropdown) return;

    const rebuildDropdown = (queryText = '', open = false) => {
      const pid = String(provSel.value || '').trim().toLowerCase() || 'antigravity';
      const pObj = byId.get(pid) || providers[0];
      const allModels = Array.isArray(pObj?.models) ? pObj.models : [];
      const q = String(queryText || '').trim().toLowerCase();
      const filtered = q
        ? allModels.filter(
            (m) =>
              String(m.id || '').toLowerCase().includes(q) ||
              String(m.label || '').toLowerCase().includes(q) ||
              String(m.family || '').toLowerCase().includes(q)
          )
        : allModels;
      const curVal = modelInput.value.trim();
      modelInput.placeholder = `Поиск модели (${pObj?.defaultModel || 'по умолчанию'})...`;
      dropdown.innerHTML = filtered.length
        ? filtered
            .slice(0, 40)
            .map(
              (m) => `
              <button type="button" class="q-model-opt${m.id === curVal ? ' active' : ''}" data-pick-model="${esc(m.id)}" data-pick-label="${esc(m.label || m.id)}">
                <span class="q-model-opt-lbl">${esc(m.label || m.id)}</span>
                <code class="q-model-opt-id">${esc(m.id)}</code>
              </button>`
            )
            .join('')
        : `<div class="q-muted-sm" style="padding:6px 8px;">Совпадений нет — можно ввести любой ID вручную</div>`;
      dropdown.querySelectorAll('[data-pick-model]').forEach((btn) => {
        btn.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          modelInput.value = btn.getAttribute('data-pick-model') || '';
          dropdown.hidden = true;
        });
      });
      if (open) dropdown.hidden = false;
    };

    provSel.addEventListener('change', () => {
      modelInput.value = '';
      rebuildDropdown('', true);
    });
    modelInput.addEventListener('focus', () => rebuildDropdown(modelInput.value, true));
    modelInput.addEventListener('input', () => rebuildDropdown(modelInput.value, true));
    modelInput.addEventListener('blur', () => {
      setTimeout(() => {
        if (dropdown.isConnected) dropdown.hidden = true;
      }, 140);
    });
    clearBtn?.addEventListener('click', () => {
      modelInput.value = '';
      rebuildDropdown('', false);
    });
    rebuildDropdown(modelInput.value, false);
  });
}

function renderEmployeeTile(
  emp,
  { maxStrikes = 3, isBackup = false, isChairman = false, editingDnaId = null, providersCatalog = null } = {}
) {
  const rating = Math.max(0, Math.min(100, Number(emp.rating ?? 75)));
  const ratingClass = rating >= 80 ? 'is-high' : rating >= 60 ? 'is-mid' : 'is-low';
  const isEnabled = isChairman || emp.enabled !== false;
  const statusTag =
    emp.status === 'temp'
      ? '<span class="q-emp-tag is-temp">временный</span>'
      : isBackup
        ? '<span class="q-emp-tag is-backup">дублёр</span>'
        : !isEnabled
          ? '<span class="q-emp-tag is-disabled">выключен</span>'
          : emp.isCustom
            ? '<span class="q-emp-tag is-custom">нанят в штат</span>'
            : '<span class="q-emp-tag">основной</span>';

  const lessonsHtml =
    Array.isArray(emp.lessonsLearned) && emp.lessonsLearned.length
      ? `<div class="q-emp-lessons">🧠 Учтено ошибок: ${esc(emp.lessonsLearned[emp.lessonsLearned.length - 1])}</div>`
      : '';

  const providerModelLabel = formatEmpProviderModelLabel(emp, providersCatalog);
  const isEditingDna = editingDnaId === emp.id;
  const dnaEditorHtml = isEditingDna
    ? `
      <form class="q-dna-form" data-dna-form="${esc(emp.id)}">
        <label class="q-field">
          <span>Специализация</span>
          <input type="text" class="q-dna-spec" value="${esc(emp.specialty || '')}" />
        </label>
        ${renderProviderModelPicker({
          scopeAttr: `data-dna-picker="${esc(emp.id)}"`,
          provider: emp.provider || '',
          model: emp.model || '',
          providersCatalog,
          label: 'Персональная подписка и модель (с поиском)',
        })}
        <label class="q-field">
          <span>Системная ДНК-инструкция</span>
          <textarea class="q-dna-prompt" rows="3">${esc(emp.dnaPrompt || '')}</textarea>
        </label>
        ${
          Array.isArray(emp.lessonsLearned) && emp.lessonsLearned.length
            ? `<div class="q-muted-sm">Ошибки в памяти (${emp.lessonsLearned.length}): ${emp.lessonsLearned.map((l) => esc(l)).join(' · ')}</div>
               <label class="q-check"><input type="checkbox" class="q-dna-clear-lessons" /> <span>Сбросить историю ошибок</span></label>`
            : ''
        }
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-dna-cancel="${esc(emp.id)}">Отмена</button>
          <button type="submit" class="q-btn q-btn-xs q-btn-primary">💾 Сохранить ДНК</button>
        </div>
      </form>
    `
    : '';

  return `
    <div class="q-emp-slot${isBackup ? ' is-backup-slot' : ''}${!isBackup && !isEnabled ? ' is-disabled' : ''}">
      <div class="q-emp-slot-head">
        <div class="q-emp-title">
          <span class="q-emp-avatar">${esc(emp.avatar || '🧩')}</span>
          <div>
            <div class="q-emp-name">${esc(emp.name)} ${statusTag}</div>
            <div class="q-emp-sub">
              <span class="q-tech-only"><code>${esc(emp.alias)}</code> · </span>
              <span>Поколение ${Number(emp.generation || 1)}</span>
              ${emp.runs ? `<span>· участий ${emp.runs}</span>` : ''}
              ${emp.duelsWon || emp.duelsLost ? `<span class="q-tech-only">· проверки ${emp.duelsWon || 0}/${(emp.duelsWon || 0) + (emp.duelsLost || 0)}</span>` : ''}
            </div>
          </div>
        </div>
        <div class="q-emp-actions">
          ${!isBackup && !isChairman ? `<button type="button" class="q-btn q-btn-xs ${isEnabled ? 'q-btn-enabled' : 'q-btn-disabled'}" data-toggle-enabled="${esc(emp.id)}" data-next-enabled="${isEnabled ? '0' : '1'}" title="${isEnabled ? 'Временно отключить специалиста' : 'Включить в работу'}">${isEnabled ? '🟢 Вкл' : '⚪ Выкл'}</button>` : ''}
          <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-toggle-dna="${esc(emp.id)}" title="Посмотреть или изменить правила работы специалиста">📝 Правила</button>
          ${!isChairman ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost" data-retire-emp="${esc(emp.id)}" title="Уволить сотрудника (перенести в архив)">Уволить</button>` : ''}
        </div>
      </div>

      <div class="q-emp-metrics">
        <div class="q-rating-wrap">
          <span class="q-rating-val ${ratingClass}">${rating}/100</span>
          <div class="q-rating-bar"><div class="q-rating-fill ${ratingClass}" style="width:${rating}%"></div></div>
        </div>
        ${isChairman ? '<span class="q-emp-tag">Руководитель</span>' : renderStrikeDots(emp.strikes, maxStrikes)}
      </div>
      ${emp.specialty ? `<div class="q-emp-spec">${esc(emp.specialty)}</div>` : ''}
      <div class="q-emp-model-badge">🤖 ${esc(providerModelLabel)}</div>
      ${lessonsHtml}
      ${dnaEditorHtml}
    </div>
  `;
}

export function renderTeamView(
  container,
  {
    talent,
    departments = [],
    defaultDepartmentId = '',
    departmentTemplates = [],
    teamSubTab = 'departments',
    selectedDepartmentId = '',
    editingModelEmpId = null,
    providersCatalog = null,
    hireFormOpen = false,
    editingDnaId = null,
    tabsContainer = null,
    onSelectTeamSubTab,
    onToggleEditModel,
    onSelectDepartment,
    onCreateDepartment,
    onUpdateDepartment,
    onCloneDepartment,
    onDeleteDepartment,
    onHireDeptMember,
    onToggleHireForm,
    onToggleDna,
    onUpdateDna,
    onUpdateSettings,
    onApplyPreset,
    onExportTalent,
    onImportTalent,
    onImportError,
    onHireManual,
    onDecideProposal,
    onFinalizeTemp,
    onRetireEmployee,
    onToggleEnabled,
  }
) {
  if (!container) return;
  if (!talent) {
    container.innerHTML = '<div class="q-empty">Загрузка штата и рейтингов...</div>';
    return;
  }

  const draftSelectors = [
    '#q-hire-name',
    '#q-hire-alias',
    '#q-hire-avatar',
    '#q-hire-spec',
    '#q-hire-temp',
    '#q-dept-new-name',
  ];
  const prevDraftDeptId = container.dataset?.draftDeptId || '';
  const prevDraftDnaId = container.dataset?.draftDnaId || '';
  const deptListEarly = Array.isArray(departments) ? departments : [];
  const nextSelDept =
    deptListEarly.find((d) => d.id === selectedDepartmentId) ||
    deptListEarly.find((d) => d.id === defaultDepartmentId) ||
    deptListEarly[0] ||
    null;
  if (nextSelDept?.id && nextSelDept.id === prevDraftDeptId) {
    draftSelectors.push('#q-dept-edit-name', '#q-dept-edit-mission', '#q-dept-edit-directive', '#q-dept-clone-name');
  }
  if (editingDnaId && String(editingDnaId) === prevDraftDnaId) {
    draftSelectors.push('.q-dna-spec', '.q-dna-prompt', '.q-dna-clear-lessons');
  }
  const draft = captureFormDraft(container, draftSelectors);
  const prevScrollTop = container.scrollTop || 0;
  const prevDeptListScroll = container.querySelector('.q-dept-list')?.scrollTop || 0;
  const prevDeptEditorScroll = container.querySelector('.q-dept-editor-col')?.scrollTop || 0;
  const prevOpenDetails = new Set();
  container.querySelectorAll('details[data-team-details][open]').forEach((d) => {
    const key = d.getAttribute('data-team-details');
    if (key) prevOpenDetails.add(key);
  });

  const settings = talent.settings || {};
  const maxStrikes = talent.maxStrikes || 3;
  const active = talent.activeEmployees || [];
  const backups = talent.backups || [];
  const retired = talent.retired || [];
  const proposals = talent.pendingProposals || [];
  const reviews = talent.pendingReviews || [];
  const history = talent.history || [];

  const groupsMap = new Map();
  for (const emp of active) {
    const key = `${emp.roleId || 'role'}::${emp.id}`;
    groupsMap.set(key, { roleId: emp.roleId, primary: emp, backup: null });
  }
  for (const b of backups) {
    const targetKey = b.forEmployeeId
      ? `${b.roleId || 'role'}::${b.forEmployeeId}`
      : Array.from(groupsMap.entries()).find(([, grp]) => grp.roleId === b.roleId && !grp.backup)?.[0] ||
        `${b.roleId || 'role'}::backup-${b.id}`;
    if (!groupsMap.has(targetKey)) {
      groupsMap.set(targetKey, { roleId: b.roleId, primary: null, backup: b });
    } else {
      groupsMap.get(targetKey).backup = b;
    }
  }

  const proposalsHtml = proposals.length
    ? `
      <div class="q-team-alert-list">
        ${proposals
          .map(
            (p) => `
            <div class="q-proposal-card">
              <div>
                <strong>🙋 Предложение найма от Тимлида Neon: ${esc(p.avatar)} ${esc(p.name)} (<code>${esc(p.alias)}</code>)</strong>
                <div class="q-muted-sm">${esc(p.reason || p.specialty)}</div>
              </div>
              <div class="q-proposal-actions">
                <button type="button" class="q-btn q-btn-xs q-btn-approve" data-decide-proposal="${esc(p.id)}" data-decision="approve">✅ Нанять</button>
                <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-decide-proposal="${esc(p.id)}" data-decision="reject">⛔ Без него</button>
              </div>
            </div>
          `
          )
          .join('')}
      </div>
    `
    : '';

  const reviewsHtml = reviews.length
    ? `
      <div class="q-team-alert-list">
        ${reviews
          .map(
            (emp) => `
            <div class="q-proposal-card is-review">
              <div>
                <strong>⭐ Итог по временному специалисту: ${esc(emp.avatar)} ${esc(emp.name)} (<code>${esc(emp.alias)}</code>)</strong>
                <div class="q-muted-sm">Рейтинг: ${emp.rating}/100 · запусков: ${emp.runs || 0} · ${esc(emp.specialty || '')}</div>
              </div>
              <div class="q-proposal-actions">
                <button type="button" class="q-btn q-btn-xs q-btn-approve" data-finalize-emp="${esc(emp.id)}" data-action="keep">⭐ Оставить в штате</button>
                <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-finalize-emp="${esc(emp.id)}" data-action="dismiss">👋 Распустить</button>
              </div>
            </div>
          `
          )
          .join('')}
      </div>
    `
    : '';

  const hireFormHtml = hireFormOpen
    ? `
      <form class="q-hire-form" id="q-manual-hire-form">
        <div class="q-hire-grid">
          <label class="q-field">
            <span>Имя / роль специалиста</span>
            <input type="text" id="q-hire-name" placeholder="Например: Инженер производительности" required />
          </label>
          <label class="q-field">
            <span>@alias в чате</span>
            <input type="text" id="q-hire-alias" placeholder="@perf" />
          </label>
          <label class="q-field">
            <span>Иконка</span>
            <input type="text" id="q-hire-avatar" value="🧩" maxlength="4" />
          </label>
        </div>
        <label class="q-field">
          <span>Специализация и зона ответственности</span>
          <input type="text" id="q-hire-spec" placeholder="Профилирование Core Web Vitals, кэширование и оптимизация запросов" />
        </label>
        ${renderProviderModelPicker({
          scopeAttr: 'data-hire-picker="manual"',
          provider: '',
          model: '',
          providersCatalog,
          label: 'Подписка и модель ИИ (необязательно)',
        })}
        <div class="q-hire-foot">
          <label class="q-check">
            <input type="checkbox" id="q-hire-temp" />
            <span>Временный найм на текущую задачу (с оценкой в конце)</span>
          </label>
          <div style="display:flex;gap:8px;">
            <button type="button" class="q-btn q-btn-ghost q-btn-xs" id="q-hire-cancel-btn">Отмена</button>
            <button type="submit" class="q-btn q-btn-primary q-btn-xs">➕ Добавить с дублёром</button>
          </div>
        </div>
      </form>
    `
    : '';

  const groupsHtml = Array.from(groupsMap.values())
    .map(
      (g) => `
      <div class="q-role-pair">
        ${g.primary ? renderEmployeeTile(g.primary, { maxStrikes, isBackup: false, isChairman: g.primary.isChairman, editingDnaId, providersCatalog }) : ''}
        ${g.backup ? renderEmployeeTile(g.backup, { maxStrikes, isBackup: true, isChairman: false, editingDnaId, providersCatalog }) : ''}
      </div>
    `
    )
    .join('');

  const historyHtml = history.length
    ? `
      <details class="q-team-history" data-team-details="history">
        <summary>🕰️ Журнал эволюции и ротаций (${history.length}) · в архиве: ${retired.length}</summary>
        <div class="q-team-history-list">
          ${history
            .slice(0, 15)
            .map(
              (h) => `
              <div class="q-hist-row">
                <span class="q-hist-type">${esc(h.type)}</span>
                <span>${esc(h.promotedName || h.employeeName || h.retiredName || h.winnerName || h.roleId || '')}</span>
                <span class="q-muted-sm">${esc(h.reason || '')}</span>
              </div>
            `
            )
            .join('')}
        </div>
      </details>
    `
    : '';

  const presets = Array.isArray(talent.presets) && talent.presets.length
    ? talent.presets
    : [
        { id: 'default', label: 'Универсальная продуктовая' },
        { id: 'web-studio', label: 'Веб-студия (Дизайн + SEO/CWV)' },
        { id: 'backend', label: 'Бэкенд и Безопасность' },
        { id: 'audit', label: 'Жёсткий аудит и A/B дуэли' },
      ];

  const activeTab = ['departments', 'roster'].includes(teamSubTab) ? teamSubTab : 'departments';
  const deptList = Array.isArray(departments) ? departments : [];
  const selDept =
    deptList.find((d) => d.id === selectedDepartmentId) ||
    deptList.find((d) => d.id === defaultDepartmentId) ||
    deptList[0] ||
    null;
  const empById = new Map(active.map((e) => [e.id, e]));
  const empByRole = new Map(active.map((e) => [e.roleId, e]));

  const subtabsHtml = `
    <div class="q-team-subtabs" role="tablist">
      <button type="button" class="q-team-subtab${activeTab === 'departments' ? ' active' : ''}" data-team-subtab="departments">🏢 Отделы (${deptList.length})</button>
      <button type="button" class="q-team-subtab${activeTab === 'roster' ? ' active' : ''}" data-team-subtab="roster">👥 Все сотрудники (${active.length})</button>
    </div>
  `;

  let bodyHtml = '';
  if (activeTab === 'departments') {
    const renderDeptCard = (d) => {
      const enabledCnt = (d.members || []).filter((m) => m.enabled !== false).length;
      const isSel = selDept?.id === d.id;
      return `
        <button type="button" class="q-dept-card${isSel ? ' active' : ''}" data-select-dept="${esc(d.id)}">
          <div class="q-dept-card-top">
            <span>${esc(d.icon || '🏢')} ${esc(d.name)}${d.id === defaultDepartmentId ? ' ⭐' : ''}</span>
            <span class="q-muted-sm">${enabledCnt}/${(d.members || []).length}</span>
          </div>
          <div class="q-muted-sm">${esc((d.mission || 'Без описания миссии').slice(0, 90))}</div>
        </button>
      `;
    };
    const deptCardsHtml = deptList.map(renderDeptCard).join('');

    const tplOptions = (departmentTemplates || [])
      .map((t) => `<option value="${esc(t.id)}">${esc(t.icon || '🏢')} ${esc(t.name)}</option>`)
      .join('');

    let editorHtml = '<div class="q-empty">Создайте или выберите отдел слева.</div>';
    if (selDept) {
      const members = Array.isArray(selDept.members) ? selDept.members : [];
      const memberIdsInDept = new Set(members.map((m) => m.employeeId).filter(Boolean));
      const memberRolesInDept = new Set(members.map((m) => m.roleId).filter(Boolean));
      const availableToAdd = active.filter(
        (e) => !memberIdsInDept.has(e.id) && !(e.roleId && memberRolesInDept.has(e.roleId))
      );

      const membersRowsHtml = members
        .map((m, idx) => {
          const emp = (m.employeeId && empById.get(m.employeeId)) || (m.roleId && empByRole.get(m.roleId));
          if (!emp) return '';
          const isLead = emp.isChairman || emp.roleId === 'lead';
          const isEnabled = isLead || m.enabled !== false;
          const isModelOpen = editingModelEmpId === emp.id;
          const empModelLbl = formatEmpProviderModelLabel(emp, providersCatalog);
          const hasLocalDna = Boolean(String(m.localDnaOverride || '').trim());
          return `
            <div class="q-dept-member-row${!isEnabled ? ' is-disabled' : ''}" data-member-idx="${idx}">
              <div>
                <strong>${esc(emp.avatar || '🧩')} ${esc(emp.name)}</strong>
                <span class="q-muted-sm"><code>${esc(emp.alias)}</code></span>
                <div class="q-muted-sm">${esc((emp.specialty || '').slice(0, 80))}</div>
                <div class="q-dept-emp-model-line">🤖 ${esc(empModelLbl)}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
                <button type="button" class="q-btn q-btn-xs ${hasLocalDna ? 'q-btn-primary' : 'q-btn-ghost'}" data-dept-toggle-dna="${esc(emp.id)}" title="Локальная ДНК-инструкция для этого отдела">🧬 ДНК</button>
                <button type="button" class="q-btn q-btn-xs ${isModelOpen ? 'q-btn-primary' : 'q-btn-ghost'}" data-dept-emp-model="${esc(emp.id)}" title="Выбрать подписку (Antigravity / Codex / Claude) и модель">🤖 Модель</button>
                ${!isLead ? `<button type="button" class="q-btn q-btn-xs ${isEnabled ? 'q-btn-enabled' : 'q-btn-disabled'}" data-dept-toggle-emp="${esc(emp.id)}" data-role-id="${esc(m.roleId || emp.roleId || '')}" data-next-enabled="${isEnabled ? '0' : '1'}">${isEnabled ? '🟢 Вкл' : '⚪ Выкл'}</button>` : '<span class="q-emp-tag">Главный</span>'}
                ${!isLead ? `<button type="button" class="q-btn q-btn-xs q-btn-danger" data-dept-remove-emp="${esc(emp.id)}" data-role-id="${esc(m.roleId || emp.roleId || '')}" title="Убрать из состава этого отдела">✕</button>` : ''}
              </div>
              <div class="q-dept-dna-wrap" data-dept-dna-box="${esc(emp.id)}"${hasLocalDna ? '' : ' hidden'}>
                <input type="text" class="q-dept-dna-in" data-dept-member-dna="${esc(emp.id)}" data-role-id="${esc(m.roleId || emp.roleId || '')}" value="${esc(m.localDnaOverride || '')}" placeholder="Локальная ДНК-инструкция для этого отдела..." />
              </div>
              ${
                isModelOpen
                  ? `<div class="q-dept-emp-model-panel" data-dept-model-box="${esc(emp.id)}">
                      ${renderProviderModelPicker({
                        scopeAttr: `data-dept-picker="${esc(emp.id)}"`,
                        provider: emp.provider || '',
                        model: emp.model || '',
                        providersCatalog,
                        label: `Подписка и модель для «${emp.name}»`,
                      })}
                      <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:6px;">
                        <button type="button" class="q-btn q-btn-xs q-btn-ghost" data-dept-model-cancel="${esc(emp.id)}">Отмена</button>
                        <button type="button" class="q-btn q-btn-xs q-btn-primary" data-dept-model-save="${esc(emp.id)}">💾 Сохранить модель</button>
                      </div>
                    </div>`
                  : ''
              }
            </div>
          `;
        })
        .join('');

      editorHtml = `
        <div class="q-dept-editor">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="q-muted-sm" style="font-weight:600;">${esc(selDept.icon || '🏢')} Настройки выбранного отдела</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${selDept.id !== defaultDepartmentId ? `<button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-dept-set-default-btn">⭐ По умолчанию</button>` : '<span class="q-emp-tag">Отдел по умолчанию</span>'}
              ${deptList.length > 1 ? `<button type="button" class="q-btn q-btn-xs q-btn-danger" id="q-dept-delete-btn">🗑️ Удалить</button>` : ''}
            </div>
          </div>

          <form id="q-dept-edit-form" class="q-form" style="gap:10px;">
            <div class="q-row-2">
              <label class="q-field">
                <span>Название отдела</span>
                <input type="text" id="q-dept-edit-name" value="${esc(selDept.name)}" maxlength="80" required />
              </label>
              <label class="q-field">
                <span>Иконка</span>
                <input type="text" id="q-dept-edit-icon" value="${esc(selDept.icon || '🏢')}" maxlength="4" />
              </label>
            </div>
            <label class="q-field">
              <span>Главная задача и профиль отдела</span>
              <textarea id="q-dept-edit-mission" rows="2">${esc(selDept.mission || '')}</textarea>
            </label>
            <label class="q-field">
              <span>Ключевой фокус руководителя отдела</span>
              <input type="text" id="q-dept-edit-directive" value="${esc(selDept.head?.directive || '')}" placeholder="Например: проверять пользу для пользователя и точность цифр" />
            </label>

            <div class="q-modal-section">👥 Состав отдела (${members.length})</div>
            <div style="display:flex;flex-direction:column;gap:6px;">
              ${membersRowsHtml || '<div class="q-muted-sm">Пока нет участников. Добавьте специалистов ниже.</div>'}
            </div>

            ${
              availableToAdd.length
                ? `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                    <select id="q-dept-add-emp-sel" style="flex:1;min-width:200px;">
                      ${availableToAdd.map((e) => `<option value="${esc(e.id)}">${esc(e.avatar || '🧩')} ${esc(e.name)}</option>`).join('')}
                    </select>
                    <button type="button" class="q-btn q-btn-xs" id="q-dept-add-emp-btn">➕ Добавить в отдел</button>
                  </div>`
                : ''
            }

            <details data-team-details="limits">
              <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--text-2);">🔧 Технические лимиты участников</summary>
              <div class="q-row-2" style="margin-top:8px;">
                <label class="q-field">
                  <span>Макс. специалистов в обсуждении</span>
                  <input type="number" id="q-dept-edit-maxr1" min="1" max="16" value="${Number(selDept.defaults?.maxR1Roles || 6)}" />
                </label>
                <label class="q-field">
                  <span>Макс. проверяющих в исследовании</span>
                  <input type="number" id="q-dept-edit-maxlab" min="1" max="16" value="${Number(selDept.defaults?.maxLabReviewers || 6)}" />
                </label>
              </div>
            </details>

            <div style="display:flex;justify-content:flex-end;">
              <button type="submit" class="q-btn q-btn-primary">💾 Сохранить параметры и правила отдела</button>
            </div>
          </form>

          <details data-team-details="clone">
            <summary style="cursor:pointer;font-size:13px;font-weight:600;color:var(--text-2);">📋 Создать копию этого отдела</summary>
            <form id="q-dept-clone-form" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px;">
              <input type="text" id="q-dept-clone-name" placeholder="Название нового отдела..." value="${esc(selDept.name)} (Копия)" style="flex:1;min-width:180px;" />
              <select id="q-dept-clone-mode">
                <option value="shared">Общие сотрудники (свои правила в новом отделе)</option>
                <option value="fork">Независимые копии (полностью отдельный штат)</option>
              </select>
              <button type="submit" class="q-btn q-btn-xs q-btn-primary">Создать копию</button>
            </form>
          </details>

          <details data-team-details="hire">
            <summary style="cursor:pointer;font-size:13px;font-weight:600;color:var(--text-2);">➕ Нанять нового узкого специалиста прямо в этот отдел</summary>
            <form id="q-dept-hire-form" class="q-hire-form" style="margin-top:8px;">
              <div class="q-hire-grid">
                <input type="text" id="q-dept-hire-name" placeholder="Имя / роль" required />
                <input type="text" id="q-dept-hire-alias" placeholder="Краткое имя (например: @marketing)" />
                <input type="text" id="q-dept-hire-avatar" value="🧩" maxlength="4" />
              </div>
              <div style="display:flex;gap:8px;align-items:center;">
                <input type="text" id="q-dept-hire-spec" placeholder="За что отвечает этот специалист..." style="flex:1;" />
                <button type="submit" class="q-btn q-btn-xs q-btn-primary">Нанять в отдел</button>
              </div>
            </form>
          </details>
        </div>
      `;
    }

    bodyHtml = `
      <div class="q-dept-layout">
        <div class="q-dept-list">
          <button type="button" class="q-btn q-btn-sm q-btn-primary" id="q-dept-show-create-btn" style="width:100%;">+ Создать отдел</button>
          <form id="q-dept-create-form" class="q-dept-editor" style="padding:10px;" hidden>
            <strong style="font-size:13px;">+ Новый отдел</strong>
            <input type="text" id="q-dept-new-name" placeholder="Название (например: Отдел трендов)" />
            <select id="q-dept-new-tpl">
              <option value="">Стартовый шаблон (необязательно)</option>
              ${tplOptions}
            </select>
            <div style="display:flex;gap:6px;justify-content:flex-end;">
              <button type="button" class="q-btn q-btn-xs q-btn-ghost" id="q-dept-cancel-create-btn">Отмена</button>
              <button type="submit" class="q-btn q-btn-xs q-btn-primary">Создать</button>
            </div>
          </form>
          ${deptCardsHtml}
        </div>
        <div class="q-dept-editor-col">${editorHtml}</div>
      </div>
    `;
  } else {
    bodyHtml = `
      <div class="q-team-toolbar">
        <div>
          <h3>🏆 Эволюция общего штата, дублёры и HR</h3>
          <div class="q-muted-sm">Каждый специалист (кроме Тимлида Neon) имеет дублёра и лимит ${maxStrikes} страйков. После 3 страйков запускается ротация на следующее поколение.</div>
        </div>
        <div class="q-team-controls">
          <label class="q-inline-select">
            <span>Профиль:</span>
            <select id="q-team-preset-sel">
              ${presets.map((p) => `<option value="${esc(p.id)}"${(settings.activePreset || 'default') === p.id ? ' selected' : ''}>${esc(p.label)}</option>`).join('')}
            </select>
          </label>
          <label class="q-inline-select">
            <span>Найм от Neon:</span>
            <select id="q-hire-mode-sel">
              <option value="ask"${settings.hireMode === 'ask' ? ' selected' : ''}>Спрашивать</option>
              <option value="auto"${settings.hireMode === 'auto' ? ' selected' : ''}>Авто</option>
            </select>
          </label>
          <label class="q-inline-select">
            <span>Дуэли с дублёром:</span>
            <select id="q-duel-mode-sel">
              <option value="smart"${settings.duelMode === 'smart' ? ' selected' : ''}>Умный (новички/спад)</option>
              <option value="always"${settings.duelMode === 'always' ? ' selected' : ''}>Всегда A/B</option>
              <option value="off"${settings.duelMode === 'off' ? ' selected' : ''}>Выкл</option>
            </select>
          </label>
          <button type="button" class="q-btn q-btn-xs" id="q-export-talent-btn" title="Экспорт состава и рейтингов в JSON">⬇️ Экспорт</button>
          <button type="button" class="q-btn q-btn-xs" id="q-import-talent-btn" title="Импорт состава и ДНК из JSON">⬆️ Импорт</button>
          <input type="file" id="q-import-talent-file" accept=".json,application/json" hidden />
          <button type="button" class="q-btn q-btn-primary q-btn-xs" id="q-open-hire-btn">${hireFormOpen ? '✕ Закрыть' : '+ Нанять специалиста'}</button>
        </div>
      </div>

      ${proposalsHtml}
      ${reviewsHtml}
      ${hireFormHtml}
      <div class="q-role-pairs-grid">${groupsHtml}</div>
      ${historyHtml}
    `;
  }

  const tabsHost = tabsContainer || (typeof document !== 'undefined' ? document.getElementById('q-org-modal-tabs') : null);
  if (tabsHost) {
    tabsHost.innerHTML = subtabsHtml;
  }

  container.innerHTML = `
    <div class="q-team-wrap">
      ${tabsHost ? '' : subtabsHtml}
      ${bodyHtml}
    </div>
  `;

  (tabsHost || container).querySelectorAll('[data-team-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onSelectTeamSubTab?.(btn.getAttribute('data-team-subtab'));
    });
  });

  if (activeTab === 'departments') {
    container.querySelector('#q-dept-show-create-btn')?.addEventListener('click', () => {
      const f = container.querySelector('#q-dept-create-form');
      if (!f) return;
      f.hidden = !f.hidden;
      if (!f.hidden) container.querySelector('#q-dept-new-name')?.focus();
    });
    container.querySelector('#q-dept-cancel-create-btn')?.addEventListener('click', () => {
      const f = container.querySelector('#q-dept-create-form');
      if (f) f.hidden = true;
    });
    container.querySelectorAll('[data-select-dept]').forEach((btn) => {
      btn.addEventListener('click', () => onSelectDepartment?.(btn.getAttribute('data-select-dept')));
    });
    container.querySelector('#q-dept-create-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const name = container.querySelector('#q-dept-new-name')?.value?.trim() || '';
      const templateId = container.querySelector('#q-dept-new-tpl')?.value || '';
      onCreateDepartment?.({ name, templateId: templateId || undefined });
    });
    if (selDept) {
      container.querySelector('#q-dept-set-default-btn')?.addEventListener('click', () => {
        onUpdateDepartment?.(selDept.id, { setAsDefault: true });
      });
      container.querySelector('#q-dept-delete-btn')?.addEventListener('click', (ev) => {
        const btn = ev.currentTarget;
        if (btn.dataset.confirming !== '1') {
          btn.dataset.confirming = '1';
          btn.textContent = 'Точно удалить?';
          return;
        }
        onDeleteDepartment?.(selDept.id);
      });
      container.querySelector('#q-dept-edit-form')?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const name = container.querySelector('#q-dept-edit-name')?.value?.trim() || selDept.name;
        const icon = container.querySelector('#q-dept-edit-icon')?.value?.trim() || selDept.icon;
        const mission = container.querySelector('#q-dept-edit-mission')?.value || '';
        const directive = container.querySelector('#q-dept-edit-directive')?.value || '';
        const maxR1Roles = Number(container.querySelector('#q-dept-edit-maxr1')?.value || 6);
        const maxLabReviewers = Number(container.querySelector('#q-dept-edit-maxlab')?.value || 6);
        const dnaMap = new Map();
        const dnaByRole = new Map();
        container.querySelectorAll('[data-dept-member-dna]').forEach((inp) => {
          const val = inp.value.trim();
          const eidAttr = inp.getAttribute('data-dept-member-dna');
          const ridAttr = inp.getAttribute('data-role-id');
          if (eidAttr) dnaMap.set(eidAttr, val);
          if (ridAttr) dnaByRole.set(ridAttr, val);
        });
        const nextMembers = (selDept.members || []).map((m) => {
          if (dnaMap.has(m.employeeId)) return { ...m, localDnaOverride: dnaMap.get(m.employeeId) };
          if (m.roleId && dnaByRole.has(m.roleId)) return { ...m, localDnaOverride: dnaByRole.get(m.roleId) };
          return m;
        });
        onUpdateDepartment?.(selDept.id, {
          name,
          icon,
          mission,
          head: { ...(selDept.head || {}), directive },
          defaults: { ...(selDept.defaults || {}), maxR1Roles, maxLabReviewers },
          members: nextMembers,
        });
      });
      container.querySelector('#q-dept-clone-form')?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const name = container.querySelector('#q-dept-clone-name')?.value?.trim() || '';
        const mode = container.querySelector('#q-dept-clone-mode')?.value || 'shared';
        onCloneDepartment?.(selDept.id, { name, mode });
      });
      container.querySelectorAll('[data-dept-toggle-dna]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const eid = btn.getAttribute('data-dept-toggle-dna');
          const box = container.querySelector(`[data-dept-dna-box="${CSS.escape(eid)}"]`);
          if (!box) return;
          box.hidden = !box.hidden;
          if (!box.hidden) box.querySelector('input')?.focus();
        });
      });
      container.querySelectorAll('[data-dept-toggle-emp]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const eid = btn.getAttribute('data-dept-toggle-emp');
          const rid = btn.getAttribute('data-role-id') || '';
          const nextEnabled = btn.getAttribute('data-next-enabled') === '1';
          const nextMembers = (selDept.members || []).map((m) =>
            m.employeeId === eid || (rid && m.roleId === rid)
              ? { ...m, employeeId: m.employeeId || eid, enabled: nextEnabled }
              : m
          );
          onUpdateDepartment?.(selDept.id, { members: nextMembers });
        });
      });
      container.querySelectorAll('[data-dept-emp-model]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const eid = btn.getAttribute('data-dept-emp-model');
          onToggleEditModel?.(editingModelEmpId === eid ? null : eid);
        });
      });
      container.querySelectorAll('[data-dept-model-cancel]').forEach((btn) => {
        btn.addEventListener('click', () => onToggleEditModel?.(null));
      });
      container.querySelectorAll('[data-dept-model-save]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const eid = btn.getAttribute('data-dept-model-save');
          const picker = container.querySelector(`[data-dept-picker="${CSS.escape(eid)}"]`);
          if (!picker) return;
          const provider = picker.querySelector('.q-pm-provider')?.value || '';
          const model = picker.querySelector('.q-pm-model')?.value?.trim() || '';
          onUpdateDna?.(eid, { provider, model });
        });
      });
      container.querySelectorAll('[data-dept-remove-emp]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const eid = btn.getAttribute('data-dept-remove-emp');
          const rid = btn.getAttribute('data-role-id') || '';
          const nextMembers = (selDept.members || []).filter(
            (m) => !(m.employeeId === eid || (rid && m.roleId === rid))
          );
          onUpdateDepartment?.(selDept.id, { members: nextMembers });
        });
      });
      container.querySelector('#q-dept-add-emp-btn')?.addEventListener('click', () => {
        const eid = container.querySelector('#q-dept-add-emp-sel')?.value;
        const emp = empById.get(eid);
        if (!emp) return;
        const nextMembers = [
          ...(selDept.members || []),
          { employeeId: emp.id, roleId: emp.roleId, enabled: true, order: (selDept.members || []).length + 1 },
        ];
        onUpdateDepartment?.(selDept.id, { members: nextMembers });
      });
      container.querySelector('#q-dept-hire-form')?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const name = container.querySelector('#q-dept-hire-name')?.value?.trim() || '';
        const alias = container.querySelector('#q-dept-hire-alias')?.value?.trim() || '';
        const avatar = container.querySelector('#q-dept-hire-avatar')?.value?.trim() || '🧩';
        const specialty = container.querySelector('#q-dept-hire-spec')?.value?.trim() || '';
        if (!name) return;
        onHireDeptMember?.(selDept.id, { name, alias, avatar, specialty });
      });
    }
  }

  container.querySelector('#q-team-preset-sel')?.addEventListener('change', (e) => {
    onApplyPreset?.(e.target.value);
  });
  container.querySelector('#q-hire-mode-sel')?.addEventListener('change', (e) => {
    onUpdateSettings?.({ hireMode: e.target.value });
  });
  container.querySelector('#q-duel-mode-sel')?.addEventListener('change', (e) => {
    onUpdateSettings?.({ duelMode: e.target.value });
  });
  container.querySelector('#q-export-talent-btn')?.addEventListener('click', () => {
    onExportTalent?.();
  });
  const importFileInput = container.querySelector('#q-import-talent-file');
  container.querySelector('#q-import-talent-btn')?.addEventListener('click', () => {
    importFileInput?.click();
  });
  importFileInput?.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      onImportTalent?.(parsed);
    } catch {
      onImportError?.('Некорректный JSON-файл состава команды');
    } finally {
      ev.target.value = '';
    }
  });
  container.querySelectorAll('[data-toggle-dna]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-toggle-dna');
      onToggleDna?.(editingDnaId === id ? null : id);
    });
  });
  container.querySelectorAll('[data-dna-cancel]').forEach((btn) => {
    btn.addEventListener('click', () => onToggleDna?.(null));
  });
  container.querySelectorAll('[data-dna-form]').forEach((form) => {
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const id = form.getAttribute('data-dna-form');
      const specialty = form.querySelector('.q-dna-spec')?.value || '';
      const dnaPrompt = form.querySelector('.q-dna-prompt')?.value || '';
      const clearLessons = Boolean(form.querySelector('.q-dna-clear-lessons')?.checked);
      const picker = form.querySelector('.q-model-picker');
      const provider = picker ? picker.querySelector('.q-pm-provider')?.value || '' : undefined;
      const model = picker ? picker.querySelector('.q-pm-model')?.value?.trim() || '' : undefined;
      onUpdateDna?.(id, {
        specialty,
        dnaPrompt,
        clearLessons,
        ...(provider !== undefined ? { provider, model } : {}),
      });
    });
  });
  container.querySelector('#q-open-hire-btn')?.addEventListener('click', () => {
    onToggleHireForm?.(!hireFormOpen);
  });
  container.querySelector('#q-hire-cancel-btn')?.addEventListener('click', () => {
    onToggleHireForm?.(false);
  });
  container.querySelector('#q-manual-hire-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = container.querySelector('#q-hire-name')?.value?.trim() || '';
    const alias = container.querySelector('#q-hire-alias')?.value?.trim() || '';
    const avatar = container.querySelector('#q-hire-avatar')?.value?.trim() || '🧩';
    const specialty = container.querySelector('#q-hire-spec')?.value?.trim() || '';
    const temporary = Boolean(container.querySelector('#q-hire-temp')?.checked);
    const hirePicker = container.querySelector('[data-hire-picker="manual"]');
    const provider = hirePicker?.querySelector('.q-pm-provider')?.value || '';
    const model = hirePicker?.querySelector('.q-pm-model')?.value?.trim() || '';
    if (!name) return;
    onHireManual?.({ name, alias, avatar, specialty, temporary, provider, model });
  });
  wireProviderModelPickers(container, providersCatalog);

  container.querySelectorAll('[data-decide-proposal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onDecideProposal?.(btn.getAttribute('data-decide-proposal'), btn.getAttribute('data-decision'));
    });
  });
  container.querySelectorAll('[data-finalize-emp]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onFinalizeTemp?.(btn.getAttribute('data-finalize-emp'), btn.getAttribute('data-action'));
    });
  });
  container.querySelectorAll('[data-toggle-enabled]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const empId = btn.getAttribute('data-toggle-enabled');
      const nextEnabled = btn.getAttribute('data-next-enabled') === '1';
      onToggleEnabled?.(empId, nextEnabled);
    });
  });
  container.querySelectorAll('[data-retire-emp]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const empId = btn.getAttribute('data-retire-emp');
      if (btn.dataset.confirming !== '1') {
        btn.dataset.confirming = '1';
        btn.textContent = 'Точно?';
        btn.classList.add('q-btn-danger');
        setTimeout(() => {
          if (btn.isConnected && btn.dataset.confirming === '1') {
            btn.dataset.confirming = '';
            btn.textContent = 'Уволить';
            btn.classList.remove('q-btn-danger');
          }
        }, 4500);
        return;
      }
      onRetireEmployee?.(empId, 'Ротация вручную из окна Команда');
    });
  });

  if (container.dataset) {
    container.dataset.draftDeptId = String(selDept?.id || '');
    container.dataset.draftDnaId = String(editingDnaId || '');
  }
  restoreFormDraft(container, draft);
  if (prevOpenDetails.size) {
    container.querySelectorAll('details[data-team-details]').forEach((d) => {
      if (prevOpenDetails.has(d.getAttribute('data-team-details'))) d.open = true;
    });
  }
  container.scrollTop = prevScrollTop;
  const deptListEl = container.querySelector('.q-dept-list');
  if (deptListEl) deptListEl.scrollTop = prevDeptListScroll;
  const deptEditorEl = container.querySelector('.q-dept-editor-col');
  if (deptEditorEl) deptEditorEl.scrollTop = prevDeptEditorScroll;
}
