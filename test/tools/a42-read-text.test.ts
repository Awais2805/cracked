import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readTool } from '../../src/tools/read.js';
import { makeCtx, makeTempDir, removeDir } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir('a42-read-');
});
afterEach(() => removeDir(dir));

async function read(file: string, extra: { offset?: number; limit?: number } = {}) {
  const ctx = makeCtx(dir);
  const r = await readTool.call({ file_path: file, ...extra }, ctx);
  return { r, text: typeof r.content === 'string' ? r.content : '', ctx };
}

function shownLineNumbers(text: string): number[] {
  return [...text.matchAll(/^ *(\d+)\t/gm)].map((m) => Number(m[1]));
}

describe('a42 Read: text windows', () => {
  it('a42 size-limited output never skips lines when continuing at the advertised offset', async () => {
    const f = path.join(dir, 'wide.txt');
    const total = 300;
    fs.writeFileSync(f, Array.from({ length: total }, (_, i) => `L${i + 1}:` + 'x'.repeat(3000)).join('\n'));
    const seen: number[] = [];
    let offset: number | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const { text } = await read(f, offset ? { offset } : {});
      expect(text.length).toBeLessThan(260_000);
      seen.push(...shownLineNumbers(text));
      const m = text.match(/Use offset=(\d+) to continue/);
      if (!m) break;
      offset = Number(m[1]);
    }
    expect(seen).toEqual(Array.from({ length: total }, (_, i) => i + 1));
  });

  it('a42 long-line truncation does not split a surrogate pair', async () => {
    const f = path.join(dir, 'emoji.txt');
    fs.writeFileSync(f, 'a'.repeat(1999) + '😀tail\n');
    const { text } = await read(f);
    expect(text).toContain('[line truncated]');
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(text).not.toContain('tail');
  });

  it('a42 offset/limit boundaries and cat -n format', async () => {
    const f = path.join(dir, 'ten.txt');
    fs.writeFileSync(f, Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n') + '\n');
    const { text } = await read(f, { offset: 10, limit: 5 });
    expect(text.startsWith('    10\tline10')).toBe(true);
    expect(text).toContain('Showing lines 10-10 of 10.');
    expect(text).not.toContain('continue');
    const past = await read(f, { offset: 11 });
    expect(past.text).toContain('has 10 lines; offset 11 is past the end');
    const one = await read(f, { offset: 3, limit: 2 });
    expect(shownLineNumbers(one.text)).toEqual([3, 4]);
    expect(one.text).toContain('Use offset=5 to continue');
  });

  it('a42 empty file, directory and missing file', async () => {
    const e = path.join(dir, 'empty.txt');
    fs.writeFileSync(e, '');
    expect((await read(e)).text).toContain('exists but is empty');
    const d = await read(dir);
    expect(d.r.isError).toBe(true);
    expect(d.r.content).toContain('is a directory');
    const m = await read(path.join(dir, 'nope.txt'));
    expect(m.r.isError).toBe(true);
    expect(m.r.content).toContain('File does not exist');
  });

  it('a42 files above the in-memory limit are streamed with offset/limit instead of refused', async () => {
    const f = path.join(dir, 'huge.log');
    const line = 'y'.repeat(99) + '\n'; // 100 bytes per line
    const lines = 510_000; // 51 MB, above the 50 MB in-memory limit
    const fd = fs.openSync(f, 'w');
    const block = Buffer.from(line.repeat(10_000));
    for (let i = 0; i < lines / 10_000; i++) fs.writeSync(fd, block);
    fs.closeSync(fd);
    fs.appendFileSync(f, 'LAST');
    const ctx = makeCtx(dir);
    const r = await readTool.call({ file_path: f, offset: lines, limit: 3 }, ctx);
    expect(r.isError).toBeFalsy();
    const text = r.content as string;
    expect(shownLineNumbers(text)).toEqual([lines, lines + 1]);
    expect(text).toContain(`${lines + 1}\tLAST`);
    expect(text).toContain(`of ${lines + 1}.`);
    expect(ctx.readFileState.has(f)).toBe(true);
    const head = await read(f, { limit: 2 });
    expect(head.text).toContain('Use offset=3 to continue');
  }, 30_000);
});
