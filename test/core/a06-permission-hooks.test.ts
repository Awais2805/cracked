import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../src/core/agent.js';
import type { HookResult, PermissionManager, ToolResultBlock } from '../../src/types.js';
import { agentOptions, allowAll, collect, echoTool, mockFetch, sseResponse, textStream, toolStream } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function perms(decision: 'allow' | 'deny' | 'ask', mode: PermissionManager['mode'] = 'default'): PermissionManager {
  return { ...allowAll(), mode, check: () => decision };
}

function preHook(r: HookResult) {
  return { run: async (ev: string) => (ev === 'PreToolUse' ? r : {}) };
}

async function runOnce(opts: Parameters<typeof agentOptions>[0]) {
  mockFetch([
    () => sseResponse(toolStream([{ id: 't1', name: 'Echo', input: { text: 'hi' } }])),
    () => sseResponse(textStream('ok')),
  ]);
  let called = 0;
  const asked: string[] = [];
  const agent = new Agent(agentOptions({
    tools: [echoTool({ call: async () => { called++; return { content: 'ran' }; } })],
    askPermission: async (req) => { asked.push(req.toolName); return { behavior: 'allow' }; },
    ...opts,
  }));
  const { events, on } = collect();
  await agent.run('go', on, new AbortController().signal);
  const res = (agent.messages[2].content as ToolResultBlock[])[0];
  return { called, asked, res, events };
}

describe('a06: PreToolUse permissionDecision vs permission rules', () => {
  it('a hook "ask" forces a prompt even when the rules would allow the tool', async () => {
    const { called, asked } = await runOnce({ hooks: preHook({ permissionDecision: 'ask' }), permissions: perms('allow') });
    expect(asked).toEqual(['Echo']);
    expect(called).toBe(1);
  });

  it('a hook "ask" answered with deny does not run the tool', async () => {
    const { called, res } = await runOnce({
      hooks: preHook({ permissionDecision: 'ask' }),
      permissions: perms('allow'),
      askPermission: async () => ({ behavior: 'deny', feedback: 'no' }),
    });
    expect(called).toBe(0);
    expect(res.is_error).toBe(true);
    expect(res.content).toContain('The user said: no');
  });

  it('a hook "allow" does not override a deny rule', async () => {
    const { called, asked, res } = await runOnce({ hooks: preHook({ permissionDecision: 'allow' }), permissions: perms('deny') });
    expect(called).toBe(0);
    expect(asked).toEqual([]);
    expect(res.is_error).toBe(true);
    expect(res.content).toContain('denied by the permission settings');
  });

  it('a hook "ask" with a deny rule reports the rule denial, without prompting', async () => {
    const { called, asked, res } = await runOnce({ hooks: preHook({ permissionDecision: 'ask' }), permissions: perms('deny') });
    expect(called).toBe(0);
    expect(asked).toEqual([]);
    expect(res.content).toContain('denied by the permission settings');
  });

  it('a hook "allow" still skips the prompt when rules would only ask', async () => {
    const { called, asked } = await runOnce({ hooks: preHook({ permissionDecision: 'allow' }), permissions: perms('ask') });
    expect(asked).toEqual([]);
    expect(called).toBe(1);
  });

  it('a hook "allow" in plan mode cannot run a non-read-only tool', async () => {
    const { called, res } = await runOnce({ hooks: preHook({ permissionDecision: 'allow' }), permissions: perms('deny', 'plan') });
    expect(called).toBe(0);
    expect(res.content).toContain('plan mode is active');
  });
});
