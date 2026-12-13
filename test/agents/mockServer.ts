/**
 * A localhost mock of the provider's streaming messages endpoint. Each request is answered by
 * `route`, which sees the parsed request body and returns an SSE string (or a promise of one, so a
 * test can hold a response back).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockRequest {
  model: string;
  system: string;
  messages: any[];
  tools: Array<{ name: string }>;
}

export interface MockServer {
  url: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

export function systemText(body: any): string {
  const s = body?.system;
  if (typeof s === 'string') return s;
  if (Array.isArray(s)) return s.map((b: any) => b?.text ?? '').join('\n');
  return '';
}

export function firstUserText(body: MockRequest): string {
  const m = body.messages.find((x) => x.role === 'user');
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  return m.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
}

/** All tool_result contents in the request, as text. */
export function toolResults(body: MockRequest): Array<{ id: string; text: string; isError: boolean }> {
  const out: Array<{ id: string; text: string; isError: boolean }> = [];
  for (const m of body.messages) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type !== 'tool_result') continue;
      const text = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c: any) => c.text ?? '').join('\n');
      out.push({ id: b.tool_use_id, text, isError: !!b.is_error });
    }
  }
  return out;
}

export async function startMockServer(route: (body: MockRequest) => string | Promise<string>): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/v1/messages')) {
        res.writeHead(404).end();
        return;
      }
      const parsed = JSON.parse(raw);
      const body: MockRequest = { model: parsed.model, system: systemText(parsed), messages: parsed.messages ?? [], tools: parsed.tools ?? [] };
      requests.push(body);
      try {
        const sse = await route(body);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse);
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'mock_error', message: String((e as Error).message) } }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
