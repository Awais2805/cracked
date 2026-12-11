import type {
  AgentEvent,
  AgentOptions,
  Config,
  ExtensionRegistry,
  HookRunner,
  PermissionManager,
  Tool,
} from '../../src/types.js';

/** Encode SSE events the way the provider sends them. */
export function sse(events: Array<[string, unknown]>): string {
  return events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

export function textStream(text: string, opts: { thinking?: string; signature?: string; stop?: string } = {}): string {
  const evs: Array<[string, unknown]> = [
    ['message_start', { type: 'message_start', message: { id: 'msg_t', model: 'm', usage: { input_tokens: 10, output_tokens: 0 } } }],
  ];
  let i = 0;
  if (opts.thinking !== undefined) {
    evs.push(['content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'thinking', thinking: '' } }]);
    if (opts.thinking) evs.push(['content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'thinking_delta', thinking: opts.thinking } }]);
    if (opts.signature) evs.push(['content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'signature_delta', signature: opts.signature } }]);
    evs.push(['content_block_stop', { type: 'content_block_stop', index: i }]);
    i++;
  }
  evs.push(['content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } }]);
  evs.push(['content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text } }]);
  evs.push(['content_block_stop', { type: 'content_block_stop', index: i }]);
  evs.push(['message_delta', { type: 'message_delta', delta: { stop_reason: opts.stop ?? 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } }]);
  evs.push(['message_stop', { type: 'message_stop' }]);
  return sse(evs);
}

export function toolStream(calls: Array<{ id: string; name: string; input: unknown }>, preface = ''): string {
  const evs: Array<[string, unknown]> = [
    ['message_start', { type: 'message_start', message: { id: 'msg_u', model: 'm', usage: { input_tokens: 20, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig123' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ];
  let i = 1;
  if (preface) {
    evs.push(['content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } }]);
    evs.push(['content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: preface } }]);
    evs.push(['content_block_stop', { type: 'content_block_stop', index: i }]);
    i++;
  }
  for (const c of calls) {
    const json = JSON.stringify(c.input);
    const mid = Math.floor(json.length / 2);
    evs.push(['content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: c.id, name: c.name, input: {} } }]);
    evs.push(['content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: json.slice(0, mid) } }]);
    evs.push(['content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: json.slice(mid) } }]);
    evs.push(['content_block_stop', { type: 'content_block_stop', index: i }]);
    i++;
  }
  evs.push(['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 20, output_tokens: 30 } }]);
  evs.push(['message_stop', { type: 'message_stop' }]);
  return sse(evs);
}

/** A Response whose body streams the given chunks. */
export function sseResponse(chunks: string | string[], status = 200): Response {
  const list = typeof chunks === 'string' ? [chunks] : chunks;
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of list) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

/** A Response that sends `first` and then hangs until the request is aborted. */
export function hangingResponse(first: string, signal: AbortSignal | undefined | null): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(first));
      signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        c.error(err);
      });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

export interface FetchCall { url: string; body: any }

/** Install a fetch stub that answers each call with the next handler. */
export function mockFetch(handlers: Array<(init: RequestInit) => Response | Promise<Response>>): FetchCall[] {
  const calls: FetchCall[] = [];
  let n = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), body });
    const h = handlers[Math.min(n++, handlers.length - 1)];
    return h(init ?? {});
  }) as typeof fetch;
  return calls;
}

export function makeConfig(over: Partial<Config> = {}): Config {
  return {
    appName: 'cracked',
    version: '0.0.0-test',
    apiUrl: 'https://api.test.invalid',
    apiKey: 'test-key',
    homeDir: '/tmp/cracked-test-home',
    stateDir: '/tmp/cracked-test-home/agent',
    cwd: process.cwd(),
    model: 'abliterated-model-large-flash',
    smallModel: 'abliterated-model-large-flash',
    effort: 'low',
    models: [],
    settings: {},
    permissionMode: 'default',
    systemPromptFile: '/tmp/none',
    verbose: false,
    printMode: true,
    ...over,
  };
}

export function allowAll(): PermissionManager & { added: Array<[string, string, string]> } {
  const added: Array<[string, string, string]> = [];
  return {
    mode: 'default',
    added,
    setMode(m) { this.mode = m; },
    check: () => 'allow',
    addRule(kind, rule, scope) { added.push([kind, rule, scope]); },
    rules: () => ({ allow: [], deny: [], ask: [] }),
  };
}

export const noHooks: HookRunner = { run: async () => ({}) };

export const emptyExtensions: ExtensionRegistry = {
  skills: [],
  agents: [],
  commands: [],
  plugins: [],
  outputStyles: [],
  reload: async () => {},
};

export function echoTool(over: Partial<Tool> = {}): Tool {
  return {
    name: 'Echo',
    description: 'Echo the text back',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    renderCall: (i: any) => `Echo(${i?.text})`,
    call: async (i: any) => ({ content: `echo: ${i.text}` }),
    ...over,
  };
}

export function agentOptions(over: Partial<AgentOptions> = {}): AgentOptions {
  return {
    config: makeConfig(),
    tools: [echoTool()],
    permissions: allowAll(),
    askPermission: async () => ({ behavior: 'allow' }),
    hooks: noHooks,
    extensions: emptyExtensions,
    systemPrompt: 'You are a test agent.',
    sessionId: 'test-session',
    ...over,
  };
}

export function collect(): { events: AgentEvent[]; on: (e: AgentEvent) => void } {
  const events: AgentEvent[] = [];
  return { events, on: (e) => events.push(e) };
}
