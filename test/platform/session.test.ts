import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPromptHistory } from '../../src/session/history.js';
import { createSessionStore, titleFrom } from '../../src/session/store.js';
import type { Message } from '../../src/types.js';
import { tmpDir } from './helpers.js';

const convo: Message[] = [
  { role: 'user', content: 'Fix   the\nlogin bug please' },
  { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 'sig' }, { type: 'text', text: 'On it.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file text' }] },
];

describe('session store', () => {
  it('round-trips messages and reads metadata from the head line', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const cwd = '/work/project';
    const id = store.create(cwd);
    expect(store.list(cwd)).toEqual([]); // nothing written until the first save
    store.save(id, convo, { model: 'abliterated-model-large-v2' });

    const file = path.join(state, 'sessions', '-work-project', `${id}.jsonl`);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: 'meta', id, cwd, title: 'Fix the login bug please', messageCount: 3, model: 'abliterated-model-large-v2' });
    expect(lines).toHaveLength(4);

    expect(createSessionStore(state).load(id)).toEqual(convo);
    const listed = createSessionStore(state).list(cwd);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id, cwd, messageCount: 3, path: file });
    expect(createSessionStore(state).list()).toHaveLength(1);
  });

  it('orders newest first, finds the latest, resolves prefixes, and updates in place', async () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const a = store.create('/p');
    store.save(a, convo.slice(0, 1));
    await new Promise((r) => setTimeout(r, 5));
    const b = store.create('/p');
    store.save(b, convo);
    const other = store.create('/elsewhere');
    store.save(other, convo);
    expect(store.list('/p').map((m) => m.id)).toEqual([b, a]);
    expect(store.latest('/p')!.id).toBe(b);

    await new Promise((r) => setTimeout(r, 5));
    const fresh = createSessionStore(state); // a new process resuming "a"
    fresh.save(a, [...convo, { role: 'assistant', content: 'done' }]);
    expect(fresh.list('/p').map((m) => m.id)).toEqual([a, b]);
    expect(fresh.list('/p')[0]!.messageCount).toBe(4);
    expect(fresh.resolveId(a.slice(0, 8))).toBe(a);
    expect(fresh.resolveId('zzzz')).toBeUndefined();
    expect(fresh.pathFor(other)).toBe(path.join(state, 'sessions', '-elsewhere', `${other}.jsonl`));
  });

  it('skips torn lines when loading and cleans up old sessions', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/p');
    store.save(id, convo);
    const file = store.pathFor(id)!;
    fs.appendFileSync(file, '{"type":"message","mess');
    expect(store.load(id)).toEqual(convo);

    const old = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(file, old, old);
    expect(store.cleanup(30)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(() => store.load(id)).toThrow(/not found/);
  });

  it('titles come from the first real user text', () => {
    expect(titleFrom([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'r' }] }, { role: 'user', content: [{ type: 'text', text: ' hi ' }] }])).toBe('hi');
    expect(titleFrom([{ role: 'user', content: 'x'.repeat(200) }])).toHaveLength(80);
  });
});

describe('prompt history', () => {
  it('keeps the last 200 prompts per project, oldest first', () => {
    const state = tmpDir();
    const h = createPromptHistory(state, '/proj/a');
    const other = createPromptHistory(state, '/proj/b');
    for (let i = 0; i < 205; i++) h.append(`prompt ${i}`);
    other.append('elsewhere');
    h.append('prompt 204'); // immediate repeat collapses
    h.append('   ');
    const loaded = h.load();
    expect(loaded).toHaveLength(200);
    expect(loaded[0]).toBe('prompt 5');
    expect(loaded[199]).toBe('prompt 204');
    expect(other.load()).toEqual(['elsewhere']);
    const rec = JSON.parse(fs.readFileSync(path.join(state, 'history.jsonl'), 'utf8').split('\n')[0]!);
    expect(rec).toMatchObject({ display: 'prompt 0', project: '/proj/a' });
    expect(typeof rec.ts).toBe('number');
  });
});
