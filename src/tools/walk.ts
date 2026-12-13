/**
 * Recursive directory walking for Glob, Grep and LS: skips heavy/generated
 * directories and honours .gitignore files (the root's and nested ones).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import picomatch from 'picomatch';

export const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.venv', 'venv', '__pycache__', '.hg', '.svn', '.next', '.nuxt',
  '.cache', '.turbo', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', 'target', '.gradle', '.idea', 'coverage',
  '.parcel-cache', '.DS_Store',
]);

export interface WalkEntry {
  abs: string;
  /** path relative to the walk root, with forward slashes */
  rel: string;
  isDir: boolean;
}

export interface WalkOptions {
  signal?: AbortSignal;
  /** honour .gitignore files at the root and in subdirectories (default true) */
  gitignore?: boolean;
  /** extra directory names to skip (in addition to the defaults) */
  ignoreDirs?: Iterable<string>;
  /** skip the default ignored dirs (default true) */
  useDefaultIgnores?: boolean;
  /** stop after visiting this many entries (default 200k) */
  maxEntries?: number;
  /** also yield directories */
  includeDirs?: boolean;
  /** maximum depth below the root (default unlimited) */
  maxDepth?: number;
}

export type IgnoreMatcher = (rel: string, isDir: boolean) => boolean;

interface IgnoreRule {
  negate: boolean;
  dirOnly: boolean;
  match: (p: string) => boolean;
}

/** Rules from one .gitignore file; `base` is its directory relative to the walk root ('' for the root). */
interface IgnoreRuleSet {
  base: string;
  rules: IgnoreRule[];
}

/** Parse .gitignore text into rules (supports negation, anchoring, directory-only patterns and escapes). */
function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith('\\')) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.replace(/\/+$/, '');
    if (!line) continue;
    // a slash at the start or in the middle anchors the pattern to the .gitignore's directory
    const anchored = line.includes('/');
    const body = line.replace(/^\/+/, '');
    if (!body) continue;
    let match: (p: string) => boolean;
    try {
      match = picomatch(anchored ? body : `**/${body}`, { dot: true });
    } catch {
      continue;
    }
    rules.push({ negate, dirOnly, match });
  }
  return rules;
}

function readRuleSet(dir: string, base: string): IgnoreRuleSet | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
  } catch {
    return null;
  }
  const rules = parseGitignore(text);
  return rules.length ? { base, rules } : null;
}

/** Decide one path against the rule sets (last match wins); ancestors are not consulted. */
function matchSets(sets: readonly IgnoreRuleSet[], rel: string, isDir: boolean): boolean {
  let ignored = false;
  for (const set of sets) {
    let sub: string;
    if (!set.base) sub = rel;
    else if (rel.startsWith(`${set.base}/`)) sub = rel.slice(set.base.length + 1);
    else continue;
    for (const r of set.rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.negate !== ignored) continue; // cannot change the outcome
      if (r.match(sub)) ignored = !r.negate;
    }
  }
  return ignored;
}

/**
 * Build a matcher from `<root>/.gitignore`. A path is ignored when it, or any of its parent
 * directories, is ignored (git cannot re-include a file whose parent directory is excluded).
 */
export function loadGitignore(root: string): IgnoreMatcher | null {
  const set = readRuleSet(root, '');
  if (!set) return null;
  const sets = [set];
  return (rel, isDir) => {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (matchSets(sets, parts.slice(0, i).join('/'), true)) return true;
    }
    return matchSets(sets, rel, isDir);
  };
}

/** Depth-first walk yielding files (and optionally directories) under `root`. Symlinked directories are not followed. */
export async function* walk(root: string, opts: WalkOptions = {}): AsyncGenerator<WalkEntry> {
  const ignored = new Set<string>(opts.useDefaultIgnores === false ? [] : DEFAULT_IGNORED_DIRS);
  for (const d of opts.ignoreDirs ?? []) ignored.add(d);
  const useGi = opts.gitignore !== false;
  const max = opts.maxEntries ?? 200_000;
  let visited = 0;
  type Frame = { dir: string; rel: string; depth: number; sets: IgnoreRuleSet[] };
  const stack: Frame[] = [{ dir: root, rel: '', depth: 0, sets: [] }];

  while (stack.length) {
    if (opts.signal?.aborted) return;
    const { dir, rel, depth, sets: frameSets } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    // ignored ancestors were pruned, so each path only needs checking against the rules in scope
    const own = useGi ? readRuleSet(dir, rel) : null;
    const sets = own ? [...frameSets, own] : frameSets;
    const ignoredPath = (p: string, isDir: boolean) => sets.length > 0 && matchSets(sets, p, isDir);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs: Frame[] = [];
    for (const e of entries) {
      if (++visited > max) return;
      const abs = path.join(dir, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        try {
          const st = await fs.promises.stat(abs);
          isFile = st.isFile();
          isDir = false; // never descend into symlinked directories (loops)
          if (st.isDirectory() && opts.includeDirs && !ignored.has(e.name) && !ignoredPath(childRel, true)) {
            yield { abs, rel: childRel, isDir: true };
          }
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (ignored.has(e.name)) continue;
        if (ignoredPath(childRel, true)) continue;
        if (opts.includeDirs) yield { abs, rel: childRel, isDir: true };
        if (opts.maxDepth === undefined || depth + 1 < opts.maxDepth) subdirs.push({ dir: abs, rel: childRel, depth: depth + 1, sets });
      } else if (isFile) {
        if (ignoredPath(childRel, false)) continue;
        yield { abs, rel: childRel, isDir: false };
      }
    }
    // push in reverse so the alphabetically first directory is processed first
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]!);
  }
}

/** Map of Grep "type" names to file globs. */
export const FILE_TYPES: Record<string, string[]> = {
  js: ['*.js', '*.jsx', '*.mjs', '*.cjs'],
  ts: ['*.ts', '*.tsx', '*.mts', '*.cts'],
  py: ['*.py', '*.pyi'],
  python: ['*.py', '*.pyi'],
  rust: ['*.rs'],
  rs: ['*.rs'],
  go: ['*.go'],
  java: ['*.java'],
  kotlin: ['*.kt', '*.kts'],
  scala: ['*.scala'],
  c: ['*.c', '*.h'],
  cpp: ['*.cpp', '*.cc', '*.cxx', '*.c++', '*.hpp', '*.hh', '*.hxx', '*.h', '*.inl'],
  cs: ['*.cs'],
  csharp: ['*.cs'],
  swift: ['*.swift'],
  rb: ['*.rb'],
  ruby: ['*.rb', 'Gemfile', 'Rakefile'],
  php: ['*.php'],
  lua: ['*.lua'],
  sh: ['*.sh', '*.bash', '*.zsh'],
  md: ['*.md', '*.markdown', '*.mdx'],
  markdown: ['*.md', '*.markdown', '*.mdx'],
  json: ['*.json', '*.jsonc', '*.json5'],
  yaml: ['*.yaml', '*.yml'],
  toml: ['*.toml'],
  xml: ['*.xml'],
  html: ['*.html', '*.htm'],
  css: ['*.css', '*.scss', '*.sass', '*.less'],
  sql: ['*.sql'],
  vue: ['*.vue'],
  svelte: ['*.svelte'],
  tex: ['*.tex', '*.bib', '*.sty', '*.cls'],
  r: ['*.r', '*.R'],
  dart: ['*.dart'],
  elixir: ['*.ex', '*.exs'],
  haskell: ['*.hs'],
  zig: ['*.zig'],
  proto: ['*.proto'],
  docker: ['Dockerfile', '*.dockerfile'],
  make: ['Makefile', 'makefile', '*.mk'],
  cuda: ['*.cu', '*.cuh'],
};
