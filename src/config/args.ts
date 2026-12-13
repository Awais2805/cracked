import type { Effort, PermissionMode } from '../types.js';
import type { CliOptions, OutputFormat } from './index.js';

export const SUBCOMMANDS = ['mcp', 'config', 'doctor', 'trust'] as const;
export type Subcommand = (typeof SUBCOMMANDS)[number];

export interface ParsedArgs {
  options: CliOptions;
  help: boolean;
  version: boolean;
  /** `cracked mcp ...`, `cracked config ...`, `cracked doctor`: raw remaining argv */
  subcommand?: { name: Subcommand; args: string[] };
  errors: string[];
}

export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const PERMISSION_MODES: readonly PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
export const OUTPUT_FORMATS: readonly OutputFormat[] = ['text', 'json', 'stream-json'];

/**
 * Split a tool-rule list such as `Read,Bash(git diff:*) Edit` into rules. Commas and whitespace
 * separate rules, except inside parentheses (rule contents may contain both).
 */
export function splitRules(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of input) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === ',' || /\s/.test(ch))) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

type ValueFlag =
  | 'model'
  | 'effort'
  | 'permission-mode'
  | 'append-system-prompt'
  | 'append-system-prompt-file'
  | 'system-prompt-file'
  | 'allowedTools'
  | 'disallowedTools'
  | 'add-dir'
  | 'output-format'
  | 'max-turns'
  | 'mcp-config'
  | 'cwd';

const VALUE_FLAGS: Record<string, ValueFlag> = {
  '--model': 'model',
  '-m': 'model',
  '--effort': 'effort',
  '--permission-mode': 'permission-mode',
  '--append-system-prompt': 'append-system-prompt',
  '--append-system-prompt-file': 'append-system-prompt-file',
  '--system-prompt-file': 'system-prompt-file',
  '--allowedTools': 'allowedTools',
  '--allowed-tools': 'allowedTools',
  '--disallowedTools': 'disallowedTools',
  '--disallowed-tools': 'disallowedTools',
  '--add-dir': 'add-dir',
  '--output-format': 'output-format',
  '--max-turns': 'max-turns',
  '--mcp-config': 'mcp-config',
  '--cwd': 'cwd',
};

const BOOL_FLAGS: Record<string, 'print' | 'continue' | 'fork' | 'help' | 'version' | 'verbose' | 'debug' | 'skip'> = {
  '-p': 'print',
  '--print': 'print',
  '-c': 'continue',
  '--continue': 'continue',
  '--fork-session': 'fork',
  '-h': 'help',
  '--help': 'help',
  '-v': 'version',
  '--version': 'version',
  '--verbose': 'verbose',
  '--debug': 'debug',
  '--dangerously-skip-permissions': 'skip',
};

/** True when `arg` is one of our own options, so it must not be consumed as another flag's value. */
function isKnownOption(arg: string): boolean {
  if (arg === '--' || arg === '-r' || arg === '--resume' || arg.startsWith('--resume=')) return true;
  if (VALUE_FLAGS[arg] || BOOL_FLAGS[arg]) return true;
  return arg.startsWith('--') && arg.includes('=') && Boolean(VALUE_FLAGS[arg.slice(0, arg.indexOf('='))]);
}

const SESSION_ID_RE = /^[0-9a-f][0-9a-f-]{3,}$/i;

/** Hand-written argv parser (argv excludes `node` and the script). */
export function parseArgs(argv: string[]): ParsedArgs {
  const options: CliOptions = {};
  const result: ParsedArgs = { options, help: false, version: false, errors: [] };
  const positionals: string[] = [];

  if (argv.length && (SUBCOMMANDS as readonly string[]).includes(argv[0]!)) {
    result.subcommand = { name: argv[0] as Subcommand, args: argv.slice(1) };
    // flags that matter for subcommands too
    for (const a of argv.slice(1)) {
      if (a === '--') break; // everything after `--` belongs to the subcommand (e.g. an MCP server's argv)
      if (a === '-h' || a === '--help') result.help = true;
    }
    return result;
  }

  const setBool = (which: (typeof BOOL_FLAGS)[string]) => {
    switch (which) {
      case 'print':
        options.print = true;
        break;
      case 'continue':
        options.continue = true;
        break;
      case 'fork':
        options.forkSession = true;
        break;
      case 'help':
        result.help = true;
        break;
      case 'version':
        result.version = true;
        break;
      case 'verbose':
        options.verbose = true;
        break;
      case 'debug':
        options.debug = true;
        break;
      case 'skip':
        options.dangerouslySkipPermissions = true;
        break;
    }
  };

  const applyValue = (flag: ValueFlag, value: string, display: string) => {
    switch (flag) {
      case 'model':
        options.model = value;
        break;
      case 'effort':
        if ((EFFORTS as readonly string[]).includes(value)) options.effort = value as Effort;
        else result.errors.push(`${display}: expected one of ${EFFORTS.join(', ')}, got "${value}"`);
        break;
      case 'permission-mode':
        if ((PERMISSION_MODES as readonly string[]).includes(value)) options.permissionMode = value as PermissionMode;
        else result.errors.push(`${display}: expected one of ${PERMISSION_MODES.join(', ')}, got "${value}"`);
        break;
      case 'append-system-prompt':
        options.appendSystemPrompt = options.appendSystemPrompt ? `${options.appendSystemPrompt}\n\n${value}` : value;
        break;
      case 'append-system-prompt-file':
        options.appendSystemPromptFile = value;
        break;
      case 'system-prompt-file':
        options.systemPromptFile = value;
        break;
      case 'allowedTools':
        options.allowedTools = [...(options.allowedTools ?? []), ...splitRules(value)];
        break;
      case 'disallowedTools':
        options.disallowedTools = [...(options.disallowedTools ?? []), ...splitRules(value)];
        break;
      case 'add-dir':
        options.addDir = [...(options.addDir ?? []), value];
        break;
      case 'output-format':
        if ((OUTPUT_FORMATS as readonly string[]).includes(value)) options.outputFormat = value as OutputFormat;
        else result.errors.push(`${display}: expected one of ${OUTPUT_FORMATS.join(', ')}, got "${value}"`);
        break;
      case 'max-turns': {
        const n = Number(value);
        if (Number.isInteger(n) && n > 0) options.maxTurns = n;
        else result.errors.push(`${display}: expected a positive integer, got "${value}"`);
        break;
      }
      case 'mcp-config':
        options.mcpConfig = [...(options.mcpConfig ?? []), value];
        break;
      case 'cwd':
        options.cwd = value;
        break;
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    // -r / --resume [id]
    if (arg === '-r' || arg === '--resume' || arg.startsWith('--resume=')) {
      if (arg.startsWith('--resume=')) {
        options.resume = arg.slice('--resume='.length) || true;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && SESSION_ID_RE.test(next)) {
          options.resume = next;
          i++;
        } else {
          options.resume = true;
        }
      }
      continue;
    }

    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      const name = arg.slice(0, eq);
      const flag = VALUE_FLAGS[name];
      if (flag) applyValue(flag, arg.slice(eq + 1), name);
      else result.errors.push(`unknown option: ${name}`);
      continue;
    }

    const valueFlag = VALUE_FLAGS[arg];
    if (valueFlag) {
      const value = argv[i + 1];
      if (value === undefined || isKnownOption(value)) {
        result.errors.push(`${arg} needs a value`);
      } else {
        applyValue(valueFlag, value, arg);
        i++;
      }
      continue;
    }

    const boolFlag = BOOL_FLAGS[arg];
    if (boolFlag) {
      setBool(boolFlag);
      continue;
    }

    // bundled short booleans: -pc, -cv ...
    if (/^-[a-zA-Z]{2,}$/.test(arg)) {
      const letters = arg.slice(1).split('');
      if (letters.every((l) => BOOL_FLAGS[`-${l}`])) {
        for (const l of letters) setBool(BOOL_FLAGS[`-${l}`]!);
        continue;
      }
    }

    // a dash-leading word is an option, but "- fix the bug" (contains whitespace) is prompt text
    if (arg.startsWith('-') && arg !== '-' && !/\s/.test(arg)) {
      result.errors.push(`unknown option: ${arg}`);
      continue;
    }
    positionals.push(arg);
  }

  if (positionals.length) options.prompt = positionals.join(' ');
  if (options.forkSession && !options.continue && options.resume === undefined) result.errors.push('--fork-session needs -c/--continue or -r/--resume');
  return result;
}
