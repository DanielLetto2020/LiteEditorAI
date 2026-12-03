import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  MAX_STRIKES,
  TalentPool,
  applyEvaluation,
  createInitialEmployees,
  spawnNextGeneration,
} from '../src/talent-pool.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-talent-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('TalentPool & Evolutionary Rating System', () => {
  it('initializes core roles with researcher and backups for non-chairmen only', () => {
    const emps = createInitialEmployees();
    const lead = emps.filter((e) => e.roleId === 'lead');
    const researcher = emps.filter((e) => e.roleId === 'researcher');
    const ux = emps.filter((e) => e.roleId === 'ux');

    assert.equal(lead.length, 1);
    assert.equal(lead[0].isChairman, true);
    assert.equal(researcher.length, 2);
    assert.equal(ux.length, 2);
    assert.ok(ux.some((e) => e.status === 'active') && ux.some((e) => e.status === 'backup'));
  });

  it('retires employee after 3 strikes, protects chairman, promotes backup and spawns Gen #2', async () => {
    const dir = makeTempDir();
    const pool = new TalentPool({ filePath: path.join(dir, 'talent-pool.json') });
    let state = await pool.getState();

    // Chairman Neon never accumulates strikes or gets retired
    const lead = state.activeEmployees.find((e) => e.roleId === 'lead');
    let leadCheck = lead;
    for (let i = 0; i < 4; i++) {
      const applied = applyEvaluation(leadCheck, { delta: -30, strike: true, reason: 'Тест защиты' });
      leadCheck = applied.employee;
      assert.equal(applied.retired, false);
      assert.equal(leadCheck.strikes, 0);
    }

    // UX specialist gets 3 strikes -> backup promoted + Gen #2 spawned with lessons learned
    const uxPrimary = state.activeEmployees.find((e) => e.roleId === 'ux');
    await pool.recordOutcome(uxPrimary.id, { delta: -8, strike: true, reason: 'Игнор мобильного брейкпоинта' });
    await pool.recordOutcome(uxPrimary.id, { delta: -8, strike: true, reason: 'Низкий контраст кнопок' });
    const third = await pool.recordOutcome(uxPrimary.id, { delta: -10, strike: true, reason: 'Пустой отчёт' });

    assert.equal(third.retired, true);
    assert.ok(third.events.some((e) => e.type === 'backup_promoted'));
    assert.ok(third.events.some((e) => e.type === 'spawned_generation'));

    state = await pool.getState();
    const newPrimary = state.activeEmployees.find((e) => e.roleId === 'ux');
    const newBackup = state.backups.find((e) => e.roleId === 'ux');
    assert.notEqual(newPrimary.id, uxPrimary.id);
    assert.equal(newPrimary.slot, 'primary');
    assert.ok(newBackup);
    assert.equal(newBackup.generation, 2);
    assert.match(newBackup.dnaPrompt, /Пустой отчёт/);

    const gen3 = spawnNextGeneration({ ...newBackup, lessonsLearned: ['Потерял фокус'] });
    assert.equal(gen3.generation, 3);
    assert.match(gen3.dnaPrompt, /Потерял фокус/);
    assert.equal(MAX_STRIKES, 3);
  });

  it('supports hiring proposals and manual/temp hiring', async () => {
    const dir = makeTempDir();
    const pool = new TalentPool({ filePath: path.join(dir, 'talent-pool.json') });

    const propRes = await pool.createHireProposal({
      name: 'Инженер Perf',
      roleId: 'perf',
      alias: '@perf',
      reason: 'Профилирование узких мест',
      temporary: true,
    });
    assert.equal(propRes.proposal.status, 'pending');

    const approved = await pool.decideProposal(propRes.proposal.id, 'approve');
    assert.equal(approved.hired.alias, '@perf');
    assert.equal(approved.hired.status, 'temp');

    const kept = await pool.finalizeTempEmployee(approved.hired.id, 'keep');
    assert.equal(kept.employee.status, 'active');
  });

  it('supports toggling enabled flag on non-chairman specialists and clamping maxActiveEmployees up to 24', async () => {
    const dir = makeTempDir();
    const pool = new TalentPool({ filePath: path.join(dir, 'talent-toggle.json') });

    const initial = await pool.getState();
    assert.equal(initial.settings.maxActiveEmployees, 16);
    assert.ok(initial.activeEmployees.every((e) => e.enabled === true));

    const hired = await pool.hireEmployee({
      name: 'FMCG Аналитик',
      roleId: 'fmcg',
      alias: '@fmcg',
      specialty: 'Ритейл',
      withBackup: false,
    });
    assert.equal(hired.employee.enabled, true);

    const disabledRes = await pool.updateEmployeeDna(hired.employee.id, { enabled: false });
    assert.equal(disabledRes.employee.enabled, false);
    assert.equal(disabledRes.state.activeEmployees.find((e) => e.id === hired.employee.id)?.enabled, false);
    assert.equal(disabledRes.state.history[0].type, 'enabled_toggled');

    const reEnabledRes = await pool.updateEmployeeDna(hired.employee.id, { enabled: true });
    assert.equal(reEnabledRes.employee.enabled, true);

    const lead = initial.activeEmployees.find((e) => e.isChairman);
    const leadPatch = await pool.updateEmployeeDna(lead.id, { enabled: false });
    assert.equal(leadPatch.employee.enabled, true);

    const updatedSettings = await pool.updateSettings({ maxActiveEmployees: 30 });
    assert.equal(updatedSettings.settings.maxActiveEmployees, 24);
  });

  it('decays strikes after 5 clean runs, preserves wasTemp, deduplicates @alias, and keeps proposal pending on overflow', async () => {
    const dir = makeTempDir();
    const pool = new TalentPool({ filePath: path.join(dir, 'talent-b4.json') });
    const state0 = await pool.getState();

    // 5 clean runs decay 1 strike
    let emp = { ...state0.activeEmployees.find((e) => e.roleId === 'ux'), strikes: 1, cleanStreak: 0 };
    for (let i = 0; i < 4; i += 1) {
      emp = applyEvaluation(emp, { delta: 1, strike: false }, { maxStrikes: MAX_STRIKES }).employee;
    }
    assert.equal(emp.strikes, 1);
    emp = applyEvaluation(emp, { delta: 1, strike: false }, { maxStrikes: MAX_STRIKES }).employee;
    assert.equal(emp.strikes, 0);

    // @alias deduplication on hireEmployee
    const h1 = await pool.hireEmployee({ name: 'Спец Один', roleId: 'spec1', alias: '@spec', withBackup: false });
    const h2 = await pool.hireEmployee({ name: 'Спец Два', roleId: 'spec2', alias: '@spec', withBackup: false });
    assert.equal(h1.employee.alias, '@spec');
    assert.equal(h2.employee.alias, '@spec_2');

    // temp retirement preserves wasTemp -> promoted backup stays 'temp'
    const tempHired = await pool.hireEmployee({
      name: 'Временный Аудитор',
      roleId: 'tmpaudit',
      alias: '@tmpaudit',
      temporary: true,
      withBackup: true,
    });
    assert.equal(tempHired.employee.status, 'temp');
    await pool.recordOutcome(tempHired.employee.id, { delta: -5, strike: true, reason: 's1' });
    await pool.recordOutcome(tempHired.employee.id, { delta: -5, strike: true, reason: 's2' });
    const s3 = await pool.recordOutcome(tempHired.employee.id, { delta: -5, strike: true, reason: 's3' });
    assert.equal(s3.retired, true);
    const promoted = s3.events.find((e) => e.type === 'backup_promoted')?.employee;
    assert.equal(promoted?.status, 'temp');

    // Wave B #26: cloneEmployeesForDepartment preserves provider/model; decideProposal limit overflow keeps proposal 'pending'
    const pool2 = new TalentPool(path.join(makeTempDir(), 'talent-pool.json'));
    const customEmp = await pool2.hireEmployee({
      name: 'Codex Expert',
      roleId: 'codexexpert',
      alias: '@codexexp',
      withBackup: false,
      provider: 'codex',
      model: 'gpt-5.3-codex',
    });
    const clonedMap = await pool2.cloneEmployeesForDepartment([customEmp.employee.id], 'dept-forked');
    const clonedEmp = clonedMap[customEmp.employee.id];
    assert.equal(clonedEmp.provider, 'codex');
    assert.equal(clonedEmp.model, 'gpt-5.3-codex');

    const propRes = await pool2.createHireProposal({
      name: 'Overflow Candidate',
      roleId: 'overflowrole',
      alias: '@overflow',
      reason: 'Need extra hands',
    });
    const propId = propRes.proposal.id;
    for (let k = 0; k < 20; k += 1) {
      try {
        await pool2.hireEmployee({ name: `Filler ${k}`, roleId: `fill_${k}`, alias: `@fill_${k}`, withBackup: false });
      } catch {
        break;
      }
    }
    await assert.rejects(() => pool2.decideProposal(propId, 'approve'));
    const afterFail = await pool2._loadRaw();
    const storedProp = afterFail.proposals.find((p) => p.id === propId);
    assert.equal(storedProp.status, 'pending', 'failed decideProposal must not leave proposal stuck as approved');
  });
});
