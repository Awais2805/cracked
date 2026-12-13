/**
 * Exact string replacement shared by Edit and MultiEdit. Pure functions over file text,
 * plus helpers that load the file and validate preconditions.
 */
import * as fs from 'node:fs';
import type { ToolContext } from '../types.js';
import { checkReadState, numberLines } from './util.js';

export interface EditOp {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export type ApplyResult =
  | { ok: true; content: string; replacements: number; /** offsets into `content` (LF form) of the last op's insertions */ lastSpan?: [number, number] }
  | { ok: false; error: string };

/** True when every newline in the text is part of a CRLF pair. */
export function usesCRLF(text: string): boolean {
  return text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
}

const QUOTE_MAP: Record<string, string> = { '‘': "'", '’': "'", '“': '"', '”': '"' };
function normalizeQuotes(s: string): string {
  return s.replace(/[‘’“”]/g, (c) => QUOTE_MAP[c] ?? c);
}

function looksLikeReadPrefix(s: string): boolean {
  const lines = s.split('\n').filter((l) => l.length > 0);
  return lines.length > 0 && lines.every((l) => /^\s*\d+\t/.test(l));
}

/** Start offsets of the non-overlapping occurrences of needle in haystack. */
function findAll(haystack: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    out.push(i);
    i = haystack.indexOf(needle, i + needle.length);
  }
  return out;
}

/**
 * Locate old_string in content. Falls back to matching with typographic quotes normalised
 * (the indexes line up because the mapping is one character to one character). Every
 * quote-variant of the text counts towards uniqueness, not only the first one found.
 */
function locate(content: string, oldStr: string): number[] {
  const direct = findAll(content, oldStr);
  if (direct.length > 0) return direct;
  const nc = normalizeQuotes(content);
  const no = normalizeQuotes(oldStr);
  if (nc === content && no === oldStr) return [];
  return findAll(nc, no);
}

/**
 * Apply a list of edits in order to `original` (null when the file does not exist yet).
 * Works on LF-normalised text when the file uses CRLF, and converts back at the end.
 */
export function applyEditOps(original: string | null, ops: EditOp[], label = 'the file'): ApplyResult {
  if (ops.length === 0) return { ok: false, error: 'No edits were given.' };
  let crlf = original !== null && usesCRLF(original);
  const norm = (s: string) => (crlf ? s.replace(/\r\n/g, '\n') : s);
  let content = original === null ? null : norm(original);
  let total = 0;
  let lastSpan: [number, number] | undefined;

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    const which = ops.length > 1 ? `Edit ${i + 1}: ` : '';
    if (typeof op?.old_string !== 'string' || typeof op?.new_string !== 'string') {
      return { ok: false, error: `${which}old_string and new_string must both be strings.` };
    }
    const oldStr = norm(op.old_string);
    const newStr = norm(op.new_string);
    if (oldStr === newStr) {
      return { ok: false, error: `${which}old_string and new_string are identical, so there is nothing to change.` };
    }
    if (content === null) {
      if (oldStr !== '') {
        return { ok: false, error: `${which}${label} does not exist. To create it, use an empty old_string (or the Write tool).` };
      }
      // A file created with CRLF text keeps CRLF, and later edits match it in LF form.
      if (usesCRLF(newStr)) crlf = true;
      content = norm(newStr);
      lastSpan = [0, content.length];
      total++;
      continue;
    }
    if (oldStr === '') {
      if (content.length === 0) {
        if (usesCRLF(newStr)) crlf = true;
        content = norm(newStr);
        lastSpan = [0, content.length];
        total++;
        continue;
      }
      return { ok: false, error: `${which}old_string is empty but ${label} already has content. Give the exact text to replace, or use Write to replace the whole file.` };
    }
    const positions = locate(content, oldStr);
    const count = positions.length;
    if (count === 0) {
      let hint = ' Check whitespace, indentation and line breaks, and copy the text exactly as it appears in the file (Read it again if it may have changed).';
      if (looksLikeReadPrefix(oldStr)) hint = ' It looks like old_string includes the line-number prefixes from Read output; remove them and use only the file text.';
      return { ok: false, error: `${which}old_string was not found in ${label}.${hint}` };
    }
    if (count > 1 && !op.replace_all) {
      return {
        ok: false,
        error: `${which}old_string occurs ${count} times in ${label}. Include more surrounding lines to make it unique, or set replace_all to true to change every occurrence.`,
      };
    }
    // Splice by offset (never String.replace, whose `$` patterns would mangle new_string).
    const targets = op.replace_all ? positions : [positions[0]!];
    let out = '';
    let prev = 0;
    let firstAt = -1;
    for (const at of targets) {
      out += content.slice(prev, at);
      if (firstAt < 0) firstAt = out.length;
      out += newStr;
      prev = at + oldStr.length;
    }
    content = out + content.slice(prev);
    lastSpan = [firstAt, firstAt + newStr.length];
    total += targets.length;
  }
  const finalContent = crlf ? content!.replace(/\n/g, '\r\n') : content!;
  return { ok: true, content: finalContent, replacements: total, lastSpan };
}

/** A few numbered lines around a span of LF text, for feedback to the model. */
export function snippetAround(content: string, span: [number, number] | undefined, contextLines = 3, maxLines = 40): string {
  if (!span) return '';
  const text = content.replace(/\r\n/g, '\n');
  const startLine = text.slice(0, span[0]).split('\n').length; // 1-based
  const endLine = text.slice(0, span[1]).split('\n').length;
  const lines = text.split('\n');
  const from = Math.max(1, startLine - contextLines);
  const to = Math.min(lines.length, Math.max(endLine, startLine) + contextLines, from + maxLines - 1);
  return numberLines(lines.slice(from - 1, to), from, 500);
}

/** Load a file for editing. Returns its text (null when missing) or an error. */
export function loadForEdit(
  abs: string,
  ctx: ToolContext,
  verb: string,
): { ok: true; text: string | null } | { ok: false; error: string } {
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, error: `Cannot access ${abs}: ${(e as Error).message}` };
  }
  if (!st) return { ok: true, text: null };
  if (st.isDirectory()) return { ok: false, error: `${abs} is a directory.` };
  if (abs.toLowerCase().endsWith('.ipynb')) return { ok: false, error: `${abs} is a Jupyter notebook; use NotebookEdit to change its cells.` };
  const stale = checkReadState(abs, ctx, verb);
  if (stale) return { ok: false, error: stale };
  try {
    // A byte-order mark, if present, stays part of the text so it survives the round trip.
    return { ok: true, text: fs.readFileSync(abs, 'utf8') };
  } catch (e) {
    return { ok: false, error: `Cannot read ${abs}: ${(e as Error).message}` };
  }
}
