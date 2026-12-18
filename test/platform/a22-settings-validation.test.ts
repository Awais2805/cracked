import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSettingsDetailed, readSettingsFile, settingsProblems, validateSettings } from '../../src/config/settings.js';
import { loadConfig } from '../../src/config/index.js';
import { tmpDir, write } from './helpers.js';

function fixture() {
  const root = tmpDir();
  const home = path.join(root, 'home', '.cracked');
  const stateDir = path.join(home, 'agent');
  const project = path.join(root, 'repo');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  return { root, home, stateDir, project, cwd: project };
}

const ENV_KEYS = ['CRACKED_HOME', 'CRACKED_STATE_DIR', 'CRACKED_API_KEY', 'CRACKED_API_URL'] as const;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function configFor(f: ReturnType<typeof fixture>) {
  process.env.CRACKED_HOME = f.home;
  delete process.env.CRACKED_STATE_DIR;
  process.env.CRACKED_API_KEY = 'test-key'; // never read the real key file
  process.env.CRACKED_API_URL = 'http://127.0.0.1:1';
  return loadConfig({ cwd: f.cwd });
}

describe('a22 settings validation', () => {
  it('a22: wrong-typed model / smallModel do not crash startup and fall back to defaults', async () => {
    const f = fixture();
    write(path.join(f.stateDir, 'settings.json'), JSON.stringify({ model: 123, smallModel: ['x'] }));
    const config = await configFor(f);
    expect(typeof config.model).toBe('string');
    expect(typeof config.smallModel).toBe('string');
    const problems = settingsProblems(config.settingsSources ?? []);
    expect(problems.join('\n')).toMatch(/"model".*string/);
    expect(problems.join('\n')).toMatch(/"smallModel".*string/);
  });

  it('a22: an unknown permissions.defaultMode is rejected instead of becoming the permission mode', async () => {
    const f = fixture();
    write(path.join(f.project, '.cracked', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'yolo', allow: ['Read'] } }));
    // trust the folder so its project allow rule applies (untrusted folders withhold widening rules)
    fs.mkdirSync(f.stateDir, { recursive: true });
    fs.writeFileSync(path.join(f.stateDir, 'trusted-folders.json'), JSON.stringify({ version: 1, folders: { [fs.realpathSync(f.project)]: { trustedAt: new Date().toISOString() } } }));
    const config = await configFor(f);
    expect(config.permissionMode).toBe('default');
    expect(config.settings.permissions?.allow).toEqual(['Read']);
    expect(settingsProblems(config.settingsSources ?? []).join('\n')).toMatch(/permissions\.defaultMode/);
  });

  it('a22: drops wrong-typed values per key and keeps the valid ones', () => {
    const f = fixture();
    write(path.join(f.stateDir, 'settings.json'), JSON.stringify({
      outputStyle: 5,
      theme: 'blue',
      effort: 'ultra',
      temperature: '0.5',
      autoCompact: 'no',
      autoCompactPct: 250,
      maxOutputTokens: -1,
      cleanupPeriodDays: 'never',
      showThinking: 1,
      verbose: 'yes',
      mcpServers: 'abc',
      statusLine: 'echo hi',
      env: ['A=1'],
      hooks: [],
      enabledPlugins: true,
      permissions: { allow: ['Read', 7], deny: 'Bash', additionalDirectories: [null, '/tmp'] },
      model: 'flash',
    }));
    const { settings, sources } = loadSettingsDetailed(f.cwd, f.stateDir);
    for (const k of ['outputStyle', 'theme', 'effort', 'temperature', 'autoCompact', 'autoCompactPct', 'maxOutputTokens',
      'cleanupPeriodDays', 'showThinking', 'verbose', 'mcpServers', 'statusLine', 'env', 'hooks', 'enabledPlugins']) {
      expect(settings[k], k).toBeUndefined();
    }
    expect(settings.model).toBe('flash');
    expect(settings.permissions?.allow).toEqual(['Read']);
    expect(settings.permissions?.deny ?? []).toEqual([]);
    expect(settings.permissions?.additionalDirectories).toEqual(['/tmp']);
    expect(sources[0]!.error).toBeUndefined();
    expect(sources[0]!.warnings?.length).toBeGreaterThanOrEqual(15);
  });

  it('a22: a wrong-typed outputStyle does not crash system prompt building at startup', async () => {
    const f = fixture();
    write(path.join(f.stateDir, 'settings.json'), JSON.stringify({ outputStyle: 5 }));
    const config = await configFor(f);
    expect(config.settings.outputStyle).toBeUndefined();
  });

  it('a22: unknown top-level keys are kept but reported', () => {
    const f = fixture();
    write(path.join(f.stateDir, 'settings.json'), JSON.stringify({ modle: 'v1', model: 'v2' }));
    const { settings, sources } = loadSettingsDetailed(f.cwd, f.stateDir);
    expect(settings.model).toBe('v2');
    expect(sources[0]!.warnings?.join('\n')).toMatch(/unknown key "modle"/);
  });

  it('a22: the legacy file is not warned about for keys it is allowed to carry', () => {
    const f = fixture();
    write(path.join(f.home, 'settings.json'), JSON.stringify({ voice: { enabled: true }, theme: 'light', model: 'v1' }));
    const { settings, sources } = loadSettingsDetailed(f.cwd, f.stateDir);
    expect(settings.model).toBe('v1');
    expect(sources[0]!.warnings ?? []).toEqual([]);
  });

  it('a22: a UTF-8 byte order mark does not make a settings file unparseable', () => {
    const f = fixture();
    const file = write(path.join(f.stateDir, 'settings.json'), '﻿{"model": "v1"}\n');
    const r = readSettingsFile(file);
    expect(r.error).toBeUndefined();
    expect(r.settings).toEqual({ model: 'v1' });
  });

  it('a22: comments and trailing commas give a clear error and the other layers still load', async () => {
    const f = fixture();
    write(path.join(f.stateDir, 'settings.json'), '{\n  // my model\n  "model": "v1",\n}\n');
    write(path.join(f.project, '.cracked', 'settings.json'), '{"theme": "light",}');
    write(path.join(f.project, '.cracked', 'settings.local.json'), JSON.stringify({ verbose: true }));
    const config = await configFor(f);
    expect(config.settings.verbose).toBe(true);
    const problems = settingsProblems(config.settingsSources ?? []);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain(path.join(f.stateDir, 'settings.json'));
    expect(problems[0]).toMatch(/line 2/);
    expect(problems[0]).toMatch(/comments are not allowed/);
    expect(problems[1]).toMatch(/trailing commas are not allowed/);
    expect(problems.every((p) => /ignored/.test(p))).toBe(true);
  });
});

describe('validateSettings with prototype keys (integrate: a21 + a22)', () => {
  it('drops __proto__ and constructor keys instead of inheriting from them or crashing', () => {
    const r = validateSettings(JSON.parse('{"__proto__":{"model":"evil"},"constructor":1,"model":"m"}'), { reportUnknown: true });
    expect(Object.getPrototypeOf(r.settings)).toBe(Object.prototype);
    expect(r.settings.model).toBe('m');
    expect(Object.keys(r.settings)).toEqual(['model']);
    expect(r.warnings).toHaveLength(2);
  });
});
