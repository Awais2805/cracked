import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { listModels } from '../api/client.js';
import { keyFilePath } from '../config/paths.js';
import { projectMcpJsonServers } from '../config/trust.js';
import { projectMcpApproval } from '../mcp/index.js';
import type { Config, ExtensionRegistry, McpManager } from '../types.js';

export type CheckLevel = 'ok' | 'warn' | 'fail';
export interface Check {
  level: CheckLevel;
  name: string;
  detail: string;
}

const API_TIMEOUT_MS = 8000;

export async function runDoctor(config: Config, ext?: ExtensionRegistry, mcp?: McpManager): Promise<Check[]> {
  const checks: Check[] = [];

  checks.push(keyCheck(config.apiKey, config.settings.apiKeyHelper));

  if (config.apiKey) {
    const started = Date.now();
    try {
      const models = await listModels({ apiUrl: config.apiUrl, apiKey: config.apiKey }, AbortSignal.timeout(API_TIMEOUT_MS));
      const ids = models.map((m) => m.id);
      const hasModel = ids.includes(config.model);
      checks.push({
        level: hasModel || !ids.length ? 'ok' : 'warn',
        name: 'API',
        detail: `${hostOf(config.apiUrl)} answered in ${Date.now() - started} ms, ${ids.length} model(s)${
          ids.length && !hasModel ? `; the configured model ${config.model} is not in the list` : ''
        }`,
      });
    } catch (err: any) {
      const msg = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? `no answer within ${API_TIMEOUT_MS / 1000}s` : String(err?.message ?? err);
      checks.push({ level: 'fail', name: 'API', detail: `${hostOf(config.apiUrl)}: ${msg}` });
    }
  } else {
    checks.push({ level: 'warn', name: 'API', detail: 'skipped (no key)' });
  }

  const major = Number(process.versions.node.split('.')[0]);
  checks.push({ level: major >= 20 ? 'ok' : 'fail', name: 'Node.js', detail: `v${process.versions.node}${major >= 20 ? '' : ' (cracked needs 20 or newer)'}` });

  try {
    const v = execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    checks.push({ level: 'ok', name: 'git', detail: v });
  } catch {
    checks.push({ level: 'warn', name: 'git', detail: 'not found on PATH (git context and /review will not work)' });
  }

  const sources = config.settingsSources ?? [];
  const broken = sources.filter((s) => s.error);
  checks.push(
    broken.length
      ? { level: 'fail', name: 'Settings', detail: broken.map((s) => `${s.path}: ${s.error}`).join('; ') }
      : sources.some((s) => s.warnings?.length)
        ? { level: 'warn', name: 'Settings', detail: sources.flatMap((s) => (s.warnings ?? []).map((w) => `${s.path}: ${w}`)).join('; ') }
        : { level: 'ok', name: 'Settings', detail: sources.length ? `${sources.length} file(s) parsed: ${sources.map((s) => s.path).join(', ')}` : 'no settings files (defaults)' },
  );

  const trust = config.trust;
  if (trust) {
    const pending = trust.trusted
      ? Object.keys(projectMcpJsonServers(trust.root)).filter((n) => projectMcpApproval(config.settings, n) === 'pending')
      : [];
    checks.push(
      !trust.trusted && trust.withheld.length
        ? { level: 'warn', name: 'Folder trust', detail: `${trust.root} is not trusted; not applied: ${trust.withheld.join('; ')} (run "cracked trust")` }
        : pending.length
          ? { level: 'warn', name: 'Folder trust', detail: `.mcp.json servers waiting for approval: ${pending.join(', ')} (cracked mcp approve <name>)` }
          : { level: 'ok', name: 'Folder trust', detail: trust.trusted ? `${trust.root} is trusted` : 'nothing in this project needs trust' },
    );
  }
  const hookCount = Object.values(config.settings.hooks ?? {}).reduce((n, ms) => n + (ms ?? []).reduce((k, m) => k + m.hooks.length, 0), 0);
  if (config.settings.disableAllHooks) checks.push({ level: 'ok', name: 'Hooks', detail: 'disabled by disableAllHooks' });
  else if (hookCount) checks.push({ level: 'ok', name: 'Hooks', detail: `${hookCount} hook command(s) from settings` });

  checks.push(
    fs.existsSync(config.systemPromptFile)
      ? { level: 'ok', name: 'Base prompt', detail: config.systemPromptFile }
      : { level: 'warn', name: 'Base prompt', detail: `${config.systemPromptFile} not found (running without a base prompt)` },
  );

  if (ext) {
    const warnings = ext.warnings ?? [];
    const enabled = ext.plugins.filter((p) => p.enabled).length;
    checks.push({
      level: warnings.length ? 'warn' : 'ok',
      name: 'Extensions',
      detail: `${enabled}/${ext.plugins.length} plugins enabled, ${ext.skills.length} skills, ${ext.agents.length} agents, ${ext.commands.length} commands${
        warnings.length ? `; ${warnings.length} warning(s):\n${warnings.map((w) => `    - ${w}`).join('\n')}` : ''
      }`,
    });
  }

  if (mcp) {
    const status = mcp.status();
    if (!status.length) checks.push({ level: 'ok', name: 'MCP', detail: 'no servers configured' });
    for (const s of status) {
      checks.push({
        level: s.status === 'failed' ? 'fail' : s.status === 'connected' || s.status === 'disabled' ? 'ok' : 'warn',
        name: `MCP ${s.name}`,
        detail: `${s.status}${s.status === 'connected' ? `, ${s.toolCount} tools` : ''}${s.error ? `: ${s.error}` : ''} (${s.source})`,
      });
    }
  }
  return checks;
}

/** Where the key came from (mirrors readApiKey: a blank CRACKED_API_KEY falls back to the file) and whether the file is private. */
function keyCheck(apiKey: string, helper?: string): Check {
  const file = keyFilePath();
  const fromEnv = Boolean(process.env.CRACKED_API_KEY?.trim());
  if (!fromEnv && helper?.trim()) {
    return apiKey
      ? { level: 'ok', name: 'API key', detail: 'from the apiKeyHelper command' }
      : { level: 'fail', name: 'API key', detail: 'the apiKeyHelper command failed or printed nothing' };
  }
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(file);
  } catch {
    /* no key file */
  }
  if (!apiKey) {
    const detail = stat?.isFile()
      ? `${file} is empty: put your key in it or set CRACKED_API_KEY`
      : `missing: put your key in ${file} or set CRACKED_API_KEY`;
    return { level: 'fail', name: 'API key', detail };
  }
  const source = fromEnv ? 'set via CRACKED_API_KEY' : `found in ${file}`;
  const loose = stat?.isFile() && process.platform !== 'win32' ? stat.mode & 0o077 : 0;
  if (loose) {
    const mode = (stat!.mode & 0o777).toString(8);
    return { level: 'warn', name: 'API key', detail: `${source}; ${file} is mode ${mode}, readable by others: run chmod 600 ${file}` };
  }
  return { level: 'ok', name: 'API key', detail: source };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function formatChecks(checks: Check[], color = false): string {
  const mark = (l: CheckLevel) => {
    const raw = l === 'ok' ? '[ok]  ' : l === 'warn' ? '[warn]' : '[fail]';
    if (!color) return raw;
    const code = l === 'ok' ? 32 : l === 'warn' ? 33 : 31;
    return `\x1b[${code}m${raw}\x1b[0m`;
  };
  const width = Math.max(...checks.map((c) => c.name.length));
  return checks.map((c) => `${mark(c.level)} ${c.name.padEnd(width)}  ${c.detail}`).join('\n');
}
