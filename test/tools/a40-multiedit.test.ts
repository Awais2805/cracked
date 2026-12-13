import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { multiEditTool } from '../../src/tools/multiEdit.js';
import { editTool } from '../../src/tools/edit.js';
import { readTool } from '../../src/tools/read.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

async function readFirst(ctx: ReturnType<typeof makeCtx>, file: string) {
  const r = await readTool.call({ file_path: file }, ctx);
  expect(r.isError).toBeFalsy();
}

describe('a40 MultiEdit atomicity', () => {
  it('leaves file bytes and mtime untouched when the last edit fails', async () => {
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'one two three\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const before = fs.statSync(f).mtimeMs;
    const r = await multiEditTool.call(
      {
        file_path: f,
        edits: [
          { old_string: 'one', new_string: '1' },
          { old_string: 'two', new_string: '2' },
          { old_string: 'three', new_string: 'three' },
        ],
      },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/Edit 3/);
    expect(text(r.content)).toMatch(/No changes were written/);
    expect(fs.readFileSync(f, 'utf8')).toBe('one two three\n');
    expect(fs.statSync(f).mtimeMs).toBe(before);
  });

  it('a failing batch on a missing file creates neither the file nor its parent dirs', async () => {
    const f = path.join(dir, 'new', 'deep', 'x.txt');
    const ctx = makeCtx(dir);
    const r = await multiEditTool.call(
      { file_path: f, edits: [{ old_string: '', new_string: 'hi\n' }, { old_string: 'missing', new_string: 'y' }] },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/Edit 2/);
    expect(fs.existsSync(path.join(dir, 'new'))).toBe(false);
  });

  it('reports ambiguity in a later edit and writes nothing', async () => {
    const f = path.join(dir, 'b.txt');
    fs.writeFileSync(f, 'x y\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const r = await multiEditTool.call(
      { file_path: f, edits: [{ old_string: 'y', new_string: 'x' }, { old_string: 'x', new_string: 'z' }] },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/Edit 2: old_string occurs 2 times/);
    expect(fs.readFileSync(f, 'utf8')).toBe('x y\n');
  });

  it('refuses a stale file without writing', async () => {
    const f = path.join(dir, 's.txt');
    fs.writeFileSync(f, 'abc\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const later = new Date(Date.now() + 5000);
    fs.writeFileSync(f, 'abc changed\n');
    fs.utimesSync(f, later, later);
    const r = await multiEditTool.call({ file_path: f, edits: [{ old_string: 'abc', new_string: 'def' }] }, ctx);
    expect(r.isError).toBe(true);
    expect(fs.readFileSync(f, 'utf8')).toBe('abc changed\n');
  });
});

describe('a40 MultiEdit sequential and overlapping edits', () => {
  it('later edits see the result of earlier ones, including replace_all', async () => {
    const f = path.join(dir, 'c.ts');
    fs.writeFileSync(f, 'let a = 1;\nlet b = a + a;\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const r = await multiEditTool.call(
      {
        file_path: f,
        edits: [
          { old_string: 'a', new_string: 'alpha', replace_all: true },
          { old_string: 'let b = alpha + alpha;', new_string: 'const b = alpha * 2;' },
        ],
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(text(r.content)).toMatch(/applied 2 edits \(4 replacements\)/);
    expect(fs.readFileSync(f, 'utf8')).toBe('let alpha = 1;\nconst b = alpha * 2;\n');
  });

  it('an edit whose old_string was consumed by an earlier edit fails', async () => {
    const f = path.join(dir, 'd.txt');
    fs.writeFileSync(f, 'hello world\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const r = await multiEditTool.call(
      { file_path: f, edits: [{ old_string: 'hello world', new_string: 'hi' }, { old_string: 'world', new_string: 'earth' }] },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/Edit 2: old_string was not found/);
    expect(fs.readFileSync(f, 'utf8')).toBe('hello world\n');
  });

  it('replace_all whose new_string contains old_string does not loop', async () => {
    const f = path.join(dir, 'e.txt');
    fs.writeFileSync(f, 'x x\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const r = await multiEditTool.call({ file_path: f, edits: [{ old_string: 'x', new_string: 'xx', replace_all: true }] }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('xx xx\n');
  });

  it('keeps CRLF line endings across several edits', async () => {
    const f = path.join(dir, 'w.txt');
    fs.writeFileSync(f, 'a\r\nb\r\nc\r\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const r = await multiEditTool.call(
      { file_path: f, edits: [{ old_string: 'a\nb', new_string: 'A\nB\nX' }, { old_string: 'X\nc', new_string: 'C' }] },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('A\r\nB\r\nC\r\n');
  });
});

describe('a40 MultiEdit empty edits list', () => {
  it('validate rejects an empty or missing edits list', () => {
    expect(multiEditTool.validate!({ file_path: 'x', edits: [] }, makeCtx(dir))).toMatch(/non-empty/);
    expect(multiEditTool.validate!({ file_path: 'x' } as never, makeCtx(dir))).toMatch(/non-empty/);
    expect(multiEditTool.validate!({ file_path: 'x', edits: [{ old_string: 'a' }] } as never, makeCtx(dir))).toMatch(/Edit 1/);
  });

  it('call with an empty list errors and writes nothing', async () => {
    const f = path.join(dir, 'never.txt');
    const ctx = makeCtx(dir);
    const r = await multiEditTool.call({ file_path: f, edits: [] }, ctx);
    expect(r.isError).toBe(true);
    expect(fs.existsSync(f)).toBe(false);
  });
});

describe('a40 MultiEdit creating files', () => {
  it('creates a new file (with parent dirs) and applies follow-up edits to it', async () => {
    const f = path.join(dir, 'pkg', 'new.txt');
    const ctx = makeCtx(dir);
    const perm = await multiEditTool.permissionRequest!({ file_path: f, edits: [{ old_string: '', new_string: 'a\nb\n' }] }, ctx);
    expect(perm.title).toBe('Create file');
    const r = await multiEditTool.call(
      { file_path: f, edits: [{ old_string: '', new_string: 'a\nb\n' }, { old_string: 'b', new_string: 'B' }] },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(text(r.content)).toMatch(/^Created /);
    expect(fs.readFileSync(f, 'utf8')).toBe('a\nB\n');
    // The new file counts as read, so a follow-up Edit works.
    const e = await editTool.call({ file_path: f, old_string: 'a', new_string: 'A' }, ctx);
    expect(e.isError).toBeFalsy();
  });

  it('a second empty old_string after creation is rejected', async () => {
    const f = path.join(dir, 'n2.txt');
    const ctx = makeCtx(dir);
    const r = await multiEditTool.call(
      { file_path: f, edits: [{ old_string: '', new_string: 'a' }, { old_string: '', new_string: 'b' }] },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/Edit 2: old_string is empty/);
    expect(fs.existsSync(f)).toBe(false);
  });

  it('a missing file with a non-empty first old_string is refused', async () => {
    const f = path.join(dir, 'n3.txt');
    const ctx = makeCtx(dir);
    const r = await multiEditTool.call({ file_path: f, edits: [{ old_string: 'x', new_string: 'y' }] }, ctx);
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/does not exist/);
    expect(fs.existsSync(f)).toBe(false);
  });

  it('follow-up LF edits match a new file created with CRLF content', async () => {
    const f = path.join(dir, 'crlf.txt');
    const ctx = makeCtx(dir);
    const r = await multiEditTool.call(
      { file_path: f, edits: [{ old_string: '', new_string: 'a\r\nb\r\n' }, { old_string: 'a\nb', new_string: 'A\nB' }] },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('A\r\nB\r\n');
  });
});
