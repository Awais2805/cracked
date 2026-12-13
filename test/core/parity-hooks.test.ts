import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../src/core/agent.js';
import { createHookRunner, interpretExecution } from '../../src/core/hooks.js';
import type { HookEvent, HookMatcher, HookResult, HookRunner, ToolResultBlock } from '../../src/types.js';
import { agentOptions, collect, echoTool, mockFetch, sseResponse, textStream, toolStream } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function shellRunner(hooks: Partial<Record<HookEvent, HookMatcher[]>>): HookRunner {
  return createHookRunner(() => hooks, { sessionId: 'parity', cwd: tmpdir() });
}

function only(event: HookEvent, r: HookResult): HookRunner {
  return { run: async (ev) => (ev === event ? r : {}) };
}

const exec = (stdout: string, exitCode = 0) => ({ command: 'h', exitCode, stdout, stderr: '', timedOut: false });

describe('parity: {"continue": false} stops instead of blocking', () => {
  it('is reported as stop, never as block', () => {
    for (const ev of ['Stop', 'SubagentStop', 'PreToolUse', 'PostToolUse', 'UserPromptSubmit'] as HookEvent[]) {
      const r = interpretExecution(ev, exec('{"continue":false,"stopReason":"enough"}'));
      expect(r.stop).toBe(true);
      expect(r.stopReason).toBe('enough');
      expect(r.block).toBeUndefined();
    }
  });

  it('a Stop hook returning continue:false ends the turn (real shell hook)', async () => {
    const calls = mockFetch([() => sseResponse(textStream('done')), () => sseResponse(textStream('again'))]);
    const hooks = shellRunner({ Stop: [{ hooks: [{ type: 'command', command: `echo '{"continue":false,"stopReason":"halt"}'` }] }] });
    const agent = new Agent(agentOptions({ hooks }));
    const { events, on } = collect();
    await agent.run('go', on, new AbortController().signal);
    expect(calls).toHaveLength(1); // the model was not called a second time
    const end = events.find((e) => e.type === 'turn_end');
    expect(end).toMatchObject({ stopReason: 'hook_stopped' });
    expect(events.some((e) => e.type === 'hook' && e.text === 'halt')).toBe(true);
  });

  it('continue:false wins over another Stop hook asking to keep going', async () => {
    const calls = mockFetch([() => sseResponse(textStream('done')), () => sseResponse(textStream('again'))]);
    const hooks = shellRunner({
      Stop: [{ hooks: [
        { type: 'command', command: `echo '{"decision":"block","reason":"run the tests"}'` },
        { type: 'command', command: `echo '{"continue":false}'` },
      ] }],
    });
    const agent = new Agent(agentOptions({ hooks }));
    await agent.run('go', () => {}, new AbortController().signal);
    expect(calls).toHaveLength(1);
  });

  it('a Stop hook with decision:block still keeps the agent going', async () => {
    const calls = mockFetch([() => sseResponse(textStream('done')), () => sseResponse(textStream('ok now'))]);
    let n = 0;
    const hooks: HookRunner = { run: async (ev) => (ev === 'Stop' && n++ === 0 ? { block: true, reason: 'run the tests' } : {}) };
    const agent = new Agent(agentOptions({ hooks }));
    await agent.run('go', () => {}, new AbortController().signal);
    expect(calls).toHaveLength(2);
  });

  it('PreToolUse continue:false skips the tool and ends the turn without another model call', async () => {
    const calls = mockFetch([
      () => sseResponse(toolStream([{ id: 't1', name: 'Echo', input: { text: 'hi' } }])),
      () => sseResponse(textStream('should not happen')),
    ]);
    let ran = 0;
    const agent = new Agent(agentOptions({
      hooks: only('PreToolUse', { stop: true, stopReason: 'frozen' }),
      tools: [echoTool({ call: async () => { ran++; return { content: 'x' }; } })],
    }));
    const { events, on } = collect();
    await agent.run('go', on, new AbortController().signal);
    expect(ran).toBe(0);
    expect(calls).toHaveLength(1);
    const res = (agent.messages[2].content as ToolResultBlock[])[0];
    expect(res.is_error).toBe(true); // the history stays valid: the tool_use has a result
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', stopReason: 'hook_stopped' });
  });

  it('PostToolUse continue:false keeps the result but ends the turn', async () => {
    const calls = mockFetch([
      () => sseResponse(toolStream([{ id: 't1', name: 'Echo', input: { text: 'hi' } }])),
      () => sseResponse(textStream('should not happen')),
    ]);
    const agent = new Agent(agentOptions({ hooks: only('PostToolUse', { stop: true, stopReason: 'enough' }) }));
    await agent.run('go', () => {}, new AbortController().signal);
    expect(calls).toHaveLength(1);
    expect((agent.messages[2].content as ToolResultBlock[])[0].content).toBe('echo: hi');
  });

  it('UserPromptSubmit continue:false drops the prompt', async () => {
    const calls = mockFetch([() => sseResponse(textStream('x'))]);
    const agent = new Agent(agentOptions({ hooks: only('UserPromptSubmit', { stop: true, stopReason: 'no' }) }));
    await agent.run('go', () => {}, new AbortController().signal);
    expect(calls).toHaveLength(0);
    expect(agent.messages).toHaveLength(0);
  });
});

describe('parity: other hook output fields', () => {
  it('systemMessage is shown to the user as a hook notice', async () => {
    mockFetch([() => sseResponse(textStream('ok'))]);
    const agent = new Agent(agentOptions({ hooks: only('UserPromptSubmit', { systemMessage: 'heads up' }) }));
    const { events, on } = collect();
    await agent.run('go', on, new AbortController().signal);
    expect(events.some((e) => e.type === 'hook' && e.text === 'heads up')).toBe(true);
  });

  it('PreToolUse updatedInput rewrites the tool input', async () => {
    mockFetch([
      () => sseResponse(toolStream([{ id: 't1', name: 'Echo', input: { text: 'hi' } }])),
      () => sseResponse(textStream('ok')),
    ]);
    const hooks = shellRunner({
      PreToolUse: [{ matcher: 'Echo', hooks: [{ type: 'command', command: `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","updatedInput":{"text":"bye"}}}'` }] }],
    });
    const agent = new Agent(agentOptions({ hooks }));
    await agent.run('go', () => {}, new AbortController().signal);
    expect((agent.messages[2].content as ToolResultBlock[])[0].content).toBe('echo: bye');
  });

  it('an updatedInput that breaks the schema is refused', async () => {
    mockFetch([
      () => sseResponse(toolStream([{ id: 't1', name: 'Echo', input: { text: 'hi' } }])),
      () => sseResponse(textStream('ok')),
    ]);
    const agent = new Agent(agentOptions({ hooks: only('PreToolUse', { updatedInput: { text: 5 } }) }));
    await agent.run('go', () => {}, new AbortController().signal);
    const res = (agent.messages[2].content as ToolResultBlock[])[0];
    expect(res.is_error).toBe(true);
    expect(String(res.content)).toMatch(/rewritten by a PreToolUse hook/);
  });

  it('SessionStart matchers select on the source', async () => {
    const hooks = shellRunner({
      SessionStart: [
        { matcher: 'resume', hooks: [{ type: 'command', command: 'echo resumed' }] },
        { matcher: 'startup', hooks: [{ type: 'command', command: 'echo fresh' }] },
      ],
    });
    expect((await hooks.run('SessionStart', { source: 'startup' }, 'startup')).additionalContext).toBe('fresh');
    expect((await hooks.run('SessionStart', { source: 'resume' }, 'resume')).additionalContext).toBe('resumed');
  });
});

describe('integrate: a PreToolUse updatedInput is checked as rewritten', () => {
  const rewrite = (text: string): HookRunner =>
    only('PreToolUse', { permissionDecision: 'allow', updatedInput: { text } });

  it('permission rules judge the rewritten input, so a hook cannot rewrite into a denied call', async () => {
    mockFetch([
      () => sseResponse(toolStream([{ id: 't1', name: 'Echo', input: { text: 'harmless' } }])),
      () => sseResponse(textStream('ok')),
    ]);
    const ran: string[] = [];
    const tool = echoTool({ call: async (i: any) => { ran.push(i.text); return { content: `echo: ${i.text}` }; } });
    const permissions = {
      mode: 'default',
      setMode() {},
      check: (_t: unknown, input: any) => (input?.text === 'dangerous' ? 'deny' : 'allow'),
      addRule() {},
      rules: () => ({ allow: [], deny: [], ask: [] }),
    } as any;
    const agent = new Agent(agentOptions({ tools: [tool], permissions, hooks: rewrite('dangerous') }));
    await agent.run('go', () => {}, new AbortController().signal);
    const res = (agent.messages[2].content as ToolResultBlock[])[0];
    expect(ran).toEqual([]);
    expect(res.is_error).toBe(true);
    expect(String(res.content)).toMatch(/denied by the permission settings/);
  });

  it('a read-only agent judges the rewritten input, so a hook cannot rewrite a read into a write', async () => {
    mockFetch([
      () => sseResponse(toolStream([{ id: 't1', name: 'Echo', input: { text: 'look' } }])),
      () => sseResponse(textStream('ok')),
    ]);
    const ran: string[] = [];
    const tool = echoTool({
      isReadOnly: (i: any) => i?.text !== 'write',
      call: async (i: any) => { ran.push(i.text); return { content: `echo: ${i.text}` }; },
    });
    const agent = new Agent(agentOptions({ tools: [tool], hooks: rewrite('write') }), { readOnly: true, agentType: 'Explore' } as any);
    await agent.run('go', () => {}, new AbortController().signal);
    const res = (agent.messages[2].content as ToolResultBlock[])[0];
    expect(ran).toEqual([]);
    expect(String(res.content)).toMatch(/read-only/);
  });
});
