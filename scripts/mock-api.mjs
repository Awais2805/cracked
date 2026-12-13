// A localhost stand-in for the provider API, used by scripts/smoke.mjs and test/e2e.
// Speaks the same protocol as the real one: GET /v1/models and streaming POST /v1/messages (SSE).
//
// The reply depends on the last user message:
// - it ends with a tool_result: answer with text that quotes the result ("tool said: ...")
// - the prompt contains "read <file>": call the Read tool on that file
// - the prompt contains "run <command>": call the Bash tool
// - the prompt contains "slow": stream a long answer slowly (for interrupt tests)
// - the prompt contains "markdown": answer with headings, a list and a code block
// - the prompt contains "background": start an Explore subagent in the background (Task tool); the
//   subagent answers "BG-REPORT" after `bgDelayMs`, and the parent's follow-up turn about it calls
//   TaskOutput, so the report reaches the final answer
// - anything else: echo the prompt back
import http from 'node:http';

const MODELS = [
  { id: 'abliterated-model-large-v2', display_name: 'Abliterated Large v2', context_length: 1000000 },
  { id: 'abliterated-model-large-flash', display_name: 'Abliterated Large Flash', context_length: 1048576 },
];

const MARKDOWN = [
  '# Heading',
  '',
  'Some **bold** text, `inline code` and a list:',
  '',
  '- one',
  '- two',
  '',
  '```ts',
  'function add(a: number, b: number): number {',
  '  return a + b;',
  '}',
  '```',
  '',
  'Done.',
].join('\n');

function sse(ev, data) {
  return `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b?.type === 'text' ? b.text : b?.type === 'tool_result' ? textOf(b.content) : ''))
    .join('\n');
}

/** Decide what to answer for a request body. */
export function plan(body, opts = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = typeof body?.system === 'string' ? body.system : JSON.stringify(body?.system ?? '');
  if (system.includes('You are running as a subagent')) return { text: 'BG-REPORT from the subagent', waitMs: opts.bgDelayMs ?? 1500 };
  const last = messages[messages.length - 1];
  const content = Array.isArray(last?.content) ? last.content : [];
  const result = content.find((b) => b?.type === 'tool_result');
  if (result) {
    const text = textOf(result.content).replace(/\s+/g, ' ').trim();
    return { text: `tool said: ${text.slice(0, 200)}` };
  }
  const prompt = textOf(last?.content);
  const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
  const finished = /Background subagents? (agent-\d+)/.exec(prompt);
  if (hasTools && finished) return { tool: { name: 'TaskOutput', input: { agent_id: finished[1] } } };
  if (hasTools && /\bbackground\b/i.test(prompt)) {
    return { tool: { name: 'Task', input: { subagent_type: 'Explore', description: 'look around', prompt: 'look around', run_in_background: true } } };
  }
  const read = /\bread (\S+)/i.exec(prompt);
  if (hasTools && read) return { tool: { name: 'Read', input: { file_path: read[1] } } };
  const run = /\brun `([^`]+)`/i.exec(prompt) ?? /\brun (.+)$/im.exec(prompt);
  if (hasTools && run) return { tool: { name: 'Bash', input: { command: run[1].trim(), description: 'run a command' } } };
  if (/\bslow\b/i.test(prompt)) return { text: Array.from({ length: 60 }, (_, i) => `line ${i + 1} of a slow answer\n`).join(''), delayMs: 100, chunks: 60 };
  if (/\bmarkdown\b/i.test(prompt)) return { text: MARKDOWN };
  return { text: `echo: ${prompt.trim().slice(0, 200)}` };
}

function writeStream(res, p, state) {
  const id = `msg_mock_${++state.count}`;
  const parts = [];
  parts.push(sse('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'mock', content: [], usage: { input_tokens: 12, output_tokens: 0 } } }));
  parts.push(sse('ping', { type: 'ping' }));
  if (p.tool) {
    const json = JSON.stringify(p.tool.input);
    const mid = Math.floor(json.length / 2);
    parts.push(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_mock_${state.count}`, name: p.tool.name, input: {} } }));
    parts.push(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(0, mid) } }));
    parts.push(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(mid) } }));
    parts.push(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
  } else {
    parts.push(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    const n = p.chunks ?? 3;
    const size = Math.ceil(p.text.length / n);
    for (let i = 0; i < p.text.length; i += size) {
      parts.push(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p.text.slice(i, i + size) } }));
    }
    parts.push(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
  }
  parts.push(sse('message_delta', { type: 'message_delta', delta: { stop_reason: p.tool ? 'tool_use' : 'end_turn' }, usage: { input_tokens: 12, output_tokens: 7 } }));
  parts.push(sse('message_stop', { type: 'message_stop' }));

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const delay = p.delayMs ?? 0;
  if (!delay) {
    res.end(parts.join(''));
    return;
  }
  let i = 0;
  const timer = setInterval(() => {
    if (i >= parts.length || res.destroyed) {
      clearInterval(timer);
      res.end();
      return;
    }
    res.write(parts[i++]);
  }, delay);
  res.on('close', () => clearInterval(timer));
}

/**
 * Start the mock on 127.0.0.1 (a free port unless one is given).
 * Resolves to { url, port, requests, close }; `requests` collects every parsed request body.
 */
export function startMockApi({ port = 0, key = 'test-key', bgDelayMs = 1500 } = {}) {
  const requests = [];
  const state = { count: 0 };
  const server = http.createServer((req, res) => {
    const auth = req.headers['x-api-key'] ?? String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (key && auth !== key) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: MODELS }));
      return;
    }
    if (req.method === 'POST' && req.url?.startsWith('/v1/messages')) {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad json' } }));
          return;
        }
        requests.push(body);
        const p = plan(body, { bgDelayMs });
        if (p.waitMs) setTimeout(() => writeStream(res, p, state), p.waitMs);
        else writeStream(res, p, state);
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: `no route ${req.method} ${req.url}` } }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      resolve({
        url: `http://127.0.0.1:${actual}`,
        port: actual,
        requests,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

// `node scripts/mock-api.mjs [port]` runs it standalone (for manual TUI testing)
if (import.meta.url === `file://${process.argv[1]}`) {
  const mock = await startMockApi({ port: Number(process.argv[2] ?? 0), key: process.env.MOCK_API_KEY ?? 'test-key' });
  console.log(`mock API listening on ${mock.url} (key: ${process.env.MOCK_API_KEY ?? 'test-key'})`);
}
