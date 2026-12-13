import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { grepTool } from '../../src/tools/grep.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

function write(rel: string, content: string | Buffer) {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  return f;
}

describe('a48 Grep multiline end-of-file', () => {
  it('does not report a phantom line after the trailing newline (content mode)', async () => {
    const f = write('a.txt', 'alpha\nbeta\n');
    const r = await grepTool.call({ pattern: '$', multiline: true, output_mode: 'content' }, makeCtx(dir));
    expect(r.isError).toBeFalsy();
    expect(text(r.content).split('\n')).toEqual([`${f}:1:alpha`, `${f}:2:beta`]);
    expect(r.display?.summary).toBe('Found 2 lines in 1 file');
  });

  it('counts only real lines in count mode', async () => {
    const f = write('a.txt', 'alpha\nbeta\n');
    const r = await grepTool.call({ pattern: '^', multiline: true, output_mode: 'count' }, makeCtx(dir));
    expect(text(r.content).split('\n')[0]).toBe(`${f}:2`);
  });
});

describe('a48 Grep modes', () => {
  it('skips binary files and clips very long lines', async () => {
    write('bin.dat', Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]));
    const f = write('long.txt', 'needle' + 'x'.repeat(2000) + '\n');
    const r = await grepTool.call({ pattern: 'needle', output_mode: 'content' }, makeCtx(dir));
    const out = text(r.content);
    expect(out).not.toContain('bin.dat');
    expect(out.startsWith(`${f}:1:needle`)).toBe(true);
    expect(out).toContain('[line truncated]');
    expect(out.length).toBeLessThan(700);
  });

  it('head_limit applies to count and content modes', async () => {
    write('a.txt', 'x\nx\n');
    write('b.txt', 'x\n');
    const c = await grepTool.call({ pattern: 'x', output_mode: 'count', head_limit: 1 }, makeCtx(dir));
    expect(text(c.content)).toContain('Found 3 matching lines in 2 files (showing 1 files)');
    const t = await grepTool.call({ pattern: 'x', output_mode: 'content', head_limit: 2 }, makeCtx(dir));
    expect(text(t.content).split('\n').slice(0, 2).every((l) => l.includes('a.txt'))).toBe(true);
    expect(text(t.content)).toContain('Output truncated');
  });
});
