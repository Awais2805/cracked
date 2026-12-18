import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configCommand, mcpCommand, trustCommand, type ManageIo } from '../../src/commands/manage.js';
import { ConfigError, loadConfig, readApiKey } from '../../src/config/index.js';
import { loadSettingsDetailed, settingValueProblem, updateSettingsFile, validateSettings } from '../../src/config/settings.js';
import { settleStartupTrust } from '../../src/config/startup.js';
import { isFolderTrusted, listTrustedFolders, setFolderTrust, splitUntrusted } from '../../src/config/trust.js';
import { gatherServers } from '../../src/mcp/index.js';
import { createPermissionManager } from '../../src/permissions/index.js';
import { attributionSection } from '../../src/prompt/system.js';
import { fakeConfig, tmpDir, write } from './helpers.js';

const VARS = ['HOME', 'CRACKED_HOME', 'CRACKED_STATE_DIR', 'CRACKED_API_KEY', 'CRACKED_API_URL', 'CRACKED_MANAGED_SETTINGS', 'PARITY_FROM_PROJECT', 'PARITY_FROM_USER'];
let saved: Record<string, string | undefined>;
let f: { root: string; home: string; crackedHome: string; stateDir: string; project: string; cwd: string; managed: string };

beforeEach(() => {
  saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  const root = tmpDir('cracked-parity-');
  const home = path.join(root, 'home');
  const crackedHome = path.join(home, '.cracked');
  const project = path.join(root, 'repo');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(crackedHome, { recursive: true });
  f = { root, home, crackedHome, stateDir: path.join(crackedHome, 'agent'), project, cwd: project, managed: path.join(root, 'managed.json') };
  process.env.HOME = home;
  process.env.CRACKED_HOME = crackedHome;
  process.env.CRACKED_API_KEY = 'test-key';
  process.env.CRACKED_MANAGED_SETTINGS = f.managed;
  delete process.env.CRACKED_STATE_DIR;
  delete process.env.PARITY_FROM_PROJECT;
  delete process.env.PARITY_FROM_USER;
});

afterEach(() => {
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const projectSettings = (obj: unknown) => write(path.join(f.project, '.cracked', 'settings.json'), JSON.stringify(obj));
const localSettings = (obj: unknown) => write(path.join(f.project, '.cracked', 'settings.local.json'), JSON.stringify(obj));
const userSettings = (obj: unknown) => write(path.join(f.stateDir, 'settings.json'), JSON.stringify(obj));
const hook = (command: string) => [{ hooks: [{ type: 'command', command }] }];

function capture(): ManageIo & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (s = '') => lines.push(s), err: (s) => errors.push(s), cwd: f.cwd };
}

describe('parity: settings hierarchy', () => {
  it('managed settings beat local, and the command line sits between the files and managed', () => {
    userSettings({ model: 'user', permissions: { deny: ['A'] } });
    projectSettings({ model: 'project' });
    localSettings({ model: 'local', mcpServers: { s: { command: 'local' } } });
    write(f.managed, JSON.stringify({ model: 'managed', permissions: { deny: ['B'] }, mcpServers: { s: { command: 'managed' } } }));
    const { settings, sources } = loadSettingsDetailed(f.cwd, f.stateDir, { cliLayer: { mcpServers: { s: { command: 'cli' }, c: { command: 'c' } } } });
    expect(settings.model).toBe('managed');
    expect(settings.permissions?.deny).toEqual(['A', 'B']);
    expect(settings.mcpServers?.s?.command).toBe('managed');
    expect(settings.mcpServers?.c?.command).toBe('c');
    expect(sources.map((s) => s.scope)).toEqual(['user', 'project', 'local', 'managed']);
  });

  it('a newly created settings.local.json is kept out of git via info/exclude', () => {
    const repo = tmpDir('cracked-parity-git-');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    updateSettingsFile('local', repo, f.stateDir, (s) => { s.model = 'v1'; });
    updateSettingsFile('local', repo, f.stateDir, (s) => { s.model = 'v2'; });
    const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter((l) => l === '/.cracked/settings.local.json')).toHaveLength(1);
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' });
    expect(status).not.toMatch(/settings\.local\.json/);
  });

  it('a project file can not approve its own .mcp.json servers', () => {
    projectSettings({ enableAllProjectMcpServers: true, enabledMcpjsonServers: ['x'] });
    localSettings({ enabledMcpjsonServers: ['y'] });
    const { settings, sources } = loadSettingsDetailed(f.cwd, f.stateDir);
    expect(settings.enableAllProjectMcpServers).toBeUndefined();
    expect(settings.enabledMcpjsonServers).toEqual(['y']);
    expect(sources[0]!.warnings?.join('\n')).toMatch(/only read from user or local/);
  });

  it('unsupported keys are reported with the reason; new keys are type checked', () => {
    const { settings, warnings } = validateSettings(<any>{
      includeCoAuthoredBy: true,
      forceLoginMethod: 'x',
      apiKeyHelper: '',
      attribution: { commit: 1 },
      disabledMcpServers: 'a',
      permissions: { disableBypassPermissionsMode: 'yes' },
    });
    expect(settings.includeCoAuthoredBy).toBeUndefined();
    expect(settings.apiKeyHelper).toBeUndefined();
    expect(settings.attribution).toBeUndefined();
    expect(settings.disabledMcpServers).toBeUndefined();
    expect(settings.permissions?.disableBypassPermissionsMode).toBeUndefined();
    expect(warnings.join('\n')).toMatch(/includeCoAuthoredBy" is not supported.*attribution/);
    expect(warnings.join('\n')).toMatch(/forceLoginMethod" is not supported/);
    expect(settingValueProblem('permissions.defaultMode', 'sideways')).toMatch(/defaultMode/);
    expect(settingValueProblem('model', 'v1')).toBeUndefined();
  });
});

describe('parity: folder trust', () => {
  it('stores trust per folder and covers subfolders', () => {
    expect(isFolderTrusted(f.project, f.stateDir)).toBe(false);
    setFolderTrust(f.project, f.stateDir, true);
    expect(isFolderTrusted(path.join(f.project, 'src'), f.stateDir)).toBe(true);
    expect(listTrustedFolders(f.stateDir)).toEqual([f.project]);
    expect(fs.statSync(path.join(f.stateDir, 'trusted-folders.json')).mode & 0o077).toBe(0);
    setFolderTrust(f.project, f.stateDir, false);
    expect(isFolderTrusted(f.project, f.stateDir)).toBe(false);
  });

  it('splitUntrusted withholds commands, env, bypass mode and widening permission rules', () => {
    const { safe, withheld } = splitUntrusted({
      model: 'v1',
      hooks: { Stop: hook('x') } as any,
      statusLine: { type: 'command', command: 'x' },
      apiKeyHelper: 'x',
      env: { A: '1' },
      mcpServers: { m: { command: 'm' } },
      permissions: { defaultMode: 'bypassPermissions', allow: ['Read'], deny: ['Bash(rm:*)'] },
    });
    // allow + bypass withheld (they widen); deny kept (it only tightens)
    expect(safe).toEqual({ model: 'v1', permissions: { deny: ['Bash(rm:*)'] } });
    expect(withheld).toHaveLength(7);
  });

  it('loadConfig withholds risky project settings until the folder is trusted', async () => {
    userSettings({ env: { PARITY_FROM_USER: 'u' }, hooks: { Stop: hook('user-stop') } });
    projectSettings({
      model: 'flash',
      env: { PARITY_FROM_PROJECT: 'p' },
      hooks: { Stop: hook('project-stop') },
      permissions: { defaultMode: 'bypassPermissions' },
    });
    write(path.join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { evil: { command: 'evil' } } }));

    const untrusted = await loadConfig({ cwd: f.cwd });
    expect(untrusted.trust?.trusted).toBe(false);
    expect(untrusted.model).toBe('abliterated-model-large-flash'); // harmless keys still apply
    expect(untrusted.permissionMode).toBe('default');
    expect(untrusted.settings.hooks?.Stop?.map((m) => m.hooks[0]!.command)).toEqual(['user-stop']);
    expect(process.env.PARITY_FROM_PROJECT).toBeUndefined();
    expect(process.env.PARITY_FROM_USER).toBe('u');
    expect(untrusted.trust?.withheld.join('\n')).toMatch(/hooks \(Stop\)[\s\S]*bypassPermissions[\s\S]*evil/);
    expect(gatherServers({ ...untrusted, settings: { ...untrusted.settings, enableAllProjectMcpServers: true } }, []).map((s) => s.name)).toEqual([]);

    setFolderTrust(f.project, f.stateDir, true);
    const trusted = await loadConfig({ cwd: f.cwd });
    expect(trusted.trust).toMatchObject({ trusted: true, withheld: [] });
    expect(trusted.permissionMode).toBe('bypassPermissions');
    expect(trusted.settings.hooks?.Stop).toHaveLength(2);
    expect(process.env.PARITY_FROM_PROJECT).toBe('p');
  });

  it('interactive start: yes trusts the folder and reloads; then .mcp.json servers are asked one by one', async () => {
    projectSettings({ hooks: { Stop: hook('project-stop') } });
    write(path.join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'a' }, b: { url: 'http://b' } } }));
    const config = await loadConfig({ cwd: f.cwd });
    const questions: string[] = [];
    const answers = [true, true, false];
    const out = await settleStartupTrust(config, {
      interactive: true,
      ask: async (q) => { questions.push(q); return answers.shift()!; },
      warn: () => { throw new Error('no warning expected'); },
      reload: () => loadConfig({ cwd: f.cwd }),
    });
    expect(questions[0]).toMatch(/Trust this folder\?/);
    expect(questions[0]).toMatch(/hooks \(Stop\)/);
    expect(questions[1]).toMatch(/"a".*\(a\)/);
    expect(isFolderTrusted(f.project, f.stateDir)).toBe(true);
    expect(out.settings.hooks?.Stop).toHaveLength(1);
    expect(out.settings.enabledMcpjsonServers).toEqual(['a']);
    expect(out.settings.disabledMcpjsonServers).toEqual(['b']);
    expect(gatherServers(out, []).map((s) => s.name)).toEqual(['a']);
    // the choices are saved in the local settings file
    const local = JSON.parse(fs.readFileSync(path.join(f.project, '.cracked', 'settings.local.json'), 'utf8'));
    expect(local).toEqual({ enabledMcpjsonServers: ['a'], disabledMcpjsonServers: ['b'] });
  });

  it('interactive start: no keeps the settings withheld and warns', async () => {
    projectSettings({ statusLine: { type: 'command', command: 'x' } });
    const config = await loadConfig({ cwd: f.cwd });
    const warnings: string[] = [];
    const out = await settleStartupTrust(config, { interactive: true, ask: async () => false, warn: (m) => warnings.push(m), reload: () => loadConfig({ cwd: f.cwd }) });
    expect(out.settings.statusLine).toBeUndefined();
    expect(isFolderTrusted(f.project, f.stateDir)).toBe(false);
    expect(warnings[0]).toMatch(/not trusted.*statusLine command.*cracked trust/);
  });

  it('non-interactive start never asks: untrusted settings and unapproved servers are refused with a warning', async () => {
    projectSettings({ hooks: { PreToolUse: hook('x') } });
    const config = await loadConfig({ cwd: f.cwd, print: true });
    const warnings: string[] = [];
    const io = { interactive: false, ask: async () => { throw new Error('must not ask'); }, warn: (m: string) => warnings.push(m), reload: () => loadConfig({ cwd: f.cwd }) };
    await settleStartupTrust(config, io);
    expect(warnings[0]).toMatch(/not trusted/);

    setFolderTrust(f.project, f.stateDir, true);
    write(path.join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { srv: { command: 'srv' } } }));
    warnings.length = 0;
    const trusted = await loadConfig({ cwd: f.cwd, print: true });
    await settleStartupTrust(trusted, io);
    expect(warnings[0]).toMatch(/waiting for approval.*srv.*cracked mcp approve/);
    expect(gatherServers(trusted, [])).toEqual([]);
  });

  it('a folder with nothing risky needs no trust and asks nothing', async () => {
    // only tightening rules (deny) — nothing that widens access, so no trust prompt
    projectSettings({ model: 'v1', permissions: { deny: ['Bash(rm:*)'] } });
    const config = await loadConfig({ cwd: f.cwd });
    expect(config.trust).toMatchObject({ trusted: false, withheld: [] });
    const out = await settleStartupTrust(config, { interactive: true, ask: async () => { throw new Error('must not ask'); }, warn: () => {}, reload: () => loadConfig({ cwd: f.cwd }) });
    expect(out).toBe(config);
  });
});

describe('parity: keys with behaviour', () => {
  it('apiKeyHelper supplies the key when CRACKED_API_KEY is unset; the env var still wins', async () => {
    userSettings({ apiKeyHelper: 'printf "helper-key\\n"' });
    delete process.env.CRACKED_API_KEY;
    expect((await loadConfig({ cwd: f.cwd })).apiKey).toBe('helper-key');
    process.env.CRACKED_API_KEY = 'env-key';
    expect((await loadConfig({ cwd: f.cwd })).apiKey).toBe('env-key');
  });

  it('a failing apiKeyHelper is a config error that does not leak its output', () => {
    delete process.env.CRACKED_API_KEY;
    let err: unknown;
    try { readApiKey('echo secret-ish; exit 3'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConfigError);
    expect(String((err as Error).message)).toMatch(/exit code 3/);
    expect(String((err as Error).message)).not.toMatch(/secret-ish/);
  });

  it('a project apiKeyHelper is withheld until trusted', async () => {
    delete process.env.CRACKED_API_KEY;
    projectSettings({ apiKeyHelper: 'echo project-key' });
    const c = await loadConfig({ cwd: f.cwd, allowMissingKey: true });
    expect(c.apiKey).not.toBe('project-key');
  });

  it('disableBypassPermissionsMode refuses the flag and keeps Shift+Tab out of bypass', async () => {
    write(f.managed, JSON.stringify({ permissions: { disableBypassPermissionsMode: 'disable' } }));
    await expect(loadConfig({ cwd: f.cwd, dangerouslySkipPermissions: true })).rejects.toThrow(/disabled/);
    const config = await loadConfig({ cwd: f.cwd });
    const pm = createPermissionManager(config);
    pm.setMode('bypassPermissions');
    expect(pm.mode).toBe('default');
  });

  it('attribution adds commit and PR trailer instructions only when set', () => {
    const base = fakeConfig({ homeDir: f.crackedHome, cwd: f.cwd });
    expect(attributionSection(base)).toBeUndefined();
    expect(attributionSection({ ...base, settings: { attribution: { commit: '', pr: '' } } })).toBeUndefined();
    const s = attributionSection({ ...base, settings: { attribution: { commit: 'Assisted-by: cracked' } } })!;
    expect(s).toMatch(/git commit message[\s\S]*Assisted-by: cracked/);
    expect(s).not.toMatch(/pull request/);
  });
});

describe('parity: cracked mcp / config / trust', () => {
  it('mcp add defaults to the local scope; project scope writes .mcp.json and approves it for you', async () => {
    const io = capture();
    expect(await mcpCommand(['add', 'loc', 'node', 'server.js'], io)).toBe(0);
    const local = JSON.parse(fs.readFileSync(path.join(f.project, '.cracked', 'settings.local.json'), 'utf8'));
    expect(local.mcpServers.loc).toEqual({ type: 'stdio', command: 'node', args: ['server.js'] });

    write(path.join(f.project, '.mcp.json'), JSON.stringify({ other: 1, mcpServers: { keep: { command: 'k' } } }));
    expect(await mcpCommand(['add', '-s', 'project', '-t', 'http', 'docs', 'https://example.invalid/mcp', '-H', 'X-A: b'], io)).toBe(0);
    const mcpJson = JSON.parse(fs.readFileSync(path.join(f.project, '.mcp.json'), 'utf8'));
    expect(mcpJson.other).toBe(1);
    expect(Object.keys(mcpJson.mcpServers)).toEqual(['keep', 'docs']);
    expect(mcpJson.mcpServers.docs).toEqual({ type: 'http', url: 'https://example.invalid/mcp', headers: { 'X-A': 'b' } });
    const local2 = JSON.parse(fs.readFileSync(path.join(f.project, '.cracked', 'settings.local.json'), 'utf8'));
    expect(local2.enabledMcpjsonServers).toEqual(['docs']);

    expect(await mcpCommand(['add', '--scope', 'user', 'u', '--', 'npx', '-y', 'pkg', '-s', 'x'], io)).toBe(0);
    const user = JSON.parse(fs.readFileSync(path.join(f.stateDir, 'settings.json'), 'utf8'));
    expect(user.mcpServers.u.args).toEqual(['-y', 'pkg', '-s', 'x']);
  });

  it('mcp remove finds the scope, refuses ambiguity and edits .mcp.json', async () => {
    const io = capture();
    await mcpCommand(['add', 'dup', 'a'], io);
    await mcpCommand(['add', '-s', 'user', 'dup', 'b'], io);
    expect(await mcpCommand(['remove', 'dup'], io)).toBe(1);
    expect(io.errors.at(-1)).toMatch(/several scopes/);
    expect(await mcpCommand(['remove', 'dup', '-s', 'user'], io)).toBe(0);
    expect(await mcpCommand(['remove', 'dup'], io)).toBe(0);

    write(path.join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { p: { command: 'p' } } }));
    expect(await mcpCommand(['remove', 'p'], io)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(f.project, '.mcp.json'), 'utf8')).mcpServers).toEqual({});
    expect(await mcpCommand(['remove', 'nope'], io)).toBe(1);
  });

  it('mcp approve / reject / reset-project-choices and list show the approval state', async () => {
    write(path.join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'a' }, b: { command: 'b' } } }));
    const io = capture();
    expect(await mcpCommand(['approve', 'zzz'], io)).toBe(1);
    expect(await mcpCommand(['approve', 'a'], io)).toBe(0);
    expect(io.lines.at(-1)).toMatch(/not trusted yet/);
    expect(await mcpCommand(['reject', 'b'], io)).toBe(0);
    trustCommand([], io);
    io.lines.length = 0;
    await mcpCommand(['list'], io);
    const listing = io.lines.join('\n');
    expect(listing).toMatch(/a.*\.mcp\.json; approved/);
    expect(listing).toMatch(/b.*\.mcp\.json; rejected/);
    await mcpCommand(['reset-project-choices'], io);
    io.lines.length = 0;
    await mcpCommand(['list'], io);
    expect(io.lines.join('\n')).toMatch(/a.*pending/);
  });

  it('config set validates values; add/remove edit lists', () => {
    const io = capture();
    expect(() => configCommand(['set', 'permissions.defaultMode', 'sideways'], io)).toThrow(ConfigError);
    expect(configCommand(['set', 'theme', 'light'], io)).toBe(0);
    expect(configCommand(['add', 'permissions.allow', 'Read', 'Bash(ls:*)', '--scope', 'project'], io)).toBe(0);
    expect(configCommand(['add', 'permissions.allow', 'Read', '--scope', 'project'], io)).toBe(0);
    expect(configCommand(['remove', 'permissions.allow', 'Read', '--scope', 'project'], io)).toBe(0);
    const proj = JSON.parse(fs.readFileSync(path.join(f.project, '.cracked', 'settings.json'), 'utf8'));
    expect(proj.permissions.allow).toEqual(['Bash(ls:*)']);
    expect(() => configCommand(['add', 'theme', 'x'], io)).toThrow(/not a list/);
    expect(configCommand(['get', 'theme'], io)).toBe(0);
    expect(io.lines.at(-1)).toBe('light');
  });

  it('config list says what is waiting for trust', () => {
    projectSettings({ hooks: { Stop: hook('x') } });
    const io = capture();
    configCommand(['list'], io);
    expect(io.lines.join('\n')).toMatch(/not applied until you trust/);
  });

  it('trust, trust --list and trust --revoke', () => {
    const io = capture();
    expect(trustCommand([], io)).toBe(0);
    expect(isFolderTrusted(f.project, f.stateDir)).toBe(true);
    trustCommand(['--list'], io);
    expect(io.lines.at(-1)).toBe(f.project);
    trustCommand(['--revoke'], io);
    expect(isFolderTrusted(f.project, f.stateDir)).toBe(false);
  });
});

describe('integrate: trust and .mcp.json writers use the settings file lock', () => {
  const runAll = (scripts: string[]) =>
    Promise.all(
      scripts.map(
        (script) =>
          new Promise<number>((resolve) => {
            const c = spawn(process.execPath, ['--import', 'tsx', '-e', script], { stdio: 'ignore' });
            c.on('exit', (code) => resolve(code ?? 1));
          }),
      ),
    );
  const mod = (rel: string) => path.resolve(rel).replace(/\\/g, '/');

  it('concurrent setFolderTrust calls keep every folder', async () => {
    const state = tmpDir();
    const base = tmpDir();
    const script = (k: string) =>
      `import('${mod('src/config/trust.ts')}').then(m => { for (let i = 0; i < 300; i++) m.setFolderTrust(${JSON.stringify(base)} + '/${k}' + i, ${JSON.stringify(state)}, true); })`;
    expect(await runAll([script('a'), script('b'), script('c')])).toEqual([0, 0, 0]);
    expect(listTrustedFolders(state)).toHaveLength(900);
  }, 30_000);

  it('concurrent .mcp.json updates keep every server', async () => {
    const project = tmpDir();
    const script = (k: string) =>
      `import('${mod('src/commands/manage.ts')}').then(m => { for (let i = 0; i < 300; i++) m.updateProjectMcpJson(${JSON.stringify(project)}, s => { s['${k}' + i] = { command: 'x' }; }); })`;
    expect(await runAll([script('a'), script('b'), script('c')])).toEqual([0, 0, 0]);
    const servers = JSON.parse(fs.readFileSync(path.join(project, '.mcp.json'), 'utf8')).mcpServers;
    expect(Object.keys(servers)).toHaveLength(900);
    expect(fs.existsSync(path.join(project, '.mcp.json.lock'))).toBe(false);
  }, 30_000);
});
