import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMcpManager } from '../../src/mcp/index.js';
import type { McpManager } from '../../src/types.js';
import { makeConfig, makeCtx, makeTempDir, removeDir, text } from './helpers.js';

/**
 * A tiny hand-rolled stdio MCP server. Behaviour is chosen by the MODE env var:
 *   ok      - answers initialize, tools/list and tools/call
 *   exit    - writes to stderr and exits with code 3 before answering anything
 *   hang    - never answers initialize
 * It always writes its pid to $PID_FILE. Tool "crash" kills the process mid-call; tool "info"
 * reports env, argv and cwd.
 */
const SERVER = `
const fs = require('node:fs');
if (process.env.PID_FILE) fs.appendFileSync(process.env.PID_FILE, process.pid + '\\n');
const mode = process.env.MODE || 'ok';
if (mode === 'exit') { process.stderr.write('fatal: boom\\n'); process.exit(3); }
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (mode === 'hang') continue;
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } } });
    else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'info', inputSchema: { type: 'object' } },
      { name: 'crash', inputSchema: { type: 'object' } },
    ] } });
    else if (msg.method === 'tools/call') {
      if (msg.params.name === 'crash') process.exit(1);
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ env: process.env.A28_VAR, inherited: process.env.A28_INHERITED, argv: process.argv.slice(2), cwd: process.cwd() }) }] } });
    } else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no' } });
  }
});
`;

let dir: string;
let mgr: McpManager | undefined;
let script: string;
let pidFile: string;

beforeEach(() => {
  dir = makeTempDir();
  script = path.join(dir, 'mock-server.cjs');
  fs.writeFileSync(script, SERVER);
  pidFile = path.join(dir, 'pids.txt');
});
afterEach(async () => {
  await mgr?.close();
  mgr = undefined;
  for (const pid of readPids()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  removeDir(dir);
});

function readPids(): number[] {
  try {
    return fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function server(mode: string, extra: Record<string, unknown> = {}) {
  return { command: process.execPath, args: [script], env: { MODE: mode, PID_FILE: pidFile }, ...extra };
}

describe('a28 stdio MCP servers', () => {
  it('reports a spawn failure without throwing and keeps other servers working', async () => {
    const config = makeConfig(dir, {}, { mcpServers: { missing: { command: path.join(dir, 'nope-not-here') }, good: server('ok') } });
    mgr = createMcpManager(config, []);
    await mgr.start();
    const st = Object.fromEntries(mgr.status().map((s) => [s.name, s]));
    expect(st.missing!.status).toBe('failed');
    expect(st.missing!.error).toMatch(/ENOENT/);
    expect(st.good!.status).toBe('connected');
  }, 20_000);

  it('fails fast when the server exits during startup', async () => {
    const config = makeConfig(dir, {}, { mcpServers: { dies: server('exit') } });
    mgr = createMcpManager(config, []);
    const t0 = Date.now();
    await mgr.start();
    expect(Date.now() - t0).toBeLessThan(10_000);
    const st = mgr.status()[0]!;
    expect(st.status).toBe('failed');
    const log = fs.readFileSync(path.join(config.stateDir, 'logs', 'mcp-dies.log'), 'utf8');
    expect(log).toContain('fatal: boom');
  }, 20_000);

  it('passes env (overriding the inherited env), args verbatim and the cwd', async () => {
    process.env.A28_INHERITED = 'parent';
    process.env.A28_VAR = 'from-parent';
    try {
      const cfg = server('ok', { args: [script, 'two words', '--flag=$HOME', ''] });
      cfg.env = { ...cfg.env, A28_VAR: 'from-config' } as any;
      const config = makeConfig(dir, {}, { mcpServers: { s: cfg as any } });
      mgr = createMcpManager(config, []);
      await mgr.start();
      const info = mgr.tools().find((t) => t.name === 'mcp__s__info')!;
      const r = await info.call({}, makeCtx(dir, {}, config));
      const out = JSON.parse(text(r.content));
      expect(out.env).toBe('from-config');
      expect(out.inherited).toBe('parent');
      expect(out.argv).toEqual(['two words', '--flag=$HOME', '']);
      expect(out.cwd).toBe(dir);
    } finally {
      delete process.env.A28_INHERITED;
      delete process.env.A28_VAR;
    }
  }, 20_000);

  it('handles a crash mid-call: error result, failed status, tools hidden, reconnect recovers', async () => {
    const config = makeConfig(dir, {}, { mcpServers: { s: server('ok') } });
    mgr = createMcpManager(config, []);
    await mgr.start();
    const ctx = makeCtx(dir, {}, config);
    const crash = mgr.tools().find((t) => t.name === 'mcp__s__crash')!;
    const r = await crash.call({}, ctx);
    expect(r.isError).toBe(true);
    await waitFor(() => mgr!.status()[0]!.status === 'failed');
    expect(mgr.tools()).toEqual([]);
    const r2 = await crash.call({}, ctx);
    expect(r2.isError).toBe(true);
    expect(text(r2.content)).toMatch(/not connected/);
    await mgr.reconnect('s');
    expect(mgr.status()[0]!.status).toBe('connected');
    const info = mgr.tools().find((t) => t.name === 'mcp__s__info')!;
    expect((await info.call({}, ctx)).isError).toBe(false);
  }, 20_000);

  it('close() kills connected server processes', async () => {
    const config = makeConfig(dir, {}, { mcpServers: { a: server('ok'), b: server('ok') } });
    mgr = createMcpManager(config, []);
    await mgr.start();
    const pids = readPids();
    expect(pids.length).toBe(2);
    await mgr.close();
    await waitFor(() => pids.every((p) => !alive(p)));
  }, 20_000);

  it('close() during a hanging startup kills the child and lets start() settle promptly', async () => {
    const config = makeConfig(dir, {}, { mcpServers: { slow: server('hang') } });
    mgr = createMcpManager(config, []);
    let settled = false;
    const started = mgr.start().then(() => (settled = true));
    await waitFor(() => readPids().length === 1);
    const pid = readPids()[0]!;
    const t0 = Date.now();
    await mgr.close();
    await waitFor(() => !alive(pid), 5000);
    await waitFor(() => settled, 5000);
    expect(Date.now() - t0).toBeLessThan(8000);
    await started;
    expect(mgr.status()[0]!.status).not.toBe('connected');
    expect(mgr.tools()).toEqual([]);
  }, 20_000);

  it('reconnect() during a hanging startup abandons and kills the first child', async () => {
    const config = makeConfig(dir, {}, { mcpServers: { slow: server('hang') } });
    mgr = createMcpManager(config, []);
    const started = mgr.start();
    await waitFor(() => readPids().length === 1);
    const first = readPids()[0]!;
    const again = mgr.reconnect('slow');
    await waitFor(() => !alive(first), 8000);
    await mgr.close();
    await Promise.all([started, again]);
  }, 20_000);
});
