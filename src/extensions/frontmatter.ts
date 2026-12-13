import YAML from 'yaml';

export interface Parsed {
  data: Record<string, unknown>;
  body: string;
  /** set when the YAML block did not parse and the lenient line parser was used instead */
  warning?: string;
}

// The block group is optional (lazily) so an empty `---\n---` frontmatter also matches.
const FENCE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;

/**
 * Lenient `key: value` reader for frontmatter that is not valid YAML (unquoted colons in
 * descriptions are common in hand-written files).
 */
function lenient(block: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let lastKey: string | undefined;
  for (const line of block.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (m) {
      let v: string = m[2]!.trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[m[1]!] = v;
      lastKey = m[1]!;
    } else if (lastKey && /^\s+\S/.test(line)) {
      const t = line.trim();
      if (t.startsWith('- ')) {
        const prev = out[lastKey];
        out[lastKey] = Array.isArray(prev) ? [...prev, t.slice(2).trim()] : prev ? [prev, t.slice(2).trim()] : [t.slice(2).trim()];
      } else if (typeof out[lastKey] === 'string') {
        out[lastKey] = `${out[lastKey]} ${t}`.trim();
      }
    }
  }
  return out;
}

/** Split `---\nyaml\n---\nbody`. Files without frontmatter return {data:{}, body:text}. */
export function parseFrontmatter(text: string): Parsed {
  const src = text.replace(/^﻿/, '');
  const m = FENCE.exec(src);
  if (!m) return { data: {}, body: src };
  const block = m[1] ?? '';
  const body = src.slice(m[0].length);
  try {
    // logLevel 'error': YAML warnings (e.g. unknown tags) would otherwise go to process.emitWarning
    // and print to stderr underneath the TUI.
    const data = YAML.parse(block, { logLevel: 'error' });
    if (data === null || data === undefined) return { data: {}, body };
    if (typeof data !== 'object' || Array.isArray(data)) return { data: lenient(block), body, warning: 'frontmatter is not a mapping' };
    return { data: data as Record<string, unknown>, body };
  } catch (err: any) {
    return { data: lenient(block), body, warning: `frontmatter YAML error (${String(err?.message ?? err).split('\n')[0]})` };
  }
}

/** A string field, or undefined. */
export function str(v: unknown): string | undefined {
  if (typeof v === 'string') return v.trim() || undefined;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

/**
 * A list field given as a YAML array or a comma separated string. Commas inside parentheses
 * (as in `Bash(git diff:*)`) do not split.
 */
export function list(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    const out = v.map((x) => (typeof x === 'string' ? x.trim() : String(x))).filter(Boolean);
    return out.length ? out : undefined;
  }
  if (typeof v !== 'string') return undefined;
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of v) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.length ? out : undefined;
}
