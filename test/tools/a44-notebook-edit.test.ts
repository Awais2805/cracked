import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readTool } from '../../src/tools/read.js';
import { notebookEditTool } from '../../src/tools/notebookEdit.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

function baseNb(cells: any[]): any {
  return { cells, metadata: { kernelspec: { name: 'python3' } }, nbformat: 4, nbformat_minor: 5 };
}

async function setup(content: string) {
  const f = path.join(dir, 'n.ipynb');
  fs.writeFileSync(f, content);
  const ctx = makeCtx(dir);
  const r = await readTool.call({ file_path: f }, ctx);
  expect(r.isError).toBeFalsy();
  return { f, ctx };
}

describe('a44 NotebookEdit formatting preservation', () => {
  it('keeps CRLF line endings and 2-space indentation', async () => {
    const nb = baseNb([
      { cell_type: 'code', execution_count: 1, id: 'a', metadata: {}, outputs: [], source: ['x = 1'] },
      { cell_type: 'markdown', id: 'b', metadata: {}, source: ['# hi'] },
    ]);
    const original = JSON.stringify(nb, null, 2).replace(/\n/g, '\r\n') + '\r\n';
    const { f, ctx } = await setup(original);
    const r = await notebookEditTool.call({ notebook_path: f, cell_id: 'b', new_source: '# bye' }, ctx);
    expect(r.isError).toBeFalsy();
    const saved = fs.readFileSync(f, 'utf8');
    expect(saved).toBe(original.replace('# hi', '# bye'));
  });

  it('keeps tab indentation', async () => {
    const nb = baseNb([{ cell_type: 'markdown', id: 'b', metadata: {}, source: ['# hi'] }]);
    const original = JSON.stringify(nb, null, '\t') + '\n';
    const { f, ctx } = await setup(original);
    await notebookEditTool.call({ notebook_path: f, cell_id: 'b', new_source: '# bye' }, ctx);
    expect(fs.readFileSync(f, 'utf8')).toBe(original.replace('# hi', '# bye'));
  });

  it('keeps a compact single-line notebook compact and without a trailing newline', async () => {
    const nb = baseNb([{ cell_type: 'markdown', id: 'b', metadata: {}, source: ['# hi'] }]);
    const original = JSON.stringify(nb);
    const { f, ctx } = await setup(original);
    await notebookEditTool.call({ notebook_path: f, cell_id: 'b', new_source: '# bye' }, ctx);
    expect(fs.readFileSync(f, 'utf8')).toBe(original.replace('# hi', '# bye'));
  });

  it('keeps the standard Jupyter 1-space format byte for byte', async () => {
    const nb = baseNb([{ cell_type: 'markdown', id: 'b', metadata: {}, source: ['# hi'] }]);
    const original = JSON.stringify(nb, null, 1) + '\n';
    const { f, ctx } = await setup(original);
    await notebookEditTool.call({ notebook_path: f, cell_id: 'b', new_source: '# bye' }, ctx);
    expect(fs.readFileSync(f, 'utf8')).toBe(original.replace('# hi', '# bye'));
  });
});

describe('a44 NotebookEdit cell type changes', () => {
  it('drops markdown attachments when a cell becomes a code cell', async () => {
    const nb = baseNb([
      { attachments: { 'img.png': { 'image/png': 'AAAA' } }, cell_type: 'markdown', id: 'm', metadata: {}, source: ['![x](attachment:img.png)'] },
    ]);
    const { f, ctx } = await setup(JSON.stringify(nb, null, 1) + '\n');
    const r = await notebookEditTool.call({ notebook_path: f, cell_id: 'm', cell_type: 'code', new_source: 'print(1)' }, ctx);
    expect(r.isError).toBeFalsy();
    const cell = JSON.parse(fs.readFileSync(f, 'utf8')).cells[0];
    expect(cell.cell_type).toBe('code');
    expect(cell.attachments).toBeUndefined();
    expect(cell.outputs).toEqual([]);
    expect(cell.execution_count).toBeNull();
    expect(cell.id).toBe('m');
  });

  it('clears outputs and execution count when a code cell becomes markdown', async () => {
    const nb = baseNb([{ cell_type: 'code', execution_count: 4, id: 'c', metadata: { tags: ['t'] }, outputs: [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }], source: ['print(1)'] }]);
    const { f, ctx } = await setup(JSON.stringify(nb, null, 1) + '\n');
    await notebookEditTool.call({ notebook_path: f, cell_id: '0', cell_type: 'markdown', new_source: 'text' }, ctx);
    const cell = JSON.parse(fs.readFileSync(f, 'utf8')).cells[0];
    expect(cell).toEqual({ cell_type: 'markdown', id: 'c', metadata: { tags: ['t'] }, source: ['text'] });
  });
});

describe('a44 NotebookEdit ids, indexes and sources', () => {
  it('addresses cells without ids by the cell-N name that Read shows', async () => {
    const nb = { cells: [{ cell_type: 'markdown', metadata: {}, source: 'a' }, { cell_type: 'markdown', metadata: {}, source: 'b' }], metadata: {}, nbformat: 4, nbformat_minor: 4 };
    const { f, ctx } = await setup(JSON.stringify(nb, null, 1) + '\n');
    const read = text((await readTool.call({ file_path: f }, ctx)).content);
    expect(read).toContain('id="cell-1"');
    await notebookEditTool.call({ notebook_path: f, cell_id: 'cell-1', new_source: 'B\nC\n' }, ctx);
    const saved = JSON.parse(fs.readFileSync(f, 'utf8'));
    expect(saved.cells[0].source).toBe('a');
    expect(saved.cells[1].source).toEqual(['B\n', 'C\n']);
    // nbformat 4.4 without ids: inserted cells get no id
    await notebookEditTool.call({ notebook_path: f, edit_mode: 'insert', cell_type: 'code', new_source: 'x' }, ctx);
    const s2 = JSON.parse(fs.readFileSync(f, 'utf8'));
    expect(s2.cells[0]).toEqual({ cell_type: 'code', metadata: {}, source: ['x'], execution_count: null, outputs: [] });
  });

  it('reports a missing cell without touching the file', async () => {
    const original = JSON.stringify(baseNb([{ cell_type: 'markdown', id: 'a', metadata: {}, source: [] }]), null, 1) + '\n';
    const { f, ctx } = await setup(original);
    const r = await notebookEditTool.call({ notebook_path: f, cell_id: '5', edit_mode: 'delete' }, ctx);
    expect(r.isError).toBe(true);
    expect(fs.readFileSync(f, 'utf8')).toBe(original);
  });
});
