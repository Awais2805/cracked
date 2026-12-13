import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPromptHistory } from '../../src/session/history.js';
import { tmpDir } from './helpers.js';

describe('a33 prompt history', () => {
  it('keeps a multiline entry intact', () => {
    const state = tmpDir();
    const h = createPromptHistory(state, '/p');
    h.append('line one\n  line two\n\nline four');
    expect(createPromptHistory(state, '/p').load()).toEqual(['line one\n  line two\n\nline four']);
  });

  it('does not lose the next entry after a torn last line (crash mid-write)', () => {
    const state = tmpDir();
    const h = createPromptHistory(state, '/p');
    h.append('first');
    fs.appendFileSync(path.join(state, 'history.jsonl'), '{"display":"torn","proj');
    h.append('second');
    expect(h.load()).toEqual(['first', 'second']);
  });

  it('skips garbage, non-object and wrong-typed lines', () => {
    const state = tmpDir();
    const file = path.join(state, 'history.jsonl');
    fs.writeFileSync(file, 'null\n42\n"str"\n{"display":5,"project":"/p"}\n\u0000\u0000\nnot json\n');
    const h = createPromptHistory(state, '/p');
    h.append('ok');
    expect(h.load()).toEqual(['ok']);
  });

  it('interleaved writers from two sessions of the same project all land', () => {
    const state = tmpDir();
    const s1 = createPromptHistory(state, '/p');
    const s2 = createPromptHistory(state, '/p');
    for (let i = 0; i < 10; i++) {
      s1.append(`s1-${i}`);
      s2.append(`s2-${i}`);
    }
    const loaded = createPromptHistory(state, '/p').load();
    expect(loaded).toHaveLength(20);
    expect(loaded[0]).toBe('s1-0');
    expect(loaded[19]).toBe('s2-9');
  });

  it("still finds this project's prompts when other projects wrote over 2 MB after them", () => {
    const state = tmpDir();
    const a = createPromptHistory(state, '/proj/a');
    a.append('old a prompt');
    const file = path.join(state, 'history.jsonl');
    const line = JSON.stringify({ display: 'x'.repeat(1000), project: '/proj/b', ts: 1 }) + '\n';
    fs.appendFileSync(file, line.repeat(2200)); // ~2.2 MB of another project's history
    expect(a.load()).toEqual(['old a prompt']);
  });

  it('returns the newest 200 even when they span more than the first tail chunk', () => {
    const state = tmpDir();
    const a = createPromptHistory(state, '/proj/a');
    const file = path.join(state, 'history.jsonl');
    const big = 'y'.repeat(9000);
    let text = '';
    for (let i = 0; i < 250; i++) text += JSON.stringify({ display: `${i} ${big}`, project: '/proj/a', ts: i }) + '\n';
    fs.writeFileSync(file, text); // ~2.25 MB, all this project's
    const loaded = a.load();
    expect(loaded).toHaveLength(200);
    expect(loaded[0]!.startsWith('50 ')).toBe(true);
    expect(loaded[199]!.startsWith('249 ')).toBe(true);
  });

  it('truncating a long entry never leaves a lone surrogate half', () => {
    const state = tmpDir();
    const h = createPromptHistory(state, '/p');
    h.append('a'.repeat(9999) + '\u{1F600}tail');
    const [entry] = h.load();
    expect(entry!.length).toBeLessThanOrEqual(10_000);
    expect(entry).toBe('a'.repeat(9999));
    expect(/[\uD800-\uDFFF]/.test(entry!)).toBe(false);
  });

  it('reads multibyte entries and collapses repeats across chunk boundaries', () => {
    const state = tmpDir();
    const file = path.join(state, 'history.jsonl');
    let text = '';
    for (let i = 0; i < 150; i++) {
      const display = `${i} ` + '\u00e9\u{1F600}'.repeat(3001); // ~18 KB UTF-8 per line, ~2.7 MB total
      text += JSON.stringify({ display, project: '/p', ts: i }) + '\n';
      text += JSON.stringify({ display, project: '/p', ts: i }) + '\n'; // immediate repeat
    }
    fs.writeFileSync(file, text);
    const loaded = createPromptHistory(state, '/p').load();
    expect(loaded).toHaveLength(150);
    loaded.forEach((e, i) => expect(e).toBe(`${i} ` + '\u00e9\u{1F600}'.repeat(3001)));
  });
});
