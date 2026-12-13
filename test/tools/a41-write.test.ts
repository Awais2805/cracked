import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeTool } from '../../src/tools/write.js';
import { readTool } from '../../src/tools/read.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir('a41-write-');
});
afterEach(() => removeDir(dir));

describe('a41 Write tool', () => {
  it('creates missing parent directories', async () => {
    const ctx = makeCtx(dir);
    const r = await writeTool.call({ file_path: 'a/b/c/new.txt', content: 'hello\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(dir, 'a/b/c/new.txt'), 'utf8')).toBe('hello\n');
  });

  it('resolves relative paths against the current (changed) cwd', async () => {
    fs.mkdirSync(path.join(dir, 'sub'));
    const ctx = makeCtx(dir);
    ctx.setCwd(path.join(dir, 'sub'));
    await writeTool.call({ file_path: 'rel.txt', content: 'x' }, ctx);
    expect(fs.existsSync(path.join(dir, 'sub', 'rel.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'rel.txt'))).toBe(false);
  });

  it('refuses to overwrite an unread file, allows it after Read', async () => {
    const f = path.join(dir, 'f.txt');
    fs.writeFileSync(f, 'old\n');
    const ctx = makeCtx(dir);
    const r1 = await writeTool.call({ file_path: f, content: 'new\n' }, ctx);
    expect(r1.isError).toBe(true);
    expect(fs.readFileSync(f, 'utf8')).toBe('old\n');
    await readTool.call({ file_path: 'f.txt' }, ctx);
    const r2 = await writeTool.call({ file_path: 'f.txt', content: 'new\n' }, ctx);
    expect(r2.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('new\n');
  });

  it('refuses to overwrite a file changed after Read even when its mtime moved backwards', async () => {
    const f = path.join(dir, 'f.txt');
    fs.writeFileSync(f, 'one\n');
    const ctx = makeCtx(dir);
    await readTool.call({ file_path: f }, ctx);
    fs.writeFileSync(f, 'two\n');
    const old = new Date(Date.now() - 100_000);
    fs.utimesSync(f, old, old); // as `cp -p` / `tar x` would
    const r = await writeTool.call({ file_path: f, content: 'three\n' }, ctx);
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/modified after you last read it/);
    expect(fs.readFileSync(f, 'utf8')).toBe('two\n');
  });

  it('rejects a file_path that ends with a separator instead of writing a file named like the directory', () => {
    const ctx = makeCtx(dir);
    expect(writeTool.validate!({ file_path: 'newdir/', content: 'x' }, ctx)).toMatch(/must name a file/);
    expect(writeTool.validate!({ file_path: 'newdir/file.txt', content: 'x' }, ctx)).toBeUndefined();
  });

  it('permission prompt for an existing but unread file says Overwrite, not Create', async () => {
    const g = path.join(dir, 'g.txt');
    fs.writeFileSync(g, 'g\n');
    const pr = await writeTool.permissionRequest!({ file_path: g, content: 'h\n' }, makeCtx(dir));
    expect(pr.title).toBe('Overwrite file');
    const pr2 = await writeTool.permissionRequest!({ file_path: path.join(dir, 'nope.txt'), content: 'h\n' }, makeCtx(dir));
    expect(pr2.title).toBe('Create file');
  });

  it('writes through a symlink, keeping the link and the target mode', async () => {
    const target = path.join(dir, 'target.sh');
    const link = path.join(dir, 'link.sh');
    fs.writeFileSync(target, 'echo 1\n');
    fs.chmodSync(target, 0o751);
    fs.symlinkSync(target, link);
    const ctx = makeCtx(dir);
    await readTool.call({ file_path: link }, ctx);
    const r = await writeTool.call({ file_path: link, content: 'echo 2\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('echo 2\n');
    expect(fs.statSync(target).mode & 0o777).toBe(0o751);
  });

  it('allows a second Write to the same file without another Read', async () => {
    const ctx = makeCtx(dir);
    await writeTool.call({ file_path: 'w.txt', content: 'a' }, ctx);
    const r = await writeTool.call({ file_path: 'w.txt', content: 'b' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(dir, 'w.txt'), 'utf8')).toBe('b');
  });
});
