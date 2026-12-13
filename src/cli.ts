import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import { formatChecks, runDoctor } from './commands/doctor.js';
import { parseArgs } from './config/args.js';
import { appVersion, ConfigError, loadConfig } from './config/index.js';
import { crackedHome, defaultStateDir, findProjectRoot } from './config/paths.js';
import {
  getPath,
  loadSettingsDetailed,
  parseSettingValue,
  redactSettings,
  setPath,
  settingsFilePath,
  updateSettingsFile,
  type SettingsScope,
} from './config/settings.js';
import { loadExtensions } from './extensions/index.js';
import { main } from './main.js';
import type { McpServerConfig } from './types.js';

const out = (s = '') => process.stdout.write(s + '\n');
const err = (s: string) => process.stderr.write(s + '\n');

export function helpText(): string {
  const b = chalk.bold;
  const d = chalk.dim;
  const c = chalk.cyan;
  const opt = (flag: string, desc: string) => `  ${c(flag.padEnd(38))}  ${desc}`;
  return [
    `${b('cracked')} ${d(`v${appVersion()}`)}  a terminal coding agent for the abliteration.ai API`,
    '',
    b('Usage'),
    `  cracked ${d('[options] [prompt]')}          start an interactive session (optionally with a first prompt)`,
    `  cracked -p ${d('"prompt"')}                  answer once and exit (stdin is prepended when piped)`,
    `  cracked ${d('<command> ...')}               manage configuration (see Commands)`,
    '',
    b('Options'),
    opt('-p, --print', 'non-interactive: run one prompt and print the answer'),
    opt('--output-format <text|json|stream-json>', 'print-mode output (default text)'),
    opt('-c, --continue', 'continue the latest conversation in this directory'),
    opt('-r, --resume [id]', 'resume a conversation (no id: choose from a list)'),
    opt('--fork-session', 'with -c or -r: continue in a new session copied from the resumed one'),
    opt('-m, --model <alias|id>', 'model: v1, large, v2 (default), flash, or a full id'),
    opt('--effort <level>', 'reasoning effort: low, medium, high, xhigh, max'),
    opt('--permission-mode <mode>', 'default, acceptEdits, plan or bypassPermissions'),
    opt('--dangerously-skip-permissions', 'allow every tool call without asking (deny rules still apply)'),
    opt('--allowedTools <rules>', 'extra allow rules, e.g. "Read,Bash(git diff:*)"'),
    opt('--disallowedTools <rules>', 'deny rules; a bare tool name also hides that tool'),
    opt('--add-dir <path>', 'another directory tools may work in (repeatable)'),
    opt('--system-prompt-file <file>', 'replace ~/.cracked/CRACKED.md as the base prompt'),
    opt('--append-system-prompt <text>', 'text added to the end of the system prompt'),
    opt('--append-system-prompt-file <file>', 'file whose contents are added to the system prompt'),
    opt('--mcp-config <file>', 'load MCP servers from a JSON file (repeatable)'),
    opt('--max-turns <n>', 'stop after n model turns (print mode)'),
    opt('--verbose', 'show more detail (tool calls and warnings in print mode)'),
    opt('--debug', 'print debug information to stderr'),
    opt('-v, --version', 'print the version'),
    opt('-h, --help', 'show this help'),
    '',
    b('Commands'),
    opt('mcp list', 'list configured MCP servers'),
    opt('mcp add <name> <command|url> [args...]', 'add a server (-t stdio|http|sse, -e KEY=VAL, -H "Name: value", --scope)'),
    opt('mcp add-json <name> <json>', 'add a server from a JSON definition'),
    opt('mcp remove <name>', 'remove a server'),
    opt('config list', 'show the merged settings'),
    opt('config get <key>', 'show one setting (dotted keys such as permissions.defaultMode)'),
    opt('config set <key> <value>', 'change a setting (--scope user|project|local, default user)'),
    opt('config unset <key>', 'remove a setting'),
    opt('doctor', 'check the key, API access, tools and configuration'),
    '',
    b('Files'),
    `  ${d('~/.config/cracked/key')}             API key (or set CRACKED_API_KEY)`,
    `  ${d('~/.cracked/CRACKED.md')}             base system prompt`,
    `  ${d('~/.cracked/agent/settings.json')}    user settings; project: .cracked/settings.json and settings.local.json`,
    '',
    `Inside a session, type ${c('/help')} for slash commands.`,
  ].join('\n');
}

function takeFlag(args: string[], names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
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
  const i = args.findIndex((a) => names.includes(a));
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

function parseScope(raw: string | undefined): SettingsScope {
  if (!raw) return 'user';
  if (raw === 'user' || raw === 'global') return 'user';
  if (raw === 'project' || raw === 'local') return raw;
  throw new ConfigError(`unknown scope "${raw}" (use user, project or local)`);
}

function paths() {
  const home = crackedHome();
  return { home, stateDir: defaultStateDir(home), cwd: process.cwd() };
}

// ───────────────────────────── cracked mcp ─────────────────────────────

async function mcpCommand(args: string[]): Promise<number> {
  const sub = args.shift();
  const { stateDir, cwd } = paths();
  fs.mkdirSync(stateDir, { recursive: true });

  if (!sub || sub === 'list') {
    const config = await loadConfig({ allowMissingKey: true });
    const rows: Array<{ name: string; source: string; server: McpServerConfig }> = [];
    for (const [name, server] of Object.entries(config.settings.mcpServers ?? {})) rows.push({ name, source: 'settings', server });
    const projectMcp = path.join(findProjectRoot(cwd), '.mcp.json');
    try {
      const json = JSON.parse(fs.readFileSync(projectMcp, 'utf8'));
      const map = json?.mcpServers ?? json;
      for (const [name, server] of Object.entries(map ?? {})) rows.push({ name, source: projectMcp, server: server as McpServerConfig });
    } catch {
      /* no project file */
    }
    const ext = await loadExtensions(config);
    for (const p of ext.plugins.filter((x) => x.enabled)) {
      for (const [name, server] of Object.entries(p.mcpServers ?? {})) rows.push({ name, source: `plugin ${p.name}`, server });
    }
    if (!rows.length) {
      out('No MCP servers configured. Add one with: cracked mcp add <name> <command|url> [args...]');
      return 0;
    }
    for (const r of rows) {
      const s = r.server;
      const kind = s.type ?? (s.url ? 'http' : 'stdio');
      const target = s.url ?? [s.command, ...(s.args ?? [])].filter(Boolean).join(' ');
      out(`${chalk.bold(r.name)}  ${chalk.dim(kind)}  ${target}  ${chalk.dim(`(${r.source})`)}`);
    }
    return 0;
  }

  if (sub === 'add' || sub === 'add-json') {
    const scope = parseScope(takeFlag(args, ['--scope', '-s']));
    let server: McpServerConfig;
    let name: string | undefined;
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
      name = args.shift();
      const target = args.shift() ?? tail.shift();
      const rest = [...args, ...tail];
      if (!name || !target) throw new ConfigError('usage: cracked mcp add [options] <name> <command|url> [args...]');
      const type = (transport ?? (/^https?:\/\//.test(target) ? 'http' : 'stdio')) as McpServerConfig['type'];
      if (type !== 'stdio' && type !== 'http' && type !== 'sse') throw new ConfigError(`unknown transport "${transport}" (stdio, http or sse)`);
      server =
        type === 'stdio'
          ? { type, command: target, ...(rest.length ? { args: rest } : {}), ...(Object.keys(env).length ? { env } : {}) }
          : { type, url: target, ...(Object.keys(headers).length ? { headers } : {}) };
    }
    if (!server || typeof server !== 'object' || (!server.command && !server.url)) throw new ConfigError('a server needs a "command" or a "url"');
    updateSettingsFile(scope, cwd, stateDir, (s) => {
      s.mcpServers = { ...(s.mcpServers ?? {}), [name!]: server };
    });
    out(`Added MCP server "${name}" to ${settingsFilePath(scope, cwd, stateDir)}.`);
    return 0;
  }

  if (sub === 'remove' || sub === 'rm') {
    const scopeFlag = takeFlag(args, ['--scope', '-s']);
    const name = args.shift();
    if (!name) throw new ConfigError('usage: cracked mcp remove <name> [--scope user|project|local]');
    const scopes: SettingsScope[] = scopeFlag ? [parseScope(scopeFlag)] : ['user', 'project', 'local'];
    for (const scope of scopes) {
      const file = settingsFilePath(scope, cwd, stateDir);
      let has = false;
      try {
        has = Boolean(JSON.parse(fs.readFileSync(file, 'utf8'))?.mcpServers?.[name]);
      } catch {
        has = false;
      }
      if (!has) continue;
      updateSettingsFile(scope, cwd, stateDir, (s) => {
        if (s.mcpServers) delete s.mcpServers[name];
      });
      out(`Removed MCP server "${name}" from ${file}.`);
      return 0;
    }
    err(`No MCP server named "${name}" in ${scopeFlag ? `the ${scopeFlag} settings` : 'your settings files'}.`);
    return 1;
  }

  err(`unknown mcp command "${sub}" (list, add, add-json, remove)`);
  return 2;
}

// ───────────────────────────── cracked config ─────────────────────────────

function configCommand(args: string[]): number {
  const { stateDir, cwd } = paths();
  const scopeFlag = takeFlag(args, ['--scope', '-s']);
  const global = takeBool(args, ['-g', '--global']);
  const scope = global ? 'user' : parseScope(scopeFlag);
  const sub = args.shift() ?? 'list';
  const { settings, sources } = loadSettingsDetailed(cwd, stateDir);

  switch (sub) {
    case 'list':
    case 'show': {
      out(JSON.stringify(redactSettings(settings), null, 2));
      if (sources.length) {
        out(chalk.dim(`\nfrom (lowest precedence first):`));
        for (const s of sources) out(chalk.dim(`  ${s.scope.padEnd(8)} ${s.path}${s.error ? `  [error: ${s.error}]` : ''}`));
      }
      return 0;
    }
    case 'get': {
      const key = args.shift();
      if (!key) throw new ConfigError('usage: cracked config get <key>');
      const v = getPath(redactSettings(settings), key);
      if (v === undefined) {
        err(`${key} is not set`);
        return 1;
      }
      out(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
      return 0;
    }
    case 'set': {
      const key = args.shift();
      if (!key || !args.length) throw new ConfigError('usage: cracked config set <key> <value> [--scope user|project|local]');
      const value = parseSettingValue(args.join(' '));
      updateSettingsFile(scope, cwd, stateDir, (s) => setPath(s, key, value));
      out(`${key} = ${JSON.stringify(value)}  (${settingsFilePath(scope, cwd, stateDir)})`);
      return 0;
    }
    case 'unset':
    case 'remove': {
      const key = args.shift();
      if (!key) throw new ConfigError('usage: cracked config unset <key>');
      updateSettingsFile(scope, cwd, stateDir, (s) => setPath(s, key, undefined));
      out(`removed ${key} from ${settingsFilePath(scope, cwd, stateDir)}`);
      return 0;
    }
    default:
      err(`unknown config command "${sub}" (list, get, set, unset)`);
      return 2;
  }
}

// ───────────────────────────── cracked doctor ─────────────────────────────

async function doctorCommand(): Promise<number> {
  const config = await loadConfig({ allowMissingKey: true });
  const ext = await loadExtensions(config);
  let mcp;
  try {
    const { createMcpManager } = await import('./mcp/index.js');
    mcp = createMcpManager(config, ext.plugins.filter((p) => p.enabled));
    await Promise.race([mcp.start(), new Promise((r) => setTimeout(r, 15_000).unref())]);
  } catch (e: any) {
    err(`MCP could not be started: ${e?.message ?? e}`);
  }
  const checks = await runDoctor(config, ext, mcp);
  out(`cracked ${config.version} doctor\n`);
  out(formatChecks(checks, Boolean(process.stdout.isTTY)));
  try {
    await mcp?.close();
  } catch {
    /* ignore */
  }
  return checks.some((c) => c.level === 'fail') ? 1 : 0;
}

// ───────────────────────────── entry ─────────────────────────────

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export async function run(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);

  if (parsed.subcommand) {
    if (parsed.help) {
      out(helpText());
      return 0;
    }
    const args = [...parsed.subcommand.args];
    switch (parsed.subcommand.name) {
      case 'mcp':
        return mcpCommand(args);
      case 'config':
        return configCommand(args);
      case 'doctor':
        return doctorCommand();
    }
  }
  if (parsed.help) {
    out(helpText());
    return 0;
  }
  if (parsed.version) {
    out(`cracked ${appVersion()}`);
    return 0;
  }
  if (parsed.errors.length) {
    err(`cracked: ${parsed.errors.join('\n')}\nRun "cracked --help" for usage.`);
    return 2;
  }

  let stdinText: string | undefined;
  let finalArgv = argv;
  if (!process.stdin.isTTY) {
    // piped input means a non-interactive run, with or without -p
    stdinText = await readStdin();
    if (!parsed.options.print) finalArgv = ['-p', ...argv];
  }
  return main(finalArgv, stdinText !== undefined ? { stdinText } : {});
}

run(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: any) => {
    if (e instanceof ConfigError) err(`cracked: ${e.message}`);
    else err(`cracked: ${process.env.CRACKED_DEBUG || process.argv.includes('--debug') ? (e?.stack ?? e) : (e?.message ?? e)}`);
    process.exit(1);
  },
);
