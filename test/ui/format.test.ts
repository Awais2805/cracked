import { describe, expect, it } from 'vitest';
import stripAnsi from 'strip-ansi';
import {
  truncateEnd,
  formatDuration,
  formatTokens,
  formatCost,
  relativeTime,
  plural,
  firstLine,
} from '../../src/ui/format.js';

// a lone (unpaired) surrogate = a broken glyph in the terminal
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('truncateEnd', () => {
  it('keeps short strings and cuts long ones with an ellipsis', () => {
    expect(truncateEnd('plain text here', 6)).toBe('plain…');
    expect(truncateEnd('short', 10)).toBe('short');
    expect(truncateEnd('exactly', 7)).toBe('exactly');
  });

  it('does not count colour codes and keeps them when cutting', () => {
    const coloured = '\x1b[32m●\x1b[39m green · \x1b[33mread-only\x1b[39m  Looks around';
    expect(truncateEnd(coloured, 60)).toBe(coloured);
    expect(stripAnsi(truncateEnd(coloured, 12))).toBe('● green · r…');
  });

  it('never splits a surrogate pair (emoji stay whole)', () => {
    for (const max of [0, 1, 2, 3, 4, 5]) {
      const out = truncateEnd('😀😀😀😀', max);
      expect(LONE_SURROGATE.test(out), `max=${max} → ${JSON.stringify(out)}`).toBe(false);
    }
    expect(truncateEnd('😀😀😀😀', 2)).toBe('😀…');
    // an emoji inside an ANSI-coloured string also stays whole
    const c = '\x1b[32m😀😀😀\x1b[39m';
    expect(LONE_SURROGATE.test(truncateEnd(c, 2))).toBe(false);
  });

  it('counts astral characters as one each', () => {
    expect(truncateEnd('你好世界朋友', 3)).toBe('你好…');
    expect(truncateEnd('你好', 5)).toBe('你好');
  });
});

describe('formatDuration', () => {
  it('is robust to NaN, Infinity and negatives', () => {
    expect(formatDuration(NaN)).toBe('0ms');
    expect(formatDuration(Infinity)).toBe('0ms');
    expect(formatDuration(-5)).toBe('0ms');
  });
  it('formats across the unit boundaries', () => {
    expect(formatDuration(500)).toBe('500ms');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(42_000)).toBe('42s');
    expect(formatDuration(90_000)).toBe('1m 30s');
    expect(formatDuration(3_900_000)).toBe('1h 5m');
  });
});

describe('formatTokens', () => {
  it('formats and is robust to bad input', () => {
    expect(formatTokens(NaN)).toBe('0');
    expect(formatTokens(-10)).toBe('0');
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(12_000)).toBe('12k');
    expect(formatTokens(2_500_000)).toBe('2.5M');
  });
});

describe('formatCost', () => {
  it('formats and clamps non-positive to $0.00', () => {
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(-1)).toBe('$0.00');
    expect(formatCost(NaN)).toBe('$0.00');
    expect(formatCost(0.0005)).toBe('$0.0005');
    expect(formatCost(1.2)).toBe('$1.20');
  });
});

describe('relativeTime / plural / firstLine', () => {
  it('returns empty for an unparseable date and handles recent times', () => {
    expect(relativeTime('not a date')).toBe('');
    const now = Date.parse('2024-01-01T00:00:00Z');
    expect(relativeTime('2024-01-01T00:00:00Z', now)).toBe('just now');
    expect(relativeTime('2023-12-31T23:55:00Z', now)).toBe('5m ago');
  });
  it('pluralises and takes the first line', () => {
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(3, 'file')).toBe('3 files');
    expect(firstLine('one\ntwo')).toBe('one');
    expect(firstLine('solo')).toBe('solo');
  });
});
