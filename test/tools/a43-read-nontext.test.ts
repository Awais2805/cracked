import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readTool } from '../../src/tools/read.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

const dir = makeTempDir('cracked-a43-');
afterAll(() => removeDir(dir));

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

function makePdf(pages: string[]): string {
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${3 + 2 * i} 0 R`).join(' ');
  const font = 3 + 2 * pages.length;
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  pages.forEach((t, i) => {
    const s = `BT /F1 12 Tf 72 720 Td (${t}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + 2 * i} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`);
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  });
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n';
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return out;
}

let hasPdftotext = true;
try {
  execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
} catch {
  hasPdftotext = false;
}

describe('a43 Read: PDFs', () => {
  it.skipIf(!hasPdftotext)('counts pages correctly and adds no phantom trailing line', async () => {
    fs.writeFileSync(path.join(dir, 'one.pdf'), makePdf(['Hello']));
    fs.writeFileSync(path.join(dir, 'three.pdf'), makePdf(['Alpha', 'Beta', 'Gamma']));
    const ctx = makeCtx(dir);
    const one = text((await readTool.call({ file_path: 'one.pdf' }, ctx)).content);
    expect(one).toMatch(/\(1 page\)/);
    expect(one).not.toMatch(/\s+2\t/);
    const three = text((await readTool.call({ file_path: 'three.pdf' }, ctx)).content);
    expect(three).toMatch(/\(3 pages\)/);
    expect(three).toContain('Gamma');
  });
});

describe('a43 Read: notebooks', () => {
  it('reads a notebook saved with a UTF-8 BOM', async () => {
    const nb = { nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ id: 'x1', cell_type: 'code', metadata: {}, source: ['print(42)'], outputs: [] }] };
    fs.writeFileSync(path.join(dir, 'bom.ipynb'), '﻿' + JSON.stringify(nb));
    const r = await readTool.call({ file_path: 'bom.ipynb' }, makeCtx(dir));
    expect(r.isError).toBeFalsy();
    expect(text(r.content)).toContain('print(42)');
  });
});

describe('a43 Read: encodings', () => {
  it('decodes UTF-16 LE and BE files with a BOM instead of calling them binary', async () => {
    const body = 'line one\r\nline two é\r\n';
    fs.writeFileSync(path.join(dir, 'le.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]));
    const be = Buffer.from(body, 'utf16le');
    be.swap16();
    fs.writeFileSync(path.join(dir, 'be.txt'), Buffer.concat([Buffer.from([0xfe, 0xff]), be]));
    const ctx = makeCtx(dir);
    for (const f of ['le.txt', 'be.txt']) {
      const r = await readTool.call({ file_path: f }, ctx);
      expect(r.isError).toBeFalsy();
      const t = text(r.content);
      expect(t).toContain('line one');
      expect(t).toContain('line two é');
      expect(t).not.toContain('﻿');
    }
  });

  it('still rejects real binary data', async () => {
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1, 2, 3]));
    const r = await readTool.call({ file_path: 'blob.bin' }, makeCtx(dir));
    expect(r.isError).toBe(true);
    expect(text(r.content)).toMatch(/binary/);
  });
});

describe('a43 Read: images', () => {
  it('sends the media type of the actual bytes, not the extension', async () => {
    const jpeg = Buffer.concat([JPEG_HEAD, Buffer.alloc(32, 0x11)]);
    fs.writeFileSync(path.join(dir, 'actually-jpeg.png'), jpeg);
    const r = await readTool.call({ file_path: 'actually-jpeg.png' }, makeCtx(dir));
    const block = (r.content as any[]).find((b) => b.type === 'image');
    expect(block.source.media_type).toBe('image/jpeg');
    expect(block.source.data).toBe(jpeg.toString('base64'));
  });

  it('keeps a correctly named PNG as image/png', async () => {
    fs.writeFileSync(path.join(dir, 'ok.png'), PNG_1PX);
    const r = await readTool.call({ file_path: 'ok.png' }, makeCtx(dir));
    expect((r.content as any[]).find((b) => b.type === 'image').source.media_type).toBe('image/png');
  });

  it('refuses to send empty or non-image bytes as an image block', async () => {
    fs.writeFileSync(path.join(dir, 'empty.png'), '');
    fs.writeFileSync(path.join(dir, 'fake.jpg'), 'not really an image\n');
    const ctx = makeCtx(dir);
    for (const f of ['empty.png', 'fake.jpg']) {
      const r = await readTool.call({ file_path: f }, ctx);
      expect(r.isError).toBe(true);
      expect(Array.isArray(r.content)).toBe(false);
    }
  });
});

describe('a43 Read: special files', () => {
  it.skipIf(process.platform === 'win32')('does not hang on /dev/zero or a FIFO', async () => {
    const ctx = makeCtx(dir);
    const z = await readTool.call({ file_path: '/dev/zero' }, ctx);
    expect(z.isError).toBe(true);
    const fifo = path.join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    const f = await readTool.call({ file_path: fifo }, ctx);
    expect(f.isError).toBe(true);
  });
});
