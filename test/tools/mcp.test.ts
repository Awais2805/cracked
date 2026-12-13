import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMcpManager, expandVars, gatherServers, mapCallResult, mcpToolName } from '../../src/mcp/index.js';
import type { McpManager, PluginDef } from '../../src/types.js';
import { makeConfig, makeCtx, makeTempDir, removeDir, text } from './helpers.js';

const sdkRoot = path.resolve(__dirname, '../../node_modules/@modelcontextprotocol/sdk/dist/esm');

function writeServer(dir: string): string {
  const file = path.join(dir, 'server.mjs');
  const serverUrl = pathToFileURL(path.join(sdkRoot, 'server/index.js')).href;
  const stdioUrl = pathToFileURL(path.join(sdkRoot, 'server/stdio.js')).href;
  const typesUrl = pathToFileURL(path.join(sdkRoot, 'types.js')).href;
  fs.writeFileSync(
    file,
    `
import { Server } from ${JSON.stringify(serverUrl)};
import { StdioServerTransport } from ${JSON.stringify(stdioUrl)};
import { ListToolsRequestSchema, CallToolRequestSchema } from ${JSON.stringify(typesUrl)};
console.error('server stderr line');
const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'echo', description: 'Echo text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: true } },
    { name: 'fail.tool', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === 'echo') return { content: [{ type: 'text', text: 'echo: ' + req.params.arguments.text + ' ' + (process.env.TEST_TOKEN ?? '') }] };
  return { content: [{ type: 'text', text: 'it broke' }], isError: true };
});
await server.connect(new StdioServerTransport());
`,
  );
  return file;
}

let dir: string;
let mgr: McpManager | undefined;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(async () => {
  await mgr?.close();
  mgr = undefined;
  removeDir(dir);
});

describe('MCP helpers', () => {
  it('names and sanitises tools', () => {
    expect(mcpToolName('my server', 'do.thing')).toBe('mcp__my_server__do_thing');
    const long = mcpToolName('s'.repeat(40), 't'.repeat(40));
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long).toMatch(/^[a-zA-Z0-9_-]+$/);
  });

  it('expands variables', () => {
    process.env.CRACKED_TEST_VAR = 'v1';
    expect(expandVars('${CRACKED_TEST_VAR}/x/${MISSING_VAR_XYZ:-dflt}/${ROOT}', { ROOT: '/r' })).toBe('v1/x/dflt//r');
  });

  it('maps call results', () => {
    const r = mapCallResult({ content: [{ type: 'text', text: 'hi' }, { type: 'image', data: 'AAA', mimeType: 'image/jpeg' }] });
    expect(Array.isArray(r.content)).toBe(true);
    expect((r.content as any[])[1].source.media_type).toBe('image/jpeg');
    expect(mapCallResult({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }).content).toBe('a\nb');
    expect(mapCallResult({ content: [], isError: true }).isError).toBe(true);
    expect(text(mapCallResult({ content: [], structuredContent: { a: 1 } }).content)).toContain('"a": 1');
  });

  it('gathers servers from settings, .mcp.json and plugins with root expansion', () => {
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { proj: { command: 'p' }, shared: { command: 'from-project' } } }));
    const plugins: PluginDef[] = [
      { name: 'plug', root: '/plugins/plug', enabled: true, mcpServers: { tool: { command: '${CLAUDE_PLUGIN_ROOT}/bin/x', args: ['${CRACKED_PLUGIN_ROOT}/cfg'] } } },
      { name: 'off', root: '/plugins/off', enabled: false, mcpServers: { never: { command: 'x' } } },
    ];
    // .mcp.json servers start only once approved (parity-settings)
    const config = makeConfig(dir, {}, { mcpServers: { shared: { command: 'from-settings' } }, enableAllProjectMcpServers: true });
    const all = gatherServers(config, plugins);
    const by = Object.fromEntries(all.map((s) => [s.name, s]));
    expect(Object.keys(by).sort()).toEqual(['proj', 'shared', 'tool']);
    expect(by.shared!.config.command).toBe('from-settings');
    expect(by.tool!.config.command).toBe('/plugins/plug/bin/x');
    expect(by.tool!.config.args).toEqual(['/plugins/plug/cfg']);
  });
});

describe('MCP manager', () => {
  it('connects to a stdio server, adapts and calls its tools, and logs stderr', async () => {
    const script = writeServer(dir);
    const config = makeConfig(dir, {}, {
      mcpServers: {
        test: { command: process.execPath, args: [script], env: { TEST_TOKEN: 'tok' } },
        broken: { command: path.join(dir, 'does-not-exist') },
        nourl: { type: 'http' },
      },
    });
    mgr = createMcpManager(config, []);
    await mgr.start();
    const status = Object.fromEntries(mgr.status().map((s) => [s.name, s]));
    expect(status.test!.status).toBe('connected');
    expect(status.test!.toolCount).toBe(2);
    expect(status.broken!.status).toBe('failed');
    expect(status.nourl!.status).toBe('failed');

    const tools = mgr.tools();
    expect(tools.map((t) => t.name).sort()).toEqual(['mcp__test__echo', 'mcp__test__fail_tool']);
    const echo = tools.find((t) => t.name === 'mcp__test__echo')!;
    expect(echo.isReadOnly({})).toBe(true);
    expect(echo.description).toBe('Echo text back');
    expect(echo.inputSchema.required).toEqual(['text']);
    const ctx = makeCtx(dir, {}, config);
    const r = await echo.call({ text: 'hello' }, ctx);
    expect(text(r.content)).toBe('echo: hello tok');
    const fail = tools.find((t) => t.name === 'mcp__test__fail_tool')!;
    expect(fail.isReadOnly({})).toBe(false);
    expect((await fail.call({}, ctx)).isError).toBe(true);

    await mgr.reconnect('test');
    expect(mgr.status().find((s) => s.name === 'test')!.status).toBe('connected');

    const log = fs.readFileSync(path.join(config.stateDir, 'logs', 'mcp-test.log'), 'utf8');
    expect(log).toContain('server stderr line');
  }, 30_000);
});
