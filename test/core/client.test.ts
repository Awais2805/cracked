import { afterEach, describe, expect, it } from 'vitest';
import { ApiError, buildRequestBody, complete, isContextOverflowError, parseSSE, sanitizeMessages, streamMessage } from '../../src/api/client.js';
import { costUsd, modelInfo, resolveModel, thinkingBudget } from '../../src/api/models.js';
import { estimateTokens } from '../../src/core/tokens.js';
import type { StreamEvent } from '../../src/types.js';
import { mockFetch, sse, sseResponse, toolStream } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

async function* chunks(parts: string[]) {
  const enc = new TextEncoder();
  for (const p of parts) yield enc.encode(p);
}

async function all<T>(g: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of g) out.push(x);
  return out;
}

const conn = { apiUrl: 'https://api.test.invalid', apiKey: 'k' };

describe('parseSSE', () => {
  it('handles chunk boundaries, CRLF, multi-line data, comments and a missing final blank line', async () => {
    const raw = ': keepalive\r\nevent: a\r\ndata: {"x":\r\ndata: 1}\r\n\r\nevent: ping\ndata: {}\n\nevent: b\ndata: last';
    // split into every 3 bytes to exercise boundaries (including between \r and \n)
    const parts: string[] = [];
    for (let i = 0; i < raw.length; i += 3) parts.push(raw.slice(i, i + 3));
    const msgs = await all(parseSSE(chunks(parts)));
    expect(msgs).toEqual([
      { event: 'a', data: '{"x":\n1}', id: undefined },
      { event: 'ping', data: '{}', id: undefined },
      { event: 'b', data: 'last', id: undefined },
    ]);
  });

  it('decodes multi-byte UTF-8 split across chunks', async () => {
    const bytes = new TextEncoder().encode('data: héllo ✓\n\n');
    async function* split() { for (const b of bytes) yield new Uint8Array([b]); }
    const msgs = await all(parseSSE(split()));
    expect(msgs[0].data).toBe('héllo ✓');
  });
});

describe('streamMessage', () => {
  it('accumulates text, thinking with signature and tool input across deltas', async () => {
    const body = toolStream([{ id: 'tu_1', name: 'Echo', input: { text: 'hi' } }], 'Let me check.');
    const pieces: string[] = [];
    for (let i = 0; i < body.length; i += 7) pieces.push(body.slice(i, i + 7));
    const calls = mockFetch([() => sseResponse(pieces)]);
    const gen = streamMessage({ model: 'flash', system: 's', messages: [{ role: 'user', content: 'x' }], maxTokens: 4000, effort: 'low' }, conn);
    const events: StreamEvent[] = [];
    let r = await gen.next();
    while (!r.done) { events.push(r.value); r = await gen.next(); }
    const result = r.value;
    expect(result.stopReason).toBe('tool_use');
    expect(result.usage).toMatchObject({ input_tokens: 20, output_tokens: 30 });
    expect(result.message.content).toEqual([
      { type: 'thinking', thinking: 'plan', signature: 'sig123' },
      { type: 'text', text: 'Let me check.' },
      { type: 'tool_use', id: 'tu_1', name: 'Echo', input: { text: 'hi' } },
    ]);
    expect(events.filter((e) => e.type === 'thinking_delta').map((e: any) => e.text).join('')).toBe('plan');
    expect(events.some((e) => e.type === 'tool_input_delta')).toBe(true);
    expect(events.at(-1)?.type).toBe('message_stop');
    // request shape
    expect(calls[0].url).toBe('https://api.test.invalid/v1/messages');
    expect(calls[0].body.stream).toBe(true);
    expect(calls[0].body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
  });

  it('turns an `event: error` into a retryable ApiError for overload', async () => {
    mockFetch([() => sseResponse(sse([
      ['message_start', { type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }],
      ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }],
    ]))]);
    const err = await complete({ model: 'm', system: '', messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }, conn).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.retryable).toBe(true);
    expect(err.type).toBe('overloaded_error');
  });

  it('classifies HTTP errors and reads retry-after', async () => {
    mockFetch([
      () => new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }), { status: 429, headers: { 'retry-after': '3' } }),
      () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Request exceeds the model context window.' } }), { status: 400 }),
    ]);
    const req = { model: 'm', system: '', messages: [{ role: 'user' as const, content: 'x' }], maxTokens: 100 };
    const e1 = await complete(req, conn).catch((e) => e);
    expect(e1.status).toBe(429);
    expect(e1.retryable).toBe(true);
    expect(e1.retryAfterMs).toBe(3000);
    const e2 = await complete(req, conn).catch((e) => e);
    expect(e2.retryable).toBe(false);
    expect(isContextOverflowError(e2)).toBe(true);
    expect(isContextOverflowError(new ApiError('thinking.budget_tokens must be less than max_tokens.', { status: 400 }))).toBe(false);
  });

  it('treats a stream that drops mid-response as retryable', async () => {
    mockFetch([() => sseResponse(sse([
      ['message_start', { type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ]))]);
    const err = await complete({ model: 'm', system: '', messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }, conn).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.retryable).toBe(true);
  });

  it('classifies network failures as retryable', async () => {
    globalThis.fetch = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'socket hang up' } }); }) as any;
    const err = await complete({ model: 'm', system: '', messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }, conn).catch((e) => e);
    expect(err.retryable).toBe(true);
    expect(err.message).toContain('ECONNRESET');
  });
});

describe('request building', () => {
  it('drops empty thinking blocks and never sends an empty assistant message', () => {
    const out = sanitizeMessages([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'a' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '  ', signature: 's' }] },
    ]);
    expect(out[1].content).toEqual([{ type: 'text', text: 'a' }]);
    expect(out[2].content).toEqual([{ type: 'text', text: '(no content)' }]);
  });

  it('clamps the thinking budget below max_tokens and omits it when there is no room', () => {
    expect(thinkingBudget('max', 32000)).toBeLessThan(32000);
    expect(thinkingBudget('high', 1500)).toBeUndefined();
    const body = buildRequestBody({ model: 'm', system: '', messages: [], maxTokens: 1000, effort: 'max' }, true);
    expect(body.thinking).toBeUndefined();
  });
});

describe('models and tokens', () => {
  it('resolves aliases and falls back for unknown ids', () => {
    expect(resolveModel('flash')).toBe('abliterated-model-large-flash');
    expect(resolveModel('V2')).toBe('abliterated-model-large-v2');
    expect(modelInfo('mystery').contextWindow).toBe(200000);
    expect(modelInfo('mystery').defaultEffort).toBe('high');
    expect(costUsd('v1', { input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(1, 6);
  });

  it('estimates tokens from characters and images', () => {
    expect(estimateTokens('x'.repeat(35))).toBe(10);
    const t = estimateTokens([{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }]);
    expect(t).toBeGreaterThanOrEqual(1600);
  });
});
