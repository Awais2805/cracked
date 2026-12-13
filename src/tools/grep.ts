import * as fs from 'node:fs';
import * as path from 'node:path';
import picomatch from 'picomatch';
import type { Tool, ToolResult } from '../types.js';
import { displayPath, errorResult, looksBinary, noteContext, oneLine, resolvePath, statOrNull } from './util.js';
import { FILE_TYPES, walk } from './walk.js';

export interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  type?: string;
  output_mode?: 'files_with_matches' | 'content' | 'count';
  '-i'?: boolean;
  '-n'?: boolean;
  '-A'?: number;
  '-B'?: number;
  '-C'?: number;
  multiline?: boolean;
  head_limit?: number;
}

export const GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 500;
const MAX_CONTENT_CHARS = 60_000;

const DESCRIPTION = `Search file contents with a regular expression. This is the tool for content search: use it instead of running grep or rg through Bash.

- "pattern" is a JavaScript regular expression, e.g. \`function\\s+\\w+\`, \`TODO|FIXME\`, \`import .* from ['"]react['"]\`. Escape regex metacharacters to search for literal text (\`foo\\(\` for "foo(", \`\\{\\}\` for "{}").
- "path" is a file or directory to search (default: the current working directory).
- Filter files with "glob" (e.g. \`*.ts\`, \`**/*.{js,jsx}\`, \`src/**/*.py\`) or "type" (a language name such as js, ts, py, rust, go, java, c, cpp, md, json, yaml). Filtering is much faster than searching everything.
- "output_mode":
  - "files_with_matches" (default): the paths of matching files, most recently modified first.
  - "content": the matching lines as \`path:line:text\`; context lines use \`-\` instead of \`:\`. Supports "-n" (line numbers, default true), "-A"/"-B"/"-C" (lines of context after/before/around each match).
  - "count": the number of matching lines per file.
- "-i": case-insensitive. "multiline": let the pattern span lines (\`.\` also matches newlines), e.g. \`interface Foo \\{[\\s\\S]*?\\}\`.
- "head_limit": return only the first N results (lines in content mode, files otherwise).
- Binary files, files over 2 MB, node_modules, .git, build output and paths ignored by the top-level .gitignore are skipped.
- For open-ended investigations that need many searches, consider delegating to the Task tool.`;

interface CompiledFilters {
  globMatch: ((rel: string, base: string) => boolean) | null;
  typeMatch: ((base: string) => boolean) | null;
}

function compileFilters(input: GrepInput): CompiledFilters | string {
  let globMatch: CompiledFilters['globMatch'] = null;
  if (input.glob && input.glob.trim()) {
    const raw = input.glob.trim();
    // Allow comma/space separated lists like "*.ts,*.tsx" as a convenience (unless braces are used).
    const parts = raw.includes('{') ? [raw] : raw.split(/[\s,]+/).filter(Boolean);
    const withSlash = parts.filter((p) => p.includes('/'));
    const noSlash = parts.filter((p) => !p.includes('/'));
    try {
      const mSlash = withSlash.length ? picomatch(withSlash.map((p) => p.replace(/^\.\//, '')), { dot: true }) : null;
      const mBase = noSlash.length ? picomatch(noSlash, { dot: true }) : null;
      globMatch = (rel, base) => (mSlash ? mSlash(rel) : false) || (mBase ? mBase(base) : false);
    } catch (e) {
      return `Invalid glob: ${(e as Error).message}`;
    }
  }
  let typeMatch: CompiledFilters['typeMatch'] = null;
  if (input.type && input.type.trim()) {
    const globs = FILE_TYPES[input.type.trim().toLowerCase()];
    if (!globs) {
      // Unknown names are treated as a file extension, e.g. "vue" -> *.vue
      const ext = input.type.trim().replace(/^\*?\./, '');
      if (!/^[A-Za-z0-9_+-]+$/.test(ext)) return `Unknown file type "${input.type}". Known types: ${Object.keys(FILE_TYPES).join(', ')}`;
      typeMatch = picomatch(`*.${ext}`, { dot: true });
    } else {
      typeMatch = picomatch(globs, { dot: true });
    }
  }
  return { globMatch, typeMatch };
}

function clip(line: string): string {
  const l = line.endsWith('\r') ? line.slice(0, -1) : line;
  return l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + '… [line truncated]' : l;
}

function toInt(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Line indexes (0-based) that contain a match. */
function matchingLines(content: string, lines: string[], re: RegExp, multiline: boolean): number[] {
  if (!multiline) {
    const out: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      if (re.test(lines[i]!)) out.push(i);
    }
    return out;
  }
  // Map match spans over the whole text to line numbers.
  const starts: number[] = [0];
  for (let i = 0; i < content.length; i++) if (content.charCodeAt(i) === 10) starts.push(i + 1);
  const lineOf = (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const set = new Set<number>();
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = g.exec(content)) !== null) {
    const a = lineOf(m.index);
    const b = lineOf(m.index + Math.max(0, m[0].length - 1));
    // A match at the very end of a file that ends in "\n" maps to the empty line after it, which
    // is not a real line (it was popped from `lines`); clamp to the last real line.
    for (let l = a; l <= Math.min(b, lines.length - 1); l++) set.add(l);
    if (m[0].length === 0) g.lastIndex++;
    if (++guard > 100_000) break;
  }
  return [...set].sort((x, y) => x - y);
}

export const grepTool: Tool<GrepInput> = {
  name: 'Grep',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'File or directory to search. Defaults to the current working directory.' },
      glob: { type: 'string', description: 'Only search files matching this glob, e.g. "*.ts" or "src/**/*.{js,jsx}".' },
      type: { type: 'string', description: 'Only search files of this type, e.g. js, ts, py, rust, go, java, c, cpp, md, json.' },
      output_mode: {
        type: 'string',
        enum: ['files_with_matches', 'content', 'count'],
        description: 'files_with_matches (default): matching file paths; content: matching lines; count: matches per file.',
      },
      '-i': { type: 'boolean', description: 'Case-insensitive search.' },
      '-n': { type: 'boolean', description: 'Show line numbers in content mode (default true).' },
      '-A': { type: 'number', description: 'Lines of context after each match (content mode).' },
      '-B': { type: 'number', description: 'Lines of context before each match (content mode).' },
      '-C': { type: 'number', description: 'Lines of context before and after each match (content mode).' },
      multiline: { type: 'boolean', description: 'Allow matches to span multiple lines; "." also matches newlines.' },
      head_limit: { type: 'number', description: 'Return at most this many results (lines in content mode, files otherwise).' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  renderCall(input) {
    const where = input?.path ? ` in ${displayPath(input.path)}` : '';
    const filter = input?.glob ? ` [${input.glob}]` : input?.type ? ` [${input.type}]` : '';
    return `Grep(${JSON.stringify(oneLine(input?.pattern ?? '', 60))}${where}${filter})`;
  },
  ruleContent(input) {
    return input?.path || undefined;
  },
  validate(input) {
    if (!input || typeof input.pattern !== 'string' || input.pattern.length === 0) return 'pattern is required';
    try {
      new RegExp(input.pattern, input['-i'] ? 'i' : '');
    } catch (e) {
      return `Invalid regular expression: ${(e as Error).message}`;
    }
    if (input.output_mode && !['files_with_matches', 'content', 'count'].includes(input.output_mode)) {
      return 'output_mode must be one of files_with_matches, content, count';
    }
    return undefined;
  },
  async call(input, ctx): Promise<ToolResult> {
    noteContext(ctx);
    const cwd = ctx.getCwd();
    const target = input.path && input.path !== 'undefined' ? resolvePath(input.path, cwd) : cwd;
    const st = statOrNull(target);
    if (!st) return errorResult(`Path does not exist: ${target}`);

    const mode = input.output_mode ?? 'files_with_matches';
    const multiline = !!input.multiline;
    let flags = input['-i'] ? 'i' : '';
    if (multiline) flags += 'ms';
    let re: RegExp;
    try {
      re = new RegExp(input.pattern, flags);
    } catch (e) {
      return errorResult(`Invalid regular expression: ${(e as Error).message}`);
    }
    const filters = compileFilters(input);
    if (typeof filters === 'string') return errorResult(filters);

    const ctxC = toInt(input['-C']);
    const before = toInt(input['-B']) || ctxC;
    const after = toInt(input['-A']) || ctxC;
    const showNumbers = input['-n'] !== false;
    const headLimit = toInt(input.head_limit);

    // Collect candidate files.
    const files: string[] = [];
    if (st.isFile()) {
      files.push(target);
    } else if (st.isDirectory()) {
      for await (const e of walk(target, { signal: ctx.signal })) {
        const base = path.basename(e.rel);
        if (filters.typeMatch && !filters.typeMatch(base)) continue;
        if (filters.globMatch && !filters.globMatch(e.rel, base)) continue;
        files.push(e.abs);
      }
    } else {
      return errorResult(`Not a file or directory: ${target}`);
    }

    interface FileHit {
      abs: string;
      mtime: number;
      count: number;
      lines?: string[];
      hits?: number[];
    }
    const hits: FileHit[] = [];
    for (const abs of files) {
      if (ctx.signal?.aborted) break;
      let fst: fs.Stats;
      try {
        fst = await fs.promises.stat(abs);
      } catch {
        continue;
      }
      if (fst.size > GREP_MAX_FILE_BYTES || fst.size === 0) continue;
      let buf: Buffer;
      try {
        buf = await fs.promises.readFile(abs);
      } catch {
        continue;
      }
      if (looksBinary(buf)) continue;
      const text = buf.toString('utf8');
      const lines = text.split('\n');
      if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
      const idx = matchingLines(text, lines, re, multiline);
      if (idx.length === 0) continue;
      hits.push({ abs, mtime: fst.mtimeMs, count: idx.length, ...(mode === 'content' ? { lines, hits: idx } : {}) });
    }
    if (ctx.signal?.aborted) return errorResult('Search interrupted', 'Interrupted');

    if (hits.length === 0) return { content: 'No matches found', display: { summary: 'No matches' } };

    if (mode === 'files_with_matches') {
      hits.sort((a, b) => b.mtime - a.mtime || a.abs.localeCompare(b.abs));
      const shown = headLimit ? hits.slice(0, headLimit) : hits;
      let content = `Found ${hits.length} file${hits.length === 1 ? '' : 's'}\n` + shown.map((h) => h.abs).join('\n');
      if (shown.length < hits.length) content += `\n\n(Showing ${shown.length} of ${hits.length} files; raise head_limit to see more.)`;
      return { content, display: { summary: `Found ${hits.length} file${hits.length === 1 ? '' : 's'}`, body: shown.map((h) => displayPath(h.abs)).join('\n') } };
    }

    if (mode === 'count') {
      hits.sort((a, b) => a.abs.localeCompare(b.abs));
      const shown = headLimit ? hits.slice(0, headLimit) : hits;
      const total = hits.reduce((s, h) => s + h.count, 0);
      let content = shown.map((h) => `${h.abs}:${h.count}`).join('\n');
      content += `\n\nFound ${total} matching line${total === 1 ? '' : 's'} in ${hits.length} file${hits.length === 1 ? '' : 's'}`;
      if (shown.length < hits.length) content += ` (showing ${shown.length} files)`;
      return { content, display: { summary: `${total} match${total === 1 ? '' : 'es'} in ${hits.length} file${hits.length === 1 ? '' : 's'}` } };
    }

    // content mode
    hits.sort((a, b) => a.abs.localeCompare(b.abs));
    const out: string[] = [];
    let truncatedByLimit = false;
    let chars = 0;
    outer: for (const h of hits) {
      const lines = h.lines!;
      const matchSet = new Set(h.hits!);
      // Merge [start, end] ranges of match + context.
      const ranges: Array<[number, number]> = [];
      for (const i of h.hits!) {
        const s = Math.max(0, i - before);
        const e = Math.min(lines.length - 1, i + after);
        const last = ranges[ranges.length - 1];
        if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
        else ranges.push([s, e]);
      }
      for (let r = 0; r < ranges.length; r++) {
        if ((before || after) && out.length > 0) out.push('--');
        const [s, e] = ranges[r]!;
        for (let i = s; i <= e; i++) {
          if (headLimit && out.length >= headLimit) {
            truncatedByLimit = true;
            break outer;
          }
          const isMatch = matchSet.has(i);
          const sep = isMatch ? ':' : '-';
          const line = showNumbers ? `${h.abs}${sep}${i + 1}${sep}${clip(lines[i]!)}` : `${h.abs}${sep}${clip(lines[i]!)}`;
          out.push(line);
          chars += line.length + 1;
          if (chars > MAX_CONTENT_CHARS) {
            truncatedByLimit = true;
            break outer;
          }
        }
      }
    }
    while (out.length && out[out.length - 1] === '--') out.pop();
    let content = out.join('\n');
    const totalMatches = hits.reduce((s, h) => s + h.count, 0);
    if (truncatedByLimit) {
      content += `\n\n(Output truncated. ${totalMatches} matching lines in ${hits.length} files in total; use head_limit, a narrower path, glob or type to focus.)`;
    }
    return {
      content,
      display: {
        summary: `Found ${totalMatches} line${totalMatches === 1 ? '' : 's'} in ${hits.length} file${hits.length === 1 ? '' : 's'}`,
        body: content
          .split('\n')
          .slice(0, 200)
          .map((l) => (l.startsWith(cwd + path.sep) ? l.slice(cwd.length + 1) : l))
          .join('\n'),
      },
    };
  },
};
