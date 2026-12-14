import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { createHookRunner, execHook, mergeResults } from '../../src/core/hooks.js';
import type { HookEvent, HookMatcher } from '../../src/types.js';

function runner(hooks: Partial<Record<HookEvent, HookMatcher[]>>) {
  return createHookRunner(() => hooks, { sessionId: 'a09', cwd: tmpdir() });
}

describe('a09 hooks', () => {
  it('exports the hook env (plugin root) and project dir to the hook process', async () => {
    const ex = await execHook({ type: 'command', command: 'printf "%s|%s" "$CLAUDE_PLUGIN_ROOT" "$CLAUDE_PROJECT_DIR"', env: { CLAUDE_PLUGIN_ROOT: '/plug' } }, '{}', tmpdir());
    expect(ex.stdout).toBe(`/plug|${tmpdir()}`);
  });

  it('a hook that backgrounds a process finishes when the hook exits, not at the timeout', async () => {
    const t = Date.now();
    const ex = await execHook({ type: 'command', command: 'sleep 3 & echo started; exit 0', timeout: 5 }, '{}', tmpdir());
    expect(Date.now() - t).toBeLessThan(2000);
    expect(ex.timedOut).toBe(false);
    expect(ex.exitCode).toBe(0);
    expect(ex.stdout).toBe('started\n');
  });

  it('exit 2 with a backgrounded process blocks promptly with stderr as reason', async () => {
    const t = Date.now();
    const r = await runner({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'sleep 3 & echo nope >&2; exit 2', timeout: 5 }] }] })
      .run('PreToolUse', { tool_name: 'Bash' }, 'Bash');
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.block).toBe(true);
    expect(r.reason).toBe('nope');
    expect(r.errors).toBeUndefined();
  });

  it('a real timeout still kills the hook and reports a non-blocking error', async () => {
    const ex = await execHook({ type: 'command', command: 'sleep 5', timeout: 1 }, '{}', tmpdir());
    expect(ex.timedOut).toBe(true);
    expect(ex.error).toMatch(/timed out/);
  });

  it('a block reason does not include the reasons of hooks that allowed the action', async () => {
    const r = await runner({
      PreToolUse: [
        { hooks: [{ type: 'command', command: `echo '{"hookSpecificOutput":{"permissionDecision":"allow","permissionDecisionReason":"auto-approved"}}'` }] },
        { hooks: [{ type: 'command', command: 'echo "dangerous" >&2; exit 2' }] },
      ],
    }).run('PreToolUse', { tool_name: 'Bash' }, 'Bash');
    expect(r.block).toBe(true);
    expect(r.reason).toBe('dangerous');
    expect(mergeResults([{ permissionDecision: 'allow', reason: 'ok' }, { permissionDecision: 'deny', reason: 'no' }]).reason).toBe('no');
    expect(mergeResults([{ permissionDecision: 'allow', reason: 'ok' }]).reason).toBe('ok');
  });
});
