import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { webFetchTool, clearWebFetchCache } from '../../src/tools/webFetch.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

const dir = makeTempDir();
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0x06, 0, 0x08, 0, 0, 0, 0x21, 0]);

describe('a50 WebFetch content handling', () => {
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      switch (req.url) {
        case '/docx':
          res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
          return res.end(ZIP);
        case '/noct-binary':
          res.writeHead(200);
          return res.end(PNG);
        case '/latin1-meta':
          res.writeHead(200, { 'content-type': 'text/html' });
          return res.end(Buffer.concat([Buffer.from('<html><head><meta charset="windows-1252"></head><body><p>caf'), Buffer.from([0xe9]), Buffer.from('</p></body></html>')]));
        case '/latin1-httpequiv':
          res.writeHead(200, { 'content-type': 'text/html' });
          return res.end(Buffer.concat([Buffer.from('<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"></head><body><p>na'), Buffer.from([0xef]), Buffer.from('ve</p></body></html>')]));
        case '/header-wins':
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          return res.end('<html><head><meta charset="windows-1252"></head><body><p>café</p></body></html>');
        case '/utf16-bom':
          res.writeHead(200, { 'content-type': 'text/plain' });
          return res.end(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('héllo utf16', 'utf16le')]));
        case '/ldjson':
          res.writeHead(200, { 'content-type': 'application/ld+json' });
          return res.end('{"@type":"Thing"}');
        case '/yaml':
          res.writeHead(200, { 'content-type': 'application/x-yaml' });
          return res.end('a: 1\n');
        default:
          res.writeHead(404, { 'content-type': 'text/plain' });
          return res.end('nope');
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
    removeDir(dir);
  });
  beforeEach(() => clearWebFetchCache());

  it('refuses binary Office documents whose content type merely contains "xml"', async () => {
    const r = await webFetchTool.call({ url: `${base}/docx` }, makeCtx(dir));
    expect(r.isError).toBe(true);
    expect(text(r.content)).toContain('binary content');
  });

  it('refuses binary bodies served without a content type', async () => {
    const r = await webFetchTool.call({ url: `${base}/noct-binary` }, makeCtx(dir));
    expect(r.isError).toBe(true);
    expect(text(r.content)).toContain('binary content');
  });

  it('honours <meta charset> when the header has no charset', async () => {
    const r = await webFetchTool.call({ url: `${base}/latin1-meta` }, makeCtx(dir));
    expect(text(r.content)).toContain('café');
    const r2 = await webFetchTool.call({ url: `${base}/latin1-httpequiv` }, makeCtx(dir));
    expect(text(r2.content)).toContain('naïve');
  });

  it('lets the header charset win over <meta charset>', async () => {
    const r = await webFetchTool.call({ url: `${base}/header-wins` }, makeCtx(dir));
    expect(text(r.content)).toContain('café');
  });

  it('decodes UTF-16 text with a byte-order mark', async () => {
    const r = await webFetchTool.call({ url: `${base}/utf16-bom` }, makeCtx(dir));
    expect(text(r.content)).toContain('héllo utf16');
  });

  it('still returns structured text types (+json, x-yaml) as-is', async () => {
    expect(text((await webFetchTool.call({ url: `${base}/ldjson` }, makeCtx(dir))).content)).toContain('{"@type":"Thing"}');
    expect(text((await webFetchTool.call({ url: `${base}/yaml` }, makeCtx(dir))).content)).toContain('a: 1');
  });
});
