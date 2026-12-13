import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../src/core/agent.js';
import type { Message, ToolContext } from '../../src/types.js';
import { agentOptions, collect, echoTool, hangingResponse, mockFetch, sse, sseResponse, textStream, toolStream } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function assertValidHistory(messages: Message[]) {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (i > 0) expect(m.role).not.toBe(messages[i - 1].role);
    if (m.role !== 'assistant' || typeof m.content === 'string') continue;
    const ids = m.content.filter((b) => b.type === 'tool_use').map((b: any) => b.id);
    if (!ids.length) continue;
    const got = (messages[i + 1].content as any[]).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
    expect(got).toEqual(ids);
  }
}

const head = (evs: Array<[string, unknown]>) => sse([
  ['message_start', { type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }],
  ...evs,
]);

describe('a05 interrupt handling', () => {
  it('abort mid-stream keeps the finished signed thinking block ahead of a salvaged tool_use', async () => {
    const ctrl = new AbortController();
    const first = head([
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig9' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'Echo', input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"text":"a"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't2', name: 'Echo', input: {} } }],
    ]);
    const calls = mockFetch([(init) => hangingResponse(first, init.signal), () => sseResponse(textStream('ok'))]);
    const agent = new Agent(agentOptions());
    const { events, on } = collect();
    await agent.run('go', (e) => { on(e); if (e.type === 'thinking_delta') setTimeout(() => ctrl.abort(), 10); }, ctrl.signal);
    expect(events.at(-1)).toEqual({ type: 'turn_end', stopReason: null, interrupted: true });
    assertValidHistory(agent.messages);
    expect(agent.messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'plan', signature: 'sig9' },
        { type: 'tool_use', id: 't1', name: 'Echo', input: { text: 'a' } },
      ],
    });
    // the next request sends the thinking block back with its signature
    await agent.run('next', () => {}, new AbortController().signal);
    const sent = calls[1].body.messages[1];
    expect(sent.content[0]).toEqual({ type: 'thinking', thinking: 'plan', signature: 'sig9' });
    assertValidHistory(agent.messages);
  });

  it('abort mid-stream with only finished thinking leaves no empty assistant message', async () => {
    const ctrl = new AbortController();
    const first = head([
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 's' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ]);
    mockFetch([(init) => hangingResponse(first, init.signal)]);
    const agent = new Agent(agentOptions());
    await agent.run('go', (e) => { if (e.type === 'thinking_delta') setTimeout(() => ctrl.abort(), 10); }, ctrl.signal);
    expect(agent.messages).toEqual([{ role: 'user', content: 'go' }]);
  });

  it('a tool left running by an interrupt still sees its own turn as aborted after a new turn starts', async () => {
    const ctrl1 = new AbortController();
    let seen: boolean | undefined;
    let finished!: () => void;
    const done = new Promise<void>((r) => { finished = r; });
    const slow = echoTool({
      name: 'Slow',
      isConcurrencySafe: () => false,
      call: async (_i: any, ctx: ToolContext) => {
        setTimeout(() => ctrl1.abort(), 5);
        await new Promise((r) => setTimeout(r, 60)); // ignores the signal, like a busy loop between checks
        seen = ctx.signal.aborted;
        finished();
        return { content: 'late' };
      },
    });
    mockFetch([() => sseResponse(toolStream([{ id: 's1', name: 'Slow', input: { text: 'x' } }])), () => sseResponse(textStream('ok'))]);
    const agent = new Agent(agentOptions({ tools: [slow] }));
    const { events, on } = collect();
    await agent.run('go', on, ctrl1.signal);
    expect(events.at(-1)).toEqual({ type: 'turn_end', stopReason: null, interrupted: true });
    // the user sends the next (queued) message straight away
    const ctrl2 = new AbortController();
    await agent.run('next', () => {}, ctrl2.signal);
    await done;
    expect(seen).toBe(true);
    expect(ctrl2.signal.aborted).toBe(false);
    assertValidHistory(agent.messages);
    expect(agent.messages.at(-1)).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] });
  });
});
