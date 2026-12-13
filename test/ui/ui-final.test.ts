import fs from 'node:fs';
import path from 'node:path';
import stripAnsi from 'strip-ansi';
import { describe, expect, it } from 'vitest';
import { costUsd } from '../../src/api/models.js';
import { builtinCommands, fmtUsd } from '../../src/commands/builtins.js';
import { backgroundFollowUp, runningBackground, unannouncedBackground, waitForBackground } from '../../src/core/background.js';
import { createSessionStore } from '../../src/session/store.js';
import { resumeVerb } from '../../src/ui/App.js';
import { agentColor, buildInfo } from '../../src/ui/components/Pickers.js';
import { resumeItems } from '../../src/ui/items.js';
import type { AppDeps, CommandContext, Message, SubagentInfo } from '../../src/types.js';
import { fakeConfig, tmpDir } from '../platform/helpers.js';

const sub = (over: Partial<SubagentInfo>): SubagentInfo => ({
  id: 'agent-1', agentType: 'Explore', description: 'look', status: 'running', background: true, startedAt: 0, ...over,
});

describe('agents picker', () => {
  it('shows each agent\'s colour and read-only flag', () => {
    const deps = {
      extensions: {
        agents: [
          { name: 'scout', description: 'looks', source: 'project', systemPrompt: '', color: 'green', readOnly: true },
          { name: 'writer', description: 'writes', source: 'user', systemPrompt: '', model: 'flash' },
        ],
      },
    } as unknown as AppDeps;
    const { items } = buildInfo('agents', deps);
    expect(stripAnsi(items[0]!.hint!)).toBe('project · ● green · read-only');
    expect(stripAnsi(items[1]!.hint!)).toBe('user · flash');
  });
  it('paints known colour names and #hex, and leaves unknown names plain', () => {
    expect(agentColor('nonsense')('x')).toBe('x');
    expect(stripAnsi(agentColor('purple')('x'))).toBe('x');
    expect(typeof agentColor('#00ff00')('x')).toBe('string');
  });
});

describe('session notices', () => {
  it('say forked after /fork and rewound after /rewind', () => {
    expect(resumeVerb('fork')).toBe('forked');
    expect(resumeVerb('branch')).toBe('forked');
    expect(resumeVerb('rewind')).toBe('rewound');
    expect(resumeVerb('resume')).toBe('resumed');
    const items = resumeItems([{ role: 'user', content: 'hi' }], '"hi (fork)"', 300, 'forked');
    expect(items[0]).toMatchObject({ kind: 'notice', text: 'forked "hi (fork)"' });
  });
});

describe('background subagents', () => {
  it('finds finished, unannounced background runs and words the follow-up turn', () => {
    const list = [sub({}), sub({ id: 'agent-2', status: 'completed', unannounced: true }), sub({ id: 'agent-3', status: 'completed', unannounced: false }), sub({ id: 'agent-4', status: 'failed', background: false, unannounced: true })];
    expect(runningBackground(list).map((s) => s.id)).toEqual(['agent-1']);
    expect(unannouncedBackground(list).map((s) => s.id)).toEqual(['agent-2']);
    expect(backgroundFollowUp([list[1]!])).toBe('Background subagent agent-2 finished. Read the report with TaskOutput and continue.');
  });
  it('waitForBackground returns once nothing runs, or when aborted', async () => {
    let calls = 0;
    const agent = { listSubagents: () => [sub({ status: ++calls < 3 ? 'running' : 'completed' })] };
    await waitForBackground(agent, new AbortController().signal, 5);
    expect(calls).toBe(3);
    const ac = new AbortController();
    const forever = { listSubagents: () => [sub({})] };
    setTimeout(() => ac.abort(), 20);
    await waitForBackground(forever, ac.signal, 1000);
    expect(ac.signal.aborted).toBe(true);
  });
});

describe('/cost', () => {
  it('prices each model at its own rates so the rows add up to the total', async () => {
    const v2 = { input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const flash = { input_tokens: 4000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const total = costUsd('abliterated-model-large-v2', v2) + costUsd('abliterated-model-large-flash', flash);
    const ctx = {
      agent: {
        model: 'abliterated-model-large-flash',
        totalUsage: { input_tokens: 5000, output_tokens: 2500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        usageByModel: { 'abliterated-model-large-v2': v2, 'abliterated-model-large-flash': flash },
        totalCostUsd: total,
      },
    } as unknown as CommandContext;
    const out = ((await builtinCommands().find((c) => c.name === 'cost')!.run('', ctx)) as { text: string }).text;
    const row = (label: string) => new RegExp(`^${label}\\s.*$`, 'm').exec(out)![0];
    const input = costUsd('abliterated-model-large-v2', { ...v2, output_tokens: 0 }) + costUsd('abliterated-model-large-flash', { ...flash, output_tokens: 0 });
    const output = costUsd('abliterated-model-large-v2', { ...v2, input_tokens: 0 }) + costUsd('abliterated-model-large-flash', { ...flash, input_tokens: 0 });
    expect(input + output).toBeCloseTo(total, 10);
    expect(row('Input')).toContain(fmtUsd(input));
    expect(row('Output')).toContain(fmtUsd(output));
    expect(row('Total')).toContain(fmtUsd(total));
    expect(out).toContain('By model:');
    expect(out).not.toContain('rates)');
  });
});

describe('/rewind puts the removed prompt back in the input', () => {
  it('calls setInput with the prompt as typed', async () => {
    const state = tmpDir();
    const work = tmpDir();
    const sessions = createSessionStore(state);
    const id = sessions.create(work);
    const messages: Message[] = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second line one\n  line two' },
      { role: 'assistant', content: 'ok' },
    ];
    let input = '';
    const ctx = {
      agent: { sessionId: id, messages, model: 'm', todos: [] },
      config: fakeConfig({ homeDir: tmpDir(), cwd: work, stateDir: state }),
      sessions,
      resumeSession: () => {},
      setInput: (t: string) => void (input = t),
    } as unknown as CommandContext;
    await builtinCommands().find((c) => c.name === 'rewind')!.run('2 conversation', ctx);
    expect(input).toBe('second line one\n  line two');
    expect(sessions.load(id)).toEqual(messages.slice(0, 2));
    expect(fs.existsSync(path.join(work))).toBe(true);
  });
});

describe('truncateEnd', () => {
  it('does not count colour codes, so coloured hints are not cut short', async () => {
    const { truncateEnd } = await import('../../src/ui/format.js');
    const coloured = '\x1b[32m●\x1b[39m green · \x1b[33mread-only\x1b[39m  Looks around';
    expect(truncateEnd(coloured, 60)).toBe(coloured);
    const cut = truncateEnd(coloured, 12);
    expect(stripAnsi(cut)).toBe('● green · r…');
    expect(truncateEnd('plain text here', 6)).toBe('plain…');
  });
});
