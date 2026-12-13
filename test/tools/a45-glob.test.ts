import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPermissionManager } from '../../src/permissions/index.js';
import { globTool } from '../../src/tools/glob.js';
import { makeConfig, makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

function write(rel: string, content = 'x', mtimeSec?: number) {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  if (mtimeSec !== undefined) fs.utimesSync(f, mtimeSec, mtimeSec);
  return f;
}

describe('a45 Glob pattern semantics', () => {
  it('matches braces, dotfiles and ** across depths', async () => {
    const a = write('src/a.js');
    const b = write('src/sub/b.jsx');
    write('src/c.ts');
    const env = write('.env');
    const ctx = makeCtx(dir);
    const r = text((await globTool.call({ pattern: 'src/**/*.{js,jsx}' }, ctx)).content).split('\n').sort();
    expect(r).toEqual([a, b].sort());
    expect(text((await globTool.call({ pattern: '.env*' }, ctx)).content)).toBe(env);
  });

  it('resolves relative patterns that start with ../ against the search directory', async () => {
    const sib = write('sibling/x.ts');
    write('proj/y.ts');
    const ctx = makeCtx(path.join(dir, 'proj'));
    const r = await globTool.call({ pattern: '../sibling/*.ts' }, ctx);
    expect(text(r.content)).toBe(sib);
    const r2 = await globTool.call({ pattern: './../sibling/**/*.ts', path: '.' }, ctx);
    expect(text(r2.content)).toBe(sib);
  });

  it('treats the strings "undefined" and "null" for path as the cwd consistently in ruleContent', () => {
    expect(globTool.ruleContent?.({ pattern: '*.ts', path: 'undefined' })).toBeUndefined();
    expect(globTool.ruleContent?.({ pattern: '*.ts', path: 'null' })).toBeUndefined();
    expect(globTool.ruleContent?.({ pattern: '*.ts', path: 'src' })).toBe('src');
  });
});

describe('a45 Glob permission scope', () => {
  function setup(deny: string[]) {
    const config = makeConfig(dir, {}, { permissions: { deny } });
    const pm = createPermissionManager(config);
    const ctx = makeCtx(dir, {}, config);
    return { pm, ctx };
  }

  it('a Read deny rule on a directory also blocks an absolute Glob pattern into it', () => {
    write('secret/key.pem');
    const { pm, ctx } = setup([`Read(${path.join(dir, 'secret')}/**)`]);
    expect(pm.check(globTool, { pattern: path.join(dir, 'secret', '*.pem') }, ctx)).toBe('deny');
    expect(pm.check(globTool, { pattern: '**/*.ts' }, ctx)).toBe('allow');
  });

  it('a Read deny rule also blocks a relative ../ pattern that escapes into it', () => {
    const { pm } = setup([`Read(${path.join(dir, 'secret')}/**)`]);
    const config = makeConfig(dir, {}, { permissions: { deny: [`Read(${path.join(dir, 'secret')}/**)`] } });
    const ctx = makeCtx(path.join(dir, 'proj'), {}, config);
    expect(pm.check(globTool, { pattern: '../secret/*.pem' }, ctx)).toBe('deny');
  });
});
