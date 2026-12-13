import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { textStream } from '../core/helpers.js';
import { tmpDir } from './helpers.js';

// add a slash command that throws, to exercise the failure path of print-mode commands
vi.mock('../../src/commands/index.js', async (importOriginal) => {
  const mod: any = await importOriginal();
  return {
    ...mod,
    allCommands: (ext: any) => [
      ...mod.allCommands(ext),
      { name: 'a11boom', description: 'throws', run: async () => { throw new Error('kaboom'); } },
    ],
  };
});

const { main } = await import('../../src/main.js');

let replies: Array<{ status: number; body: string }> = [];
let server: http.Server;
let url = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const r = replies.shift() ?? { status: 400, body: JSON.stringify({ error: { type: 'invalid_request_error', message: 'no reply queued' } }) };
      res.writeHead(r.status, { 'content-type': r.status === 200 ? 'text/event-stream' : 'application/json' });
      res.end(r.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const ok = (text: string) => ({ status: 200, body: textStream(text) });
const bad = () => ({ status: 400, body: JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad request a11' } }) });

let stdout: string[] = [];
const saved: Record<string, string | undefined> = {};
const ENV = ['CRACKED_HOME', 'CRACKED_STATE_DIR', 'CRACKED_API_URL', 'CRACKED_API_KEY'];

beforeEach(() => {
  replies = [];
  stdout = [];
  const home = tmpDir('a11-home-');
  const cwd = tmpDir('a11-cwd-');
  for (const k of ENV) saved[k] = process.env[k];
  process.env.CRACKED_HOME = home;
  process.env.CRACKED_STATE_DIR = `${home}/agent`;
  process.env.CRACKED_API_URL = url;
  process.env.CRACKED_API_KEY = 'test-key';
  vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: any, a?: any, b?: any) => {
    stdout.push(String(s));
    const cb = typeof a === 'function' ? a : b;
    if (typeof cb === 'function') cb();
    return true;
  }) as any);
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as any);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** stdout must be nothing but JSON objects, one per line */
function jsonLines(): any[] {
  const all = stdout.join('');
  expect(all.endsWith('\n')).toBe(true);
  return all
    .slice(0, -1)
    .split('\n')
    .map((l) => JSON.parse(l));
}

async function runJson(args: string[]) {
  stdout = [];
  const code = await main(['-p', '--output-format', 'json', ...args]);
  const lines = jsonLines();
  expect(lines).toHaveLength(1);
  return { code, result: lines[0] };
}

describe('a11: print mode --output-format json / stream-json', () => {
  it('json success result has the README fields', async () => {
    replies.push(ok('hello there'));
    const { code, result } = await runJson(['hi']);
    expect(code).toBe(0);
    expect(result).toMatchObject({ type: 'result', subtype: 'success', result: 'hello there', is_error: false });
    for (const k of ['session_id', 'usage', 'cost_usd']) expect(result).toHaveProperty(k);
  });

  it('a failed turn in a continued session does not report the previous answer', async () => {
    replies.push(ok('first answer'));
    await runJson(['hi']);
    replies.push(bad());
    const { code, result } = await runJson(['-c', 'again']);
    expect(code).toBe(1);
    expect(result.is_error).toBe(true);
    expect(result.result).not.toBe('first answer');
    expect(result.result).toContain('bad request a11');
  });

  it('a slash command result carries usage, cost_usd and is_error', async () => {
    const { code, result } = await runJson(['/version']);
    expect(code).toBe(0);
    expect(result).toMatchObject({ type: 'result', is_error: false });
    for (const k of ['session_id', 'usage', 'cost_usd']) expect(result).toHaveProperty(k);
  });

  it('a slash command that reports an error event is is_error with exit 1', async () => {
    replies.push(ok('first answer'));
    await runJson(['hi']);
    replies.push(bad(), bad(), bad());
    const { code, result } = await runJson(['-c', '/compact']);
    expect(result.is_error).toBe(true);
    expect(code).toBe(1);
  });

  it('a slash command that throws still prints one JSON result with is_error', async () => {
    const { code, result } = await runJson(['/a11boom']);
    expect(code).toBe(1);
    expect(result).toMatchObject({ type: 'result', is_error: true });
    expect(String(result.result)).toContain('kaboom');
  });

  it('stream-json writes only JSON objects, one per line, ending in a result', async () => {
    replies.push(ok('streamed'));
    const code = await main(['-p', '--output-format', 'stream-json', 'hi']);
    expect(code).toBe(0);
    const lines = jsonLines();
    expect(lines[0]).toMatchObject({ type: 'system', subtype: 'init' });
    const last = lines[lines.length - 1];
    expect(last).toMatchObject({ type: 'result', result: 'streamed', is_error: false });
    for (const l of lines) expect(typeof l.session_id).toBe('string');
  });

  it('stream-json slash command failure ends with an is_error result', async () => {
    const code = await main(['-p', '--output-format', 'stream-json', '/a11boom']);
    expect(code).toBe(1);
    const lines = jsonLines();
    expect(lines[lines.length - 1]).toMatchObject({ type: 'result', is_error: true });
  });
});
