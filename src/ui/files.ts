/** Fast, cached file index under the cwd for @-mention completion, plus fuzzy matching. */
import fs from 'node:fs/promises';
import path from 'node:path';

const IGNORE = new Set(['node_modules', '.git', '.hg', '.svn', '.DS_Store']);
const CAP = 5000;
const TTL_MS = 30_000;

interface CacheEntry {
  at: number;
  files: string[];
  pending?: Promise<string[]>;
}
const cache = new Map<string, CacheEntry>();

async function walk(root: string): Promise<string[]> {
  const out: string[] = [];
  const queue: string[] = [''];
  while (queue.length && out.length < CAP) {
    const rel = queue.shift()!;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (IGNORE.has(e.name)) continue;
      const p = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        out.push(p + '/');
        queue.push(p);
      } else {
        out.push(p);
      }
      if (out.length >= CAP) break;
    }
  }
  return out;
}

/** Returns the cached list immediately (possibly empty) and refreshes it in the background. */
export function listFiles(root: string, onReady?: (files: string[]) => void): string[] {
  const now = Date.now();
  let e = cache.get(root);
  if (!e) {
    e = { at: 0, files: [] };
    cache.set(root, e);
  }
  if (now - e.at > TTL_MS && !e.pending) {
    const entry = e;
    entry.pending = walk(root)
      .then((files) => {
        entry.files = files;
        entry.at = Date.now();
        onReady?.(files);
        return files;
      })
      .catch(() => entry.files)
      .finally(() => {
        entry.pending = undefined;
      });
  }
  return e.files;
}

export function warmFiles(root: string): Promise<string[]> {
  listFiles(root);
  return cache.get(root)?.pending ?? Promise.resolve(cache.get(root)?.files ?? []);
}

/**
 * Subsequence fuzzy score (higher is better), or -1 when the query does not match.
 * Rewards contiguous runs, matches at word/path boundaries, and basename hits.
 */
export function fuzzyScore(query: string, candidate: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  const base = c.slice(c.replace(/\/$/, '').lastIndexOf('/') + 1);
  let score = 0;
  if (base.startsWith(q)) score += 100;
  else if (base.includes(q)) score += 60;
  else if (c.includes(q)) score += 40;
  let qi = 0;
  let run = 0;
  let last = -2;
  for (let i = 0; i < c.length && qi < q.length; i++) {
    if (c[i] === q[qi]) {
      run = i === last + 1 ? run + 1 : 1;
      score += 1 + run * 2;
      const prev = c[i - 1];
      if (i === 0 || prev === '/' || prev === '_' || prev === '-' || prev === '.') score += 5;
      last = i;
      qi++;
    }
  }
  if (qi < q.length) return -1;
  score -= c.length * 0.05; // prefer shorter paths
  return score;
}

export function fuzzyFilter<T>(items: T[], query: string, key: (t: T) => string, limit = 50): T[] {
  const scored: Array<{ t: T; s: number }> = [];
  for (const t of items) {
    const s = fuzzyScore(query, key(t));
    if (s >= 0) scored.push({ t, s });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x) => x.t);
}
