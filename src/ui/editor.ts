/**
 * Pure text-buffer editing for the prompt input. A buffer is a string plus a
 * cursor offset (in UTF-16 code units, always kept on a code point boundary).
 */
export interface Buf {
  text: string;
  cursor: number;
}

export const EMPTY: Buf = { text: '', cursor: 0 };

function clamp(b: Buf): Buf {
  const c = Math.max(0, Math.min(b.text.length, b.cursor));
  return c === b.cursor ? b : { text: b.text, cursor: c };
}

/** previous code point boundary */
function prevCp(text: string, i: number): number {
  if (i <= 0) return 0;
  const c = text.charCodeAt(i - 1);
  if (c >= 0xdc00 && c <= 0xdfff && i >= 2) {
    const h = text.charCodeAt(i - 2);
    if (h >= 0xd800 && h <= 0xdbff) return i - 2;
  }
  return i - 1;
}
function nextCp(text: string, i: number): number {
  if (i >= text.length) return text.length;
  const c = text.charCodeAt(i);
  if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) return i + 2;
  return i + 1;
}

export function insert(b: Buf, s: string): Buf {
  return { text: b.text.slice(0, b.cursor) + s + b.text.slice(b.cursor), cursor: b.cursor + s.length };
}

export function backspace(b: Buf): Buf {
  if (b.cursor === 0) return b;
  const p = prevCp(b.text, b.cursor);
  return { text: b.text.slice(0, p) + b.text.slice(b.cursor), cursor: p };
}

export function del(b: Buf): Buf {
  if (b.cursor >= b.text.length) return b;
  const n = nextCp(b.text, b.cursor);
  return { text: b.text.slice(0, b.cursor) + b.text.slice(n), cursor: b.cursor };
}

export function left(b: Buf): Buf {
  return clamp({ text: b.text, cursor: prevCp(b.text, b.cursor) });
}
export function right(b: Buf): Buf {
  return clamp({ text: b.text, cursor: nextCp(b.text, b.cursor) });
}

export function lineStart(b: Buf): number {
  const i = b.text.lastIndexOf('\n', b.cursor - 1);
  return i + 1;
}
export function lineEnd(b: Buf): number {
  const i = b.text.indexOf('\n', b.cursor);
  return i === -1 ? b.text.length : i;
}

export function home(b: Buf): Buf {
  return { text: b.text, cursor: lineStart(b) };
}
export function end(b: Buf): Buf {
  return { text: b.text, cursor: lineEnd(b) };
}

const isWord = (ch: string | undefined) => !!ch && /[\p{L}\p{N}_]/u.test(ch);

export function wordLeftIndex(text: string, cursor: number): number {
  let i = cursor;
  while (i > 0 && !isWord(text[i - 1])) i--;
  while (i > 0 && isWord(text[i - 1])) i--;
  return i;
}
export function wordRightIndex(text: string, cursor: number): number {
  let i = cursor;
  while (i < text.length && !isWord(text[i])) i++;
  while (i < text.length && isWord(text[i])) i++;
  return i;
}

export function wordLeft(b: Buf): Buf {
  return { text: b.text, cursor: wordLeftIndex(b.text, b.cursor) };
}
export function wordRight(b: Buf): Buf {
  return { text: b.text, cursor: wordRightIndex(b.text, b.cursor) };
}

/** ctrl+w / alt+backspace: delete the word before the cursor (whitespace-delimited like a shell). */
export function deleteWordBack(b: Buf): Buf {
  if (b.cursor === 0) return b;
  let i = b.cursor;
  while (i > 0 && /\s/.test(b.text[i - 1]!)) i--;
  if (i === b.cursor || i > 0) {
    // delete a run of word chars, or a run of punctuation
    const w = isWord(b.text[i - 1]);
    while (i > 0 && !/\s/.test(b.text[i - 1]!) && isWord(b.text[i - 1]) === w) i--;
  }
  return { text: b.text.slice(0, i) + b.text.slice(b.cursor), cursor: i };
}

/** ctrl+u: kill to the start of the line (or the previous newline if already at line start). */
export function killLineBack(b: Buf): Buf {
  let s = lineStart(b);
  if (s === b.cursor && s > 0) s -= 1;
  return { text: b.text.slice(0, s) + b.text.slice(b.cursor), cursor: s };
}

/** ctrl+k: kill to the end of the line (or the newline if already at line end). */
export function killLineForward(b: Buf): Buf {
  let e = lineEnd(b);
  if (e === b.cursor && e < b.text.length) e += 1;
  return { text: b.text.slice(0, b.cursor) + b.text.slice(e), cursor: b.cursor };
}

/** move to the previous line keeping the column; null when already on the first line */
export function up(b: Buf): Buf | null {
  const s = lineStart(b);
  if (s === 0) return null;
  const col = b.cursor - s;
  const prevStart = b.text.lastIndexOf('\n', s - 2) + 1;
  const prevLen = s - 1 - prevStart;
  return { text: b.text, cursor: prevStart + Math.min(col, prevLen) };
}

/** move to the next line keeping the column; null when already on the last line */
export function down(b: Buf): Buf | null {
  const e = lineEnd(b);
  if (e >= b.text.length) return null;
  const col = b.cursor - lineStart(b);
  const nextStart = e + 1;
  const nextEndIdx = b.text.indexOf('\n', nextStart);
  const nextEnd = nextEndIdx === -1 ? b.text.length : nextEndIdx;
  return { text: b.text, cursor: Math.min(nextStart + col, nextEnd) };
}

export function setText(text: string): Buf {
  return { text, cursor: text.length };
}
