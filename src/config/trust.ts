/**
 * Folder trust. A project's own settings files (.cracked/settings.json, .cracked/settings.local.json)
 * and its .mcp.json come with the repository, so a freshly cloned repo could run commands on this
 * machine just by being opened (hooks, MCP servers, a status line, an API key helper, env vars) or
 * switch off permission prompts. Those settings only apply once the user has trusted the folder.
 * The decision is stored per folder in <stateDir>/trusted-folders.json; trusting a folder also trusts
 * everything below it.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { Settings } from '../types.js';
import { withFileLock, writeFileAtomic } from './paths.js';

const TRUST_FILE = 'trusted-folders.json';

interface TrustStore {
  version: 1;
  folders: Record<string, { trustedAt: string }>;
}

export function trustFilePath(stateDir: string): string {
  return path.join(stateDir, TRUST_FILE);
}

function readStore(stateDir: string): TrustStore {
  try {
    const raw = JSON.parse(fs.readFileSync(trustFilePath(stateDir), 'utf8'));
    if (raw && typeof raw === 'object' && raw.folders && typeof raw.folders === 'object' && !Array.isArray(raw.folders)) {
      return { version: 1, folders: raw.folders };
    }
  } catch {
    /* missing or unreadable: nothing is trusted */
  }
  return { version: 1, folders: {} };
}

function normalize(folder: string): string {
  const abs = path.resolve(folder);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/** True if `folder` or one of its ancestors has been trusted. */
export function isFolderTrusted(folder: string, stateDir: string): boolean {
  const { folders } = readStore(stateDir);
  for (let dir = normalize(folder); ; dir = path.dirname(dir)) {
    if (Object.hasOwn(folders, dir)) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

/** Record (or with trusted=false, forget) the decision for exactly this folder. */
export function setFolderTrust(folder: string, stateDir: string, trusted: boolean): void {
  const file = trustFilePath(stateDir);
  // read-modify-write under the same lock as settings writes, so concurrent sessions keep each other's folders
  withFileLock(file, () => {
    const store = readStore(stateDir);
    const key = normalize(folder);
    if (trusted) store.folders[key] = { trustedAt: new Date().toISOString() };
    else delete store.folders[key];
    writeFileAtomic(file, JSON.stringify(store, null, 2) + '\n', 0o600);
  });
}

export function listTrustedFolders(stateDir: string): string[] {
  return Object.keys(readStore(stateDir).folders).sort();
}

/**
 * Settings keys that need trust when they come from a project's files, and why. Project permission
 * rules that WIDEN access (allow, additionalDirectories, bypass mode) are also withheld until trust,
 * in splitUntrusted below; tightening rules (deny, ask) and everything else (model, output style, ...)
 * apply without asking.
 */
export const TRUST_GATED_KEYS = ['hooks', 'mcpServers', 'statusLine', 'apiKeyHelper', 'env'] as const;

/** Split a project settings layer into what applies without trust and what is withheld until then. */
export function splitUntrusted(layer: Settings): { safe: Settings; withheld: string[] } {
  const safe: Settings = { ...layer };
  const withheld: string[] = [];
  for (const k of TRUST_GATED_KEYS) {
    const v = safe[k];
    if (v === undefined || v === null) continue;
    if (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v as object).length) continue;
    delete safe[k];
    withheld.push(describe(k, v));
  }
  // A project's permission rules can tighten freely, but anything that WIDENS access
  // (extra allow rules, extra readable directories, or bypass mode) waits for trust —
  // otherwise a cloned repo could grant itself capabilities just by being opened.
  // deny/ask and disableBypassPermissionsMode only restrict, so they still apply.
  const perms = safe.permissions;
  if (perms) {
    const kept = { ...perms };
    if (perms.allow && perms.allow.length) {
      delete kept.allow;
      withheld.push(`permissions.allow (${perms.allow.length} rule${perms.allow.length === 1 ? '' : 's'})`);
    }
    if (perms.additionalDirectories && perms.additionalDirectories.length) {
      delete kept.additionalDirectories;
      withheld.push(`permissions.additionalDirectories (${perms.additionalDirectories.length})`);
    }
    if (perms.defaultMode === 'bypassPermissions') {
      delete kept.defaultMode;
      withheld.push('permissions.defaultMode "bypassPermissions"');
    }
    safe.permissions = kept;
  }
  return { safe, withheld };
}

function describe(key: string, v: unknown): string {
  if (key === 'hooks' && v && typeof v === 'object') {
    const events = Object.keys(v as object);
    return `hooks (${events.join(', ')})`;
  }
  if (key === 'mcpServers' && v && typeof v === 'object') return `MCP servers (${Object.keys(v as object).join(', ')})`;
  if (key === 'env' && v && typeof v === 'object') return `env (${Object.keys(v as object).join(', ')})`;
  if (key === 'statusLine') return 'statusLine command';
  if (key === 'apiKeyHelper') return 'apiKeyHelper command';
  return key;
}

/** The text of the trust question, listing what the folder wants to turn on. */
export function trustQuestion(root: string, withheld: string[]): string {
  return [
    `This folder's cracked settings want to run commands or loosen permissions:`,
    `  ${root}`,
    ...withheld.map((w) => `  - ${w}`),
    `Only trust folders whose contents you trust (for example code you wrote or reviewed).`,
  ].join('\n');
}

/** Ask a yes/no question on a terminal. Anything but y/yes is a no. */
export function askYesNo(question: string, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stderr): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output, terminal: false });
    let answered = false;
    rl.question(`${question} [y/N] `, (a) => {
      answered = true;
      rl.close();
      resolve(/^\s*y(es)?\s*$/i.test(a));
    });
    rl.on('close', () => {
      if (!answered) resolve(false);
    });
  });
}

/** Server names in <root>/.mcp.json ({} when the file is missing or broken). */
export function projectMcpJsonServers(root: string): Record<string, { command?: string; args?: string[]; url?: string }> {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
    const servers = data?.mcpServers;
    return servers && typeof servers === 'object' && !Array.isArray(servers) ? servers : {};
  } catch {
    return {};
  }
}
