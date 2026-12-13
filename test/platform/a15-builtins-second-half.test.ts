import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { builtinCommands } from '../../src/commands/builtins.js';
import { fakeConfig, tmpDir } from './helpers.js';

const cmd = (name: string) => builtinCommands().find((c) => c.name === name)!;

function ctxFor(cwd: string, homeDir: string): any {
  return {
    config: fakeConfig({ cwd, homeDir }),
    agent: { messages: [], sessionId: 's1', model: 'm' },
    reloadSystemPrompt: async () => {},
  };
}

describe('a15 /memory edit', () => {
  const saved = { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL, MARK: process.env.CRACKED_A15_MARK };
  afterEach(() => {
    for (const [k, v] of [['EDITOR', saved.EDITOR], ['VISUAL', saved.VISUAL], ['CRACKED_A15_MARK', saved.MARK]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('does not let shell syntax in the memory path run as a command', async () => {
    const base = tmpDir();
    const cwd = path.join(base, 'repo$(touch $CRACKED_A15_MARK)');
    fs.mkdirSync(cwd, { recursive: true });
    const marker = path.join(base, 'pwned');
    process.env.CRACKED_A15_MARK = marker;
    delete process.env.VISUAL;
    process.env.EDITOR = 'true';
    const res: any = await cmd('memory').run('edit', ctxFor(cwd, path.join(base, 'home')));
    expect(res.text).toMatch(/^Saved /);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('a15 /review', () => {
  it('does not pass an option-like target to git (git diff --output would write a file)', async () => {
    const repo = tmpDir();
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    git('-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'x');
    const out = path.join(repo, 'leak');
    const res: any = await cmd('review').run(`--output=${out}`, ctxFor(repo, tmpDir()));
    expect(fs.existsSync(`${out}...HEAD`)).toBe(false);
    expect(res.type).toBe('text');
  });
});
