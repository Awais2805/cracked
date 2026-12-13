import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatChecks, runDoctor } from '../../src/commands/doctor.js';
import { fakeConfig, tmpDir, write } from './helpers.js';

// A temp HOME so keyFilePath() never points at the real ~/.config/cracked/key.
let home: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ['HOME', 'CRACKED_API_KEY']) saved[k] = process.env[k];
  home = tmpDir('cracked-a16-');
  process.env.HOME = home;
  delete process.env.CRACKED_API_KEY;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const keyFile = () => path.join(home, '.config', 'cracked', 'key');
// 127.0.0.1:1 refuses at once, so the API check never leaves localhost.
const cfg = (over: Parameters<typeof fakeConfig>[0] extends infer T ? Partial<T> : never = {}) =>
  fakeConfig({ homeDir: path.join(home, '.cracked'), cwd: home, apiUrl: 'http://127.0.0.1:1', ...over });
const check = async (name: string, c = cfg()) => (await runDoctor(c)).find((x) => x.name === name)!;

describe('a16 doctor: API key', () => {
  it('reports the key file, not CRACKED_API_KEY, when the env var is only whitespace', async () => {
    write(keyFile(), 'k');
    fs.chmodSync(keyFile(), 0o600);
    process.env.CRACKED_API_KEY = '   ';
    const c = await check('API key', cfg({ apiKey: 'k' }));
    expect(c.level).toBe('ok');
    expect(c.detail).toContain(keyFile());
    expect(c.detail).not.toContain('CRACKED_API_KEY');
  });

  it('reports CRACKED_API_KEY when it is set', async () => {
    process.env.CRACKED_API_KEY = 'envkey';
    const c = await check('API key', cfg({ apiKey: 'envkey' }));
    expect(c).toMatchObject({ level: 'ok', detail: 'set via CRACKED_API_KEY' });
  });

  it('fails with a pointer to the key file when no key exists', async () => {
    const c = await check('API key', cfg({ apiKey: '' }));
    expect(c.level).toBe('fail');
    expect(c.detail).toContain(keyFile());
  });

  it('says the key file is empty when it exists but holds no key', async () => {
    write(keyFile(), '  \n');
    fs.chmodSync(keyFile(), 0o600);
    const c = await check('API key', cfg({ apiKey: '' }));
    expect(c.level).toBe('fail');
    expect(c.detail).toContain('empty');
  });

  it.skipIf(process.platform === 'win32')('warns when the key file is readable by group or others', async () => {
    write(keyFile(), 'k');
    fs.chmodSync(keyFile(), 0o644);
    const c = await check('API key', cfg({ apiKey: 'k' }));
    expect(c.level).toBe('warn');
    expect(c.detail).toMatch(/chmod 600/);
    expect(c.detail).toContain('644');
  });

  it.skipIf(process.platform === 'win32')('is ok when the key file is mode 600', async () => {
    write(keyFile(), 'k');
    fs.chmodSync(keyFile(), 0o600);
    const c = await check('API key', cfg({ apiKey: 'k' }));
    expect(c.level).toBe('ok');
  });

  it.skipIf(process.platform === 'win32')('warns about a loose key file even when CRACKED_API_KEY is used', async () => {
    write(keyFile(), 'k');
    fs.chmodSync(keyFile(), 0o640);
    process.env.CRACKED_API_KEY = 'envkey';
    const c = await check('API key', cfg({ apiKey: 'envkey' }));
    expect(c.level).toBe('warn');
    expect(c.detail).toContain('CRACKED_API_KEY');
  });
});

describe('a16 doctor: other checks', () => {
  it('skips the API check without a key, and fails it on an unreachable server', async () => {
    expect(await check('API', cfg({ apiKey: '' }))).toMatchObject({ level: 'warn', detail: 'skipped (no key)' });
    const api = await check('API', cfg({ apiKey: 'k' }));
    expect(api.level).toBe('fail');
    expect(api.detail).toContain('127.0.0.1:1');
  });

  it('reports the running Node.js version as ok (>= 20)', async () => {
    const c = await check('Node.js');
    expect(c.level).toBe('ok');
    expect(c.detail).toBe(`v${process.versions.node}`);
  });

  it('warns (does not crash) when git is not on PATH', async () => {
    const savedPath = process.env.PATH;
    process.env.PATH = tmpDir('cracked-a16-empty-path-');
    try {
      const c = await check('git');
      expect(c.level).toBe('warn');
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('fails the Settings check with each broken file and its error', async () => {
    const c = await check(
      'Settings',
      cfg({
        settingsSources: [
          { scope: 'user', path: '/u/settings.json' },
          { scope: 'project', path: '/p/settings.json', error: 'Unexpected token' },
        ],
      }),
    );
    expect(c.level).toBe('fail');
    expect(c.detail).toBe('/p/settings.json: Unexpected token');
  });

  it('is ok with no settings files, and warns on a missing base prompt', async () => {
    expect(await check('Settings')).toMatchObject({ level: 'ok', detail: 'no settings files (defaults)' });
    expect((await check('Base prompt')).level).toBe('warn');
  });

  it('formatChecks aligns names and handles an empty list', () => {
    const s = formatChecks([
      { level: 'ok', name: 'a', detail: 'x' },
      { level: 'fail', name: 'long', detail: 'y' },
    ]);
    expect(s).toBe('[ok]   a     x\n[fail] long  y');
    expect(formatChecks([])).toBe('');
  });
});
