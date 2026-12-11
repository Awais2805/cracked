import type { PermissionRequest, Tool, ToolContext, ToolResult } from '../types.js';
import { applyEditOps, loadForEdit, type EditOp } from './editCore.js';
import { diffSummary, displayPath, errorResult, noteContext, recordRead, relativeForDisplay, resolvePath, unifiedDiff, writeFileSafe } from './util.js';

export interface MultiEditInput {
  file_path: string;
  edits: EditOp[];
}

const DESCRIPTION = `Make several exact-text replacements in one file in a single, all-or-nothing operation.

- Same rules as Edit for each item: Read the file first, copy old_string exactly (without the line-number prefix), make it unique or set replace_all.
- Edits are applied in order, each one to the result of the previous, so later edits must match the text as it is AFTER the earlier ones. Do not let one edit's old_string overlap text that an earlier edit already changed.
- If any edit fails, nothing is written and the error names the failing edit.
- To create a new file, make the first edit's old_string empty with the full contents as its new_string.
- Prefer this over several Edit calls when changing multiple places in the same file.`;

function plan(input: MultiEditInput, ctx: ToolContext) {
  const abs = resolvePath(input.file_path, ctx.getCwd());
  const loaded = loadForEdit(abs, ctx, 'edit');
  if (!loaded.ok) return { abs, error: loaded.error } as const;
  const res = applyEditOps(loaded.text, input.edits ?? [], abs);
  if (!res.ok) return { abs, error: res.error } as const;
  return { abs, before: loaded.text, after: res.content, replacements: res.replacements } as const;
}

export const multiEditTool: Tool<MultiEditInput> = {
  name: 'MultiEdit',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file to change (absolute or relative to the working directory).' },
      edits: {
        type: 'array',
        minItems: 1,
        description: 'Edits to apply in order.',
        items: {
          type: 'object',
          properties: {
            old_string: { type: 'string', description: 'The exact text to replace.' },
            new_string: { type: 'string', description: 'The replacement text.' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
          },
          required: ['old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
    required: ['file_path', 'edits'],
    additionalProperties: false,
  },
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  renderCall(input) {
    const n = Array.isArray(input?.edits) ? input.edits.length : 0;
    return `MultiEdit(${displayPath(input?.file_path)}, ${n} edit${n === 1 ? '' : 's'})`;
  },
  ruleContent(input) {
    return input?.file_path;
  },
  validate(input) {
    if (!input || typeof input.file_path !== 'string' || !input.file_path.trim()) return 'file_path is required';
    if (!Array.isArray(input.edits) || input.edits.length === 0) return 'edits must be a non-empty array';
    for (let i = 0; i < input.edits.length; i++) {
      const e = input.edits[i];
      if (!e || typeof e.old_string !== 'string' || typeof e.new_string !== 'string') return `Edit ${i + 1}: old_string and new_string must be strings`;
    }
    return undefined;
  },
  permissionRequest(input, ctx): PermissionRequest {
    const p = plan(input, ctx);
    const rel = relativeForDisplay(p.abs, ctx.config.cwd);
    return {
      toolName: 'MultiEdit',
      input,
      title: !('error' in p) && p.before === null ? 'Create file' : 'Edit file',
      summary: `${rel} (${input.edits?.length ?? 0} edits)`,
      detail: 'error' in p ? undefined : unifiedDiff(rel, p.before ?? '', p.after),
      suggestedRule: 'Edit',
    };
  },
  async call(input, ctx): Promise<ToolResult> {
    noteContext(ctx);
    const p = plan(input, ctx);
    if ('error' in p) return errorResult(`${p.error} No changes were written.`);
    try {
      writeFileSafe(p.abs, p.after);
    } catch (e) {
      return errorResult(`Failed to write ${p.abs}: ${(e as Error).message}`);
    }
    recordRead(p.abs, ctx);
    const rel = relativeForDisplay(p.abs, ctx.config.cwd);
    const diff = unifiedDiff(rel, p.before ?? '', p.after);
    const n = input.edits.length;
    return {
      content: `${p.before === null ? 'Created' : 'Updated'} ${p.abs}: applied ${n} edit${n === 1 ? '' : 's'} (${p.replacements} replacement${p.replacements === 1 ? '' : 's'}).`,
      display: { summary: diffSummary(diff), diff },
    };
  },
};
