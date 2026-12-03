import { spawn } from 'node:child_process';
import { trackProcessGroup, untrackProcessGroup } from './resource-scheduler.mjs';

/**
 * Запускает процесс в отдельной группе (на POSIX) с поддержкой таймаута и AbortSignal,
 * гарантированно убивая всю процесс-группу через SIGKILL.
 */
export function execWithProcessGroupKill(
  cmd,
  args = [],
  { cwd = process.cwd(), env = process.env, timeout = 90000, maxBuffer = 1024 * 1024, signal = null } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Операция прервана (AbortError)');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (child?.pid) trackProcessGroup(child.pid);
    } catch (spawnErr) {
      reject(spawnErr);
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let totalBytes = 0;
    let settled = false;
    let timer = null;

    const killGroup = () => {
      if (!child?.pid) return;
      if (process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // fallback to single process kill
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // already dead
      }
    };

    const cleanup = () => {
      if (child?.pid) untrackProcessGroup(child.pid);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(res);
    };

    const appendChunk = (arr, chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (totalBytes >= maxBuffer) return;
      const avail = maxBuffer - totalBytes;
      const slice = buf.length > avail ? buf.subarray(0, avail) : buf;
      arr.push(slice);
      totalBytes += slice.length;
    };

    child.stdout?.on('data', (c) => appendChunk(outChunks, c));
    child.stderr?.on('data', (c) => appendChunk(errChunks, c));

    const onAbort = () => {
      killGroup();
      const abortErr = new Error('Операция прервана (AbortError)');
      abortErr.name = 'AbortError';
      finish(abortErr);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (Number(timeout) > 0) {
      timer = setTimeout(() => {
        killGroup();
        const tErr = new Error(`Команда ${cmd} превысила таймаут ${timeout}ms`);
        tErr.code = 'ETIMEDOUT';
        tErr.killed = true;
        tErr.stdout = Buffer.concat(outChunks).toString('utf8');
        tErr.stderr = Buffer.concat(errChunks).toString('utf8');
        finish(tErr);
      }, timeout);
      timer.unref?.();
    }

    child.on('error', (err) => {
      err.stdout = Buffer.concat(outChunks).toString('utf8');
      err.stderr = Buffer.concat(errChunks).toString('utf8');
      finish(err);
    });

    child.on('close', (code, sig) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) {
        finish(null, { stdout, stderr });
      } else {
        const exitErr = new Error(
          `Command failed (${code ?? sig}): ${cmd} ${args.join(' ')}\n${stderr || stdout}`.trim()
        );
        exitErr.code = code;
        exitErr.signal = sig;
        exitErr.stdout = stdout;
        exitErr.stderr = stderr;
        finish(exitErr);
      }
    });
  });
}
