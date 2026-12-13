import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { editTool } from '../../src/tools/edit.js';
import { applyEditOps } from '../../src/tools/editCore.js';
import { readTool } from '../../src/tools/read.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

describe('a39 Edit edge cases', () => {
  it('quote-normalised match still enforces uniqueness across quote variants', () => {
    // Both lines read "it's x" once quotes are normalised; old_string matches neither exactly.
    const r = applyEditOps("it’s x\nit's x\n", [{ old_string: 'it‘s x', new_string: 'gone' }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/occurs 2 times/);
  });

  it('quote-normalised replace_all changes every variant', () => {
    const r = applyEditOps("it’s x\nit's x\n", [{ old_string: 'it‘s x', new_string: 'gone', replace_all: true }]);
    expect(r.ok && r.content).toBe('gone\ngone\n');
    expect(r.ok && r.replacements).toBe(2);
  });

  it('keeps $ patterns in new_string literally', () => {
    const r = applyEditOps('a = X;\nb = X;\n', [{ old_string: 'X', new_string: "$&$1$$$'$`", replace_all: true }]);
    expect(r.ok && r.content).toBe("a = $&$1$$$'$`;\nb = $&$1$$$'$`;\n");
    const one = applyEditOps('a = X;\n', [{ old_string: 'X', new_string: '$&$$' }]);
    expect(one.ok && one.content).toBe('a = $&$$;\n');
  });

  it('preserves CRLF endings and the missing trailing newline', () => {
    const r = applyEditOps('one\r\ntwo\r\nthree', [{ old_string: 'two\nthree', new_string: 'TWO\nTHREE' }]);
    expect(r.ok && r.content).toBe('one\r\nTWO\r\nTHREE');
  });

  it('refuses an edit when the file was replaced with an older mtime since it was read', async () => {
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'hello world\n');
    const ctx = makeCtx(dir);
    expect((await readTool.call({ file_path: f }, ctx)).isError).toBeFalsy();
    // e.g. a backup restored with `cp -p`: content changes, mtime moves backwards
    fs.writeFileSync(f, 'hello there\n');
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(f, old, old);
    const r = await editTool.call({ file_path: f, old_string: 'hello', new_string: 'bye' }, ctx);
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/modified after you last read it/);
    expect(fs.readFileSync(f, 'utf8')).toBe('hello there\n');
  });

  it('allows consecutive edits after its own write', async () => {
    const f = path.join(dir, 'b.txt');
    fs.writeFileSync(f, 'a\nb\n');
    const ctx = makeCtx(dir);
    await readTool.call({ file_path: f }, ctx);
    expect((await editTool.call({ file_path: f, old_string: 'a', new_string: 'A' }, ctx)).isError).toBeFalsy();
    expect((await editTool.call({ file_path: f, old_string: 'b', new_string: 'B' }, ctx)).isError).toBeFalsy();
    expect(fs.readFileSync(f, 'utf8')).toBe('A\nB\n');
  });
});
