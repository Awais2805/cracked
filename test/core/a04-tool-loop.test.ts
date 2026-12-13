import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../src/core/agent.js';
import type { Message, ToolResultBlock } from '../../src/types.js';
import { agentOptions, collect, echoTool, mockFetch, sse, sseResponse, textStream, toolStream } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function toolUseIds(messages: Message[]): string[] {
  return messages.flatMap((m) => (m.role === 'assistant' && Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === 'tool_use')
    .map((b: any) => b.id);
}

/** Every tool_use id is a unique non-empty string and is answered, in order, by the next message. */
function assertPaired(messages: Message[]) {
  const ids = toolUseIds(messages);
  for (const id of ids) expect(typeof id === 'string' && id.length > 0, `bad id ${String(id)}`).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'assistant' || typeof m.content === 'string') continue;
    const uses = m.content.filter((b) => b.type === 'tool_use').map((b: any) => b.id);
    if (!uses.length) continue;
    const got = (messages[i + 1].content as any[]).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
    expect(got).toEqual(uses);
  }
}

/** A tool_use stream whose content_block_start omits the id field entirely. */
function idlessToolStream(name: string, input: unknown): string {
  return sse([
    ['message_start', { type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name, input: {} } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

/** A tool_use stream whose argument JSON is cut off. */
function brokenJsonStream(id: string): string {
  return sse([
    ['message_start', { type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'Echo', input: {} } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"text": "unterminated' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 3 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

describe('a04 tool loop: tool_use id pairing', () => {
  it('gives duplicate tool_use ids in one response unique ids, each answered by its own result', async () => {
    const calls = mockFetch([
      () => sseResponse(toolStream([
        { id: 'dup', name: 'Echo', input: { text: 'one' } },
        { id: 'dup', name: 'Echo', input: { text: 'two' } },
      ])),
      () => sseResponse(textStream('done')),
    ]);
    const agent = new Agent(agentOptions());
    await agent.run('go', () => {}, new AbortController().signal);
    assertPaired(agent.messages);
    const res = agent.messages[2].content as ToolResultBlock[];
    expect(res.map((r) => r.content)).toEqual(['echo: one', 'echo: two']);
    // the request sent back to the API has unique ids too
    const sent = calls[1].body.messages;
    const sentIds = sent[1].content.filter((b: any) => b.type === 'tool_use').map((b: any) => b.id);
    expect(new Set(sentIds).size).toBe(2);
    expect(sent[2].content.map((b: any) => b.tool_use_id)).toEqual(sentIds);
  });

  it('assigns an id to a tool_use the model sent without one', async () => {
    const calls = mockFetch([
      () => sseResponse(idlessToolStream('Echo', { text: 'hi' })),
      () => sseResponse(textStream('done')),
    ]);
    const agent = new Agent(agentOptions());
    const { events, on } = collect();
    await agent.run('go', on, new AbortController().signal);
    assertPaired(agent.messages);
    const id = toolUseIds(agent.messages)[0];
    const start = events.find((e) => e.type === 'tool_start') as any;
    expect(start.id).toBe(id);
    expect(calls[1].body.messages[2].content[0].tool_use_id).toBe(id);
  });

  it('renames a tool_use id that repeats one from an earlier turn', async () => {
    const calls = mockFetch([
      () => sseResponse(toolStream([{ id: 'call_0', name: 'Echo', input: { text: 'a' } }])),
      () => sseResponse(toolStream([{ id: 'call_0', name: 'Echo', input: { text: 'b' } }])),
      () => sseResponse(textStream('done')),
    ]);
    const agent = new Agent(agentOptions());
    await agent.run('go', () => {}, new AbortController().signal);
    assertPaired(agent.messages);
    expect(toolUseIds(agent.messages)[0]).toBe('call_0'); // the first, unique id is left alone
    const sentIds = toolUseIds(calls[2].body.messages);
    expect(new Set(sentIds).size).toBe(2);
  });
});

describe('a04 tool loop: malformed calls and max turns', () => {
  it('reports cut-off tool JSON as an error result without calling the tool, then continues', async () => {
    let called = 0;
    mockFetch([
      () => sseResponse(brokenJsonStream('bj')),
      () => sseResponse(textStream('retrying later')),
    ]);
    const agent = new Agent(agentOptions({ tools: [echoTool({ call: async () => { called++; return { content: 'x' }; } })] }));
    const { events, on } = collect();
    await agent.run('go', on, new AbortController().signal);
    expect(called).toBe(0);
    assertPaired(agent.messages);
    const res = (agent.messages[2].content as ToolResultBlock[])[0];
    expect(res.is_error).toBe(true);
    expect(res.content).toContain('not valid JSON');
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', stopReason: 'end_turn' });
  });

  it('stops at maxTurns with a valid history and the next run carries on', async () => {
    const calls = mockFetch([
      () => sseResponse(toolStream([{ id: 't1', name: 'Echo', input: { text: 'a' } }])),
      () => sseResponse(textStream('second run answer')),
    ]);
    const agent = new Agent(agentOptions({ maxTurns: 1 }));
    const { events, on } = collect();
    await agent.run('go', on, new AbortController().signal);
    expect(calls.length).toBe(1);
    expect(events.at(-1)).toEqual({ type: 'turn_end', stopReason: 'max_turns', interrupted: false });
    assertPaired(agent.messages);
    await agent.run('continue', () => {}, new AbortController().signal);
    const sent = calls[1].body.messages;
    expect(sent.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(sent[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 't1' });
    expect(sent[2].content.at(-1)).toEqual({ type: 'text', text: 'continue' });
  });
});
