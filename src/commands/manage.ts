/**
 * The management subcommands: `cracked mcp ...`, `cracked config ...` and `cracked trust ...`.
 * They only read and write files (they never start the agent), and print through `io`.
 */
import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import { ConfigError, loadConfig } from '../config/index.js';
import { crackedHome, defaultStateDir, findProjectRoot, withFileLock, writeFileAtomic } from '../config/paths.js';
import {
  getPath,
  loadSettingsDetailed,
  parseSettingValue,
  readSettingsFile,
  redactSettings,
  setPath,
  settingsFilePath,
  updateSettingsFile,
  settingValueProblem,
  type SettingsScope,
} from '../config/settings.js';
import { recordMcpChoices } from '../config/startup.js';
import { isFolderTrusted, listTrustedFolders, projectMcpJsonServers, setFolderTrust } from '../config/trust.js';
import { loadExtensions } from '../extensions/index.js';
import { projectMcpApproval } from '../mcp/index.js';
import type { McpServerConfig } from '../types.js';

export interface ManageIo {
  out(s?: string): void;
  err(s: string): void;
  cwd: string;
}

export const defaultIo = (): ManageIo => ({
  out: (s = '') => process.stdout.write(s + '\n'),
  err: (s) => process.stderr.write(s + '\n'),
  cwd: process.cwd(),
});

function takeFlag(args: string[], names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return undefined; // everything after -- is data (an MCP server's argv)
    for (const n of names) {
      if (a === n && i + 1 < args.length) {
        const v = args[i + 1]!;
        args.splice(i, 2);
        return v;
      }
      if (a.startsWith(`${n}=`)) {
        args.splice(i, 1);
        return a.slice(n.length + 1);
      }
    }
  }
  return undefined;
}

function takeBool(args: string[], names: string[]): boolean {
  const stop = args.indexOf('--');
  const i = args.findIndex((a, k) => (stop < 0 || k < stop) && names.includes(a));
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

function parseScope(raw: string | undefined, fallback: SettingsScope): SettingsScope {
  if (!raw) return fallback;
  if (raw === 'user' || raw === 'global') return 'user';
  if (raw === 'project' || raw === 'local') return raw;
  throw new ConfigError(`unknown scope "${raw}" (use user, project or local)`);
}

function dirs(io: ManageIo) {
  const stateDir = defaultStateDir(crackedHome());
  fs.mkdirSync(stateDir, { recursive: true });
  return { stateDir, cwd: io.cwd, root: findProjectRoot(io.cwd) };
}

// ───────────────────────────── .mcp.json ─────────────────────────────

export function projectMcpJsonPath(cwd: string): string {
  return path.join(findProjectRoot(cwd), '.mcp.json');
}

/** Read-modify-write the project's .mcp.json, keeping any other top-level keys. */
export function updateProjectMcpJson(cwd: string, mutate: (servers: Record<string, McpServerConfig>) => void): string {
  const file = projectMcpJsonPath(cwd);
  // read-modify-write under the settings lock, so concurrent `cracked mcp add` runs keep each other's servers
  withFileLock(file, () => {
    let data: Record<string, any> = {};
    if (fs.existsSync(file)) {
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e: any) {
        throw new ConfigError(`cannot update ${file}: invalid JSON (${e?.message ?? e})`);
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ConfigError(`cannot update ${file}: not a JSON object`);
    }
    const servers: Record<string, McpServerConfig> = data.mcpServers && typeof data.mcpServers === 'object' ? { ...data.mcpServers } : {};
    mutate(servers);
    writeFileAtomic(file, JSON.stringify({ ...data, mcpServers: servers }, null, 2) + '\n');
  });
  return file;
}

// ───────────────────────────── cracked mcp ─────────────────────────────

function describeServer(s: McpServerConfig): string {
  const kind = s.type ?? (s.url ? 'http' : 'stdio');
  const target = s.url ?? [s.command, ...(s.args ?? [])].filter(Boolean).join(' ');
  return `${chalk.dim(kind)}  ${target}`;
}

function parseServerArgs(args: string[]): { name: string; server: McpServerConfig } {
  const dashdash = args.indexOf('--');
  const tail = dashdash >= 0 ? args.splice(dashdash).slice(1) : [];
  const transport = takeFlag(args, ['--transport', '-t']);
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  for (let v = takeFlag(args, ['-e', '--env']); v !== undefined; v = takeFlag(args, ['-e', '--env'])) {
    const eq = v.indexOf('=');
    if (eq <= 0) throw new ConfigError(`-e expects KEY=value, got "${v}"`);
    env[v.slice(0, eq)] = v.slice(eq + 1);
  }
  for (let v = takeFlag(args, ['-H', '--header']); v !== undefined; v = takeFlag(args, ['-H', '--header'])) {
    const colon = v.indexOf(':');
    if (colon <= 0) throw new ConfigError(`-H expects "Name: value", got "${v}"`);
    headers[v.slice(0, colon).trim()] = v.slice(colon + 1).trim();
  }
  const name = args.shift();
  const target = args.shift() ?? tail.shift();
  const rest = [...args, ...tail];
  if (!name || !target) throw new ConfigError('usage: cracked mcp add [options] <name> <command|url> [args...]');
  const type = (transport ?? (/^https?:\/\//.test(target) ? 'http' : 'stdio')) as McpServerConfig['type'];
  if (type !== 'stdio' && type !== 'http' && type !== 'sse') throw new ConfigError(`unknown transport "${transport}" (stdio, http or sse)`);
  const server: McpServerConfig =
    type === 'stdio'
      ? { type, command: target, ...(rest.length ? { args: rest } : {}), ...(Object.keys(env).length ? { env } : {}) }
      : { type, url: target, ...(Object.keys(headers).length ? { headers } : {}) };
  return { name, server };
}

/** Where a server lives in each scope: user/local settings files, or the project's .mcp.json. */
function serverIn(scope: SettingsScope, cwd: string, stateDir: string, name: string): boolean {
  if (scope === 'project') return Object.hasOwn(projectMcpJsonServers(findProjectRoot(cwd)), name);
  const r = readSettingsFile(settingsFilePath(scope, cwd, stateDir));
  const servers = r.settings?.mcpServers;
  return Boolean(servers && typeof servers === 'object' && Object.hasOwn(servers, name));
}

export async function mcpCommand(args: string[], io: ManageIo = defaultIo()): Promise<number> {
  const sub = args.shift() ?? 'list';

  if (sub === 'serve') {
    // Expose cracked itself as an MCP server over stdio. stdin/stdout become the transport,
    // so no io logging here. Lazy import keeps the SDK server out of the normal CLI path.
    const { serveMcp } = await import('../mcp/serve.js');
    return serveMcp();
  }

  const { stateDir, cwd, root } = dirs(io);

  if (sub === 'list') {
    const config = await loadConfig({ allowMissingKey: true, cwd });
    const rows: Array<{ name: string; source: string; server: McpServerConfig; note?: string }> = [];
    for (const [name, server] of Object.entries(config.settings.mcpServers ?? {})) rows.push({ name, source: 'settings', server });
    const trusted = config.trust?.trusted !== false;
    for (const [name, server] of Object.entries(projectMcpJsonServers(root))) {
      const state = !trusted ? 'folder not trusted' : projectMcpApproval(config.settings, name);
      rows.push({ name, source: '.mcp.json', server: server as McpServerConfig, note: state });
    }
    const ext = await loadExtensions(config);
    for (const p of ext.plugins.filter((x) => x.enabled)) {
      for (const [name, server] of Object.entries(p.mcpServers ?? {})) rows.push({ name, source: `plugin ${p.name}`, server });
    }
    const disabled = new Set(config.settings.disabledMcpServers ?? []);
    if (!rows.length) {
      io.out('No MCP servers configured. Add one with: cracked mcp add <name> <command|url> [args...]');
      return 0;
    }
    for (const r of rows) {
      const note = [r.note, disabled.has(r.name) ? 'disabled' : undefined].filter(Boolean).join(', ');
      io.out(`${chalk.bold(r.name)}  ${describeServer(r.server)}  ${chalk.dim(`(${r.source}${note ? `; ${note}` : ''})`)}`);
    }
    return 0;
  }

  if (sub === 'get') {
    const name = args.shift();
    if (!name) throw new ConfigError('usage: cracked mcp get <name>');
    for (const scope of ['local', 'project', 'user'] as SettingsScope[]) {
      if (!serverIn(scope, cwd, stateDir, name)) continue;
      const server =
        scope === 'project'
          ? projectMcpJsonServers(root)[name]
          : (readSettingsFile(settingsFilePath(scope, cwd, stateDir)).settings?.mcpServers as Record<string, McpServerConfig>)[name];
      io.out(`${name} (${scope} scope)`);
      io.out(JSON.stringify(redactSettings({ server } as any).server, null, 2));
      return 0;
    }
    io.err(`No MCP server named "${name}" in the user, project or local scope.`);
    return 1;
  }

  if (sub === 'add' || sub === 'add-json') {
    const scope = parseScope(takeFlag(args, ['--scope', '-s']), 'local');
    let name: string | undefined;
    let server: McpServerConfig;
    if (sub === 'add-json') {
      name = args.shift();
      const raw = args.join(' ');
      if (!name || !raw) throw new ConfigError('usage: cracked mcp add-json <name> <json>');
      try {
        server = JSON.parse(raw);
      } catch (e: any) {
        throw new ConfigError(`invalid JSON: ${e?.message ?? e}`);
      }
    } else {
      ({ name, server } = parseServerArgs(args));
    }
    if (!server || typeof server !== 'object' || (!server.command && !server.url)) throw new ConfigError('a server needs a "command" or a "url"');
    let file: string;
    if (scope === 'project') {
      file = updateProjectMcpJson(cwd, (servers) => {
        servers[name!] = server;
      });
      // you added it yourself: no approval prompt for you; teammates are asked when they open the project
      const config = { cwd, stateDir, settings: {} } as Parameters<typeof recordMcpChoices>[0];
      recordMcpChoices(config, [name], []);
    } else {
      updateSettingsFile(scope, cwd, stateDir, (s) => {
        s.mcpServers = { ...(s.mcpServers ?? {}), [name!]: server };
      });
      file = settingsFilePath(scope, cwd, stateDir);
    }
    io.out(`Added MCP server "${name}" (${scope} scope) to ${file}.`);
    return 0;
  }

  if (sub === 'remove' || sub === 'rm') {
    const scopeFlag = takeFlag(args, ['--scope', '-s']);
    const name = args.shift();
    if (!name) throw new ConfigError('usage: cracked mcp remove <name> [--scope user|project|local]');
    const found = (scopeFlag ? [parseScope(scopeFlag, 'local')] : (['local', 'project', 'user'] as SettingsScope[])).filter((s) =>
      serverIn(s, cwd, stateDir, name),
    );
    if (!found.length) {
      io.err(`No MCP server named "${name}" in ${scopeFlag ? `the ${scopeFlag} scope` : 'the user, project or local scope'}.`);
      return 1;
    }
    if (found.length > 1) {
      io.err(`"${name}" exists in several scopes (${found.join(', ')}); choose one with --scope.`);
      return 1;
    }
    const scope = found[0]!;
    const file =
      scope === 'project'
        ? updateProjectMcpJson(cwd, (servers) => {
            delete servers[name];
          })
        : (updateSettingsFile(scope, cwd, stateDir, (s) => {
            if (s.mcpServers) delete s.mcpServers[name];
          }),
          settingsFilePath(scope, cwd, stateDir));
    io.out(`Removed MCP server "${name}" (${scope} scope) from ${file}.`);
    return 0;
  }

  if (sub === 'approve' || sub === 'reject') {
    const all = takeBool(args, ['--all', '-a']);
    const names = all ? Object.keys(projectMcpJsonServers(root)) : args;
    if (!names.length) throw new ConfigError(`usage: cracked mcp ${sub} <name...> | --all`);
    const known = projectMcpJsonServers(root);
    const missing = names.filter((n) => !Object.hasOwn(known, n));
    if (missing.length) {
      io.err(`not in ${path.join(root, '.mcp.json')}: ${missing.join(', ')}`);
      return 1;
    }
    const config = { cwd, stateDir, settings: {} } as Parameters<typeof recordMcpChoices>[0];
    if (sub === 'approve') recordMcpChoices(config, names, []);
    else recordMcpChoices(config, [], names);
    io.out(`${sub === 'approve' ? 'Approved' : 'Rejected'} ${names.join(', ')} (saved in ${settingsFilePath('local', cwd, stateDir)}).`);
    if (sub === 'approve' && !isFolderTrusted(root, stateDir)) io.out(`Note: ${root} is not trusted yet, so .mcp.json is still ignored. Run "cracked trust".`);
    return 0;
  }

  if (sub === 'reset-project-choices') {
    updateSettingsFile('local', cwd, stateDir, (s) => {
      delete s.enabledMcpjsonServers;
      delete s.disabledMcpjsonServers;
      delete s.enableAllProjectMcpServers;
    });
    io.out('Cleared the approvals of .mcp.json servers for this project; you will be asked again.');
    return 0;
  }

  io.err(`unknown mcp command "${sub}" (serve, list, get, add, add-json, remove, approve, reject, reset-project-choices)`);
  return 2;
}

// ───────────────────────────── cracked config ─────────────────────────────

/** Refuse a value the loader would drop (wrong type), so `config set` never writes a no-op. */
function checkValue(key: string, value: unknown): void {
  const problem = settingValueProblem(key, value);
  if (problem) throw new ConfigError(problem);
}

export function configCommand(args: string[], io: ManageIo = defaultIo()): number {
  const { stateDir, cwd } = dirs(io);
  const scopeFlag = takeFlag(args, ['--scope', '-s']);
  const global = takeBool(args, ['-g', '--global']);
  const scope = global ? 'user' : parseScope(scopeFlag, 'user');
  const sub = args.shift() ?? 'list';
  const { settings, sources, trust } = loadSettingsDetailed(cwd, stateDir, { trust: 'check' });

  switch (sub) {
    case 'list':
    case 'show': {
      io.out(JSON.stringify(redactSettings(settings), null, 2));
      if (sources.length) {
        io.out(chalk.dim(`\nfrom (lowest precedence first):`));
        for (const s of sources) io.out(chalk.dim(`  ${s.scope.padEnd(8)} ${s.path}${s.error ? `  [error: ${s.error}]` : ''}`));
      }
      if (trust.withheld.length) io.out(chalk.yellow(`\nnot applied until you trust ${trust.root}: ${trust.withheld.join('; ')}`));
      return 0;
    }
    case 'get': {
      const key = args.shift();
      if (!key) throw new ConfigError('usage: cracked config get <key>');
      const v = getPath(redactSettings(settings), key);
      if (v === undefined) {
        io.err(`${key} is not set`);
        return 1;
      }
      io.out(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
      return 0;
    }
    case 'set': {
      const key = args.shift();
      if (!key || !args.length) throw new ConfigError('usage: cracked config set <key> <value> [--scope user|project|local]');
      const value = parseSettingValue(args.join(' '));
      checkValue(key, value);
      updateSettingsFile(scope, cwd, stateDir, (s) => setPath(s, key, value));
      io.out(`${key} = ${JSON.stringify(value)}  (${settingsFilePath(scope, cwd, stateDir)})`);
      return 0;
    }
    case 'add':
    case 'remove': {
      const key = args.shift();
      if (!key) throw new ConfigError(`usage: cracked config ${sub} <key> <value...>`);
      if (sub === 'remove' && !args.length) {
        // `config remove <key>` without values removes the key (same as unset)
        updateSettingsFile(scope, cwd, stateDir, (s) => setPath(s, key, undefined));
        io.out(`removed ${key} from ${settingsFilePath(scope, cwd, stateDir)}`);
        return 0;
      }
      if (!args.length) throw new ConfigError(`usage: cracked config add <key> <value...>`);
      let next: unknown[] = [];
      updateSettingsFile(scope, cwd, stateDir, (s) => {
        const cur = getPath(s, key);
        if (cur !== undefined && !Array.isArray(cur)) throw new ConfigError(`${key} is not a list`);
        const list = Array.isArray(cur) ? [...cur] : [];
        next = sub === 'add' ? [...list, ...args.filter((a) => !list.includes(a))] : list.filter((x) => !args.includes(x as string));
        checkValue(key, next);
        setPath(s, key, next);
      });
      io.out(`${key} = ${JSON.stringify(next)}  (${settingsFilePath(scope, cwd, stateDir)})`);
      return 0;
    }
    case 'unset': {
      const key = args.shift();
      if (!key) throw new ConfigError('usage: cracked config unset <key>');
      updateSettingsFile(scope, cwd, stateDir, (s) => setPath(s, key, undefined));
      io.out(`removed ${key} from ${settingsFilePath(scope, cwd, stateDir)}`);
      return 0;
    }
    default:
      io.err(`unknown config command "${sub}" (list, get, set, add, remove, unset)`);
      return 2;
  }
}

// ───────────────────────────── cracked trust ─────────────────────────────

export function trustCommand(args: string[], io: ManageIo = defaultIo()): number {
  const { stateDir } = dirs(io);
  if (takeBool(args, ['--list', '-l'])) {
    const all = listTrustedFolders(stateDir);
    io.out(all.length ? all.join('\n') : 'No trusted folders.');
    return 0;
  }
  const revoke = takeBool(args, ['--revoke', '--untrust']);
  const target = args.shift();
  const root = findProjectRoot(target ? path.resolve(io.cwd, target) : io.cwd);
  setFolderTrust(root, stateDir, !revoke);
  io.out(revoke ? `No longer trusting ${root}.` : `Trusted ${root}: its hooks, MCP servers, status line, env and permission mode now apply.`);
  if (revoke && isFolderTrusted(root, stateDir)) io.out('A parent folder is still trusted; revoke that one to stop trusting this folder.');
  return 0;
}
