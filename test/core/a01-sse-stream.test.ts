import { afterEach, describe, expect, it } from 'vitest';
import { ApiError, complete, parseSSE, streamMessage } from '../../src/api/client.js';
import type { StreamEvent } from '../../src/types.js';
import { mockFetch, sse, sseResponse, textStream, toolStream } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const conn = { apiUrl: 'https://api.test.invalid', apiKey: 'k' };
const req = { model: 'm', system: '', messages: [{ role: 'user' as const, content: 'x' }], maxTokens: 100 };

async function all<T>(g: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of g) out.push(x);
  return out;
}

/** A Response whose body streams the given raw byte chunks. */
function byteResponse(parts: Uint8Array[], ctype = 'text/event-stream'): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) { for (const p of parts) c.enqueue(p); c.close(); },
  });
  return new Response(body, { status: 200, headers: { 'content-type': ctype } });
}

async function run(res: () => Response): Promise<{ events: StreamEvent[]; result: any }> {
  mockFetch([res]);
  const gen = streamMessage(req, conn);
  const events: StreamEvent[] = [];
  let r = await gen.next();
  while (!r.done) { events.push(r.value); r = await gen.next(); }
  return { events, result: r.value };
}

describe('a01 parseSSE edge cases', () => {
  it('holds a CR at a chunk end until it knows whether an LF follows', async () => {
    async function* parts() {
      const enc = new TextEncoder();
      for (const p of ['data: a\r', '\n\r', '\ndata: b\r\n\r\n']) yield enc.encode(p);
    }
    const msgs = await all(parseSSE(parts()));
    expect(msgs.map((m) => m.data)).toEqual(['a', 'b']);
  });

  it('joins multi-line data and ignores id/retry/unknown fields', async () => {
    async function* parts() { yield 'retry: 10\nid: 7\nfoo: bar\ndata: {"a":\ndata: 1}\n\n'; }
    const msgs = await all(parseSSE(parts()));
    expect(msgs).toEqual([{ event: 'message', data: '{"a":\n1}', id: '7' }]);
    expect(JSON.parse(msgs[0].data)).toEqual({ a: 1 });
  });
});

describe('a01 streamMessage parsing', () => {
  it('assembles a whole stream delivered one byte at a time, with CRLF and multi-byte text', async () => {
    const text = 'héllo — 日本語 🎉';
    const body = textStream(text, { thinking: 'ünïcode 🤔', signature: 'sig' }).replace(/\n/g, '\r\n');
    const bytes = new TextEncoder().encode(body);
    const parts = [...bytes].map((b) => new Uint8Array([b]));
    const { events, result } = await run(() => byteResponse(parts));
    expect(result.message.content).toEqual([
      { type: 'thinking', thinking: 'ünïcode 🤔', signature: 'sig' },
      { type: 'text', text },
    ]);
    expect(events.filter((e) => e.type === 'text_delta').map((e: any) => e.text).join('')).toBe(text);
    expect(result.stopReason).toBe('end_turn');
  });

  it('assembles interleaved tool-call deltas by index', async () => {
    const ms = ['message_start', { type: 'message_start', message: { id: 'x', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }] as [string, unknown];
    const d = (index: number, partial_json: string) => ['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } }] as [string, unknown];
    const body = sse([
      ms,
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a', name: 'A', input: {} } }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'b', name: 'B', input: {} } }],
      d(1, '{"y":'), d(0, '{"x":"é'), d(1, '2}'), d(0, '"}'),
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const { result } = await run(() => sseResponse(body));
    expect(result.message.content).toEqual([
      { type: 'tool_use', id: 'a', name: 'A', input: { x: 'é' } },
      { type: 'tool_use', id: 'b', name: 'B', input: { y: 2 } },
    ]);
    expect(result.usage).toMatchObject({ input_tokens: 1, output_tokens: 9 });
  });

  it('stops at [DONE] after message_delta and keeps the result', async () => {
    const body = toolStream([{ id: 't', name: 'E', input: { q: 1 } }]).replace(/event: message_stop\ndata: [^\n]*\n\n$/, 'data: [DONE]\n\n');
    expect(body).toContain('[DONE]');
    const { result } = await run(() => sseResponse(body));
    expect(result.stopReason).toBe('tool_use');
    expect(result.message.content.at(-1)).toEqual({ type: 'tool_use', id: 't', name: 'E', input: { q: 1 } });
  });

  it('reports a plain-text `event: error` payload instead of dropping it', async () => {
    mockFetch([() => sseResponse(
      sse([['message_start', { type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }]])
      + 'event: error\ndata: upstream overloaded, try later\n\n',
    )]);
    const err = await complete(req, conn).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toContain('upstream overloaded, try later');
    expect(err.retryable).toBe(true);
  });

  it('turns a malformed JSON (non-stream) body into a retryable ApiError', async () => {
    mockFetch([() => new Response('{"type":"message", "content": [', { status: 200, headers: { 'content-type': 'application/json' } })]);
    const err = await complete(req, conn).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.retryable).toBe(true);
  });

  it('keeps redacted thinking blocks verbatim', async () => {
    const body = sse([
      ['message_start', { type: 'message_start', message: { id: 'x', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'opaque' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const { result } = await run(() => sseResponse(body));
    expect(result.message.content).toEqual([{ type: 'redacted_thinking', data: 'opaque' }]);
  });
});
