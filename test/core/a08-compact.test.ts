import { afterEach, describe, expect, it } from 'vitest';
import { buildCompactedHistory, compactMessages, findPendingRequest } from '../../src/core/compact.js';
import type { Message } from '../../src/types.js';
import { mockFetch, sseResponse, textStream } from './helpers.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const conn = { apiUrl: 'https://api.test.invalid', apiKey: 'test-key' };
const overflow = () =>
  new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Request exceeds the model context window.' } }), { status: 400 });

function toolTurn(id: string, out: string): Message[] {
  return [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Echo', input: { text: id } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: out }] },
  ];
}

describe('a08 compaction: pending request after an earlier compaction', () => {
  it('does not treat the previous summary as the pending user request', () => {
    const compacted = buildCompactedHistory('OLD SUMMARY BODY', { text: 'build the parser', midTask: true });
    const history: Message[] = [...compacted, ...toolTurn('t1', 'ok')];
    const pending = findPendingRequest(history);
    expect(pending).toEqual({ text: 'build the parser', midTask: true });
  });

  it('a summary with nothing pending is not itself a pending request', () => {
    const compacted = buildCompactedHistory('OLD SUMMARY BODY');
    expect(findPendingRequest(compacted)).toBeUndefined();
  });

  it('a new prompt merged into the summary message is the pending request, without the summary', () => {
    const [summaryMsg] = buildCompactedHistory('OLD SUMMARY BODY');
    const merged: Message = { role: 'user', content: [...(summaryMsg.content as any[]), { type: 'text', text: 'now add tests' }] };
    expect(findPendingRequest([merged])).toEqual({ text: 'now add tests', midTask: false });
  });

  it('repeated compaction does not nest the old summary into the new history', async () => {
    mockFetch([() => sseResponse(textStream('NEW SUMMARY'))]);
    const history: Message[] = [...buildCompactedHistory('OLD SUMMARY BODY', { text: 'build the parser', midTask: true }), ...toolTurn('t1', 'ok')];
    const res = await compactMessages(history, { conn, model: 'unknown-model' });
    const text = JSON.stringify(res.messages);
    expect(text).not.toContain('OLD SUMMARY BODY');
    expect(text).toContain('build the parser');
    expect(text.match(/continues from an earlier conversation/g)?.length).toBe(1);
  });
});

describe('a08 compaction: split point', () => {
  it('does not start the trimmed transcript with an orphaned tool result', async () => {
    const calls = mockFetch([overflow, () => sseResponse(textStream('summary'))]);
    const history: Message[] = [
      { role: 'user', content: 'do the thing' },
      ...toolTurn('a', 'RESULT_A'),
      ...toolTurn('b', 'RESULT_B'),
      ...toolTurn('c', 'RESULT_C'),
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ];
    const res = await compactMessages(history, { conn, model: 'unknown-model' });
    const prompt = calls[1].body.messages[0].content as string;
    const body = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
    expect(body).not.toContain('RESULT_A');
    expect(body).not.toContain('[tool result]');
    expect(body).toContain('[Echo result]\nRESULT_B');
    expect(res.droppedMessages).toBe(3);
  });

  it('passes /compact instructions to the summariser', async () => {
    const calls = mockFetch([() => sseResponse(textStream('summary'))]);
    await compactMessages([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }], { conn, model: 'unknown-model', instructions: '  focus on tests  ' });
    expect(JSON.stringify(calls[0].body.messages)).toContain('Additional instructions for these notes: focus on tests');
  });
});
