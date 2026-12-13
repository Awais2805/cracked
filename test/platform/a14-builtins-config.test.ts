import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { builtinCommands } from '../../src/commands/builtins.js';
import type { CommandContext } from '../../src/types.js';
import { fakeConfig, tmpDir } from './helpers.js';

function makeCtx() {
  const home = tmpDir();
  const cwd = tmpDir();
  const config = fakeConfig({ homeDir: home, cwd });
  const ctx = {
    config,
    agent: { model: config.model, effort: 'high', setModel() {}, setEffort() {} },
    reloadSystemPrompt: async () => {},
  } as unknown as CommandContext;
  return { ctx, config };
}

const run = async (name: string, args: string, ctx: CommandContext) => {
  const cmd = builtinCommands().find((c) => c.name === name)!;
  return (await cmd.run(args, ctx)) as { type: string; text: string };
};

afterEach(() => {
  delete (Object.prototype as any).a14polluted;
});

describe('a14 /config set', () => {
  it('keeps the value verbatim, including runs of spaces', async () => {
    const { ctx, config } = makeCtx();
    await run('config', 'set statusLine.command printf "a  b"', ctx);
    expect((config.settings as any).statusLine.command).toBe('printf "a  b"');
    const saved = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'settings.json'), 'utf8'));
    expect(saved.statusLine.command).toBe('printf "a  b"');
  });

  it('keeps whitespace inside JSON string values', async () => {
    const { ctx, config } = makeCtx();
    await run('config', 'set env {"GREETING":"hi   there"}', ctx);
    expect((config.settings as any).env.GREETING).toBe('hi   there');
  });

  it('refuses keys that would pollute Object.prototype', async () => {
    const { ctx } = makeCtx();
    const r = await run('config', 'set __proto__.a14polluted true', ctx);
    expect(({} as any).a14polluted).toBeUndefined();
    expect(r.text).toMatch(/invalid/i);
    const r2 = await run('config', 'set constructor.prototype.a14polluted true', ctx);
    expect(({} as any).a14polluted).toBeUndefined();
    expect(r2.text).toMatch(/invalid/i);
  });
});
