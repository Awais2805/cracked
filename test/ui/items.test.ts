import { describe, expect, it } from 'vitest';
import stripAnsi from 'strip-ansi';
import { resumeItems } from '../../src/ui/items.js';
import { byeLine } from '../../src/ui/App.js';
import type { Message, SessionMeta } from '../../src/types.js';

describe('resumeItems', () => {
  const convo: Message[] = [
    { role: 'user', content: 'read the notes' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'notes.txt' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hello' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'It says hello.' }] },
  ];

  it('starts with a resumed notice and replays the conversation', () => {
    const items = resumeItems(convo, '"read the notes"');
    expect(items[0]).toMatchObject({ kind: 'notice', level: 'info', text: 'resumed "read the notes"' });
    expect(items.slice(1).map((i) => i.kind)).toEqual(['user', 'tool', 'assistant']);
    expect(items[2]).toMatchObject({ kind: 'tool', label: 'Read(notes.txt)', status: 'ok' });
  });

  it('keeps only the last items of a long conversation and says so', () => {
    const long: Message[] = Array.from({ length: 10 }, (_, i) => ({ role: 'user', content: `m${i}` }) as Message);
    const items = resumeItems(long, 'abc', 4);
    expect(items[0]).toMatchObject({ kind: 'notice', text: 'resumed abc · 6 earlier items not shown' });
    expect(items.slice(1).map((i) => (i as { text: string }).text)).toEqual(['m6', 'm7', 'm8', 'm9']);
  });
});

describe('byeLine', () => {
  const meta = (id: string) => ({ id }) as unknown as SessionMeta;
  it('offers `cracked -r <id>` only when the session was saved', () => {
    const saved = byeLine('abc', 0.01, { list: () => [meta('abc')] }, '/w');
    expect(stripAnsi(saved)).toBe('⌖ bye · resume with: cracked -r abc · $0.01');
    // a session with no messages is never written, so -r would say "No session matches"
    expect(stripAnsi(byeLine('new', 0, { list: () => [meta('abc')] }, '/w'))).toBe('⌖ bye');
  });
});
