import chalk from 'chalk';
import { formatChecks, runDoctor } from './commands/doctor.js';
import { configCommand, mcpCommand, trustCommand } from './commands/manage.js';
import { parseArgs } from './config/args.js';
import { appVersion, ConfigError, loadConfig } from './config/index.js';
import { loadExtensions } from './extensions/index.js';
import { main } from './main.js';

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
    opt('mcp serve', 'run cracked itself as an MCP server over stdio (plug another agent into cracked)'),
    opt('mcp list', 'list MCP servers (settings, .mcp.json with approval state, plugins)'),
    opt('mcp add <name> <command|url> [args...]', 'add a server (-t stdio|http|sse, -e KEY=VAL, -H "Name: value", -s local|project|user)'),
    opt('mcp add-json <name> <json>', 'add a server from a JSON definition'),
    opt('mcp get <name>', 'show one server'),
    opt('mcp remove <name>', 'remove a server (-s to pick the scope)'),
    opt('mcp approve|reject <name...>|--all', 'decide on servers from the project .mcp.json'),
    opt('mcp reset-project-choices', 'forget those decisions (you will be asked again)'),
    opt('config list', 'show the merged settings'),
    opt('config get <key>', 'show one setting (dotted keys such as permissions.defaultMode)'),
    opt('config set <key> <value>', 'change a setting (--scope user|project|local, default user)'),
    opt('config add|remove <key> <value...>', 'add to or remove from a list setting (permissions.allow, ...)'),
    opt('config unset <key>', 'remove a setting'),
    opt('trust [path] [--revoke] [--list]', "trust a folder so its hooks, MCP servers, env and bypass mode apply"),
    opt('doctor', 'check the key, API access, tools and configuration'),
    '',
    b('Files'),
    `  ${d('~/.config/cracked/key')}             API key (or set CRACKED_API_KEY, or the apiKeyHelper setting)`,
    `  ${d('~/.cracked/CRACKED.md')}             base system prompt`,
    `  ${d('~/.cracked/agent/settings.json')}    user settings; project: .cracked/settings.json and settings.local.json`,
    '',
    `Inside a session, type ${c('/help')} for slash commands.`,
  ].join('\n');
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
      case 'trust':
        return trustCommand(args);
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
