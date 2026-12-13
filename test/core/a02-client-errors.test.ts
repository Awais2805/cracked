import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, complete } from '../../src/api/client.js';
import { mockFetch } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; vi.useRealTimers(); });

const conn = { apiUrl: 'https://api.test.invalid', apiKey: 'k' };
const req = { model: 'm', system: '', messages: [{ role: 'user' as const, content: 'x' }], maxTokens: 100 };

describe('a02 client error handling', () => {
  it('a02: malformed JSON from a gateway becomes a retryable ApiError, not a raw SyntaxError', async () => {
    mockFetch([() => new Response('{"type":"message","con', { status: 200, headers: { 'content-type': 'application/json' } })]);
    const err = await complete(req, conn).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(/invalid JSON/i);
  });

  it('a02: a stalled JSON (non-streamed) body times out as a retryable ApiError, not an AbortError', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockFetch([(init) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"type":"mess'));
          init.signal?.addEventListener('abort', () => {
            const e = new Error('aborted'); e.name = 'AbortError'; c.error(e);
          });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }]);
    const p = complete(req, conn).catch((e) => e);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 10);
    const err = await p;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.name).not.toBe('AbortError');
    expect(err.retryable).toBe(true);
  });

  it('a02: a user abort while reading a JSON body is still an AbortError', async () => {
    const ctrl = new AbortController();
    mockFetch([(init) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          init.signal?.addEventListener('abort', () => {
            const e = new Error('aborted'); e.name = 'AbortError'; c.error(e);
          });
          setTimeout(() => ctrl.abort(), 5);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }]);
    const err = await complete({ ...req, signal: ctrl.signal }, conn).catch((e) => e);
    expect(err.name).toBe('AbortError');
  });

  it('a02: surfaces a plain-string `error` field from OpenAI-style gateways', async () => {
    mockFetch([() => new Response(JSON.stringify({ error: 'Rate limit exceeded, try later' }), { status: 429, headers: { 'retry-after': '2' } })]);
    const err = await complete(req, conn).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toBe('API error 429: Rate limit exceeded, try later');
    expect(err.retryAfterMs).toBe(2000);
    expect(err.retryable).toBe(true);
  });
});
