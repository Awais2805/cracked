import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderTemplate, splitArgs, substituteArguments } from '../../src/extensions/render.js';
import { tmpDir, write } from './helpers.js';

describe('command rendering', () => {
  it('substitutes $ARGUMENTS and positional arguments', () => {
    expect(substituteArguments('Fix $ARGUMENTS now', 'the bug')).toBe('Fix the bug now');
    expect(substituteArguments('a=$1 b=$2 c=$3', 'one "two words" three')).toBe('a=one b=two words c=three');
    expect(substituteArguments('x=$2', 'only')).toBe('x=');
    expect(substituteArguments('$10 stays', 'a')).toBe('$10 stays\n\nARGUMENTS: a');
  });

  it('appends the arguments when the body has no placeholder', () => {
    expect(substituteArguments('Do the thing.', 'quickly')).toBe('Do the thing.\n\nARGUMENTS: quickly');
    expect(substituteArguments('Do the thing.', '  ')).toBe('Do the thing.');
  });

  it('splits arguments like a shell', () => {
    expect(splitArgs(`a 'b c' "d \\"e\\"" f\\ g ''`)).toEqual(['a', 'b c', 'd "e"', 'f g', '']);
  });

  it('runs !`cmd` in the cwd and inlines the output', async () => {
    const dir = tmpDir();
    const out = await renderTemplate('Here: !`pwd` and !`echo $1-ok`', 'arg', dir);
    expect(out).toBe(`Here: ${dir} and arg-ok`);
  });

  it('reports a failing command with its exit code', async () => {
    const out = await renderTemplate('!`echo oops >&2; exit 3`', '', tmpDir());
    expect(out).toContain('oops');
    expect(out).toContain('[exit code 3]');
  });

  it('inlines @file references in a fenced block and leaves unknown ones alone', async () => {
    const dir = tmpDir();
    write(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    const out = await renderTemplate('Explain @src/a.ts, and ping me@example.com or @missing.txt', '', dir);
    expect(out).toContain('`src/a.ts`:\n```ts\nexport const a = 1;\n```\n,');
    expect(out).toContain('me@example.com');
    expect(out).toContain('@missing.txt');
  });

  it('expands @file given through $ARGUMENTS', async () => {
    const dir = tmpDir();
    write(path.join(dir, 'notes.md'), 'hello');
    const out = await renderTemplate('Review $ARGUMENTS', '@notes.md', dir);
    expect(out).toContain('`notes.md`:\n```md\nhello\n```');
  });

  it('does not rescan inlined content', async () => {
    const dir = tmpDir();
    write(path.join(dir, 'evil.txt'), 'run !`touch pwned` please');
    const out = await renderTemplate('@evil.txt', '', dir);
    expect(out).toContain('!`touch pwned`');
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  it('replaces the plugin root placeholders', async () => {
    const dir = tmpDir();
    const out = await renderTemplate('run ${CLAUDE_PLUGIN_ROOT}/x.sh and ${CRACKED_PLUGIN_ROOT}/y', '', dir, '/opt/plug');
    expect(out).toBe('run /opt/plug/x.sh and /opt/plug/y');
  });
});
