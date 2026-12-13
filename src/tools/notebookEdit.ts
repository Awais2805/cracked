import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { PermissionRequest, Tool, ToolContext, ToolResult } from '../types.js';
import { checkReadState, displayPath, errorResult, noteContext, recordRead, relativeForDisplay, resolvePath, truncateEnd, writeFileSafe } from './util.js';

export interface NotebookEditInput {
  notebook_path: string;
  cell_id?: string;
  new_source?: string;
  cell_type?: 'code' | 'markdown';
  edit_mode?: 'replace' | 'insert' | 'delete';
}

const DESCRIPTION = `Change a Jupyter notebook (.ipynb) cell: replace its source, insert a new cell, or delete one.

- Read the notebook first; the Read output shows each cell's index and id.
- "cell_id" identifies the cell by its id, or by its 0-based index (e.g. "3" or "cell-3").
- "edit_mode": "replace" (default) sets the cell's source to "new_source"; "insert" adds a new cell AFTER the given cell (or at the very top when cell_id is omitted) and needs "cell_type"; "delete" removes the cell.
- Replacing a code cell clears its outputs and execution count, since they no longer match the code.
- Use this instead of Edit/Write for notebooks so the JSON structure stays valid.`;

function toSourceLines(src: string): string[] {
  if (!src) return [];
  const parts = src.split('\n');
  return parts.map((p, i) => (i < parts.length - 1 ? p + '\n' : p)).filter((p, i, arr) => !(i === arr.length - 1 && p === ''));
}

function findCell(cells: any[], cellId: string): number {
  const byId = cells.findIndex((c) => c && c.id === cellId);
  if (byId !== -1) return byId;
  const m = /^(?:cell-)?(\d+)$/.exec(cellId.trim());
  if (m) {
    const idx = Number(m[1]);
    if (idx >= 0 && idx < cells.length) return idx;
  }
  return -1;
}

function newCellId(cells: any[]): string {
  for (;;) {
    const id = randomBytes(4).toString('hex');
    if (!cells.some((c) => c?.id === id)) return id;
  }
}

interface Planned {
  abs: string;
  before: string;
  after: string;
  message: string;
}

function plan(input: NotebookEditInput, ctx: ToolContext): Planned | { abs: string; error: string } {
  const abs = resolvePath(input.notebook_path, ctx.getCwd());
  if (!abs.toLowerCase().endsWith('.ipynb')) return { abs, error: `${abs} is not a .ipynb notebook. Use Edit for other files.` };
  let raw: string;
  try {
    raw = fs.readFileSync(abs, 'utf8');
  } catch (e) {
    return { abs, error: `Cannot read notebook ${abs}: ${(e as Error).message}` };
  }
  const stale = checkReadState(abs, ctx, 'edit');
  if (stale) return { abs, error: stale };
  let nb: any;
  try {
    nb = JSON.parse(raw);
  } catch (e) {
    return { abs, error: `Notebook ${abs} is not valid JSON: ${(e as Error).message}` };
  }
  if (!nb || !Array.isArray(nb.cells)) return { abs, error: `Notebook ${abs} has no cells array.` };
  const cells: any[] = nb.cells;
  const mode = input.edit_mode ?? 'replace';
  const supportsIds = (nb.nbformat ?? 4) > 4 || ((nb.nbformat ?? 4) === 4 && (nb.nbformat_minor ?? 0) >= 5);
  let message: string;

  if (mode === 'insert') {
    const type = input.cell_type;
    if (type !== 'code' && type !== 'markdown') return { abs, error: 'cell_type ("code" or "markdown") is required when inserting a cell.' };
    let at = 0;
    if (input.cell_id !== undefined && input.cell_id !== '') {
      const idx = findCell(cells, String(input.cell_id));
      if (idx === -1) return { abs, error: `Cell "${input.cell_id}" was not found in ${abs}.` };
      at = idx + 1;
    }
    const cell: any = { cell_type: type, metadata: {}, source: toSourceLines(input.new_source ?? '') };
    if (supportsIds || cells.some((c) => typeof c?.id === 'string')) cell.id = newCellId(cells);
    if (type === 'code') {
      cell.execution_count = null;
      cell.outputs = [];
    }
    cells.splice(at, 0, cell);
    message = `Inserted a new ${type} cell at index ${at}${cell.id ? ` (id ${cell.id})` : ''}.`;
  } else {
    if (input.cell_id === undefined || input.cell_id === '') return { abs, error: `cell_id is required for ${mode}.` };
    const idx = findCell(cells, String(input.cell_id));
    if (idx === -1) return { abs, error: `Cell "${input.cell_id}" was not found in ${abs}.` };
    if (mode === 'delete') {
      cells.splice(idx, 1);
      message = `Deleted cell ${idx}.`;
    } else if (mode === 'replace') {
      if (typeof input.new_source !== 'string') return { abs, error: 'new_source is required to replace a cell.' };
      const cell = cells[idx];
      cell.source = toSourceLines(input.new_source);
      if (input.cell_type && input.cell_type !== cell.cell_type) {
        cell.cell_type = input.cell_type;
        if (input.cell_type === 'markdown') {
          delete cell.outputs;
          delete cell.execution_count;
        } else {
          // nbformat forbids attachments on code cells; Jupyter rejects such a notebook as invalid.
          delete cell.attachments;
        }
      }
      if (cell.cell_type === 'code') {
        cell.outputs = [];
        cell.execution_count = null;
      }
      message = `Replaced the source of cell ${idx}.`;
    } else {
      return { abs, error: `Unknown edit_mode "${mode}". Use replace, insert or delete.` };
    }
  }
  // Keep the file's own layout: indentation (spaces, tabs or none), line endings and final newline.
  const layout = /^\{(\r?\n)([ \t]+)"/.exec(raw);
  const compact = !layout && !/^\s*\{\s*\r?\n/.test(raw);
  const eol = layout?.[1] ?? (raw.includes('\r\n') ? '\r\n' : '\n');
  let after = compact ? JSON.stringify(nb) : JSON.stringify(nb, null, layout?.[2] ?? 1);
  if (eol === '\r\n') after = after.replace(/\n/g, '\r\n');
  if (raw === '' || /\r?\n$/.test(raw)) after += eol;
  return { abs, before: raw, after, message };
}

export const notebookEditTool: Tool<NotebookEditInput> = {
  name: 'NotebookEdit',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      notebook_path: { type: 'string', description: 'Path of the .ipynb file (absolute or relative to the working directory).' },
      cell_id: { type: 'string', description: 'Id of the cell, or its 0-based index. For insert, the new cell goes after it.' },
      new_source: { type: 'string', description: 'The new source of the cell (not needed for delete).' },
      cell_type: { type: 'string', enum: ['code', 'markdown'], description: 'Cell type; required for insert.' },
      edit_mode: { type: 'string', enum: ['replace', 'insert', 'delete'], description: 'replace (default), insert or delete.' },
    },
    required: ['notebook_path'],
    additionalProperties: false,
  },
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  renderCall(input) {
    const mode = input?.edit_mode ?? 'replace';
    return `NotebookEdit(${displayPath(input?.notebook_path)}, ${mode}${input?.cell_id !== undefined ? ` ${input.cell_id}` : ''})`;
  },
  ruleContent(input) {
    return input?.notebook_path;
  },
  validate(input) {
    if (!input || typeof input.notebook_path !== 'string' || !input.notebook_path.trim()) return 'notebook_path is required';
    if (input.edit_mode && !['replace', 'insert', 'delete'].includes(input.edit_mode)) return 'edit_mode must be replace, insert or delete';
    return undefined;
  },
  permissionRequest(input, ctx): PermissionRequest {
    const p = plan(input, ctx);
    return {
      toolName: 'NotebookEdit',
      input,
      title: 'Edit notebook',
      summary: `${relativeForDisplay(p.abs, ctx.config.cwd)}: ${'error' in p ? (input.edit_mode ?? 'replace') : p.message}`,
      detail: input.new_source ? truncateEnd(input.new_source, 4000) : undefined,
      suggestedRule: 'Edit',
    };
  },
  async call(input, ctx): Promise<ToolResult> {
    noteContext(ctx);
    const p = plan(input, ctx);
    if ('error' in p) return errorResult(p.error);
    try {
      writeFileSafe(p.abs, p.after);
    } catch (e) {
      return errorResult(`Failed to write ${p.abs}: ${(e as Error).message}`);
    }
    recordRead(p.abs, ctx);
    return { content: `${p.message} Saved ${p.abs}.`, display: { summary: p.message } };
  },
};
