import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Shared home: ~/.cracked (override with CRACKED_HOME, used by tests and sandboxes). */
export function crackedHome(): string {
  const override = process.env.CRACKED_HOME;
  return override && override.trim() ? path.resolve(expandHome(override.trim())) : path.join(os.homedir(), '.cracked');
}

/** This app's own state directory: ~/.cracked/agent (override with CRACKED_STATE_DIR). */
export function defaultStateDir(home = crackedHome()): string {
  const override = process.env.CRACKED_STATE_DIR;
  return override && override.trim() ? path.resolve(expandHome(override.trim())) : path.join(home, 'agent');
}

/** Where the API key lives unless CRACKED_API_KEY is set. */
export function keyFilePath(): string {
  return path.join(os.homedir(), '.config', 'cracked', 'key');
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Walk up from `start` to the first directory containing `.git`; undefined if none. */
function findGitDir(start: string): string | undefined {
  let dir = start;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The git root for `cwd`: walk the path as given, then (like git) its symlink-resolved form. */
function gitRootOf(cwd: string): string | undefined {
  const abs = path.resolve(cwd);
  const found = findGitDir(abs);
  if (found) return found;
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch {
    return undefined;
  }
  return real === abs ? undefined : findGitDir(real);
}

/** The nearest ancestor containing `.git` (a dir, or a file for worktrees), else the cwd itself. */
export function findProjectRoot(cwd: string): string {
  return gitRootOf(cwd) ?? path.resolve(cwd);
}

/** True if `cwd` sits inside a git work tree (cheap filesystem check, no subprocess). */
export function isGitRepo(cwd: string): boolean {
  return gitRootOf(cwd) !== undefined;
}

/** Write a file atomically: temp file in the same directory, then rename over the target. */
export function writeFileAtomic(target: string, data: string, mode?: number): void {
  // Write through a symlink (e.g. a dotfiles-managed settings.json) rather than replacing it,
  // and keep an existing file's permissions when no mode is given.
  let file = target;
  try {
    file = fs.realpathSync(target);
    if (mode === undefined) mode = fs.statSync(file).mode & 0o7777;
  } catch {
    /* new file */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw err;
  }
}

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 10_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn` while holding `<target>.lock`, so read-modify-write cycles on a file shared by several
 * cracked processes (settings) do not lose each other's changes. A lock older than 10 seconds or held
 * by a dead process is broken; after 5 seconds of waiting `fn` runs anyway (locking is best effort).
 */
export function withFileLock<T>(target: string, fn: () => T): T {
  const lock = `${target}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
  } catch {
    /* fn will report the real problem */
  }
  while (!held) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      held = true;
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') break; // unwritable directory: run without the lock
    }
    try {
      const owner = Number(fs.readFileSync(lock, 'utf8').trim());
      const age = Date.now() - fs.statSync(lock).mtimeMs;
      let alive = true;
      try {
        if (owner > 0) process.kill(owner, 0);
      } catch (e: any) {
        alive = e?.code === 'EPERM';
      }
      if (age > LOCK_STALE_MS || !alive) {
        fs.unlinkSync(lock);
        continue;
      }
    } catch {
      continue; // released between our checks
    }
    if (Date.now() > deadline) break;
    sleepSync(15);
  }
  try {
    return fn();
  } finally {
    if (held) {
      try {
        fs.unlinkSync(lock);
      } catch {
        /* already gone */
      }
    }
  }
}
