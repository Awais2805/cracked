import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { allCommands } from '../../src/commands/index.js';
import { loadExtensions, pluginHooks } from '../../src/extensions/index.js';
import { pickVersionDir } from '../../src/extensions/plugins.js';
import { fakeConfig, tmpDir, write } from './helpers.js';

function fixture() {
  const root = tmpDir();
  const homeDir = path.join(root, '.cracked');
  const stateDir = path.join(homeDir, 'agent');
  const project = path.join(root, 'repo');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });

  write(path.join(stateDir, 'skills', 'pdf-tools', 'SKILL.md'), '---\nname: pdf\ndescription: Work with PDF files\nallowed-tools: Read, Bash(pdftotext:*)\n---\nUse pdftotext.\n');
  write(path.join(stateDir, 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: Reviews code\ntools: Read, Grep\nmodel: flash\n---\nYou review code.\n');
  write(path.join(stateDir, 'agents', 'broken.md'), '---\nname: [unclosed\ndescription: x: y: z\n---\nStill usable body.\n');
  write(path.join(stateDir, 'agents', 'empty.md'), '---\nname: empty\n---\n');
  write(path.join(stateDir, 'commands', 'git', 'sync.md'), '---\ndescription: Sync the branch\nargument-hint: <branch>\n---\nSync with $1.\n');
  write(path.join(stateDir, 'commands', 'hello.md'), 'Say hello to $ARGUMENTS.\n');
  write(path.join(stateDir, 'commands', 'help.md'), 'Shadowing a builtin.\n');
  write(path.join(stateDir, 'output-styles', 'terse.md'), '---\ndescription: Very short\n---\nAnswer in one line.\n');
  write(path.join(project, '.cracked', 'commands', 'hello.md'), '---\ndescription: project hello\n---\nProject hello $ARGUMENTS\n');
  write(path.join(project, '.cracked', 'skills', 'deploy', 'SKILL.md'), '---\ndescription: Deploy the app\n---\nRun make deploy.\n');

  // legacy marketplace plugin with two versions
  const plugBase = path.join(homeDir, 'plugins', 'cache', 'mkt', 'toolkit');
  for (const v of ['1.2.0', '1.10.0']) {
    const r = path.join(plugBase, v);
    write(path.join(r, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'toolkit', version: v, description: 'Kit' }));
  }
  const kit = path.join(plugBase, '1.10.0');
  write(path.join(kit, 'hooks', 'hooks.json'), JSON.stringify({
    description: 'x',
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 "${CLAUDE_PLUGIN_ROOT}/hooks/pre.py"', timeout: 5 }] }],
      NotAnEvent: [{ hooks: [{ type: 'command', command: 'nope' }] }],
    },
  }));
  write(path.join(kit, '.mcp.json'), JSON.stringify({ mcpServers: { kitsrv: { command: '${CLAUDE_PLUGIN_ROOT}/bin/server', args: ['--root', '${CLAUDE_PLUGIN_ROOT}'] } } }));
  write(path.join(kit, 'skills', 'lint', 'SKILL.md'), '---\nname: lint\ndescription: Lint things\n---\nLint body at ${CLAUDE_PLUGIN_ROOT}.\n');
  write(path.join(kit, 'agents', 'helper.md'), '---\nname: helper\ndescription: Helps\ntools: [Read, Glob]\n---\nHelper prompt.\n');
  write(path.join(kit, 'commands', 'run.md'), '---\ndescription: Run it\n---\nbash ${CLAUDE_PLUGIN_ROOT}/run.sh $ARGUMENTS\n');

  // a disabled legacy plugin
  const off = path.join(homeDir, 'plugins', 'cache', 'mkt', 'offplug', '1.0.0');
  write(path.join(off, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'offplug' }));
  write(path.join(off, 'hooks', 'hooks.json'), JSON.stringify({ Stop: [{ hooks: [{ type: 'command', command: 'off' }] }] }));
  write(path.join(off, 'commands', 'x.md'), 'x');

  // a user plugin (enabled by default), with a top-level hooks map and a broken .mcp.json
  const mine = path.join(stateDir, 'plugins', 'mine');
  write(path.join(mine, 'plugin.json'), JSON.stringify({ name: 'mine' }));
  write(path.join(mine, 'hooks', 'hooks.json'), JSON.stringify({ Stop: [{ hooks: [{ type: 'command', command: 'sh ${CRACKED_PLUGIN_ROOT}/stop.sh' }] }] }));
  write(path.join(mine, '.mcp.json'), '{broken');
  write(path.join(mine, 'output-styles', 'pirate.md'), '---\nname: pirate\ndescription: Arr\n---\nTalk like a pirate.\n');

  const config = fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project, settings: { enabledPlugins: { 'toolkit@mkt': true } } });
  return { root, homeDir, stateDir, project, kit, mine, config };
}

describe('extension loading', () => {
  it('loads skills, agents, commands, plugins and output styles', async () => {
    const f = fixture();
    const ext = await loadExtensions(f.config);

    const skills = Object.fromEntries(ext.skills.map((s) => [s.name, s]));
    expect(Object.keys(skills).sort()).toEqual(['deploy', 'pdf', 'toolkit:lint']);
    expect(skills.pdf!.allowedTools).toEqual(['Read', 'Bash(pdftotext:*)']);
    expect(skills.pdf!.source).toBe('user');
    expect(skills.deploy!.source).toBe('project');
    expect(skills['toolkit:lint']!.plugin).toBe('toolkit');
    expect(await skills['toolkit:lint']!.load()).toBe(`Lint body at ${f.kit}.`);

    const agents = Object.fromEntries(ext.agents.map((a) => [a.name, a]));
    expect(Object.keys(agents)).toEqual(expect.arrayContaining(['general-purpose', 'Explore', 'Plan', 'reviewer', 'toolkit:helper']));
    expect(agents.Explore!.tools).toEqual(['Glob', 'Grep', 'LS', 'Read', 'WebFetch', 'WebSearch', 'Bash']);
    expect(agents['general-purpose']!.tools).toBeUndefined();
    expect(agents.reviewer).toMatchObject({ tools: ['Read', 'Grep'], model: 'flash', systemPrompt: 'You review code.', source: 'user' });
    expect(agents['toolkit:helper']!.tools).toEqual(['Read', 'Glob']);
    expect(agents.empty).toBeUndefined();
    // broken YAML is read leniently, with a warning
    expect(ext.warnings!.some((w) => w.includes('broken.md'))).toBe(true);

    const cmds = Object.fromEntries(ext.commands.map((c) => [c.name, c]));
    expect(Object.keys(cmds).sort()).toEqual(['git:sync', 'hello', 'help', 'toolkit:run']);
    expect(cmds.hello!.source).toBe('project'); // project overrides user
    expect(cmds['git:sync']!.argumentHint).toBe('<branch>');
    expect(await cmds['git:sync']!.render('main', f.project)).toBe('Sync with main.\n');
    expect(await cmds['toolkit:run']!.render('--fast', f.project)).toBe(`bash ${f.kit}/run.sh --fast\n`);

    const plugins = Object.fromEntries(ext.plugins.map((p) => [p.name, p]));
    expect(plugins.toolkit).toMatchObject({ enabled: true, marketplace: 'mkt', version: '1.10.0', root: f.kit });
    expect(plugins.offplug!.enabled).toBe(false);
    expect(plugins.mine!.enabled).toBe(true);
    expect(plugins.toolkit!.mcpServers).toEqual({ kitsrv: { command: `${f.kit}/bin/server`, args: ['--root', f.kit] } });
    expect(ext.warnings!.some((w) => w.includes(path.join(f.mine, '.mcp.json')))).toBe(true);

    expect(ext.outputStyles.map((s) => s.name)).toEqual(expect.arrayContaining(['default', 'explanatory', 'learning', 'terse', 'pirate']));
  });

  it('merges enabled plugin hooks with the root expanded', async () => {
    const f = fixture();
    const ext = await loadExtensions(f.config);
    const hooks = pluginHooks(ext);
    expect(Object.keys(hooks).sort()).toEqual(['PreToolUse', 'Stop']);
    expect(hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: `python3 "${f.kit}/hooks/pre.py"`, timeout: 5, env: { CLAUDE_PLUGIN_ROOT: f.kit, CRACKED_PLUGIN_ROOT: f.kit } }] }]);
    expect(hooks.Stop!.map((m) => m.hooks[0]!.command)).toEqual([`sh ${f.mine}/stop.sh`]); // offplug is disabled
  });

  it('respects explicit disabling of user plugins and reloads in place', async () => {
    const f = fixture();
    f.config.settings.enabledPlugins = { 'toolkit@mkt': true, mine: false };
    const ext = await loadExtensions(f.config);
    expect(ext.plugins.find((p) => p.name === 'mine')!.enabled).toBe(false);
    const skillsRef = ext.skills;
    write(path.join(f.stateDir, 'skills', 'new', 'SKILL.md'), '---\ndescription: New\n---\nbody');
    await ext.reload();
    expect(ext.skills).toBe(skillsRef);
    expect(ext.skills.some((s) => s.name === 'new')).toBe(true);
  });

  it('builds slash commands: builtins win, custom ones render prompts', async () => {
    const f = fixture();
    const ext = await loadExtensions(f.config);
    const cmds = allCommands(ext);
    const help = cmds.filter((c) => c.name === 'help');
    expect(help).toHaveLength(1);
    expect(await help[0]!.run('', {} as any)).toEqual({ type: 'picker', picker: 'help' });
    const sync = cmds.find((c) => c.name === 'git:sync')!;
    const res = await sync.run('dev', { config: f.config } as any);
    expect(res).toEqual({ type: 'prompt', text: 'Sync with dev.\n', label: '/git:sync dev' });
    for (const name of ['clear', 'compact', 'model', 'effort', 'resume', 'cost', 'status', 'config', 'permissions', 'agents', 'skills', 'plugins', 'mcp', 'hooks', 'memory', 'init', 'review', 'security-review', 'output-style', 'todos', 'context', 'export', 'doctor', 'version', 'exit', 'add-dir', 'bashes']) {
      expect(cmds.some((c) => c.name === name), name).toBe(true);
    }
  });
});

describe('plugin version selection', () => {
  it('prefers live versions, then the highest semver, then the newest hash dir', () => {
    const base = tmpDir();
    for (const v of ['1.9.0', '1.10.0', '2.0.0-beta.1']) fs.mkdirSync(path.join(base, 'p', v), { recursive: true });
    expect(path.basename(pickVersionDir(path.join(base, 'p'))!)).toBe('2.0.0-beta.1');
    fs.mkdirSync(path.join(base, 'p', '2.0.0'));
    expect(path.basename(pickVersionDir(path.join(base, 'p'))!)).toBe('2.0.0');
    fs.mkdirSync(path.join(base, 'p', '3.0.0'));
    write(path.join(base, 'p', '3.0.0', '.orphaned_at'), '1');
    expect(path.basename(pickVersionDir(path.join(base, 'p'))!)).toBe('2.0.0');
    fs.rmSync(path.join(base, 'p', '2.0.0'), { recursive: true });
    fs.rmSync(path.join(base, 'p', '2.0.0-beta.1'), { recursive: true });
    expect(path.basename(pickVersionDir(path.join(base, 'p'))!)).toBe('1.10.0');

    const h = path.join(base, 'h');
    fs.mkdirSync(path.join(h, 'aaa111'), { recursive: true });
    fs.mkdirSync(path.join(h, 'bbb222'), { recursive: true });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(h, 'bbb222'), old, old);
    expect(path.basename(pickVersionDir(h)!)).toBe('aaa111');
  });
});
