import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHookRunner, matcherMatches } from '../../src/core/hooks.js';
import type { HookEvent, HookMatcher } from '../../src/types.js';

function runner(hooks: Partial<Record<HookEvent, HookMatcher[]>>, cwd = tmpdir()) {
  return createHookRunner(() => hooks, { sessionId: 'sess-1', cwd, transcriptPath: '/tmp/t.jsonl' });
}

describe('hooks', () => {
  it('exit code 2 blocks with stderr as the reason', async () => {
    const r = await runner({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo "no rm please" >&2; exit 2' }] }] })
      .run('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }, 'Bash');
    expect(r.block).toBe(true);
    expect(r.reason).toBe('no rm please');
  });

  it('matchers are anchored regexes; * and empty match everything', async () => {
    expect(matcherMatches('Edit|Write', 'Write')).toBe(true);
    expect(matcherMatches('Edit', 'MultiEdit')).toBe(false);
    expect(matcherMatches('*', 'X')).toBe(true);
    expect(matcherMatches('', 'X')).toBe(true);
    expect(matcherMatches('mcp__.*', 'mcp__srv__t')).toBe(true);
    const r = await runner({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'exit 2' }] }] }).run('PreToolUse', {}, 'Read');
    expect(r.block).toBeUndefined();
  });

  it('passes the payload on stdin, sets cwd and CRACKED_PROJECT_DIR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cracked-hook-'));
    const out = join(dir, 'out.json');
    await runner({ PostToolUse: [{ hooks: [{ type: 'command', command: `cat > ${out}; echo "$CRACKED_PROJECT_DIR|$(pwd)" > ${out}.env` }] }] }, dir)
      .run('PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'a' }, tool_response: 'ok' }, 'Read');
    const payload = JSON.parse(readFileSync(out, 'utf8'));
    expect(payload).toMatchObject({ session_id: 'sess-1', cwd: dir, hook_event_name: 'PostToolUse', transcript_path: '/tmp/t.jsonl', tool_name: 'Read', tool_response: 'ok' });
    expect(readFileSync(`${out}.env`, 'utf8').trim()).toBe(`${dir}|${dir}`);
  });

  it('honours JSON output and merges parallel hooks', async () => {
    const r = await runner({
      PreToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: `echo '{"hookSpecificOutput":{"permissionDecision":"allow","additionalContext":"ctx A"}}'` }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: `echo '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"policy"}}'` }] },
      ],
    }).run('PreToolUse', {}, 'Bash');
    expect(r.permissionDecision).toBe('deny');
    expect(r.reason).toBe('policy');
    expect(r.additionalContext).toBe('ctx A');

    const stop = await runner({ Stop: [{ hooks: [{ type: 'command', command: `echo '{"decision":"block","reason":"tests not run"}'` }] }] }).run('Stop', {});
    expect(stop).toMatchObject({ block: true, reason: 'tests not run' });

    const cont = await runner({ Stop: [{ hooks: [{ type: 'command', command: `echo '{"continue":false,"stopReason":"halt"}'` }] }] }).run('Stop', {});
    expect(cont).toMatchObject({ stop: true, stopReason: 'halt' });
    expect(cont.block).toBeUndefined();

    const ups = await runner({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo "plain context"' }] }] }).run('UserPromptSubmit', { prompt: 'p' });
    expect(ups.additionalContext).toBe('plain context');
  });

  it('reports other exit codes and timeouts as non-blocking errors', async () => {
    const r = await runner({ Stop: [{ hooks: [{ type: 'command', command: 'exit 3' }, { type: 'command', command: 'sleep 5', timeout: 1 }] }] }).run('Stop', {});
    expect(r.block).toBeUndefined();
    expect(r.errors?.length).toBe(2);
    expect(r.errors?.join('\n')).toMatch(/timed out/);
  }, 10_000);
});
