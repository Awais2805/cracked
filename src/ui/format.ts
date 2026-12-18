import os from 'node:os';
import type { Config, ModelInfo } from '../types.js';

export function tildify(p: string): string {
  const home = os.homedir();
  if (home && (p === home || p.startsWith(home + '/'))) return '~' + p.slice(home.length);
  return p;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 100_000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  if (n < 1_000_000) return Math.round(n / 1000) + 'k';
  return (n / 1_000_000).toFixed(2).replace(/\.?0+$/, '') + 'M';
}

export function formatCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.01) return '$' + usd.toFixed(4);
  return '$' + usd.toFixed(2);
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '0ms';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function relativeTime(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toISOString().slice(0, 10);
}

export function modelEntry(config: Config, id: string): ModelInfo | undefined {
  return config.models?.find((m) => m.id === id || m.alias === id);
}

export function modelAlias(config: Config, id: string): string {
  const m = modelEntry(config, id);
  return m?.alias ?? m?.label ?? id;
}

export function firstLine(s: string): string {
  const i = s.indexOf('\n');
  return i === -1 ? s : s.slice(0, i);
}

const SGR = /\x1b\[[0-9;]*m/y;

/**
 * Cut to `max` visible characters with a trailing "…"; colour codes do not
 * count and are kept. Counts by code point and never splits a surrogate pair,
 * so emoji/astral characters are kept whole instead of leaving a broken glyph.
 */
export function truncateEnd(s: string, max: number): string {
  if (!s.includes('\x1b')) {
    const cps = Array.from(s);
    if (cps.length <= max) return s;
    return cps.slice(0, Math.max(0, max - 1)).join('') + '…';
  }
  let visible = 0;
  for (let i = 0; i < s.length; ) {
    SGR.lastIndex = i;
    const m = SGR.exec(s);
    if (m) {
      i += m[0].length;
      continue;
    }
    visible++;
    i += s.codePointAt(i)! > 0xffff ? 2 : 1;
  }
  if (visible <= max) return s;
  let out = '';
  let kept = 0;
  for (let i = 0; i < s.length && kept < max - 1; ) {
    SGR.lastIndex = i;
    const m = SGR.exec(s);
    if (m) {
      out += m[0];
      i += m[0].length;
      continue;
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    out += ch;
    kept++;
    i += ch.length;
  }
  return out + '\x1b[0m…';
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
