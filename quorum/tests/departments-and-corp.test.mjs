import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DEPARTMENT_TEMPLATES, DepartmentStore } from '../src/department-store.mjs';
import { createQuorumApp } from '../src/server.mjs';
import { TalentPool } from '../src/talent-pool.mjs';

const tempDirs = [];
const activeServers = [];

function makeTempDir(prefix = 'quorum-corp-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(repoPath) {
  const env = { ...process.env, LC_ALL: 'C' };
  fs.mkdirSync(repoPath, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoPath], { env });
  execFileSync('git', ['-C', repoPath, 'config', 'user.email', 'test@quorum.local'], { env });
  execFileSync('git', ['-C', repoPath, 'config', 'user.name', 'Quorum Test'], { env });
  fs.writeFileSync(path.join(repoPath, 'index.html'), '<h1>Quorum Corp</h1>\n');
  execFileSync('git', ['-C', repoPath, 'add', '-A'], { env });
  execFileSync('git', ['-C', repoPath, 'commit', '-m', 'chore: init'], { env });
}

afterEach(async () => {
  delete process.env.QUORUM_DATA_DIR;
  delete process.env.QUORUM_WORKTREES_DIR;
  delete process.env.QUORUM_PROJECTS_ROOT;
  delete process.env.QUORUM_EMBEDDED_MODE;
  delete process.env.QUORUM_ALLOW_ANY_REPO;
  while (activeServers.length) {
    const srv = activeServers.pop();
    await new Promise((resolve) => srv.close(resolve));
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Quorum Departments & Corporation mode (E1–E4)', () => {
  it('E1 DepartmentStore migrates core dept, enforces guards, toggles members, overrides DNA and supports shared/fork cloning', async () => {
    const tmp = makeTempDir();
    const tp = new TalentPool({ filePath: path.join(tmp, 'talent-pool.json') });
    const hired = await tp.hireEmployee({
      name: 'AI Architect',
      roleId: 'ml_arch',
      alias: '@ml_arch',
      specialty: 'Transformers',
    });
    const tState = hired.state;

    const ds = new DepartmentStore({ filePath: path.join(tmp, 'departments.json') });
    assert.ok(Object.keys(DEPARTMENT_TEMPLATES).length >= 6);
    ds.ensureInitialized(tState);
    assert.equal(ds.listDepartments().length, 1);
    assert.equal(ds.getDefaultDepartment().id, 'dept-core');

    // Cannot delete last remaining department
    assert.throws(() => ds.deleteDepartment('dept-core'), (err) => err.statusCode === 400);

    // Clone in shared mode, customize enabled & localDnaOverride cleanly without touching dept-core
    const trendsDept = ds.cloneDepartment('dept-core', {
      name: 'Ресерч трендов',
      icon: '📈',
      mode: 'shared',
    });
    const nextMembers = trendsDept.members.map((m) =>
      m.roleId === 'ux'
        ? { ...m, enabled: false }
        : m.roleId === 'ml_arch'
          ? { ...m, enabled: true, localDnaOverride: 'Только каузальные метрики без look-ahead' }
          : m
    );
    ds.updateDepartment(trendsDept.id, { members: nextMembers });

    const resolvedTrends = ds.resolveDepartmentRoster(trendsDept.id, tState);
    const resolvedCore = ds.resolveDepartmentRoster('dept-core', tState);

    assert.equal(resolvedTrends.activeEmployees.find((e) => e.roleId === 'ux').enabled, false);
    assert.equal(resolvedCore.activeEmployees.find((e) => e.roleId === 'ux').enabled, true);
    assert.match(resolvedTrends.activeEmployees.find((e) => e.roleId === 'ml_arch').dnaPrompt, /Только каузальные метрики/);
    assert.doesNotMatch(resolvedCore.activeEmployees.find((e) => e.roleId === 'ml_arch').dnaPrompt, /Только каузальные метрики/);

    // Fork clone creates isolated ownerDepartmentId employees in TalentPool
    const forkedMap = await tp.cloneEmployeesForDepartment([hired.employee.id], 'dept-llm');
    const forkedDept = ds.cloneDepartment('dept-core', {
      name: 'LLM Fork',
      targetId: 'dept-llm',
      mode: 'fork',
      clonedEmployeeMap: forkedMap,
    });
    const forkedMember = forkedDept.members.find((m) => m.roleId.startsWith('ml_arch_'));
    assert.ok(forkedMember);
    const reloadedTp = await tp.getState();
    const forkedEmp = reloadedTp.employees.find((e) => e.id === forkedMember.employeeId);
    assert.equal(forkedEmp.ownerDepartmentId, 'dept-llm');
  });

  it('Project creation departments and Multi-Department Lab canvas work together', async () => {
    const tmp = makeTempDir();
    const repoPath = path.join(tmp, 'multi-dept-seed');
    initTempGitRepo(repoPath);
    process.env.QUORUM_DATA_DIR = path.join(tmp, 'data');
    process.env.QUORUM_WORKTREES_DIR = path.join(tmp, 'worktrees');
    process.env.QUORUM_PROJECTS_ROOT = tmp;

    const mockAgy = {
      isAvailable: async () => true,
      listModels: async () => [],
      runPrompt: async () => ({ ok: true, text: 'OK', metrics: {} }),
      getCachedModels: () => ({ cached: true, agyAvailable: true, models: [] }),
      abortAll: () => 0,
    };

    const app = createQuorumApp({ agyClient: mockAgy, skipAgyModelsOnHealth: true });
    await app.hub.getStateSnapshot();
    const server = http.createServer(app.requestHandler);
    activeServers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const deptA = await fetch(`${base}/api/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Аналитика рынка', icon: '📈', templateId: 'trends-rnd' }),
    })
      .then((r) => r.json())
      .then((d) => d.department);
    const deptB = await fetch(`${base}/api/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'R&D Лаборатория', icon: '🧠', templateId: 'llm-rnd' }),
    })
      .then((r) => r.json())
      .then((d) => d.department);

    await fetch(`${base}/api/departments/${deptA.id}/members/hire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roleId: 'webscout', name: 'Веб-разведчик', alias: '@webscout', specialty: 'Поиск в сети' }),
    });
    await fetch(`${base}/api/departments/${deptB.id}/members/hire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roleId: 'ml_arch', name: 'Архитектор нейросетей', alias: '@ml_arch', specialty: 'MoE/BitNet' }),
    });

    const createdProj = await fetch(`${base}/api/projects/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'multi-dept-app',
        description: 'Project with pre-assigned departments',
        template: 'blank',
        departmentIds: [deptA.id, deptB.id],
        defaultDepartmentId: deptB.id,
      }),
    }).then((r) => r.json());
    assert.deepEqual(createdProj.activeProject.departmentIds, [deptA.id, deptB.id]);
    assert.equal(createdProj.activeProject.defaultDepartmentId, deptB.id);

    const createdLab = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Multi Dept R&D',
        goal: 'Combine market insights and LLM R&D',
        contextMode: 'project',
        projectId: createdProj.activeProjectId,
        departmentIds: [deptA.id, deptB.id],
      }),
    }).then((r) => r.json());
    assert.equal(createdLab.ok, true);
    assert.deepEqual(createdLab.session.departmentIds, [deptA.id, deptB.id]);

    const mergedSpec = await app.labEngine._getCustomLabSpecialists(createdLab.session);
    assert.equal(mergedSpec.departments.length, 2);
    assert.ok(mergedSpec.webScouts.some((w) => w.roleId === 'webscout'));
    assert.ok(mergedSpec.reviewers.some((r) => r.roleId === 'ml_arch'));

    const updatedLab = await fetch(`${base}/api/sessions/${createdLab.session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ departmentIds: [deptB.id] }),
    }).then((r) => r.json());
    assert.equal(updatedLab.ok, true);
    assert.deepEqual(updatedLab.session.departmentIds, [deptB.id]);
    assert.equal(updatedLab.session.departmentId, deptB.id);

    // 1. На паузе менять состав отделов разрешено (200), а во время активного выполнения (running) запрещено (409)
    // И кэши (_ctxBlockCache, resume-сессии, metricSchema) должны инвалидироваться при смене отделов/цели на паузе
    app.labEngine._ctxBlockCache.set(`${createdLab.session.id}:0:stale`, 'stale-ctx');
    app.labEngine._leadResumeMap.set(`${createdLab.session.id}::antigravity::m1`, { convId: 'c1', uses: 1 });
    app.labEngine._reviewResumeMap.set(`${createdLab.session.id}::qa::antigravity::m1`, { convId: 'c2', uses: 1 });
    await app.labEngine.store.updateLab(createdLab.session.id, {
      completedCycles: 1,
      status: 'paused',
      metricSchema: [{ key: 'acc', label: 'Accuracy' }],
    });
    const pausedUpdRes = await fetch(`${base}/api/sessions/${createdLab.session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ departmentIds: [deptA.id, deptB.id], criteria: 'Новые критерии проверки' }),
    });
    assert.equal(pausedUpdRes.status, 200);
    const pausedUpdJson = await pausedUpdRes.json();
    assert.deepEqual(pausedUpdJson.session.departmentIds, [deptA.id, deptB.id]);
    assert.deepEqual(pausedUpdJson.session.metricSchema, []);
    assert.equal(app.labEngine._ctxBlockCache.has(`${createdLab.session.id}:0:stale`), false);
    assert.equal(app.labEngine._leadResumeMap.has(`${createdLab.session.id}::antigravity::m1`), false);
    assert.equal(app.labEngine._reviewResumeMap.has(`${createdLab.session.id}::qa::antigravity::m1`), false);

    await app.labEngine.store.updateLab(createdLab.session.id, { status: 'running' });
    const lockedRes = await fetch(`${base}/api/sessions/${createdLab.session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ departmentIds: [deptA.id] }),
    });
    assert.equal(lockedRes.status, 409);
    await app.labEngine.store.updateLab(createdLab.session.id, { status: 'paused' });

    // 2. Глобальные рабочие папки с тегами и создание проекта в выбранном корне
    const workRoot = makeTempDir('quorum-ws-work-');
    const personalRoot = makeTempDir('quorum-ws-personal-');
    initTempGitRepo(path.join(workRoot, 'work-erp'));
    initTempGitRepo(path.join(personalRoot, 'pet-diary'));

    const projectsInit = await fetch(`${base}/api/projects`).then((r) => r.json());
    assert.equal(projectsInit.ok, true);
    assert.ok(Array.isArray(projectsInit.workspaceRoots));

    const badRootRes = await fetch(`${base}/api/settings/workspace-roots`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceRoots: [{ path: path.join(workRoot, 'does-not-exist'), tag: 'Битая', icon: '❌' }],
      }),
    });
    assert.equal(badRootRes.status, 400);

    const savedRoots = await fetch(`${base}/api/settings/workspace-roots`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceRoots: [
          { path: workRoot, tag: 'Работа', icon: '💼' },
          { path: personalRoot, tag: 'Личное', icon: '🏠' },
        ],
      }),
    }).then((r) => r.json());
    assert.equal(savedRoots.ok, true);
    assert.equal(savedRoots.workspaceRoots.length, 2);

    const listedProjects = await fetch(`${base}/api/projects`).then((r) => r.json());
    assert.equal(listedProjects.ok, true);
    const workProj = listedProjects.projects.find((p) => p.name === 'work-erp');
    const petProj = listedProjects.projects.find((p) => p.name === 'pet-diary');
    assert.ok(workProj, 'work-erp должен обнаружиться в рабочей папке');
    assert.ok(petProj, 'pet-diary должен обнаружиться в личной папке');
    assert.equal(workProj.tag, 'Работа');
    assert.equal(workProj.rootIcon, '💼');
    assert.equal(petProj.tag, 'Личное');
    assert.equal(petProj.rootIcon, '🏠');

    const personalRootObj = savedRoots.workspaceRoots.find((r) => r.tag === 'Личное');
    assert.ok(personalRootObj);
    const createdInPersonal = await fetch(`${base}/api/projects/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'my-hobby-bot',
        description: 'Личный пет-проект',
        template: 'blank',
        rootId: personalRootObj.id,
      }),
    });
    assert.equal(createdInPersonal.status, 201);
    const createdInPersonalBody = await createdInPersonal.json();
    assert.ok(createdInPersonalBody.activeProject.repoPath.startsWith(personalRoot));
    const afterCreateProjects = await fetch(`${base}/api/projects`).then((r) => r.json());
    const hobbyProj = afterCreateProjects.projects.find((p) => p.name === 'my-hobby-bot');
    assert.ok(hobbyProj, 'my-hobby-bot должен появиться в списке проектов');
    assert.equal(hobbyProj.tag, 'Личное');
    assert.equal(hobbyProj.rootIcon, '🏠');
  });
});
