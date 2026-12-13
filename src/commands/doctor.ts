import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { listModels } from '../api/client.js';
import { keyFilePath } from '../config/paths.js';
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

  checks.push(
    config.apiKey
      ? { level: 'ok', name: 'API key', detail: process.env.CRACKED_API_KEY ? 'set via CRACKED_API_KEY' : `found in ${keyFilePath()}` }
      : { level: 'fail', name: 'API key', detail: `missing: put your key in ${keyFilePath()} or set CRACKED_API_KEY` },
  );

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
