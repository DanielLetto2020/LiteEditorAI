#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');

const MUTANTS = [
  {
    id: 'M01_sandbox_prefix',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Weaken worktree sandbox prefix boundary',
    find: "if (resolvedWorktree === allowedRoot || !resolvedWorktree.startsWith(allowedRoot + path.sep)) {",
    replace: "if (false && resolvedWorktree === allowedRoot) {",
  },
  {
    id: 'M02_allow_tools_plus_research',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Allow allowTools and researchMode together',
    find: "if (allowTools && researchMode) {",
    replace: "if (false && allowTools && researchMode) {",
  },
  {
    id: 'M03_research_cwd_leak',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Let researchMode run in arbitrary workspaceDir',
    find: "return path.resolve(cfg.aiCwd);",
    replace: "return path.resolve(researchMode && workspaceDir ? workspaceDir : cfg.aiCwd);",
  },
  {
    id: 'M04_prompt_dynamic_first',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Break Static-First Dynamic-Last prompt ordering',
    find: "staticPrefix ? `Статический контекст проекта:\\n${staticPrefix}` : '',\n    systemPrompt ? `Системная инструкция:\\n${systemPrompt}` : '',\n    scopeNote,\n    `${String(prompt || '').trim()}${jsonSuffix}`,",
    replace: "`${String(prompt || '').trim()}${jsonSuffix}`,\n    systemPrompt ? `Системная инструкция:\\n${systemPrompt}` : '',\n    scopeNote,\n    staticPrefix ? `Статический контекст проекта:\\n${staticPrefix}` : '',",
  },
  {
    id: 'M05_cache_hit_formula',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Break cacheHitPct calculation',
    find: "const cacheHitPct = denom > 0 ? Math.round((cachedTokens / denom) * 100) : 0;",
    replace: "const cacheHitPct = 0;",
  },
  {
    id: 'M11_commit_leak_ai',
    file: 'src/workspace-git.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Leak AI/model tokens into commit title',
    find: ".replace(/\\b(ai|llm|gemini|neon|hydrogen|claude|antigravity|ии)\\b/gi, '')",
    replace: ".replace(/\\b(nothing_to_strip)\\b/gi, '')",
  },
  {
    id: 'M14_web_cache_ttl_expired',
    file: 'src/web-research.mjs',
    testFiles: ['tests/web-research.test.mjs'],
    desc: 'Invert web cache TTL comparison',
    find: "if (nowMs - Number(entry.ts || 0) >= ttlMs) return null;",
    replace: "if (nowMs - Number(entry.ts || 0) < 0) return null;",
  },
  {
    id: 'M15_web_cache_eviction_broken',
    file: 'src/web-research.mjs',
    testFiles: ['tests/web-research.test.mjs'],
    desc: 'Disable maxEntries cache eviction',
    find: "if (keys.length > maxEntries) {",
    replace: "if (false && keys.length > maxEntries) {",
  },
  {
    id: 'M16_effort_model_conflict',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Pass conflicting cliEffort when model has effort suffix',
    find: "return { modelId: modelStr, cliEffort: '', effectiveEffort: currentSuffix };",
    replace: "return { modelId: modelStr, cliEffort: normEffort, effectiveEffort: currentSuffix };",
  },
  {
    id: 'M19_project_slug_traversal',
    file: 'src/workspace-git.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Bypass traversal and slash checks in sanitizeProjectSlug',
    find: "if (!raw || raw.includes('..') || /[\\\\/]/.test(raw)) {",
    replace: "if (false && !raw) {",
  },
  {
    id: 'M20_preview_path_escape',
    file: 'src/server.mjs',
    testFiles: ['tests/server-api.test.mjs'],
    desc: 'Allow path traversal outside rootDir in resolvePreviewFilePath',
    find: "if (String(reqSubPath || '').includes('..') || decoded.includes('..')) {\n    return null;\n  }",
    replace: "if (false) {\n    return null;\n  }",
  },
  {
    id: 'M21_strikes_never_retire',
    file: 'src/talent-pool.mjs',
    testFiles: ['tests/talent-pool.test.mjs'],
    desc: 'Disable automatic retirement when employee reaches 3 strikes',
    find: 'const shouldReplace = !nextEmployee.isChairman && nextEmployee.strikes >= maxStrikes;',
    replace: 'const shouldReplace = false;',
  },
  {
    id: 'M22_chairman_gets_fired',
    file: 'src/talent-pool.mjs',
    testFiles: ['tests/talent-pool.test.mjs'],
    desc: 'Bypass isChairman immunity against strikes and firing',
    find: 'if (employee.isChairman) {\n    return {',
    replace: 'if (false && employee.isChairman) {\n    return {',
  },
  {
    id: 'M23_knowledge_remove_noop',
    file: 'src/project-knowledge.mjs',
    testFiles: ['tests/v4-features.test.mjs'],
    desc: 'Disable pruning outdated entries via patch.remove',
    find: 'if (Array.isArray(patch.remove)) {',
    replace: 'if (false && Array.isArray(patch.remove)) {',
  },
  {
    id: 'M28_agents_sync_duplicates',
    file: 'src/project-knowledge.mjs',
    testFiles: ['tests/v4-features.test.mjs'],
    desc: 'Duplicate QUORUM_KNOWLEDGE markers on AGENTS.md sync instead of replacing',
    find: 'if (startIdx !== -1 && endIdx > startIdx) {',
    replace: 'if (false && startIdx !== -1 && endIdx > startIdx) {',
  },
  {
    id: 'M29_backup_rotation_disabled',
    file: 'src/backup-manager.mjs',
    testFiles: ['tests/v4-features.test.mjs'],
    desc: 'Disable maxSnapshots rotation pruning in createRollingBackup',
    find: 'if (snaps.length > maxSnapshots) {',
    replace: 'if (false && snaps.length > maxSnapshots) {',
  },
  {
    id: 'M30_backup_restore_traversal',
    file: 'src/backup-manager.mjs',
    testFiles: ['tests/v4-features.test.mjs'],
    desc: 'Bypass path traversal guard in isSafeBackupId',
    find: "if (!id || id.includes('..') || !/^[a-z0-9._-]+$/i.test(id)) return false;",
    replace: 'if (false) return false;',
  },
  {
    id: 'M31_auth_token_bypass',
    file: 'src/server.mjs',
    testFiles: ['tests/server-api.test.mjs'],
    desc: 'Bypass token/cookie auth check in isAuthorizedRequest',
    find: 'if (safeTokenEqual(tokenHeader, authToken) || safeTokenEqual(cookies.quorum_auth, authToken)) return true;',
    replace: 'return true;',
  },
  {
    id: 'M32_lab_dead_branch_revived',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-engine.test.mjs'],
    desc: 'Ignore dead branch exclusion in selectNextLabNode',
    find: "return p && p.status !== 'dead';",
    replace: 'return Boolean(p);',
  },
  {
    id: 'M33_lab_cycle_limit_bypass',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-engine.test.mjs'],
    desc: 'Bypass targetCycles pause check in shouldPauseLabAfterCycle',
    find: 'if (completedCycles >= targetCycles) return true;',
    replace: 'if (false && completedCycles >= targetCycles) return true;',
  },
  {
    id: 'M34_lab_sandbox_escape',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-engine.test.mjs'],
    desc: 'Bypass sandbox prefix check in resolveLabExperimentDir',
    find: 'if (!resolved.startsWith(base + path.sep)) {',
    replace: 'if (false && !resolved.startsWith(base + path.sep)) {',
  },
  {
    id: 'M41_config_port_bounds',
    file: 'src/config.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Allow invalid out-of-range TCP ports in parsePort',
    find: 'if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;',
    replace: 'if (Number.isInteger(n)) return n;',
  },
  {
    id: 'M42_fs_assert_path_inside',
    file: 'src/fs-utils.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Bypass root containment check in assertPathInside',
    find: 'if (!inside) {',
    replace: 'if (false && !inside) {',
  },
  {
    id: 'M43_lab_store_discussion_cap',
    file: 'src/lab-store.mjs',
    testFiles: ['tests/lab-engine.test.mjs'],
    desc: 'Disable 30-entry cap on node.discussion',
    find: 'if (node.discussion.length > 30) {',
    replace: 'if (false && node.discussion.length > 30) {',
  },
  {
    id: 'M44_lab_store_directives_cap',
    file: 'src/lab-store.mjs',
    testFiles: ['tests/lab-engine.test.mjs'],
    desc: 'Disable 40-entry cap on lab.userDirectives',
    find: 'if (lab.userDirectives.length > 40) {',
    replace: 'if (false && lab.userDirectives.length > 40) {',
  },
  {
    id: 'M45_profile_enabled_roles_bypass',
    file: 'src/project-profile.mjs',
    testFiles: ['tests/server-api.test.mjs'],
    desc: 'Ignore enabledRoles whitelist in isRoleAllowedByProfile',
    find: 'if (Array.isArray(profile.enabledRoles) && profile.enabledRoles.length > 0) {',
    replace: 'if (false && Array.isArray(profile.enabledRoles)) {',
  },
  {
    id: 'M46_profile_loader_disabled',
    file: 'src/project-profile.mjs',
    testFiles: ['tests/server-api.test.mjs'],
    desc: 'Disable loading .quorum.json profile',
    find: 'if (!fs.existsSync(profilePath)) return null;',
    replace: 'if (true) return null;',
  },
  {
    id: 'M47_server_non_object_json_allowed',
    file: 'src/server.mjs',
    testFiles: ['tests/server-api.test.mjs'],
    desc: 'Allow array/primitive JSON bodies in readJsonBody',
    find: "if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {",
    replace: 'if (!parsed) {',
  },
  {
    id: 'M48_server_decode_param_unhandled',
    file: 'src/server.mjs',
    testFiles: ['tests/server-api.test.mjs'],
    desc: 'Return raw string instead of throwing 400 on malformed URI param',
    find: "throw makeError('Некорректное кодирование параметра URL', 400);",
    replace: "return String(raw || '');",
  },
  {
    id: 'M49_agy_abort_all_noop',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Disable killing tracked children in abortAll',
    find: 'const children = [...this.activeChildren];',
    replace: 'const children = [];',
  },
  {
    id: 'M51_lab_prune_orphan_noop',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-engine.test.mjs'],
    desc: 'Disable pruning orphaned queued nodes whose parents died',
    find: 'if (!hasAliveParent) {\n      store.updateNode(labId, node.id, {',
    replace: 'if (false && !hasAliveParent) {\n      store.updateNode(labId, node.id, {',
  },
  {
    id: 'M52_lab_read_file_no_truncate_flag',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-engine.test.mjs'],
    desc: 'Drop truncated flag in readLabFile when file exceeds 64KB',
    find: 'const truncated = bytesRead > MAX_BYTES;',
    replace: 'const truncated = false;',
  },
  {
    id: 'M57_web_research_caches_empty',
    file: 'src/web-research.mjs',
    testFiles: ['tests/web-research.test.mjs'],
    desc: 'Cache empty failed WebResearch responses for 24h',
    find: 'if (data.summary || data.findings.length > 0) {',
    replace: 'if (true) {',
  },
  {
    id: 'M58_web_research_key_no_sha',
    file: 'src/web-research.mjs',
    testFiles: ['tests/web-research.test.mjs'],
    desc: 'Disable SHA-256 suffixing for long query keys > 180 chars',
    find: 'if (cleaned.length <= 180) return cleaned;',
    replace: 'return cleaned;',
  },
  {
    id: 'M59_md_inline_code_unprotected',
    file: 'public/js/markdown.js',
    testFiles: ['tests/server-api.test.mjs'],
    desc: 'Allow markdown bold and auto-link inside inline backticks',
    find: 'let text = String(escapedLine || \'\').replace(/`([^`\\n]+)`/g, (_m, inner) => {\n    const token = `\\x00QCODE${codeSpans.length}\\x00`;\n    codeSpans.push(`<code>${inner}</code>`);\n    return token;\n  });',
    replace: "let text = String(escapedLine || '').replace(/`([^`\\n]+)`/g, '<code>$1</code>');",
  },
  {
    id: 'M60_lab_collapse_subtrees_off',
    file: 'public/js/lab.js',
    testFiles: ['tests/lab-engine.test.mjs'],
    desc: 'Disable subtree collapse filtering in filterCollapsedSubtrees',
    find: 'if (!collapsed.size) {',
    replace: 'if (true || !collapsed.size) {',
  },
  {
    id: 'M67_dept_last_delete_allowed',
    file: 'src/department-store.mjs',
    testFiles: ['tests/departments-and-corp.test.mjs'],
    desc: 'Allow deleting the last remaining department in DepartmentStore',
    find: "if (this.state.departments.length <= 1) {\n      throw makeError('Нельзя удалить последний отдел в организации', 400);\n    }",
    replace: "if (false && this.state.departments.length <= 1) {\n      throw makeError('Нельзя удалить последний отдел в организации', 400);\n    }",
  },
  {
    id: 'M68_dept_toggle_enabled_ignored',
    file: 'src/department-store.mjs',
    testFiles: ['tests/departments-and-corp.test.mjs'],
    desc: 'Ignore per-department member.enabled toggle inside resolveDepartmentRoster',
    find: 'const isEnabled = base.isChairman ? true : member.enabled !== false;',
    replace: 'const isEnabled = true;',
  },
  {
    id: 'M69_dept_local_dna_dropped',
    file: 'src/department-store.mjs',
    testFiles: ['tests/departments-and-corp.test.mjs'],
    desc: 'Drop localDnaOverride when resolving a department employee prompt',
    find: "const dnaCombined = member.localDnaOverride\n        ? `${base.dnaPrompt ? `${base.dnaPrompt}\\n` : ''}[Фокус отдела «${dept.name}»]: ${member.localDnaOverride}`.trim()\n        : base.dnaPrompt;",
    replace: 'const dnaCombined = base.dnaPrompt;',
  },
  {
    id: 'M77_lab_ignores_department_id',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/departments-and-corp.test.mjs'],
    desc: 'Ignore lab.departmentId inside LabEngine._getCustomLabSpecialists',
    find: "const resolved = typeof this.departmentStore.resolveDepartmentsRoster === 'function'\n          ? this.departmentStore.resolveDepartmentsRoster(rawIds, state, projectProfile)\n          : this.departmentStore.resolveDepartmentRoster(rawIds[0] || '', state, projectProfile);",
    replace: "const resolved = this.departmentStore.resolveDepartmentRoster('', state, projectProfile);",
  },
  {
    id: 'M79_lab_panel_batching_disabled',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Split homogeneous reviewers into separate calls instead of panel batching',
    find: 'const key = `${provider}::${model}`;',
    replace: 'const key = `${provider}::${model}::${emp.roleId}`;',
  },
  {
    id: 'M80_lab_empty_dev_gate_disabled',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Bypass empty failure detection in classifyDevFailureForReview',
    find: "if (!files.length && !salvage) return 'empty';",
    replace: "if (!files.length && !salvage) return 'has_metrics';",
  },
  {
    id: 'M81_lab_pycache_filter_removed',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Remove __pycache__ and .pytest_cache ignore list in _listNodeExperimentFiles',
    find: "if (['node_modules', '.git', '__pycache__', '.pytest_cache', '.venv', 'venv'].includes(ent.name)) continue;",
    replace: "if (['node_modules', '.git'].includes(ent.name)) continue;",
  },
  {
    id: 'M82_lab_budget_uses_trimmed_feed',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Read nonexistent lab.metrics.totalTokens instead of cumulative telemetryTotals in _runLoop',
    find: 'const rawCurTokens = Number(lab.telemetryTotals?.totalTokens ?? computeLabTelemetry(lab).totalTokens ?? 0);',
    replace: 'const rawCurTokens = Number(lab.metrics?.totalTokens || 0);',
  },
  {
    id: 'M83_lab_low_effort_broken',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Disable -low suffix downgrade in deriveLabStepModel',
    find: "if (eff === 'low' && /-(xhigh|high|medium)$/i.test(raw)) {",
    replace: "if (false && eff === 'low' && /-(xhigh|high|medium)$/i.test(raw)) {",
  },
  {
    id: 'M84_web_fuzzy_cache_disabled',
    file: 'src/web-research.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Disable Jaccard fuzzy lookup in WebResearchService.research',
    find: 'findFuzzyCachedResearch(this.cache, { mode, projectName, query: cleanQuery }, Date.now(), DEFAULT_WEB_CACHE_TTL_MS);',
    replace: 'null;',
  },
  {
    id: 'M85_router_nonzero_exit_ignored',
    file: 'src/ai-provider-router.mjs',
    testFiles: ['tests/backend-hardening.test.mjs'],
    desc: 'Resolve non-zero CLI exit as success when stdout contains text in _spawnWithStdin',
    find: 'if (timedOut || code !== 0) {',
    replace: 'if (timedOut || (code !== 0 && !stdout.trim())) {',
  },
  {
    id: 'M86_sync_labs_strips_nodes',
    file: 'src/project-workspace.mjs',
    testFiles: ['tests/backend-hardening.test.mjs'],
    desc: 'Overwrite existing lab.json nodes with empty array when syncing summary lab',
    find: 'if (!incomingNodes.length && fs.existsSync(labMetaPath)) {',
    replace: 'if (false && !incomingNodes.length && fs.existsSync(labMetaPath)) {',
  },
  {
    id: 'M87_store_atomic_should_commit_ignored',
    file: 'src/fs-utils.mjs',
    testFiles: ['tests/backend-hardening.test.mjs'],
    desc: 'Bypass shouldCommit stale-write check before rename in atomicWriteFileAsync',
    find: "if (typeof shouldCommit === 'function' && !shouldCommit()) {",
    replace: "if (false && typeof shouldCommit === 'function' && !shouldCommit()) {",
  },
  {
    id: 'M88_project_files_symlink_git_bypass',
    file: 'src/project-files.mjs',
    testFiles: ['tests/backend-hardening.test.mjs'],
    desc: 'Skip realpath check in resolveSafeProjectPath enabling symlink escape',
    find: 'const verifiedPath = assertPathInside(candidate, realBase, { allowEqual: allowRoot, mustExist });',
    replace: 'const verifiedPath = candidate;',
  },
  {
    id: 'M90_worktree_porcelain_z_broken',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/backend-hardening.test.mjs'],
    desc: 'Drop -z flag from git status --porcelain in LabEngine._getWorktreeChangedFiles',
    find: "const { stdout } = await execFileAsync('git', ['-C', gitCtx.gitRoot, 'status', '--porcelain', '-z'], {",
    replace: "const { stdout } = await execFileAsync('git', ['-C', gitCtx.gitRoot, 'status', '--porcelain'], {",
  },
  {
    id: 'M91_api_open_project_no_abort_key',
    file: 'public/js/api.js',
    testFiles: ['tests/frontend-and-desktop-hardening.test.mjs'],
    desc: 'Drop abortKey deduplication on api.openProject allowing stale overwrite races',
    find: "req('/api/projects/open', { abortKey: 'project_open', method: 'POST', body: JSON.stringify(payload) }),",
    replace: "req('/api/projects/open', { method: 'POST', body: JSON.stringify(payload) }),",
  },
  {
    id: 'M92_fv_allows_truncated_edit',
    file: 'public/js/file-viewer.js',
    testFiles: ['tests/frontend-and-desktop-hardening.test.mjs'],
    desc: 'Allow editing truncated files >512KB in canEditFileEntry causing silent file truncation on save',
    find: 'return Boolean(file && !file.isBinary && !file.truncated);',
    replace: 'return Boolean(file && !file.isBinary);',
  },
  {
    id: 'M93_sse_ping_comment_only',
    file: 'src/server.mjs',
    testFiles: ['tests/frontend-and-desktop-hardening.test.mjs'],
    desc: 'Emit comment-only SSE keepalive instead of named ping event breaking client watchdog',
    find: "writeSse(res, 'ping', {});",
    replace: "res.write(': ping\\n\\n');",
  },
  {
    id: 'M98_lab_softcap_counts_non_shell_tools',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Count every tool event including reads/edits in dev soft-cap',
    find: 'if (!isLabShellCommandEvent(desc)) return;',
    replace: "if (!desc || desc.kind !== 'tool') return;",
  },
  {
    id: 'M99_lab_softcap_ignores_test_file_guard',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Trigger dev soft-cap on any file without checking isLabTestFile',
    find: 'const hasTestFile = curFiles.some((f) => isLabTestFile(f));',
    replace: 'const hasTestFile = curFiles.length > 0;',
  },
  {
    id: 'M100_lab_list_files_includes_tmp_cache',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Do not ignore .tmp/cache dirs inside _listNodeExperimentFiles',
    find: 'if (/^(?:\\.?tmp(?:_.*)?|\\.?cache|dist|build|coverage)$/i.test(ent.name)) continue;',
    replace: 'if (false && /^(?:\\.?tmp(?:_.*)?|\\.?cache|dist|build|coverage)$/i.test(ent.name)) continue;',
  },
  {
    id: 'M101_lab_list_files_subdirs_before_root',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Walk subdirectories before root files in _listNodeExperimentFiles',
    find: `      for (const ent of files) {
        if (results.length >= 30) break;
        if (ent.name.endsWith('.pyc') || ent.name.endsWith('.pyo')) continue;
        results.push(path.relative(wtResolved, path.join(dir, ent.name)).split(path.sep).join('/'));
      }
      for (const ent of dirs) {
        if (results.length >= 30) break;
        if (['node_modules', '.git', '__pycache__', '.pytest_cache', '.venv', 'venv'].includes(ent.name)) continue;
        if (/^(?:\\.?tmp(?:_.*)?|\\.?cache|dist|build|coverage)$/i.test(ent.name)) continue;
        walk(path.join(dir, ent.name));
      }`,
    replace: `      for (const ent of dirs) {
        if (results.length >= 30) break;
        if (['node_modules', '.git', '__pycache__', '.pytest_cache', '.venv', 'venv'].includes(ent.name)) continue;
        if (/^(?:\\.?tmp(?:_.*)?|\\.?cache|dist|build|coverage)$/i.test(ent.name)) continue;
        walk(path.join(dir, ent.name));
      }
      for (const ent of files) {
        if (results.length >= 30) break;
        if (ent.name.endsWith('.pyc') || ent.name.endsWith('.pyo')) continue;
        results.push(path.relative(wtResolved, path.join(dir, ent.name)).split(path.sep).join('/'));
      }`,
  },
  {
    id: 'M102_agy_partial_metrics_lost',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Drop partialMetrics capture on timed-out or aborted agy process',
    find: 'if (stepUsages.length > 0 || resultUsage) {',
    replace: 'if (false && (stepUsages.length > 0 || resultUsage)) {',
  },
  {
    id: 'M103_resume_ttl_guard_off',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Disable TTL eviction guard in resolveResumeCandidate',
    find: "if (rec.lastAt && nowMs - rec.lastAt >= ttlMs) return '';",
    replace: "if (false && rec.lastAt && nowMs - rec.lastAt >= ttlMs) return '';",
  },
  {
    id: 'M104_hybrid_only_first_parent_files',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Pass only first parent files to hybrid child instead of all parentNodes',
    find: 'const parentFilesBlocks = parentNodes\n          .map((p) => {',
    replace: 'const parentFilesBlocks = parentNodes.slice(0, 1)\n          .map((p) => {',
  },
  {
    id: 'M107_verified_metrics_hard_limit_ignored',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Ignore NaN > 0 hardLimit violation in extractVerifiedNodeMetrics',
    find: "if (/^nan$/i.test(lowKey) && numVal !== null && numVal > 0) {",
    replace: "if (false && /^nan$/i.test(lowKey) && numVal !== null && numVal > 0) {",
  },
  {
    id: 'M108_fast_fail_gate_disabled',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Disable hardLimitViolated fast-fail skip in shouldFastFailReview',
    find: "if (verifiedMetrics.hardLimitViolated) return true;",
    replace: "if (false && verifiedMetrics.hardLimitViolated) return true;",
  },
  {
    id: 'M109_gpu_concurrency_not_clamped',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs', 'tests/lab-acceleration.test.mjs'],
    desc: 'Allow parallel >1 concurrency in resolveEffectiveLabConcurrency instead of clamping to 1',
    find: 'export function resolveEffectiveLabConcurrency(_lab = {}) {\n  return 1;\n}',
    replace: 'export function resolveEffectiveLabConcurrency(_lab = {}) {\n  return Math.max(1, Number(_lab?.concurrency || 1));\n}',
  },
  {
    id: 'M111_ucb_anti_burn_disabled',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Disable burnt branch sibling penalty in selectNextLabNode',
    find: "return deadSibs >= 3 ? 1 : 0;",
    replace: "return 0;",
  },
  {
    id: 'M112_crossover_allows_dead_parent',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs', 'tests/server-api.test.mjs'],
    desc: 'Allow dead or unvalidated parents in createCrossoverNode',
    find: "const isAliveValidated = (n) => n && n.id !== 'n-root' && (n.status === 'winner' || n.status === 'promising');",
    replace: "const isAliveValidated = (n) => n && n.id !== 'n-root';",
  },
  {
    id: 'M113_tournament_crossover_ignores_existing_pair',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Ignore existing hybrid pairs in selectTournamentCrossoverPair',
    find: "existingPairs.add(pairKey(n.parentIds[i], n.parentIds[j]));",
    replace: "/* duplicate pair check disabled */",
  },
  {
    id: 'M114_multi_winner_consolidation_off',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Disable ancestor winner consolidation in multi mode',
    find: "if (!lab || lab.goalMode !== 'multi' || !Array.isArray(lab.nodes)) return [];",
    replace: "return [];",
  },
  {
    id: 'M115_leaderboard_ignores_verified_sort',
    file: 'public/js/lab.js',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Ignore verifiedMetrics rank priority in buildLabLeaderboardRows',
    find: "    const verA = a.metricsVerified && !a.hardLimitViolated ? 1 : 0;\n    const verB = b.metricsVerified && !b.hardLimitViolated ? 1 : 0;",
    replace: "    const verA = 0;\n    const verB = 0;",
  },
  {
    id: 'M116_metric_schema_accepts_ru_prose',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Disable Russian prose stopword/allowlist filter in deriveLabMetricSchema',
    find: "if (METRIC_SCHEMA_STOPWORDS.has(key) || (!/[a-z]/i.test(key) && !CYRILLIC_METRIC_KEYS.has(key))) continue;",
    replace: "if (false && METRIC_SCHEMA_STOPWORDS.has(key)) continue;",
  },
  {
    id: 'M117_health_pill_cache_denom_bug',
    file: 'public/js/lab.js',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Use unadjusted totalTokens as denominator instead of inputTokens+cachedTokens in formatLabHealthPill',
    find: "const cacheDenom = inTok > 0 ? inTok + cachedTok : totTok > 0 ? totTok + cachedTok : 0;",
    replace: "const cacheDenom = totTok;",
  },
  {
    id: 'M118_verified_metrics_truncates_branches',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Truncate extractVerifiedNodeMetrics entries to 8 keys dropping later branches',
    find: "const allEntries = Object.entries(rawObj).slice(0, 400);",
    replace: "const allEntries = Object.entries(rawObj).slice(0, 8);",
  },
  {
    id: 'M119_gpu_dev_timeout_too_short',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-cost-and-budget.test.mjs'],
    desc: 'Clamp GPU dev timeout back to 540s in resolveLabDevTimeouts',
    find: '          ? explicitGpuMs > 0\n            ? explicitGpuMs\n            : 3600000',
    replace: '          ? 540000',
  },
  {
    id: 'M120_agy_run_drops_stall_timeout',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Drop stallTimeoutMs forwarding in runPrompt',
    find: "      timeoutMs,\n      stallTimeoutMs,\n      signal,",
    replace: "      timeoutMs,\n      signal,",
  },
  {
    id: 'M122_sliding_window_unbounded_up',
    file: 'public/js/sliding-window.js',
    testFiles: ['tests/ui-ux-improvements.test.mjs'],
    desc: 'Keep old end without unloading bottom items in shiftWindowUp',
    find: '  const nextEnd = Math.min(cur.total, nextStart + cur.windowSize);',
    replace: '  const nextEnd = cur.end;',
  },
  {
    id: 'M123_figma_wheel_ignores_shift_pan',
    file: 'public/js/lab.js',
    testFiles: ['tests/ui-ux-improvements.test.mjs'],
    desc: 'Ignore Shift+wheel horizontal pan in computeFigmaWheelViewport',
    find: '  if (wheelEv.shiftKey) {',
    replace: '  if (false && wheelEv.shiftKey) {',
  },
  {
    id: 'M124_health_pill_white_fallback',
    file: 'public/css/calm-views.css',
    testFiles: ['tests/ui-ux-improvements.test.mjs'],
    desc: 'Revert .q-lab-health-pill background to light-only #f4f6f9',
    find: '.q-lab-health-pill {\n  display: inline-flex;\n  align-items: center;\n  gap: 5px;\n  padding: 3px 9px;\n  border-radius: 999px;\n  border: 1px solid var(--border-strong);\n  background: var(--surface-subtle);\n  color: var(--text);',
    replace: '.q-lab-health-pill {\n  display: inline-flex;\n  align-items: center;\n  gap: 5px;\n  padding: 3px 9px;\n  border-radius: 999px;\n  border: 1px solid var(--border-strong);\n  background: var(--surface-2, #f4f6f9);\n  color: var(--text-2);',
  },
  {
    id: 'M125_panel_resizer_inverted_left_edge',
    file: 'public/js/panel-resizer.js',
    testFiles: ['tests/ui-ux-improvements.test.mjs'],
    desc: 'Invert deltaX subtraction for right-anchored panels (edge=left) in computeResizedWidth',
    find: "  const raw = edge === 'left' ? base - dx : base + dx;",
    replace: "  const raw = base + dx;",
  },
  {
    id: 'M35_lab_protected_core_bypass',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/self-dev-monorepo.test.mjs'],
    desc: 'Bypass Protected Core check for self mode in assertLabProtectedCoreClean',
    find: "  if (contextMode === 'self' || isSelf) {",
    replace: "  if (false && (contextMode === 'self' || isSelf)) {",
  },
  {
    id: 'M127_is_gpu_lab_forces_gpu_on_cpu',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/resource-scheduler.test.mjs'],
    desc: 'Ignore CPU-only override in isGpuLab so CPU labs get serialized on GPU queue',
    find: 'export function isGpuLab(lab) {\n  if (requiresCpuOnlyExecution(lab)) return false;',
    replace: 'export function isGpuLab(lab) {\n  if (false && requiresCpuOnlyExecution(lab)) return false;',
  },
  {
    id: 'M128_resource_scheduler_ignores_vram',
    file: 'src/resource-scheduler.mjs',
    testFiles: ['tests/resource-scheduler.test.mjs'],
    desc: 'Set gpuMinFreeVramMb threshold to 0 so low-VRAM GPUs are not queued',
    find: '      gpuMinFreeVramMb: Math.max(0, Number(o.gpuMinFreeVramMb ?? cfg.gpuMinFreeMb ?? 2048)),',
    replace: '      gpuMinFreeVramMb: 0,',
  },
  {
    id: 'M129_worktree_git_context_drops_relsubdir',
    file: 'src/fs-utils.mjs',
    testFiles: ['tests/self-dev-monorepo.test.mjs'],
    desc: 'Drop relSubdir in resolveWorktreeGitContext for monorepo subdirectories',
    find: "      return { isGit: true, gitRoot: cur, relSubdir: rel === '.' ? '' : rel };",
    replace: "      return { isGit: true, gitRoot: cur, relSubdir: '' };",
  },
  {
    id: 'M130_project_storage_truncates_sha1_hash',
    file: 'src/project-workspace.mjs',
    testFiles: ['tests/centralized-storage.test.mjs'],
    desc: 'Disable trailing 6-char SHA-1 hash preservation for long project IDs in sanitizeProjectDirKey',
    find: '  if (hashMatch) {',
    replace: '  if (false && hashMatch) {',
  },
  {
    id: 'M134_project_store_detached_skipped',
    file: 'src/project-store.mjs',
    testFiles: ['tests/v3-stores.test.mjs'],
    desc: 'Skip marking vanished synced projects as detachedFromEditor in syncEditorProjects',
    find: 'proj.detachedFromEditor = true;',
    replace: 'proj.detachedFromEditor = false;',
  },
  {
    id: 'M135_board_store_dedup_disabled',
    file: 'src/board-store.mjs',
    testFiles: ['tests/v3-stores.test.mjs'],
    desc: 'Disable Jaccard similarity deduplication in addCardIfUnique',
    find: 'if (jaccardSimilarity(candTokens, exTokens) >= similarityThreshold) {',
    replace: 'if (false && jaccardSimilarity(candTokens, exTokens) >= similarityThreshold) {',
  },
  {
    id: 'M136_migrate_v3_keeps_running_status',
    file: 'src/migrate-v3.mjs',
    testFiles: ['tests/migrate-v3.test.mjs'],
    desc: 'Leave running lab status unpaused during v2->v3 migration',
    find: "const nextStatus = lab.status === 'running' ? 'paused' : (lab.status || 'idle');",
    replace: "const nextStatus = lab.status || 'idle';",
  },
  {
    id: 'M137_lab_profiles_empty_targets_no_conflict',
    file: 'src/lab-profiles.mjs',
    testFiles: ['tests/v3-stores.test.mjs'],
    desc: 'Allow parallel runs without conflict when targetFiles is empty',
    find: 'if (!filesA.length || !filesB.length) return true;',
    replace: 'if (false) return true;',
  },
  {
    id: 'M138_board_store_dup_title_allowed',
    file: 'src/board-store.mjs',
    testFiles: ['tests/v3-stores.test.mjs'],
    desc: 'Disable exact title duplicate guard in addCardIfUnique',
    find: 'if (existing.title.toLowerCase().trim() === normTitle) {',
    replace: 'if (false && existing.title.toLowerCase().trim() === normTitle) {',
  },
  {
    id: 'M140_agy_resume_tools_or_research_leak',
    file: 'src/agy-client.mjs',
    testFiles: ['tests/agy-and-engine.test.mjs'],
    desc: 'Allow --resume even when allowTools=true or researchMode=true in buildAgyRunArgs',
    find: '  const canResume = !researchMode && !allowTools;',
    replace: '  const canResume = true;',
  },
  {
    id: 'M141_baseline_hash_ignores_precision',
    file: 'src/lab-accelerator.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Ignore precision in normalizeBaselineConfig so fp16/bf16 collide',
    find: "    precision: String(precision || 'fp16').trim().toLowerCase(),",
    replace: "    precision: 'ignored',",
  },
  {
    id: 'M142_fast_screen_ignores_regression',
    file: 'src/lab-accelerator.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Disable baseline regression check in evaluateFastScreenGate',
    find: '  if (cmp && cmp.degradationPct > Number(maxDegradationPct || 3.0)) {',
    replace: '  if (false && cmp && cmp.degradationPct > Number(maxDegradationPct || 3.0)) {',
  },
  {
    id: 'M143_winner_guard_allows_single_seed',
    file: 'src/lab-accelerator.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Allow winner status without Phase B / 3 seeds in enforceWinnerReproducibility',
    find: '    if (!phaseBCompleted && effectiveSeeds < Number(requiredSeeds || 3)) {',
    replace: '    if (false && !phaseBCompleted && effectiveSeeds < Number(requiredSeeds || 3)) {',
  },
  {
    id: 'M144_watchdog_kills_active_gpu',
    file: 'src/lab-accelerator.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Treat active GPU utilization as idle in createHeartbeatWatchdog',
    find: '      if (gpuActive) {',
    replace: '      if (false && gpuActive) {',
  },
  {
    id: 'M145_webscout_cache_never_skips',
    file: 'src/lab-accelerator.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Never skip WebScout even when all URLs and arXiv IDs exist in verified_sources.json',
    find: '    if (allUrlsKnown && allArxivKnown) {',
    replace: '    if (false && allUrlsKnown && allArxivKnown) {',
  },
  {
    id: 'M146_stopping_rule_disabled',
    file: 'src/lab-accelerator.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Disable diminishing returns stopping rule check in evaluateBranchDiminishingReturns',
    find: '    if (tail.every((g) => g < threshold)) {',
    replace: '    if (false && tail.every((g) => g < threshold)) {',
  },
  {
    id: 'M147_fatal_auth_geo_ignored',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Treat Eligibility/geo/auth failures as ordinary errors instead of clean lab pause',
    find: '  if (status === 401 || status === 403) return true;\n  const msg = String(err.message || err || \'\');\n  return FATAL_AUTH_GEO_RE.test(msg);',
    replace: '  return false;',
  },
  {
    id: 'M148_typeerror_not_technical_salvage',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Drop TypeError/AttributeError from isTechnicalSalvageError triggering Self-Repair',
    find: 'SyntaxError|IndentationError|ImportError|ModuleNotFoundError|RuntimeError|ReferenceError|NameError|TypeError|AttributeError|KeyError|ValueError|UnboundLocalError|IndexError|ZeroDivisionError|OutOfMemoryError|CUDA out of memory',
    replace: 'SyntaxError|IndentationError|ImportError|ModuleNotFoundError|ReferenceError',
  },
  {
    id: 'M149_dev_depth2_always_high',
    file: 'src/lab-accelerator.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Disable v2 depth>=2 medium effort optimization in resolvePhaseModelProfile',
    find: '    const useV2Medium = Number(depth || 0) >= 2 && !isHybrid && !pinnedByUser && Number(errorRetries || 0) === 0;',
    replace: '    const useV2Medium = false;',
  },
  {
    id: 'M150_requeue_keeps_error_retries',
    file: 'src/lab-store.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Keep stale errorRetries when resetting node back to queued in updateNode',
    find: "      if (patch.status === 'queued') {\n        if (patch.errorRetries === undefined) node.errorRetries = 0;",
    replace: "      if (false && patch.status === 'queued') {\n        if (patch.errorRetries === undefined) node.errorRetries = 0;",
  },
  {
    id: 'M151_lab_memory_starves_barriers',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Break per-section quota allocation in formatLabMemoryForPrompt so envQuirks starve barriers/blocks',
    find: 'const budget = Math.max(48, Math.floor((avail * sec.weight) / remainingWeight));',
    replace: 'const budget = limit;',
  },
  {
    id: 'M152_project_memory_starves_shelves',
    file: 'src/project-knowledge.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Break per-shelf quota allocation in formatProjectMemoryForPrompt so rules starve other shelves',
    find: 'const shelfBudget = Math.max(50, Math.floor((availForShelves * sh.weight) / remainingWeight) - 2);',
    replace: 'const shelfBudget = limit;',
  },
  {
    id: 'M153_stopping_rule_picks_baseline_key',
    file: 'src/lab-accelerator.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Stop skipping baseline_* keys in extractPrimaryMetricValue causing 0% gain false kills',
    find: 'if (/^(?:baseline|control|ref|b0|t6(?:_mini)?_base)(?:_|$)/i.test(low)) continue;',
    replace: 'if (false && /^(?:baseline|control|ref|b0|t6(?:_mini)?_base)(?:_|$)/i.test(low)) continue;',
  },
  {
    id: 'M154_metric_schema_accepts_seeds',
    file: 'src/lab-engine.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Remove seeds/steps from METRIC_SCHEMA_STOPWORDS so seeds=42 becomes a hardLimit',
    find: "  'steps',\n  'step',\n  'seeds',\n  'seed',",
    replace: "  'tasks',",
  },
  {
    id: 'M155_fast_screen_compares_partial_to_full',
    file: 'src/lab-accelerator.mjs',
    testFiles: ['tests/lab-acceleration.test.mjs'],
    desc: 'Compare partial 35%-step Phase A run directly against 100%-step baseline',
    find: 'const isPartialStepBudget = Number(stepBudgetRatio || 1) < 0.85 && !baselineMatchedStep;',
    replace: 'const isPartialStepBudget = false;',
  },
];

async function runTests(cwd, testFiles = null) {
  const files =
    Array.isArray(testFiles) && testFiles.length > 0
      ? testFiles
      : fs
          .readdirSync(path.join(cwd, 'tests'))
          .filter((f) => f.endsWith('.test.mjs'))
          .map((f) => path.join('tests', f));
  const childEnv = {
    ...process.env,
    LC_ALL: 'C',
    QUORUM_IN_MUTATION_TEST: '1',
    QUORUM_DATA_DIR: path.join(cwd, '.tmp-test-data'),
  };
  delete childEnv.NODE_TEST_CONTEXT;
  await execFileAsync(process.execPath, ['--test', ...files], {
    cwd,
    timeout: 45000,
    maxBuffer: 4 * 1024 * 1024,
    env: childEnv,
  });
}

function createIsolatedCopy(prefix = 'quorum-mutate-') {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const dir of ['src', 'scripts', 'tests', 'public']) {
    const srcPath = path.join(PROJECT_DIR, dir);
    if (!fs.existsSync(srcPath)) continue;
    fs.cpSync(srcPath, path.join(tmpRoot, dir), {
      recursive: true,
      filter: (p) => path.basename(p) !== 'node_modules',
    });
  }
  fs.copyFileSync(path.join(PROJECT_DIR, 'package.json'), path.join(tmpRoot, 'package.json'));
  if (fs.existsSync(path.join(PROJECT_DIR, '.git'))) {
    fs.mkdirSync(path.join(tmpRoot, '.git'));
  }
  return tmpRoot;
}

async function runMutantInWorkspace(tmpRoot, mut) {
  const targetPath = path.join(tmpRoot, mut.file);
  const original = fs.readFileSync(targetPath, 'utf8');
  if (!original.includes(mut.find)) {
    return { mut, error: `Фрагмент не найден в ${mut.file}` };
  }
  const mutated = original.replace(mut.find, mut.replace);
  fs.writeFileSync(targetPath, mutated, 'utf8');

  let isKilled = false;
  try {
    await runTests(tmpRoot, mut.testFiles);
    if (Array.isArray(mut.testFiles) && mut.testFiles.length > 0) {
      // Targeted suite did not fail -> fallback to full suite to verify accurately
      await runTests(tmpRoot, null);
    }
  } catch {
    isKilled = true;
  } finally {
    fs.writeFileSync(targetPath, original, 'utf8');
  }
  return { mut, isKilled };
}

function parseFilesCliArg(argv = process.argv.slice(2)) {
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '').trim();
    if (a.startsWith('--files=')) {
      files.push(...a.slice('--files='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a === '--files' && argv[i + 1]) {
      files.push(...String(argv[i + 1]).split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    }
  }
  return files.map((f) => f.replace(/^\.\//, '').replace(/\\/g, '/'));
}

async function main() {
  const filterFiles = parseFilesCliArg();
  const activeMutants = filterFiles.length
    ? MUTANTS.filter((m) => filterFiles.includes(m.file))
    : MUTANTS;

  if (filterFiles.length > 0 && activeMutants.length === 0) {
    console.log(`Targeted mutations: 0 mutants for changed files (${filterFiles.join(', ')}) — skip`);
    process.exit(0);
  }

  const baselineRoot = createIsolatedCopy('quorum-mutate-base-');
  try {
    console.log('1) Проверка базовых автотестов перед мутацией...');
    try {
      await runTests(baselineRoot, null);
    } catch (err) {
      console.error('Базовые тесты упали в baselineRoot:\n', String(err.stdout || ''), String(err.stderr || ''));
      process.exit(1);
    }
    console.log('   OK: все базовые тесты зелёные.\n');
  } finally {
    fs.rmSync(baselineRoot, { recursive: true, force: true });
  }

  const concurrency = Math.max(1, Math.min(4, os.cpus().length || 2, activeMutants.length));
  const results = new Array(activeMutants.length);
  let cursor = 0;

  const worker = async () => {
    const tmpRoot = createIsolatedCopy('quorum-mutate-w-');
    try {
      while (cursor < activeMutants.length) {
        const idx = cursor++;
        results[idx] = await runMutantInWorkspace(tmpRoot, activeMutants[idx]);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));

  let killed = 0;
  const survived = [];
  for (const res of results) {
    if (res.error) {
      console.error(`[ERROR] Мутант ${res.mut.id}: ${res.error}`);
      process.exit(2);
    }
    if (res.isKilled) {
      killed += 1;
      console.log(`[KILLED]   ${res.mut.id} — ${res.mut.desc}`);
    } else {
      survived.push(res.mut);
      console.log(`[SURVIVED] ${res.mut.id} — ${res.mut.desc}`);
    }
  }

  const score = Math.round((killed / activeMutants.length) * 100);
  console.log(`\nMutation Score: ${killed}/${activeMutants.length} (${score}%)`);
  if (survived.length > 0) {
    process.exit(1);
  }
}

main();
