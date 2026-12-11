import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { globTool } from '../../src/tools/glob.js';
import { grepTool } from '../../src/tools/grep.js';
import { lsTool } from '../../src/tools/ls.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

function write(rel: string, content: string, mtimeSec?: number) {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  if (mtimeSec !== undefined) fs.utimesSync(f, mtimeSec, mtimeSec);
  return f;
}

describe('Glob', () => {
  it('returns matches newest first and skips ignored dirs', async () => {
    const base = Math.floor(Date.now() / 1000);
    const oldest = write('src/a.ts', 'a', base - 300);
    const newest = write('src/deep/b.ts', 'b', base - 10);
    const middle = write('c.ts', 'c', base - 100);
    write('node_modules/pkg/index.ts', 'x');
    write('dist/out.ts', 'x');
    write('src/readme.md', 'x');
    const ctx = makeCtx(dir);
    const r = await globTool.call({ pattern: '**/*.ts' }, ctx);
    expect(text(r.content).split('\n')).toEqual([newest, middle, oldest]);
    expect(r.display?.summary).toBe('Found 3 files');
  });

  it('honours the path argument, absolute patterns and root .gitignore', async () => {
    write('src/a.ts', 'a');
    write('src/gen/skip.ts', 'x');
    write('.gitignore', 'gen/\n*.log\n');
    write('src/x.log', 'x');
    const ctx = makeCtx(dir);
    const r = await globTool.call({ pattern: '**/*', path: 'src' }, ctx);
    // .gitignore is read from the search root (src), which has none, so gen is included there
    expect(text(r.content)).toContain(path.join(dir, 'src/a.ts'));
    const fromRoot = await globTool.call({ pattern: '**/*' }, ctx);
    const t = text(fromRoot.content);
    expect(t).not.toContain('skip.ts');
    expect(t).not.toContain('x.log');
    const abs = await globTool.call({ pattern: path.join(dir, 'src', '*.ts') }, ctx);
    expect(text(abs.content)).toBe(path.join(dir, 'src/a.ts'));
    const none = await globTool.call({ pattern: '**/*.rs' }, ctx);
    expect(text(none.content)).toBe('No files found');
  });

  it('truncates at 100 results', async () => {
    for (let i = 0; i < 105; i++) write(`many/f${i}.txt`, 'x');
    const r = await globTool.call({ pattern: 'many/*.txt' }, makeCtx(dir));
    const t = text(r.content);
    expect(t.split('\n').filter((l) => l.startsWith('/')).length).toBe(100);
    expect(t).toMatch(/Showing the 100 most recently modified of 105/);
  });
});

describe('Grep', () => {
  beforeEach(() => {
    write('src/app.ts', ['import x from "y";', 'function alpha() {', '  return 1;', '}', 'function beta() {', '  return 2;', '}'].join('\n') + '\n');
    write('src/util.js', 'export const ALPHA = 1;\n');
    write('docs/readme.md', 'alpha docs\n');
    write('node_modules/m/index.ts', 'function alpha() {}\n');
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 97, 108, 112, 104, 97]));
  });

  it('lists matching files by default and skips binaries and node_modules', async () => {
    const r = await grepTool.call({ pattern: 'alpha' }, makeCtx(dir));
    const t = text(r.content);
    expect(t).toMatch(/^Found 2 files/);
    expect(t).toContain(path.join(dir, 'src/app.ts'));
    expect(t).toContain(path.join(dir, 'docs/readme.md'));
    expect(t).not.toContain('node_modules');
    expect(t).not.toContain('bin.dat');
  });

  it('content mode shows line numbers and context', async () => {
    const r = await grepTool.call({ pattern: 'function beta', output_mode: 'content', '-B': 1, '-A': 1, path: 'src' }, makeCtx(dir));
    const f = path.join(dir, 'src/app.ts');
    expect(text(r.content).split('\n')).toEqual([`${f}-4-}`, `${f}:5:function beta() {`, `${f}-6-  return 2;`]);
  });

  it('separates non-adjacent context groups and merges overlapping ones', async () => {
    const r = await grepTool.call({ pattern: 'return', output_mode: 'content', '-C': 0, path: 'src/app.ts' }, makeCtx(dir));
    expect(text(r.content).split('\n')).toHaveLength(2);
    // -A 1: groups 2-3 and 5-6 are separated by line 4
    const c = await grepTool.call({ pattern: '^function', output_mode: 'content', '-A': 1, path: 'src/app.ts' }, makeCtx(dir));
    const lines = text(c.content).split('\n');
    expect(lines).toContain('--');
    expect(lines.filter((l) => l !== '--')).toHaveLength(4);
    // -A 2: groups 2-4 and 5-7 touch, so they merge without a separator
    const m = await grepTool.call({ pattern: '^function', output_mode: 'content', '-A': 2, path: 'src/app.ts' }, makeCtx(dir));
    const merged = text(m.content).split('\n');
    expect(merged).not.toContain('--');
    expect(merged).toHaveLength(6);
  });

  it('supports -i, type, glob, count and head_limit', async () => {
    const ctx = makeCtx(dir);
    const ci = await grepTool.call({ pattern: 'alpha', '-i': true, type: 'js' }, ctx);
    expect(text(ci.content)).toContain('util.js');
    expect(text(ci.content)).not.toContain('app.ts');
    const g = await grepTool.call({ pattern: 'alpha', glob: '*.md' }, ctx);
    expect(text(g.content)).toContain('readme.md');
    expect(text(g.content)).not.toContain('app.ts');
    const count = await grepTool.call({ pattern: 'return', output_mode: 'count' }, ctx);
    expect(text(count.content)).toContain(`${path.join(dir, 'src/app.ts')}:2`);
    const head = await grepTool.call({ pattern: 'return|function', output_mode: 'content', head_limit: 2 }, ctx);
    expect(text(head.content).split('\n').filter((l) => l.includes(dir))).toHaveLength(2);
  });

  it('supports multiline patterns', async () => {
    const r = await grepTool.call({ pattern: 'alpha\\(\\) \\{\\n\\s+return 1', multiline: true, output_mode: 'content' }, makeCtx(dir));
    const t = text(r.content);
    expect(t).toContain(':2:function alpha() {');
    expect(t).toContain(':3:  return 1;');
  });

  it('rejects invalid regexes', () => {
    expect(grepTool.validate!({ pattern: '(' }, makeCtx(dir))).toMatch(/Invalid regular expression/);
  });
});

describe('LS', () => {
  it('lists a tree with directories marked', async () => {
    write('a/b.txt', 'x');
    write('c.txt', 'x');
    write('node_modules/x/y.js', 'x');
    const r = await lsTool.call({ ignore: ['*.txt'] }, makeCtx(dir));
    const t = text(r.content);
    expect(t).toContain('- a/');
    expect(t).not.toContain('c.txt');
    expect(t).toContain('node_modules/ (not expanded)');
    const r2 = await lsTool.call({ path: dir }, makeCtx(dir));
    expect(text(r2.content)).toContain('    - b.txt');
  });
});
