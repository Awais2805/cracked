import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSessionStore } from '../../src/session/store.js';
import type { Message } from '../../src/types.js';
import { tmpDir } from './helpers.js';

const convo: Message[] = [
  { role: 'user', content: 'my token is sk-secret' },
  { role: 'assistant', content: 'noted' },
];

describe('a34 session store writes', () => {
  it('cleanup removes temp files orphaned by a crash between write and rename', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/work/a34');
    store.save(id, convo);
    const file = store.pathFor(id)!;
    const dir = path.dirname(file);
    // what writeFileAtomic leaves behind if the process dies before renameSync
    const orphan = path.join(dir, `.${id}.jsonl.12345.1700000000000.abc123.tmp`);
    fs.writeFileSync(orphan, 'partial secret transcript', { mode: 0o600 });
    const old = new Date(Date.now() - 2 * 86_400_000);
    fs.utimesSync(orphan, old, old);

    store.cleanup(30);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(file)).toBe(true); // the live session is kept
  });

  it('cleanup leaves a fresh temp file alone (a save may be in flight)', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/work/a34');
    store.save(id, convo);
    const dir = path.dirname(store.pathFor(id)!);
    const inflight = path.join(dir, `.${id}.jsonl.1.2.xyz.tmp`);
    fs.writeFileSync(inflight, 'x');
    store.cleanup(30);
    expect(fs.existsSync(inflight)).toBe(true);
  });

  it('cleanup removes a project dir that only holds expired sessions and orphaned temp files', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/work/a34');
    store.save(id, convo);
    const file = store.pathFor(id)!;
    const dir = path.dirname(file);
    const orphan = path.join(dir, `.${id}.jsonl.9.9.q.tmp`);
    fs.writeFileSync(orphan, 'x');
    const old = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(file, old, old);
    fs.utimesSync(orphan, old, old);
    expect(store.cleanup(30)).toBe(1);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('session files and their directories are private to the owner', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/work/a34');
    store.save(id, convo);
    const file = store.pathFor(id)!;
    expect(fs.statSync(file).mode & 0o077).toBe(0);
    expect(fs.statSync(path.dirname(file)).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(state, 'sessions')).mode & 0o077).toBe(0);
  });

  it('a save over an existing transcript never leaves temp files behind', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/work/a34');
    store.save(id, convo);
    store.save(id, [...convo, { role: 'user', content: 'more' }]);
    const dir = path.dirname(store.pathFor(id)!);
    expect(fs.readdirSync(dir)).toEqual([`${id}.jsonl`]);
  });

  it('load skips a truncated last line left by a crash and keeps the rest', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/work/a34');
    store.save(id, convo);
    const file = store.pathFor(id)!;
    fs.appendFileSync(file, '{"type":"message","message":{"role":"user","content":"cut of');
    expect(createSessionStore(state).load(id)).toEqual(convo);
    expect(createSessionStore(state).list('/work/a34')[0]?.id).toBe(id);
  });
});
