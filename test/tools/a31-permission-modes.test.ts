import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPermissionManager } from '../../src/permissions/index.js';
import { bashTool } from '../../src/tools/bash.js';
import { globTool } from '../../src/tools/glob.js';
import { Agent } from '../../src/core/agent.js';
import type { ToolResultBlock } from '../../src/types.js';
import { makeConfig, makeCtx, makeTempDir, removeDir } from './helpers.js';
import { agentOptions, echoTool, mockFetch, sseResponse, textStream, toolStream } from '../core/helpers.js';

let dir: string;
const realFetch = globalThis.fetch;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => {
  removeDir(dir);
  globalThis.fetch = realFetch;
});

const pm = (mode: any, perms: any = {}) => createPermissionManager(makeConfig(dir, { permissionMode: mode }, { permissions: perms }));

describe('a31 plan mode blocks writes', () => {
  it('uniq with an output file is not read-only', () => {
    const m = pm('plan');
    expect(m.check(bashTool, { command: 'uniq in.txt out.txt' }, makeCtx(dir))).toBe('deny');
    expect(m.check(bashTool, { command: 'sort a | uniq -c' }, makeCtx(dir))).toBe('allow');
    expect(m.check(bashTool, { command: 'uniq -c in.txt' }, makeCtx(dir))).toBe('allow');
    expect(m.check(bashTool, { command: 'uniq -f 1 in.txt' }, makeCtx(dir))).toBe('allow');
    expect(m.check(bashTool, { command: 'uniq -f 1 in.txt out.txt' }, makeCtx(dir))).toBe('deny');
  });
});

describe('a31 Read deny rules cover Glob absolute patterns', () => {
  it('denies a Glob whose absolute pattern points into a denied directory', () => {
    const secret = path.join(dir, 'secret');
    const m = pm('default', { deny: [`Read(/${secret}/**)`] });
    expect(m.check(globTool, { pattern: `${secret}/*` }, makeCtx(dir))).toBe('deny');
    expect(m.check(globTool, { pattern: '**/*.ts' }, makeCtx(dir))).toBe('allow');
  });
});

describe('a31 a PreToolUse hook "allow" cannot override deny rules or plan mode', () => {
  const run = async (mode: any, perms: any) => {
    mockFetch([
      () => sseResponse(toolStream([{ id: 'h1', name: 'Echo', input: { text: 'x' } }])),
      () => sseResponse(textStream('ok')),
    ]);
    let called = false;
    const tool = echoTool({ isReadOnly: () => false, call: async () => { called = true; return { content: 'ran' }; } });
    const permissions = createPermissionManager(makeConfig(dir, { permissionMode: mode }, { permissions: perms }));
    const hooks = { run: async (ev: string) => (ev === 'PreToolUse' ? { permissionDecision: 'allow' as const } : {}) };
    const agent = new Agent(agentOptions({ tools: [tool], permissions, hooks, askPermission: async () => ({ behavior: 'deny' }) }));
    await agent.run('go', () => {}, new AbortController().signal);
    const res = (agent.messages[2].content as ToolResultBlock[])[0];
    return { called, res };
  };

  it('deny rule wins over hook allow', async () => {
    const { called, res } = await run('default', { deny: ['Echo'] });
    expect(called).toBe(false);
    expect(res.is_error).toBe(true);
  });

  it('plan mode still blocks a write tool the hook allowed', async () => {
    const { called } = await run('plan', {});
    expect(called).toBe(false);
  });

  it('hook allow still skips the prompt when nothing denies', async () => {
    const { called } = await run('default', {});
    expect(called).toBe(true);
  });
});
