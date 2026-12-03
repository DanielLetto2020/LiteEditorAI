#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QUORUM_ROOT_DIR = path.resolve(__dirname, '..');

const PROTECTED_CORE_PATHS = [
  'scripts/self-verify.mjs',
  'scripts/mutation-test.mjs',
  'src/agy-client.mjs',
  'src/config.mjs',
  'src/backup-manager.mjs',
];

function findProtectedCoreViolations(changedFiles = []) {
  const protectedSet = new Set(PROTECTED_CORE_PATHS);
  const violations = new Set();
  for (const raw of changedFiles) {
    const stripped = String(raw || '')
      .trim()
      .replace(/^(?:[MADRCU?!]{1,2}\s+)/, '');
    if (!stripped) continue;
    const parts = stripped.includes(' -> ') ? stripped.split(/\s+->\s+/) : [stripped];
    for (const part of parts) {
      const cleaned = String(part || '')
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .replace(/^\.\//, '')
        .replace(/\\/g, '/');
      if (cleaned === '..' || cleaned.startsWith('../') || protectedSet.has(cleaned)) {
        violations.add(cleaned);
      }
    }
  }
  return [...violations];
}

function findGitRootUpwards(startDir) {
  let cur = path.resolve(String(startDir || ''));
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return '';
    cur = parent;
  }
}

const execFileAsync = promisify(execFile);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function listJsFiles(dir, exts = ['.mjs', '.js']) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await listJsFiles(full, exts)));
    } else if (exts.some((ext) => ent.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Outside Judge: independent verification harness for self-evolution worktrees.
 */
export async function runSelfVerify({
  worktreePath,
  repoDir = worktreePath,
  uiAudit = false,
  runTargetedMutations = true,
  strictProtected = false,
  changedFilesOverride = null,
} = {}) {
  const targetDir = path.resolve(String(worktreePath || QUORUM_ROOT_DIR));
  const strictMode =
    strictProtected ||
    process.argv.includes('--strict-protected') ||
    process.argv.includes('--worktree');
  const checks = [];

  // 1. Protected Core check (against main/HEAD if git repo, supporting monorepo subdir)
  let protectedViolations = [];
  let changedFilesClean = [];
  let currentBranch = '';
  let gitRoot = '';
  try {
    const gitEnv = { ...process.env, LC_ALL: 'C' };
    gitRoot = findGitRootUpwards(targetDir);
    if (gitRoot) {
      currentBranch = await execFileAsync('git', ['-C', gitRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        env: gitEnv,
        timeout: 4000,
      })
        .then((r) => String(r.stdout || '').trim())
        .catch(() => '');
      const relSubdir = path.relative(gitRoot, targetDir).replace(/\\/g, '/');
      const hasMainBranch = await execFileAsync('git', ['-C', gitRoot, 'rev-parse', '--verify', '--quiet', 'refs/heads/main'], {
        env: gitEnv,
        timeout: 4000,
      })
        .then(() => true)
        .catch(() => false);
      const diffRes = hasMainBranch
        ? await execFileAsync('git', ['-C', gitRoot, 'diff', '--name-only', 'main..HEAD'], { env: gitEnv, timeout: 6000 })
        : { stdout: '' };
      const statusRes = await execFileAsync('git', ['-C', gitRoot, 'status', '--short'], { env: gitEnv, timeout: 6000 });
      const changed = [
        ...String(diffRes.stdout || '').split(/\r?\n/),
        ...String(statusRes.stdout || '').split(/\r?\n/),
      ].filter(Boolean);
      const prefix = relSubdir ? `${relSubdir}/` : '';
      changedFilesClean = [
        ...new Set(
          changed
            .concat(Array.isArray(changedFilesOverride) ? changedFilesOverride : [])
            .map((line) => {
              let p = String(line || '')
                .trim()
                .replace(/^(?:[MADRCU?!]{1,2}\s+)/, '')
                .replace(/^"(.*)"$/, '$1')
                .replace(/^\.\//, '')
                .replace(/\\/g, '/');
              if (prefix) {
                if (p.startsWith(prefix)) p = p.slice(prefix.length);
                else if (p && !p.startsWith('../') && p !== '..') p = `../${p}`;
              }
              return p;
            })
        ),
      ].filter(Boolean);
      protectedViolations = findProtectedCoreViolations(changedFilesClean);
    } else if (Array.isArray(changedFilesOverride) && changedFilesOverride.length > 0) {
      changedFilesClean = [...new Set(changedFilesOverride.map((f) => String(f || '').trim()).filter(Boolean))];
      protectedViolations = findProtectedCoreViolations(changedFilesClean);
    }
    const enforceStrict = strictMode || currentBranch === 'quorum/self-evolve';
    checks.push({
      id: 'protected_core',
      label: 'Защищённое ядро (Protected Core)',
      ok: enforceStrict ? protectedViolations.length === 0 : true,
      detail: protectedViolations.length
        ? `${enforceStrict ? 'Затронуты защищённые файлы' : 'Информационно (не self-evolve ветка)'}: ${protectedViolations.join(', ')}`
        : 'Защищённые файлы не изменялись',
    });
  } catch (err) {
    checks.push({
      id: 'protected_core',
      label: 'Защищённое ядро (Protected Core)',
      ok: false,
      detail: err.message,
    });
  }

  // 2. Zero external server dependencies check
  try {
    const pkgPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf8'));
      const deps = Object.keys(pkg.dependencies || {});
      checks.push({
        id: 'no_server_deps',
        label: 'Стек без внешних серверных зависимостей',
        ok: deps.length === 0,
        detail: deps.length === 0 ? '0 внешних npm-зависимостей' : `Найдены dependencies: ${deps.join(', ')}`,
      });
    } else {
      checks.push({ id: 'no_server_deps', label: 'Стек без внешних серверных зависимостей', ok: false, detail: 'package.json не найден' });
    }
  } catch (err) {
    checks.push({ id: 'no_server_deps', label: 'Стек без внешних серверных зависимостей', ok: false, detail: err.message });
  }

  // 3. Syntax check of src/ and public/
  try {
    const files = [
      ...(await listJsFiles(path.join(targetDir, 'src'))),
      ...(await listJsFiles(path.join(targetDir, 'public'))),
    ];
    for (const file of files) {
      await execFileAsync(process.execPath, ['--check', file], { timeout: 5000 });
    }
    checks.push({
      id: 'syntax_check',
      label: 'Синтаксис JS/ESM (node --check)',
      ok: files.length > 0,
      detail: `Проверено файлов: ${files.length}`,
    });
  } catch (err) {
    checks.push({
      id: 'syntax_check',
      label: 'Синтаксис JS/ESM (node --check)',
      ok: false,
      detail: err.stderr || err.message,
    });
  }

  // 4. Automated test suite (if present)
  const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'quorum-judge-'));
  const testsDir = path.join(targetDir, 'tests');
  if (fs.existsSync(testsDir)) {
    const testFiles = await listJsFiles(testsDir, ['.test.mjs']);
    if (testFiles.length > 0) {
      try {
        const unitEnv = { ...process.env, LC_ALL: 'C', QUORUM_DATA_DIR: tmpDataDir, QUORUM_AUTH_TOKEN: '' };
        await execFileAsync(process.execPath, ['--test', ...testFiles], {
          cwd: targetDir,
          timeout: 45000,
          env: unitEnv,
        });
        checks.push({
          id: 'unit_tests',
          label: 'Автотесты (node --test)',
          ok: true,
          detail: `Пройдено тестовых файлов: ${testFiles.length}`,
        });
      } catch (err) {
        checks.push({
          id: 'unit_tests',
          label: 'Автотесты (node --test)',
          ok: false,
          detail: String(err.stdout || err.stderr || err.message).slice(-500),
        });
      }
    }
  }

  // 4b. Host IPC & Service tests in LiteEditor monorepo (if present)
  const hostTestFile = gitRoot ? path.join(gitRoot, 'test', 'quorum-service.test.js') : '';
  if (hostTestFile && fs.existsSync(hostTestFile)) {
    try {
      const hostEnv = { ...process.env, LC_ALL: 'C', QUORUM_AUTH_TOKEN: '' };
      delete hostEnv.NODE_TEST_CONTEXT;
      const { stdout } = await execFileAsync(process.execPath, [hostTestFile], {
        cwd: gitRoot,
        timeout: 20000,
        env: hostEnv,
      });
      const lastLine = String(stdout || '').trim().split(/\r?\n/).pop() || 'ok';
      checks.push({
        id: 'host_bridge_tests',
        label: 'Контракт хоста LiteEditor (quorum-service.test.js)',
        ok: true,
        detail: lastLine.slice(0, 140),
      });
    } catch (err) {
      checks.push({
        id: 'host_bridge_tests',
        label: 'Контракт хоста LiteEditor (quorum-service.test.js)',
        ok: false,
        detail: String(err.stdout || err.stderr || err.message).slice(-400),
      });
    }
  }

  // 5. Ephemeral smoke server check on random free port + isolated temp dataDir
  let smokeProc = null;
  try {
    const port = await getFreePort();
    const smokeToken = `smoke-${crypto.randomUUID()}`;
    smokeProc = spawn(process.execPath, [path.join(targetDir, 'src', 'server.mjs')], {
      cwd: targetDir,
      env: {
        ...process.env,
        QUORUM_HOST: '127.0.0.1',
        QUORUM_PORT: String(port),
        QUORUM_DATA_DIR: tmpDataDir,
        QUORUM_EMBEDDED_MODE: '1',
        QUORUM_AUTH_TOKEN: smokeToken,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let errTail = '';
    smokeProc.stderr.on('data', (c) => {
      errTail = (errTail + String(c)).slice(-400);
    });

    const smokeHeaders = { 'x-quorum-token': smokeToken };
    let ready = false;
    for (let i = 0; i < 15; i++) {
      if (smokeProc.exitCode !== null) break;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
          headers: smokeHeaders,
          signal: AbortSignal.timeout(700),
        });
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    if (!ready) {
      throw new Error(`Сервер не поднялся на :${port}: ${errTail || 'timeout'}`);
    }

    const [healthRes, stateRes, htmlRes, cssRes, appRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/api/health`, { headers: smokeHeaders }),
      fetch(`http://127.0.0.1:${port}/api/state`, { headers: smokeHeaders }),
      fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(smokeToken)}`, { headers: smokeHeaders }),
      fetch(`http://127.0.0.1:${port}/styles.css`, { headers: smokeHeaders }),
      fetch(`http://127.0.0.1:${port}/app.js`, { headers: smokeHeaders }),
    ]);

    const healthJson = await healthRes.json();
    const stateJson = await stateRes.json();
    if (!healthJson.ok || !stateJson.ok || !htmlRes.ok || !cssRes.ok || !appRes.ok) {
      throw new Error('Один из smoke-эндпоинтов вернул ошибку');
    }

    checks.push({
      id: 'ephemeral_smoke',
      label: 'Изолированный запуск и HTTP smoke-тест',
      ok: true,
      detail: `Порт :${port}, health/state/UI отдаются штатно`,
    });
  } catch (err) {
    checks.push({
      id: 'ephemeral_smoke',
      label: 'Изолированный запуск и HTTP smoke-тест',
      ok: false,
      detail: err.message,
    });
  } finally {
    if (smokeProc && smokeProc.exitCode === null) {
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            smokeProc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 1800);
        const hardTimer = setTimeout(resolve, 2500);
        smokeProc.once('exit', () => {
          clearTimeout(killTimer);
          clearTimeout(hardTimer);
          resolve();
        });
        try {
          smokeProc.kill('SIGTERM');
        } catch {
          clearTimeout(killTimer);
          clearTimeout(hardTimer);
          resolve();
        }
      });
    }
    await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
  }

  // 6. Targeted mutation tests for changed files
  const mutScript = path.join(targetDir, 'scripts', 'mutation-test.mjs');
  const codeFilesChanged = changedFilesClean.filter((f) => /^(?:src|public|scripts)\//.test(f));
  if (runTargetedMutations && process.env.QUORUM_IN_MUTATION_TEST !== '1' && fs.existsSync(mutScript)) {
    if (!codeFilesChanged.length) {
      checks.push({
        id: 'targeted_mutations',
        label: 'Таргетные мутационные тесты (mutation-test)',
        ok: true,
        detail: 'Нет изменённых файлов с мутантами',
      });
    } else {
      try {
        const mutEnv = { ...process.env, LC_ALL: 'C', QUORUM_IN_MUTATION_TEST: '1', QUORUM_AUTH_TOKEN: '' };
        delete mutEnv.NODE_TEST_CONTEXT;
        const { stdout } = await execFileAsync(
          process.execPath,
          [mutScript, `--files=${codeFilesChanged.join(',')}`],
          { cwd: targetDir, timeout: 180000, env: mutEnv }
        );
        const lastLine = String(stdout || '').trim().split(/\r?\n/).pop() || '100%';
        checks.push({
          id: 'targeted_mutations',
          label: 'Таргетные мутационные тесты (mutation-test)',
          ok: true,
          detail: lastLine.slice(0, 140),
        });
      } catch (mutErr) {
        checks.push({
          id: 'targeted_mutations',
          label: 'Таргетные мутационные тесты (mutation-test)',
          ok: false,
          detail: String(mutErr.stdout || mutErr.stderr || mutErr.message).slice(-400),
        });
      }
    }
  }

  const failed = checks.filter((c) => !c.ok);
  const onlyProtectedViolation =
    failed.length === 1 && failed[0].id === 'protected_core' && protectedViolations.length > 0;

  return {
    ok: failed.length === 0,
    onlyProtectedViolation,
    worktreePath: targetDir,
    repoDir,
    checkedAt: new Date().toISOString(),
    checks,
    summary: failed.length === 0 ? 'Все проверки пройдены' : failed.map((f) => `${f.label}: ${f.detail}`).join(' | '),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const idx = process.argv.indexOf('--worktree');
  const wt = idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : undefined;
  runSelfVerify({ worktreePath: wt })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
