import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildSystemPrompt } from '../../src/prompt/system.js';
import type { ExtensionRegistry, SkillDef } from '../../src/types.js';
import { fakeConfig, tmpDir } from './helpers.js';

function ext(skills: Partial<SkillDef>[] = []): ExtensionRegistry {
  return {
    skills: skills.map((s) => ({ name: 's', description: 'd', path: '', dir: '', source: 'user', load: async () => '', ...s })) as SkillDef[],
    agents: [],
    commands: [],
    plugins: [],
    outputStyles: [],
    reload: async () => {},
  };
}

function setup() {
  const root = tmpDir();
  const homeDir = path.join(root, '.cracked');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  return fakeConfig({ homeDir, cwd });
}

describe('a32 system prompt tool guidance', () => {
  it('does not tell the model to prefer file tools that are not attached', async () => {
    const p = await buildSystemPrompt(setup(), ext(), [{ name: 'Bash' }, { name: 'Read' }] as any);
    const line = p.split('\n').find((l) => l.includes('Prefer the dedicated file tools'));
    expect(line).toBeDefined();
    expect(line).toContain('Read');
    for (const missing of ['Edit', 'Write', 'Glob', 'Grep']) expect(line).not.toMatch(new RegExp(`\\b${missing}\\b`));
  });

  it('omits the file-tool preference entirely when no file tools are attached', async () => {
    const p = await buildSystemPrompt(setup(), ext(), [{ name: 'Bash' }] as any);
    expect(p).not.toContain('Prefer the dedicated file tools');
  });

  it('keeps the full list when all file tools are attached', async () => {
    const tools = ['Read', 'Edit', 'Write', 'Glob', 'Grep'].map((name) => ({ name }));
    const p = await buildSystemPrompt(setup(), ext(), tools as any);
    expect(p).toContain('Prefer the dedicated file tools (Read, Edit, Write, Glob, Grep)');
  });

  it('does not list skills "loadable with the Skill tool" when the Skill tool is not attached', async () => {
    const p = await buildSystemPrompt(setup(), ext([{ name: 'deploy', description: 'Deploys' }]), [{ name: 'Read' }] as any);
    expect(p).not.toContain('Skill tool');
    expect(p).not.toContain('- deploy: Deploys');
  });

  it('still lists skills when the Skill tool is attached', async () => {
    const p = await buildSystemPrompt(setup(), ext([{ name: 'deploy', description: 'Deploys\n  things' }]), [{ name: 'Skill' }] as any);
    expect(p).toContain('# Skills');
    expect(p).toContain('- deploy: Deploys things');
  });
});
