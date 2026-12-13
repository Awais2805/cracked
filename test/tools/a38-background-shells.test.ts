import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bashTool } from '../../src/tools/bash.js';
import { bashOutputTool } from '../../src/tools/bashOutput.js';
import { killShellTool } from '../../src/tools/killShell.js';
import { makeCtx, makeTempDir, removeDir } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c));

let dir: string;
beforeAll(() => {
  dir = makeTempDir();
});
afterAll(() => removeDir(dir));

async function start(command: string, ctx: ReturnType<typeof makeCtx>): Promise<string> {
  const r = await bashTool.call({ command, run_in_background: true }, ctx);
  return /with id (\S+)\./.exec(text(r.content))![1]!;
}

describe('a38 background shells', () => {
  it('a38 decodes a multi-byte character split across output chunks', async () => {
    const ctx = makeCtx(dir);
    const id = await start("printf 'price \\xe2\\x82'; sleep 0.3; printf '\\xac done\\n'", ctx);
    await sleep(800);
    const out = text((await bashOutputTool.call({ bash_id: id }, ctx)).content);
    expect(out).toContain('price € done');
    expect(out).not.toContain('�');
  });

  it('a38 filter does not lose a matching line whose first half arrived earlier', async () => {
    const ctx = makeCtx(dir);
    const id = await start("printf 'noise\\nERR'; sleep 0.5; printf 'OR here\\n'; sleep 0.3", ctx);
    await sleep(250);
    const o1 = text((await bashOutputTool.call({ bash_id: id, filter: 'ERROR' }, ctx)).content);
    expect(o1).toContain('<status>running</status>');
    expect(o1).not.toContain('noise');
    await sleep(900);
    const o2 = text((await bashOutputTool.call({ bash_id: id, filter: 'ERROR' }, ctx)).content);
    expect(o2).toContain('ERROR here');
  });

  it('a38 filtered reads still return a final partial line once the shell has finished', async () => {
    const ctx = makeCtx(dir);
    const id = await start("printf 'match no newline'", ctx);
    await sleep(400);
    const o = text((await bashOutputTool.call({ bash_id: id, filter: 'match' }, ctx)).content);
    expect(o).toContain('<status>completed</status>');
    expect(o).toContain('match no newline');
  });

  it('a38 an invalid filter does not consume unread output', async () => {
    const ctx = makeCtx(dir);
    const id = await start('echo keepme', ctx);
    await sleep(300);
    const bad = await bashOutputTool.call({ bash_id: id, filter: '(' }, ctx);
    expect(bad.isError).toBe(true);
    const good = text((await bashOutputTool.call({ bash_id: id }, ctx)).content);
    expect(good).toContain('keepme');
  });

  it('a38 reports unknown ids and already-finished shells', async () => {
    const ctx = makeCtx(dir);
    const id = await start('true', ctx);
    await sleep(300);
    const k = await killShellTool.call({ shell_id: id }, ctx);
    expect(text(k.content)).toMatch(/already finished/);
    const u = await killShellTool.call({ shell_id: 'bash_nope' }, ctx);
    expect(u.isError).toBe(true);
    expect(text(u.content)).toContain(id);
  });
});
