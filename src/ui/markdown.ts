/**
 * A small terminal markdown renderer built on marked's lexer.
 * marked.lexer → tokens → chalk-styled, width-aware lines.
 * Never throws: any failure falls back to the plain (wrapped) source.
 */
import { marked, type Token, type Tokens } from 'marked';
import { highlight, supportsLanguage } from 'cli-highlight';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import chalk from 'chalk';
import { theme as currentTheme, type Theme } from './theme.js';

export interface MdOptions {
  width: number;
  theme?: Theme;
  /** skip syntax highlighting (cheaper; used for the streaming tail) */
  noHighlight?: boolean;
}

const BULLETS = ['•', '◦', '▪', '▫'];

export function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

export function wrap(text: string, width: number): string[] {
  const w = Math.max(1, width);
  return wrapAnsi(text, w, { hard: true, trim: false }).split('\n');
}

function wrapTrim(text: string, width: number): string[] {
  const w = Math.max(1, width);
  return wrapAnsi(text, w, { hard: true, trim: true }).split('\n');
}

class Renderer {
  constructor(private t: Theme, private noHighlight: boolean) {}

  // ───────────── inline ─────────────
  inline(tokens: Token[] | undefined): string {
    if (!tokens) return '';
    let out = '';
    for (const tok of tokens) out += this.inlineOne(tok);
    return out;
  }

  private inlineOne(tok: Token): string {
    const t = this.t;
    switch (tok.type) {
      case 'text': {
        const tt = tok as Tokens.Text;
        if (tt.tokens && tt.tokens.length) return this.inline(tt.tokens);
        return unescapeHtml(tt.text);
      }
      case 'escape':
        return unescapeHtml((tok as Tokens.Escape).text);
      case 'strong':
        return chalk.bold(this.inline((tok as Tokens.Strong).tokens));
      case 'em':
        return chalk.italic(this.inline((tok as Tokens.Em).tokens));
      case 'del':
        return chalk.strikethrough(this.inline((tok as Tokens.Del).tokens));
      case 'codespan':
        return t.code(' ' + unescapeHtml((tok as Tokens.Codespan).text) + ' ');
      case 'br':
        return '\n';
      case 'link': {
        const l = tok as Tokens.Link;
        const text = this.inline(l.tokens);
        const plain = unescapeHtml(l.text);
        if (!l.href || plain === l.href || plain === l.href.replace(/^mailto:/, '')) {
          return t.info.underline(text || l.href);
        }
        return t.info.underline(text) + t.faint(` (${l.href})`);
      }
      case 'image': {
        const im = tok as Tokens.Image;
        return t.violet(`[image: ${im.text || 'untitled'}]`) + t.faint(` (${im.href})`);
      }
      case 'html':
      case 'tag':
        return t.muted((tok as Tokens.HTML).text ?? (tok as any).raw ?? '');
      default: {
        const anyTok = tok as any;
        if (Array.isArray(anyTok.tokens)) return this.inline(anyTok.tokens);
        return typeof anyTok.text === 'string' ? unescapeHtml(anyTok.text) : anyTok.raw ?? '';
      }
    }
  }

  // ───────────── blocks ─────────────
  /** Render a token list to lines; blocks are separated by one blank line. */
  blocks(tokens: Token[], width: number): string[] {
    const out: string[] = [];
    for (const tok of tokens) {
      const lines = this.block(tok, width);
      if (lines === null) continue;
      if (out.length) out.push('');
      out.push(...lines);
    }
    return out;
  }

  private block(tok: Token, width: number): string[] | null {
    const t = this.t;
    switch (tok.type) {
      case 'space':
      case 'def':
        return null;
      case 'heading': {
        const h = tok as Tokens.Heading;
        const body = this.inline(h.tokens);
        let styled: string;
        if (h.depth === 1) styled = t.accent.bold(body);
        else if (h.depth === 2) styled = t.violet.bold(body);
        else if (h.depth === 3) styled = chalk.bold(body);
        else styled = chalk.bold.italic(body);
        return wrapTrim(styled, width);
      }
      case 'paragraph':
        return wrapTrim(this.inline((tok as Tokens.Paragraph).tokens), width);
      case 'text': {
        const tt = tok as Tokens.Text;
        const body = tt.tokens ? this.inline(tt.tokens) : unescapeHtml(tt.text);
        return wrapTrim(body, width);
      }
      case 'code':
        return this.code(tok as Tokens.Code, width);
      case 'hr':
        return [t.faint('─'.repeat(Math.max(3, Math.min(width, 60))))];
      case 'blockquote': {
        const bq = tok as Tokens.Blockquote;
        const inner = this.blocks(bq.tokens, Math.max(4, width - 2));
        return inner.map((l) => t.violet('▎') + ' ' + t.muted.italic(l));
      }
      case 'list':
        return this.list(tok as Tokens.List, width, 0);
      case 'table':
        return this.table(tok as Tokens.Table, width);
      case 'html':
        return wrap(t.muted((tok as Tokens.HTML).text.replace(/\n+$/, '')), width);
      default: {
        const anyTok = tok as any;
        if (Array.isArray(anyTok.tokens)) return wrapTrim(this.inline(anyTok.tokens), width);
        const raw = typeof anyTok.text === 'string' ? anyTok.text : anyTok.raw ?? '';
        return raw ? wrap(String(raw).replace(/\n+$/, ''), width) : null;
      }
    }
  }

  private code(c: Tokens.Code, width: number): string[] {
    const t = this.t;
    const lang = (c.lang || '').trim().split(/\s+/)[0] ?? '';
    let body = c.text.replace(/\n+$/, '');
    if (!this.noHighlight && lang && lang !== 'text' && lang !== 'plain') {
      try {
        if (supportsLanguage(lang)) body = highlight(body, { language: lang, ignoreIllegals: true });
      } catch {
        /* keep plain */
      }
    }
    const inner = Math.max(4, width - 2);
    const lines: string[] = [];
    lines.push(t.faint('╭─') + (lang ? ' ' + t.violet(lang) : ''));
    for (const line of body.split('\n')) {
      for (const seg of wrap(line, inner)) lines.push(t.faint('│') + ' ' + seg);
    }
    lines.push(t.faint('╰─'));
    return lines;
  }

  private list(l: Tokens.List, width: number, depth: number): string[] {
    const t = this.t;
    const out: string[] = [];
    const start = typeof l.start === 'number' ? l.start : 1;
    const labels = l.items.map((item, i) => {
      if (item.task) return item.checked ? t.ok('☒') : t.muted('☐');
      if (l.ordered) return t.accent(`${start + i}.`);
      return t.accent(BULLETS[depth % BULLETS.length]!);
    });
    const labelW = Math.max(...labels.map((s) => stringWidth(s)), 1);
    l.items.forEach((item, i) => {
      const label = labels[i]!;
      const indent = labelW + 1;
      const innerW = Math.max(4, width - indent);
      const lines: string[] = [];
      let prevWasBlock = false;
      for (const sub of item.tokens) {
        if (sub.type === 'list') {
          lines.push(...this.list(sub as Tokens.List, innerW, depth + 1));
          prevWasBlock = true;
          continue;
        }
        if (sub.type === 'space') continue;
        if (sub.type === 'checkbox') continue;
        const rendered = this.block(sub, innerW);
        if (!rendered) continue;
        if (lines.length && (l.loose || prevWasBlock) && sub.type !== 'text') lines.push('');
        lines.push(...rendered);
        prevWasBlock = sub.type !== 'text';
      }
      if (!lines.length) lines.push('');
      const pad = ' '.repeat(indent);
      out.push(label + ' '.repeat(indent - stringWidth(label)) + lines[0]);
      for (const ln of lines.slice(1)) out.push(ln ? pad + ln : '');
      if (l.loose && i < l.items.length - 1) out.push('');
    });
    return out;
  }

  private table(tb: Tokens.Table, width: number): string[] {
    const t = this.t;
    const ncol = tb.header.length;
    if (!ncol) return [];
    const head = tb.header.map((c) => chalk.bold(this.inline(c.tokens)));
    const rows = tb.rows.map((r) => r.map((c) => this.inline(c.tokens)));
    const natural = head.map((h, ci) =>
      Math.max(3, stringWidth(h), ...rows.map((r) => stringWidth(r[ci] ?? ''))),
    );
    const overhead = ncol * 3 + 1;
    const avail = Math.max(ncol * 3, width - overhead);
    const widths = [...natural];
    let total = widths.reduce((a, b) => a + b, 0);
    while (total > avail) {
      let wi = 0;
      for (let i = 1; i < ncol; i++) if (widths[i]! > widths[wi]!) wi = i;
      if (widths[wi]! <= 3) break;
      widths[wi]!--;
      total--;
    }
    const b = (s: string) => t.faint(s);
    const line = (l: string, m: string, r: string) =>
      b(l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r);
    const align = tb.align;
    const pad = (s: string, w: number, a: string | null | undefined) => {
      const gap = Math.max(0, w - stringWidth(s));
      if (a === 'right') return ' '.repeat(gap) + s;
      if (a === 'center') return ' '.repeat(Math.floor(gap / 2)) + s + ' '.repeat(gap - Math.floor(gap / 2));
      return s + ' '.repeat(gap);
    };
    const renderRow = (cells: string[]) => {
      const wrapped = widths.map((w, ci) => wrapTrim(cells[ci] ?? '', w));
      const h = Math.max(...wrapped.map((c) => c.length));
      const res: string[] = [];
      for (let li = 0; li < h; li++) {
        res.push(
          b('│') +
            widths.map((w, ci) => ' ' + pad(wrapped[ci]![li] ?? '', w, align[ci]) + ' ').join(b('│')) +
            b('│'),
        );
      }
      return res;
    };
    const out: string[] = [line('┌', '┬', '┐')];
    out.push(...renderRow(head));
    out.push(line('├', '┼', '┤'));
    rows.forEach((r, i) => {
      out.push(...renderRow(r));
      if (i < rows.length - 1 && rows.length <= 12 && r.some((c) => stringWidth(c) > 40)) out.push(line('├', '┼', '┤'));
    });
    out.push(line('└', '┴', '┘'));
    return out;
  }
}

/** Render markdown to a newline-joined ANSI string that fits in `width` columns. */
export function renderMarkdown(src: string, opts: MdOptions): string {
  const width = Math.max(10, Math.floor(opts.width || 80));
  const t = opts.theme ?? currentTheme();
  try {
    const tokens = marked.lexer(src ?? '', { gfm: true });
    const r = new Renderer(t, !!opts.noHighlight);
    return r.blocks(tokens, width).join('\n');
  } catch {
    try {
      return wrap(src ?? '', width).join('\n');
    } catch {
      return String(src ?? '');
    }
  }
}

/**
 * Split streaming markdown into a stable head (complete blocks that will not
 * change as more text arrives) and the still-growing tail. Splits only at a
 * blank line outside a code fence that is followed by an unindented line, so
 * re-parsing the tail alone gives the same result.
 */
export function splitStable(text: string): { stable: string; tail: string } {
  const lines = text.split('\n');
  let fence: string | null = null;
  let splitLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]!;
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(ln);
    if (m) {
      const marker = m[1]!;
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(ln)) fence = null;
      continue;
    }
    if (fence) continue;
    if (ln.trim() === '' && i + 1 < lines.length - 1) {
      // the line after must be complete (not the last, still-streaming line) and unindented
      const next = lines[i + 1]!;
      if (next.length > 0 && !/^\s/.test(next)) splitLine = i;
    }
  }
  if (splitLine <= 0) return { stable: '', tail: text };
  const stable = lines.slice(0, splitLine).join('\n').replace(/\s+$/, '');
  const tail = lines.slice(splitLine + 1).join('\n');
  if (!stable.trim()) return { stable: '', tail: text };
  return { stable, tail };
}
