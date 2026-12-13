import type {
  AssistantResult,
  ContentBlock,
  Message,
  ModelInfo,
  ModelRequest,
  StreamEvent,
  ToolUseBlock,
  Usage,
} from '../types.js';
import { MODELS, thinkingBudget } from './models.js';

/**
 * Streaming client for the provider's /v1/messages endpoint.
 *
 * Provider notes (verified live): standard SSE events (message_start, content_block_start/delta/stop,
 * message_delta, message_stop, ping, error). message_delta carries a FULL usage object (input, output,
 * cache_read, cache_creation), not just output_tokens, so usage is merged field by field.
 */

export interface Connection { apiUrl: string; apiKey: string }

const API_VERSION = '2023-06-01';
/** Abort the stream when no bytes arrive for this long. */
const STREAM_IDLE_TIMEOUT_MS = 5 * 60_000;

// ───────────────────────────── errors ─────────────────────────────

export class ApiError extends Error {
  status?: number;
  retryable: boolean;
  /** provider error type, e.g. overloaded_error, invalid_request_error */
  type?: string;
  /** from a retry-after header, when present */
  retryAfterMs?: number;
  constructor(message: string, opts: { status?: number; retryable?: boolean; type?: string; retryAfterMs?: number; cause?: unknown } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = opts.status;
    this.type = opts.type;
    this.retryAfterMs = opts.retryAfterMs;
    this.retryable = opts.retryable ?? isRetryable(opts.status, opts.type);
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

const RETRYABLE_TYPES = new Set(['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error']);

function isRetryable(status?: number, type?: string): boolean {
  if (type && (RETRYABLE_TYPES.has(type) || /overload/i.test(type))) return true;
  if (status === undefined) return true; // network-level failure
  return status === 408 || status === 409 || status === 429 || status === 529 || status >= 500;
}

/** True for a 400 that says the prompt does not fit the context window. */
export function isContextOverflowError(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false;
  if (e.status !== undefined && e.status !== 400 && e.status !== 413) return false;
  const m = e.message;
  if (/budget_tokens|max_tokens must|max_tokens:/i.test(m)) return false;
  return /context|too long|too many tokens|exceeds? .*tokens|prompt is too|input length/i.test(m);
}

function isAbortError(e: unknown): boolean {
  return !!e && typeof e === 'object' && ((e as { name?: string }).name === 'AbortError' || (e as { code?: string }).code === 'ABORT_ERR');
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const date = Date.parse(h);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function networkError(e: unknown): ApiError {
  const err = e as { message?: string; cause?: { code?: string; message?: string } };
  const code = err?.cause?.code;
  const detail = err?.cause?.message ?? err?.message ?? String(e);
  return new ApiError(`Network error${code ? ` (${code})` : ''}: ${detail}`, { retryable: true, cause: e });
}

async function errorFromResponse(res: Response): Promise<ApiError> {
  let text = '';
  try { text = await res.text(); } catch { /* ignore */ }
  let message = text.trim() || res.statusText || `HTTP ${res.status}`;
  let type: string | undefined;
  try {
    const j = JSON.parse(text);
    const e = j?.error ?? j;
    if (typeof e?.message === 'string') message = e.message;
    else if (typeof j?.error === 'string' && j.error.trim()) message = j.error.trim();
    else if (typeof j?.detail === 'string') message = j.detail;
    if (typeof e?.type === 'string') type = e.type;
  } catch { /* not JSON */ }
  if (message.length > 2000) message = message.slice(0, 2000) + '…';
  return new ApiError(`API error ${res.status}${type ? ` ${type}` : ''}: ${message}`, {
    status: res.status,
    type,
    retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
  });
}

// ───────────────────────────── SSE parsing ─────────────────────────────

export interface SSEMessage { event: string; data: string; id?: string }

/**
 * Parse a byte stream as Server-Sent Events. Handles CRLF/CR/LF line endings, events split across
 * chunks, multi-line `data:` fields, comments, and a final event without a trailing blank line.
 */
export async function* parseSSE(stream: AsyncIterable<Uint8Array | string>): AsyncGenerator<SSEMessage> {
  const decoder = new TextDecoder();
  let buf = '';
  let event = '';
  let data: string[] = [];
  let id: string | undefined;
  let hasData = false;

  function* flushLine(line: string): Generator<SSEMessage> {
    if (line === '') {
      if (hasData) yield { event: event || 'message', data: data.join('\n'), id };
      event = '';
      data = [];
      hasData = false;
      return;
    }
    if (line.startsWith(':')) return; // comment
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') { data.push(value); hasData = true; }
    else if (field === 'id') id = value;
  }

  for await (const chunk of stream) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i];
      if (c !== '\n' && c !== '\r') continue;
      // a CR at the very end may be followed by LF in the next chunk: wait for more data
      if (c === '\r' && i === buf.length - 1) break;
      const line = buf.slice(start, i);
      if (c === '\r' && buf[i + 1] === '\n') i++;
      start = i + 1;
      yield* flushLine(line);
    }
    buf = buf.slice(start);
  }
  buf += decoder.decode();
  if (buf.length) {
    for (const line of buf.split(/\r\n|\r|\n/)) yield* flushLine(line);
  }
  yield* flushLine('');
}

// ───────────────────────────── request building ─────────────────────────────

/** Remove content the provider would reject or that carries no information. */
export function sanitizeMessages(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content.length ? m.content : '(empty)' });
      continue;
    }
    const blocks: ContentBlock[] = [];
    for (const b of m.content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'thinking') {
        if (!b.thinking || !b.thinking.trim()) continue; // never send empty thinking blocks back
        blocks.push(b.signature ? { type: 'thinking', thinking: b.thinking, signature: b.signature } : { type: 'thinking', thinking: b.thinking });
      } else if (b.type === 'text') {
        if (!b.text) continue;
        blocks.push(b);
      } else if (b.type === 'tool_result') {
        let content = b.content;
        if (Array.isArray(content)) {
          content = content.filter((c) => !(c.type === 'text' && !c.text));
          if (content.length === 0) content = '(no output)';
        } else if (!content) content = '(no output)';
        blocks.push({ ...b, content });
      } else if (b.type === 'tool_use') {
        const input = b.input && typeof b.input === 'object' && !Array.isArray(b.input) ? b.input : {};
        blocks.push({ type: 'tool_use', id: b.id, name: b.name, input });
      } else {
        blocks.push(b);
      }
    }
    if (blocks.length === 0) blocks.push({ type: 'text', text: m.role === 'assistant' ? '(no content)' : '(empty)' });
    // an assistant turn may not end with a thinking block alone: keep it valid
    out.push({ role: m.role, content: blocks });
  }
  return out;
}

export function buildRequestBody(req: ModelRequest, stream: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens,
    messages: sanitizeMessages(req.messages),
    stream,
  };
  if (req.system) body.system = req.system;
  if (req.tools && req.tools.length) body.tools = req.tools;
  const budget = thinkingBudget(req.effort, req.maxTokens);
  if (budget !== undefined) body.thinking = { type: 'enabled', budget_tokens: budget };
  if (typeof req.temperature === 'number') body.temperature = req.temperature;
  return body;
}

function baseUrl(apiUrl: string): string {
  return (apiUrl || 'https://api.abliteration.ai').replace(/\/+$/, '').replace(/\/v1$/, '');
}

// ───────────────────────────── streaming ─────────────────────────────

function mergeUsage(into: Usage, from: any): void {
  if (!from || typeof from !== 'object') return;
  for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
    const v = from[k];
    if (typeof v === 'number' && Number.isFinite(v)) (into as any)[k] = v;
  }
}

/** Parse accumulated tool input JSON. Invalid JSON yields a marker object the agent reports as an error. */
export function parseToolInput(raw: string, initial: unknown): any {
  if (!raw.trim()) return initial && typeof initial === 'object' ? initial : {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v };
  } catch (e) {
    return { __invalid_json__: raw.length > 4000 ? raw.slice(0, 4000) + '…' : raw, __parse_error__: (e as Error).message };
  }
}

interface BlockState { block: ContentBlock; json: string; done: boolean }

export async function* streamMessage(
  req: ModelRequest,
  conn: Connection,
): AsyncGenerator<StreamEvent, AssistantResult> {
  const signal = req.signal;
  if (signal?.aborted) throw abortError(signal);

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idledOut = false;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { idledOut = true; ctrl.abort(); }, STREAM_IDLE_TIMEOUT_MS);
  };

  try {
    let res: Response;
    resetIdle();
    try {
      res = await fetch(`${baseUrl(conn.apiUrl)}/v1/messages`, {
        method: 'POST',
        headers: {
          'x-api-key': conn.apiKey,
          'anthropic-version': API_VERSION,
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body: JSON.stringify(buildRequestBody(req, true)),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (signal?.aborted) throw abortError(signal);
      if (idledOut) throw new ApiError('Timed out waiting for the API to respond', { retryable: true });
      throw networkError(e);
    }
    if (!res.ok) throw await errorFromResponse(res);
    if (!res.body) throw new ApiError('API returned an empty response body', { status: res.status, retryable: true });

    const ctype = res.headers.get('content-type') ?? '';
    if (ctype.includes('application/json')) {
      // Some gateways answer a stream request with a plain JSON message; accept it.
      let j: any;
      try {
        j = JSON.parse(await res.text());
      } catch (e) {
        if (signal?.aborted) throw abortError(signal);
        if (idledOut) throw new ApiError('Timed out waiting for the API to respond', { retryable: true });
        if (e instanceof SyntaxError) throw new ApiError(`API returned invalid JSON: ${e.message}`, { status: res.status, retryable: true, cause: e });
        if (isAbortError(e)) throw abortError(signal);
        throw networkError(e);
      }
      if (j?.type === 'error') throw new ApiError(`API error: ${j.error?.message ?? 'unknown'}`, { status: res.status, type: j.error?.type });
      return yield* replayMessage(j);
    }

    const blocks = new Map<number, BlockState>();
    const usage: Usage = { input_tokens: 0, output_tokens: 0 };
    let stopReason: string | null = null;
    let sawStart = false;
    let sawStop = false;
    let msgId = '';
    let model = req.model;

    const bytes = (async function* () {
      const reader = res.body!.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          resetIdle();
          if (value) yield value;
        }
      } finally {
        // release the connection when the consumer stops early (message_stop, abort, error)
        try { await reader.cancel(); } catch { /* ignore */ }
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    })();

    try {
      for await (const sse of parseSSE(bytes)) {
        if (sse.event === 'ping' || !sse.data) continue;
        let ev: any;
        try { ev = JSON.parse(sse.data); } catch {
          if (sse.data.trim() === '[DONE]') break;
          // a non-JSON error event still carries the reason: report it rather than dropping it
          if (sse.event === 'error') throw new ApiError(`API stream error: ${sse.data.slice(0, 2000)}`, { retryable: true });
          continue; // tolerate junk lines
        }
        const type: string = ev?.type ?? sse.event;
        if (sse.event === 'error' || type === 'error') {
          const err = ev?.error ?? ev;
          const etype = typeof err?.type === 'string' ? err.type : undefined;
          throw new ApiError(`API stream error${etype ? ` ${etype}` : ''}: ${err?.message ?? sse.data}`, {
            type: etype,
            status: typeof ev?.status === 'number' ? ev.status : undefined,
            retryable: etype ? RETRYABLE_TYPES.has(etype) || /overload/i.test(etype) : true,
          });
        }
        switch (type) {
          case 'message_start': {
            sawStart = true;
            const m = ev.message ?? {};
            msgId = m.id ?? '';
            model = m.model ?? model;
            mergeUsage(usage, m.usage);
            yield { type: 'message_start', id: msgId, model, usage: { ...usage } };
            break;
          }
          case 'content_block_start': {
            const index: number = ev.index ?? blocks.size;
            const cb = ev.content_block ?? {};
            let block: ContentBlock;
            if (cb.type === 'text') block = { type: 'text', text: cb.text ?? '' };
            else if (cb.type === 'thinking') block = { type: 'thinking', thinking: cb.thinking ?? '', ...(cb.signature ? { signature: cb.signature } : {}) };
            else if (cb.type === 'tool_use') block = { type: 'tool_use', id: cb.id, name: cb.name, input: cb.input ?? {} };
            else block = { ...cb };
            blocks.set(index, { block, json: '', done: false });
            yield { type: 'block_start', index, block: structuredClone(block) };
            break;
          }
          case 'content_block_delta': {
            const index: number = ev.index ?? 0;
            const st = blocks.get(index);
            const d = ev.delta ?? {};
            if (!st) break;
            if (d.type === 'text_delta' && st.block.type === 'text') {
              const t = d.text ?? '';
              st.block.text += t;
              if (t) yield { type: 'text_delta', index, text: t };
            } else if (d.type === 'thinking_delta' && st.block.type === 'thinking') {
              const t = d.thinking ?? '';
              st.block.thinking += t;
              if (t) yield { type: 'thinking_delta', index, text: t };
            } else if (d.type === 'signature_delta' && st.block.type === 'thinking') {
              st.block.signature = (st.block.signature ?? '') + (d.signature ?? '');
            } else if (d.type === 'input_json_delta' && st.block.type === 'tool_use') {
              const p = d.partial_json ?? '';
              st.json += p;
              if (p) yield { type: 'tool_input_delta', index, partialJson: p };
            }
            break;
          }
          case 'content_block_stop': {
            const index: number = ev.index ?? 0;
            const st = blocks.get(index);
            if (!st || st.done) break;
            finaliseBlock(st);
            yield { type: 'block_stop', index, block: structuredClone(st.block) };
            break;
          }
          case 'message_delta': {
            if (ev.delta && 'stop_reason' in ev.delta) stopReason = ev.delta.stop_reason ?? null;
            mergeUsage(usage, ev.usage);
            break;
          }
          case 'message_stop': {
            sawStop = true;
            mergeUsage(usage, ev.usage ?? ev.message?.usage);
            break;
          }
          default:
            break;
        }
        if (sawStop) break;
      }
    } catch (e) {
      if (signal?.aborted) throw abortError(signal);
      if (idledOut) throw new ApiError('The API stream stalled (no data for 5 minutes)', { retryable: true });
      if (e instanceof ApiError) throw e;
      if (isAbortError(e)) throw abortError(signal);
      throw networkError(e);
    }

    if (signal?.aborted) throw abortError(signal);
    if (!sawStart && blocks.size === 0) throw new ApiError('API stream ended before any message was received', { retryable: true });
    if (!sawStop && stopReason === null) throw new ApiError('API stream ended unexpectedly (connection dropped mid-response)', { retryable: true });

    const content: ContentBlock[] = [];
    for (const idx of [...blocks.keys()].sort((a, b) => a - b)) {
      const st = blocks.get(idx)!;
      if (!st.done) {
        finaliseBlock(st);
        yield { type: 'block_stop', index: idx, block: structuredClone(st.block) };
      }
      content.push(st.block);
    }
    yield { type: 'message_stop', stopReason, usage: { ...usage } };
    return { message: { role: 'assistant', content }, stopReason, usage };
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function finaliseBlock(st: BlockState): void {
  st.done = true;
  if (st.block.type === 'tool_use') {
    (st.block as ToolUseBlock).input = parseToolInput(st.json, st.block.input);
  }
}

/** Turn a non-streamed message JSON into the same event sequence. */
async function* replayMessage(j: any): AsyncGenerator<StreamEvent, AssistantResult> {
  const usage: Usage = { input_tokens: 0, output_tokens: 0 };
  mergeUsage(usage, j?.usage);
  yield { type: 'message_start', id: j?.id ?? '', model: j?.model ?? '', usage: { ...usage } };
  const content: ContentBlock[] = Array.isArray(j?.content) ? j.content : [];
  for (let i = 0; i < content.length; i++) {
    const b = content[i];
    yield { type: 'block_start', index: i, block: b };
    if (b.type === 'text' && b.text) yield { type: 'text_delta', index: i, text: b.text };
    if (b.type === 'thinking' && b.thinking) yield { type: 'thinking_delta', index: i, text: b.thinking };
    yield { type: 'block_stop', index: i, block: b };
  }
  const stopReason = j?.stop_reason ?? null;
  yield { type: 'message_stop', stopReason, usage: { ...usage } };
  return { message: { role: 'assistant', content }, stopReason, usage };
}

/** Run a request to completion and return only the final result. */
export async function complete(req: ModelRequest, conn: Connection): Promise<AssistantResult> {
  const gen = streamMessage(req, conn);
  while (true) {
    const r = await gen.next();
    if (r.done) return r.value;
  }
}

/** Text of an assistant result (text blocks joined). */
export function resultText(r: AssistantResult | Message): string {
  const m = 'message' in r ? r.message : r;
  if (typeof m.content === 'string') return m.content;
  return m.content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('');
}

/** GET /v1/models (Bearer auth). Known ids keep their alias. */
export async function listModels(conn: Connection, signal?: AbortSignal): Promise<ModelInfo[]> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl(conn.apiUrl)}/v1/models`, {
      headers: { authorization: `Bearer ${conn.apiKey}`, accept: 'application/json' },
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw abortError(signal);
    throw networkError(e);
  }
  if (!res.ok) throw await errorFromResponse(res);
  const j: any = await res.json();
  const data: any[] = Array.isArray(j?.data) ? j.data : Array.isArray(j) ? j : [];
  return data
    .filter((m) => m && typeof m.id === 'string')
    .map((m) => {
      const known = MODELS.find((k) => k.id === m.id);
      return {
        id: m.id,
        alias: known?.alias,
        label: m.display_name ?? m.name ?? known?.label ?? m.id,
        contextWindow: typeof m.context_length === 'number' ? m.context_length : known?.contextWindow ?? 200000,
        defaultEffort: known?.defaultEffort ?? 'high',
      } satisfies ModelInfo;
    });
}
