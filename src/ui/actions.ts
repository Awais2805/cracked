/** Side-effecting helpers used by the UI: bash mode, memory mode, the status-line command. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_OUT = 30_000;

export interface BashResult {
  stdout: string;
  stderr: string;
  code: number | null;
  interrupted: boolean;
}

/** Run a shell command in `cwd` (bash mode). Never rejects. */
export function runBash(command: string, cwd: string, signal: AbortSignal, timeoutMs = 120_000): Promise<BashResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let interrupted = false;
    let child: ReturnType<typeof spawn>;
    try {
      const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/sh';
      child = spawn(shell, ['-c', command], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ stdout: '', stderr: String((e as Error).message), code: 127, interrupted: false });
      return;
    }
    const cap = (s: string, add: string) => (s.length > MAX_OUT ? s : (s + add).slice(0, MAX_OUT + 1));
    child.stdout?.on('data', (d) => (stdout = cap(stdout, d.toString())));
    child.stderr?.on('data', (d) => (stderr = cap(stderr, d.toString())));
    const kill = () => {
      interrupted = true;
      try {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 1500).unref();
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(kill, timeoutMs);
    signal.addEventListener('abort', kill, { once: true });
    child.on('error', (e) => {
      stderr += String(e.message);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      const trunc = (s: string) => (s.length > MAX_OUT ? s.slice(0, MAX_OUT) + '\n… (output truncated)' : s);
      resolve({ stdout: trunc(stdout), stderr: trunc(stderr), code, interrupted });
    });
  });
}

/** The user message added to the agent context after a bash-mode command. */
export function bashContextMessage(command: string, r: BashResult): string {
  let s = `<bash-input>${command}</bash-input>\n<bash-stdout>${r.stdout.replace(/\n+$/, '')}</bash-stdout>`;
  if (r.stderr.trim()) s += `\n<bash-stderr>${r.stderr.replace(/\n+$/, '')}</bash-stderr>`;
  if (r.code !== 0 && r.code !== null) s += `\n<bash-exit-code>${r.code}</bash-exit-code>`;
  return s;
}

/** Append a bullet to <cwd>/CRACKED.md, creating it if needed. Returns the file path. */
export function appendMemory(cwd: string, note: string): string {
  const file = path.join(cwd, 'CRACKED.md');
  const text = note.trim().replace(/\s*\n\s*/g, ' ');
  let prefix = '';
  if (fs.existsSync(file)) {
    const cur = fs.readFileSync(file, 'utf8');
    if (cur.length && !cur.endsWith('\n')) prefix = '\n';
  } else {
    prefix = '# Project notes\n\n';
  }
  fs.appendFileSync(file, `${prefix}- ${text}\n`);
  return file;
}

/** Run the user's status-line command with the session JSON on stdin; resolves to its first line. */
export function runStatusLine(command: string, payload: unknown, cwd: string, timeoutMs = 3000): Promise<string | null> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      const child = spawn('sh', ['-c', command], { cwd, env: process.env, stdio: ['pipe', 'pipe', 'ignore'] });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(null);
      }, timeoutMs);
      child.stdout?.on('data', (d) => {
        out += d.toString();
        if (out.length > 4096) out = out.slice(0, 4096);
      });
      child.on('error', () => finish(null));
      child.on('close', () => {
        clearTimeout(timer);
        const line = out.split('\n').find((l) => l.trim()) ?? '';
        finish(line.replace(/\r/g, ''));
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify(payload));
    } catch {
      finish(null);
    }
  });
}
