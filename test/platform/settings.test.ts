import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  importLegacySettings,
  loadSettings,
  loadSettingsDetailed,
  mergeSettings,
  redactSettings,
  settingsFilePath,
  updateSettingsFile,
} from '../../src/config/settings.js';
import { parseEnvFile } from '../../src/config/index.js';
import { tmpDir, write } from './helpers.js';

function fixture() {
  const root = tmpDir();
  const home = path.join(root, 'home', '.cracked');
  const stateDir = path.join(home, 'agent');
  const project = path.join(root, 'repo');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  const cwd = path.join(project, 'src', 'deep');
  fs.mkdirSync(cwd, { recursive: true });
  return { root, home, stateDir, project, cwd };
}

const hook = (command: string) => [{ hooks: [{ type: 'command', command }] }];

describe('settings merge', () => {
  it('applies legacy < user < project < local precedence', () => {
    const f = fixture();
    write(path.join(f.home, 'settings.json'), JSON.stringify({
      model: 'legacy-model',
      theme: 'light', // not imported from the legacy file
      voice: { enabled: true }, // unknown key, ignored
      env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '65', FOO: 'legacy' },
      enabledPlugins: { 'a@m': true, 'b@m': true },
      hooks: { Notification: hook('legacy-notify') },
      permissions: { allow: ['Read', 'Bash(ls:*)'] },
    }));
    write(path.join(f.stateDir, 'settings.json'), JSON.stringify({
      model: 'user-model',
      effort: 'low',
      env: { BAR: 'user' },
      enabledPlugins: { 'b@m': false },
      hooks: { Notification: hook('user-notify'), Stop: hook('user-stop') },
      permissions: { allow: ['Read', 'Edit'], deny: ['Bash(rm:*)'] },
    }));
    write(path.join(f.project, '.cracked', 'settings.json'), JSON.stringify({
      model: 'project-model',
      permissions: { allow: ['Bash(npm test:*)'], defaultMode: 'acceptEdits' },
      hooks: { Stop: hook('project-stop') },
    }));
    write(path.join(f.project, '.cracked', 'settings.local.json'), JSON.stringify({
      model: 'local-model',
      permissions: { deny: ['Bash(rm:*)', 'WebFetch'] },
    }));

    const { settings: s, sources } = loadSettingsDetailed(f.cwd, f.stateDir);
    expect(sources.map((x) => x.scope)).toEqual(['legacy', 'user', 'project', 'local']);
    expect(s.model).toBe('local-model');
    expect(s.effort).toBe('low');
    expect(s.theme).toBeUndefined();
    expect((s as any).voice).toBeUndefined();
    expect(s.autoCompactPct).toBe(65);
    expect(s.env).toEqual({ FOO: 'legacy', BAR: 'user' });
    expect(s.enabledPlugins).toEqual({ 'a@m': true, 'b@m': false });
    expect(s.permissions?.allow).toEqual(['Read', 'Bash(ls:*)', 'Edit', 'Bash(npm test:*)']);
    expect(s.permissions?.deny).toEqual(['Bash(rm:*)', 'WebFetch']);
    expect(s.permissions?.defaultMode).toBe('acceptEdits');
    expect(s.hooks?.Notification?.map((m) => m.hooks[0]!.command)).toEqual(['legacy-notify', 'user-notify']);
    expect(s.hooks?.Stop?.map((m) => m.hooks[0]!.command)).toEqual(['user-stop', 'project-stop']);
  });

  it('records unparseable files as sources with an error and keeps going', () => {
    const f = fixture();
    write(path.join(f.stateDir, 'settings.json'), '{ not json');
    write(path.join(f.project, '.cracked', 'settings.json'), JSON.stringify({ model: 'p' }));
    const { settings, sources } = loadSettingsDetailed(f.cwd, f.stateDir);
    expect(settings.model).toBe('p');
    expect(sources[0]!.error).toMatch(/invalid JSON/);
  });

  it('uses the cwd as project root outside git', () => {
    const root = tmpDir();
    expect(settingsFilePath('project', root, path.join(root, 'state'))).toBe(path.join(root, '.cracked', 'settings.json'));
    expect(settingsFilePath('local', root, path.join(root, 'state'))).toBe(path.join(root, '.cracked', 'settings.local.json'));
    expect(settingsFilePath('user', root, path.join(root, 'state'))).toBe(path.join(root, 'state', 'settings.json'));
  });

  it('deep-merges plain objects and replaces scalars and arrays', () => {
    const m = mergeSettings(
      { statusLine: { type: 'command', command: 'a', padding: 1 }, mcpServers: { x: { command: 'x' } }, foo: [1, 2] },
      { statusLine: { type: 'command', command: 'b' }, mcpServers: { y: { url: 'http://y' } }, foo: [3] },
    );
    expect(m.statusLine).toEqual({ type: 'command', command: 'b', padding: 1 });
    expect(Object.keys(m.mcpServers!)).toEqual(['x', 'y']);
    expect(m.foo).toEqual([3]);
  });

  it('imports only compatible legacy keys', () => {
    const s = importLegacySettings({ model: 'm', modelAliases: { a: 'b' }, statusLine: { type: 'command', command: 'echo' }, env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: 'abc' } });
    expect(s).toEqual({ model: 'm', statusLine: { type: 'command', command: 'echo' }, env: {} });
  });

  it('updateSettingsFile writes atomically, creating directories', () => {
    const f = fixture();
    updateSettingsFile('local', f.cwd, f.stateDir, (s) => {
      s.permissions = { allow: ['Read'] };
    });
    updateSettingsFile('local', f.cwd, f.stateDir, (s) => {
      s.permissions!.allow!.push('Edit');
    });
    const file = path.join(f.project, '.cracked', 'settings.local.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ permissions: { allow: ['Read', 'Edit'] } });
    expect(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(loadSettings(f.cwd, f.stateDir).permissions?.allow).toEqual(['Read', 'Edit']);
  });

  it('refuses to overwrite a settings file that does not parse', () => {
    const f = fixture();
    write(path.join(f.stateDir, 'settings.json'), '{oops');
    expect(() => updateSettingsFile('user', f.cwd, f.stateDir, () => {})).toThrow(/cannot update/);
    expect(fs.readFileSync(path.join(f.stateDir, 'settings.json'), 'utf8')).toBe('{oops');
  });

  it('refuses to write the shared legacy file through the project scope', () => {
    const root = tmpDir();
    const home = path.join(root, '.cracked');
    // cwd == the directory that holds the shared home: project settings == legacy settings
    expect(() => updateSettingsFile('project', root, path.join(home, 'agent'), () => {})).toThrow(/legacy/);
  });

  it('redacts secret-looking values', () => {
    const r = redactSettings({ env: { API_KEY: 'abc', PLAIN: 'x' }, mcpServers: { s: { url: 'u', headers: { Authorization: 'Bearer t' } } } });
    expect(r.env).toEqual({ API_KEY: '<redacted>', PLAIN: 'x' });
    expect((r.mcpServers as any).s.headers.Authorization).toBe('<redacted>');
  });

  it('parses a shell-style provider file without executing it', () => {
    expect(parseEnvFile('# c\nAPI_URL=https://x.test/ # note\nexport KEY="a b"\nQ=\'$(rm -rf)\'\nbad line')).toEqual({
      API_URL: 'https://x.test/',
      KEY: 'a b',
      Q: '$(rm -rf)',
    });
  });
});
