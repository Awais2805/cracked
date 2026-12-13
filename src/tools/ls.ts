import * as fs from 'node:fs';
import * as path from 'node:path';
import picomatch from 'picomatch';
import type { Tool, ToolResult } from '../types.js';
import { displayPath, errorResult, noteContext, resolvePath, statOrNull } from './util.js';
import { DEFAULT_IGNORED_DIRS, loadGitignore } from './walk.js';

export interface LSInput {
  path?: string;
  ignore?: string[];
}

const MAX_ENTRIES = 1000;
const MAX_DEPTH = 6;

const DESCRIPTION = `List the files and directories under a path as an indented tree. Directories end with "/".

- "path" is the directory to list (absolute, or relative to the working directory; default: the working directory).
- "ignore" is an optional list of glob patterns for names or paths to leave out, e.g. ["*.log", "tmp/**"].
- Recurses into subdirectories, up to ${MAX_ENTRIES} entries. node_modules, .git, build output, virtualenvs and caches are shown but not expanded.
- Prefer Glob or Grep when you already know what you are looking for; use LS to get oriented in an unfamiliar directory.`;

export const lsTool: Tool<LSInput> = {
  name: 'LS',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory to list. Defaults to the current working directory.' },
      ignore: { type: 'array', items: { type: 'string' }, description: 'Glob patterns to exclude.' },
    },
    additionalProperties: false,
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  renderCall(input) {
    return `LS(${input?.path ? displayPath(input.path) : '.'})`;
  },
  ruleContent(input) {
    return input?.path || undefined;
  },
  validate(input) {
    if (input?.ignore !== undefined && (!Array.isArray(input.ignore) || input.ignore.some((p) => typeof p !== 'string'))) {
      return 'ignore must be an array of glob strings';
    }
    return undefined;
  },
  async call(input, ctx): Promise<ToolResult> {
    noteContext(ctx);
    const cwd = ctx.getCwd();
    const root = input?.path ? resolvePath(input.path, cwd) : cwd;
    const st = statOrNull(root);
    if (!st) return errorResult(`Directory does not exist: ${root}`);
    if (!st.isDirectory()) return errorResult(`Not a directory: ${root}. Use Read to view a file.`);

    let ignore: ((p: string, isDir: boolean) => boolean) | null = null;
    if (input?.ignore?.length) {
      try {
        // A trailing "/" (gitignore style, e.g. "dist/") matches directories only.
        const anyPats = input.ignore.filter((p) => !p.endsWith('/'));
        const dirPats = input.ignore.filter((p) => p.endsWith('/')).map((p) => p.replace(/\/+$/, '')).filter(Boolean);
        const anyM = anyPats.length ? picomatch(anyPats, { dot: true }) : null;
        const dirM = dirPats.length ? picomatch(dirPats, { dot: true }) : null;
        const test = (m: ((s: string) => boolean) | null, rel: string) => !!m && (m(rel) || m(path.basename(rel)));
        ignore = (rel, isDir) => test(anyM, rel) || (isDir && test(dirM, rel));
      } catch (e) {
        return errorResult(`Invalid ignore pattern: ${(e as Error).message}`);
      }
    }
    const gi = loadGitignore(root);

    const lines: string[] = [root.endsWith('/') ? root : `${root}/`];
    let count = 0;
    let truncated = false;

    const visit = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (truncated || ctx.signal?.aborted) return;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (e) {
        lines.push(`${'  '.repeat(depth + 1)}(unreadable: ${(e as NodeJS.ErrnoException).code ?? 'error'})`);
        return;
      }
      entries.sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        return ad - bd || a.name.localeCompare(b.name);
      });
      for (const e of entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        const isDir = e.isDirectory();
        if (ignore && ignore(childRel, isDir)) continue;
        if (gi && gi(childRel, isDir)) continue;
        if (count >= MAX_ENTRIES) {
          truncated = true;
          return;
        }
        const indent = '  '.repeat(depth + 1);
        count++;
        if (isDir) {
          if (DEFAULT_IGNORED_DIRS.has(e.name)) {
            lines.push(`${indent}- ${e.name}/ (not expanded)`);
            continue;
          }
          if (depth + 1 >= MAX_DEPTH) {
            lines.push(`${indent}- ${e.name}/ (not expanded)`);
            continue;
          }
          lines.push(`${indent}- ${e.name}/`);
          await visit(path.join(dir, e.name), childRel, depth + 1);
        } else if (e.isSymbolicLink()) {
          let target = '';
          try {
            target = fs.readlinkSync(path.join(dir, e.name));
          } catch {
            /* ignore */
          }
          lines.push(`${indent}- ${e.name}${target ? ` -> ${target}` : ''}`);
        } else {
          lines.push(`${indent}- ${e.name}`);
        }
      }
    };
    await visit(root, '', 0);

    if (count === 0) lines.push('  (empty directory)');
    if (truncated) lines.push(`\n(Listing stopped at ${MAX_ENTRIES} entries. List a subdirectory or use Glob for a narrower view.)`);
    return { content: lines.join('\n'), display: { summary: `Listed ${count} entr${count === 1 ? 'y' : 'ies'}${truncated ? ' (truncated)' : ''}` } };
  },
};
