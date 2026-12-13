import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadExtensions } from '../../src/extensions/index.js';
import { buildSystemPrompt, memoryFilePath, projectInstructionFiles, projectSlug } from '../../src/prompt/system.js';
import { fakeConfig, tmpDir, write } from './helpers.js';

describe('system prompt', () => {
  it('slugs a cwd', () => {
    expect(projectSlug('/home/user')).toBe('-home-user');
    expect(projectSlug('/a/b.c')).toBe('-a-b.c');
  });

  it('assembles the sections in order', async () => {
    const root = tmpDir();
    const homeDir = path.join(root, 'home', '.cracked');
    const repo = path.join(root, 'home', 'repo');
    const cwd = path.join(repo, 'pkg');
    fs.mkdirSync(cwd, { recursive: true });
    write(path.join(homeDir, 'CRACKED.md'), 'BASE PROMPT');
    write(path.join(repo, 'CRACKED.md'), 'repo rules');
    write(path.join(repo, '.cracked', 'CRACKED.md'), 'hidden repo rules');
    write(path.join(cwd, 'CRACKED.local.md'), 'local rules');
    write(path.join(homeDir, 'projects', projectSlug(cwd), 'memory', 'MEMORY.md'), '- remembered fact');
    write(path.join(homeDir, 'agent', 'skills', 's1', 'SKILL.md'), '---\ndescription: Does s1 things\n---\nbody');

    const config = fakeConfig({ homeDir, cwd, settings: { outputStyle: 'explanatory' }, appendSystemPrompt: 'APPENDED' });
    const ext = await loadExtensions(config);
    const tools: any[] = [{ name: 'TodoWrite' }, { name: 'Task' }, { name: 'Skill' }];
    const p = await buildSystemPrompt(config, ext, tools);

    expect(p.startsWith('BASE PROMPT\n\n# Tools')).toBe(true);
    const order = ['# Tools', '# Environment', '# Output style: explanatory', '# Project instructions', 'repo rules', 'hidden repo rules', 'local rules', '# Memory', '- remembered fact', '# Skills', '- s1: Does s1 things', 'APPENDED'];
    let at = -1;
    for (const marker of order) {
      const i = p.indexOf(marker, at + 1);
      expect(i, marker).toBeGreaterThan(at);
      at = i;
    }
    expect(p).toContain(`Working directory: ${cwd}`);
    expect(p).toContain('Git repository: no');
    expect(p).toContain('TodoWrite');
    expect(p).toMatch(/Reasoning effort: high/);
    // the base prompt is not repeated as a project instruction file
    expect(p.split('BASE PROMPT')).toHaveLength(2);
    expect(memoryFilePath(config)).toBe(path.join(homeDir, 'projects', projectSlug(cwd), 'memory', 'MEMORY.md'));
  });

  it('skips the base prompt file when walking up from the home directory', () => {
    const root = tmpDir();
    const homeDir = path.join(root, '.cracked');
    write(path.join(homeDir, 'CRACKED.md'), 'BASE');
    const files = projectInstructionFiles({ cwd: root, homeDir, systemPromptFile: path.join(homeDir, 'CRACKED.md') });
    expect(files).toEqual([]);
  });
});
