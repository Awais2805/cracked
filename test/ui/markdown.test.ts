import { describe, expect, it } from 'vitest';
import stripAnsi from 'strip-ansi';
import stringWidth from 'string-width';
import { renderMarkdown, splitStable, unescapeHtml } from '../../src/ui/markdown.js';
import { renderDiff, looksLikeDiff, diffStats } from '../../src/ui/diff.js';

const md = (s: string, width = 60) => stripAnsi(renderMarkdown(s, { width }));

describe('renderMarkdown', () => {
  it('renders headings, emphasis and inline code as plain text content', () => {
    const out = md('# Title\n\nSome **bold**, *italic* and `code` here.');
    expect(out).toContain('Title');
    expect(out).toContain('Some bold, italic and  code  here.');
    expect(out).not.toContain('**');
    expect(out).not.toContain('`');
  });

  it('unescapes html entities from the lexer', () => {
    expect(md('a < b && c > "d" \'e\'')).toBe('a < b && c > "d" \'e\'');
    expect(unescapeHtml('&lt;x&gt; &amp;amp;')).toBe('<x> &amp;');
  });

  it('renders fenced code with a language label and keeps the code', () => {
    const out = md('```ts\nconst x: number = 1;\n```');
    const lines = out.split('\n');
    expect(lines[0]).toContain('ts');
    expect(out).toContain('const x: number = 1;');
    expect(lines[lines.length - 1]).toContain('╰');
  });

  it('handles an unterminated fence (streaming)', () => {
    const out = md('text\n\n```py\nprint(1)\nprint(');
    expect(out).toContain('print(1)');
    expect(out).toContain('print(');
  });

  it('renders nested and ordered lists', () => {
    const out = md('1. one\n2. two\n   - nested a\n   - nested b\n3. three');
    expect(out).toMatch(/1\. one/);
    expect(out).toMatch(/2\. two/);
    expect(out).toMatch(/^\s+◦ nested a$/m);
    expect(out).toMatch(/3\. three/);
  });

  it('respects ordered list start numbers', () => {
    expect(md('4. four\n5. five')).toMatch(/4\. four\n5\. five/);
  });

  it('renders task lists', () => {
    const out = md('- [x] done\n- [ ] todo');
    expect(out).toContain('☒ done');
    expect(out).toContain('☐ todo');
  });

  it('renders blockquotes with a rail', () => {
    expect(md('> quoted text')).toBe('▎ quoted text');
  });

  it('renders links with their url', () => {
    expect(md('[docs](https://x.dev/a)')).toBe('docs (https://x.dev/a)');
    expect(md('<https://x.dev>')).toBe('https://x.dev');
  });

  it('renders box-drawn tables that fit the width', () => {
    const src = '| name | value |\n|------|------:|\n| a | 1 |\n| longer name | 22 |';
    const out = md(src);
    const lines = out.split('\n');
    expect(lines[0]).toMatch(/^┌─+┬─+┐$/);
    expect(out).toContain('│ longer name │    22 │');
    const widths = new Set(lines.map((l) => stringWidth(l)));
    expect(widths.size).toBe(1);
  });

  it('shrinks and wraps wide tables to the width', () => {
    const long = 'word '.repeat(30).trim();
    const out = md(`| a | b |\n|---|---|\n| ${long} | ${long} |`, 50);
    for (const l of out.split('\n')) expect(stringWidth(l)).toBeLessThanOrEqual(50);
    expect(out.split('\n').length).toBeGreaterThan(5);
  });

  it('wraps paragraphs to the width, including wide characters', () => {
    const out = md('日本語のテキスト'.repeat(10), 20);
    for (const l of out.split('\n')) expect(stringWidth(l)).toBeLessThanOrEqual(20);
  });

  it('renders hr', () => {
    expect(md('---', 20)).toBe('─'.repeat(20));
  });

  it('never throws on odd input', () => {
    expect(() => renderMarkdown(undefined as unknown as string, { width: 40 })).not.toThrow();
    expect(() => renderMarkdown('<div>\n*unclosed **bold\n| a |\n|-', { width: 5 })).not.toThrow();
  });
});

describe('splitStable', () => {
  it('keeps everything in the tail when there is no complete block', () => {
    expect(splitStable('hello wor')).toEqual({ stable: '', tail: 'hello wor' });
  });

  it('splits at a blank line followed by an unindented line', () => {
    const r = splitStable('para one\n\npara two\nstill');
    expect(r.stable).toBe('para one');
    expect(r.tail).toBe('para two\nstill');
  });

  it('does not split inside a code fence', () => {
    const r = splitStable('```\na\n\nb\n```x');
    expect(r.stable).toBe('');
  });

  it('does not split before an indented continuation', () => {
    const r = splitStable('- item\n\n  continued\nmore');
    expect(r.stable).toBe('');
  });

  it('the stable part plus the tail covers the text', () => {
    const text = 'a\n\nb\n\n```\nc\n\nd\n```\n\ne\nf';
    const r = splitStable(text);
    expect(text.endsWith(r.tail)).toBe(true);
    expect(text.startsWith(r.stable)).toBe(true);
  });
});

describe('renderDiff', () => {
  const diff = '--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n keep\n-old\n+new\n tail';
  it('detects diffs', () => {
    expect(looksLikeDiff(diff)).toBe(true);
    expect(looksLikeDiff('just text')).toBe(false);
  });
  it('numbers lines and marks changes', () => {
    const out = renderDiff(diff, { width: 40 }).map((l) => stripAnsi(l).trimEnd());
    expect(out).toEqual(['1   keep', '2 - old', '2 + new', '3   tail']);
    expect(diffStats(diff)).toEqual({ added: 1, removed: 1 });
  });
  it('truncates long diffs', () => {
    const big = '@@ -1,100 +1,100 @@\n' + Array.from({ length: 100 }, (_, i) => `+line ${i}`).join('\n');
    const out = renderDiff(big, { width: 40, maxLines: 40 });
    expect(out.length).toBe(41);
    expect(stripAnsi(out[40]!)).toContain('+60 more lines');
  });
});
