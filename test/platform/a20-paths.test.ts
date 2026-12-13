import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { crackedHome, defaultStateDir, expandHome, findProjectRoot, isGitRepo, writeFileAtomic } from '../../src/config/paths.js';
import { tmpDir, write } from './helpers.js';

const saved = { home: process.env.CRACKED_HOME, state: process.env.CRACKED_STATE_DIR };
afterEach(() => {
  if (saved.home === undefined) delete process.env.CRACKED_HOME;
  else process.env.CRACKED_HOME = saved.home;
  if (saved.state === undefined) delete process.env.CRACKED_STATE_DIR;
  else process.env.CRACKED_STATE_DIR = saved.state;
});

describe('a20 paths', () => {
  it('finds the git root through a directory with spaces', () => {
    const root = tmpDir();
    const repo = path.join(root, 'my repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const deep = path.join(repo, 'a b', 'c');
    fs.mkdirSync(deep, { recursive: true });
    expect(findProjectRoot(deep)).toBe(repo);
    expect(isGitRepo(deep)).toBe(true);
  });

  it('falls back to the normalized cwd outside git', () => {
    const root = tmpDir();
    const dir = path.join(root, 'x');
    fs.mkdirSync(dir);
    expect(findProjectRoot(dir + '/./')).toBe(dir);
  });

  it('a symlinked cwd inside a repo still finds the git root (like git does)', () => {
    const root = tmpDir();
    const repo = path.join(root, 'repo');
    const sub = path.join(repo, 'pkg', 'sub');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    const link = path.join(root, 'link');
    fs.symlinkSync(sub, link);
    expect(findProjectRoot(link)).toBe(repo);
    expect(isGitRepo(link)).toBe(true);
  });

  it('CRACKED_HOME / CRACKED_STATE_DIR expand ~ and trim', () => {
    process.env.CRACKED_HOME = '  /tmp/x/../h  ';
    expect(crackedHome()).toBe('/tmp/h');
    delete process.env.CRACKED_STATE_DIR;
    expect(defaultStateDir('/tmp/h')).toBe('/tmp/h/agent');
    expect(expandHome('~foo')).toBe('~foo');
  });

  it('writeFileAtomic writes through a symlinked target instead of replacing the link', () => {
    const root = tmpDir();
    const real = write(path.join(root, 'dotfiles', 'settings.json'), '{}\n');
    const link = path.join(root, 'cfg', 'settings.json');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(real, link);
    writeFileAtomic(link, '{"a":1}\n');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, 'utf8')).toBe('{"a":1}\n');
  });

  it('writeFileAtomic keeps the existing file mode when none is given', () => {
    const root = tmpDir();
    const file = write(path.join(root, 'settings.local.json'), '{}\n');
    fs.chmodSync(file, 0o600);
    writeFileAtomic(file, '{"b":2}\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"b":2}\n');
  });
});
