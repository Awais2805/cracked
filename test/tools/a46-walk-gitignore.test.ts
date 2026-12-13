import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { globTool } from '../../src/tools/glob.js';
import { loadGitignore, walk, type WalkOptions } from '../../src/tools/walk.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => {
  try {
    fs.chmodSync(path.join(dir, 'locked'), 0o755);
  } catch {
    /* not created */
  }
  removeDir(dir);
});

function write(rel: string, content = 'x') {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  return f;
}

async function rels(opts: WalkOptions = {}): Promise<string[]> {
  const out: string[] = [];
  for await (const e of walk(dir, opts)) out.push(e.isDir ? `${e.rel}/` : e.rel);
  return out.sort();
}

describe('a46 walk: .gitignore semantics', () => {
  it('a46 negation re-includes a file excluded by an earlier pattern', async () => {
    write('.gitignore', '*.log\n!keep.log\n');
    write('a.log');
    write('keep.log');
    write('sub/keep.log');
    write('sub/b.log');
    expect(await rels()).toEqual(['.gitignore', 'keep.log', 'sub/keep.log']);
  });

  it('a46 negation cannot re-include a file inside an excluded directory', async () => {
    write('.gitignore', 'out/\n!out/keep.txt\n');
    write('out/keep.txt');
    write('a.txt');
    expect(await rels()).toEqual(['.gitignore', 'a.txt']);
    const gi = loadGitignore(dir)!;
    expect(gi('out/keep.txt', false)).toBe(true);
  });

  it('a46 negating a directory pattern re-includes it', async () => {
    write('.gitignore', 'gen*/\n!gen-keep/\n');
    write('gen1/a.ts');
    write('gen-keep/b.ts');
    expect(await rels()).toEqual(['.gitignore', 'gen-keep/b.ts']);
  });

  it('a46 directory-only pattern does not ignore a file with that name', async () => {
    write('.gitignore', 'build/\n');
    write('src/build', 'a file named build');
    write('src/build2/x.ts');
    write('lib/build/out.js');
    expect(await rels()).toEqual(['.gitignore', 'src/build', 'src/build2/x.ts']);
    const gi = loadGitignore(dir)!;
    expect(gi('src/build', false)).toBe(false);
    expect(gi('lib/build', true)).toBe(true);
    expect(gi('lib/build/out.js', false)).toBe(true);
  });

  it('a46 anchored patterns only match relative to the .gitignore directory', async () => {
    write('.gitignore', '/top.txt\ndocs/tmp\n');
    write('top.txt');
    write('sub/top.txt');
    write('docs/tmp/a.md');
    write('sub/docs/tmp/b.md');
    expect(await rels()).toEqual(['.gitignore', 'sub/docs/tmp/b.md', 'sub/top.txt']);
  });

  it('a46 nested .gitignore files apply to their own subtree, anchored to their directory', async () => {
    write('.gitignore', '*.log\n');
    write('pkg/.gitignore', '/local.txt\n*.tmp\n!important.log\n');
    write('pkg/local.txt');
    write('pkg/deep/local.txt');
    write('pkg/a.tmp');
    write('pkg/important.log');
    write('pkg/other.log');
    write('other/a.tmp');
    write('other/local.txt');
    expect(await rels()).toEqual([
      '.gitignore',
      'other/a.tmp',
      'other/local.txt',
      'pkg/.gitignore',
      'pkg/deep/local.txt',
      'pkg/important.log',
    ]);
  });

  it('a46 nested .gitignore is honoured by the Glob tool', async () => {
    write('pkg/.gitignore', 'secret/\n');
    write('pkg/secret/a.ts');
    write('pkg/b.ts');
    const r = await globTool.call({ pattern: '**/*.ts' }, makeCtx(dir));
    const t = text(r.content);
    expect(t).toContain(path.join(dir, 'pkg/b.ts'));
    expect(t).not.toContain('secret');
  });

  it('a46 gitignore: false disables nested files too', async () => {
    write('pkg/.gitignore', '*.ts\n');
    write('pkg/a.ts');
    expect(await rels({ gitignore: false })).toEqual(['pkg/.gitignore', 'pkg/a.ts']);
  });
});

describe('a46 walk: filesystem edge cases', () => {
  it('a46 does not follow symlink loops and terminates', async () => {
    write('a/file.txt');
    fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'a', 'loop'));
    fs.symlinkSync('self', path.join(dir, 'self'));
    expect(await rels()).toEqual(['a/file.txt']);
    expect(await rels({ includeDirs: true })).toEqual(['a/', 'a/file.txt', 'a/loop/']);
  });

  it('a46 does not yield a symlinked node_modules directory with includeDirs', async () => {
    write('real/x.js');
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'node_modules'));
    write('.git/HEAD');
    expect(await rels({ includeDirs: true })).toEqual(['real/', 'real/x.js']);
  });

  it('a46 skips unreadable directories without failing', async () => {
    if (process.getuid?.() === 0) return; // root can read anything
    write('locked/hidden.txt');
    write('ok.txt');
    fs.chmodSync(path.join(dir, 'locked'), 0o000);
    expect(await rels()).toEqual(['ok.txt']);
  });
});
