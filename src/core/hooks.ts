import { spawn } from 'node:child_process';
import type { HookCommand, HookEvent, HookMatcher, HookResult, HookRunner } from '../types.js';

/**
 * Shell hooks. Each hook command runs via `sh -c` in the session cwd with its JSON payload on stdin.
 *  - exit 2: block; stderr is the reason
 *  - exit 0: stdout may be JSON: {decision:"block"|"approve", reason}, {continue:false, stopReason} (stop the
 *    agent; never the same as block), {systemMessage} (shown to the user),
 *    {hookSpecificOutput:{permissionDecision, permissionDecisionReason, updatedInput, additionalContext}}, {additionalContext}
 *    Plain (non-JSON) stdout becomes additional context for UserPromptSubmit and SessionStart.
 *  - any other exit: a non-blocking error (reported in HookResult.errors)
 * All hooks matching an event run in parallel and their results are merged.
 */

export const DEFAULT_HOOK_TIMEOUT_S = 60;
const MAX_OUTPUT = 1024 * 1024;
/** After the hook process exits, how long to wait for its stdio to drain before giving up on it
 *  (a backgrounded grandchild may hold the pipes open indefinitely). */
const EXIT_DRAIN_MS = 250;
const CONTEXT_EVENTS = new Set<HookEvent>(['UserPromptSubmit', 'SessionStart']);

export interface HookExecution {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

/** True when a matcher selects the target. Empty or `*` matches everything; otherwise an anchored regex (exact match as fallback). */
export function matcherMatches(matcher: string | undefined, target: string | undefined): boolean {
  const m = (matcher ?? '').trim();
  if (!m || m === '*') return true;
  if (target === undefined) return true;
  if (m === target) return true;
  try {
    return new RegExp(`^(?:${m})$`).test(target);
  } catch {
    return false;
  }
}

export function execHook(cmd: HookCommand, stdin: string, cwd: string, signal?: AbortSignal): Promise<HookExecution> {
  const timeoutMs = Math.max(1, Number(cmd.timeout) || DEFAULT_HOOK_TIMEOUT_S) * 1000;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: Omit<HookExecution, 'command' | 'stdout' | 'stderr' | 'timedOut'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ command: cmd.command, stdout, stderr, timedOut, ...r });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('sh', ['-c', cmd.command], {
        cwd,
        env: { ...process.env, CRACKED_PROJECT_DIR: cwd, CLAUDE_PROJECT_DIR: cwd, ...(cmd.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve({ command: cmd.command, exitCode: null, stdout: '', stderr: '', timedOut: false, error: (e as Error).message });
      return;
    }
    const kill = () => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
      }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (d: Buffer) => { if (stdout.length < MAX_OUTPUT) stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d: Buffer) => { if (stderr.length < MAX_OUTPUT) stderr += d.toString('utf8'); });
    child.on('error', (e) => finish({ exitCode: null, error: e.message }));
    child.on('close', (code) => finish({ exitCode: code, error: timedOut ? `timed out after ${timeoutMs / 1000}s` : undefined }));
    // The hook itself has exited, but a process it backgrounded may keep stdout/stderr open, so 'close'
    // would wait for the timeout. Give the pipes a moment to drain, then finish with the real exit code.
    child.on('exit', (code) => {
      if (timedOut || settled) return;
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({ exitCode: code });
      }, EXIT_DRAIN_MS);
    });
    child.stdin?.on('error', () => { /* hook may not read stdin (EPIPE) */ });
    try {
      child.stdin?.end(stdin);
    } catch { /* ignore */ }
  });
}

function parseJsonOutput(stdout: string): any | undefined {
  const t = stdout.trim();
  if (!t.startsWith('{')) return undefined;
  try { return JSON.parse(t); } catch { return undefined; }
}

/** Interpret one execution as a HookResult. */
export function interpretExecution(event: HookEvent, ex: HookExecution): HookResult {
  const r: HookResult = {};
  const label = ex.command.length > 80 ? ex.command.slice(0, 77) + '...' : ex.command;
  if (ex.exitCode === 2) {
    r.block = true;
    r.reason = ex.stderr.trim() || ex.stdout.trim() || `Blocked by ${event} hook`;
    return r;
  }
  if (ex.exitCode !== 0) {
    const why = ex.error ?? `exit code ${ex.exitCode}`;
    const detail = ex.stderr.trim();
    r.errors = [`${event} hook "${label}" failed (${why})${detail ? `: ${detail.slice(0, 500)}` : ''}`];
    return r;
  }
  const j = parseJsonOutput(ex.stdout);
  if (!j) {
    const text = ex.stdout.trim();
    if (text && CONTEXT_EVENTS.has(event)) r.additionalContext = text;
    return r;
  }
  if (j.decision === 'block') {
    r.block = true;
    r.reason = typeof j.reason === 'string' && j.reason ? j.reason : `Blocked by ${event} hook`;
  } else if (j.decision === 'approve' && event === 'PreToolUse') {
    r.permissionDecision = 'allow';
    if (typeof j.reason === 'string') r.reason = j.reason;
  }
  // {"continue": false} means "stop the agent", not "block": for a Stop hook, block means "keep
  // going", so mapping one onto the other would do the opposite of what the hook asked.
  if (j.continue === false) {
    r.stop = true;
    r.stopReason = typeof j.stopReason === 'string' && j.stopReason ? j.stopReason : `Stopped by ${event} hook`;
  }
  if (typeof j.systemMessage === 'string' && j.systemMessage.trim()) r.systemMessage = j.systemMessage.trim();
  const hso = j.hookSpecificOutput && typeof j.hookSpecificOutput === 'object' ? j.hookSpecificOutput : {};
  const pd = hso.permissionDecision;
  if (pd === 'allow' || pd === 'deny' || pd === 'ask') {
    r.permissionDecision = pd;
    const pr = hso.permissionDecisionReason;
    if (typeof pr === 'string' && pr) r.reason = pr;
  }
  if (event === 'PreToolUse' && hso.updatedInput && typeof hso.updatedInput === 'object' && !Array.isArray(hso.updatedInput)) {
    r.updatedInput = hso.updatedInput;
  }
  const ctx = [hso.additionalContext, j.additionalContext].filter((x) => typeof x === 'string' && x.trim());
  if (ctx.length) r.additionalContext = ctx.join('\n');
  return r;
}

const DECISION_RANK = { allow: 1, ask: 2, deny: 3 } as const;

export function mergeResults(results: Array<HookResult>): HookResult {
  const out: HookResult = {};
  const reasons: string[] = [];
  const contexts: string[] = [];
  const errors: string[] = [];
  const stopReasons: string[] = [];
  const messages: string[] = [];
  // when something blocks or denies, only the blocking reasons explain it (not e.g. an "allow" hook's reason)
  const stops = results.some((r) => r.block || r.permissionDecision === 'deny');
  for (const r of results) {
    if (r.block) out.block = true;
    if (r.reason && (!stops || r.block || r.permissionDecision === 'deny')) reasons.push(r.reason);
    if (r.additionalContext) contexts.push(r.additionalContext);
    if (r.errors) errors.push(...r.errors);
    if (r.stop) {
      out.stop = true;
      if (r.stopReason) stopReasons.push(r.stopReason);
    }
    if (r.systemMessage) messages.push(r.systemMessage);
    if (r.updatedInput) out.updatedInput = { ...(out.updatedInput ?? {}), ...r.updatedInput };
    if (r.permissionDecision && (!out.permissionDecision || DECISION_RANK[r.permissionDecision] > DECISION_RANK[out.permissionDecision])) {
      out.permissionDecision = r.permissionDecision;
    }
  }
  if (reasons.length) out.reason = [...new Set(reasons)].join('\n');
  if (contexts.length) out.additionalContext = contexts.join('\n');
  if (errors.length) out.errors = errors;
  if (stopReasons.length) out.stopReason = [...new Set(stopReasons)].join('\n');
  if (messages.length) out.systemMessage = messages.join('\n');
  return out;
}

export function createHookRunner(
  getHooks: () => Partial<Record<HookEvent, HookMatcher[]>>,
  base: { sessionId: string; cwd: string; transcriptPath?: string },
): HookRunner {
  return {
    async run(event: HookEvent, payload: Record<string, any>, matchTarget?: string): Promise<HookResult> {
      let config: Partial<Record<HookEvent, HookMatcher[]>> = {};
      try { config = getHooks() ?? {}; } catch { return {}; }
      const matchers = Array.isArray(config[event]) ? config[event]! : [];
      const commands: HookCommand[] = [];
      const seen = new Set<string>();
      for (const m of matchers) {
        if (!m || !Array.isArray(m.hooks) || !matcherMatches(m.matcher, matchTarget)) continue;
        for (const h of m.hooks) {
          if (!h || typeof h.command !== 'string' || !h.command.trim()) continue;
          if (h.type && h.type !== 'command') continue;
          const key = `${h.command}\u0000${h.timeout ?? ''}`;
          if (seen.has(key)) continue; // identical hooks from several sources run once
          seen.add(key);
          commands.push(h);
        }
      }
      if (!commands.length) return {};
      const cwd = typeof payload?.cwd === 'string' && payload.cwd ? payload.cwd : base.cwd;
      const stdin = JSON.stringify({
        session_id: base.sessionId,
        transcript_path: base.transcriptPath ?? '',
        cwd,
        hook_event_name: event,
        ...payload,
      });
      const execs = await Promise.all(commands.map((c) => execHook(c, stdin, cwd)));
      return mergeResults(execs.map((ex) => interpretExecution(event, ex)));
    },
  };
}
