import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODELS, modelInfo, resolveModel } from '../api/models.js';
import type { Config, Effort, McpServerConfig, PermissionMode, Settings } from '../types.js';
import { crackedHome, defaultStateDir, expandHome, findProjectRoot, keyFilePath } from './paths.js';
import { loadSettingsDetailed } from './settings.js';
import { projectMcpJsonServers } from './trust.js';

export type OutputFormat = 'text' | 'json' | 'stream-json';

/** Everything the command line can say about a run (see src/config/args.ts for the parser). */
export interface CliOptions {
  prompt?: string;
  print?: boolean;
  continue?: boolean;
  /** true = "pick one" (or the latest in print mode); a string = that session id (or unique prefix) */
  resume?: string | true;
  /** with -c / -r: continue in a new session that starts as a copy of the resumed one */
  forkSession?: boolean;
  model?: string;
  effort?: Effort;
  permissionMode?: PermissionMode;
  dangerouslySkipPermissions?: boolean;
  appendSystemPrompt?: string;
  appendSystemPromptFile?: string;
  systemPromptFile?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  addDir?: string[];
  outputFormat?: OutputFormat;
  maxTurns?: number;
  verbose?: boolean;
  debug?: boolean;
  mcpConfig?: string[];
  cwd?: string;
  /** used by `cracked doctor` / `cracked config`: don't fail when no API key is configured */
  allowMissingKey?: boolean;
  /** folder trust override (tests); default 'check' looks the project up in the trust store */
  trust?: boolean | 'check';
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEFAULT_API_URL = 'https://api.abliteration.ai';
export const DEFAULT_MODEL_ALIAS = 'v2';
export const DEFAULT_SMALL_MODEL_ALIAS = 'flash';

declare const __CRACKED_VERSION__: string | undefined;

let cachedVersion: string | undefined;
/** The app version: injected at bundle time, read from package.json in dev, else 0.1.0. */
export function appVersion(): string {
  if (cachedVersion) return cachedVersion;
  if (typeof __CRACKED_VERSION__ !== 'undefined' && __CRACKED_VERSION__) return (cachedVersion = __CRACKED_VERSION__);
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 5; i++) {
      const pkg = path.join(dir, 'package.json');
      if (fs.existsSync(pkg)) {
        const json = JSON.parse(fs.readFileSync(pkg, 'utf8'));
        if (json?.name === 'cracked' && typeof json.version === 'string') return (cachedVersion = json.version as string);
      }
      dir = path.dirname(dir);
    }
  } catch {
    /* fall through */
  }
  return (cachedVersion = '0.1.0');
}

/**
 * Parse a shell-style KEY=value file without executing it. Handles `export`, quotes, and
 * trailing comments on unquoted values.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    if ((value.startsWith('"') && value.lastIndexOf('"') > 0) || (value.startsWith("'") && value.lastIndexOf("'") > 0)) {
      const q = value[0]!;
      value = value.slice(1, value.indexOf(q, 1));
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    out[m[1]!] = value;
  }
  return out;
}

function readApiUrl(home: string): string {
  const fromEnv = process.env.CRACKED_API_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, '');
  try {
    const vars = parseEnvFile(fs.readFileSync(path.join(home, '.cracked'), 'utf8'));
    if (vars.API_URL?.trim()) return vars.API_URL.trim().replace(/\/+$/, '');
  } catch {
    /* no provider file */
  }
  return DEFAULT_API_URL;
}

export const API_KEY_HELPER_TIMEOUT_MS = 10_000;

/** Run the apiKeyHelper command and return its trimmed stdout. Throws a ConfigError on failure. */
export function runApiKeyHelper(command: string, cwd = process.cwd()): string {
  let out: string;
  try {
    out = execFileSync('sh', ['-c', command], {
      cwd,
      encoding: 'utf8',
      timeout: API_KEY_HELPER_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err: any) {
    // never echo the helper's output: it may be (part of) the key
    const why = err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM' ? `no answer within ${API_KEY_HELPER_TIMEOUT_MS / 1000}s` : `exit code ${err?.status ?? '?'}`;
    throw new ConfigError(`apiKeyHelper failed (${why})`);
  }
  const key = out.trim();
  if (!key) throw new ConfigError('apiKeyHelper printed nothing');
  return key;
}

/**
 * The API key: CRACKED_API_KEY, else the output of the apiKeyHelper setting, else
 * ~/.config/cracked/key; '' when none is set.
 */
export function readApiKey(apiKeyHelper?: string, cwd?: string): string {
  const fromEnv = process.env.CRACKED_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (apiKeyHelper?.trim()) return runApiKeyHelper(apiKeyHelper, cwd);
  try {
    return fs.readFileSync(keyFilePath(), 'utf8').trim();
  } catch {
    return '';
  }
}

export function missingKeyMessage(): string {
  return [
    'No API key found for cracked.',
    `Put your abliteration.ai key in ${keyFilePath()} (one line, chmod 600), for example:`,
    `  mkdir -p ${path.dirname(keyFilePath())} && printf '%s' "<your key>" > ${keyFilePath()} && chmod 600 ${keyFilePath()}`,
    'or export CRACKED_API_KEY in your shell.',
  ].join('\n');
}

function readMcpConfigFile(file: string, cwd: string): Record<string, McpServerConfig> {
  const abs = path.resolve(cwd, expandHome(file));
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (err: any) {
    throw new ConfigError(`--mcp-config ${file}: ${err?.message ?? err}`);
  }
  const servers = parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : parsed;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new ConfigError(`--mcp-config ${file}: expected {"mcpServers": {...}}`);
  }
  return servers as Record<string, McpServerConfig>;
}

function readTextFile(file: string, flag: string, cwd: string): string {
  try {
    return fs.readFileSync(path.resolve(cwd, expandHome(file)), 'utf8');
  } catch (err: any) {
    throw new ConfigError(`${flag} ${file}: ${err?.code === 'ENOENT' ? 'file not found' : (err?.message ?? err)}`);
  }
}

/** Put settings.env into process.env (string values only). */
export function applySettingsEnv(settings: Settings): void {
  if (!settings.env || typeof settings.env !== 'object') return;
  for (const [k, v] of Object.entries(settings.env)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') process.env[k] = String(v);
  }
}

/** Build the run configuration: settings layers + CLI flags + environment. */
export async function loadConfig(opts: CliOptions): Promise<Config> {
  const cwd = path.resolve(opts.cwd ? expandHome(opts.cwd) : process.cwd());
  const homeDir = crackedHome();
  const stateDir = defaultStateDir(homeDir);
  fs.mkdirSync(stateDir, { recursive: true });

  // CLI-provided layer: above every settings file, below managed settings
  const cliLayer: Settings = {};
  if (opts.addDir?.length) {
    cliLayer.permissions = { additionalDirectories: opts.addDir.map((d) => path.resolve(cwd, expandHome(d))) };
  }
  if (opts.mcpConfig?.length) {
    const servers: Record<string, McpServerConfig> = {};
    for (const f of opts.mcpConfig) Object.assign(servers, readMcpConfigFile(f, cwd));
    cliLayer.mcpServers = servers;
  }
  const { settings, sources, trust } = loadSettingsDetailed(cwd, stateDir, {
    trust: opts.trust ?? 'check',
    ...(Object.keys(cliLayer).length ? { cliLayer } : {}),
  });
  if (!settings.permissions) settings.permissions = {};
  if (!trust.trusted) {
    const names = Object.keys(projectMcpJsonServers(trust.root));
    if (names.length) trust.withheld.push(`MCP servers (${names.join(', ')}) from .mcp.json`);
  }

  applySettingsEnv(settings);

  let apiKey = '';
  try {
    apiKey = readApiKey(settings.apiKeyHelper, cwd);
  } catch (err) {
    if (!opts.allowMissingKey) throw err;
  }
  if (!apiKey && !opts.allowMissingKey) throw new ConfigError(missingKeyMessage());

  const model = resolveModel(opts.model || settings.model || DEFAULT_MODEL_ALIAS);
  const smallModel = resolveModel(settings.smallModel || DEFAULT_SMALL_MODEL_ALIAS);
  const effort: Effort = opts.effort ?? settings.effort ?? modelInfo(model).defaultEffort;

  let permissionMode: PermissionMode = opts.permissionMode ?? settings.permissions.defaultMode ?? 'default';
  if (opts.dangerouslySkipPermissions) permissionMode = 'bypassPermissions';
  if (permissionMode === 'bypassPermissions' && settings.permissions.disableBypassPermissionsMode === 'disable') {
    throw new ConfigError('bypassPermissions mode is disabled by the "permissions.disableBypassPermissionsMode" setting.');
  }

  const systemPromptFile = opts.systemPromptFile
    ? path.resolve(cwd, expandHome(opts.systemPromptFile))
    : path.join(homeDir, 'CRACKED.md');
  if (opts.systemPromptFile) readTextFile(opts.systemPromptFile, '--system-prompt-file', cwd); // fail early if missing

  const appendParts: string[] = [];
  if (opts.appendSystemPromptFile) appendParts.push(readTextFile(opts.appendSystemPromptFile, '--append-system-prompt-file', cwd).trim());
  if (opts.appendSystemPrompt) appendParts.push(opts.appendSystemPrompt.trim());
  const appendSystemPrompt = appendParts.filter(Boolean).join('\n\n') || undefined;

  return {
    appName: 'cracked',
    version: appVersion(),
    apiUrl: readApiUrl(homeDir),
    apiKey,
    homeDir,
    stateDir,
    cwd,
    model,
    smallModel,
    effort,
    models: MODELS,
    settings,
    permissionMode,
    systemPromptFile,
    ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
    verbose: Boolean(opts.verbose || opts.debug || settings.verbose),
    printMode: Boolean(opts.print),
    projectRoot: findProjectRoot(cwd),
    settingsSources: [
      ...sources,
      ...(opts.mcpConfig ?? []).map((f) => ({ scope: 'cli' as const, path: path.resolve(cwd, expandHome(f)) })),
    ],
    trust,
  };
}
