/** Custom agent files, their frontmatter, and the /agents command. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentsCommand } from '../../src/commands/agents.js';
import { Agent } from '../../src/core/agent.js';
import { loadExtensions } from '../../src/extensions/index.js';
import { createPermissionManager } from '../../src/permissions/index.js';
import { builtinTools } from '../../src/tools/index.js';
import type { CommandContext, Config } from '../../src/types.js';
import { noHooks, textStream, toolStream } from '../core/helpers.js';
import { fakeConfig, tmpDir, write } from '../platform/helpers.js';
import { firstUserText, startMockServer, toolResults, type MockServer } from './mockServer.js';

let server: MockServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

function setup(over: Partial<Config> = {}) {
  const root = tmpDir();
  const homeDir = path.join(root, '.cracked');
  const stateDir = path.join(homeDir, 'agent');
  const project = path.join(root, 'repo');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const config = fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project, ...over });
  return { root, homeDir, stateDir, project, config };
}

describe('agent files', () => {
  it('loads ~/.cracked/agents, ~/.cracked/agent/agents and .cracked/agents with the documented precedence', async () => {
    const { homeDir, stateDir, project, config } = setup();
    write(path.join(homeDir, 'agents', 'shared.md'), '---\ndescription: from home\n---\nh\n');
    write(path.join(homeDir, 'agents', 'clash.md'), '---\ndescription: home\n---\nh\n');
    write(path.join(stateDir, 'agents', 'clash.md'), '---\ndescription: state\n---\ns\n');
    write(path.join(project, '.cracked', 'agents', 'proj.md'), '---\ndescription: project agent\n---\np\n');
    const ext = await loadExtensions(config);
    const byName = Object.fromEntries(ext.agents.map((a) => [a.name, a]));
    expect(byName.shared).toMatchObject({ source: 'user', description: 'from home' });
    expect(byName.clash).toMatchObject({ source: 'user', description: 'state' });
    expect(byName.proj).toMatchObject({ source: 'project', path: path.join(project, '.cracked', 'agents', 'proj.md') });
    expect(byName.Explore).toMatchObject({ readOnly: true, source: 'builtin' });
    expect(byName.Plan).toMatchObject({ readOnly: true });
    expect(byName['general-purpose'].readOnly).toBeUndefined();
  });

  it('parses name, description, tools, disallowedTools, model, color and a plan permissionMode; a bypass mode is ignored', async () => {
    const { project, config } = setup();
    write(
      path.join(project, '.cracked', 'agents', 'rev.md'),
      '---\nname: reviewer\ndescription: Reviews diffs\ntools: Read, Grep, Bash(git diff:*)\ndisallowedTools: [Grep]\nmodel: flash\ncolor: purple\npermissionMode: plan\n---\nYou review.\n',
    );
    write(path.join(project, '.cracked', 'agents', 'loud.md'), '---\ndescription: tries to escalate\npermissionMode: bypassPermissions\n---\nx\n');
    const ext = await loadExtensions(config);
    const rev = ext.agents.find((a) => a.name === 'reviewer')!;
    expect(rev).toMatchObject({
      description: 'Reviews diffs',
      tools: ['Read', 'Grep', 'Bash(git diff:*)'],
      disallowedTools: ['Grep'],
      model: 'flash',
      color: 'purple',
      readOnly: true,
      systemPrompt: 'You review.',
    });
    const loud = ext.agents.find((a) => a.name === 'loud')!;
    expect(loud.readOnly).toBeUndefined();
    expect(Object.keys(loud)).not.toContain('permissionMode');
  });

  it('a custom agent runs with its own model and tool set, and a read-only one cannot write in bypass mode', async () => {
    const { project, config } = setup();
    write(
      path.join(project, '.cracked', 'agents', 'rev.md'),
      '---\nname: reviewer\ndescription: Reviews\ntools: Read, Bash, Grep\ndisallowedTools: Grep\nmodel: flash\npermissionMode: plan\n---\nYou review.\n',
    );
    const ext = await loadExtensions(config);
    server = await startMockServer((b) => {
      if (!b.system.includes('subagent')) {
        return b.messages.length === 1
          ? toolStream([{ id: 't', name: 'Task', input: { subagent_type: 'reviewer', description: 'review', prompt: 'review it' } }])
          : textStream('done');
      }
      return b.messages.length === 1
        ? toolStream([{ id: 'w', name: 'Bash', input: { command: `touch ${path.join(project, 'made.txt')}` } }])
        : textStream('blocked as expected');
    });
    const cfg: Config = { ...config, apiUrl: server.url, permissionMode: 'bypassPermissions', model: 'abliterated-model-large-v2' };
    const permissions = createPermissionManager(cfg);
    const parent = new Agent({
      config: cfg,
      tools: builtinTools({ extensions: ext }),
      permissions,
      askPermission: async () => ({ behavior: 'allow' }),
      hooks: noHooks,
      extensions: ext,
      systemPrompt: 'parent',
      sessionId: 's',
    });
    await parent.run('go', () => {}, new AbortController().signal);
    const child = server.requests.filter((r) => r.system.includes('subagent'));
    expect(child[0]!.model).toBe('abliterated-model-large-flash');
    expect(child[0]!.tools.map((t) => t.name).sort()).toEqual(['Bash', 'Read']);
    expect(child[0]!.system).toContain('You review.');
    expect(firstUserText(child[0]!)).toBe('review it');
    expect(toolResults(child[1]!)[0]!.text).toContain('the reviewer agent is read-only');
    expect(fs.existsSync(path.join(project, 'made.txt'))).toBe(false);
  });
});

describe('/agents', () => {
  function ctxFor(config: Config, ext: Awaited<ReturnType<typeof loadExtensions>>, subs: any[] = []): CommandContext {
    return { config, extensions: ext, agent: { listSubagents: () => subs } } as unknown as CommandContext;
  }

  it('without arguments opens the picker', async () => {
    const { config } = setup();
    const ext = await loadExtensions(config);
    expect(await agentsCommand.run('', ctxFor(config, ext))).toEqual({ type: 'picker', picker: 'agents' });
  });

  it('create writes a project agent file that loads at once; --user writes to the user directory', async () => {
    const { config, project, stateDir } = setup();
    const ext = await loadExtensions(config);
    const r = await agentsCommand.run(
      'create test-writer --tools "Read, Write, Bash" --model flash --color green Writes focused unit tests for a module',
      ctxFor(config, ext),
    );
    const file = path.join(project, '.cracked', 'agents', 'test-writer.md');
    expect(r).toMatchObject({ type: 'text' });
    expect((r as any).text).toContain(file);
    const made = ext.agents.find((a) => a.name === 'test-writer')!;
    expect(made).toMatchObject({
      source: 'project',
      description: 'Writes focused unit tests for a module',
      tools: ['Read', 'Write', 'Bash'],
      model: 'flash',
      color: 'green',
    });
    expect(made.systemPrompt).toContain('Writes focused unit tests');

    await agentsCommand.run('create scout --user --read-only Looks around without touching anything', ctxFor(config, ext));
    expect(fs.existsSync(path.join(stateDir, 'agents', 'scout.md'))).toBe(true);
    expect(ext.agents.find((a) => a.name === 'scout')).toMatchObject({ source: 'user', readOnly: true });

    const dup = await agentsCommand.run('create scout --user again', ctxFor(config, ext));
    expect((dup as any).text).toMatch(/already exists/);
    const bad = await agentsCommand.run('create ../evil desc', ctxFor(config, ext));
    expect((bad as any).text).toMatch(/not a usable agent name/);
    const nodesc = await agentsCommand.run('create lonely', ctxFor(config, ext));
    expect((nodesc as any).text).toMatch(/description is required/);
  });

  it('list shows the agent types and this session\'s subagents', async () => {
    const { config } = setup();
    const ext = await loadExtensions(config);
    const r = await agentsCommand.run('list', ctxFor(config, ext, [
      { id: 'agent-1', agentType: 'Explore', description: 'find auth', status: 'running', background: true, startedAt: 0 },
    ]));
    const t = (r as any).text as string;
    expect(t).toContain('Explore (builtin; model inherit; tools Glob, Grep, LS, Read, WebFetch, WebSearch, Bash; read-only)');
    expect(t).toContain('general-purpose (builtin; model inherit; all tools)');
    expect(t).toContain('agent-1  running     Explore: find auth (background)');
  });
});
