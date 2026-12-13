import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadExtensions } from '../../src/extensions/index.js';
import { fakeConfig, tmpDir, write } from './helpers.js';

function setup() {
  const root = tmpDir();
  const homeDir = path.join(root, '.cracked');
  const stateDir = path.join(homeDir, 'agent');
  const project = path.join(root, 'repo');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, homeDir, stateDir, project };
}

const locked: string[] = [];
afterEach(() => {
  for (const p of locked.splice(0)) fs.chmodSync(p, 0o755);
});
const canLock = typeof process.getuid === 'function' && process.getuid() !== 0;

describe('a25 extension discovery', () => {
  it('project definitions override user ones on a name clash, user ones override plugins', async () => {
    const { homeDir, stateDir, project } = setup();
    write(path.join(stateDir, 'skills', 's', 'SKILL.md'), '---\nname: s\ndescription: user\n---\nu\n');
    write(path.join(project, '.cracked', 'skills', 's', 'SKILL.md'), '---\nname: s\ndescription: project\n---\np\n');
    write(path.join(stateDir, 'agents', 'a.md'), '---\ndescription: user\n---\nu\n');
    write(path.join(project, '.cracked', 'agents', 'a.md'), '---\ndescription: project\n---\np\n');
    write(path.join(stateDir, 'commands', 'git', 'sync.md'), '---\ndescription: user\n---\nu\n');
    write(path.join(project, '.cracked', 'commands', 'git', 'sync.md'), '---\ndescription: project\n---\np\n');
    const ext = await loadExtensions(fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project }));
    expect(ext.skills.filter((s) => s.name === 's').map((s) => s.description)).toEqual(['project']);
    expect(ext.agents.filter((a) => a.name === 'a').map((a) => a.source)).toEqual(['project']);
    expect(ext.commands.filter((c) => c.name === 'git:sync').map((c) => c.description)).toEqual(['project']);
  });

  it('a command directory symlinked back to its parent does not breed nested phantom commands', async () => {
    const { homeDir, stateDir, project } = setup();
    const dir = path.join(stateDir, 'commands');
    write(path.join(dir, 'hello.md'), 'hi\n');
    fs.symlinkSync(dir, path.join(dir, 'loop'));
    const ext = await loadExtensions(fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project }));
    expect(ext.commands.map((c) => c.name)).toEqual(['hello']);
  });

  it.skipIf(!canLock)('an unreadable command subdirectory is reported, not silently dropped', async () => {
    const { homeDir, stateDir, project } = setup();
    const sub = path.join(stateDir, 'commands', 'git');
    write(path.join(sub, 'sync.md'), 'sync\n');
    write(path.join(stateDir, 'commands', 'ok.md'), 'ok\n');
    fs.chmodSync(sub, 0o000);
    locked.push(sub);
    const ext = await loadExtensions(fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project }));
    expect(ext.commands.map((c) => c.name)).toEqual(['ok']);
    expect(ext.warnings!.some((w) => w.includes(sub))).toBe(true);
  });

  it.skipIf(!canLock)('an unreadable skill directory is reported, not silently dropped', async () => {
    const { homeDir, stateDir, project } = setup();
    const skill = path.join(stateDir, 'skills', 'secret');
    write(path.join(skill, 'SKILL.md'), '---\ndescription: d\n---\nbody\n');
    fs.chmodSync(skill, 0o000);
    locked.push(skill);
    const ext = await loadExtensions(fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project }));
    expect(ext.skills.map((s) => s.name)).toEqual([]);
    expect(ext.warnings!.some((w) => w.includes(skill))).toBe(true);
  });

  it.skipIf(!canLock)('an unreadable command file is reported and the rest still load', async () => {
    const { homeDir, stateDir, project } = setup();
    const f = write(path.join(stateDir, 'commands', 'bad.md'), 'x\n');
    write(path.join(stateDir, 'commands', 'good.md'), 'y\n');
    fs.chmodSync(f, 0o000);
    locked.push(f);
    const ext = await loadExtensions(fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project }));
    expect(ext.commands.map((c) => c.name)).toEqual(['good']);
    expect(ext.warnings!.some((w) => w.includes(f))).toBe(true);
  });

  it('working from a symlinked home does not load the shared home as project extensions', async () => {
    const { root, stateDir, homeDir } = setup();
    // the user home is reached through a symlink, the cwd is its real path
    const realHome = path.join(root, 'realhome');
    fs.mkdirSync(realHome);
    fs.renameSync(homeDir, path.join(realHome, '.cracked'));
    const linkHome = path.join(root, 'linkhome');
    fs.symlinkSync(realHome, linkHome);
    const linkedHomeDir = path.join(linkHome, '.cracked');
    write(path.join(linkedHomeDir, 'commands', 'stray.md'), 'not a project command\n');
    const ext = await loadExtensions(
      fakeConfig({ homeDir: linkedHomeDir, stateDir: path.join(linkedHomeDir, 'agent'), cwd: realHome, projectRoot: realHome }),
    );
    expect(ext.commands.map((c) => c.name)).not.toContain('stray');
    void stateDir;
  });
});
