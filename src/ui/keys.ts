/**
 * Raw terminal input → key events. We parse stdin chunks ourselves (instead of
 * Ink's useInput) so we can tell enter from ctrl+j / shift+enter / alt+enter,
 * get word-jump keys, and handle bracketed paste as a single event.
 */
export interface KeyEvent {
  /** 'char' for printable text, 'paste' for a paste, otherwise a key name */
  name: string;
  text?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

const CSI_TILDE: Record<string, string> = {
  '1': 'home', '2': 'insert', '3': 'delete', '4': 'end', '5': 'pageup', '6': 'pagedown', '7': 'home', '8': 'end',
};
const CSI_LETTER: Record<string, string> = {
  A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'tab',
};

function modsFrom(n: number | undefined): { shift: boolean; meta: boolean; ctrl: boolean } {
  const m = (n ?? 1) - 1;
  return { shift: !!(m & 1), meta: !!(m & 2) || !!(m & 8), ctrl: !!(m & 4) };
}

export class KeyParser {
  private pasteBuf: string | null = null;

  /** Parse one stdin chunk into key events. */
  feed(chunk: string): KeyEvent[] {
    const out: KeyEvent[] = [];
    let s = chunk;
    if (this.pasteBuf !== null) {
      const endIdx = s.indexOf(PASTE_END);
      if (endIdx === -1) {
        this.pasteBuf += s;
        return out;
      }
      out.push({ name: 'paste', text: this.pasteBuf + s.slice(0, endIdx) });
      this.pasteBuf = null;
      s = s.slice(endIdx + PASTE_END.length);
    }
    // Unbracketed paste heuristic: a chunk with a line break before its last character and no
    // escapes is a paste. One trailing enter after coalesced keystrokes (typed fast, over ssh,
    // or sent by tmux) is still typing, however long the line, so it submits.
    if (s.length > 3 && !s.includes('\x1b') && /[^\r\n]/.test(s) && /[\r\n]/.test(s.slice(0, -1))) {
      out.push({ name: 'paste', text: s });
      return out;
    }
    let i = 0;
    let textRun = '';
    const flushText = () => {
      if (textRun) {
        out.push({ name: 'char', text: textRun });
        textRun = '';
      }
    };
    while (i < s.length) {
      if (s.startsWith(PASTE_START, i)) {
        flushText();
        const rest = s.slice(i + PASTE_START.length);
        const e = rest.indexOf(PASTE_END);
        if (e === -1) {
          this.pasteBuf = rest;
          return out;
        }
        out.push({ name: 'paste', text: rest.slice(0, e) });
        i += PASTE_START.length + e + PASTE_END.length;
        continue;
      }
      const ch = s[i]!;
      const code = ch.charCodeAt(0);
      if (ch === '\x1b') {
        flushText();
        const [ev, len] = this.parseEscape(s, i);
        if (ev) out.push(ev);
        i += len;
        continue;
      }
      if (code < 0x20 || code === 0x7f) {
        flushText();
        out.push(controlKey(code));
        i++;
        continue;
      }
      const cp = s.codePointAt(i)!;
      const chs = String.fromCodePoint(cp);
      textRun += chs;
      i += chs.length;
    }
    flushText();
    return out;
  }

  private parseEscape(s: string, i: number): [KeyEvent | null, number] {
    const rest = s.slice(i + 1);
    if (rest.length === 0) return [{ name: 'escape' }, 1];
    // CSI
    if (rest[0] === '[') {
      const m = /^\[([0-9;:<>?]*)([A-Za-z~^$@])/.exec(rest);
      if (!m) return [{ name: 'escape' }, 1];
      const len = 1 + m[0].length;
      const params = m[1]!;
      const fin = m[2]!;
      const parts = params.split(';');
      if (params === '200' && fin === '~') return [null, len]; // stray (handled earlier)
      if (fin === 'I' || fin === 'O') return [null, len]; // focus events
      if (params.startsWith('<') || fin === 'M' || fin === 'm') return [null, len]; // mouse
      if (fin === '~') {
        // xterm modifyOtherKeys: ESC [ 27 ; mod ; code ~
        if (parts[0] === '27' && parts.length >= 3) {
          const mods = modsFrom(+parts[1]!);
          return [keyFromCode(+parts[2]!, mods), len];
        }
        const name = CSI_TILDE[parts[0]!];
        if (!name) return [null, len];
        return [{ name, ...modsFrom(parts[1] ? +parts[1] : 1) }, len];
      }
      if (fin === 'u') {
        // kitty / CSI u: ESC [ code ; mod u
        const mods = modsFrom(parts[1] ? +parts[1].split(':')[0]! : 1);
        return [keyFromCode(+parts[0]!.split(':')[0]!, mods), len];
      }
      if (fin === 'Z') return [{ name: 'tab', shift: true }, len];
      const name = CSI_LETTER[fin];
      if (!name) return [null, len];
      const mods = modsFrom(parts.length > 1 ? +parts[1]! : 1);
      return [{ name, ...mods }, len];
    }
    // SS3
    if (rest[0] === 'O' && rest.length >= 2) {
      const name = CSI_LETTER[rest[1]!];
      if (name) return [{ name }, 3];
      return [null, 3];
    }
    // ESC ESC [ D style (meta + arrow)
    if (rest[0] === '\x1b') {
      if (rest.length === 1) return [{ name: 'escape' }, 1];
      const [inner, len] = this.parseEscape(s, i + 1);
      if (inner) return [{ ...inner, meta: true }, len + 1];
      return [{ name: 'escape' }, 1];
    }
    // meta + key
    const c = rest[0]!;
    const code = c.charCodeAt(0);
    if (c === '\r') return [{ name: 'return', meta: true }, 2];
    if (c === '\x7f' || c === '\b') return [{ name: 'backspace', meta: true }, 2];
    if (code < 0x20) return [{ ...controlKey(code), meta: true }, 2];
    const cp = rest.codePointAt(0)!;
    const chs = String.fromCodePoint(cp);
    return [{ name: 'char', text: chs, meta: true }, 1 + chs.length];
  }
}

function keyFromCode(code: number, mods: { shift: boolean; meta: boolean; ctrl: boolean }): KeyEvent {
  if (code === 13) return { name: 'return', ...mods };
  if (code === 9) return { name: 'tab', ...mods };
  if (code === 27) return { name: 'escape', ...mods };
  if (code === 127 || code === 8) return { name: 'backspace', ...mods };
  const ch = String.fromCodePoint(code);
  if (mods.ctrl && /[a-z]/i.test(ch)) return { name: ch.toLowerCase(), ctrl: true, meta: mods.meta, shift: mods.shift };
  return { name: 'char', text: mods.shift ? ch.toUpperCase() : ch, meta: mods.meta };
}

function controlKey(code: number): KeyEvent {
  switch (code) {
    case 13:
      return { name: 'return' };
    case 10:
      return { name: 'j', ctrl: true }; // ctrl+j (newline)
    case 9:
      return { name: 'tab' };
    case 8:
    case 0x7f:
      return { name: 'backspace' };
    case 0:
      return { name: 'space', ctrl: true };
    default:
      if (code >= 1 && code <= 26) return { name: String.fromCharCode(96 + code), ctrl: true };
      return { name: 'unknown' };
  }
}

// ───────────── routing ─────────────

export type KeyHandler = (k: KeyEvent) => boolean | void;

/** Dispatches each key to registered handlers in priority order until one consumes it. */
export class KeyRouter {
  private handlers: Array<{ prio: number; fn: { current: KeyHandler }; seq: number }> = [];
  private seq = 0;

  add(prio: number, fn: { current: KeyHandler }): () => void {
    const h = { prio, fn, seq: this.seq++ };
    this.handlers.push(h);
    this.handlers.sort((a, b) => b.prio - a.prio || b.seq - a.seq);
    return () => {
      this.handlers = this.handlers.filter((x) => x !== h);
    };
  }

  dispatch(k: KeyEvent): void {
    for (const h of [...this.handlers]) {
      try {
        if (h.fn.current(k) === true) return;
      } catch {
        /* a broken handler must not kill input */
      }
    }
  }
}

export const isKey = (k: KeyEvent, name: string, mods: { ctrl?: boolean; meta?: boolean; shift?: boolean } = {}) =>
  k.name === name && !!k.ctrl === !!mods.ctrl && !!k.meta === !!mods.meta && (mods.shift === undefined || !!k.shift === mods.shift);
