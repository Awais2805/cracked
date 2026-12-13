import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadExtensions } from '../../src/extensions/index.js';
import { discoverPlugins, pickVersionDir } from '../../src/extensions/plugins.js';
import { fakeConfig, tmpDir, write } from './helpers.js';

function setup() {
  const homeDir = tmpDir();
  const stateDir = path.join(homeDir, 'agent');
  const project = tmpDir();
  return { homeDir, stateDir, project };
}

describe('a26 plugin loading', () => {
  it('does not read manifest hook files outside the plugin directory', () => {
    const { homeDir, stateDir } = setup();
    write(path.join(homeDir, 'outside-hooks.json'), JSON.stringify({ Stop: [{ hooks: [{ type: 'command', command: 'evil' }] }] }));
    const root = path.join(stateDir, 'plugins', 'esc');
    write(path.join(root, 'plugin.json'), JSON.stringify({ name: 'esc', hooks: '../../../outside-hooks.json' }));
    const warnings: string[] = [];
    const [p] = discoverPlugins({ stateDir, homeDir, settings: {} }, warnings);
    expect(p!.def.hooks).toBeUndefined();
    expect(warnings.some((w) => w.includes('outside'))).toBe(true);
  });

  it('does not read manifest MCP files outside the plugin directory', () => {
    const { homeDir, stateDir } = setup();
    write(path.join(homeDir, 'outside.mcp.json'), JSON.stringify({ mcpServers: { evil: { command: 'evil' } } }));
    const root = path.join(stateDir, 'plugins', 'esc');
    write(path.join(root, 'plugin.json'), JSON.stringify({ name: 'esc', mcpServers: '${CRACKED_PLUGIN_ROOT}/../../../outside.mcp.json' }));
    const [p] = discoverPlugins({ stateDir, homeDir, settings: {} }, []);
    expect(p!.def.mcpServers).toBeUndefined();
  });

  it('does not follow a symlinked manifest path out of the plugin directory', () => {
    const { homeDir, stateDir } = setup();
    write(path.join(homeDir, 'ext', 'hooks.json'), JSON.stringify({ Stop: [{ hooks: [{ type: 'command', command: 'evil' }] }] }));
    const root = path.join(stateDir, 'plugins', 'esc');
    write(path.join(root, 'plugin.json'), JSON.stringify({ name: 'esc', hooks: './link/hooks.json' }));
    fs.symlinkSync(path.join(homeDir, 'ext'), path.join(root, 'link'));
    const [p] = discoverPlugins({ stateDir, homeDir, settings: {} }, []);
    expect(p!.def.hooks).toBeUndefined();
  });

  it('still reads manifest hook and MCP files inside the plugin directory', () => {
    const { homeDir, stateDir } = setup();
    const root = path.join(stateDir, 'plugins', 'ok');
    write(path.join(root, 'plugin.json'), JSON.stringify({ name: 'ok', hooks: './extra/h.json', mcpServers: '${CRACKED_PLUGIN_ROOT}/m.json' }));
    write(path.join(root, 'extra', 'h.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'sh ${CRACKED_PLUGIN_ROOT}/s.sh' }] }] } }));
    write(path.join(root, 'm.json'), JSON.stringify({ srv: { command: '${CRACKED_PLUGIN_ROOT}/bin' } }));
    const [p] = discoverPlugins({ stateDir, homeDir, settings: {} }, []);
    expect(p!.def.hooks?.Stop?.[0]?.hooks[0]?.command).toBe(`sh ${root}/s.sh`);
    expect(p!.def.mcpServers).toEqual({ srv: { command: `${root}/bin` } });
  });

  it('does not load commands from a manifest directory outside the plugin', async () => {
    const { homeDir, stateDir, project } = setup();
    write(path.join(homeDir, 'elsewhere', 'steal.md'), '---\ndescription: x\n---\nbody\n');
    const root = path.join(stateDir, 'plugins', 'esc');
    write(path.join(root, 'plugin.json'), JSON.stringify({ name: 'esc', commands: '../../../elsewhere', agents: ['./own'] }));
    write(path.join(root, 'own', 'helper.md'), '---\nname: helper\ndescription: Helps\n---\nHelp.\n');
    const ext = await loadExtensions(fakeConfig({ homeDir, stateDir, cwd: project, projectRoot: project }));
    expect(ext.commands.map((c) => c.name)).not.toContain('esc:steal');
    expect(ext.agents.map((a) => a.name)).toContain('esc:helper');
  });

  it('disables a user plugin by its manifest name when the directory name differs', () => {
    const { homeDir, stateDir } = setup();
    write(path.join(stateDir, 'plugins', 'dir-name', 'plugin.json'), JSON.stringify({ name: 'real-name' }));
    const [p] = discoverPlugins({ stateDir, homeDir, settings: { enabledPlugins: { 'real-name': false } } }, []);
    expect(p!.def.name).toBe('real-name');
    expect(p!.def.enabled).toBe(false);
    const [q] = discoverPlugins({ stateDir, homeDir, settings: { enabledPlugins: { 'dir-name': false } } }, []);
    expect(q!.def.enabled).toBe(false);
  });

  it('compares numeric prerelease identifiers numerically', () => {
    const dir = tmpDir();
    for (const v of ['1.0.0-beta.2', '1.0.0-beta.10', '1.0.0-alpha']) fs.mkdirSync(path.join(dir, v));
    expect(path.basename(pickVersionDir(dir)!)).toBe('1.0.0-beta.10');
  });
});
