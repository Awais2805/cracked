/**
 * Recursive directory walking for Glob, Grep and LS: skips heavy/generated
 * directories and honours simple root-level .gitignore patterns.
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
  /** honour the root .gitignore (default true) */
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

/** Build a matcher from the simple patterns in `<root>/.gitignore`. Negations are not supported and are skipped. */
export function loadGitignore(root: string): IgnoreMatcher | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  } catch {
    return null;
  }
  const fileMatchers: Array<(p: string) => boolean> = [];
  const dirMatchers: Array<(p: string) => boolean> = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    if (line.startsWith('\\')) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.replace(/\/+$/, '');
    if (!line) continue;
    const anchored = line.startsWith('/') || line.slice(0, -1).includes('/');
    const body = line.replace(/^\/+/, '');
    const patterns = anchored ? [body, `${body}/**`] : [`**/${body}`, `**/${body}/**`];
    let m: (p: string) => boolean;
    try {
      m = picomatch(patterns, { dot: true });
    } catch {
      continue;
    }
    if (dirOnly) dirMatchers.push(m);
    else fileMatchers.push(m);
  }
  if (fileMatchers.length === 0 && dirMatchers.length === 0) return null;
  return (rel, isDir) => {
    if (fileMatchers.some((m) => m(rel))) return true;
    if (isDir) return dirMatchers.some((m) => m(rel));
    // a file inside an ignored directory
    return dirMatchers.some((m) => m(rel)) && rel.includes('/');
  };
}

/** Depth-first walk yielding files (and optionally directories) under `root`. Symlinked directories are not followed. */
export async function* walk(root: string, opts: WalkOptions = {}): AsyncGenerator<WalkEntry> {
  const ignored = new Set<string>(opts.useDefaultIgnores === false ? [] : DEFAULT_IGNORED_DIRS);
  for (const d of opts.ignoreDirs ?? []) ignored.add(d);
  const gi = opts.gitignore === false ? null : loadGitignore(root);
  const max = opts.maxEntries ?? 200_000;
  let visited = 0;
  const stack: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: '', depth: 0 }];

  while (stack.length) {
    if (opts.signal?.aborted) return;
    const { dir, rel, depth } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs: Array<{ dir: string; rel: string; depth: number }> = [];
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
          if (st.isDirectory() && opts.includeDirs) {
            if (!gi || !gi(childRel, true)) yield { abs, rel: childRel, isDir: true };
          }
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (ignored.has(e.name)) continue;
        if (gi && gi(childRel, true)) continue;
        if (opts.includeDirs) yield { abs, rel: childRel, isDir: true };
        if (opts.maxDepth === undefined || depth + 1 < opts.maxDepth) subdirs.push({ dir: abs, rel: childRel, depth: depth + 1 });
      } else if (isFile) {
        if (gi && gi(childRel, false)) continue;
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
