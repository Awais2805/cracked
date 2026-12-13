import * as fs from 'node:fs';
import * as path from 'node:path';
import picomatch from 'picomatch';
import type { Tool, ToolResult } from '../types.js';
import { displayPath, errorResult, expandHome, noteContext, resolvePath, statOrNull } from './util.js';
import { walk } from './walk.js';

export interface GlobInput {
  pattern: string;
  path?: string;
}

export const GLOB_LIMIT = 100;

const DESCRIPTION = `Find files whose paths match a glob pattern, newest first.

- Patterns use standard glob syntax: \`**/*.ts\`, \`src/**/*.{js,jsx}\`, \`*.md\`, \`test/**/fixture?.json\`. A pattern without a slash such as \`*.py\` only matches at the top of the search directory; prefix it with \`**/\` to search all subdirectories.
- "path" is the directory to search (default: the current working directory). Omit it rather than passing "." or "undefined".
- Results are absolute paths sorted by modification time, most recently changed first, capped at ${GLOB_LIMIT}. Narrow the pattern if the list is truncated.
- node_modules, .git, build output, virtualenvs and caches are skipped, as are paths ignored by the top-level .gitignore.
- Use this to locate files by name. To search inside files use Grep. For open-ended exploration that may take many rounds of searching, consider delegating to the Task tool.
- You can run several Glob calls in parallel when looking for different things.`;

/** Split an absolute or ~ pattern into a base directory and a relative glob. */
function splitPattern(pattern: string, cwd: string): { base: string; glob: string } {
  const expanded = expandHome(pattern);
  if (!path.isAbsolute(expanded)) return { base: cwd, glob: expanded.replace(/^\.\//, '') };
  const scan = picomatch.scan(expanded);
  if (!scan.isGlob) return { base: path.dirname(expanded), glob: path.basename(expanded) };
  return { base: scan.base || '/', glob: scan.glob };
}

export const globTool: Tool<GlobInput> = {
  name: 'Glob',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'The glob pattern to match, e.g. "**/*.ts" or "src/**/index.*".' },
      path: { type: 'string', description: 'Directory to search in. Defaults to the current working directory.' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  renderCall(input) {
    const where = input?.path ? ` in ${displayPath(input.path)}` : '';
    return `Glob(${input?.pattern ?? ''}${where})`;
  },
  ruleContent(input) {
    // An absolute pattern ignores "path" and searches from its own static prefix, so judge that directory.
    const pattern = typeof input?.pattern === 'string' ? input.pattern.trim() : '';
    if (pattern && path.isAbsolute(expandHome(pattern))) return splitPattern(pattern, '/').base;
    return input?.path || undefined;
  },
  validate(input) {
    if (!input || typeof input.pattern !== 'string' || !input.pattern.trim()) return 'pattern is required';
    return undefined;
  },
  async call(input, ctx): Promise<ToolResult> {
    noteContext(ctx);
    const cwd = ctx.getCwd();
    const searchRoot = input.path && input.path !== 'undefined' && input.path !== 'null' ? resolvePath(input.path, cwd) : cwd;
    const st = statOrNull(searchRoot);
    if (!st) return errorResult(`Directory does not exist: ${searchRoot}`);
    if (!st.isDirectory()) return errorResult(`Not a directory: ${searchRoot}. Pass a directory as "path".`);

    const { base, glob } = splitPattern(input.pattern.trim(), searchRoot);
    const baseSt = statOrNull(base);
    if (!baseSt?.isDirectory()) return { content: 'No files found', display: { summary: 'No files found' } };

    let isMatch: (p: string) => boolean;
    try {
      isMatch = picomatch(glob, { dot: true });
    } catch (e) {
      return errorResult(`Invalid glob pattern: ${(e as Error).message}`);
    }

    const matches: Array<{ abs: string; mtime: number }> = [];
    for await (const entry of walk(base, { signal: ctx.signal })) {
      if (isMatch(entry.rel)) {
        let mtime = 0;
        try {
          mtime = (await fs.promises.stat(entry.abs)).mtimeMs;
        } catch {
          continue;
        }
        matches.push({ abs: entry.abs, mtime });
      }
    }
    if (ctx.signal?.aborted) return errorResult('Search interrupted', 'Interrupted');
    if (matches.length === 0) return { content: 'No files found', display: { summary: 'No files found' } };

    matches.sort((a, b) => b.mtime - a.mtime || a.abs.localeCompare(b.abs));
    const shown = matches.slice(0, GLOB_LIMIT);
    let content = shown.map((m) => m.abs).join('\n');
    if (matches.length > GLOB_LIMIT) {
      content += `\n\n(Showing the ${GLOB_LIMIT} most recently modified of ${matches.length} matches. Use a more specific pattern or path to narrow the results.)`;
    }
    return {
      content,
      display: { summary: `Found ${matches.length} file${matches.length === 1 ? '' : 's'}`, body: shown.map((m) => displayPath(m.abs)).join('\n') },
    };
  },
};
