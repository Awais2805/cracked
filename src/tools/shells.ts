/**
 * Process management shared by Bash, BashOutput and KillShell: spawning `bash -c`
 * in its own process group, bounded output capture, and the registry of
 * background shells.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

/** Keeps the first and the last `limit` characters of a stream, counting what was dropped. */
export class HeadTailBuffer {
  private head = '';
  private tail = '';
  private total = 0;
  constructor(private readonly limit: number) {}

  append(chunk: string): void {
    this.total += chunk.length;
    if (this.head.length < this.limit) {
      const room = this.limit - this.head.length;
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
      if (!chunk) return;
    }
    this.tail += chunk;
    if (this.tail.length > this.limit * 2) this.tail = this.tail.slice(this.tail.length - this.limit);
  }

  get length(): number {
    return this.total;
  }

  /** The captured text, with an omission marker when the middle was dropped. */
  text(): string {
    const tail = this.tail.length > this.limit ? this.tail.slice(this.tail.length - this.limit) : this.tail;
    const omitted = this.total - this.head.length - tail.length;
    if (omitted <= 0) return this.head + tail;
    return `${this.head}\n\n... [${omitted} characters of output omitted] ...\n\n${tail}`;
  }

  /** The most recent text (for progress lines). */
  recent(): string {
    return this.tail || this.head;
  }
}

export function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * SIGTERM the group, then SIGKILL the group after `graceMs`. The SIGKILL goes to the group even when
 * bash itself already exited: a member that ignores SIGTERM would otherwise survive (and keep the
 * output pipes open).
 */
export function terminateGroup(child: ChildProcess, graceMs = 2000): void {
  killProcessGroup(child, 'SIGTERM');
  const t = setTimeout(() => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      if (child.exitCode === null && child.signalCode === null) killProcessGroup(child, 'SIGKILL');
    }
  }, graceMs);
  t.unref?.();
}

export function shellEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (extra) for (const [k, v] of Object.entries(extra)) if (typeof v === 'string') env[k] = v;
  // Keep spawned tools non-interactive.
  env.GIT_TERMINAL_PROMPT = env.GIT_TERMINAL_PROMPT ?? '0';
  env.GIT_EDITOR = env.GIT_EDITOR ?? 'true';
  env.PAGER = env.PAGER ?? 'cat';
  env.GIT_PAGER = env.GIT_PAGER ?? 'cat';
  env.CRACKED_AGENT = '1';
  return env;
}

export function spawnBash(script: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn('bash', ['-c', script], {
    cwd,
    env,
    detached: true, // own process group so we can kill the whole tree
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

let cwdFileCounter = 0;
/** A unique temp file the wrapped script writes its final $PWD into. */
export function makeCwdFile(): string {
  return path.join(os.tmpdir(), `cracked-cwd-${process.pid}-${Date.now()}-${++cwdFileCounter}`);
}

/** Wrap a user command so the shell records its final working directory on exit. */
export function wrapWithCwdCapture(command: string, cwdFile: string): string {
  const q = `'${cwdFile.replace(/'/g, `'\\''`)}'`;
  const save = `printf "%s" "$PWD" > ${q} 2>/dev/null`;
  // The trap fires on `exit`; the trailing save covers normal completion even when the user command
  // replaced the EXIT trap with its own. The user command runs unchanged and its exit status is kept.
  return `trap '${save}' EXIT\n${command}\n__cracked_status=$?; ${save}; exit $__cracked_status`;
}

export function readAndRemove(file: string): string | undefined {
  try {
    const v = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    return v;
  } catch {
    try {
      fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
    return undefined;
  }
}

// ───────────────────────────── background registry ─────────────────────────────

export type ShellStatus = 'running' | 'completed' | 'failed' | 'killed';

export interface BackgroundShell {
  id: string;
  command: string;
  description?: string;
  cwd: string;
  startedAt: number;
  endedAt?: number;
  status: ShellStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  child: ChildProcess;
  /** output not yet returned by BashOutput */
  unread: string;
  /** characters dropped from `unread` because nobody read them in time */
  droppedUnread: number;
  totalChars: number;
  /** the session that started it (see setShellOwner) */
  owner?: string;
}

const MAX_UNREAD = 1_000_000;
const shells = new Map<string, BackgroundShell>();
let shellCounter = 0;
let exitHookInstalled = false;
/** the live session; shells started by other sessions of this process are hidden from it */
let currentOwner: string | undefined;

/**
 * Tell the registry which session is live. Background shells belong to the session that started
 * them: BashOutput, KillShell and /bashes only see the live session's shells. Shells of an earlier
 * session keep running and are visible again when that session is resumed.
 */
export function setShellOwner(sessionId: string | undefined): void {
  currentOwner = sessionId;
}

function visible(shell: BackgroundShell): boolean {
  return currentOwner === undefined || shell.owner === undefined || shell.owner === currentOwner;
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => killAllShells());
}

export function startBackgroundShell(command: string, cwd: string, env: NodeJS.ProcessEnv, description?: string): BackgroundShell {
  installExitHook();
  const child = spawnBash(command, cwd, env);
  const id = `bash_${++shellCounter}`;
  const shell: BackgroundShell = {
    id,
    command,
    description,
    cwd,
    startedAt: Date.now(),
    status: 'running',
    exitCode: null,
    signal: null,
    child,
    unread: '',
    droppedUnread: 0,
    totalChars: 0,
    ...(currentOwner !== undefined ? { owner: currentOwner } : {}),
  };
  const append = (s: string) => {
    if (!s) return;
    shell.totalChars += s.length;
    shell.unread += s;
    if (shell.unread.length > MAX_UNREAD) {
      const drop = shell.unread.length - MAX_UNREAD;
      shell.unread = shell.unread.slice(drop);
      shell.droppedUnread += drop;
    }
  };
  // One decoder per stream, so a multi-byte character split across chunks is not mangled.
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    const decoder = new StringDecoder('utf8');
    stream.on('data', (buf: Buffer) => append(decoder.write(buf)));
    stream.on('end', () => append(decoder.end()));
  }
  child.on('error', (err) => {
    shell.unread += `\n[failed to start: ${err.message}]\n`;
    shell.status = 'failed';
    shell.endedAt = Date.now();
  });
  child.on('close', (code, signal) => {
    shell.exitCode = code;
    shell.signal = signal;
    shell.endedAt = Date.now();
    if (shell.status === 'running') shell.status = code === 0 ? 'completed' : 'failed';
  });
  // Background shells must never keep the app alive on their own.
  child.unref();
  (child.stdout as any)?.unref?.();
  (child.stderr as any)?.unref?.();
  shells.set(id, shell);
  return shell;
}

export function getShell(id: string): BackgroundShell | undefined {
  const shell = shells.get(String(id ?? '').trim());
  return shell && visible(shell) ? shell : undefined;
}

export function listShells(): BackgroundShell[] {
  return [...shells.values()].filter(visible);
}

/**
 * Take the unread output of a shell, resetting it. With `wholeLines`, a trailing partial line of a
 * running shell stays unread, so a line-based filter sees it whole on a later call.
 */
export function takeUnread(shell: BackgroundShell, wholeLines = false): { text: string; dropped: number } {
  let text = shell.unread;
  let rest = '';
  if (wholeLines && shell.status === 'running') {
    const nl = text.lastIndexOf('\n');
    rest = text.slice(nl + 1);
    text = text.slice(0, nl + 1);
  }
  const dropped = shell.droppedUnread;
  shell.unread = rest;
  shell.droppedUnread = 0;
  return { text, dropped };
}

export function killShell(id: string): BackgroundShell | undefined {
  const shell = getShell(id);
  if (!shell) return undefined;
  if (shell.status === 'running') {
    shell.status = 'killed';
    shell.endedAt = Date.now();
    terminateGroup(shell.child);
  }
  return shell;
}

export function killAllShells(): void {
  for (const shell of shells.values()) {
    if (shell.status === 'running') {
      shell.status = 'killed';
      killProcessGroup(shell.child, 'SIGKILL');
    }
  }
}
