/**
 * Start-of-run checks that may need the user: folder trust and approval of the project's .mcp.json
 * servers. On a terminal they are asked as plain yes/no questions before the UI starts; in print
 * mode (or without a terminal) nothing is asked: the untrusted settings and unapproved servers are
 * left out and a warning says how to enable them.
 */
import { projectMcpApproval } from '../mcp/index.js';
import type { Config } from '../types.js';
import { updateSettingsFile } from './settings.js';
import { projectMcpJsonServers, setFolderTrust, trustQuestion } from './trust.js';

export interface StartupTrustIo {
  /** true when questions can be asked (interactive run on a terminal) */
  interactive: boolean;
  ask(question: string): Promise<boolean>;
  warn(message: string): void;
  /** reload the configuration after the folder became trusted */
  reload(): Promise<Config>;
}

/** Settle folder trust and .mcp.json approvals; returns the config to run with. */
export async function settleStartupTrust(config: Config, io: StartupTrustIo): Promise<Config> {
  const trust = config.trust;
  if (trust && !trust.trusted && trust.withheld.length) {
    if (io.interactive && (await io.ask(`${trustQuestion(trust.root, trust.withheld)}\nTrust this folder?`))) {
      setFolderTrust(trust.root, config.stateDir, true);
      config = await io.reload();
    } else {
      io.warn(
        `this folder is not trusted, so these project settings were not applied: ${trust.withheld.join('; ')}. ` +
          `To trust it, run "cracked trust" in ${trust.root}.`,
      );
      return config;
    }
  }

  const root = config.projectRoot ?? config.cwd;
  const servers = projectMcpJsonServers(root);
  const pending = Object.keys(servers).filter((n) => projectMcpApproval(config.settings, n) === 'pending');
  if (!pending.length) return config;
  if (!io.interactive) {
    io.warn(
      `${pending.length} MCP server(s) from .mcp.json are waiting for approval and were not started: ${pending.join(', ')}. ` +
        `Approve with "cracked mcp approve <name>" (or --all).`,
    );
    return config;
  }
  const approved: string[] = [];
  const rejected: string[] = [];
  for (const name of pending) {
    const s = servers[name] ?? {};
    const what = s.url ?? [s.command, ...(Array.isArray(s.args) ? s.args : [])].filter(Boolean).join(' ');
    const yes = await io.ask(`Start the MCP server "${name}" from .mcp.json${what ? ` (${what})` : ''}?`);
    (yes ? approved : rejected).push(name);
  }
  recordMcpChoices(config, approved, rejected);
  return config;
}

/** Save .mcp.json choices to the local settings file and apply them to the running config. */
export function recordMcpChoices(config: Config, approved: string[], rejected: string[]): void {
  if (!approved.length && !rejected.length) return;
  const add = (list: unknown, names: string[]) => [...new Set([...(Array.isArray(list) ? list : []), ...names])];
  const drop = (list: unknown, names: string[]) => (Array.isArray(list) ? list.filter((x) => !names.includes(x)) : []);
  const apply = (s: Config['settings']) => {
    s.enabledMcpjsonServers = drop(add(s.enabledMcpjsonServers, approved), rejected);
    s.disabledMcpjsonServers = drop(add(s.disabledMcpjsonServers, rejected), approved);
  };
  updateSettingsFile('local', config.cwd, config.stateDir, apply);
  apply(config.settings);
}
