import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ImageBlock, TextBlock, Tool, ToolContext, ToolResult } from '../types.js';
import { displayPath, errorResult, looksBinary, noteContext, numberLines, plural, resolvePath, stripAnsi, truncateEnd } from './util.js';

export interface ReadInput {
  file_path: string;
  offset?: number;
  limit?: number;
}

export const READ_DEFAULT_LIMIT = 2000;
export const READ_MAX_LINE = 2000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_BYTES = 50 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 250_000;

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const DESCRIPTION = `Read a file from the local filesystem.

- "file_path" may be absolute or relative to the current working directory. Read any file the user points you to; if it does not exist you get an error, which is fine.
- Text is returned with line numbers in \`cat -n\` style (line number, a tab, then the line). The numbers are NOT part of the file: never include them in old_string/new_string when editing.
- By default up to ${READ_DEFAULT_LIMIT} lines are returned from the start. For long files pass "offset" (1-based line to start at) and "limit" (number of lines); otherwise read the whole file. Lines longer than ${READ_MAX_LINE} characters are cut.
- Images (PNG, JPEG, GIF, WebP) are returned as images you can see. Jupyter notebooks (.ipynb) are shown cell by cell with their outputs. PDFs are converted to text.
- Directories cannot be read; use LS (or Bash \`ls\`) for those.
- You must Read a file before you Edit or overwrite it. Reading several files that you expect to need in one turn, as parallel calls, is encouraged.
- Screenshots or other files the user mentions by path can be viewed with this tool.`;

/** Identify an image from its magic bytes; the extension alone is not trusted. */
function sniffImage(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return undefined;
}

/** Decode file bytes as text, honouring UTF-8 and UTF-16 byte order marks. Returns undefined for binary data. */
function decodeText(buf: Buffer): string | undefined {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2, buf.length - (buf.length % 2)).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const le = Buffer.from(buf.subarray(2, buf.length - (buf.length % 2)));
    return le.swap16().toString('utf16le');
  }
  if (looksBinary(buf)) return undefined;
  const text = buf.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function textResult(text: string, summary: string): ToolResult {
  return { content: text, display: { summary } };
}

function readNotebook(raw: string, abs: string): string {
  let nb: any;
  try {
    nb = JSON.parse(raw);
  } catch (e) {
    throw new Error(`Could not parse notebook ${abs}: ${(e as Error).message}`);
  }
  const cells: any[] = Array.isArray(nb?.cells) ? nb.cells : [];
  const lang = nb?.metadata?.language_info?.name ?? nb?.metadata?.kernelspec?.language ?? 'python';
  const joinSrc = (s: unknown) => (Array.isArray(s) ? s.join('') : typeof s === 'string' ? s : '');
  const parts: string[] = [`Notebook ${abs} (${cells.length} cell${cells.length === 1 ? '' : 's'}, language: ${lang})`];
  cells.forEach((cell, i) => {
    const id = typeof cell?.id === 'string' ? cell.id : `cell-${i}`;
    const type = cell?.cell_type ?? 'code';
    parts.push(`\n<cell index="${i}" id="${id}" type="${type}">`);
    parts.push(joinSrc(cell?.source));
    const outputs: any[] = Array.isArray(cell?.outputs) ? cell.outputs : [];
    for (const out of outputs) {
      if (out?.output_type === 'stream') {
        parts.push(`<output stream="${out.name ?? 'stdout'}">\n${truncateEnd(joinSrc(out.text), 10_000)}\n</output>`);
      } else if (out?.output_type === 'error') {
        const tb = Array.isArray(out.traceback) ? stripAnsi(out.traceback.join('\n')) : '';
        parts.push(`<output error="${out.ename ?? 'Error'}">\n${out.evalue ?? ''}\n${truncateEnd(tb, 10_000)}\n</output>`);
      } else if (out?.data) {
        const data = out.data;
        if (data['text/plain'] !== undefined) parts.push(`<output>\n${truncateEnd(joinSrc(data['text/plain']), 10_000)}\n</output>`);
        else if (data['text/markdown'] !== undefined) parts.push(`<output>\n${truncateEnd(joinSrc(data['text/markdown']), 10_000)}\n</output>`);
        const imgs = Object.keys(data).filter((k) => k.startsWith('image/'));
        if (imgs.length) parts.push(`<output>[${imgs.join(', ')} output omitted]</output>`);
      }
    }
    parts.push('</cell>');
  });
  return parts.join('\n');
}

function runPdftotext(abs: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('pdftotext', ['-layout', '-enc', 'UTF-8', abs, '-'], { maxBuffer: 64 * 1024 * 1024, signal, timeout: 60_000 }, (err, stdout) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') reject(new Error('Reading PDFs needs the `pdftotext` program (poppler-utils), which is not installed.'));
        else reject(new Error(`pdftotext failed: ${err.message}`));
        return;
      }
      resolve(stdout);
    });
  });
}

function windowBounds(offset: number | undefined, limit: number | undefined): { start: number; count: number } {
  return {
    start: Math.max(1, Math.floor(offset ?? 1)),
    count: Math.max(1, Math.floor(limit ?? READ_DEFAULT_LIMIT)),
  };
}

/**
 * Number the lines of a window, stopping before the output would exceed MAX_OUTPUT_CHARS (at least
 * one line is always shown), so the "continue at" offset never skips lines that were cut off.
 */
function formatWindow(slice: string[], start: number, total: number, abs: string): { body: string; shown: number } {
  if (start > total) {
    return {
      body: `<notice>The file ${abs} has ${plural(total, 'line')}; offset ${start} is past the end. Use a smaller offset.</notice>`,
      shown: 0,
    };
  }
  const out: string[] = [];
  let size = 0;
  for (let i = 0; i < slice.length; i++) {
    const numbered = numberLines([slice[i]!], start + i, READ_MAX_LINE);
    if (out.length > 0 && size + 1 + numbered.length > MAX_OUTPUT_CHARS) break;
    out.push(numbered);
    size += numbered.length + 1;
  }
  let body = out.join('\n');
  const end = start + out.length - 1;
  if (end < total || start > 1) {
    const cut = out.length < slice.length ? ' Output was limited by size.' : '';
    body += `\n\n<notice>Showing lines ${start}-${end} of ${total}.${cut}${end < total ? ` Use offset=${end + 1} to continue reading.` : ''}</notice>`;
  }
  return { body, shown: out.length };
}

function windowLines(text: string, offset: number | undefined, limit: number | undefined, abs: string): { body: string; shown: number; total: number } {
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  const { start, count } = windowBounds(offset, limit);
  const w = formatWindow(lines.slice(start - 1, start - 1 + count), start, total, abs);
  return { ...w, total };
}

/**
 * Line window of a file too large to load whole: streams it, keeping only the requested lines
 * (each capped in bytes) and counting the rest. Line semantics match windowLines.
 */
async function streamWindow(abs: string, offset: number | undefined, limit: number | undefined, signal?: AbortSignal): Promise<{ body: string; shown: number; total: number }> {
  const { start, count } = windowBounds(offset, limit);
  const last = start + count - 1;
  const maxBytes = READ_MAX_LINE * 4 + 4;
  const slice: string[] = [];
  let lineNo = 1;
  let parts: Buffer[] = [];
  let partBytes = 0;
  let pending = false; // bytes seen on the current (unterminated) line
  const keep = (b: Buffer) => {
    if (lineNo < start || lineNo > last || partBytes >= maxBytes) return;
    const piece = b.subarray(0, maxBytes - partBytes);
    parts.push(piece);
    partBytes += piece.length;
  };
  const finish = () => {
    if (lineNo >= start && lineNo <= last) {
      let line = Buffer.concat(parts).toString('utf8');
      if (lineNo === 1 && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
      slice.push(line);
    }
    parts = [];
    partBytes = 0;
    lineNo++;
  };
  const stream = fs.createReadStream(abs, { signal });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let pos = 0;
    while (pos < chunk.length) {
      const nl = chunk.indexOf(0x0a, pos);
      if (nl === -1) {
        keep(chunk.subarray(pos));
        pending = true;
        break;
      }
      keep(chunk.subarray(pos, nl));
      pending = false;
      finish();
      pos = nl + 1;
    }
  }
  if (pending) finish();
  const total = lineNo - 1;
  const w = formatWindow(slice, start, total, abs);
  return { ...w, total };
}

async function readHead(abs: string, bytes: number): Promise<Buffer> {
  const fh = await fs.promises.open(abs, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export const readTool: Tool<ReadInput> = {
  name: 'Read',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file to read (absolute or relative to the working directory).' },
      offset: { type: 'number', description: '1-based line number to start reading from. Only needed for large files.' },
      limit: { type: 'number', description: `Number of lines to read (default ${READ_DEFAULT_LIMIT}). Only needed for large files.` },
    },
    required: ['file_path'],
    additionalProperties: false,
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  renderCall(input) {
    const range =
      input?.offset || input?.limit
        ? `:${input.offset ?? 1}${input.limit ? `-${(input.offset ?? 1) + input.limit - 1}` : ''}`
        : '';
    return `Read(${displayPath(input?.file_path)}${range})`;
  },
  ruleContent(input) {
    return input?.file_path;
  },
  validate(input) {
    if (!input || typeof input.file_path !== 'string' || !input.file_path.trim()) return 'file_path is required';
    for (const k of ['offset', 'limit'] as const) {
      const v = input[k];
      if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) return `${k} must be a non-negative number`;
    }
    return undefined;
  },
  async call(input, ctx: ToolContext): Promise<ToolResult> {
    noteContext(ctx);
    const abs = resolvePath(input.file_path, ctx.getCwd());
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(abs);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // Suggest a near-miss in the same directory, if any.
        let hint = '';
        try {
          const dir = path.dirname(abs);
          const base = path.basename(abs).toLowerCase();
          const stem = base.replace(/\.[^.]+$/, '');
          const near = fs.readdirSync(dir).find((n) => n.toLowerCase() === base || n.toLowerCase().replace(/\.[^.]+$/, '') === stem);
          if (near) hint = ` Did you mean ${path.join(dir, near)}?`;
        } catch {
          /* ignore */
        }
        return errorResult(`File does not exist: ${abs}.${hint} Current working directory: ${ctx.getCwd()}`, 'File not found');
      }
      return errorResult(`Cannot access ${abs}: ${(e as Error).message}`);
    }
    if (st.isDirectory()) return errorResult(`${abs} is a directory, not a file. Use LS to list its contents.`, 'Is a directory');
    if (!st.isFile()) return errorResult(`${abs} is not a regular file.`);

    const ext = path.extname(abs).toLowerCase();

    // Images
    const media = IMAGE_TYPES[ext];
    if (media) {
      if (st.size > MAX_IMAGE_BYTES) {
        return errorResult(`Image ${abs} is ${(st.size / 1024 / 1024).toFixed(1)} MB, above the ${MAX_IMAGE_BYTES / 1024 / 1024} MB limit. Resize it first (e.g. with ImageMagick via Bash).`);
      }
      const data = await fs.promises.readFile(abs);
      const actual = sniffImage(data);
      if (!actual) {
        return errorResult(`${abs} is ${data.length === 0 ? 'empty' : 'not a valid PNG, JPEG, GIF or WebP image'}, so it cannot be shown as an image. Use Bash (e.g. \`file\`) to inspect it.`, 'Invalid image');
      }
      ctx.readFileState.set(abs, st.mtimeMs);
      const blocks: Array<TextBlock | ImageBlock> = [
        { type: 'text', text: `Image file ${abs} (${actual}, ${(st.size / 1024).toFixed(1)} KB)` },
        { type: 'image', source: { type: 'base64', media_type: actual, data: data.toString('base64') } },
      ];
      return { content: blocks, display: { summary: `Read image (${(st.size / 1024).toFixed(1)} KB)` } };
    }

    // PDFs
    if (ext === '.pdf') {
      try {
        const text = await runPdftotext(abs, ctx.signal);
        ctx.readFileState.set(abs, st.mtimeMs);
        if (!text.trim()) return textResult(`<notice>${abs} contains no extractable text (it may be a scanned PDF).</notice>`, 'No text in PDF');
        // pdftotext ends every page (including the last) with a form feed.
        const body = text.replace(/\f\s*$/, '');
        const pages = body.split('\f').length;
        const w = windowLines(body.replace(/\f/g, '\n'), input.offset, input.limit, abs);
        return textResult(`PDF ${abs} (${pages} page${pages === 1 ? '' : 's'})\n${w.body}`, `Read ${w.shown} lines from PDF`);
      } catch (e) {
        return errorResult((e as Error).message);
      }
    }

    if (st.size > MAX_TEXT_BYTES) {
      if (ext === '.ipynb') {
        return errorResult(`${abs} is ${(st.size / 1024 / 1024).toFixed(0)} MB, too large to read. Use Grep to search it or Bash (head/tail/sed -n) to view parts of it.`);
      }
      // Too large to load whole: stream it and keep only the requested lines.
      if (looksBinary(await readHead(abs, 8000))) {
        return errorResult(`${abs} appears to be a binary file and cannot be shown as text. Use Bash (e.g. \`file\`, \`xxd | head\`) to inspect it.`, 'Binary file');
      }
      try {
        const w = await streamWindow(abs, input.offset, input.limit, ctx.signal);
        ctx.readFileState.set(abs, st.mtimeMs);
        return textResult(w.body, `Read ${plural(w.shown, 'line')}`);
      } catch (e) {
        return errorResult(`Cannot read ${abs}: ${(e as Error).message}`);
      }
    }
    const buf = await fs.promises.readFile(abs);

    // Notebooks
    if (ext === '.ipynb') {
      try {
        const text = readNotebook(decodeText(buf) ?? buf.toString('utf8'), abs);
        ctx.readFileState.set(abs, st.mtimeMs);
        const cells = (text.match(/<cell index=/g) ?? []).length;
        return textResult(truncateEnd(text, MAX_OUTPUT_CHARS), `Read notebook (${plural(cells, 'cell')})`);
      } catch (e) {
        return errorResult((e as Error).message);
      }
    }

    const decoded = decodeText(buf);
    if (decoded === undefined) {
      return errorResult(`${abs} appears to be a binary file and cannot be shown as text. Use Bash (e.g. \`file\`, \`xxd | head\`) to inspect it.`, 'Binary file');
    }

    ctx.readFileState.set(abs, st.mtimeMs);
    const text = decoded;
    if (text.length === 0) {
      return textResult(`<notice>The file ${abs} exists but is empty.</notice>`, 'Empty file');
    }
    const w = windowLines(text, input.offset, input.limit, abs);
    return textResult(w.body, `Read ${plural(w.shown, 'line')}`);
  },
};
