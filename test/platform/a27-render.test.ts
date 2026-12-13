import { describe, expect, it } from 'vitest';
import { renderTemplate, substituteArguments } from '../../src/extensions/render.js';
import { tmpDir } from './helpers.js';

describe('a27 command rendering', () => {
  it('does not substitute placeholders that arrive inside the arguments', () => {
    expect(substituteArguments('Say $ARGUMENTS', 'it costs $5 total')).toBe('Say it costs $5 total');
    expect(substituteArguments('first=$1 all=$ARGUMENTS', 'x $2')).toBe('first=x all=x $2');
    expect(substituteArguments('a=$1 b=$2', '$ARGUMENTS y')).toBe('a=$ARGUMENTS b=y');
  });

  it('gives !`cmd` an empty stdin so it does not wait for input until the timeout', async () => {
    const out = await renderTemplate('!`cat; echo done`', '', tmpDir());
    expect(out).toBe('done');
  }, 5000);
});
