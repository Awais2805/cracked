import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPermissionManager, matchRule } from '../../src/permissions/index.js';
import { mcpToolName } from '../../src/mcp/index.js';
import { readTool } from '../../src/tools/read.js';
import { writeTool } from '../../src/tools/write.js';
import { webFetchTool } from '../../src/tools/webFetch.js';
import type { Tool } from '../../src/types.js';
import { makeConfig, makeCtx, makeTempDir, removeDir } from './helpers.js';

let base: string;
beforeEach(() => {
  base = makeTempDir();
});
afterEach(() => removeDir(base));

describe('a30 permission rule matching', () => {
  it('a deny rule still matches when the project root contains glob characters', () => {
    const root = path.join(base, 'proj[1] (copy)');
    fs.mkdirSync(path.join(root, 'secrets'), { recursive: true });
    const file = path.join(root, 'secrets', 'key.pem');
    expect(matchRule('Read(secrets/key.pem)', 'Read', file, root)).toBe(true);
    expect(matchRule('Read(secrets)', 'Read', file, root)).toBe(true);
    expect(matchRule('Read(/secrets/**)', 'Read', file, root)).toBe(true);
    const config = makeConfig(root, {}, { permissions: { deny: ['Read(secrets/**)'] } });
    const pm = createPermissionManager(config);
    expect(pm.check(readTool, { file_path: file }, makeCtx(root, {}, config))).toBe('deny');
  });

  it('domain rules match host names case-insensitively', () => {
    expect(matchRule('WebFetch(domain:Example.COM)', 'WebFetch', 'domain:example.com')).toBe(true);
    const config = makeConfig(base, {}, { permissions: { deny: ['WebFetch(domain:Evil.example)'] } });
    const pm = createPermissionManager(config);
    expect(pm.check(webFetchTool, { url: 'https://EVIL.example/x', prompt: 'p' }, makeCtx(base, {}, config))).toBe('deny');
  });

  it('a bare-name allow rule such as Edit(*.md) does not pre-approve writes outside the workspace', () => {
    const ws = path.join(base, 'ws');
    const outside = path.join(base, 'elsewhere');
    fs.mkdirSync(ws);
    fs.mkdirSync(outside);
    const config = makeConfig(ws, {}, { permissions: { allow: ['Write(*.md)'] } });
    const pm = createPermissionManager(config);
    const ctx = makeCtx(ws, {}, config);
    expect(pm.check(writeTool, { file_path: path.join(ws, 'notes.md'), content: 'x' }, ctx)).toBe('allow');
    expect(pm.check(writeTool, { file_path: path.join(outside, 'notes.md'), content: 'x' }, ctx)).toBe('ask');
    // A rule that names the outside location still works.
    const config2 = makeConfig(ws, {}, { permissions: { allow: [`Write(/${path.relative(ws, outside)}/**)`, `Write(/${outside}/**)`] } });
    const pm2 = createPermissionManager(config2);
    expect(pm2.check(writeTool, { file_path: path.join(outside, 'notes.md'), content: 'x' }, makeCtx(ws, {}, config2))).toBe('allow');
  });

  it('MCP rules written with the unsanitized server name still apply', () => {
    const tool = { name: 'mcp__my_server__run', isReadOnly: () => false } as unknown as Tool;
    expect(matchRule('mcp__my server', tool.name, undefined)).toBe(true);
    expect(matchRule('mcp__my server__run', tool.name, undefined)).toBe(true);
    expect(matchRule('mcp__my server__other', tool.name, undefined)).toBe(false);
  });
});

describe('MCP rule names follow the MCP tool-name sanitizer (integrate: a29 + a30)', () => {
  it('a rule written with the raw server name matches the tool name mcpToolName produced', () => {
    for (const server of ['my.server.', 'a..b', '_x', 'my server']) {
      const name = mcpToolName(server, 'run');
      expect(matchRule(`mcp__${server}`, name, undefined)).toBe(true);
      expect(matchRule(`mcp__${server}__run`, name, undefined)).toBe(true);
      expect(matchRule(`mcp__${server}__*`, name, undefined)).toBe(true);
      expect(matchRule(`mcp__${server}__other`, name, undefined)).toBe(false);
    }
  });

  it('a deny rule on a server with dots and trailing punctuation denies its tools', () => {
    const tool = { name: mcpToolName('my.server.', 'run'), isReadOnly: () => false } as unknown as Tool;
    const config = makeConfig(base, {}, { permissions: { allow: ['mcp__*'], deny: ['mcp__my.server.'] } });
    const pm = createPermissionManager(config);
    expect(pm.check(tool, {}, makeCtx(base, {}, config))).toBe('deny');
  });
});
