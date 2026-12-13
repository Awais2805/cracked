import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/config/args.js';
import { main } from '../../src/main.js';
import { createSessionStore, titleFrom } from '../../src/session/store.js';
import type { Message } from '../../src/types.js';
import { tmpDir, write } from './helpers.js';

const convo = (text: string): Message[] => [
  { role: 'user', content: text },
  { role: 'assistant', content: `reply to ${text}` },
];
const pause = () => new Promise((r) => setTimeout(r, 5));

describe('a13 session store: -c / -r selection', () => {
  it('latest() only picks sessions from this directory when two directories share a slug', async () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const mine = store.create('/work/my/app');
    store.save(mine, convo('mine'));
    await pause();
    const other = store.create('/work/my-app'); // same slug "-work-my-app"
    store.save(other, convo('other'));
    expect(store.latest('/work/my/app')?.id).toBe(mine);
    expect(store.latest('/work/my-app')?.id).toBe(other);
    expect(store.list('/work/my/app').map((m) => m.id)).toEqual([mine]);
    expect(store.list().map((m) => m.id).sort()).toEqual([mine, other].sort());
  });

  it('latest() skips empty sessions and returns undefined when none exist', async () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    expect(store.latest('/p')).toBeUndefined();
    const full = store.create('/p');
    store.save(full, convo('x'));
    await pause();
    const empty = store.create('/p');
    store.save(empty, []);
    expect(store.latest('/p')?.id).toBe(full);
    expect(store.resolveId(empty)).toBe(empty); // still resumable explicitly
    expect(store.load(empty)).toEqual([]);
  });

  it('resolveId: unique prefix, ambiguous prefix, local preference, upper-case input', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const ids = ['aaaa1111-0000-4000-8000-000000000001', 'aaaa2222-0000-4000-8000-000000000002', 'bbbb1111-0000-4000-8000-000000000003'];
    store.save(ids[0]!, convo('a'), { cwd: '/p' });
    store.save(ids[1]!, convo('b'), { cwd: '/q' });
    store.save(ids[2]!, convo('c'), { cwd: '/q' });
    expect(store.resolveId('aaaa')).toBeUndefined(); // ambiguous across projects
    expect(store.resolveId('aaaa', '/p')).toBe(ids[0]); // unique within this directory
    expect(store.resolveId('aaaa2')).toBe(ids[1]);
    expect(store.resolveId('bb')).toBe(ids[2]);
    expect(store.resolveId(ids[2]!)).toBe(ids[2]);
    // the CLI parser accepts upper-case hex ids, so the store must resolve them
    const parsed = parseArgs(['-r', 'AAAA2222']);
    expect(parsed.options.resume).toBe('AAAA2222');
    expect(store.resolveId(parsed.options.resume as string)).toBe(ids[1]);
    expect(store.resolveId('  ')).toBeUndefined();
  });

  it('load() drops corrupted message records so resuming cannot crash the next save', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/p');
    store.save(id, convo('hello'));
    const file = store.pathFor(id)!;
    fs.appendFileSync(
      file,
      [
        '{"type":"message","message":{"role":"user"}}',
        '{"type":"message","message":{"role":"assistant","content":42}}',
        '{not json',
        '{"type":"message","message":{"role":"user","content":"after"}}',
      ].join('\n') + '\n',
    );
    const loaded = createSessionStore(state).load(id);
    expect(loaded).toEqual([...convo('hello'), { role: 'user', content: 'after' }]);
    expect(() => titleFrom(loaded)).not.toThrow();
    const again = createSessionStore(state);
    expect(() => again.save(id, again.load(id))).not.toThrow();
  });
});

describe('a13 main: -c and -r end to end (print mode, local mock API)', () => {
  let home: string;
  let cwd: string;
  let server: http.Server;
  let bodies: any[];
  const saved: Record<string, string | undefined> = {};
  const envKeys = ['CRACKED_HOME', 'CRACKED_STATE_DIR', 'CRACKED_API_KEY', 'CRACKED_API_URL'];
  let stderr = '';
  const origErr = process.stderr.write.bind(process.stderr);
  const origOut = process.stdout.write.bind(process.stdout);

  beforeEach(async () => {
    home = tmpDir();
    cwd = tmpDir();
    bodies = [];
    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        try {
          bodies.push(JSON.parse(data));
        } catch {
          bodies.push(data);
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock refuses' } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port;
    for (const k of envKeys) saved[k] = process.env[k];
    process.env.CRACKED_HOME = home;
    process.env.CRACKED_STATE_DIR = path.join(home, 'agent');
    process.env.CRACKED_API_KEY = 'test-key';
    process.env.CRACKED_API_URL = `http://127.0.0.1:${port}`;
    write(path.join(home, 'CRACKED.md'), 'base prompt');
    stderr = '';
    (process.stderr as any).write = (s: any, ...rest: any[]) => {
      stderr += String(s);
      const cb = rest.find((x) => typeof x === 'function');
      cb?.();
      return true;
    };
    (process.stdout as any).write = (_s: any, ...rest: any[]) => {
      const cb = rest.find((x) => typeof x === 'function');
      cb?.();
      return true;
    };
  });

  afterEach(async () => {
    (process.stderr as any).write = origErr;
    (process.stdout as any).write = origOut;
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGHUP');
    await new Promise((r) => server.close(() => r(undefined)));
  });

  const sentText = () => JSON.stringify(bodies);

  it('-r with an ambiguous prefix exits 1 without calling the API', async () => {
    const store = createSessionStore(path.join(home, 'agent'));
    store.save('abcd0001-0000-4000-8000-000000000001', convo('one'), { cwd });
    store.save('abcd0002-0000-4000-8000-000000000002', convo('two'), { cwd });
    const code = await main(['-p', '--cwd', cwd, '-r', 'abcd', 'hi']);
    expect(code).toBe(1);
    expect(stderr).toContain('No session matches "abcd"');
    expect(bodies).toHaveLength(0);
  });

  it('-r with a unique prefix sends the resumed history', async () => {
    const store = createSessionStore(path.join(home, 'agent'));
    store.save('abcd0001-0000-4000-8000-000000000001', convo('first-convo-marker'), { cwd });
    store.save('ffff0002-0000-4000-8000-000000000002', convo('second-convo-marker'), { cwd });
    await main(['-p', '--cwd', cwd, '-r', 'ABCD', 'next question']);
    expect(bodies.length).toBeGreaterThan(0);
    expect(sentText()).toContain('first-convo-marker');
    expect(sentText()).not.toContain('second-convo-marker');
    expect(sentText()).toContain('next question');
  });

  it('-c continues the latest conversation of this directory, not a slug-colliding sibling', async () => {
    const store = createSessionStore(path.join(home, 'agent'));
    const sibling = cwd.replace(/\/([^/]+)$/, '/$1-x'); // ".../tmpX-x"
    const mineDir = path.join(cwd, 'x'); // ".../tmpX/x": same slug as the sibling
    fs.mkdirSync(mineDir);
    store.save('aaaa0001-0000-4000-8000-000000000001', convo('mine-marker'), { cwd: mineDir });
    await pause();
    store.save('bbbb0002-0000-4000-8000-000000000002', convo('sibling-marker'), { cwd: sibling });
    await main(['-p', '--cwd', mineDir, '-c', 'go on']);
    expect(sentText()).toContain('mine-marker');
    expect(sentText()).not.toContain('sibling-marker');
  });

  it('-c with no earlier session (or only an empty one) starts fresh', async () => {
    const store = createSessionStore(path.join(home, 'agent'));
    store.save('cccc0001-0000-4000-8000-000000000001', [], { cwd });
    await main(['-p', '--cwd', cwd, '-c', 'fresh-start']);
    expect(bodies.length).toBeGreaterThan(0);
    expect(sentText()).toContain('fresh-start');
  });

  it('-r on a session with corrupted records resumes the valid messages', async () => {
    const store = createSessionStore(path.join(home, 'agent'));
    const id = 'dddd0001-0000-4000-8000-000000000001';
    store.save(id, convo('valid-marker'), { cwd });
    fs.appendFileSync(store.pathFor(id)!, '{"type":"message","message":{"role":"user"}}\n{torn\n');
    await main(['-p', '--cwd', cwd, '-r', 'dddd', 'more']);
    expect(sentText()).toContain('valid-marker');
    const msgs = bodies[0]?.messages ?? [];
    for (const m of msgs) expect(m.content === null || typeof m.content === 'string' || Array.isArray(m.content) || m.tool_calls).toBeTruthy();
    expect(stderr).not.toContain('could not save the session');
  });
});
