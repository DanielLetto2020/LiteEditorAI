import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { writeProjectAdr } from '../src/adr-exporter.mjs';
import {
  createRollingBackup,
  isSafeBackupId,
  listBackups,
  restoreBackup,
} from '../src/backup-manager.mjs';
import { loadConfig } from '../src/config.mjs';
import {
  mergeKnowledgeIntoAgentsMd,
  pruneMissingKeyFiles,
} from '../src/project-knowledge.mjs';
import { scaffoldProjectTemplate } from '../src/project-templates.mjs';
import {
  TalentPool,
} from '../src/talent-pool.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-v4-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Quorum v4 Modules & Security Boundaries', () => {
  it('merges knowledge into AGENTS.md idempotently without duplicating blocks and prunes missing keyFiles', () => {
    const block1 = '# Паспорт\n- Резолвим по фактам';
    const first = mergeKnowledgeIntoAgentsMd('# Project Rules\nKeep clean.', block1);
    const block2 = '# Паспорт\n- Обновлённое правило';
    const second = mergeKnowledgeIntoAgentsMd(first, block2);

    const startMatches = second.match(/<!-- QUORUM_KNOWLEDGE_START -->/g) || [];
    assert.equal(startMatches.length, 1);
    assert.match(second, /Обновлённое правило/);
    assert.doesNotMatch(second, /Резолвим по фактам/);

    const repoDir = makeTempDir();
    fs.writeFileSync(path.join(repoDir, 'keep.js'), '// ok\n', 'utf8');
    const { knowledge, pruned } = pruneMissingKeyFiles(
      { keyFiles: ['keep.js', 'deleted.js'] },
      repoDir
    );
    assert.equal(pruned, 1);
    assert.deepEqual(knowledge.keyFiles, ['keep.js']);
  });

  it('rotates rolling backups cleanly and blocks path traversal on restore', async () => {
    const root = makeTempDir();
    const dataDir = path.join(root, 'data');
    const backupsDir = path.join(root, 'backups');
    fs.mkdirSync(path.join(dataDir, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'projects.json'), '{"v":1}', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'talent-pool.json'), '{"t":1}', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'knowledge', 'p1.json'), '{"k":1}', 'utf8');

    for (let i = 0; i < 4; i++) {
      await createRollingBackup({ dataDir, backupsDir, maxSnapshots: 2, label: `b${i}` });
      await new Promise((r) => setTimeout(r, 8));
    }

    const list = await listBackups({ backupsDir });
    assert.equal(list.length, 2);

    assert.equal(isSafeBackupId('../evil'), false);
    assert.equal(isSafeBackupId('snap-ok_1'), true);
    await assert.rejects(
      () => restoreBackup({ backupId: '../etc/passwd', dataDir, backupsDir }),
      /Недопустимый идентификатор бэкапа/
    );

    fs.writeFileSync(path.join(dataDir, 'projects.json'), '{"v":999}', 'utf8');
    await restoreBackup({ backupId: list[0].id, dataDir, backupsDir });
    assert.equal(fs.readFileSync(path.join(dataDir, 'projects.json'), 'utf8'), '{"v":1}');
  });

  it('supports DNA editor, presets, snapshot export/import, blind duel formatting and templates', async () => {
    const dir = makeTempDir();
    const pool = new TalentPool({ filePath: path.join(dir, 'talent-pool.json') });
    let state = await pool.getState();
    const ux = state.activeEmployees.find((e) => e.roleId === 'ux');

    const updated = await pool.updateEmployeeDna(ux.id, {
      specialty: 'Мобильный UX',
      dnaPrompt: 'Всегда проверяй ширину 320px',
      clearLessons: true,
    });
    assert.equal(updated.employee.specialty, 'Мобильный UX');

    const presetRes = await pool.applyTeamPreset('web-studio');
    assert.equal(presetRes.preset, 'web-studio');
    assert.ok(presetRes.state.activeEmployees.some((e) => e.alias === '@seo'));

    const snap = await pool.exportSnapshot();
    const imported = await pool.importSnapshot(snap);
    assert.ok(imported.activeEmployees.some((e) => e.isChairman));

    const tplDir = path.join(dir, 'tpl-site');
    fs.mkdirSync(tplDir, { recursive: true });
    const tpl = await scaffoldProjectTemplate(tplDir, {
      templateId: 'static-web',
      displayName: 'TestCafe <script>alert(1)</script>',
      description: 'Demo "quote"',
    });
    assert.equal(tpl.verifyCommand, 'node --check js/app.js');
    assert.ok(fs.existsSync(path.join(tplDir, 'index.html')));
    const html = fs.readFileSync(path.join(tplDir, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

    // Python template safely serializes displayName
    const pyDir = path.join(dir, 'tpl-py');
    await scaffoldProjectTemplate(pyDir, {
      templateId: 'python-app',
      displayName: 'Evil");import os#',
    });
    const pyMain = fs.readFileSync(path.join(pyDir, 'src', 'main.py'), 'utf8');
    assert.ok(pyMain.includes('"Evil\\");import os#"'));
  });

  it('includes labs.json in backups and preserves zero env thresholds in config', async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, 'data');
    const backupsDir = path.join(dir, 'backups');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'projects.json'), '{"v":1}');
    fs.writeFileSync(path.join(dataDir, 'labs.json'), '{"labs":{"l1":{"id":"l1"}}}');

    const snap = await createRollingBackup({ dataDir, backupsDir, label: 'full' });
    assert.ok(snap.files.includes('labs.json'));

    fs.writeFileSync(path.join(dataDir, 'labs.json'), '{"corrupt":true}');
    await restoreBackup({ backupId: snap.id, dataDir, backupsDir });
    assert.equal(fs.readFileSync(path.join(dataDir, 'labs.json'), 'utf8'), '{"labs":{"l1":{"id":"l1"}}}');

    // Wave B #12: writeProjectAdr rejects missing repoPath & storageDir instead of writing into process.cwd()
    await assert.rejects(
      () => writeProjectAdr({ title: 'No root ADR', decision: 'Fail cleanly' }),
      (err) => err?.statusCode === 400
    );

    // Wave B #28: numeric 0 env thresholds in config.mjs are preserved (not coerced to 2048)
    const prevGpuMin = process.env.QUORUM_GPU_MIN_FREE_MB;
    const prevRamMin = process.env.QUORUM_MIN_FREE_RAM_MB;
    process.env.QUORUM_GPU_MIN_FREE_MB = '0';
    process.env.QUORUM_MIN_FREE_RAM_MB = '0';
    try {
      const cfg0 = loadConfig();
      assert.equal(cfg0.gpuMinFreeMb, 0);
      assert.equal(cfg0.minFreeRamMb, 0);
    } finally {
      if (prevGpuMin === undefined) delete process.env.QUORUM_GPU_MIN_FREE_MB;
      else process.env.QUORUM_GPU_MIN_FREE_MB = prevGpuMin;
      if (prevRamMin === undefined) delete process.env.QUORUM_MIN_FREE_RAM_MB;
      else process.env.QUORUM_MIN_FREE_RAM_MB = prevRamMin;
    }
  });
});
