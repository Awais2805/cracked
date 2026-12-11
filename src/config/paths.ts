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

/** The nearest ancestor containing `.git` (a dir, or a file for worktrees), else the cwd itself. */
export function findProjectRoot(cwd: string): string {
  let dir = path.resolve(cwd);
  for (;;) {
    try {
      fs.statSync(path.join(dir, '.git'));
      return dir;
    } catch {
      /* keep walking */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(cwd);
    dir = parent;
  }
}

/** True if `cwd` sits inside a git work tree (cheap filesystem check, no subprocess). */
export function isGitRepo(cwd: string): boolean {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** Write a file atomically: temp file in the same directory, then rename over the target. */
export function writeFileAtomic(file: string, data: string, mode?: number): void {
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
