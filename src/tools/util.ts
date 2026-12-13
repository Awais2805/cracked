/**
 * Shared helpers for the builtin tools: path handling, display formatting,
 * output truncation, diffs and small fs utilities.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { structuredPatch } from 'diff';
import type { ToolContext, ToolResult } from '../types.js';

// ───────────────────────────── display cwd ─────────────────────────────

/**
 * renderCall() receives no context, so tools remember the project root they last saw
 * here and show paths relative to it.
 */
let displayCwd = process.cwd();

export function setDisplayCwd(dir: string): void {
  if (dir) displayCwd = dir;
}

export function getDisplayCwd(): string {
  return displayCwd;
}

/** Note the project root from a context so renderCall shows relative paths. */
export function noteContext(ctx: ToolContext): void {
  if (ctx?.config?.cwd) displayCwd = ctx.config.cwd;
}

// ───────────────────────────── paths ─────────────────────────────

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Resolve a user/model supplied path against the current working directory. */
export function resolvePath(p: string, cwd: string): string {
  const expanded = expandHome(String(p ?? '').trim());
  return path.resolve(cwd, expanded);
}

/** Path relative to `base` when it lives inside it, otherwise the absolute path. */
export function relativeForDisplay(abs: string, base: string = displayCwd): string {
  if (!abs) return abs;
  const absolute = path.isAbsolute(abs) ? abs : path.resolve(base, abs);
  const rel = path.relative(base, absolute);
  if (rel === '') return '.';
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  const home = os.homedir();
  if (absolute === home) return '~';
  if (absolute.startsWith(home + path.sep)) return '~' + absolute.slice(home.length);
  return absolute;
}

/** Display form of a raw input path (resolves it against the display cwd first). */
export function displayPath(p: string | undefined): string {
  if (!p) return '';
  return relativeForDisplay(path.resolve(displayCwd, expandHome(p)));
}

export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

// ───────────────────────────── text ─────────────────────────────

export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const keep = Math.max(0, max - 120);
  const head = text.slice(0, Math.ceil(keep / 2));
  const tail = text.slice(text.length - Math.floor(keep / 2));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n\n... [${omitted} characters omitted] ...\n\n${tail}`;
}

export function truncateEnd(text: string, max: number, note = 'truncated'): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n... [${note}: ${text.length - max} more characters]`;
}

export function oneLine(text: string, max = 80): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

export function countLines(text: string): number {
  if (!text) return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

export function plural(n: number, word: string, pluralWord = word + 's'): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}

/** Remove ANSI escape sequences (colours, cursor movement). */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g, '');
}

/** cat -n style rendering: right-aligned line number, a tab, then the line. */
export function numberLines(lines: string[], startLine: number, maxLineLength = 2000): string {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.length > maxLineLength) {
      // Do not split a surrogate pair (a lone surrogate is invalid UTF-16 / JSON for the API).
      const cut = /[\ud800-\udbff]/.test(line[maxLineLength - 1]!) ? maxLineLength - 1 : maxLineLength;
      line = line.slice(0, cut) + '… [line truncated]';
    }
    out.push(`${String(startLine + i).padStart(6)}\t${line}`);
  }
  return out.join('\n');
}

// ───────────────────────────── binary / files ─────────────────────────────

export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  if (n === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i]!;
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) suspicious++;
  }
  return suspicious / n > 0.3;
}

/**
 * Write a text file, creating parent directories. Writes in place (not temp+rename) so that
 * symlinks, hard links, ownership and permissions of an existing file are preserved.
 */
export function writeFileSafe(abs: string, content: string): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

// ───────────────────────────── diffs ─────────────────────────────

/** A unified diff with `--- a/x` / `+++ b/x` headers, or '' when nothing changed. */
export function unifiedDiff(displayName: string, before: string, after: string, context = 3): string {
  if (before === after) return '';
  const patch = structuredPatch(displayName, displayName, before, after, '', '', { context });
  if (!patch || patch.hunks.length === 0) return '';
  const lines: string[] = [`--- a/${displayName}`, `+++ b/${displayName}`];
  for (const h of patch.hunks) {
    lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const l of h.lines) lines.push(l.replace(/\r$/, ''));
  }
  return lines.join('\n');
}

export function diffStats(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

export function diffSummary(diff: string): string {
  const { added, removed } = diffStats(diff);
  if (!added && !removed) return 'No changes';
  const parts: string[] = [];
  if (added) parts.push(`added ${plural(added, 'line')}`);
  if (removed) parts.push(`removed ${plural(removed, 'line')}`);
  const s = parts.join(', ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ───────────────────────────── results ─────────────────────────────

export function errorResult(message: string, summary?: string): ToolResult {
  return { content: message, isError: true, display: { summary: summary ?? oneLine(message, 120) } };
}

export function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Require a non-empty string input. Returns an error message or undefined. */
export function requireString(input: any, key: string): string | undefined {
  const v = input?.[key];
  if (typeof v !== 'string' || v.length === 0) return `"${key}" is required and must be a non-empty string`;
  return undefined;
}

/** Throttle helper for progress callbacks: call at most every `ms`, always flushing the latest value. */
export function throttle(fn: (text: string) => void, ms: number): { push(text: string): void; flush(): void } {
  let last = 0;
  let pending: string | null = null;
  let timer: NodeJS.Timeout | null = null;
  const emit = () => {
    timer = null;
    if (pending === null) return;
    const t = pending;
    pending = null;
    last = Date.now();
    try {
      fn(t);
    } catch {
      /* progress must never break a tool */
    }
  };
  return {
    push(text: string) {
      pending = text;
      const wait = ms - (Date.now() - last);
      if (wait <= 0) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        emit();
      } else if (!timer) {
        timer = setTimeout(emit, wait);
        timer.unref?.();
      }
    },
    flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pending = null;
    },
  };
}

/** Check that a previously read file was not modified since. Returns an error message or undefined. */
export function checkReadState(abs: string, ctx: ToolContext, verb: string): string | undefined {
  const recorded = ctx.readFileState.get(abs);
  if (recorded === undefined) {
    return `Read the file first: ${abs} has not been read in this session. Use the Read tool on it before you ${verb} it.`;
  }
  const st = statOrNull(abs);
  // Any change of mtime counts: a restored backup or `cp -p` can move it backwards.
  if (st && st.mtimeMs !== recorded) {
    return `${abs} was modified after you last read it (by the user, a formatter or another process). Read it again before you ${verb} it.`;
  }
  return undefined;
}

export function recordRead(abs: string, ctx: ToolContext): void {
  const st = statOrNull(abs);
  if (st) ctx.readFileState.set(abs, st.mtimeMs);
}
