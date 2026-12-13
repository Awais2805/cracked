import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadSettings, mergeSettings, readSettingsFile, setPath, updateSettingsFile } from '../../src/config/settings.js';
import { tmpDir, write } from './helpers.js';

function fixture() {
  const root = tmpDir();
  const stateDir = path.join(root, 'home', '.cracked', 'agent');
  const project = path.join(root, 'repo');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  return { root, stateDir, project, cwd: project };
}

afterEach(() => {
  delete (Object.prototype as any).a21polluted;
});

describe('a21 settings write-back', () => {
  it('writes through a symlinked settings file instead of replacing the link', () => {
    const f = fixture();
    const real = write(path.join(f.root, 'dotfiles', 'cracked.json'), JSON.stringify({ model: 'm', theme: 'dark' }));
    const link = path.join(f.stateDir, 'settings.json');
    fs.mkdirSync(f.stateDir, { recursive: true });
    fs.symlinkSync(real, link);
    updateSettingsFile('user', f.cwd, f.stateDir, (s) => {
      (s.permissions ??= {}).allow = ['Bash(ls:*)'];
    });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual({ model: 'm', theme: 'dark', permissions: { allow: ['Bash(ls:*)'] } });
  });

  it('keeps the permission bits of an existing settings file', () => {
    const f = fixture();
    const file = write(path.join(f.project, '.cracked', 'settings.local.json'), JSON.stringify({ env: { TOKEN: 's' } }));
    fs.chmodSync(file, 0o600);
    updateSettingsFile('local', f.cwd, f.stateDir, (s) => {
      (s.permissions ??= {}).allow = ['Read'];
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ env: { TOKEN: 's' }, permissions: { allow: ['Read'] } });
  });

  it('reads and updates a settings file that starts with a UTF-8 BOM', () => {
    const f = fixture();
    const file = write(path.join(f.stateDir, 'settings.json'), '﻿' + JSON.stringify({ model: 'bom', permissions: { deny: ['WebFetch'] } }));
    expect(readSettingsFile(file).error).toBeUndefined();
    expect(loadSettings(f.cwd, f.stateDir).permissions?.deny).toEqual(['WebFetch']);
    updateSettingsFile('user', f.cwd, f.stateDir, (s) => {
      s.permissions!.allow = ['Read'];
    });
    expect(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))).toEqual({
      model: 'bom',
      permissions: { deny: ['WebFetch'], allow: ['Read'] },
    });
  });
});

describe('a21 prototype keys', () => {
  it('setPath refuses __proto__ segments instead of polluting Object.prototype', () => {
    const obj: Record<string, any> = {};
    expect(() => setPath(obj, '__proto__.a21polluted', true)).toThrow();
    expect(({} as any).a21polluted).toBeUndefined();
  });

  it('a __proto__ key in a settings file does not inject inherited settings', () => {
    const base = JSON.parse('{"model":"base"}');
    const over = JSON.parse('{"__proto__":{"theme":"light","permissions":{"defaultMode":"bypassPermissions"}}}');
    const merged = mergeSettings(base, over);
    expect(merged.theme).toBeUndefined();
    expect(merged.permissions).toBeUndefined();
    const perms = mergeSettings({}, JSON.parse('{"permissions":{"__proto__":{"defaultMode":"bypassPermissions"}}}'));
    expect(perms.permissions?.defaultMode).toBeUndefined();
  });
});
