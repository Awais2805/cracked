/**
 * MCP client manager: connects to configured MCP servers (settings, <cwd>/.mcp.json and
 * enabled plugins) and adapts their tools to our Tool interface as mcp__<server>__<tool>.
 * A failing server is recorded in status() and never throws out of start().
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mcpToolName, sanitizeName } from './names.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type {
  Config,
  ImageBlock,
  McpManager,
  McpServerConfig,
  McpServerStatus,
  PluginDef,
  TextBlock,
  Tool,
  ToolResult,
} from '../types.js';

export const MCP_CONNECT_TIMEOUT_MS = 30_000;
const MCP_CALL_TIMEOUT_MS = 10 * 60_000;
const MAX_RESULT_CHARS = 100_000;

interface ServerEntry {
  name: string;
  config: McpServerConfig;
  source: string;
  status: McpServerStatus['status'];
  error?: string;
  client?: Client;
  transport?: { close(): Promise<void> };
  tools: Tool[];
  logStream?: fs.WriteStream;
  /** bumps on every (re)connect so a late, superseded connection attempt is discarded */
  generation: number;
  /** aborts an in-flight connection attempt (kills its child process) */
  cancelConnect?: () => void;
  /** settles when the in-flight connection attempt has finished cleaning up */
  connecting?: Promise<void>;
}

// ───────────────────────────── config gathering ─────────────────────────────

/** Expand ${VAR} and ${VAR:-default} using `vars` first, then the environment. Unknown vars become ''. */
export function expandVars(value: string, vars: Record<string, string> = {}): string {
  return String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, def?: string) => {
    if (vars[name] !== undefined) return vars[name]!;
    const env = process.env[name];
    if (env !== undefined && env !== '') return env;
    return def ?? '';
  });
}

function expandServer(cfg: McpServerConfig, vars: Record<string, string>): McpServerConfig {
  const x = (s: string) => expandVars(s, vars);
  const mapObj = (o?: Record<string, string>) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, x(String(v))])) : undefined);
  return {
    ...cfg,
    command: cfg.command !== undefined ? x(cfg.command) : undefined,
    args: Array.isArray(cfg.args) ? cfg.args.map((a) => x(String(a))) : undefined,
    env: mapObj(cfg.env),
    url: cfg.url !== undefined ? x(cfg.url) : undefined,
    headers: mapObj(cfg.headers),
  };
}

function readMcpJson(file: string): Record<string, McpServerConfig> {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const servers = data?.mcpServers;
    return servers && typeof servers === 'object' ? servers : {};
  } catch {
    return {};
  }
}

export interface GatheredServer {
  name: string;
  config: McpServerConfig;
  source: string;
}

export type ProjectMcpApproval = 'approved' | 'rejected' | 'pending';

/**
 * Whether a server from the project's .mcp.json may start: disabledMcpjsonServers wins, then
 * enableAllProjectMcpServers or enabledMcpjsonServers approve it; anything else waits for approval.
 */
export function projectMcpApproval(settings: Config['settings'], name: string): ProjectMcpApproval {
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  if (list(settings?.disabledMcpjsonServers).includes(name)) return 'rejected';
  if (settings?.enableAllProjectMcpServers === true || list(settings?.enabledMcpjsonServers).includes(name)) return 'approved';
  return 'pending';
}

/** The project's .mcp.json (at the project root) and its servers. */
export function readProjectMcpJson(config: Pick<Config, 'cwd' | 'projectRoot'>): { file: string; servers: Record<string, McpServerConfig> } {
  const file = path.join(config.projectRoot ?? config.cwd, '.mcp.json');
  return { file, servers: readMcpJson(file) };
}

/** Collect server configs. Later sources win on name clashes: plugins < .mcp.json < settings.
 *  .mcp.json servers are skipped while the folder is untrusted or the server is not approved. */
export function gatherServers(config: Config, plugins: PluginDef[]): GatheredServer[] {
  const out = new Map<string, GatheredServer>();
  for (const plugin of plugins ?? []) {
    if (!plugin?.enabled || !plugin.mcpServers) continue;
    const vars = { CLAUDE_PLUGIN_ROOT: plugin.root, CRACKED_PLUGIN_ROOT: plugin.root };
    for (const [name, cfg] of Object.entries(plugin.mcpServers)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const key = out.has(name) ? `${plugin.name}-${name}` : name;
      out.set(key, { name: key, config: expandServer(cfg, vars), source: `plugin:${plugin.name}` });
    }
  }
  const projectTrusted = config.trust?.trusted !== false;
  for (const [name, cfg] of Object.entries(projectTrusted ? readProjectMcpJson(config).servers : {})) {
    if (!cfg || typeof cfg !== 'object') continue;
    if (projectMcpApproval(config.settings, name) !== 'approved') continue;
    out.set(name, { name, config: expandServer(cfg, {}), source: 'project (.mcp.json)' });
  }
  for (const [name, cfg] of Object.entries(config.settings?.mcpServers ?? {})) {
    if (!cfg || typeof cfg !== 'object') continue;
    out.set(name, { name, config: expandServer(cfg, {}), source: 'settings' });
  }
  return [...out.values()];
}

// ───────────────────────────── naming and result mapping ─────────────────────────────

export { mcpToolName, sanitizeName } from './names.js';

/** Convert an MCP CallToolResult into our ToolResult. */
export function mapCallResult(res: any): ToolResult {
  const blocks: Array<TextBlock | ImageBlock> = [];
  const content: any[] = Array.isArray(res?.content) ? res.content : [];
  for (const item of content) {
    switch (item?.type) {
      case 'text':
        blocks.push({ type: 'text', text: String(item.text ?? '') });
        break;
      case 'image':
        if (typeof item.data === 'string' && item.data) {
          blocks.push({ type: 'image', source: { type: 'base64', media_type: item.mimeType || 'image/png', data: item.data } });
        }
        break;
      case 'audio':
        blocks.push({ type: 'text', text: `[audio content (${item.mimeType ?? 'unknown type'}) omitted]` });
        break;
      case 'resource': {
        const r = item.resource ?? {};
        if (typeof r.text === 'string') blocks.push({ type: 'text', text: `[resource ${r.uri ?? ''}]\n${r.text}` });
        else if (typeof r.blob === 'string' && typeof r.mimeType === 'string' && r.mimeType.startsWith('image/')) {
          blocks.push({ type: 'image', source: { type: 'base64', media_type: r.mimeType, data: r.blob } });
        } else blocks.push({ type: 'text', text: `[binary resource ${r.uri ?? ''} (${r.mimeType ?? 'unknown type'})]` });
        break;
      }
      case 'resource_link':
        blocks.push({ type: 'text', text: `[resource link] ${item.name ?? ''} ${item.uri ?? ''}${item.description ? ` — ${item.description}` : ''}`.trim() });
        break;
      default:
        if (item !== undefined) blocks.push({ type: 'text', text: JSON.stringify(item) });
    }
  }
  if (blocks.length === 0 && res?.structuredContent !== undefined) {
    blocks.push({ type: 'text', text: JSON.stringify(res.structuredContent, null, 2) });
  }
  if (blocks.length === 0 && res?.toolResult !== undefined) {
    blocks.push({ type: 'text', text: typeof res.toolResult === 'string' ? res.toolResult : JSON.stringify(res.toolResult, null, 2) });
  }
  // Keep text bounded.
  for (const b of blocks) {
    if (b.type === 'text' && b.text.length > MAX_RESULT_CHARS) {
      b.text = `${b.text.slice(0, MAX_RESULT_CHARS)}\n\n... [${b.text.length - MAX_RESULT_CHARS} more characters truncated]`;
    }
  }
  const isError = !!res?.isError;
  const textOnly = blocks.every((b) => b.type === 'text');
  const contentOut: ToolResult['content'] = blocks.length === 0 ? '(no content)' : textOnly ? blocks.map((b) => (b as TextBlock).text).join('\n') : blocks;
  const firstText = blocks.find((b) => b.type === 'text') as TextBlock | undefined;
  const summary = firstText ? firstText.text.split('\n').find((l) => l.trim())?.slice(0, 100) : blocks.length ? `${blocks.length} content block(s)` : 'No content';
  return { content: contentOut, isError, display: { summary } };
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

// ───────────────────────────── the manager ─────────────────────────────

export function createMcpManager(config: Config, plugins: PluginDef[]): McpManager {
  const entries = new Map<string, ServerEntry>();
  let gathered = false;

  const gather = () => {
    if (gathered) return;
    gathered = true;
    const disabled = new Set<string>(Array.isArray((config.settings as any)?.disabledMcpServers) ? (config.settings as any).disabledMcpServers : []);
    for (const s of gatherServers(config, plugins)) {
      entries.set(s.name, {
        name: s.name,
        config: s.config,
        source: s.source,
        status: disabled.has(s.name) ? 'disabled' : 'connecting',
        tools: [],
        generation: 0,
      });
    }
  };

  const openLog = (name: string): fs.WriteStream | undefined => {
    try {
      const dir = path.join(config.stateDir, 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const stream = fs.createWriteStream(path.join(dir, `mcp-${sanitizeName(name)}.log`), { flags: 'a' });
      stream.on('error', () => {
        /* logging must never crash the app */
      });
      stream.write(`\n--- ${new Date().toISOString()} starting ${name}\n`);
      return stream;
    } catch {
      return undefined;
    }
  };

  const adaptTools = (entry: ServerEntry, list: any[]): Tool[] => {
    const seen = new Set<string>();
    const out: Tool[] = [];
    for (const t of list) {
      if (!t || typeof t.name !== 'string') continue;
      let name = mcpToolName(entry.name, t.name);
      for (let n = 2; seen.has(name); n++) name = mcpToolName(entry.name, `${t.name}_${n}`);
      seen.add(name);
      const remoteName: string = t.name;
      const readOnly = t.annotations?.readOnlyHint === true;
      const schema = t.inputSchema && typeof t.inputSchema === 'object' ? { ...t.inputSchema } : {};
      if (schema.type !== 'object') schema.type = 'object';
      if (!schema.properties || typeof schema.properties !== 'object') schema.properties = {};
      const title = t.annotations?.title || t.title;
      const desc = String(t.description ?? '').trim() || `Tool "${remoteName}" from the ${entry.name} MCP server.`;
      out.push({
        name,
        description: desc.length > 4000 ? desc.slice(0, 4000) + '…' : desc,
        inputSchema: schema,
        isReadOnly: () => readOnly,
        isConcurrencySafe: () => readOnly,
        renderCall(input) {
          let args = '';
          try {
            args = JSON.stringify(input ?? {});
          } catch {
            args = '';
          }
          if (args.length > 80) args = args.slice(0, 79) + '…';
          return `${entry.name} - ${title || remoteName}(${args === '{}' ? '' : args})`;
        },
        ruleContent: () => undefined,
        permissionRequest(input) {
          let detail = '';
          try {
            detail = JSON.stringify(input ?? {}, null, 2);
          } catch {
            detail = String(input);
          }
          return {
            toolName: name,
            input,
            title: `MCP tool (${entry.name})`,
            summary: `${title || remoteName}`,
            detail,
            suggestedRule: name,
          };
        },
        async call(input, ctx): Promise<ToolResult> {
          const live = entries.get(entry.name);
          if (!live?.client || live.status !== 'connected') {
            return { content: `MCP server "${entry.name}" is not connected${live?.error ? `: ${live.error}` : ''}.`, isError: true };
          }
          try {
            const res = await live.client.callTool({ name: remoteName, arguments: input ?? {} }, undefined, {
              signal: ctx.signal,
              timeout: MCP_CALL_TIMEOUT_MS,
              resetTimeoutOnProgress: true,
            });
            return mapCallResult(res);
          } catch (e) {
            if (ctx.signal?.aborted) return { content: 'MCP tool call interrupted.', isError: true };
            return { content: `MCP tool ${remoteName} on ${entry.name} failed: ${errText(e)}`, isError: true };
          }
        },
      });
    }
    return out;
  };

  const makeTransports = (entry: ServerEntry): Array<() => { close(): Promise<void> } & any> => {
    const cfg = entry.config;
    const type = cfg.type ?? (cfg.url ? 'http' : 'stdio');
    if (type === 'stdio') {
      if (!cfg.command) throw new Error('stdio server has no "command"');
      return [
        () => {
          const env: Record<string, string> = {};
          for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
          Object.assign(env, cfg.env ?? {});
          const transport = new StdioClientTransport({
            command: cfg.command!,
            args: cfg.args ?? [],
            env,
            cwd: config.cwd,
            stderr: 'pipe',
          });
          const log = entry.logStream;
          const stderr = transport.stderr;
          if (stderr) {
            stderr.on('data', (chunk: Buffer) => log?.write(chunk));
            stderr.on('error', () => {});
          }
          return transport;
        },
      ];
    }
    if (!cfg.url) throw new Error(`${type} server has no "url"`);
    let url: URL;
    try {
      url = new URL(cfg.url);
    } catch {
      throw new Error(`invalid url: ${cfg.url}`);
    }
    const requestInit: RequestInit | undefined = cfg.headers ? { headers: cfg.headers } : undefined;
    const http = () => new StreamableHTTPClientTransport(url, { requestInit });
    const sse = () => new SSEClientTransport(url, { requestInit, eventSourceInit: cfg.headers ? ({ headers: cfg.headers } as any) : undefined });
    if (type === 'sse') return [sse];
    // Plain "http" (or unspecified with a url): try streamable HTTP, fall back to legacy SSE only when type was not explicit.
    return cfg.type === 'http' ? [http] : [http, sse];
  };

  /** Invalidate any in-flight connection attempt and abort it, so its child process is killed now. */
  const supersede = (entry: ServerEntry): number => {
    entry.cancelConnect?.();
    entry.cancelConnect = undefined;
    return ++entry.generation;
  };

  const connect = (entry: ServerEntry): Promise<void> => {
    if (entry.status === 'disabled') return Promise.resolve();
    const done = connectOnce(entry).finally(() => {
      if (entry.connecting === done) entry.connecting = undefined;
    });
    entry.connecting = done;
    return done;
  };

  const connectOnce = async (entry: ServerEntry): Promise<void> => {
    const generation = supersede(entry);
    entry.status = 'connecting';
    entry.error = undefined;
    entry.tools = [];
    entry.logStream?.end();
    entry.logStream = openLog(entry.name);
    let factories: ReturnType<typeof makeTransports>;
    try {
      factories = makeTransports(entry);
    } catch (e) {
      entry.status = 'failed';
      entry.error = errText(e);
      entry.logStream?.write(`config error: ${entry.error}\n`);
      return;
    }
    let lastErr: unknown;
    for (const make of factories) {
      let transport: any;
      const client = new Client({ name: 'cracked', version: config.version || '0.0.0' }, { capabilities: {} });
      let cancel!: (e: Error) => void;
      const cancelled = new Promise<never>((_resolve, reject) => (cancel = reject));
      cancelled.catch(() => {});
      if (generation !== entry.generation) return;
      entry.cancelConnect = () => cancel(new Error('connection attempt cancelled'));
      const step = <T>(p: Promise<T>, label: string): Promise<T> => Promise.race([withTimeout(p, MCP_CONNECT_TIMEOUT_MS, label), cancelled]);
      try {
        transport = make();
        await step(client.connect(transport), `connecting to ${entry.name}`);
        const tools: any[] = [];
        let cursor: string | undefined;
        const caps = client.getServerCapabilities?.();
        if (!caps || caps.tools) {
          for (let page = 0; page < 50; page++) {
            const res: any = await step(client.listTools(cursor ? { cursor } : undefined), `listing tools of ${entry.name}`);
            tools.push(...(res?.tools ?? []));
            cursor = res?.nextCursor;
            if (!cursor) break;
          }
        }
        if (generation !== entry.generation) {
          await client.close().catch(() => {});
          await transport?.close?.().catch(() => {});
          return;
        }
        entry.cancelConnect = undefined;
        entry.client = client;
        entry.transport = transport;
        entry.tools = adaptTools(entry, tools);
        entry.status = 'connected';
        client.onclose = () => {
          if (entry.client === client && entry.status === 'connected') {
            entry.status = 'failed';
            entry.error = 'connection closed';
            entry.logStream?.write('connection closed\n');
          }
        };
        client.onerror = (err) => entry.logStream?.write(`error: ${errText(err)}\n`);
        entry.logStream?.write(`connected; ${tools.length} tools\n`);
        return;
      } catch (e) {
        lastErr = e;
        entry.logStream?.write(`connect failed: ${errText(e)}\n`);
        try {
          await client.close();
        } catch {
          /* ignore */
        }
        try {
          await transport?.close?.();
        } catch {
          /* ignore */
        }
        if (generation !== entry.generation) return;
      }
    }
    if (generation !== entry.generation) return;
    entry.cancelConnect = undefined;
    entry.status = 'failed';
    entry.error = errText(lastErr);
  };

  const disconnect = async (entry: ServerEntry): Promise<void> => {
    const client = entry.client;
    entry.client = undefined;
    entry.transport = undefined;
    entry.tools = [];
    if (client) {
      try {
        await withTimeout(client.close(), 5000, `closing ${entry.name}`);
      } catch {
        /* ignore */
      }
    }
  };

  return {
    async start() {
      gather();
      await Promise.allSettled([...entries.values()].filter((e) => e.status !== 'disabled').map((e) => connect(e).catch((err) => {
        e.status = 'failed';
        e.error = errText(err);
      })));
    },
    tools() {
      const out: Tool[] = [];
      for (const e of entries.values()) if (e.status === 'connected') out.push(...e.tools);
      return out;
    },
    status() {
      gather();
      return [...entries.values()].map((e) => ({
        name: e.name,
        status: e.status,
        error: e.error,
        toolCount: e.status === 'connected' ? e.tools.length : 0,
        source: e.source,
      }));
    },
    async reconnect(name: string) {
      gather();
      const entry = entries.get(name);
      if (!entry) return; // unknown names are ignored; status() lists the valid ones
      await disconnect(entry);
      if (entry.status === 'disabled') entry.status = 'connecting';
      try {
        await connect(entry);
      } catch (e) {
        entry.status = 'failed';
        entry.error = errText(e);
      }
    },
    async close() {
      await Promise.allSettled(
        [...entries.values()].map(async (e) => {
          supersede(e);
          const pending = e.connecting;
          await disconnect(e);
          if (pending) await withTimeout(pending, 5000, `closing ${e.name}`).catch(() => {});
          if (e.status === 'connected' || e.status === 'connecting') e.status = 'disabled';
          e.logStream?.end();
          e.logStream = undefined;
        }),
      );
    },
  };
}
