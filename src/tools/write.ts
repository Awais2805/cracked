import * as fs from 'node:fs';
import type { PermissionRequest, Tool, ToolContext, ToolResult } from '../types.js';
import {
  checkReadState,
  countLines,
  diffSummary,
  displayPath,
  errorResult,
  noteContext,
  plural,
  recordRead,
  relativeForDisplay,
  resolvePath,
  truncateEnd,
  unifiedDiff,
  writeFileSafe,
} from './util.js';

export interface WriteInput {
  file_path: string;
  content: string;
}

const DESCRIPTION = `Write a file, replacing it entirely if it exists. Parent directories are created as needed.

- Overwriting an existing file requires that you Read it first in this session (and that it has not changed since); otherwise the write is refused.
- Prefer Edit or MultiEdit for changes to existing files: they send only the changed part and are easier to review. Use Write for new files or complete rewrites.
- Do not create files the task does not need. In particular, do not write documentation or README files unless the user asks for them.
- Write the complete file contents; there is no append mode and nothing is merged.
- Do not add emojis to files unless the user asks for them.`;

function plan(input: WriteInput, ctx: ToolContext) {
  const abs = resolvePath(input.file_path, ctx.getCwd());
  let before: string | null = null;
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) return { abs, error: `${abs} is a directory.` } as const;
    const stale = checkReadState(abs, ctx, 'overwrite');
    if (stale) return { abs, error: stale } as const;
    before = fs.readFileSync(abs, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { abs, error: `Cannot access ${abs}: ${(e as Error).message}` } as const;
  }
  return { abs, before } as const;
}

export const writeTool: Tool<WriteInput> = {
  name: 'Write',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file to write (absolute or relative to the working directory).' },
      content: { type: 'string', description: 'The complete contents of the file.' },
    },
    required: ['file_path', 'content'],
    additionalProperties: false,
  },
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  renderCall(input) {
    return `Write(${displayPath(input?.file_path)})`;
  },
  ruleContent(input) {
    return input?.file_path;
  },
  validate(input) {
    if (!input || typeof input.file_path !== 'string' || !input.file_path.trim()) return 'file_path is required';
    if (typeof input.content !== 'string') return 'content is required and must be a string';
    if (/[\\/]$/.test(input.file_path.trim())) return `file_path must name a file, not a directory: ${input.file_path.trim()}`;
    return undefined;
  },
  permissionRequest(input, ctx): PermissionRequest {
    const p = plan(input, ctx);
    const rel = relativeForDisplay(p.abs, ctx.config.cwd);
    const exists = 'error' in p ? fs.existsSync(p.abs) : p.before !== null;
    let detail: string | undefined;
    if (!('error' in p)) detail = exists ? unifiedDiff(rel, p.before ?? '', input.content) : truncateEnd(input.content, 4000);
    return {
      toolName: 'Write',
      input,
      title: exists ? 'Overwrite file' : 'Create file',
      summary: `${rel} (${plural(countLines(input.content), 'line')})`,
      detail,
      suggestedRule: 'Edit',
    };
  },
  async call(input, ctx): Promise<ToolResult> {
    noteContext(ctx);
    const p = plan(input, ctx);
    if ('error' in p) return errorResult(p.error!);
    try {
      writeFileSafe(p.abs, input.content);
    } catch (e) {
      return errorResult(`Failed to write ${p.abs}: ${(e as Error).message}`);
    }
    recordRead(p.abs, ctx);
    const rel = relativeForDisplay(p.abs, ctx.config.cwd);
    const lines = countLines(input.content);
    if (p.before === null) {
      return {
        content: `Created ${p.abs} (${plural(lines, 'line')}).`,
        display: { summary: `Wrote ${plural(lines, 'line')}`, diff: unifiedDiff(rel, '', input.content) },
      };
    }
    const diff = unifiedDiff(rel, p.before, input.content);
    return {
      content: `Overwrote ${p.abs} (${plural(lines, 'line')}).`,
      display: { summary: diff ? diffSummary(diff) : 'No changes', diff },
    };
  },
};
