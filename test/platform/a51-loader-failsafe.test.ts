import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadExtensions } from '../../src/extensions/index.js';
import { fakeConfig, tmpDir, write } from './helpers.js';

/**
 * Failure-safety of the extension loaders: a broken plugin, skill, agent or command must become a
 * warning, never a crash, and must not take the healthy extensions down with it.
 */
function load(build: (p: { stateDir: string; project: string }) => void) {
  const homeDir = tmpDir();
  const stateDir = path.join(homeDir, 'agent');
  const project = tmpDir();
  fs.mkdirSync(stateDir, { recursive: true });
  build({ stateDir, project });
  const config = fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project, settings: {} });
  return loadExtensions(config);
}

describe('a51 loader fails safe', () => {
  it('a plugin with invalid-JSON manifest still loads under its directory name, with a warning', async () => {
    const reg = await load(({ stateDir }) => {
      write(path.join(stateDir, 'plugins', 'broken', '.claude-plugin', 'plugin.json'), '{ not json ');
      write(path.join(stateDir, 'plugins', 'broken', 'skills', 's', 'SKILL.md'), '---\nname: s\ndescription: survives\n---\nb');
      write(path.join(stateDir, 'plugins', 'good', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'good', version: '1.0.0' }));
    });
    // the broken manifest does not stop discovery: the plugin is kept (fallback name) and the good one loads
    expect(reg.plugins.map((p) => p.name).sort()).toEqual(['broken', 'good']);
    expect(reg.plugins.find((p) => p.name === 'broken')!.enabled).toBe(true);
    // its component (a skill) still loads, qualified by the fallback name
    expect(reg.skills.map((s) => s.name)).toContain('broken:s');
    expect(reg.warnings!.some((w) => /invalid JSON/.test(w))).toBe(true);
  });

  it('a manifest that is not a JSON object is reported, not fatal', async () => {
    const reg = await load(({ stateDir }) => {
      write(path.join(stateDir, 'plugins', 'arr', '.claude-plugin', 'plugin.json'), '[1,2,3]');
    });
    expect(reg.plugins.map((p) => p.name)).toContain('arr');
    expect(reg.warnings!.some((w) => /manifest is not a JSON object/.test(w))).toBe(true);
  });

  it('a skill directory with no SKILL.md is skipped silently; a broken skill warns but others load', async () => {
    const reg = await load(({ stateDir }) => {
      const skills = path.join(stateDir, 'skills');
      write(path.join(skills, 'good', 'SKILL.md'), '---\nname: good\ndescription: ok\n---\nbody');
      fs.mkdirSync(path.join(skills, 'empty'), { recursive: true }); // no SKILL.md
      write(path.join(skills, 'nodesc', 'SKILL.md'), '---\nname: nodesc\n---\n');
      write(path.join(skills, 'badyaml', 'SKILL.md'), '---\nname: [unterminated\n---\nbody');
    });
    expect(reg.skills.map((s) => s.name)).toContain('good');
    // the empty directory does not generate a warning (missing is normal) but does not crash either
    expect(reg.warnings!.some((w) => /empty[/\\]SKILL\.md/.test(w))).toBe(false);
    expect(reg.warnings!.some((w) => /no description/.test(w))).toBe(true);
    expect(reg.warnings!.some((w) => /read it leniently/.test(w))).toBe(true);
  });

  it('an oversized SKILL.md is skipped with a warning rather than read into memory', async () => {
    const reg = await load(({ stateDir }) => {
      const body = '---\nname: huge\ndescription: d\n---\n' + 'x'.repeat(1024 * 1024 + 1);
      write(path.join(stateDir, 'skills', 'huge', 'SKILL.md'), body);
      write(path.join(stateDir, 'skills', 'small', 'SKILL.md'), '---\nname: small\ndescription: ok\n---\nb');
    });
    expect(reg.skills.map((s) => s.name)).toContain('small');
    expect(reg.skills.map((s) => s.name)).not.toContain('huge');
    expect(reg.warnings!.some((w) => /larger than 1 MiB/.test(w))).toBe(true);
  });

  it('an agent with an empty prompt is skipped with a warning; a no-frontmatter agent still loads', async () => {
    const reg = await load(({ stateDir }) => {
      write(path.join(stateDir, 'agents', 'empty.md'), '---\nname: empty\ndescription: d\n---\n   \n');
      write(path.join(stateDir, 'agents', 'plain.md'), 'Just a body line used as the description.');
    });
    expect(reg.agents.map((a) => a.name)).toContain('plain');
    expect(reg.agents.map((a) => a.name)).not.toContain('empty');
    expect(reg.warnings!.some((w) => /empty prompt/.test(w))).toBe(true);
  });

  it('reload() rebuilds the registry in place and clears stale warnings', async () => {
    const homeDir = tmpDir();
    const stateDir = path.join(homeDir, 'agent');
    const project = tmpDir();
    write(path.join(stateDir, 'skills', 'nodesc', 'SKILL.md'), '---\nname: nodesc\n---\n');
    const reg = await loadExtensions(fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project, settings: {} }));
    expect(reg.warnings!.some((w) => /no description/.test(w))).toBe(true);
    // fix the skill on disk, then reload: the warning must be gone and the array identity preserved
    fs.writeFileSync(path.join(stateDir, 'skills', 'nodesc', 'SKILL.md'), '---\nname: nodesc\ndescription: now described\n---\nb');
    const sameRef = reg.skills;
    await reg.reload();
    expect(reg.skills).toBe(sameRef); // spliced in place, not replaced
    expect(reg.warnings!.some((w) => /no description/.test(w))).toBe(false);
  });
});
