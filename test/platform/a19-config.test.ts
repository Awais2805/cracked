import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_API_URL, loadConfig, readApiKey } from '../../src/config/index.js';
import { tmpDir, write } from './helpers.js';

const VARS = ['HOME', 'CRACKED_HOME', 'CRACKED_STATE_DIR', 'CRACKED_API_KEY', 'CRACKED_API_URL', 'A19_FROM_SETTINGS'];
let saved: Record<string, string | undefined>;
let root: string;
let home: string;
let crackedHome: string;
let keyFile: string;

beforeEach(() => {
  saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  root = tmpDir('cracked-a19-');
  home = path.join(root, 'home');
  crackedHome = path.join(home, '.cracked');
  keyFile = path.join(home, '.config', 'cracked', 'key');
  fs.mkdirSync(crackedHome, { recursive: true });
  process.env.HOME = home; // keyFilePath() uses os.homedir(), which follows HOME
  process.env.CRACKED_HOME = crackedHome;
  delete process.env.CRACKED_STATE_DIR;
  delete process.env.CRACKED_API_KEY;
  delete process.env.CRACKED_API_URL;
});

afterEach(() => {
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('a19 API key resolution', () => {
  it('prefers CRACKED_API_KEY over the key file', () => {
    write(keyFile, 'file-key\n');
    process.env.CRACKED_API_KEY = 'env-key';
    expect(readApiKey()).toBe('env-key');
  });

  it('trims whitespace, CRLF and newlines from both sources', () => {
    write(keyFile, '  file-key\r\n\n');
    expect(readApiKey()).toBe('file-key');
    process.env.CRACKED_API_KEY = '\t env-key \n';
    expect(readApiKey()).toBe('env-key');
  });

  it('falls back to the file when CRACKED_API_KEY is blank', () => {
    write(keyFile, 'file-key');
    process.env.CRACKED_API_KEY = '   \n';
    expect(readApiKey()).toBe('file-key');
  });

  it('returns empty and loadConfig throws ConfigError when no key exists', async () => {
    expect(readApiKey()).toBe('');
    write(keyFile, ' \n');
    expect(readApiKey()).toBe('');
    await expect(loadConfig({ cwd: root })).rejects.toBeInstanceOf(ConfigError);
    const cfg = await loadConfig({ cwd: root, allowMissingKey: true });
    expect(cfg.apiKey).toBe('');
  });

  it('honours a key supplied through settings.env', async () => {
    write(path.join(crackedHome, 'agent', 'settings.json'), JSON.stringify({ env: { CRACKED_API_KEY: ' s-key ' } }));
    const cfg = await loadConfig({ cwd: root });
    expect(cfg.apiKey).toBe('s-key');
  });
});

describe('a19 base URL and defaults', () => {
  beforeEach(() => {
    process.env.CRACKED_API_KEY = 'k';
  });

  it('defaults the URL, model, small model and effort', async () => {
    const cfg = await loadConfig({ cwd: root });
    expect(cfg.apiUrl).toBe(DEFAULT_API_URL);
    expect(cfg.model).toBe('abliterated-model-large-v2');
    expect(cfg.smallModel).toBe('abliterated-model-large-flash');
    expect(cfg.effort).toBe('high');
    expect(cfg.permissionMode).toBe('default');
    expect(cfg.systemPromptFile).toBe(path.join(crackedHome, 'CRACKED.md'));
  });

  it('reads API_URL from the provider file and strips trailing slashes', async () => {
    write(path.join(crackedHome, '.cracked'), 'export API_URL="https://p.test.invalid/" # provider\n');
    expect((await loadConfig({ cwd: root })).apiUrl).toBe('https://p.test.invalid');
  });

  it('CRACKED_API_URL beats the provider file', async () => {
    write(path.join(crackedHome, '.cracked'), 'API_URL=https://file.test.invalid\n');
    process.env.CRACKED_API_URL = ' https://env.test.invalid// ';
    expect((await loadConfig({ cwd: root })).apiUrl).toBe('https://env.test.invalid');
  });

  it('flags beat settings for model, effort and permission mode', async () => {
    write(path.join(crackedHome, 'agent', 'settings.json'), JSON.stringify({ model: 'v1', effort: 'low', permissions: { defaultMode: 'plan' } }));
    const fromSettings = await loadConfig({ cwd: root });
    expect(fromSettings.model).toBe('abliterated-model');
    expect(fromSettings.effort).toBe('low');
    expect(fromSettings.permissionMode).toBe('plan');
    const fromFlags = await loadConfig({ cwd: root, model: 'flash', effort: 'max', dangerouslySkipPermissions: true });
    expect(fromFlags.model).toBe('abliterated-model-large-flash');
    expect(fromFlags.effort).toBe('max');
    expect(fromFlags.permissionMode).toBe('bypassPermissions');
  });
});

describe('a19 relative file flags resolve against --cwd', () => {
  beforeEach(() => {
    process.env.CRACKED_API_KEY = 'k';
  });

  it('reads --system-prompt-file and --append-system-prompt-file relative to --cwd', async () => {
    const proj = path.join(root, 'proj');
    write(path.join(proj, 'base.md'), 'BASE');
    write(path.join(proj, 'extra.md'), 'EXTRA');
    const cfg = await loadConfig({ cwd: proj, systemPromptFile: 'base.md', appendSystemPromptFile: 'extra.md' });
    expect(cfg.systemPromptFile).toBe(path.join(proj, 'base.md'));
    expect(cfg.appendSystemPrompt).toBe('EXTRA');
  });

  it('reads --mcp-config relative to --cwd', async () => {
    const proj = path.join(root, 'proj');
    write(path.join(proj, 'mcp.json'), JSON.stringify({ mcpServers: { a19: { command: 'true' } } }));
    const cfg = await loadConfig({ cwd: proj, mcpConfig: ['mcp.json'] });
    expect(cfg.settings.mcpServers?.a19).toEqual({ command: 'true' });
    expect(cfg.settingsSources?.some((s) => s.path === path.join(proj, 'mcp.json'))).toBe(true);
  });
});
