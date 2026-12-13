import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../src/core/agent.js';
import { costUsd } from '../../src/api/models.js';
import type { AgentDef } from '../../src/types.js';
import {
  agentOptions,
  collect,
  emptyExtensions,
  hangingResponse,
  mockFetch,
  sse,
  sseResponse,
  textStream,
  toolStream,
} from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const head = (input: number) => sse([
  ['message_start', { type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: input, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }],
]);

describe('a07 usage accounting', () => {
  it('a07: an interrupted response still records the input tokens it consumed', async () => {
    const ctrl = new AbortController();
    mockFetch([(init) => hangingResponse(head(500), init.signal)]);
    const agent = new Agent(agentOptions());
    const { events, on } = collect();
    await agent.run('go', (e) => { on(e); if (e.type === 'text_delta') setTimeout(() => ctrl.abort(), 5); }, ctrl.signal);
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', interrupted: true });
    expect(agent.totalUsage.input_tokens).toBe(500);
    expect(agent.totalUsage.output_tokens).toBe(1);
    expect(agent.totalCostUsd).toBeCloseTo(costUsd(agent.model, { input_tokens: 500, output_tokens: 1 }), 12);
    expect(events.some((e) => e.type === 'usage')).toBe(true);
  });

  it('a07: a response that drops mid-stream and is retried counts both requests', async () => {
    const dropped = sseResponse(head(300)); // ends without message_stop -> retryable error
    mockFetch([() => dropped, () => sseResponse(textStream('ok'))]);
    const agent = new Agent(agentOptions(), { retryBaseMs: 1 });
    const { events, on } = collect();
    await agent.run('go', on, new AbortController().signal);
    expect(events.some((e) => e.type === 'retry')).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', stopReason: 'end_turn' });
    expect(agent.totalUsage.input_tokens).toBe(300 + 10);
    expect(agent.totalUsage.output_tokens).toBe(1 + 5);
  });

  it('a07: a completed response is recorded exactly once', async () => {
    mockFetch([() => sseResponse(textStream('hi'))]);
    const agent = new Agent(agentOptions());
    await agent.run('go', () => {}, new AbortController().signal);
    expect(agent.totalUsage).toMatchObject({ input_tokens: 10, output_tokens: 5 });
  });

  it('a07: an interrupted subagent still rolls its spend into the parent', async () => {
    const ctrl = new AbortController();
    const defs: AgentDef[] = [{ name: 'worker', description: 'w', systemPrompt: 'work', source: 'builtin' } as AgentDef];
    let n = 0;
    mockFetch([
      () => { n++; return sseResponse(toolStream([{ id: 't1', name: 'Task', input: { description: 'd', prompt: 'p', subagent_type: 'worker' } }])); },
      (init) => { n++; setTimeout(() => ctrl.abort(), 20); return hangingResponse(head(700), init.signal); },
    ]);
    const taskTool = {
      name: 'Task',
      description: 'run a subagent',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: () => true,
      renderCall: () => 'Task',
      call: async (i: any, ctx: any) => ({ content: await ctx.runSubagent({ agentType: i.subagent_type, prompt: i.prompt, description: i.description }) }),
    };
    const agent = new Agent(agentOptions({ tools: [taskTool as any], extensions: { ...emptyExtensions, agents: defs } }));
    await agent.run('go', () => {}, ctrl.signal);
    await new Promise((r) => setTimeout(r, 20)); // the parent stops waiting on abort; let the child settle
    expect(n).toBe(2);
    // parent turn (20 in / 30 out) + the interrupted subagent request (700 in / 1 out)
    expect(agent.totalUsage.input_tokens).toBe(720);
    expect(agent.totalUsage.output_tokens).toBe(31);
  });
});
