import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';

// Terminals draw these symbols one cell wide, but the width libraries disagree about anything
// with the Unicode Emoji property: Ink's own string-width counts ‼ ◼ ▪ as two cells while the
// app's copy counts one, and ⚡ is two everywhere except Ink's paint grid. Each mismatch shifts
// box borders or wraps the footer, so the UI may only draw plain one-cell, non-emoji symbols.
const uiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/ui');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

describe('UI glyphs', () => {
  it('every non-ASCII symbol in src/ui is a one-cell, non-emoji glyph', () => {
    const wide: string[] = [];
    for (const file of sources(uiDir)) {
      // strip comments so prose in them does not count
      const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
      for (const ch of new Set(code.match(/[^\x00-\x7f]/gu) ?? [])) {
        if (stringWidth(ch) !== 1 || /\p{Emoji}/u.test(ch)) wide.push(`${path.relative(uiDir, file)}: ${ch} (U+${ch.codePointAt(0)!.toString(16)})`);
      }
    }
    expect(wide).toEqual([]);
  });
});
