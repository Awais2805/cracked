import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPermissionManager } from '../../src/permissions/index.js';
import { suggestBashRule } from '../../src/tools/bashParse.js';
import { bashTool } from '../../src/tools/bash.js';
import { readTool } from '../../src/tools/read.js';
import { writeTool } from '../../src/tools/write.js';
import { webFetchTool } from '../../src/tools/webFetch.js';
import type { PermissionMode } from '../../src/types.js';
import { makeConfig, makeCtx, makeTempDir, removeDir } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

const home = os.homedir();
const pm = (mode: PermissionMode = 'default', perms: any = {}) =>
  createPermissionManager(makeConfig(dir, { permissionMode: mode }, { permissions: perms }));

describe('a51 suggestBashRule narrows read-only outside reads', () => {
  // A single approval of an outside read-only command must not mint a broad "cat:*" rule that would
  // then auto-allow reading any file via that command. Read-only commands suggest the exact command.
  it('suggests the exact command for wholly read-only commands', () => {
    expect(suggestBashRule('cat /etc/passwd')).toBe('Bash(cat /etc/passwd)');
    expect(suggestBashRule('grep secret /var/log/app.log')).toBe('Bash(grep secret /var/log/app.log)');
    expect(suggestBashRule('ls /opt/other')).toBe('Bash(ls /opt/other)');
    expect(suggestBashRule('cat /etc/a && ls /etc')).toBe('Bash(cat /etc/a && ls /etc)');
  });
  it('still suggests a prefix rule for commands that change things', () => {
    expect(suggestBashRule('git push origin main')).toBe('Bash(git push:*)');
    expect(suggestBashRule('npm test')).toBe('Bash(npm test:*)');
    expect(suggestBashRule('rm -rf build')).toBe('Bash(rm:*)');
    expect(suggestBashRule('cd src && make -j4')).toBe('Bash(make:*)');
  });
  it('the narrowed rule covers re-running the same command but not a different path', () => {
    const rule = suggestBashRule('cat /etc/passwd')!;
    const m = pm('default', { allow: [rule] });
    expect(m.check(bashTool, { command: 'cat /etc/passwd' }, makeCtx(dir))).toBe('allow');
    expect(m.check(bashTool, { command: 'cat /etc/shadow' }, makeCtx(dir))).toBe('ask'); // credential: always ask
    expect(m.check(bashTool, { command: 'cat /var/log/other' }, makeCtx(dir))).toBe('ask');
  });
});

describe('a51 symlink escapes cannot smuggle paths past the workspace or credential guards', () => {
  it('a write through a symlink pointing outside the workspace still asks', () => {
    const outside = makeTempDir('cracked-outside-');
    try {
      fs.symlinkSync(outside, path.join(dir, 'escape'));
      const m = pm('acceptEdits'); // edits inside the workspace are auto-accepted
      expect(m.check(writeTool, { file_path: 'escape/evil.txt', content: 'x' }, makeCtx(dir))).toBe('ask');
    } finally {
      removeDir(outside);
    }
  });
  it('a read through a symlink into ~/.ssh is treated as a credential read', () => {
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.symlinkSync(path.join(home, '.ssh'), path.join(dir, 'sshlink'));
    const m = pm('default', { allow: ['Read(*)', 'Read(**)'] });
    expect(m.check(readTool, { file_path: 'sshlink/id_rsa' }, makeCtx(dir))).toBe('ask');
  });
});

describe('a51 permission-mode matrix over representative actions', () => {
  const ctx = () => makeCtx(dir);
  type Case = { name: string; tool: any; input: any };
  const cases: Case[] = [
    { name: 'read inside', tool: readTool, input: { file_path: 'a.txt' } },
    { name: 'read credential', tool: readTool, input: { file_path: '.env' } },
    { name: 'write inside', tool: writeTool, input: { file_path: 'a.txt', content: 'x' } },
    { name: 'write outside', tool: writeTool, input: { file_path: '/opt/x', content: 'x' } },
    { name: 'bash ls inside', tool: bashTool, input: { command: 'ls' } },
    { name: 'bash rm inside', tool: bashTool, input: { command: 'rm -rf build' } },
    { name: 'bash cat credential', tool: bashTool, input: { command: 'cat .env' } },
    { name: 'webfetch', tool: webFetchTool, input: { url: 'https://example.com/x', prompt: 'go' } },
  ];
  // expected decision per mode (allow rule set: none)
  const expected: Record<string, Record<PermissionMode, 'allow' | 'ask' | 'deny'>> = {
    'read inside':        { default: 'allow', acceptEdits: 'allow', plan: 'allow', bypassPermissions: 'allow' },
    'read credential':    { default: 'ask',   acceptEdits: 'ask',   plan: 'ask',   bypassPermissions: 'allow' },
    'write inside':       { default: 'ask',   acceptEdits: 'allow', plan: 'deny',  bypassPermissions: 'allow' },
    'write outside':      { default: 'ask',   acceptEdits: 'ask',   plan: 'deny',  bypassPermissions: 'allow' },
    'bash ls inside':     { default: 'allow', acceptEdits: 'allow', plan: 'allow', bypassPermissions: 'allow' },
    'bash rm inside':     { default: 'ask',   acceptEdits: 'ask',   plan: 'deny',  bypassPermissions: 'allow' },
    'bash cat credential':{ default: 'ask',   acceptEdits: 'ask',   plan: 'ask',   bypassPermissions: 'allow' },
    'webfetch':           { default: 'ask',   acceptEdits: 'ask',   plan: 'ask',   bypassPermissions: 'allow' },
  };
  const modes: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
  for (const c of cases) {
    for (const mode of modes) {
      it(`${c.name} in ${mode} -> ${expected[c.name]![mode]}`, () => {
        expect(pm(mode).check(c.tool, c.input, ctx())).toBe(expected[c.name]![mode]);
      });
    }
  }
});

describe('a51 deny always wins and bypass cannot be forced off a disable flag', () => {
  it('deny beats allow and bypass', () => {
    const m = createPermissionManager(makeConfig(dir, { permissionMode: 'bypassPermissions' }, { permissions: { allow: ['Bash(*)'], deny: ['Bash(git push:*)'] } }));
    expect(m.check(bashTool, { command: 'git push origin main' }, makeCtx(dir))).toBe('deny');
    expect(m.check(bashTool, { command: 'echo $(git push origin main)' }, makeCtx(dir))).toBe('deny');
  });
  it('disableBypassPermissionsMode keeps bypass off however it is asked for', () => {
    const m = createPermissionManager(makeConfig(dir, { permissionMode: 'default' }, { permissions: { disableBypassPermissionsMode: 'disable' } }));
    m.setMode('bypassPermissions');
    expect(m.mode).toBe('default');
    expect(m.check(writeTool, { file_path: '/opt/x', content: 'x' }, makeCtx(dir))).toBe('ask');
  });
});
