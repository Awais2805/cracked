import stripAnsi from 'strip-ansi';
import { describe, expect, it } from 'vitest';
import { builtinCommands } from '../../src/commands/builtins.js';
import { buildInfo } from '../../src/ui/components/Pickers.js';
import type { AgentApi, AppDeps, CommandContext, SubagentInfo } from '../../src/types.js';

const sub = (over: Partial<SubagentInfo>): SubagentInfo => ({
  id: 'agent-1', agentType: 'Explore', description: 'look', status: 'running', background: false, startedAt: Date.now(), ...over,
});

const deps = {
  extensions: { agents: [{ name: 'Explore', description: 'read-only search', source: 'builtin', systemPrompt: '', readOnly: true }] },
} as unknown as AppDeps;

describe('/subagents', () => {
  it('opens the subagents picker, and `list` prints text', async () => {
    const cmd = builtinCommands().find((c) => c.name === 'subagents')!;
    expect(cmd).toBeDefined();
    const ctx = {
      agent: { listSubagents: () => [sub({ status: 'completed', result: 'found it' })] },
      extensions: deps.extensions,
    } as unknown as CommandContext;
    expect(await cmd.run('', ctx)).toEqual({ type: 'picker', picker: 'subagents' });
    const r = await cmd.run('list', ctx);
    expect(r.type).toBe('text');
    expect(r.type === 'text' && r.text).toContain('agent-1');
  });

  it('lists this session\'s subagents newest first, with status, background flag and report', () => {
    const agent = {
      listSubagents: () => [
        sub({ id: 'a1', description: 'first', status: 'completed', result: 'report  one\nmore', endedAt: Date.now() }),
        sub({ id: 'a2', agentType: 'Plan', description: 'second', background: true }),
      ],
    } as unknown as AgentApi;
    const { title, items } = buildInfo('subagents', deps, agent);
    expect(title).toBe('Subagents in this session');
    expect(items.map((i) => i.value)).toEqual(['a2', 'a1']);
    expect(items[0]!.label).toBe('Plan: second');
    expect(stripAnsi(items[0]!.hint!)).toMatch(/^running · background · .* · a2$/);
    expect(stripAnsi(items[1]!.hint!)).toMatch(/^completed · /);
    expect(items[1]!.detail).toBe('report one more');
  });

  it('falls back to the available agent types when none have run yet', () => {
    const agent = { listSubagents: () => [] } as unknown as AgentApi;
    const { title, items } = buildInfo('subagents', deps, agent);
    expect(title).toMatch(/none started/);
    expect(items.map((i) => i.value)).toEqual(['Explore']);
  });
});
