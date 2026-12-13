import React, { useMemo, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import chalk from 'chalk';
import stringWidth from 'string-width';
import type { SlashCommand } from '../../types.js';
import { theme, G } from '../theme.js';
import { useKeyHandler } from '../hooks.js';
import { isKey, type KeyEvent } from '../keys.js';
import * as ed from '../editor.js';
import { wrap } from '../markdown.js';
import { fuzzyFilter, fuzzyScore, listFiles } from '../files.js';
import { truncateEnd } from '../format.js';

export type InputMode = 'prompt' | 'bash' | 'memory';

export function modeOf(text: string): InputMode {
  if (text.startsWith('!')) return 'bash';
  if (text.startsWith('#')) return 'memory';
  return 'prompt';
}

/** Box chars for the input: a heavy accent left rail, light elsewhere. */
const INPUT_BOX = {
  topLeft: '┌', top: '─', topRight: '┐', right: '│',
  bottomRight: '┘', bottom: '─', bottomLeft: '└', left: '┃',
};

interface Suggestion {
  kind: 'command' | 'file';
  value: string; // text inserted
  label: string;
  hint?: string;
  description?: string;
}

export interface PromptInputProps {
  buf: ed.Buf;
  setBuf(b: ed.Buf): void;
  width: number;
  running: boolean;
  cwd: string;
  commands: SlashCommand[];
  history: string[];
  placeholder?: string;
  /** large pastes, keyed by their placeholder token */
  pastes: Map<string, string>;
  onSubmit(text: string): void;
  onInterrupt(): void;
  onCtrlCEmpty(): void;
  onExit(): void;
  /** whether the shortcuts panel is open (`?` on an empty input toggles it) */
  showShortcuts?: boolean;
  onShortcutsChange?(show: boolean): void;
  /** Esc Esc on an empty input: open the rewind picker */
  onRewind?(): void;
  /** ← on an empty input: open the chat list (resume picker) */
  onChatList?(): void;
}

const PASTE_RE = /\[pasted \d+ lines? #\d+\]/g;

export function expandPastes(text: string, pastes: Map<string, string>): string {
  return text.replace(PASTE_RE, (m) => pastes.get(m) ?? m);
}

function slashQuery(text: string, cursor: number): string | null {
  if (!text.startsWith('/')) return null;
  const firstSpace = text.search(/\s/);
  if (firstSpace !== -1 && cursor > firstSpace) return null;
  if (firstSpace !== -1) return null; // already has args
  return text.slice(1);
}

function mentionQuery(text: string, cursor: number): { query: string; start: number } | null {
  const before = text.slice(0, cursor);
  const m = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  return { query: m[2]!, start: cursor - m[2]!.length - 1 };
}

export function PromptInput(p: PromptInputProps) {
  const t = theme();
  const { buf, setBuf } = p;
  const [sugIdx, setSugIdx] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const [escArmed, setEscArmed] = useState(false);
  const [, setFilesVersion] = useState(0);
  const escTimer = useRef<NodeJS.Timeout | null>(null);
  const histIdx = useRef(-1);
  const draft = useRef<string>('');
  const pasteSeq = useRef(0);

  const mode = modeOf(buf.text);

  // ───── suggestions ─────
  const suggestions: Suggestion[] = useMemo(() => {
    if (dismissedFor === buf.text) return [];
    const sq = slashQuery(buf.text, buf.cursor);
    if (sq !== null) {
      const cmds = p.commands.filter((c) => !c.hidden);
      const q = sq.toLowerCase();
      const scored = cmds
        .map((c) => {
          const names = [c.name, ...(c.aliases ?? [])];
          let s = -1;
          for (const n of names) {
            const ln = n.toLowerCase();
            if (ln === q) s = Math.max(s, 1000);
            else if (ln.startsWith(q)) s = Math.max(s, 500 - ln.length);
            else {
              const f = fuzzyScore(q, ln);
              if (f >= 0) s = Math.max(s, f);
            }
          }
          return { c, s };
        })
        .filter((x) => x.s >= 0)
        .sort((a, b) => b.s - a.s || a.c.name.localeCompare(b.c.name));
      return scored.map(({ c }) => ({
        kind: 'command' as const,
        value: '/' + c.name,
        label: '/' + c.name,
        hint: c.argumentHint,
        description: c.description,
      }));
    }
    const mq = mentionQuery(buf.text, buf.cursor);
    if (mq) {
      const files = listFiles(p.cwd, () => setFilesVersion((v) => v + 1));
      return fuzzyFilter(files, mq.query, (f) => f, 30).map((f) => ({ kind: 'file' as const, value: f, label: f }));
    }
    return [];
  }, [buf.text, buf.cursor, p.commands, p.cwd, dismissedFor, setFilesVersion]);
  // re-evaluate once the file index loads
  const sel = Math.min(sugIdx, Math.max(0, suggestions.length - 1));

  const update = (b: ed.Buf) => {
    if (b.text !== buf.text) {
      setSugIdx(0);
      histIdx.current = b.text === '' ? -1 : histIdx.current;
    }
    setBuf(b);
    if (b.text && p.showShortcuts) p.onShortcutsChange?.(false);
  };

  const applySuggestion = (s: Suggestion): ed.Buf => {
    if (s.kind === 'command') {
      const text = s.value + ' ';
      return { text, cursor: text.length };
    }
    const mq = mentionQuery(buf.text, buf.cursor);
    if (!mq) return buf;
    const ins = '@' + s.value + (s.value.endsWith('/') ? '' : ' ');
    const text = buf.text.slice(0, mq.start) + ins + buf.text.slice(buf.cursor);
    return { text, cursor: mq.start + ins.length };
  };

  const submit = () => {
    const raw = buf.text;
    if (!raw.trim()) return;
    const full = expandPastes(raw, p.pastes);
    histIdx.current = -1;
    draft.current = '';
    p.onSubmit(full);
  };

  const insertPaste = (raw: string) => {
    const text = raw.replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
    const lines = text.split('\n').length;
    if (lines > 3 || text.length > 800) {
      const token = `[pasted ${lines} line${lines === 1 ? '' : 's'} #${++pasteSeq.current}]`;
      p.pastes.set(token, text);
      update(ed.insert(buf, token));
    } else {
      update(ed.insert(buf, text));
    }
  };

  const historyMove = (dir: 1 | -1): boolean => {
    const h = p.history;
    if (!h.length) return false;
    let i = histIdx.current;
    if (dir === 1) {
      if (i >= h.length - 1) return true;
      if (i === -1) draft.current = buf.text;
      i++;
    } else {
      if (i === -1) return false;
      i--;
    }
    histIdx.current = i;
    const text = i === -1 ? draft.current : h[h.length - 1 - i]!;
    setDismissedFor(text); // don't pop the slash menu over a recalled command
    setBuf({ text, cursor: text.length });
    return true;
  };

  const handle = (k: KeyEvent): boolean => {
    const hasSug = suggestions.length > 0;
    // suggestion navigation
    if (hasSug) {
      if (k.name === 'up' || isKey(k, 'p', { ctrl: true })) {
        setSugIdx(sel <= 0 ? suggestions.length - 1 : sel - 1);
        return true;
      }
      if (k.name === 'down' || isKey(k, 'n', { ctrl: true })) {
        setSugIdx(sel >= suggestions.length - 1 ? 0 : sel + 1);
        return true;
      }
      if (k.name === 'tab' && !k.shift) {
        update(applySuggestion(suggestions[sel]!));
        return true;
      }
      if (k.name === 'escape') {
        setDismissedFor(buf.text);
        return true;
      }
      if (k.name === 'return' && !k.meta && !k.shift) {
        const s = suggestions[sel]!;
        if (s.kind === 'command') {
          const text = s.value;
          histIdx.current = -1;
          setBuf(ed.EMPTY);
          p.onSubmit(text);
        } else {
          update(applySuggestion(s));
        }
        return true;
      }
    }

    if (k.name === 'paste') {
      insertPaste(k.text ?? '');
      return true;
    }
    if (k.name === 'return') {
      if (k.meta || k.shift) {
        update(ed.insert(buf, '\n'));
        return true;
      }
      // trailing backslash + enter = newline
      if (buf.cursor > 0 && buf.text[buf.cursor - 1] === '\\') {
        const b = ed.backspace(buf);
        update(ed.insert(b, '\n'));
        return true;
      }
      submit();
      return true;
    }
    if (isKey(k, 'j', { ctrl: true })) {
      update(ed.insert(buf, '\n'));
      return true;
    }
    if (isKey(k, 'c', { ctrl: true })) {
      if (buf.text) {
        update(ed.EMPTY);
        histIdx.current = -1;
      } else p.onCtrlCEmpty();
      return true;
    }
    if (isKey(k, 'd', { ctrl: true })) {
      if (!buf.text) p.onExit();
      else update(ed.del(buf));
      return true;
    }
    if (k.name === 'escape') {
      if (p.running) {
        p.onInterrupt();
        return true;
      }
      if (p.showShortcuts) {
        p.onShortcutsChange?.(false);
        return true;
      }
      if (!buf.text && !p.onRewind) return true;
      if (escArmed) {
        if (escTimer.current) clearTimeout(escTimer.current);
        setEscArmed(false);
        // Esc Esc clears the input, or on an empty input goes back to an earlier prompt
        if (buf.text) update(ed.EMPTY);
        else p.onRewind?.();
      } else {
        setEscArmed(true);
        if (escTimer.current) clearTimeout(escTimer.current);
        escTimer.current = setTimeout(() => setEscArmed(false), 1200);
      }
      return true;
    }
    if (escArmed) setEscArmed(false);

    // ← on an empty, idle input goes back to the chat list
    if (k.name === 'left' && !k.meta && !k.ctrl && !buf.text && !p.running && p.onChatList) {
      p.onChatList();
      return true;
    }

    if (k.name === 'char' && k.text) {
      if (k.meta) {
        if (k.text === 'b') update(ed.wordLeft(buf));
        else if (k.text === 'f') update(ed.wordRight(buf));
        else if (k.text === 'd') {
          const e = ed.wordRightIndex(buf.text, buf.cursor);
          update({ text: buf.text.slice(0, buf.cursor) + buf.text.slice(e), cursor: buf.cursor });
        }
        return true;
      }
      // `?` on an empty input toggles the shortcuts panel instead of typing
      if (k.text === '?' && !buf.text) {
        p.onShortcutsChange?.(!p.showShortcuts);
        return true;
      }
      update(ed.insert(buf, k.text));
      return true;
    }
    if (k.name === 'backspace') {
      if (k.meta || k.ctrl) {
        update(ed.deleteWordBack(buf));
        return true;
      }
      // delete a whole paste placeholder at once
      const before = buf.text.slice(0, buf.cursor);
      const m = /\[pasted \d+ lines? #\d+\]$/.exec(before);
      if (m) {
        p.pastes.delete(m[0]);
        update({ text: before.slice(0, -m[0].length) + buf.text.slice(buf.cursor), cursor: buf.cursor - m[0].length });
        return true;
      }
      update(ed.backspace(buf));
      return true;
    }
    if (k.name === 'delete') {
      update(ed.del(buf));
      return true;
    }
    if (k.name === 'left' || isKey(k, 'b', { ctrl: true })) {
      update(k.meta || (k.ctrl && k.name === 'left') ? ed.wordLeft(buf) : ed.left(buf));
      return true;
    }
    if (k.name === 'right' || isKey(k, 'f', { ctrl: true })) {
      update(k.meta || (k.ctrl && k.name === 'right') ? ed.wordRight(buf) : ed.right(buf));
      return true;
    }
    if (k.name === 'home' || isKey(k, 'a', { ctrl: true })) {
      update(ed.home(buf));
      return true;
    }
    if (k.name === 'end' || isKey(k, 'e', { ctrl: true })) {
      update(ed.end(buf));
      return true;
    }
    if (isKey(k, 'w', { ctrl: true })) {
      update(ed.deleteWordBack(buf));
      return true;
    }
    if (isKey(k, 'u', { ctrl: true })) {
      update(ed.killLineBack(buf));
      return true;
    }
    if (isKey(k, 'k', { ctrl: true })) {
      update(ed.killLineForward(buf));
      return true;
    }
    if (k.name === 'up' || isKey(k, 'p', { ctrl: true })) {
      const b = k.name === 'up' ? ed.up(buf) : null;
      if (b) setBuf(b);
      else historyMove(1);
      return true;
    }
    if (k.name === 'down' || isKey(k, 'n', { ctrl: true })) {
      const b = k.name === 'down' ? ed.down(buf) : null;
      if (b) setBuf(b);
      else historyMove(-1);
      return true;
    }
    if (k.name === 'tab') return true; // swallow plain tab
    return false;
  };

  useKeyHandler(handle, 10);

  // ───── render ─────
  const boxW = Math.max(20, p.width);
  const textW = Math.max(8, boxW - 6);
  const borderColor = mode === 'bash' ? t.p.warn : mode === 'memory' ? t.p.violet : t.p.border;
  const railColor = mode === 'bash' ? t.p.warn : mode === 'memory' ? t.p.violet : t.p.accent;
  const promptGlyph = mode === 'bash' ? t.warn.bold('!') : mode === 'memory' ? t.violet.bold('#') : t.accent.bold(G.user);

  let body: string;
  if (!buf.text) {
    const ph = p.placeholder ?? 'ask cracked anything… (/ for commands)';
    body = chalk.inverse(' ') + t.faint(truncateEnd(ph, textW - 1));
  } else {
    const rows: string[] = [];
    let cursorRow = 0;
    const lines = buf.text.split('\n');
    let off = 0;
    lines.forEach((line, li) => {
      const start = off;
      const endOff = start + line.length;
      let rendered: string;
      if (buf.cursor >= start && buf.cursor <= endOff) {
        const c = buf.cursor - start;
        const cp = line.codePointAt(c);
        const ch = cp === undefined ? ' ' : String.fromCodePoint(cp);
        const after = line.slice(c + (cp === undefined ? 0 : ch.length));
        rendered = styleLine(line.slice(0, c)) + chalk.inverse(ch) + styleLine(after);
        const segs = wrap(rendered, textW);
        // find which visual segment holds the cursor
        const preW = stringWidth(line.slice(0, c));
        cursorRow = rows.length + Math.min(segs.length - 1, Math.floor(preW / textW));
        rows.push(...segs);
      } else {
        rows.push(...wrap(styleLine(line), textW));
      }
      off = endOff + 1;
      void li;
    });
    const maxRows = 12;
    let top = 0;
    if (rows.length > maxRows) top = Math.max(0, Math.min(cursorRow - Math.floor(maxRows / 2), rows.length - maxRows));
    const shown = rows.slice(top, top + maxRows);
    if (top > 0) shown[0] = t.faint(`↑ ${top} more`);
    if (top + maxRows < rows.length) shown[shown.length - 1] = t.faint(`↓ ${rows.length - top - maxRows} more`);
    body = shown.join('\n');
  }

  const bodyLines = body.split('\n');
  const prefixed = bodyLines.map((l, i) => (i === 0 ? promptGlyph + ' ' : '  ') + l).join('\n');

  return (
    <Box flexDirection="column">
      <Box
        borderStyle={INPUT_BOX}
        borderColor={borderColor}
        borderLeftColor={railColor}
        paddingX={1}
        width={boxW}
      >
        <Text>{prefixed}</Text>
      </Box>
      {suggestions.length > 0 ? <SuggestionList items={suggestions} sel={sel} width={boxW} /> : null}
      {escArmed ? <Text>{'  ' + t.faint(buf.text ? 'press esc again to clear' : 'press esc again to rewind')}</Text> : null}
    </Box>
  );
}

function styleLine(s: string): string {
  if (!s.includes('[pasted ')) return s;
  const t = theme();
  return s.replace(PASTE_RE, (m) => t.violet(m));
}

const SuggestionList = React.memo(function SuggestionList({ items, sel, width }: { items: Suggestion[]; sel: number; width: number }) {
  const t = theme();
  const max = 8;
  const top = Math.max(0, Math.min(sel - Math.floor(max / 2), items.length - max));
  const visible = items.slice(top, top + max);
  const nameW = Math.min(Math.max(...visible.map((s) => stringWidth(s.label + (s.hint ? ' ' + s.hint : '')))) + 2, Math.floor(width * 0.5));
  const lines = visible.map((s, i) => {
    const active = top + i === sel;
    const left = s.label + (s.hint ? ' ' + s.hint : '');
    const lt = truncateEnd(left, nameW - 1);
    const pad = ' '.repeat(Math.max(1, nameW - stringWidth(lt)));
    const name = active ? t.accent.bold(lt.slice(0, s.label.length)) + t.accent(lt.slice(s.label.length)) : t.text(lt.slice(0, s.label.length)) + t.faint(lt.slice(s.label.length));
    const desc = s.description ? truncateEnd(s.description, Math.max(0, width - nameW - 6)) : '';
    return (active ? t.accent(G.pointer) : ' ') + ' ' + name + pad + (active ? t.muted(desc) : t.faint(desc));
  });
  if (items.length > max) lines.push(t.faint(`  ${sel + 1}/${items.length} · tab to complete`));
  else lines.push(t.faint('  tab to complete · enter to ' + (items[0]?.kind === 'command' ? 'run' : 'insert')));
  return (
    <Box paddingX={1}>
      <Text>{lines.join('\n')}</Text>
    </Box>
  );
});
