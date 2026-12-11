import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { editTool } from '../../src/tools/edit.js';
import { multiEditTool } from '../../src/tools/multiEdit.js';
import { readTool } from '../../src/tools/read.js';
import { writeTool } from '../../src/tools/write.js';
import { notebookEditTool } from '../../src/tools/notebookEdit.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

async function readFirst(ctx: ReturnType<typeof makeCtx>, file: string) {
  const r = await readTool.call({ file_path: file }, ctx);
  expect(r.isError).toBeFalsy();
  return r;
}

describe('Edit', () => {
  it('requires the file to be read first', async () => {
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'hello world\n');
    const ctx = makeCtx(dir);
    const r = await editTool.call({ file_path: f, old_string: 'hello', new_string: 'bye' }, ctx);
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/Read the file first/);
    expect(fs.readFileSync(f, 'utf8')).toBe('hello world\n');
  });

  it('replaces a unique match and returns a diff', async () => {
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'one\ntwo\nthree\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, 'a.txt'); // relative path resolves against the cwd
    const r = await editTool.call({ file_path: 'a.txt', old_string: 'two', new_string: 'TWO' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('one\nTWO\nthree\n');
    expect(r.display?.diff).toContain('-two');
    expect(r.display?.diff).toContain('+TWO');
    expect(r.display?.summary).toMatch(/Added 1 line, removed 1 line/);
  });

  it('rejects ambiguous matches unless replace_all is set', async () => {
    const f = path.join(dir, 'b.ts');
    fs.writeFileSync(f, 'let x = 1;\nlet x2 = x + x;\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const bad = await editTool.call({ file_path: f, old_string: 'x', new_string: 'y' }, ctx);
    expect(bad.isError).toBe(true);
    expect(text(bad.content)).toMatch(/occurs 4 times/);
    const good = await editTool.call({ file_path: f, old_string: 'x', new_string: 'y', replace_all: true }, ctx);
    expect(good.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('let y = 1;\nlet y2 = y + y;\n');
    expect(text(good.content)).toMatch(/replaced 4 occurrences/);
  });

  it('errors when old_string is missing or identical to new_string', async () => {
    const f = path.join(dir, 'c.txt');
    fs.writeFileSync(f, 'abc\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const missing = await editTool.call({ file_path: f, old_string: 'zzz', new_string: 'y' }, ctx);
    expect(missing.isError).toBe(true);
    expect(text(missing.content)).toMatch(/not found/);
    expect(editTool.validate!({ file_path: f, old_string: 'abc', new_string: 'abc' }, ctx)).toMatch(/identical/);
    const same = await editTool.call({ file_path: f, old_string: 'abc', new_string: 'abc' }, ctx);
    expect(same.isError).toBe(true);
  });

  it('detects files modified after the read', async () => {
    const f = path.join(dir, 'd.txt');
    fs.writeFileSync(f, 'alpha\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    fs.writeFileSync(f, 'alpha beta\n');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(f, future, future);
    const r = await editTool.call({ file_path: f, old_string: 'alpha', new_string: 'gamma' }, ctx);
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/modified after you last read it/);
  });

  it('preserves CRLF line endings', async () => {
    const f = path.join(dir, 'win.txt');
    fs.writeFileSync(f, 'line one\r\nline two\r\nline three\r\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const r = await editTool.call({ file_path: f, old_string: 'line one\nline two', new_string: 'first\nsecond\nextra' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('first\r\nsecond\r\nextra\r\nline three\r\n');
  });

  it('creates a new file when old_string is empty', async () => {
    const f = path.join(dir, 'new', 'deep', 'file.md');
    const ctx = makeCtx(dir);
    const r = await editTool.call({ file_path: f, old_string: '', new_string: '# hi\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('# hi\n');
    // and the new file can be edited straight away
    const r2 = await editTool.call({ file_path: f, old_string: '# hi', new_string: '# hello' }, ctx);
    expect(r2.isError).toBeFalsy();
  });

  it('can edit twice in a row without re-reading', async () => {
    const f = path.join(dir, 'twice.txt');
    fs.writeFileSync(f, 'a b c\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    expect((await editTool.call({ file_path: f, old_string: 'a', new_string: 'A' }, ctx)).isError).toBeFalsy();
    expect((await editTool.call({ file_path: f, old_string: 'b', new_string: 'B' }, ctx)).isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('A B c\n');
  });

  it('does not interpret $ patterns in the replacement', async () => {
    const f = path.join(dir, 'dollar.txt');
    fs.writeFileSync(f, 'price: X\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    await editTool.call({ file_path: f, old_string: 'X', new_string: "$& and $1 and $'" }, ctx);
    expect(fs.readFileSync(f, 'utf8')).toBe("price: $& and $1 and $'\n");
  });
});

describe('MultiEdit', () => {
  it('applies edits in sequence', async () => {
    const f = path.join(dir, 'm.txt');
    fs.writeFileSync(f, 'foo bar baz\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const r = await multiEditTool.call(
      { file_path: f, edits: [{ old_string: 'foo', new_string: 'qux' }, { old_string: 'qux bar', new_string: 'done' }] },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('done baz\n');
  });

  it('is atomic: a failing edit writes nothing', async () => {
    const f = path.join(dir, 'm2.txt');
    fs.writeFileSync(f, 'foo bar\n');
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    const r = await multiEditTool.call(
      { file_path: f, edits: [{ old_string: 'foo', new_string: 'FOO' }, { old_string: 'nope', new_string: 'x' }] },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/Edit 2/);
    expect(fs.readFileSync(f, 'utf8')).toBe('foo bar\n');
  });
});

describe('Write', () => {
  it('creates new files with parent dirs, but needs a read to overwrite', async () => {
    const f = path.join(dir, 'x', 'y.txt');
    const ctx = makeCtx(dir);
    const r = await writeTool.call({ file_path: f, content: 'one\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('one\n');

    const other = path.join(dir, 'existing.txt');
    fs.writeFileSync(other, 'keep\n');
    const denied = await writeTool.call({ file_path: other, content: 'replace\n' }, ctx);
    expect(denied.isError).toBe(true);
    expect(fs.readFileSync(other, 'utf8')).toBe('keep\n');

    await readFirst(ctx, other);
    const ok = await writeTool.call({ file_path: other, content: 'replace\n' }, ctx);
    expect(ok.isError).toBeFalsy();
    expect(ok.display?.diff).toContain('+replace');
    expect(fs.readFileSync(other, 'utf8')).toBe('replace\n');
  });
});

describe('Read', () => {
  it('numbers lines cat -n style and honours offset/limit', async () => {
    const f = path.join(dir, 'r.txt');
    fs.writeFileSync(f, Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n') + '\n');
    const ctx = makeCtx(dir);
    const all = await readTool.call({ file_path: f }, ctx);
    expect(text(all.content).split('\n')[0]).toBe('     1\tl1');
    expect(all.display?.summary).toBe('Read 10 lines');
    expect(ctx.readFileState.has(f)).toBe(true);
    const part = await readTool.call({ file_path: f, offset: 3, limit: 2 }, ctx);
    const t = text(part.content);
    expect(t).toContain('     3\tl3');
    expect(t).toContain('     4\tl4');
    expect(t).not.toContain('l5');
    expect(t).toMatch(/offset=5/);
  });

  it('reports empty files, directories, images and notebooks', async () => {
    const ctx = makeCtx(dir);
    fs.writeFileSync(path.join(dir, 'empty.txt'), '');
    expect(text((await readTool.call({ file_path: 'empty.txt' }, ctx)).content)).toMatch(/empty/);
    const d = await readTool.call({ file_path: dir }, ctx);
    expect(d.isError).toBe(true);
    expect(text(d.content)).toMatch(/LS/);

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    fs.writeFileSync(path.join(dir, 'p.png'), png);
    const img = await readTool.call({ file_path: 'p.png' }, ctx);
    expect(Array.isArray(img.content)).toBe(true);
    const block = (img.content as any[]).find((b) => b.type === 'image');
    expect(block.source.media_type).toBe('image/png');
    expect(block.source.data).toBe(png.toString('base64'));

    const nb = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        { id: 'aaa', cell_type: 'markdown', metadata: {}, source: ['# Title\n'] },
        { id: 'bbb', cell_type: 'code', metadata: {}, execution_count: 1, source: ['print(1)'], outputs: [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }] },
      ],
    };
    fs.writeFileSync(path.join(dir, 'n.ipynb'), JSON.stringify(nb));
    const nr = text((await readTool.call({ file_path: 'n.ipynb' }, ctx)).content);
    expect(nr).toContain('id="bbb"');
    expect(nr).toContain('print(1)');
    expect(nr).toContain('<output stream="stdout">');
  });
});

describe('NotebookEdit', () => {
  it('replaces, inserts and deletes cells', async () => {
    const f = path.join(dir, 'n.ipynb');
    const nb = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ id: 'c1', cell_type: 'code', metadata: {}, execution_count: 3, source: ['x = 1'], outputs: [{ output_type: 'stream', name: 'stdout', text: 'hi' }] }],
    };
    fs.writeFileSync(f, JSON.stringify(nb, null, 1));
    const ctx = makeCtx(dir);
    await readFirst(ctx, f);
    let r = await notebookEditTool.call({ notebook_path: f, cell_id: 'c1', new_source: 'x = 2\ny = 3' }, ctx);
    expect(r.isError).toBeFalsy();
    let saved = JSON.parse(fs.readFileSync(f, 'utf8'));
    expect(saved.cells[0].source).toEqual(['x = 2\n', 'y = 3']);
    expect(saved.cells[0].outputs).toEqual([]);
    expect(saved.cells[0].execution_count).toBeNull();

    r = await notebookEditTool.call({ notebook_path: f, cell_id: '0', edit_mode: 'insert', cell_type: 'markdown', new_source: '# notes' }, ctx);
    expect(r.isError).toBeFalsy();
    saved = JSON.parse(fs.readFileSync(f, 'utf8'));
    expect(saved.cells).toHaveLength(2);
    expect(saved.cells[1].cell_type).toBe('markdown');

    r = await notebookEditTool.call({ notebook_path: f, cell_id: 'c1', edit_mode: 'delete' }, ctx);
    expect(r.isError).toBeFalsy();
    saved = JSON.parse(fs.readFileSync(f, 'utf8'));
    expect(saved.cells).toHaveLength(1);
    expect(saved.cells[0].source).toEqual(['# notes']);
  });
});
