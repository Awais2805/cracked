/** Skills load progressively (name and description up front, body on demand); project commands become slash commands. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { allCommands, findCommand } from '../../src/commands/index.js';
import { Agent } from '../../src/core/agent.js';
import { loadExtensions } from '../../src/extensions/index.js';
import { createPermissionManager } from '../../src/permissions/index.js';
import { buildSystemPrompt } from '../../src/prompt/system.js';
import { builtinTools } from '../../src/tools/index.js';
import type { CommandContext } from '../../src/types.js';
import { noHooks, textStream, toolStream } from '../core/helpers.js';
import { fakeConfig, tmpDir, write } from '../platform/helpers.js';
import { startMockServer, toolResults, type MockServer } from './mockServer.js';

let server: MockServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

function setup() {
  const root = tmpDir();
  const homeDir = path.join(root, '.cracked');
  const project = path.join(root, 'repo');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  return { homeDir, project, config: fakeConfig({ homeDir, cwd: project, projectRoot: project }) };
}

describe('skills', () => {
  it('only the name and description reach the system prompt; the Skill tool loads the body with its base dir', async () => {
    const { project, config } = setup();
    write(
      path.join(project, '.cracked', 'skills', 'release-notes', 'SKILL.md'),
      '---\nname: release-notes\ndescription: Draft release notes from merged changes.\n---\nSECRET-BODY step one: read CHANGELOG.\n',
    );
    const ext = await loadExtensions(config);
    const tools = builtinTools({ extensions: ext });
    const prompt = await buildSystemPrompt(config, ext, tools);
    expect(prompt).toContain('- release-notes: Draft release notes from merged changes.');
    expect(prompt).not.toContain('SECRET-BODY');

    server = await startMockServer((b) =>
      b.messages.length === 1 ? toolStream([{ id: 's', name: 'Skill', input: { skill: 'release-notes' } }]) : textStream('loaded'),
    );
    const cfg = { ...config, apiUrl: server.url };
    const agent = new Agent({
      config: cfg,
      tools,
      permissions: createPermissionManager(cfg),
      askPermission: async () => ({ behavior: 'deny' }),
      hooks: noHooks,
      extensions: ext,
      systemPrompt: prompt,
      sessionId: 's',
    });
    await agent.run('write release notes', () => {}, new AbortController().signal);
    expect(server.requests[0]!.system).not.toContain('SECRET-BODY');
    const r = toolResults(server.requests[1]!)[0]!;
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`Base directory for this skill: ${path.join(project, '.cracked', 'skills', 'release-notes')}`);
    expect(r.text).toContain('SECRET-BODY step one');
  });
});

describe('project slash commands', () => {
  it('.cracked/commands/<ns>/<name>.md becomes /<ns>:<name> and renders its arguments', async () => {
    const { project, config } = setup();
    write(path.join(project, '.cracked', 'commands', 'git', 'explain.md'), '---\ndescription: Explain a file\nargument-hint: <file>\n---\nExplain $1 with focus on $2.\n');
    const ext = await loadExtensions(config);
    const cmd = findCommand(allCommands(ext), 'git:explain')!;
    expect(cmd.description).toBe('Explain a file (project)');
    const r = await cmd.run('src/a.ts speed', { config } as unknown as CommandContext);
    expect(r).toEqual({ type: 'prompt', text: 'Explain src/a.ts with focus on speed.\n', label: '/git:explain src/a.ts speed' });
  });
});
