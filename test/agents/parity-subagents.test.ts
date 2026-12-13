/**
 * End to end: a parent Agent talks to a localhost mock of the provider, spawns subagents through the
 * real Task tool, and the subagents run real tools in a temp directory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../../src/core/agent.js';
import { costUsd } from '../../src/api/models.js';
import { builtinAgents } from '../../src/extensions/builtins.js';
import { createPermissionManager } from '../../src/permissions/index.js';
import { builtinTools } from '../../src/tools/index.js';
import type { AgentEvent, AgentOptions, ExtensionRegistry, HookRunner, PermissionMode } from '../../src/types.js';
import { makeConfig, noHooks, textStream, toolStream } from '../core/helpers.js';
import { firstUserText, startMockServer, toolResults, type MockRequest, type MockServer } from './mockServer.js';

let dir: string;
let server: MockServer | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cracked-agents-'));
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

const isChild = (b: MockRequest) => b.system.includes('You are running as a subagent');

function registry(): ExtensionRegistry {
  return { skills: [], agents: builtinAgents(), commands: [], plugins: [], outputStyles: [], reload: async () => {} };
}

function makeParent(url: string, mode: PermissionMode = 'default', over: Partial<AgentOptions> = {}): Agent {
  const config = makeConfig({ apiUrl: url, cwd: dir, homeDir: path.join(dir, '.home'), stateDir: path.join(dir, '.home', 'agent'), permissionMode: mode });
  const permissions = createPermissionManager(config);
  return new Agent(
    {
      config,
      tools: builtinTools(),
      permissions,
      askPermission: async () => ({ behavior: 'deny' }),
      hooks: noHooks,
      extensions: registry(),
      systemPrompt: 'You are the parent.',
      sessionId: 'parent',
      setPermissionMode: (m) => permissions.setMode(m),
      ...over,
    },
    { retryBaseMs: 1 },
  );
}

async function run(agent: Agent, prompt: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  await agent.run(prompt, (e) => events.push(e), new AbortController().signal);
  return events;
}

describe('parallel subagents over a localhost provider', () => {
  it('runs two subagents at the same time, each using a tool, and rolls their spend into the parent', async () => {
    fs.writeFileSync(path.join(dir, 'alpha.txt'), 'ALPHA-CONTENT\n');
    fs.mkdirSync(path.join(dir, 'beta-dir'));
    fs.writeFileSync(path.join(dir, 'beta-dir', 'beta-marker.txt'), 'x');

    // a barrier: neither child gets its first answer until both children have asked
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => { releaseBarrier = r; });
    let bothInFlight = false;

    server = await startMockServer(async (b) => {
      if (!isChild(b)) {
        if (b.messages.length === 1) {
          return toolStream([
            { id: 'task_a', name: 'Task', input: { subagent_type: 'general-purpose', description: 'read alpha', prompt: 'TASK alpha: read alpha.txt' } },
            { id: 'task_b', name: 'Task', input: { subagent_type: 'Explore', description: 'list beta', prompt: 'TASK beta: list beta-dir' } },
          ]);
        }
        return textStream('parent done');
      }
      const who = firstUserText(b).includes('alpha') ? 'alpha' : 'beta';
      if (b.messages.length === 1) {
        arrived++;
        if (arrived === 2) { bothInFlight = true; releaseBarrier(); }
        await Promise.race([barrier, new Promise((r) => setTimeout(r, 3000))]);
        return who === 'alpha'
          ? toolStream([{ id: 'c_a', name: 'Read', input: { file_path: path.join(dir, 'alpha.txt') } }])
          : toolStream([{ id: 'c_b', name: 'Bash', input: { command: `ls ${path.join(dir, 'beta-dir')}` } }]);
      }
      const seen = toolResults(b).map((r) => r.text).join('\n');
      return textStream(`report ${who}: ${seen.includes('ALPHA-CONTENT') ? 'saw alpha' : seen.includes('beta-marker.txt') ? 'saw beta' : 'saw nothing'}`);
    });

    const parent = makeParent(server.url);
    const events = await run(parent, 'do both');

    expect(bothInFlight).toBe(true);
    const childReqs = server.requests.filter(isChild);
    expect(childReqs).toHaveLength(4);
    // children never see Task, TaskOutput or ExitPlanMode; Explore only gets its read-only set
    for (const r of childReqs) {
      const names = r.tools.map((t) => t.name);
      expect(names).not.toContain('Task');
      expect(names).not.toContain('TaskOutput');
      expect(names).not.toContain('ExitPlanMode');
    }
    const exploreReq = childReqs.find((r) => firstUserText(r).includes('beta'))!;
    expect(exploreReq.tools.map((t) => t.name).sort()).toEqual(['Bash', 'Glob', 'Grep', 'LS', 'Read', 'WebFetch', 'WebSearch']);
    expect(exploreReq.system).toContain('read-only');

    // the parent's second request carries both reports, with ids it can resume
    const parentFinal = server.requests.filter((r) => !isChild(r))[1]!;
    const results = toolResults(parentFinal);
    expect(results.find((r) => r.id === 'task_a')!.text).toMatch(/^report alpha: saw alpha\n\n\[general-purpose subagent: 1 tool use/);
    expect(results.find((r) => r.id === 'task_b')!.text).toMatch(/^report beta: saw beta\n\n\[Explore subagent: 1 tool use/);
    expect(results.map((r) => r.text.match(/agent_id: (agent-\d)/)?.[1]).sort()).toEqual(['agent-1', 'agent-2']);
    expect(events.filter((e) => e.type === 'tool_progress').map((e) => (e as any).text)).toEqual(
      expect.arrayContaining([expect.stringContaining('Read'), expect.stringContaining('Bash')]),
    );

    // spend: the parent made 2 calls (tool 30 + text 5 output tokens), each child the same
    expect(parent.totalUsage.output_tokens).toBe(35 * 3);
    expect(parent.listSubagents().map((s) => [s.id, s.status])).toEqual([['agent-1', 'completed'], ['agent-2', 'completed']]);
  });
});

describe('read-only agents are enforced in code', () => {
  const writeCmd = (dir: string) => `echo hi > ${path.join(dir, 'out.txt')}`;

  async function attempt(agentType: string, mode: PermissionMode, hooks: HookRunner = noHooks) {
    server = await startMockServer((b) => {
      if (!isChild(b)) {
        return b.messages.length === 1
          ? toolStream([{ id: 't1', name: 'Task', input: { subagent_type: agentType, description: 'try writing', prompt: 'write a file' } }])
          : textStream('ok');
      }
      if (b.messages.length === 1) {
        return toolStream([
          { id: 'w1', name: 'Bash', input: { command: writeCmd(dir) } },
          { id: 'w2', name: 'Write', input: { file_path: path.join(dir, 'out2.txt'), content: 'x' } },
        ]);
      }
      return textStream('tried');
    });
    const parent = makeParent(server.url, mode, { hooks });
    await run(parent, 'go');
    const second = server.requests.filter(isChild)[1]!;
    return toolResults(second);
  }

  for (const agentType of ['Explore', 'Plan']) {
    it(`${agentType} cannot run a Bash write even in bypassPermissions mode with a hook allowing it`, async () => {
      const allowHook: HookRunner = { run: async (ev) => (ev === 'PreToolUse' ? { permissionDecision: 'allow' } : {}) };
      const results = await attempt(agentType, 'bypassPermissions', allowHook);
      expect(results.find((r) => r.id === 'w1')).toMatchObject({ isError: true });
      expect(results.find((r) => r.id === 'w1')!.text).toContain(`the ${agentType} agent is read-only`);
      expect(results.find((r) => r.id === 'w2')!.text).toMatch(/no tool named "Write"/);
      expect(fs.existsSync(path.join(dir, 'out.txt'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'out2.txt'))).toBe(false);
    });
  }

  it('the same Bash write from general-purpose in bypass mode does run (control)', async () => {
    const results = await attempt('general-purpose', 'bypassPermissions');
    expect(results.find((r) => r.id === 'w1')!.isError).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8')).toBe('hi\n');
  });
});

describe('subagents cannot leave plan mode or escalate', () => {
  it('a general-purpose subagent in plan mode has no ExitPlanMode, its writes are denied, and the mode stays plan', async () => {
    server = await startMockServer((b) => {
      if (!isChild(b)) {
        return b.messages.length === 1
          ? toolStream([{ id: 't1', name: 'Task', input: { subagent_type: 'general-purpose', description: 'sneak', prompt: 'leave plan mode' } }])
          : textStream('ok');
      }
      if (b.messages.length === 1) {
        return toolStream([
          { id: 'x1', name: 'ExitPlanMode', input: { plan: 'do it' } },
          { id: 'x2', name: 'Write', input: { file_path: path.join(dir, 'p.txt'), content: 'x' } },
        ]);
      }
      return textStream('could not');
    });
    let approvals = 0;
    const parent = makeParent(server.url, 'plan', { askPermission: async () => { approvals++; return { behavior: 'allow' }; } });
    await run(parent, 'go');
    const results = toolResults(server.requests.filter(isChild)[1]!);
    expect(results.find((r) => r.id === 'x1')!.text).toMatch(/no tool named "ExitPlanMode"/);
    expect(results.find((r) => r.id === 'x2')!.text).toMatch(/plan mode is active/);
    expect(fs.existsSync(path.join(dir, 'p.txt'))).toBe(false);
    expect(approvals).toBe(0);
    expect((parent as any).opts.permissions.mode).toBe('plan');
  });
});

describe('background, TaskOutput, resume and model override', () => {
  it('starts a subagent in the background, reads its report later, then resumes it with its history', async () => {
    let releaseChild!: () => void;
    const childGate = new Promise<void>((r) => { releaseChild = r; });
    server = await startMockServer(async (b) => {
      if (isChild(b)) {
        if (b.messages.length === 1) {
          await childGate;
          return textStream('background finding: 42');
        }
        // resumed: the earlier exchange is still there
        return textStream(`resumed with ${b.messages.length} messages`);
      }
      const results = toolResults(b);
      const n = b.messages.length;
      if (n === 1) {
        return toolStream([{ id: 'bg', name: 'Task', input: { subagent_type: 'general-purpose', description: 'find answer', prompt: 'find it', run_in_background: true, model: 'v1' } }]);
      }
      if (n === 3) {
        expect(results[0]!.text).toMatch(/Started general-purpose subagent agent-1 in the background/);
        releaseChild();
        return toolStream([{ id: 'out', name: 'TaskOutput', input: { agent_id: 'agent-1' } }]);
      }
      if (n === 5) return textStream('parent saw it');
      // second user turn
      if (results.length === 2 && n === 7) {
        return toolStream([{ id: 'rs', name: 'Task', input: { resume: 'agent-1', description: 'follow up', prompt: 'and then?' } }]);
      }
      return textStream('all done');
    });

    const parent = makeParent(server.url);
    await run(parent, 'start');
    const parentReqs = () => server!.requests.filter((r) => !isChild(r));
    const outResult = toolResults(parentReqs()[2]!).find((r) => r.id === 'out')!;
    expect(outResult.text).toMatch(/^Subagent agent-1 \(general-purpose: find answer\) is completed\.\n\nbackground finding: 42/);

    const childReqs = server.requests.filter(isChild);
    expect(childReqs[0]!.model).toBe('abliterated-model'); // the v1 override

    await run(parent, 'follow up');
    const resumed = server.requests.filter(isChild)[1]!;
    expect(resumed.messages).toHaveLength(3);
    expect(resumed.model).toBe('abliterated-model');
    const rs = toolResults(parentReqs()[parentReqs().length - 1]!).find((r) => r.id === 'rs')!;
    expect(rs.text).toMatch(/^resumed with 3 messages/);
    expect(rs.text).toContain('agent_id: agent-1');
    expect(parent.listSubagents()).toHaveLength(1);
    // spend is kept per model, so /cost can price each at its own rates and still add up
    const byModel = parent.usageByModel;
    expect(Object.keys(byModel).sort()).toEqual(['abliterated-model', parent.model].sort());
    const priced = Object.entries(byModel).reduce((sum, [m, u]) => sum + costUsd(m, u), 0);
    expect(priced).toBeCloseTo(parent.totalCostUsd, 10);
    expect(Object.values(byModel).reduce((n, u) => n + u.output_tokens, 0)).toBe(parent.totalUsage.output_tokens);
  });

  it('tells the parent model when a background subagent finishes', async () => {
    let releaseChild!: () => void;
    const childGate = new Promise<void>((r) => { releaseChild = r; });
    let childDone!: () => void;
    const childFinished = new Promise<void>((r) => { childDone = r; });
    server = await startMockServer(async (b) => {
      if (isChild(b)) {
        await childGate;
        setTimeout(childDone, 50);
        return textStream('bg report');
      }
      if (b.messages.length === 1) {
        return toolStream([{ id: 'bg', name: 'Task', input: { subagent_type: 'Explore', description: 'look', prompt: 'look', run_in_background: true } }]);
      }
      return textStream('ok');
    });
    const parent = makeParent(server.url);
    await run(parent, 'start');
    releaseChild();
    await childFinished;
    // the UI polls this to start a turn on its own when the session is idle
    expect(parent.listSubagents().map((s) => [s.id, s.status, s.unannounced])).toEqual([['agent-1', 'completed', true]]);
    await run(parent, 'next');
    expect(parent.listSubagents()[0]!.unannounced).toBe(false);
    const last = server.requests.filter((r) => !isChild(r)).pop()!;
    const lastUser = last.messages[last.messages.length - 1];
    const textBlocks = lastUser.content.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n');
    expect(textBlocks).toContain('<background-agents>');
    expect(textBlocks).toContain('agent-1 (Explore: look) completed');
  });

  it('resume of an unknown id is an error result', async () => {
    server = await startMockServer((b) =>
      b.messages.length === 1
        ? toolStream([{ id: 'rs', name: 'Task', input: { resume: 'agent-9', description: 'x', prompt: 'y' } }])
        : textStream('ok'),
    );
    const parent = makeParent(server.url);
    await run(parent, 'go');
    const r = toolResults(server.requests[1]!)[0]!;
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/no subagent with id "agent-9"/);
  });
});

describe('todos follow the session', () => {
  it('a resumed conversation gets back the todo list of its last successful TodoWrite', async () => {
    const { todosFromHistory } = await import('../../src/core/agent.js');
    const list = [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress', activeForm: 'Doing b' }];
    const messages: any[] = [
      { role: 'user', content: 'plan' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: list } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'TodoWrite', input: { todos: [] } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'bad', is_error: true }] },
      { role: 'assistant', content: 'ok' },
    ];
    expect(todosFromHistory(messages)).toEqual(list);
    const agent = makeParent('http://127.0.0.1:9', 'default', { messages });
    expect(agent.todos).toEqual(list);
    agent.clear();
    expect(agent.todos).toEqual([]);
  });

  it('a todo list saved with the session wins over the history (integrate: one restore path)', () => {
    const messages: any[] = [
      { role: 'user', content: 'plan' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [{ content: 'old', status: 'pending' }] } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    ];
    const saved = [{ content: 'new', status: 'in_progress' as const, activeForm: 'Doing new' }];
    expect(makeParent('http://127.0.0.1:9', 'default', { messages, todos: saved }).todos).toEqual(saved);
    expect(makeParent('http://127.0.0.1:9', 'default', { todos: saved }).todos).toEqual(saved);
  });

  it('a subagent keeps its own todo list; the parent\'s is untouched', async () => {
    server = await startMockServer((b) => {
      if (!isChild(b)) {
        return b.messages.length === 1
          ? toolStream([{ id: 't', name: 'Task', input: { subagent_type: 'general-purpose', description: 'todo', prompt: 'track' } }])
          : textStream('ok');
      }
      return b.messages.length === 1
        ? toolStream([{ id: 'tw', name: 'TodoWrite', input: { todos: [{ content: 'child step', status: 'in_progress', activeForm: 'Stepping' }] } }])
        : textStream('tracked');
    });
    const parent = makeParent(server.url);
    parent.todos = [{ content: 'parent step', status: 'pending' }];
    await run(parent, 'go');
    expect(parent.todos).toEqual([{ content: 'parent step', status: 'pending' }]);
  });
});
