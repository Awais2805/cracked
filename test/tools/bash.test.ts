import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bashTool } from '../../src/tools/bash.js';
import { bashOutputTool } from '../../src/tools/bashOutput.js';
import { killShellTool } from '../../src/tools/killShell.js';
import { isReadOnlyCommand, parseCommand, suggestBashRule } from '../../src/tools/bashParse.js';
import { killAllShells } from '../../src/tools/shells.js';
import { makeCtx, makeTempDir, removeDir, sleep, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));
afterAll(() => killAllShells());

describe('Bash', () => {
  it('runs a command and reports output and exit code', async () => {
    const ctx = makeCtx(dir);
    const r = await bashTool.call({ command: 'echo hello; echo oops >&2; exit 3' }, ctx);
    const t = text(r.content);
    expect(t).toContain('hello');
    expect(t).toContain('oops');
    expect(t).toContain('Exit code: 3');
    expect(r.isError).toBe(true);
    const ok = await bashTool.call({ command: 'true' }, ctx);
    expect(ok.isError).toBe(false);
  });

  it('keeps the working directory across calls', async () => {
    fs.mkdirSync(path.join(dir, 'sub dir'));
    const ctx = makeCtx(dir);
    await bashTool.call({ command: 'cd "sub dir"' }, ctx);
    expect(ctx.cwdNow()).toBe(path.join(dir, 'sub dir'));
    const r = await bashTool.call({ command: 'pwd' }, ctx);
    expect(text(r.content)).toContain(path.join(dir, 'sub dir'));
    // cd inside a subshell does not leak
    await bashTool.call({ command: '(cd /)' }, ctx);
    expect(ctx.cwdNow()).toBe(path.join(dir, 'sub dir'));
    // exit still records the directory
    await bashTool.call({ command: 'cd .. && exit 0' }, ctx);
    expect(ctx.cwdNow()).toBe(dir);
  });

  it('kills commands that exceed the timeout', async () => {
    const ctx = makeCtx(dir);
    const start = Date.now();
    const r = await bashTool.call({ command: 'echo started; sleep 10; echo never', timeout: 400 }, ctx);
    expect(Date.now() - start).toBeLessThan(5000);
    const t = text(r.content);
    expect(t).toContain('started');
    expect(t).not.toContain('never');
    expect(t).toMatch(/timed out after 400 ms/);
    expect(r.isError).toBe(true);
  });

  it('aborts via the signal and kills the process group', async () => {
    const ac = new AbortController();
    const ctx = makeCtx(dir, { signal: ac.signal });
    const p = bashTool.call({ command: 'sleep 10 & sleep 10; wait' }, ctx);
    setTimeout(() => ac.abort(), 200);
    const r = await p;
    expect(text(r.content)).toMatch(/interrupted/);
  });

  it('truncates long output keeping head and tail', async () => {
    const ctx = makeCtx(dir);
    const r = await bashTool.call({ command: 'echo FIRSTLINE; seq 1 20000; echo LASTLINE' }, ctx);
    const t = text(r.content);
    expect(t).toContain('FIRSTLINE');
    expect(t).toContain('LASTLINE');
    expect(t).toMatch(/characters of output omitted/);
    expect(t.length).toBeLessThan(31_000);
  });

  it('streams progress lines', async () => {
    const ctx = makeCtx(dir);
    await bashTool.call({ command: 'echo one; sleep 0.3; echo two; sleep 0.3' }, ctx);
    expect(ctx.progress.length).toBeGreaterThan(0);
    expect(ctx.progress).toContain('one');
  });

  it('runs commands in the background and reads incremental output', async () => {
    const ctx = makeCtx(dir);
    const r = await bashTool.call({ command: 'echo first; sleep 0.4; echo second', run_in_background: true }, ctx);
    const id = /with id (\S+)\./.exec(text(r.content))![1]!;
    await sleep(200);
    const o1 = text((await bashOutputTool.call({ bash_id: id }, ctx)).content);
    expect(o1).toContain('<status>running</status>');
    expect(o1).toContain('first');
    await sleep(600);
    const o2 = text((await bashOutputTool.call({ bash_id: id }, ctx)).content);
    expect(o2).toContain('<status>completed</status>');
    expect(o2).toContain('<exit_code>0</exit_code>');
    expect(o2).toContain('second');
    expect(o2).not.toContain('first');
  });

  it('kills background shells and filters output', async () => {
    const ctx = makeCtx(dir);
    const r = await bashTool.call({ command: 'for i in 1 2 3; do echo "tick $i"; echo noise; done; sleep 30', run_in_background: true }, ctx);
    const id = /with id (\S+)\./.exec(text(r.content))![1]!;
    await sleep(200);
    const out = text((await bashOutputTool.call({ bash_id: id, filter: '^tick' }, ctx)).content);
    expect(out).toContain('tick 3');
    expect(out).not.toContain('noise');
    const k = await killShellTool.call({ shell_id: id }, ctx);
    expect(text(k.content)).toMatch(/killed/);
    await sleep(200);
    const after = text((await bashOutputTool.call({ bash_id: id }, ctx)).content);
    expect(after).toContain('<status>killed</status>');
    const unknown = await bashOutputTool.call({ bash_id: 'bash_999' }, ctx);
    expect(unknown.isError).toBe(true);
  });

  it('renders calls and permission requests', () => {
    expect(bashTool.renderCall({ command: 'npm test' })).toBe('Bash(npm test)');
    const req = bashTool.permissionRequest!({ command: 'git push origin main' }, makeCtx(dir)) as any;
    expect(req.suggestedRule).toBe('Bash(git push:*)');
    expect(bashTool.ruleContent!({ command: 'ls -la' })).toBe('ls -la');
  });
});

describe('bash command analysis', () => {
  it('detects read-only commands conservatively', () => {
    for (const c of ['ls -la', 'git status', 'git log --oneline | head -5', 'cat a.txt && wc -l b.txt', 'find . -name "*.ts"', 'grep -rn foo src 2>/dev/null', 'cd src && ls', 'git branch', 'echo hi 2>&1']) {
      expect(isReadOnlyCommand(c), c).toBe(true);
    }
    for (const c of ['rm -rf x', 'echo hi > f', 'echo hi >> f', 'ls; rm x', 'cat $(echo x)', 'cat `x`', 'find . -delete', 'find . -exec rm {} \\;', 'git push', 'git branch -D x', 'FOO=1 ls', 'npm test', 'ls | sh', 'tail -f log', 'sort -o out in']) {
      expect(isReadOnlyCommand(c), c).toBe(false);
    }
  });

  it('splits compound commands outside quotes', () => {
    const p = parseCommand(`echo "a && b" && ls | wc -l; git status || echo 'x;y'`);
    expect(p.segments.map((s) => s.text)).toEqual(['echo "a && b"', 'ls', 'wc -l', 'git status', "echo 'x;y'"]);
    expect(parseCommand('ls 2>&1 | cat').segments.map((s) => s.text)).toEqual(['ls 2>&1', 'cat']);
  });

  it('suggests prefix rules', () => {
    expect(suggestBashRule('npm test -- --watch=false')).toBe('Bash(npm test:*)');
    expect(suggestBashRule('npm run build')).toBe('Bash(npm run build:*)');
    expect(suggestBashRule('cd src && make -j4')).toBe('Bash(make:*)');
    expect(suggestBashRule('pytest -q tests')).toBe('Bash(pytest:*)');
    expect(suggestBashRule('rm -rf build')).toBe('Bash(rm:*)');
  });
});
