import { describe, expect, it } from 'vitest';
import * as ed from '../../src/ui/editor.js';
import { KeyParser } from '../../src/ui/keys.js';
import { expandPastes } from '../../src/ui/components/PromptInput.js';
import { fuzzyFilter } from '../../src/ui/files.js';

const b = (text: string, cursor = text.length): ed.Buf => ({ text, cursor });

describe('editor', () => {
  it('inserts and deletes around the cursor', () => {
    expect(ed.insert(b('ac', 1), 'b')).toEqual(b('abc', 2));
    expect(ed.backspace(b('abc', 2))).toEqual(b('ac', 1));
    expect(ed.del(b('abc', 0))).toEqual(b('bc', 0));
  });
  it('handles surrogate pairs as one character', () => {
    expect(ed.backspace(b('a👍'))).toEqual(b('a'));
    expect(ed.left(b('a👍')).cursor).toBe(1);
  });
  it('jumps and deletes words', () => {
    expect(ed.wordLeft(b('foo bar baz')).cursor).toBe(8);
    expect(ed.wordRight(b('foo bar', 0)).cursor).toBe(3);
    expect(ed.deleteWordBack(b('git commit -m'))).toEqual(b('git commit -'));
    expect(ed.deleteWordBack(b('foo bar  '))).toEqual(b('foo '));
  });
  it('kills lines', () => {
    expect(ed.killLineBack(b('one\ntwo', 6))).toEqual(b('one\no', 4));
    expect(ed.killLineForward(b('one\ntwo', 1))).toEqual(b('o\ntwo', 1));
  });
  it('moves between lines and reports edges', () => {
    expect(ed.up(b('abc\nde', 6))).toEqual(b('abc\nde', 2));
    expect(ed.up(b('abc', 1))).toBeNull();
    expect(ed.down(b('abcdef\nxy', 5))).toEqual(b('abcdef\nxy', 9));
    expect(ed.down(b('abc\nxy', 5))).toBeNull();
  });
});

describe('KeyParser', () => {
  const p = () => new KeyParser();
  it('tells enter from ctrl+j, alt+enter and shift+enter', () => {
    expect(p().feed('\r')).toEqual([{ name: 'return' }]);
    expect(p().feed('\n')).toEqual([{ name: 'j', ctrl: true }]);
    expect(p().feed('\x1b\r')).toEqual([{ name: 'return', meta: true }]);
    expect(p().feed('\x1b[13;2u')[0]).toMatchObject({ name: 'return', shift: true });
  });
  it('parses arrows with modifiers and word keys', () => {
    expect(p().feed('\x1b[1;3D')[0]).toMatchObject({ name: 'left', meta: true });
    expect(p().feed('\x1bb')[0]).toMatchObject({ name: 'char', text: 'b', meta: true });
    expect(p().feed('\x1b\x7f')[0]).toMatchObject({ name: 'backspace', meta: true });
    expect(p().feed('\x1b[Z')[0]).toMatchObject({ name: 'tab', shift: true });
    expect(p().feed('\x17')[0]).toMatchObject({ name: 'w', ctrl: true });
  });
  it('assembles bracketed paste across chunks', () => {
    const k = p();
    expect(k.feed('\x1b[200~line1\n')).toEqual([]);
    expect(k.feed('line2\x1b[201~z')).toEqual([{ name: 'paste', text: 'line1\nline2' }, { name: 'char', text: 'z' }]);
  });
  it('treats an unbracketed multi-line chunk as a paste but not "abc\\r"', () => {
    expect(p().feed('a\nb\nc')[0]!.name).toBe('paste');
    expect(p().feed('abcd\r').map((x) => x.name)).toEqual(['char', 'return']);
  });
  it('treats a long line followed by one enter as typing, so it is sent', () => {
    // keystrokes coalesce into one chunk when typed fast, over ssh, or from tmux send-keys
    const line = 'please run the tests and tell me which ones fail, with the error messages';
    expect(p().feed(line + '\r')).toEqual([{ name: 'char', text: line }, { name: 'return' }]);
    expect(p().feed('x'.repeat(70) + '\ny\r')[0]!.name).toBe('paste');
  });
});

describe('prompt helpers', () => {
  it('expands paste placeholders on submit', () => {
    const m = new Map([['[pasted 5 lines #1]', 'a\nb\nc\nd\ne']]);
    expect(expandPastes('see [pasted 5 lines #1] ok', m)).toBe('see a\nb\nc\nd\ne ok');
  });
  it('fuzzy-ranks basename matches first', () => {
    const files = ['docs/zapp-notes.md', 'src/a/p/p.ts', 'src/ui/App.tsx'];
    expect(fuzzyFilter(files, 'app', (f) => f)[0]).toBe('src/ui/App.tsx');
  });
});
