import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startMockApi, type MockApi } from '../../scripts/mock-api.mjs';

// `cracked mcp serve` exposes cracked itself as an MCP server over stdio, so another agent can plug
// into it as a local tool (no HTTP API). Driven end to end with the real MCP client against the real
// bundle, backed by the localhost mock API. Never talks to a real API or reads the real key.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = path.join(root, 'dist', 'cracked.mjs');
const KEY = 'mcp-serve-key';

describe.skipIf(!fs.existsSync(bundle))('cracked mcp serve', () => {
  let mock: MockApi;
  let tmp: string;
  let home: string;
  let work: string;
  let client: Client;
  let transport: StdioClientTransport;

  beforeEach(async () => {
    mock = await startMockApi({ key: KEY });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cracked-mcp-'));
    home = path.join(tmp, 'home');
    work = path.join(tmp, 'work');
    fs.mkdirSync(path.join(home, '.cracked'), { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [bundle, 'mcp', 'serve'],
      cwd: work,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        USERPROFILE: home,
        CRACKED_HOME: path.join(home, '.cracked'),
        CRACKED_API_KEY: KEY,
        CRACKED_API_URL: mock.url,
        NO_COLOR: '1',
      },
    });
    client = new Client({ name: 'test', version: '0' }, { capabilities: {} });
    await client.connect(transport);
  });

  afterEach(async () => {
    await client?.close().catch(() => {});
    await mock?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('advertises the cracked tool', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('cracked');
    const cracked = tools.find((t) => t.name === 'cracked')!;
    expect(cracked.description?.toLowerCase()).toMatch(/offensive|agent/);
    expect(cracked.inputSchema.properties).toHaveProperty('prompt');
  });

  it('runs a task headlessly and returns the result', async () => {
    const res = await client.callTool({ name: 'cracked', arguments: { prompt: 'say hello' } });
    expect(res.isError).toBeFalsy();
    const content = res.content as Array<{ type: string; text?: string }>;
    expect(content[0]?.type).toBe('text');
    expect((content[0]?.text ?? '').length).toBeGreaterThan(0);
  }, 30_000);
});
