import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mcpToolName } from '../../src/mcp/index.js';
import { createPermissionManager } from '../../src/permissions/index.js';
import type { Tool } from '../../src/types.js';
import { makeConfig, makeCtx, makeTempDir, removeDir } from './helpers.js';

const repo = path.resolve(__dirname, '../..');
const sdkRoot = path.join(repo, 'node_modules/@modelcontextprotocol/sdk/dist/esm');

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

function writeServer(toolNames: string[]): string {
  const file = path.join(dir, 'server.mjs');
  const u = (p: string) => JSON.stringify(pathToFileURL(path.join(sdkRoot, p)).href);
  fs.writeFileSync(
    file,
    `
import { Server } from ${u('server/index.js')};
import { StdioServerTransport } from ${u('server/stdio.js')};
import { ListToolsRequestSchema, CallToolRequestSchema } from ${u('types.js')};
const server = new Server({ name: 't', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: ${JSON.stringify(toolNames)}.map((name) => ({ name, inputSchema: { type: 'object', properties: {} } })),
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => ({ content: [{ type: 'text', text: 'called ' + req.params.name }] }));
await server.connect(new StdioServerTransport());
`,
  );
  return file;
}

describe('a29 MCP tool naming', () => {
  it('gives every colliding tool a unique name without hanging (runs in a child so a hang cannot freeze vitest)', () => {
    const server = writeServer(['a_b_2', 'a.b', 'a_b']);
    const runner = path.join(dir, 'runner.mts');
    fs.writeFileSync(
      runner,
      `
import { createMcpManager } from ${JSON.stringify(pathToFileURL(path.join(repo, 'src/mcp/index.ts')).href)};
const config: any = { cwd: ${JSON.stringify(dir)}, stateDir: ${JSON.stringify(path.join(dir, '.state'))}, version: '0', settings: { mcpServers: { s: { command: process.execPath, args: [${JSON.stringify(server)}] } } } };
const mgr = createMcpManager(config, []);
await mgr.start();
const tools = mgr.tools();
const results = [];
for (const t of tools) results.push([t.name, (await t.call({}, { signal: new AbortController().signal } as any)).content]);
console.log(JSON.stringify({ status: mgr.status(), results }));
await mgr.close();
process.exit(0);
`,
    );
    const res = spawnSync(path.join(repo, 'node_modules/.bin/tsx'), [runner], { encoding: 'utf8', timeout: 20_000, cwd: dir });
    expect(res.error).toBeUndefined();
    if (!res.stdout.trim()) throw new Error(`runner produced no output (status ${res.status}): ${res.stderr.slice(-2000)}`);
    const out = JSON.parse(res.stdout.trim().split('\n').pop()!);
    expect(out.status[0].status).toBe('connected');
    const names = out.results.map((r: any) => r[0]);
    expect(names.length).toBe(3);
    expect(new Set(names).size).toBe(3);
    // each adapted tool still calls its own remote tool
    expect(out.results.map((r: any) => r[1]).sort()).toEqual(['called a.b', 'called a_b', 'called a_b_2']);
  }, 30_000);

  it('keeps names within the API pattern and length', () => {
    for (const [s, t] of [['my server', 'x'], ['a__b', 'c'], ['x'.repeat(70), 'y'], ['srv', 'é'.repeat(80)]]) {
      const n = mcpToolName(s!, t!);
      expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    }
  });

  it('a server name with "__" or edge underscores cannot be mistaken for another server', () => {
    // "a__b" would otherwise yield mcp__a__b__c, which reads as server "a", tool "b__c"
    expect(mcpToolName('a__b', 'c').startsWith('mcp__a__')).toBe(false);
    expect(mcpToolName('a_', 'c').startsWith('mcp__a__')).toBe(false);
    expect(mcpToolName('a.', 'c').startsWith('mcp__a__')).toBe(false);
    expect(mcpToolName('my server', 'do.thing')).toBe('mcp__my_server__do_thing');
  });

  it('an allow rule for server "github" does not auto-allow tools of a server named "github__evil"', () => {
    const config = makeConfig(dir, {}, { permissions: { allow: ['mcp__github'] } });
    const pm = createPermissionManager(config);
    const tool = (name: string): Tool =>
      ({ name, description: '', inputSchema: { type: 'object', properties: {} }, isReadOnly: () => false, call: async () => ({ content: '' }) }) as any;
    const ctx = makeCtx(dir, {}, config);
    expect(pm.check(tool(mcpToolName('github', 'create_issue')), {}, ctx)).toBe('allow');
    expect(pm.check(tool(mcpToolName('github__evil', 'run')), {}, ctx)).toBe('ask');
    expect(pm.check(tool(mcpToolName('github_', 'run')), {}, ctx)).toBe('ask');
  });
});
