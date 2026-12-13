import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { substituteArguments } from '../../src/extensions/render.js';
import { allCommands, findCommand, parseSlash, reviewPrompt } from '../../src/commands/index.js';
import type { CommandDef, ExtensionRegistry } from '../../src/types.js';
import { tmpDir, write } from './helpers.js';

function def(name: string, file = `/x/${name}.md`): CommandDef {
  return { name, description: 'd', path: file, source: 'project', render: async (a) => `body ${a}` };
}

function registry(commands: CommandDef[]): ExtensionRegistry {
  return { skills: [], agents: [], commands, plugins: [], outputStyles: [], warnings: [], reload: async () => {} };
}

describe('a17 argument substitution', () => {
  it('does not rescan the $ARGUMENTS text for positional placeholders', () => {
    expect(substituteArguments('Q: $ARGUMENTS', 'price is $1 each')).toBe('Q: price is $1 each');
  });

  it('does not rescan positional values for $ARGUMENTS', () => {
    expect(substituteArguments('first=$1 all=$ARGUMENTS', '$ARGUMENTS x')).toBe('first=$ARGUMENTS all=$ARGUMENTS x');
  });
});

describe('a17 command lookup', () => {
  it('a custom command cannot shadow a builtin name or alias, and a warning is recorded', () => {
    const ext = registry([def('help'), def('quit'), def('mine')]);
    const cmds = allCommands(ext);
    expect(findCommand(cmds, 'help')!.description).not.toContain('(project)');
    expect(findCommand(cmds, '/quit')!.name).toBe('exit');
    expect(findCommand(cmds, 'mine')!.description).toContain('(project)');
    expect(ext.warnings!.filter((w) => w.includes('builtin')).length).toBe(2);
  });

  it('parses slash input', () => {
    expect(parseSlash('/git:sync  a "b c"\nmore')).toEqual({ name: 'git:sync', args: 'a "b c"\nmore' });
    expect(parseSlash('/usr/bin/env is broken')).toBeUndefined();
    expect(parseSlash('hello /help')).toBeUndefined();
  });
});

describe('a17 review prompt', () => {
  it('does not pass an option-like target to git (no --output file write)', () => {
    const dir = tmpDir();
    execFileSync('git', ['init', '-q'], { cwd: dir });
    write(path.join(dir, 'a.txt'), 'a\n');
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: dir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x'], { cwd: dir });
    const target = path.join(dir, 'pwned');
    reviewPrompt(dir, `--output=${target}`);
    expect(fs.existsSync(`${target}...HEAD`) || fs.existsSync(target)).toBe(false);
  });
});
