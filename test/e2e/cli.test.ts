import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockApi, type MockApi } from '../../scripts/mock-api.mjs';

// Runs the built bundle (dist/cracked.mjs) end to end against a localhost mock API.
// `npm run build` first; the suite is skipped when dist is missing.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = path.join(root, 'dist', 'cracked.mjs');
const KEY = 'e2e-key';

function run(args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bundle, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

describe.skipIf(!fs.existsSync(bundle))('cracked bundle end to end', () => {
  let mock: MockApi;
  let tmp: string;
  let env: Record<string, string>;
  let work: string;

  beforeAll(async () => {
    mock = await startMockApi({ key: KEY, bgDelayMs: 800 });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cracked-e2e-'));
    const home = path.join(tmp, 'home');
    work = path.join(tmp, 'work');
    fs.mkdirSync(home);
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'note.txt'), 'E2E-MARKER-3\n');
    env = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      CRACKED_HOME: path.join(home, '.cracked'),
      CRACKED_API_KEY: KEY,
      CRACKED_API_URL: mock.url,
      NO_COLOR: '1',
    };
  });

  afterAll(async () => {
    await mock?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('prints its version', async () => {
    const r = await run(['--version'], env, work);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toMatch(/^cracked \d+\.\d+\.\d+/);
  });

  it('doctor reaches the API', async () => {
    const r = await run(['doctor'], env, work);
    expect(r.out).toMatch(/\[ok\]\s+API\s+127\.0\.0\.1:\d+ answered/);
    expect(r.code).toBe(0);
  });

  it('json print mode completes a Read tool round trip', async () => {
    const before = mock.requests.length;
    const r = await run(['-p', '--output-format', 'json', 'please read note.txt'], env, work);
    expect(r.code).toBe(0);
    const res = JSON.parse(r.out.trim());
    expect(res).toMatchObject({ type: 'result', is_error: false });
    expect(res.result).toContain('E2E-MARKER-3');
    // second request carries the tool_result back to the model
    const second = mock.requests[before + 1];
    const last = second.messages.at(-1);
    expect(last.content.some((b: any) => b.type === 'tool_result' && JSON.stringify(b.content).includes('E2E-MARKER-3'))).toBe(true);
  });

  it('stream-json print mode emits init, tool events and a final result', async () => {
    const r = await run(['-p', '--output-format', 'stream-json', 'please read note.txt'], env, work);
    expect(r.code).toBe(0);
    const events = r.out.trim().split('\n').map((l) => JSON.parse(l));
    expect(events[0]).toMatchObject({ type: 'system', subtype: 'init' });
    expect(events.some((e) => e.type === 'tool_start' && e.name === 'Read')).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'result', is_error: false });
    expect(events.at(-1).result).toContain('E2E-MARKER-3');
  });

  it('print mode waits for a background subagent and answers with its report', async () => {
    const r = await run(['-p', '--output-format', 'json', 'start a background agent'], env, work);
    expect(r.code).toBe(0);
    const res = JSON.parse(r.out.trim());
    expect(res.is_error).toBe(false);
    expect(res.result).toContain('BG-REPORT');
  });

  it('print mode reports each retry on stderr instead of hanging silently', async () => {
    const child = spawn(process.execPath, [bundle, '-p', 'hi'], { cwd: work, env: { ...env, CRACKED_API_URL: 'http://127.0.0.1:1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.setEncoding('utf8');
    const saw = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 10_000);
      child.stderr.on('data', (d) => {
        err += d;
        if (/retrying \(attempt 1\)/.test(err)) {
          clearTimeout(timer);
          resolve(true);
        }
      });
    });
    child.kill('SIGKILL');
    expect(saw).toBe(true);
    expect(err).toMatch(/retrying \(attempt 1\) in \d+s: Network error/);
  });

  it('a rejected key fails with the API error and exit code 1', async () => {
    const r = await run(['-p', 'hi'], { ...env, CRACKED_API_KEY: 'wrong' }, work);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/401/);
  });
});
