import { afterEach, describe, expect, it } from 'vitest';
import { Agent, repairHistory, validateAgainstSchema } from '../../src/core/agent.js';
import { createHookRunner } from '../../src/core/hooks.js';
import type { AgentDef, Message, ToolResultBlock } from '../../src/types.js';
import {
  agentOptions,
  allowAll,
  collect,
  echoTool,
  emptyExtensions,
  hangingResponse,
  makeConfig,
  mockFetch,
  sse,
  sseResponse,
  textStream,
  toolStream,
} from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Every assistant tool_use must be answered by the next user message. */
function assertValidHistory(messages: Message[]) {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (i > 0) expect(m.role).not.toBe(messages[i - 1].role);
    if (m.role !== 'assistant' || typeof m.content === 'string') continue;
    const ids = m.content.filter((b) => b.type === 'tool_use').map((b: any) => b.id);
    if (!ids.length) continue;
    const next = messages[i + 1];
    expect(next, 'tool_use must not be the last message').toBeDefined();
    const got = (next.content as any[]).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
    expect(got).toEqual(ids);
  }
}

describe('Agent loop', () => {
  it('runs tool call → tool_result → final answer and keeps thinking signatures', async () => {
    const calls = mockFetch([
      () => sseResponse(toolStream([{ id: 'tu_1', name: 'Echo', input: { text: 'ping' } }], 'Calling.')),
      () => sseResponse(textStream('All done.')),
    ]);
    const persisted: number[] = [];
    const agent = new Agent(agentOptions({ onPersist: (m) => persisted.push(m.length) }));
    const { events, on } = collect();
    await agent.run('please echo', on, new AbortController().signal);

    expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    const results = agent.messages[2].content as ToolResultBlock[];
    expect(results).toEqual([{ type: 'tool_result', tool_use_id: 'tu_1', content: 'echo: ping' }]);
    expect((agent.messages[3].content as any[])[0]).toEqual({ type: 'text', text: 'All done.' });
    assertValidHistory(agent.messages);

    // second request carries the tool result and echoes the thinking block with its signature
    const second = calls[1].body;
    expect(second.messages[1].content[0]).toEqual({ type: 'thinking', thinking: 'plan', signature: 'sig123' });
    expect(second.messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu_1' });
    expect(second.tools.map((t: any) => t.name)).toEqual(['Echo']);
    expect(second.max_tokens).toBe(32000);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('turn_start');
    expect(types).toContain('tool_start');
    expect(types).toContain('tool_end');
    expect(types.filter((t) => t === 'usage').length).toBe(2);
    expect(events.at(-1)).toEqual({ type: 'turn_end', stopReason: 'end_turn', interrupted: false });
    expect(events.filter((e) => e.type === 'text_delta').map((e: any) => e.text).join('')).toBe('Calling.All done.');
    expect(agent.totalUsage.output_tokens).toBe(35);
    expect(agent.contextTokens).toBe(15);
    expect(agent.totalCostUsd).toBeGreaterThan(0);
    expect(persisted.length).toBeGreaterThanOrEqual(4);
  });

  it('turns tool errors, unknown tools and invalid input into is_error results', async () => {
    mockFetch([
      () => sseResponse(toolStream([
        { id: 'a', name: 'Boom', input: {} },
        { id: 'b', name: 'Nope', input: {} },
        { id: 'c', name: 'Echo', input: {} },
      ])),
      () => sseResponse(textStream('ok')),
    ]);
    const boom = echoTool({ name: 'Boom', inputSchema: { type: 'object', properties: {} }, call: async () => { throw new Error('kaboom'); } });
    const agent = new Agent(agentOptions({ tools: [echoTool(), boom] }));
    await agent.run('go', () => {}, new AbortController().signal);
    const res = agent.messages[2].content as ToolResultBlock[];
    expect(res.map((r) => r.tool_use_id)).toEqual(['a', 'b', 'c']);
    expect(res.every((r) => r.is_error)).toBe(true);
    expect(res[0].content).toContain('kaboom');
    expect(res[1].content).toContain('no tool named "Nope"');
    expect(res[2].content).toContain('Missing required parameter: text');
  });

  it('runs concurrency-safe tools in parallel and others sequentially', async () => {
    let active = 0;
    let peak = 0;
    const slow = (name: string, safe: boolean) => echoTool({
      name,
      isConcurrencySafe: () => safe,
      call: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 30));
        active--;
        return { content: name };
      },
    });
    mockFetch([
      () => sseResponse(toolStream([
        { id: '1', name: 'Safe', input: { text: 'a' } },
        { id: '2', name: 'Safe', input: { text: 'b' } },
        { id: '3', name: 'Safe', input: { text: 'c' } },
      ])),
      () => sseResponse(textStream('ok')),
    ]);
    const agent = new Agent(agentOptions({ tools: [slow('Safe', true)] }));
    await agent.run('go', () => {}, new AbortController().signal);
    expect(peak).toBe(3);

    peak = 0;
    mockFetch([
      () => sseResponse(toolStream([{ id: '4', name: 'Unsafe', input: { text: 'a' } }, { id: '5', name: 'Unsafe', input: { text: 'b' } }])),
      () => sseResponse(textStream('ok')),
    ]);
    const agent2 = new Agent(agentOptions({ tools: [slow('Unsafe', false)] }));
    await agent2.run('go', () => {}, new AbortController().signal);
    expect(peak).toBe(1);
  });

  it('asks for permission, records remembered rules and reports denials with feedback', async () => {
    const perms = { ...allowAll(), check: () => 'ask' as const };
    const asked: string[] = [];
    let n = 0;
    mockFetch([
      () => sseResponse(toolStream([{ id: 'p1', name: 'Echo', input: { text: 'x' } }, { id: 'p2', name: 'Echo', input: { text: 'y' } }])),
      () => sseResponse(textStream('ok')),
    ]);
    const agent = new Agent(agentOptions({
      permissions: perms,
      askPermission: async (req) => {
        asked.push(req.summary);
        return n++ === 0 ? { behavior: 'allow', remember: 'project' } : { behavior: 'deny', feedback: 'not that one' };
      },
    }));
    await agent.run('go', () => {}, new AbortController().signal);
    const res = agent.messages[2].content as ToolResultBlock[];
    expect(asked).toEqual(['Echo(x)', 'Echo(y)']);
    expect(res[0].content).toBe('echo: x');
    expect(res[1]).toMatchObject({ is_error: true, content: 'The user denied this action. The user said: not that one' });
    expect(perms.added).toEqual([['allow', 'Echo', 'project']]);
  });

  it('retries retryable errors with backoff and emits retry events', async () => {
    mockFetch([
      () => new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }), { status: 529 }),
      () => new Response('bad gateway', { status: 502 }),
      () => sseResponse(textStream('finally')),
    ]);
    const agent = new Agent(agentOptions(), { retryBaseMs: 1 });
    const { events, on } = collect();
    await agent.run('hi', on, new AbortController().signal);
    const retries = events.filter((e) => e.type === 'retry');
    expect(retries.map((r: any) => r.attempt)).toEqual([1, 2]);
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', interrupted: false, stopReason: 'end_turn' });
  });

  it('compacts and retries once on a context-length error', async () => {
    const calls = mockFetch([
      () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Request exceeds the model context window.' } }), { status: 400 }),
      () => sseResponse(textStream('## User\'s goals and requests\nsummary body')),
      () => sseResponse(textStream('answer after compaction')),
    ]);
    const history: Message[] = [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
    ];
    const agent = new Agent(agentOptions({ messages: history }), { retryBaseMs: 1 });
    const { events, on } = collect();
    await agent.run('second question', on, new AbortController().signal);
    expect(events.some((e) => e.type === 'compact_start')).toBe(true);
    const end = events.find((e) => e.type === 'compact_end') as any;
    expect(end.summary).toContain('summary body');
    // history: compacted summary + pending request, then the answer
    expect(agent.messages.length).toBe(2);
    const first = agent.messages[0].content as any[];
    expect(first[0].text).toContain('continues from an earlier conversation');
    expect(first[1].text).toContain('second question');
    expect(calls[1].body.system).toContain('handover notes');
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', interrupted: false });
  });

  it('auto-compacts when the context passes autoCompactPct', async () => {
    mockFetch([
      () => sseResponse(textStream('summary')),
      () => sseResponse(textStream('fresh answer')),
    ]);
    const big = 'x'.repeat(3500 * 60); // ~60k tokens, window of an unknown model = 200k → 30%
    const agent = new Agent(agentOptions({
      config: makeConfig({ model: 'unknown-model', settings: { autoCompactPct: 25 } }),
      messages: [{ role: 'user', content: big }, { role: 'assistant', content: 'ok' }],
    }));
    const { events, on } = collect();
    await agent.run('next', on, new AbortController().signal);
    expect(events.find((e) => e.type === 'compact_start')).toEqual({ type: 'compact_start', auto: true });
  });
});

describe('Agent abort handling', () => {
  it('abort during a tool leaves a valid history with "Interrupted by user"', async () => {
    const ctrl = new AbortController();
    const hang = echoTool({
      name: 'Hang',
      isConcurrencySafe: () => false,
      call: () => new Promise(() => { setTimeout(() => ctrl.abort(), 10); }), // never resolves
    });
    mockFetch([() => sseResponse(toolStream([
      { id: 'h1', name: 'Hang', input: { text: 'a' } },
      { id: 'h2', name: 'Echo', input: { text: 'b' } },
    ], 'working'))]);
    const agent = new Agent(agentOptions({ tools: [hang, echoTool()] }));
    const { events, on } = collect();
    await agent.run('go', on, ctrl.signal);
    expect(events.at(-1)).toEqual({ type: 'turn_end', stopReason: null, interrupted: true });
    assertValidHistory(agent.messages);
    const last = agent.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect((last.content as ToolResultBlock[]).map((r) => r.content)).toEqual(['Interrupted by user', 'Interrupted by user']);
    expect(events.filter((e) => e.type === 'tool_end').length).toBe(2);
  });

  it('abort mid-stream keeps the partial assistant text', async () => {
    const ctrl = new AbortController();
    const head = sse([
      ['message_start', { type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial ans' } }],
    ]);
    mockFetch([(init) => hangingResponse(head, init.signal)]);
    const agent = new Agent(agentOptions());
    const { events, on } = collect();
    await agent.run('go', (e) => { on(e); if (e.type === 'text_delta') setTimeout(() => ctrl.abort(), 5); }, ctrl.signal);
    expect(events.at(-1)).toEqual({ type: 'turn_end', stopReason: null, interrupted: true });
    expect(agent.messages).toEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'text', text: 'partial ans' }] },
    ]);
  });

  it('repairs a resumed history that ends in an orphan tool_use', () => {
    const fixed = repairHistory([
      { role: 'user', content: 'x' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't9', name: 'Echo', input: {} }] },
    ]);
    expect(fixed.at(-1)).toEqual({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't9', content: 'Interrupted by user', is_error: true }] });
  });
});

describe('Agent hooks', () => {
  it('a PreToolUse hook exiting 2 blocks the tool and feeds the reason back', async () => {
    mockFetch([
      () => sseResponse(toolStream([{ id: 'x1', name: 'Echo', input: { text: 'secret' } }])),
      () => sseResponse(textStream('understood')),
    ]);
    let called = false;
    const hooks = createHookRunner(
      () => ({ PreToolUse: [{ matcher: 'Echo', hooks: [{ type: 'command', command: 'echo "echo is forbidden" >&2; exit 2' }] }] }),
      { sessionId: 's', cwd: process.cwd() },
    );
    const agent = new Agent(agentOptions({ hooks, tools: [echoTool({ call: async () => { called = true; return { content: 'x' }; } })] }));
    const { events, on } = collect();
    await agent.run('go', on, new AbortController().signal);
    expect(called).toBe(false);
    const res = (agent.messages[2].content as ToolResultBlock[])[0];
    expect(res.is_error).toBe(true);
    expect(res.content).toContain('echo is forbidden');
    expect(events.some((e) => e.type === 'hook' && e.blocked)).toBe(true);
  });

  it('UserPromptSubmit can block the prompt or add context', async () => {
    const blocking = createHookRunner(() => ({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'exit 2' }] }] }), { sessionId: 's', cwd: process.cwd() });
    const calls = mockFetch([() => sseResponse(textStream('hi'))]);
    const a1 = new Agent(agentOptions({ hooks: blocking }));
    const c1 = collect();
    await a1.run('blocked prompt', c1.on, new AbortController().signal);
    expect(calls.length).toBe(0);
    expect(a1.messages).toEqual([]);
    expect(c1.events.at(-1)).toMatchObject({ type: 'turn_end', stopReason: 'hook_blocked' });

    const adding = createHookRunner(() => ({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo "today is test day"' }] }] }), { sessionId: 's', cwd: process.cwd() });
    const a2 = new Agent(agentOptions({ hooks: adding }));
    await a2.run('hello', () => {}, new AbortController().signal);
    const content = a2.messages[0].content as any[];
    expect(content[0]).toEqual({ type: 'text', text: 'hello' });
    expect(content[1].text).toContain('today is test day');
  });

  it('a blocking Stop hook continues the turn at most 3 times', async () => {
    const calls = mockFetch([() => sseResponse(textStream('done?'))]);
    const hooks = { run: async (ev: string) => (ev === 'Stop' ? { block: true, reason: 'run the tests' } : {}) };
    const agent = new Agent(agentOptions({ hooks }));
    await agent.run('go', () => {}, new AbortController().signal);
    expect(calls.length).toBe(4);
    const feedback = agent.messages.filter((m) => m.role === 'user').slice(1);
    expect(feedback.length).toBe(3);
    expect(JSON.stringify(feedback[0].content)).toContain('run the tests');
  });
});

describe('subagents', () => {
  it('runs a child agent with filtered tools and returns its final text with a footer', async () => {
    const calls = mockFetch([
      // parent: call Task
      () => sseResponse(toolStream([{ id: 'task1', name: 'Task', input: { subagent_type: 'Explore', prompt: 'look around' } }])),
      // child: call Echo, then answer
      () => sseResponse(toolStream([{ id: 'c1', name: 'Echo', input: { text: 'inner' } }])),
      () => sseResponse(textStream('child report')),
      // parent final
      () => sseResponse(textStream('parent done')),
    ]);
    const explore: AgentDef = { name: 'Explore', description: 'search', tools: ['Echo', 'Task'], model: 'flash', systemPrompt: 'You explore.', source: 'builtin' };
    const progress: string[] = [];
    let output = '';
    const task = echoTool({
      name: 'Task',
      inputSchema: { type: 'object', properties: { subagent_type: { type: 'string' }, prompt: { type: 'string' } }, required: ['prompt'] },
      isConcurrencySafe: () => false,
      call: async (i: any, ctx) => {
        const origProgress = ctx.onProgress;
        ctx.onProgress = (t) => { progress.push(t); origProgress?.(t); };
        output = await ctx.runSubagent!({ agentType: i.subagent_type, description: 'explore', prompt: i.prompt, signal: ctx.signal });
        const bad = await ctx.runSubagent!({ agentType: 'Nope', description: 'x', prompt: 'x', signal: ctx.signal });
        return { content: `${output}\n${bad}` };
      },
    });
    const agent = new Agent(agentOptions({ tools: [echoTool(), task], extensions: { ...emptyExtensions, agents: [explore] } }));
    const { events, on } = collect();
    await agent.run('delegate', on, new AbortController().signal);

    expect(output).toMatch(/^child report\n\n\[Explore subagent: 1 tool use · \d[\d,]* tokens · [\d.]+s\]$/);
    // child request: own system prompt, flash model, no Task tool
    const child = calls[1].body;
    expect(child.system).toContain('You explore.');
    expect(child.system).toContain('Working directory:');
    expect(child.model).toBe('abliterated-model-large-flash');
    expect(child.tools.map((t: any) => t.name)).toEqual(['Echo']);
    // progress for the Task call shows the child's tool label
    expect(events.some((e) => e.type === 'tool_progress' && e.id === 'task1' && e.text === 'Echo(inner)')).toBe(true);
    const res = (agent.messages[2].content as ToolResultBlock[])[0];
    expect(res.content).toContain('unknown agent type "Nope"');
    expect(res.content).toContain('Valid agent types: Explore');
  });
});

describe('agent state', () => {
  it('clear keeps cost; setModel updates the window; schema validation coerces', async () => {
    mockFetch([() => sseResponse(textStream('hi'))]);
    const agent = new Agent(agentOptions());
    agent.todos = [{ content: 'x', status: 'pending' }];
    await agent.run('hi', () => {}, new AbortController().signal);
    const cost = agent.totalCostUsd;
    agent.clear();
    expect(agent.messages).toEqual([]);
    expect(agent.todos).toEqual([]);
    expect(agent.contextTokens).toBe(0);
    expect(agent.totalCostUsd).toBe(cost);
    agent.setModel('v1');
    expect(agent.model).toBe('abliterated-model');
    expect(agent.contextWindow).toBe(262144);

    const input: any = { n: '5', flag: 'true' };
    expect(validateAgainstSchema(input, { type: 'object', properties: { n: { type: 'integer' }, flag: { type: 'boolean' } } })).toBeUndefined();
    expect(input).toEqual({ n: 5, flag: true });
    expect(validateAgainstSchema({ n: 'abc' }, { type: 'object', properties: { n: { type: 'number' } } })).toMatch(/n must be of type number/);
  });
});
