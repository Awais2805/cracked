import { describe, expect, it } from 'vitest';
import { buildCompactedHistory } from '../../src/core/compact.js';
import { createSessionStore, titleFrom } from '../../src/session/store.js';
import type { Message } from '../../src/types.js';
import { tmpDir } from './helpers.js';

const convo: Message[] = [
  { role: 'user', content: 'Fix the login bug' },
  { role: 'assistant', content: 'On it.' },
];

describe('a35 session listing', () => {
  it('a35: directories whose slugs collide do not see each other\'s sessions', () => {
    const store = createSessionStore(tmpDir());
    const mine = store.create('/a/b-c');
    store.save(mine, convo, { cwd: '/a/b-c' });
    const theirs = store.create('/a-b/c');
    store.save(theirs, [{ role: 'user', content: 'other project' }], { cwd: '/a-b/c' });
    expect(store.list('/a/b-c').map((m) => m.id)).toEqual([mine]);
    expect(store.list('/a-b/c').map((m) => m.id)).toEqual([theirs]);
    expect(store.latest('/a/b-c')!.id).toBe(mine);
    expect(store.list()).toHaveLength(2);
  });

  it('a35: a session resumed from another directory stays listed under its own directory', () => {
    const state = tmpDir();
    const id = createSessionStore(state).create('/p1');
    createSessionStore(state).save(id, convo, { cwd: '/p1' });
    const other = createSessionStore(state); // a new process started in /p2 resumes it
    other.load(id);
    other.save(id, [...convo, { role: 'user', content: 'more' }], { cwd: '/p2' });
    const listed = createSessionStore(state).list('/p1');
    expect(listed.map((m) => m.id)).toEqual([id]);
    expect(listed[0]).toMatchObject({ cwd: '/p1', messageCount: 3 });
  });

  it('a35: the title survives compaction', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/p');
    store.save(id, convo);
    store.save(id, buildCompactedHistory('summary of the work'));
    expect(createSessionStore(state).list('/p')[0]!.title).toBe('Fix the login bug');
  });

  it('a35: hook context appended to the first prompt is not part of the title', () => {
    expect(
      titleFrom([
        { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'text', text: '<hook-context event="UserPromptSubmit">\nnotes\n</hook-context>' }] },
      ]),
    ).toBe('hi');
  });
});
