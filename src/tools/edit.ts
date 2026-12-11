import type { PermissionRequest, Tool, ToolContext, ToolResult } from '../types.js';
import { applyEditOps, loadForEdit, snippetAround } from './editCore.js';
import { diffSummary, displayPath, errorResult, noteContext, recordRead, relativeForDisplay, resolvePath, unifiedDiff, writeFileSafe } from './util.js';

export interface EditInput {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

const DESCRIPTION = `Replace exact text in a file.

- Read the file first: an edit is refused if the file has not been read in this session, or if it changed on disk since you read it.
- "old_string" must match the file exactly, including indentation, whitespace and line breaks. Copy it from the Read output WITHOUT the line-number prefix (everything up to and including the tab).
- The edit fails if old_string appears more than once. Add a few surrounding lines to make it unique, or set "replace_all": true to change every occurrence (useful for renaming a variable throughout a file).
- "new_string" must differ from old_string. Keep the file's existing style and indentation.
- To create a new file, pass an empty old_string and the full contents as new_string (Write also works).
- Make several changes to one file with MultiEdit; for many separate small edits, keep each old_string minimal but unique.
- Windows (CRLF) line endings are preserved automatically; write old_string/new_string with normal newlines.
- Prefer editing existing files over creating new ones, and do not add emojis unless the user asks for them.`;

function plan(input: EditInput, ctx: ToolContext) {
  const abs = resolvePath(input.file_path, ctx.getCwd());
  const loaded = loadForEdit(abs, ctx, 'edit');
  if (!loaded.ok) return { abs, error: loaded.error } as const;
  const res = applyEditOps(loaded.text, [{ old_string: input.old_string, new_string: input.new_string, replace_all: !!input.replace_all }], abs);
  if (!res.ok) return { abs, error: res.error } as const;
  return { abs, before: loaded.text, after: res.content, replacements: res.replacements, span: res.lastSpan } as const;
}

export const editTool: Tool<EditInput> = {
  name: 'Edit',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file to change (absolute or relative to the working directory).' },
      old_string: { type: 'string', description: 'The exact text to replace (empty to create a new file).' },
      new_string: { type: 'string', description: 'The replacement text.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence of old_string instead of requiring a unique match (default false).' },
    },
    required: ['file_path', 'old_string', 'new_string'],
    additionalProperties: false,
  },
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  renderCall(input) {
    return `Edit(${displayPath(input?.file_path)})`;
  },
  ruleContent(input) {
    return input?.file_path;
  },
  validate(input) {
    if (!input || typeof input.file_path !== 'string' || !input.file_path.trim()) return 'file_path is required';
    if (typeof input.old_string !== 'string') return 'old_string is required (use an empty string to create a file)';
    if (typeof input.new_string !== 'string') return 'new_string is required';
    if (input.old_string === input.new_string) return 'old_string and new_string are identical, so there is nothing to change.';
    return undefined;
  },
  permissionRequest(input, ctx): PermissionRequest {
    const p = plan(input, ctx);
    const rel = relativeForDisplay(p.abs, ctx.config.cwd);
    const isNew = !('error' in p) && p.before === null;
    return {
      toolName: 'Edit',
      input,
      title: isNew ? 'Create file' : 'Edit file',
      summary: rel,
      detail: 'error' in p ? undefined : unifiedDiff(rel, p.before ?? '', p.after),
      suggestedRule: 'Edit',
    };
  },
  async call(input, ctx): Promise<ToolResult> {
    noteContext(ctx);
    const p = plan(input, ctx);
    if ('error' in p) return errorResult(p.error!);
    try {
      writeFileSafe(p.abs, p.after);
    } catch (e) {
      return errorResult(`Failed to write ${p.abs}: ${(e as Error).message}`);
    }
    recordRead(p.abs, ctx);
    const rel = relativeForDisplay(p.abs, ctx.config.cwd);
    const diff = unifiedDiff(rel, p.before ?? '', p.after);
    if (p.before === null) {
      return {
        content: `Created ${p.abs}.`,
        display: { summary: diffSummary(diff), diff },
      };
    }
    const snippet = input.replace_all ? '' : snippetAround(p.after, p.span);
    const what = input.replace_all ? `replaced ${p.replacements} occurrence${p.replacements === 1 ? '' : 's'}` : 'edit applied';
    return {
      content: `Updated ${p.abs} (${what}).${snippet ? `\nThe changed region now reads:\n${snippet}` : ''}`,
      display: { summary: diffSummary(diff), diff },
    };
  },
};
