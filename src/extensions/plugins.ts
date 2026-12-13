import fs from 'node:fs';
import path from 'node:path';
import { normalizeHooks } from '../config/settings.js';
import type { HookEvent, HookMatcher, McpServerConfig, PluginDef, Settings } from '../types.js';
import { expandPluginRoot } from './render.js';

/** Manifest locations inside a plugin directory (the first is the common third-party layout). */
export const MANIFEST_PATHS = [path.join('.claude-plugin', 'plugin.json'), 'plugin.json'];

export interface LoadedPlugin {
  def: PluginDef;
  manifest: Record<string, any>;
  origin: 'user' | 'legacy';
}

function isObj(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readJson(file: string, warnings: string[]): any | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (err: any) {
    warnings.push(`${file}: invalid JSON (${err?.message ?? err})`);
    return undefined;
  }
}

function within(base: string, p: string): boolean {
  const rel = path.relative(base, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Resolve a manifest-declared path against the plugin root. Paths that leave the plugin directory
 * (by `..`, an absolute path or a symlink) give undefined and a warning.
 */
export function resolveInPlugin(root: string, rel: string, warnings?: string[]): string | undefined {
  const full = path.resolve(root, expandPluginRoot(rel, root));
  if (within(path.resolve(root), full) && within(realOrSelf(root), realOrSelf(full))) return full;
  warnings?.push(`plugin at ${root}: path ${rel} is outside the plugin directory, ignored`);
  return undefined;
}

function readManifest(root: string, warnings: string[]): Record<string, any> | undefined {
  for (const rel of MANIFEST_PATHS) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const json = readJson(file, warnings);
    if (isObj(json)) return json;
    if (json !== undefined) warnings.push(`${file}: manifest is not a JSON object`);
    return undefined;
  }
  return undefined;
}

interface SemVer {
  nums: [number, number, number];
  pre?: string;
}

function parseSemver(v: string): SemVer | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v);
  if (!m) return undefined;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], ...(m[4] ? { pre: m[4] } : {}) };
}

function compareSemver(a: SemVer, b: SemVer): number {
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i]! - b.nums[i]!;
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1; // a release beats its prereleases
  if (!b.pre) return -1;
  // dot-separated identifiers: numeric ones compare numerically and sort before alphanumeric ones
  const pa = a.pre.split('.');
  const pb = b.pre.split('.');
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i]!;
    const y = pb[i]!;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

/**
 * Pick the version directory to use: live (not marked orphaned) beats orphaned, then the highest
 * semver, then (for hash-named versions) the most recently modified.
 */
export function pickVersionDir(pluginDir: string): string | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(pluginDir).filter((n) => !n.startsWith('.') && isDir(path.join(pluginDir, n)));
  } catch {
    return undefined;
  }
  if (!names.length) return undefined;
  const info = names.map((n) => {
    const full = path.join(pluginDir, n);
    let mtime = 0;
    try {
      mtime = fs.statSync(full).mtimeMs;
    } catch {
      /* ignore */
    }
    return { n, full, orphaned: fs.existsSync(path.join(full, '.orphaned_at')), sv: parseSemver(n), mtime };
  });
  info.sort((a, b) => {
    if (a.orphaned !== b.orphaned) return a.orphaned ? 1 : -1;
    if (a.sv && b.sv) return -compareSemver(a.sv, b.sv);
    if (a.sv !== b.sv) return a.sv ? -1 : 1;
    return b.mtime - a.mtime;
  });
  return info[0]!.full;
}

function expandHooks(
  hooks: Partial<Record<HookEvent, HookMatcher[]>> | undefined,
  root: string,
): Partial<Record<HookEvent, HookMatcher[]>> | undefined {
  if (!hooks) return undefined;
  const out: Partial<Record<HookEvent, HookMatcher[]>> = {};
  for (const [ev, matchers] of Object.entries(hooks) as Array<[HookEvent, HookMatcher[]]>) {
    out[ev] = matchers.map((m) => ({ ...m, hooks: m.hooks.map((h) => ({ ...h, command: expandPluginRoot(h.command, root) })) }));
  }
  return out;
}

function hooksFromJson(json: unknown): Partial<Record<HookEvent, HookMatcher[]>> | undefined {
  if (!isObj(json)) return undefined;
  const map = isObj(json.hooks) ? json.hooks : json;
  const norm = normalizeHooks(map);
  return norm && Object.keys(norm).length ? norm : undefined;
}

function mergeHookMaps(
  a: Partial<Record<HookEvent, HookMatcher[]>> | undefined,
  b: Partial<Record<HookEvent, HookMatcher[]>> | undefined,
): Partial<Record<HookEvent, HookMatcher[]>> | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: Partial<Record<HookEvent, HookMatcher[]>> = { ...a };
  for (const [ev, ms] of Object.entries(b) as Array<[HookEvent, HookMatcher[]]>) out[ev] = [...(out[ev] ?? []), ...ms];
  return out;
}

function pathsOf(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return [];
}

function loadPluginHooks(root: string, manifest: Record<string, any>, warnings: string[]) {
  let hooks = hooksFromJson(readJson(path.join(root, 'hooks', 'hooks.json'), warnings));
  const mh = manifest.hooks;
  if (isObj(mh)) hooks = mergeHookMaps(hooks, hooksFromJson(mh));
  for (const rel of pathsOf(mh)) {
    const file = resolveInPlugin(root, rel, warnings);
    if (!file) continue;
    if (path.resolve(file) === path.join(root, 'hooks', 'hooks.json')) continue;
    hooks = mergeHookMaps(hooks, hooksFromJson(readJson(file, warnings)));
  }
  return expandHooks(hooks, root);
}

function expandServer(s: McpServerConfig, root: string): McpServerConfig {
  const out: McpServerConfig = { ...s };
  if (typeof out.command === 'string') out.command = expandPluginRoot(out.command, root);
  if (Array.isArray(out.args)) out.args = out.args.map((a) => (typeof a === 'string' ? expandPluginRoot(a, root) : a));
  if (typeof out.url === 'string') out.url = expandPluginRoot(out.url, root);
  if (isObj(out.env)) out.env = Object.fromEntries(Object.entries(out.env).map(([k, v]) => [k, typeof v === 'string' ? expandPluginRoot(v, root) : v]));
  if (isObj(out.headers)) out.headers = Object.fromEntries(Object.entries(out.headers).map(([k, v]) => [k, typeof v === 'string' ? expandPluginRoot(v, root) : v]));
  return out;
}

function serversFromJson(json: unknown, root: string): Record<string, McpServerConfig> {
  if (!isObj(json)) return {};
  const map = isObj(json.mcpServers) ? json.mcpServers : json;
  const out: Record<string, McpServerConfig> = {};
  for (const [name, cfg] of Object.entries(map)) {
    if (!isObj(cfg) || (typeof cfg.command !== 'string' && typeof cfg.url !== 'string')) continue;
    out[name] = expandServer(cfg as McpServerConfig, root);
  }
  return out;
}

function loadPluginMcp(root: string, manifest: Record<string, any>, warnings: string[]) {
  const servers: Record<string, McpServerConfig> = { ...serversFromJson(readJson(path.join(root, '.mcp.json'), warnings), root) };
  const mm = manifest.mcpServers;
  if (isObj(mm)) Object.assign(servers, serversFromJson(mm, root));
  for (const rel of pathsOf(mm)) {
    const file = resolveInPlugin(root, rel, warnings);
    if (file) Object.assign(servers, serversFromJson(readJson(file, warnings), root));
  }
  return Object.keys(servers).length ? servers : undefined;
}

function buildPlugin(
  root: string,
  fallbackName: string,
  marketplace: string | undefined,
  version: string | undefined,
  enabled: (names: string[]) => boolean,
  origin: LoadedPlugin['origin'],
  warnings: string[],
): LoadedPlugin {
  const manifest = readManifest(root, warnings) ?? {};
  const name = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : fallbackName;
  const def: PluginDef = {
    name,
    root,
    enabled: enabled(name === fallbackName ? [name] : [name, fallbackName]),
    ...(marketplace ? { marketplace } : {}),
    ...(typeof manifest.version === 'string' ? { version: manifest.version } : version ? { version } : {}),
    ...(typeof manifest.description === 'string' ? { description: manifest.description } : {}),
  };
  try {
    const hooks = loadPluginHooks(root, manifest, warnings);
    if (hooks) def.hooks = hooks;
  } catch (err: any) {
    warnings.push(`plugin ${name}: hooks skipped (${err?.message ?? err})`);
  }
  try {
    const mcp = loadPluginMcp(root, manifest, warnings);
    if (mcp) def.mcpServers = mcp;
  } catch (err: any) {
    warnings.push(`plugin ${name}: MCP servers skipped (${err?.message ?? err})`);
  }
  return { def, manifest, origin };
}

/**
 * Find plugins: `<stateDir>/plugins/<name>/` (enabled unless explicitly false) and the legacy
 * cache `<homeDir>/plugins/cache/<marketplace>/<plugin>/<version>/` (enabled only when listed true).
 */
export function discoverPlugins(
  opts: { stateDir: string; homeDir: string; settings: Settings },
  warnings: string[],
): LoadedPlugin[] {
  const ep = isObj(opts.settings.enabledPlugins) ? (opts.settings.enabledPlugins as Record<string, unknown>) : {};
  const out: LoadedPlugin[] = [];
  const names = new Set<string>();

  const userDir = path.join(opts.stateDir, 'plugins');
  let userEntries: string[] = [];
  try {
    userEntries = fs.readdirSync(userDir).filter((n) => !n.startsWith('.')).sort();
  } catch {
    /* no user plugins */
  }
  for (const entry of userEntries) {
    const root = path.join(userDir, entry);
    if (!isDir(root)) continue;
    try {
      const p = buildPlugin(root, entry, undefined, undefined, (ns) => ns.every((n) => ep[n] !== false), 'user', warnings);
      if (names.has(p.def.name)) {
        warnings.push(`plugin ${p.def.name}: duplicate name at ${root}, skipped`);
        continue;
      }
      names.add(p.def.name);
      out.push(p);
    } catch (err: any) {
      warnings.push(`plugin at ${root}: ${err?.message ?? err}`);
    }
  }

  const cache = path.join(opts.homeDir, 'plugins', 'cache');
  let markets: string[] = [];
  try {
    markets = fs.readdirSync(cache).filter((n) => !n.startsWith('.')).sort();
  } catch {
    /* no legacy cache */
  }
  for (const market of markets) {
    const mdir = path.join(cache, market);
    if (!isDir(mdir)) continue;
    let plugins: string[] = [];
    try {
      plugins = fs.readdirSync(mdir).filter((n) => !n.startsWith('.')).sort();
    } catch {
      continue;
    }
    for (const pname of plugins) {
      const vdir = pickVersionDir(path.join(mdir, pname));
      if (!vdir) continue;
      try {
        const p = buildPlugin(
          vdir,
          pname,
          market,
          path.basename(vdir),
          (ns) => ns.some((n) => ep[`${n}@${market}`] === true || ep[n] === true),
          'legacy',
          warnings,
        );
        if (names.has(p.def.name)) {
          // the same plugin from another marketplace (or a user override): keep the first, unless
          // only this copy is enabled
          const idx = out.findIndex((o) => o.def.name === p.def.name);
          if (idx >= 0 && !out[idx]!.def.enabled && p.def.enabled && out[idx]!.origin === 'legacy') out[idx] = p;
          continue;
        }
        names.add(p.def.name);
        out.push(p);
      } catch (err: any) {
        warnings.push(`plugin at ${vdir}: ${err?.message ?? err}`);
      }
    }
  }
  return out;
}
