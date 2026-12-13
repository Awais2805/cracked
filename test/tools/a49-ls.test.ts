import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lsTool } from '../../src/tools/ls.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dirs: string[] = [];
function tmp(): string {
  const d = makeTempDir('cracked-a49-');
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) removeDir(d);
  dirs = [];
});

describe('a49 LS', () => {
  it('ignore pattern with a trailing slash hides the directory', async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'tmp'));
    fs.writeFileSync(path.join(dir, 'tmp', 'x.txt'), '');
    fs.writeFileSync(path.join(dir, 'keep.txt'), '');
    const out = text((await lsTool.call({ ignore: ['tmp/'] }, makeCtx(dir))).content);
    expect(out).toContain('keep.txt');
    expect(out).not.toContain('- tmp/');
    expect(out).not.toContain('x.txt');
  });

  it('trailing-slash ignore pattern does not hide a plain file of that name', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'tmp'), '');
    const out = text((await lsTool.call({ ignore: ['tmp/'] }, makeCtx(dir))).content);
    expect(out).toContain('- tmp');
  });

  it('listing the filesystem root does not print a double slash', async () => {
    const r = await lsTool.call({ path: '/' }, makeCtx(tmp()));
    const first = text(r.content).split('\n')[0];
    expect(first).toBe('/');
  });

  it('marks directories beyond the depth limit as not expanded instead of showing them empty', async () => {
    const dir = tmp();
    const deep = path.join(dir, 'a', 'b', 'c', 'd', 'e', 'f', 'g');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'deep.txt'), '');
    const out = text((await lsTool.call({}, makeCtx(dir))).content);
    expect(out).toMatch(/- f\/ \(not expanded\)/);
  });

  it('does not report truncation when the only entries past the limit are ignored', async () => {
    const dir = tmp();
    for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(dir, `f${String(i).padStart(4, '0')}.txt`), '');
    fs.writeFileSync(path.join(dir, 'zzz.log'), '');
    const r = await lsTool.call({ ignore: ['*.log'] }, makeCtx(dir));
    const out = text(r.content);
    expect(out).not.toContain('Listing stopped');
    expect(r.display?.summary).toBe('Listed 1000 entries');
  });

  it('truncates when there are more than 1000 visible entries', async () => {
    const dir = tmp();
    for (let i = 0; i < 1001; i++) fs.writeFileSync(path.join(dir, `f${String(i).padStart(4, '0')}.txt`), '');
    const out = text((await lsTool.call({}, makeCtx(dir))).content);
    expect(out).toContain('Listing stopped at 1000 entries');
  });

  it('shows symlinks with their target and does not follow symlinked directories', async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'real'));
    fs.writeFileSync(path.join(dir, 'real', 'inner.txt'), '');
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
    const out = text((await lsTool.call({}, makeCtx(dir))).content);
    expect(out).toContain(`- link -> ${path.join(dir, 'real')}`);
    expect(out.match(/inner\.txt/g)?.length).toBe(1);
  });

  it('rejects a file path and resolves relative paths against the cwd', async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'f.txt'), '');
    const bad = await lsTool.call({ path: 'sub/f.txt' }, makeCtx(dir));
    expect(bad.isError).toBe(true);
    const ok = await lsTool.call({ path: 'sub' }, makeCtx(dir));
    expect(text(ok.content).split('\n')[0]).toBe(`${path.join(dir, 'sub')}/`);
  });
});
