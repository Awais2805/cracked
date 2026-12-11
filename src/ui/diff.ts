/** Coloured unified-diff rendering with a line-number gutter. */
import stringWidth from 'string-width';
import { theme as currentTheme, type Theme } from './theme.js';
import { wrap } from './markdown.js';

export function looksLikeDiff(s: string | undefined): boolean {
  if (!s) return false;
  return /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/m.test(s) || (/^--- /m.test(s) && /^\+\+\+ /m.test(s));
}

export interface DiffOptions {
  width: number;
  maxLines?: number;
  theme?: Theme;
}

export function diffStats(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) added++;
    else if (l.startsWith('-')) removed++;
  }
  return { added, removed };
}

/** Render a unified diff as coloured lines; truncated to maxLines with a "+N more" footer. */
export function renderDiff(diff: string, opts: DiffOptions): string[] {
  const t = opts.theme ?? currentTheme();
  const width = Math.max(20, opts.width);
  const raw = diff.replace(/\n$/, '').split('\n');
  let oldNo = 0;
  let newNo = 0;
  // gutter width from the largest line number mentioned in hunk headers
  let maxNo = 1;
  for (const l of raw) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (m) maxNo = Math.max(maxNo, +m[1]! + +(m[2] ?? 1), +m[3]! + +(m[4] ?? 1));
  }
  const gw = String(maxNo).length;
  const bodyW = Math.max(8, width - gw - 3);
  const out: string[] = [];
  let firstHunk = true;
  for (const l of raw) {
    if (l.startsWith('---') || l.startsWith('+++') || l.startsWith('diff ') || l.startsWith('index ')) continue;
    if (l.startsWith('\\')) continue; // "\ No newline at end of file"
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(l);
    if (m) {
      oldNo = +m[1]!;
      newNo = +m[2]!;
      if (!firstHunk) out.push(t.faint(' '.repeat(gw) + ' ⋮'));
      firstHunk = false;
      continue;
    }
    const sign = l[0] ?? ' ';
    const body = l.slice(1).replace(/\t/g, '  ');
    let no: number;
    let paint: (s: string) => string;
    if (sign === '+') {
      no = newNo++;
      paint = (s) => t.addLine(s);
    } else if (sign === '-') {
      no = oldNo++;
      paint = (s) => t.delLine(s);
    } else {
      no = newNo++;
      oldNo++;
      paint = (s) => t.muted(s);
    }
    const segs = wrap(body, bodyW);
    segs.forEach((seg, i) => {
      const gutter = i === 0 ? String(no).padStart(gw) : ' '.repeat(gw);
      const mark = i === 0 ? (sign === '+' ? '+' : sign === '-' ? '-' : ' ') : ' ';
      const fill = ' '.repeat(Math.max(0, bodyW - stringWidth(seg)));
      const content = sign === ' ' ? paint(mark + ' ' + seg) : paint(mark + ' ' + seg + fill);
      out.push(t.faint(gutter) + ' ' + content);
    });
  }
  const max = opts.maxLines ?? 40;
  if (max > 0 && out.length > max) {
    const more = out.length - max;
    return [...out.slice(0, max), t.faint(`${' '.repeat(gw)} … +${more} more line${more === 1 ? '' : 's'} (ctrl+o to expand)`)];
  }
  return out;
}
