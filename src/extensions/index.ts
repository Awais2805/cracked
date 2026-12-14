import fs from 'node:fs';
import path from 'node:path';
import { findProjectRoot } from '../config/paths.js';
import { loadSettings, mergeHooks } from '../config/settings.js';
import type {
  AgentDef,
  CommandDef,
  Config,
  ExtensionRegistry,
  HookEvent,
  HookMatcher,
  OutputStyleDef,
  PluginDef,
  SkillDef,
} from '../types.js';
import { builtinAgents, builtinOutputStyles } from './builtins.js';
import { list, parseFrontmatter, str } from './frontmatter.js';
import { discoverPlugins, resolveInPlugin, type LoadedPlugin } from './plugins.js';
import { expandPluginRoot, renderTemplate } from './render.js';

export { renderTemplate, substituteArguments, splitArgs, expandPluginRoot } from './render.js';
export { parseFrontmatter } from './frontmatter.js';
export { builtinAgents, builtinOutputStyles } from './builtins.js';

type Origin = 'user' | 'project' | 'plugin';

interface Scope {
  origin: Origin;
  plugin?: PluginDef;
}

const MAX_MD_BYTES = 1024 * 1024;

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Missing paths are normal (most extension dirs do not exist); anything else is worth reporting. */
function unexpected(err: any): boolean {
  return err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR';
}

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function readMd(file: string, warnings: string[]) {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (err: any) {
    warnings.push(`${file}: ${err?.message ?? err}`);
    return undefined;
  }
  if (!st.isFile()) return undefined;
  if (st.size > MAX_MD_BYTES) {
    warnings.push(`${file}: larger than 1 MiB, skipped`);
    return undefined;
  }
  try {
    const parsed = parseFrontmatter(fs.readFileSync(file, 'utf8'));
    if (parsed.warning) warnings.push(`${file}: ${parsed.warning}; read it leniently`);
    return parsed;
  } catch (err: any) {
    warnings.push(`${file}: ${err?.message ?? err}`);
    return undefined;
  }
}

/** First meaningful body line, used when a file has no description. */
function firstLine(body: string): string {
  for (const raw of body.split('\n')) {
    const line = raw.replace(/^#+\s*/, '').trim();
    if (line) return line.length > 120 ? line.slice(0, 117) + '...' : line;
  }
  return '';
}

function mdFiles(dir: string, recursive: boolean, warnings: string[]): string[] {
  const out: string[] = [];
  // real paths of the directories being walked, so a symlink back up the tree is not followed
  const ancestors = new Set<string>();
  const walk = (d: string, depth: number) => {
    const real = realOr(d);
    if (ancestors.has(real)) return;
    ancestors.add(real);
    try {
      scan(d, depth);
    } finally {
      ancestors.delete(real);
    }
  };
  const scan = (d: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (err: any) {
      if (unexpected(err)) warnings.push(`${d}: ${err?.message ?? err}`);
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      const dirLike = e.isDirectory() || (e.isSymbolicLink() && isDir(full));
      if (dirLike) {
        if (recursive && depth < 6) walk(full, depth + 1);
      } else if (e.name.toLowerCase().endsWith('.md') && e.name.toLowerCase() !== 'readme.md') {
        out.push(full);
      }
    }
  };
  walk(dir, 0);
  return out;
}

const qualify = (scope: Scope, name: string) => (scope.plugin ? `${scope.plugin.name}:${name}` : name);

function loadSkills(dir: string, scope: Scope, warnings: string[]): SkillDef[] {
  const out: SkillDef[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).sort();
  } catch (err: any) {
    if (unexpected(err)) warnings.push(`${dir}: ${err?.message ?? err}`);
    return out;
  }
  for (const entry of entries) {
    const skillDir = path.join(dir, entry);
    const file = path.join(skillDir, 'SKILL.md');
    try {
      fs.statSync(file);
    } catch (err: any) {
      if (unexpected(err)) warnings.push(`${skillDir}: ${err?.message ?? err}`);
      continue;
    }
    const parsed = readMd(file, warnings);
    if (!parsed) continue;
    const name = str(parsed.data.name) ?? entry;
    const description = str(parsed.data.description) ?? firstLine(parsed.body);
    if (!description) warnings.push(`${file}: no description; the model will not know when to use it`);
    const allowed = list(parsed.data['allowed-tools'] ?? parsed.data.allowedTools);
    const root = scope.plugin?.root;
    out.push({
      name: qualify(scope, name),
      description,
      path: file,
      dir: skillDir,
      source: scope.origin,
      ...(scope.plugin ? { plugin: scope.plugin.name } : {}),
      ...(allowed ? { allowedTools: allowed.map((t) => expandPluginRoot(t, root)) } : {}),
      async load() {
        const text = await fs.promises.readFile(file, 'utf8');
        return expandPluginRoot(parseFrontmatter(text).body.trim(), root);
      },
    });
  }
  return out;
}

function loadAgents(dir: string, scope: Scope, warnings: string[]): AgentDef[] {
  const out: AgentDef[] = [];
  for (const file of mdFiles(dir, false, warnings)) {
    const parsed = readMd(file, warnings);
    if (!parsed) continue;
    const base = path.basename(file, path.extname(file));
    const name = str(parsed.data.name) ?? base;
    const body = expandPluginRoot(parsed.body.trim(), scope.plugin?.root);
    if (!body) {
      warnings.push(`${file}: agent has an empty prompt, skipped`);
      continue;
    }
    const tools = list(parsed.data.tools);
    const disallowed = list(parsed.data.disallowedTools ?? parsed.data['disallowed-tools']);
    const model = str(parsed.data.model);
    const color = str(parsed.data.color);
    // only a restriction is honoured: an agent file cannot raise its own permissions
    const mode = str(parsed.data.permissionMode);
    const readOnly = parsed.data.readOnly === true || parsed.data['read-only'] === true || mode === 'plan';
    out.push({
      name: qualify(scope, name),
      description: str(parsed.data.description) ?? firstLine(body),
      systemPrompt: body,
      source: scope.origin,
      path: file,
      ...(tools && !(tools.length === 1 && tools[0] === '*') ? { tools } : {}),
      ...(disallowed ? { disallowedTools: disallowed } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(color ? { color } : {}),
      ...(model ? { model } : {}),
      ...(scope.plugin ? { plugin: scope.plugin.name } : {}),
    });
  }
  return out;
}

function loadCommands(dir: string, scope: Scope, warnings: string[]): CommandDef[] {
  const out: CommandDef[] = [];
  for (const file of mdFiles(dir, true, warnings)) {
    const parsed = readMd(file, warnings);
    if (!parsed) continue;
    const rel = path.relative(dir, file).replace(/\.md$/i, '');
    const local = rel.split(path.sep).filter(Boolean).join(':');
    const name = qualify(scope, local);
    if (!/^[A-Za-z0-9][\w.:-]*$/.test(name)) {
      warnings.push(`${file}: "${name}" is not a usable command name, skipped`);
      continue;
    }
    const root = scope.plugin?.root;
    const body = parsed.body;
    const allowed = list(parsed.data['allowed-tools'] ?? parsed.data.allowedTools);
    const hint = str(parsed.data['argument-hint'] ?? parsed.data.argumentHint);
    const model = str(parsed.data.model);
    out.push({
      name,
      description: str(parsed.data.description) ?? firstLine(body),
      path: file,
      source: scope.origin,
      ...(hint ? { argumentHint: hint } : {}),
      ...(allowed ? { allowedTools: allowed.map((t) => expandPluginRoot(t, root)) } : {}),
      ...(model ? { model } : {}),
      ...(scope.plugin ? { plugin: scope.plugin.name } : {}),
      render: (args: string, cwd: string) => renderTemplate(body, args, cwd, root),
    });
  }
  return out;
}

function loadOutputStyles(dir: string, source: string, warnings: string[]): OutputStyleDef[] {
  const out: OutputStyleDef[] = [];
  for (const file of mdFiles(dir, false, warnings)) {
    const parsed = readMd(file, warnings);
    if (!parsed) continue;
    const name = str(parsed.data.name) ?? path.basename(file, path.extname(file));
    out.push({ name, description: str(parsed.data.description) ?? firstLine(parsed.body), prompt: parsed.body.trim(), source });
  }
  return out;
}

/** Extra directories a manifest may declare for a component, relative to the plugin root. */
function manifestDirs(p: LoadedPlugin, key: string): string[] {
  const v = p.manifest[key];
  const rels = typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  return rels.map((r) => resolveInPlugin(p.def.root, r)).filter((d): d is string => !!d && isDir(d));
}

function componentDirs(p: LoadedPlugin, conventional: string, manifestKey: string): string[] {
  const dirs = [path.join(p.def.root, conventional), ...manifestDirs(p, manifestKey)];
  return [...new Set(dirs.map((d) => path.resolve(d)))].filter(isDir);
}

/** Last writer wins, but first-seen order is kept. */
function byName<T extends { name: string }>(groups: T[][]): T[] {
  const map = new Map<string, T>();
  for (const g of groups) for (const item of g) map.set(item.name, item);
  return [...map.values()];
}

async function loadAll(config: Config, warnings: string[]) {
  const projectRoot = config.projectRoot ?? findProjectRoot(config.cwd);
  const projectDir = path.join(projectRoot, '.cracked');
  // the project .cracked directory coincides with the shared home when working from ~; its
  // contents then are not project extensions
  const projectIsHome = realOr(projectDir) === realOr(config.homeDir);
  const plugins = discoverPlugins({ stateDir: config.stateDir, homeDir: config.homeDir, settings: config.settings }, warnings);
  const enabled = plugins.filter((p) => p.def.enabled);

  const skills: SkillDef[][] = [];
  const agents: AgentDef[][] = [builtinAgents()];
  const commands: CommandDef[][] = [];
  const styles: OutputStyleDef[][] = [builtinOutputStyles()];

  for (const p of enabled) {
    const scope: Scope = { origin: 'plugin', plugin: p.def };
    try {
      for (const d of componentDirs(p, 'skills', 'skills')) skills.push(loadSkills(d, scope, warnings));
      for (const d of componentDirs(p, 'agents', 'agents')) agents.push(loadAgents(d, scope, warnings));
      for (const d of componentDirs(p, 'commands', 'commands')) commands.push(loadCommands(d, scope, warnings));
      for (const d of componentDirs(p, 'output-styles', 'outputStyles')) styles.push(loadOutputStyles(d, `plugin:${p.def.name}`, warnings));
    } catch (err: any) {
      warnings.push(`plugin ${p.def.name}: ${err?.message ?? err}`);
    }
  }

  const user: Scope = { origin: 'user' };
  skills.push(loadSkills(path.join(config.stateDir, 'skills'), user, warnings));
  // ~/.cracked/agents first, so ~/.cracked/agent/agents wins on a name clash
  if (realOr(path.join(config.homeDir, 'agents')) !== realOr(path.join(config.stateDir, 'agents'))) {
    agents.push(loadAgents(path.join(config.homeDir, 'agents'), user, warnings));
  }
  agents.push(loadAgents(path.join(config.stateDir, 'agents'), user, warnings));
  commands.push(loadCommands(path.join(config.stateDir, 'commands'), user, warnings));
  styles.push(loadOutputStyles(path.join(config.stateDir, 'output-styles'), 'user', warnings));

  if (!projectIsHome) {
    const project: Scope = { origin: 'project' };
    skills.push(loadSkills(path.join(projectDir, 'skills'), project, warnings));
    agents.push(loadAgents(path.join(projectDir, 'agents'), project, warnings));
    commands.push(loadCommands(path.join(projectDir, 'commands'), project, warnings));
    styles.push(loadOutputStyles(path.join(projectDir, 'output-styles'), 'project', warnings));
  }

  return {
    skills: byName(skills),
    agents: byName(agents),
    commands: byName(commands),
    plugins: plugins.map((p) => p.def),
    outputStyles: byName(styles),
  };
}

/** Load skills, agents, commands, plugins and output styles. Broken files become warnings. */
export async function loadExtensions(config: Config): Promise<ExtensionRegistry> {
  const registry: ExtensionRegistry = {
    skills: [],
    agents: [],
    commands: [],
    plugins: [],
    outputStyles: [],
    warnings: [],
    async reload() {
      // the enabled set may have been changed on disk (e.g. from the plugins picker)
      try {
        const fresh = loadSettings(config.cwd, config.stateDir);
        if (fresh.enabledPlugins) config.settings.enabledPlugins = fresh.enabledPlugins;
      } catch {
        /* keep the in-memory settings */
      }
      await fill();
    },
  };
  const fill = async () => {
    const warnings: string[] = [];
    const next = await loadAll(config, warnings);
    registry.skills.splice(0, registry.skills.length, ...next.skills);
    registry.agents.splice(0, registry.agents.length, ...next.agents);
    registry.commands.splice(0, registry.commands.length, ...next.commands);
    registry.plugins.splice(0, registry.plugins.length, ...next.plugins);
    registry.outputStyles.splice(0, registry.outputStyles.length, ...next.outputStyles);
    registry.warnings!.splice(0, registry.warnings!.length, ...warnings);
  };
  await fill();
  return registry;
}

/** All enabled plugins' hooks, merged per event, with the plugin-root placeholders expanded. */
export function pluginHooks(ext: ExtensionRegistry): Partial<Record<HookEvent, HookMatcher[]>> {
  const maps = ext.plugins
    .filter((p) => p.enabled && p.hooks)
    .map((p) => {
      const out: Partial<Record<HookEvent, HookMatcher[]>> = {};
      for (const [ev, ms] of Object.entries(p.hooks!) as Array<[HookEvent, HookMatcher[]]>) {
        out[ev] = ms.map((m) => ({ ...m, hooks: m.hooks.map((h) => ({ ...h, command: expandPluginRoot(h.command, p.root), env: { ...(h.env ?? {}), CLAUDE_PLUGIN_ROOT: p.root, CRACKED_PLUGIN_ROOT: p.root } })) }));
      }
      return out;
    });
  return mergeHooks(...maps);
}
