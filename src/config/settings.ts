import fs from 'node:fs';
import path from 'node:path';
import type { HookEvent, HookMatcher, Settings } from '../types.js';
import { findProjectRoot, withFileLock, writeFileAtomic } from './paths.js';

export type SettingsScope = 'user' | 'project' | 'local';
export type SettingsSourceScope = 'legacy' | SettingsScope;

export interface SettingsSource {
  scope: SettingsSourceScope;
  path: string;
  /** set when the file exists but could not be parsed (the whole file is then ignored) */
  error?: string;
  /** values that were dropped (wrong type) and unknown keys; the rest of the file still applies */
  warnings?: string[];
}

export interface LoadedSettings {
  settings: Settings;
  /** files that exist (parsed or not), lowest precedence first */
  sources: SettingsSource[];
}

export const HOOK_EVENTS: readonly HookEvent[] = [
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'Stop',
  'SubagentStop',
  'Notification',
  'SessionStart',
  'SessionEnd',
  'PreCompact',
];

/** Keys we accept from the legacy ~/.cracked/settings.json; everything else there is ignored. */
const LEGACY_KEYS = ['model', 'env', 'hooks', 'statusLine', 'enabledPlugins', 'permissions'] as const;
/** Legacy env var carrying the auto-compact percentage (only ever read, never exported). */
const LEGACY_AUTOCOMPACT_ENV = 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE';

const PERMISSION_LIST_KEYS = ['allow', 'deny', 'ask', 'additionalDirectories'] as const;

function isPlainObject(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Keys that would reach an object's prototype instead of an own property. */
export function isUnsafeKey(k: string): boolean {
  return k === '__proto__' || k === 'constructor' || k === 'prototype';
}

/** Path of the settings file for a scope. projectRoot = git root, else the cwd. */
export function settingsFilePath(scope: SettingsScope, cwd: string, stateDir: string): string {
  if (scope === 'user') return path.join(stateDir, 'settings.json');
  const root = findProjectRoot(cwd);
  return path.join(root, '.cracked', scope === 'project' ? 'settings.json' : 'settings.local.json');
}

/** The legacy shared settings file: the parent of the state dir (~/.cracked/settings.json). */
export function legacySettingsPath(stateDir: string): string {
  return path.join(path.dirname(path.resolve(stateDir)), 'settings.json');
}

function dedupe(list: string[]): string[] {
  return [...new Set(list)];
}

function normalizeHooks(raw: unknown): Partial<Record<HookEvent, HookMatcher[]>> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Partial<Record<HookEvent, HookMatcher[]>> = {};
  for (const event of HOOK_EVENTS) {
    const matchers = raw[event];
    if (!Array.isArray(matchers)) continue;
    const clean: HookMatcher[] = [];
    for (const m of matchers) {
      if (!isPlainObject(m) || !Array.isArray(m.hooks)) continue;
      const hooks = m.hooks
        .filter((h: any) => isPlainObject(h) && (h.type === undefined || h.type === 'command') && typeof h.command === 'string')
        .map((h: any) => ({
          type: 'command' as const,
          command: h.command as string,
          ...(typeof h.timeout === 'number' ? { timeout: h.timeout } : {}),
        }));
      if (!hooks.length) continue;
      clean.push({ ...(typeof m.matcher === 'string' ? { matcher: m.matcher } : {}), hooks });
    }
    if (clean.length) out[event] = clean;
  }
  return out;
}

export { normalizeHooks };

/** Merge hook maps: matchers are concatenated per event. */
export function mergeHooks(
  ...maps: Array<Partial<Record<HookEvent, HookMatcher[]>> | undefined>
): Partial<Record<HookEvent, HookMatcher[]>> {
  const out: Partial<Record<HookEvent, HookMatcher[]>> = {};
  for (const m of maps) {
    if (!m) continue;
    for (const [event, matchers] of Object.entries(m) as Array<[HookEvent, HookMatcher[] | undefined]>) {
      if (!Array.isArray(matchers) || !matchers.length) continue;
      out[event] = [...(out[event] ?? []), ...matchers];
    }
  }
  return out;
}

function deepMerge(base: Record<string, any>, over: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined || isUnsafeKey(k)) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = isPlainObject(v) ? deepMerge({}, v) : Array.isArray(v) ? [...v] : v;
  }
  return out;
}

/**
 * Merge two settings objects (`over` wins). Plain objects deep-merge, permission lists are
 * concatenated and deduped, hooks are concatenated per event, everything else is replaced.
 */
export function mergeSettings(base: Settings, over: Settings): Settings {
  const { permissions: bp, hooks: bh, ...bRest } = base;
  const { permissions: op, hooks: oh, ...oRest } = over;
  const out: Settings = deepMerge(bRest, oRest);

  if (bp || op) {
    const perms: Record<string, any> = { ...(isPlainObject(bp) ? bp : {}) };
    if (isPlainObject(op)) {
      for (const [k, v] of Object.entries(op)) {
        if (isUnsafeKey(k)) continue;
        if ((PERMISSION_LIST_KEYS as readonly string[]).includes(k)) {
          const prev = Array.isArray(perms[k]) ? perms[k] : [];
          perms[k] = dedupe([...prev, ...(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])]);
        } else if (v !== undefined) {
          perms[k] = v;
        }
      }
    }
    for (const k of PERMISSION_LIST_KEYS) if (Array.isArray(perms[k])) perms[k] = dedupe(perms[k]);
    out.permissions = perms as Settings['permissions'];
  }
  if (bh || oh) out.hooks = mergeHooks(normalizeHooks(bh), normalizeHooks(oh));
  return out;
}

/** Read one JSON settings file. Missing → undefined; unparseable → {error}. */
export function readSettingsFile(file: string): { settings?: Settings; error?: string; exists: boolean } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { exists: false };
    return { exists: true, error: String(err?.message ?? err) };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // editors on Windows like to add a BOM
  if (!text.trim()) return { exists: true, settings: {} };
  try {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) return { exists: true, error: 'top level is not a JSON object' };
    return { exists: true, settings: parsed as Settings };
  } catch (err: any) {
    return { exists: true, error: `invalid JSON: ${err?.message ?? err}${jsonHint(text)}` };
  }
}

/** A hint for the two JSON-with-comments habits that plain JSON.parse reports confusingly. */
function jsonHint(text: string): string {
  // drop string literals so "http://x" or "a,}" inside values do not trigger a hint
  const bare = text.replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
  if (/\/\/|\/\*/.test(bare)) return ' (comments are not allowed in settings files)';
  if (/,\s*[}\]]/.test(bare)) return ' (trailing commas are not allowed in settings files)';
  return '';
}

const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
const EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max'];
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Top-level keys with their check; the message says what was expected. */
const KEY_CHECKS: Record<string, [(v: unknown) => boolean, string]> = {
  model: [(v) => typeof v === 'string', 'a string'],
  smallModel: [(v) => typeof v === 'string', 'a string'],
  effort: [(v) => EFFORT_VALUES.includes(v as string), `one of ${EFFORT_VALUES.join(', ')}`],
  temperature: [isNum, 'a number'],
  maxOutputTokens: [(v) => isNum(v) && v > 0, 'a positive number'],
  maxTurns: [(v) => isNum(v) && v > 0, 'a positive number'],
  autoCompact: [(v) => typeof v === 'boolean', 'true or false'],
  autoCompactPct: [(v) => isNum(v) && v > 0 && v <= 100, 'a number between 1 and 100'],
  permissions: [isPlainObject, 'an object'],
  hooks: [isPlainObject, 'an object'],
  mcpServers: [isPlainObject, 'an object'],
  enabledPlugins: [isPlainObject, 'an object'],
  statusLine: [(v) => isPlainObject(v) && typeof v.command === 'string', 'an object with a string "command"'],
  outputStyle: [(v) => typeof v === 'string', 'a string'],
  env: [isPlainObject, 'an object'],
  theme: [(v) => v === 'dark' || v === 'light', '"dark" or "light"'],
  showThinking: [(v) => typeof v === 'boolean', 'true or false'],
  verbose: [(v) => typeof v === 'boolean', 'true or false'],
  includeCoAuthoredBy: [(v) => typeof v === 'boolean', 'true or false'],
  cleanupPeriodDays: [(v) => isNum(v) && v >= 0, 'a number of days (0 or more)'],
};

/**
 * Drop values of known keys that have the wrong type, so a typo in one key never crashes startup
 * or silently changes behaviour (e.g. an unknown permission mode). Unknown keys are kept but reported.
 */
export function validateSettings(raw: Settings, opts: { reportUnknown?: boolean } = {}): { settings: Settings; warnings: string[] } {
  const warnings: string[] = [];
  const out: Settings = {};
  const show = (v: unknown) => JSON.stringify(v) ?? String(v);
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeKey(k)) {
      warnings.push(`"${k}" is not a valid settings key; ignored`);
      continue;
    }
    const check = Object.hasOwn(KEY_CHECKS, k) ? KEY_CHECKS[k] : undefined;
    if (!check) {
      if (opts.reportUnknown) warnings.push(`unknown key "${k}"`);
      out[k] = v;
      continue;
    }
    if (v !== null && !check[0](v)) { // null is kept: it resets the key to its default
      warnings.push(`"${k}" must be ${check[1]}, got ${show(v)}; ignored`);
      continue;
    }
    out[k] = v;
  }
  if (out.permissions) {
    const perms: Record<string, any> = { ...out.permissions };
    if (perms.defaultMode !== undefined && !PERMISSION_MODES.includes(perms.defaultMode)) {
      warnings.push(`"permissions.defaultMode" must be one of ${PERMISSION_MODES.join(', ')}, got ${show(perms.defaultMode)}; ignored`);
      delete perms.defaultMode;
    }
    for (const k of PERMISSION_LIST_KEYS) {
      const list = perms[k];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        warnings.push(`"permissions.${k}" must be a list of strings, got ${show(list)}; ignored`);
        delete perms[k];
        continue;
      }
      const strings = list.filter((x) => typeof x === 'string');
      if (strings.length !== list.length) warnings.push(`"permissions.${k}": non-string entries ignored`);
      perms[k] = strings;
    }
    out.permissions = perms as Settings['permissions'];
  }
  if (out.mcpServers) {
    const servers: Record<string, any> = {};
    for (const [name, cfg] of Object.entries(out.mcpServers)) {
      if (isPlainObject(cfg)) servers[name] = cfg;
      else warnings.push(`"mcpServers.${name}" must be an object, got ${show(cfg)}; ignored`);
    }
    out.mcpServers = servers;
  }
  return { settings: out, warnings };
}

/** One human-readable line per broken file or dropped value, for startup and /doctor. */
export function settingsProblems(sources: Array<{ path: string; error?: string; warnings?: string[] }>): string[] {
  const out: string[] = [];
  for (const s of sources) {
    if (s.error) out.push(`${s.path}: ${s.error}; the file is ignored`);
    for (const w of s.warnings ?? []) out.push(`${s.path}: ${w}`);
  }
  return out;
}

/** Keep only the keys the legacy file shares with us, translating the auto-compact env override. */
export function importLegacySettings(raw: Record<string, any>): Settings {
  const out: Settings = {};
  for (const k of LEGACY_KEYS) if (raw[k] !== undefined) (out as any)[k] = raw[k];
  if (isPlainObject(out.env)) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(out.env)) {
      if (k === LEGACY_AUTOCOMPACT_ENV) {
        const pct = Number(v);
        if (Number.isFinite(pct) && pct > 0 && pct <= 100) out.autoCompactPct = pct;
        continue;
      }
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') env[k] = String(v);
    }
    out.env = env;
  } else {
    delete out.env;
  }
  if (out.hooks !== undefined) out.hooks = normalizeHooks(out.hooks);
  if (out.enabledPlugins !== undefined && !isPlainObject(out.enabledPlugins)) delete out.enabledPlugins;
  if (out.permissions !== undefined && !isPlainObject(out.permissions)) delete out.permissions;
  return out;
}

/** Load and merge every settings layer, reporting which files were found. */
export function loadSettingsDetailed(cwd: string, stateDir: string): LoadedSettings {
  const layers: Array<{ scope: SettingsSourceScope; file: string }> = [
    { scope: 'legacy', file: legacySettingsPath(stateDir) },
    { scope: 'user', file: settingsFilePath('user', cwd, stateDir) },
    { scope: 'project', file: settingsFilePath('project', cwd, stateDir) },
    { scope: 'local', file: settingsFilePath('local', cwd, stateDir) },
  ];
  let merged: Settings = {};
  const sources: SettingsSource[] = [];
  const seen = new Set<string>();
  for (const { scope, file } of layers) {
    // the user and legacy files never coincide, but a project at ~ could make paths repeat
    const key = path.resolve(file);
    if (seen.has(key)) continue;
    seen.add(key);
    const r = readSettingsFile(file);
    if (!r.exists) continue;
    if (!r.settings) {
      sources.push({ scope, path: file, ...(r.error ? { error: r.error } : {}) });
      continue;
    }
    const imported = scope === 'legacy' ? importLegacySettings(r.settings) : r.settings;
    const { settings: layer, warnings } = validateSettings(imported, { reportUnknown: scope !== 'legacy' });
    sources.push({ scope, path: file, ...(warnings.length ? { warnings } : {}) });
    merged = mergeSettings(merged, layer);
  }
  return { settings: merged, sources };
}

/** Merged settings: legacy < user < project < local. */
export function loadSettings(cwd: string, stateDir: string): Settings {
  return loadSettingsDetailed(cwd, stateDir).settings;
}

/**
 * Read-modify-write one settings file atomically. Refuses to overwrite a file that exists
 * but does not parse (so a typo never silently wipes a user's settings).
 */
export function updateSettingsFile(
  scope: SettingsScope,
  cwd: string,
  stateDir: string,
  mutate: (s: Settings) => void,
): void {
  const file = settingsFilePath(scope, cwd, stateDir);
  if (path.resolve(file) === path.resolve(legacySettingsPath(stateDir))) {
    // e.g. project scope while the cwd is the home directory: never write the shared legacy file
    throw new Error(`refusing to write ${file}: it is the shared legacy settings file (use the user scope instead)`);
  }
  // another cracked process may be updating the same file: hold its lock across read and write
  withFileLock(file, () => {
    const r = readSettingsFile(file);
    if (r.error) throw new Error(`cannot update ${file}: ${r.error}`);
    const current: Settings = r.settings ? structuredClone(r.settings) : {};
    mutate(current);
    // writeFileAtomic writes through a symlink (e.g. a dotfiles repo) and keeps the file's mode.
    writeFileAtomic(file, JSON.stringify(current, null, 2) + '\n');
  });
}

/** Get a dotted key ("permissions.defaultMode") from an object. */
export function getPath(obj: Record<string, any>, dotted: string): unknown {
  let cur: any = obj;
  for (const part of dotted.split('.')) {
    if (!isPlainObject(cur) || isUnsafeKey(part) || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** Set (or with value undefined, delete) a dotted key, creating intermediate objects. */
export function setPath(obj: Record<string, any>, dotted: string, value: unknown): void {
  const parts = dotted.split('.').filter(Boolean);
  if (!parts.length) throw new Error('empty settings key');
  if (parts.some(isUnsafeKey)) throw new Error(`invalid settings key "${dotted}"`);
  let cur: Record<string, any> = obj;
  for (const part of parts.slice(0, -1)) {
    if (!isPlainObject(cur[part])) cur[part] = {};
    cur = cur[part];
  }
  const last = parts[parts.length - 1]!;
  if (value === undefined) delete cur[last];
  else cur[last] = value;
}

/** Parse a CLI-supplied settings value: JSON when it parses (numbers, booleans, arrays), else the raw string. */
export function parseSettingValue(raw: string): unknown {
  const t = raw.trim();
  if (t === '') return '';
  try {
    return JSON.parse(t);
  } catch {
    return raw;
  }
}

const SECRET_KEY = /(key|token|secret|password|passwd|credential|auth)/i;

/** A copy of the settings that is safe to print: env values / headers that look secret are masked. */
export function redactSettings(s: Settings): Settings {
  const walk = (v: any, keyName = ''): any => {
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (isPlainObject(v)) {
      const o: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) o[k] = walk(val, k);
      return o;
    }
    if (typeof v === 'string' && SECRET_KEY.test(keyName) && v.length) return '<redacted>';
    return v;
  };
  return walk(s);
}
