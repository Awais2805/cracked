/**
 * Permission rules and modes.
 *
 * Rule syntax:
 *   Tool                    every use of a tool               e.g. "WebSearch", "Edit"
 *   Tool(content)           exact content (with * wildcards) e.g. "Bash(npm test)", "WebFetch(domain:*.github.com)"
 *   Bash(prefix:*)          a command and anything after it  e.g. "Bash(git push:*)"
 *   Read(glob) / Edit(glob) path globs (picomatch):           "Edit(src/**)", "Read(~/secret/**)", "Read(//etc/**)", "Read(.env)"
 *   mcp__server             every tool of an MCP server; mcp__server__tool for one tool
 *
 * Precedence: deny > ask > allow. Modes: default, acceptEdits, plan, bypassPermissions.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import picomatch from 'picomatch';
import { updateSettingsFile } from '../config/settings.js';
import { mcpToolName, serverSegment } from '../mcp/names.js';
import type { Config, PermissionManager, PermissionMode, Tool, ToolContext } from '../types.js';
import { isReadOnlySimpleCommand, normalizeCommand, parseCommand, segmentPathWords, type CommandSegment } from '../tools/bashParse.js';
import { isSensitivePath } from './sensitive.js';

/** Read-only tools that send data off the machine: never auto-allowed, since a URL can carry stolen data. */
export const NETWORK_TOOLS = new Set(['WebFetch']);

/** Paths outside the workspace that read-only commands may still touch without asking. */
const HARMLESS_PATHS = new Set(['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr', '-']);

/** Tools whose rule content is a path they read. A "Read(...)" rule applies to all of them. */
export const READ_PATH_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
/** Tools that write files. "Edit(...)" and "Write(...)" rules apply to all of them. */
export const EDIT_PATH_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

export interface ParsedRule {
  tool: string;
  content?: string;
}

export function parseRule(rule: string): ParsedRule | null {
  const r = String(rule ?? '').trim();
  if (!r) return null;
  const open = r.indexOf('(');
  if (open === -1) return { tool: r };
  if (!r.endsWith(')')) return null;
  const tool = r.slice(0, open).trim();
  if (!tool) return null;
  const content = r.slice(open + 1, -1);
  return { tool, content: content.trim() === '' ? undefined : content };
}

function toolNameMatches(ruleTool: string, toolName: string): boolean {
  if (ruleTool === toolName) return true;
  if (ruleTool === '*') return true;
  if ((ruleTool === 'Edit' || ruleTool === 'Write') && EDIT_PATH_TOOLS.has(toolName)) return true;
  if (ruleTool === 'Read' && READ_PATH_TOOLS.has(toolName)) return true;
  if (ruleTool.startsWith('mcp__') && toolName.startsWith('mcp__')) {
    // Name the rule's server and tool exactly as the MCP manager names them (src/mcp/names.ts), so a
    // rule written with the raw server name ("mcp__my.server") matches its sanitized tool names.
    const rest = ruleTool.slice('mcp__'.length);
    const cut = rest.indexOf('__');
    const server = cut === -1 ? rest : rest.slice(0, cut);
    const tool = cut === -1 ? '' : rest.slice(cut + 2);
    if (!server) return false;
    if (tool === '' || tool === '*') return toolName.startsWith(`mcp__${serverSegment(server)}__`);
    return toolName === mcpToolName(server, tool);
  }
  return false;
}

function ruleFamily(ruleTool: string): 'bash' | 'path' | 'generic' {
  if (ruleTool === 'Bash') return 'bash';
  if (ruleTool === 'Read' || ruleTool === 'Edit' || ruleTool === 'Write' || READ_PATH_TOOLS.has(ruleTool) || EDIT_PATH_TOOLS.has(ruleTool)) return 'path';
  return 'generic';
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Exact match where `*` in the pattern matches any run of characters. */
function wildcardMatch(pattern: string, value: string): boolean {
  if (!pattern.includes('*')) return pattern === value;
  const re = new RegExp('^' + pattern.split('*').map(escapeRegex).join('[\\s\\S]*') + '$');
  return re.test(value);
}

/** Match one simple shell command against a Bash rule's content. */
export function matchBashContent(ruleContent: string, command: string): boolean {
  const cmd = normalizeCommand(command);
  const rc = ruleContent.trim();
  if (rc === '*' || rc === ':*') return true;
  if (rc.endsWith(':*')) {
    const prefix = normalizeCommand(rc.slice(0, -2));
    if (!prefix) return true;
    return cmd === prefix || cmd.startsWith(prefix + ' ') || cmd.startsWith(prefix + '\t');
  }
  return wildcardMatch(normalizeCommand(rc), cmd);
}

/** Escape glob syntax in a literal path (the project root, the home directory) so picomatch reads it verbatim. */
function escapeGlob(s: string): string {
  return s.replace(/[*?[\]{}()!+@\\]/g, '\\$&');
}

function expandHomePath(p: string, home: string = os.homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

/** Absolute glob patterns a path rule stands for. `root` anchors relative patterns. */
export function pathRulePatterns(pattern: string, root: string): string[] {
  let p = pattern.trim();
  if (!p) return [];
  const out: string[] = [];
  if (p.startsWith('//')) {
    out.push(p.slice(1));
  } else if (p === '~' || p.startsWith('~/')) {
    out.push(escapeGlob(os.homedir()) + p.slice(1));
  } else if (p.startsWith('/')) {
    // Project-root relative by convention, but also honour it as absolute so deny rules are never weaker.
    out.push(path.posix.join(escapeGlob(root), p.slice(1)), p);
  } else {
    p = p.replace(/^\.\//, '');
    if (!p.includes('/')) out.push(`**/${p}`); // a bare name matches anywhere, like .gitignore
    else out.push(path.posix.join(escapeGlob(root), p));
  }
  // A plain directory also covers everything inside it.
  // Judged on the rule's own last segment: escaped characters from the root or home directory are not globs.
  if (/[*?[\]{}]/.test(p.replace(/\/+$/, '').split('/').pop() ?? '')) return out;
  return [...out, ...out.map((o) => o.replace(/\/+$/, '') + '/**')];
}

function matchPathContent(ruleContent: string, absPath: string, root: string): boolean {
  if (ruleContent.trim() === '*' || ruleContent.trim() === '**') return true;
  const patterns = pathRulePatterns(ruleContent, root);
  if (!patterns.length) return false;
  try {
    return picomatch(patterns, { dot: true })(absPath);
  } catch {
    return false;
  }
}

/**
 * Does `rule` match a use of `toolName` with rule content `content`?
 * For path tools, `content` should be an absolute path. For Bash it is a single command
 * (compound commands are split by the permission manager before matching).
 * `root` anchors relative path patterns (defaults to process.cwd()).
 */
export function matchRule(rule: string, toolName: string, content: string | undefined, root: string = process.cwd()): boolean {
  const parsed = parseRule(rule);
  if (!parsed) return false;
  if (!toolNameMatches(parsed.tool, toolName)) return false;
  if (parsed.content === undefined) return true;
  if (content === undefined) return false;
  const family = ruleFamily(parsed.tool === '*' ? toolName : parsed.tool);
  if (family === 'bash') return matchBashContent(parsed.content, content);
  if (family === 'path') return matchPathContent(parsed.content, content, root);
  const rc = parsed.content.trim();
  const value = String(content).trim();
  // Host names are case-insensitive, and URL parsing always lower-cases them.
  if (rc.startsWith('domain:') && value.startsWith('domain:')) return wildcardMatch(rc.toLowerCase(), value.toLowerCase());
  return wildcardMatch(rc, value);
}

// ───────────────────────────── bash compound handling ─────────────────────────────

/** Bodies of $( ... ) and backtick substitutions (outside single quotes), recursively parsed by callers. */
function substitutionBodies(text: string): string[] {
  const out: string[] = [];
  let inSingle = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if ((c === '$' || c === '<' || c === '>') && text[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      for (; j < text.length && depth > 0; j++) {
        if (text[j] === '(') depth++;
        else if (text[j] === ')') depth--;
      }
      out.push(text.slice(i + 2, j - 1));
      i = j - 1;
    } else if (c === '`') {
      const end = text.indexOf('`', i + 1);
      if (end === -1) {
        out.push(text.slice(i + 1));
        break;
      }
      out.push(text.slice(i + 1, end));
      i = end;
    }
  }
  return out;
}

/** Every simple command in a command line, including those inside substitutions (for deny/ask checks). */
function allSimpleCommands(command: string, depth = 0): string[] {
  const parsed = parseCommand(command);
  const out: string[] = [];
  for (const seg of parsed.segments) {
    out.push(seg.text);
    if (seg.hasSubstitution && depth < 5) for (const body of substitutionBodies(seg.text)) out.push(...allSimpleCommands(body, depth + 1));
  }
  // Wrappers such as `env X=1 cmd` or `sudo cmd` are not unwrapped: they must match rules literally.
  return out;
}

function bashMatchesAny(rules: string[], command: string, root: string): boolean {
  const candidates = [command, ...allSimpleCommands(command)];
  return rules.some((r) => candidates.some((c) => matchRule(r, 'Bash', c, root)));
}

/**
 * Where a read-only shell command reads from: 'inside' when every path it names resolves inside the
 * workspace, 'outside' when one may not, 'sensitive' when one is (or may expand to) a credential file.
 * `cd` is followed, and each path is resolved both from the starting directory and from the tracked
 * one, since a `cd` inside a pipeline does not carry over.
 */
export function bashPathScope(command: string, cwd: string, roots: string[], home: string = os.homedir()): 'inside' | 'outside' | 'sensitive' {
  const parsed = parseCommand(command);
  let tracked = cwd;
  let worst: 'inside' | 'outside' | 'sensitive' = 'inside';
  const consider = (abs: string) => {
    const real = realpathLoose(abs);
    if ([abs, real].some((p) => isSensitivePath(p, home))) worst = 'sensitive';
    else if (worst === 'inside' && !HARMLESS_PATHS.has(abs) && ![abs, real].every((p) => insideAny(p, roots))) worst = 'outside';
  };
  const resolveWord = (from: string, w: string) => path.resolve(from, expandHomePath(w, home));
  const segments: CommandSegment[] = [];
  const collect = (text: string, depth: number) => {
    for (const seg of parseCommand(text).segments) {
      segments.push(seg);
      if (seg.hasSubstitution && depth < 5) for (const body of substitutionBodies(seg.text)) collect(body, depth + 1);
    }
  };
  collect(command, 0);
  if (!parsed.balanced) return 'outside';
  for (const seg of segments) {
    const { cmd, paths, dynamic } = segmentPathWords(seg);
    if (dynamic && worst === 'inside') worst = 'outside';
    for (const w of paths) {
      if (HARMLESS_PATHS.has(w)) continue;
      consider(resolveWord(cwd, w));
      if (tracked !== cwd) consider(resolveWord(tracked, w));
    }
    if (cmd === 'cd' || cmd === 'pushd') tracked = resolveWord(tracked, paths[0] ?? '~');
  }
  return worst;
}

function bashAllowed(rules: string[], command: string, root: string, readOnlyScope: (segment: string) => string = () => 'inside'): boolean {
  // A rule that matches the whole command line exactly (no prefix wildcard) allows it as written.
  for (const r of rules) {
    const p = parseRule(r);
    if (!p || !toolNameMatches(p.tool, 'Bash')) continue;
    if (p.content === undefined || p.content.trim() === '*') return true;
    if (!p.content.trim().endsWith(':*') && !p.content.includes('*') && normalizeCommand(p.content) === normalizeCommand(command)) return true;
  }
  const parsed = parseCommand(command);
  if (!parsed.balanced || parsed.segments.length === 0) return false;
  return parsed.segments.every((seg: CommandSegment) => {
    if (isReadOnlySimpleCommand(seg) && readOnlyScope(seg.text) === 'inside') return true;
    // A prefix rule cannot vouch for commands hidden inside substitutions.
    if (seg.hasSubstitution) return false;
    return rules.some((r) => matchRule(r, 'Bash', seg.text, root));
  });
}

// ───────────────────────────── the manager ─────────────────────────────

export interface CrackedPermissionManager extends PermissionManager {
  /** A human-readable reason for the last decision about a tool use (for messages). */
  explain(tool: Tool, input: any, ctx: ToolContext): string;
  /** Directories where file writes may be auto-approved. */
  workspaceRoots(): string[];
}

let activeManager: { mode: PermissionMode } | null = null;

/** Mode of the most recently created permission manager (used by ExitPlanMode). */
export function getActivePermissionMode(): PermissionMode | undefined {
  return activeManager?.mode;
}

function uniq(list: string[]): string[] {
  return [...new Set(list.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()))];
}

function realpathLoose(p: string): string {
  // Resolve symlinks for the longest existing prefix so new files are judged by where they will really land.
  let cur = p;
  const rest: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
  return p;
}

/** Allow rules that name a specific path ("Read(~/notes/**)"), as opposed to a bare name like "Read(*.md)". */
function pathSpecificAllow(allow: string[]): string[] {
  return allow.filter((r) => {
    const c = parseRule(r)?.content?.trim().replace(/^\.\//, '');
    return !!c && c !== '*' && (c.includes('/') || c === '~');
  });
}

function insideAny(abs: string, roots: string[]): boolean {
  return roots.some((root) => {
    const rel = path.relative(root, abs);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

export function createPermissionManager(config: Config): CrackedPermissionManager {
  const session = { allow: [] as string[], deny: [] as string[], ask: [] as string[] };
  let mode: PermissionMode = config.permissionMode ?? config.settings?.permissions?.defaultMode ?? 'default';

  const settingsRules = () => {
    const p = config.settings?.permissions ?? {};
    return {
      allow: Array.isArray(p.allow) ? p.allow : [],
      deny: Array.isArray(p.deny) ? p.deny : [],
      ask: Array.isArray(p.ask) ? p.ask : [],
    };
  };

  const workspaceRoots = (): string[] => {
    const dirs = [config.cwd, ...((config.settings?.permissions?.additionalDirectories ?? []) as string[])];
    const out: string[] = [];
    for (const d of dirs) {
      if (typeof d !== 'string' || !d.trim()) continue;
      const abs = path.resolve(config.cwd, expandHomePath(d.trim()));
      out.push(abs);
      const real = realpathLoose(abs);
      if (real !== abs) out.push(real);
    }
    return uniq(out);
  };

  const safe = <T,>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };

  /** The rule content for a tool use, with paths made absolute. */
  const contentFor = (tool: Tool, input: any, ctx: ToolContext): { content?: string; absPaths?: string[] } => {
    const raw = safe(() => tool.ruleContent?.(input), undefined);
    const isPathTool = READ_PATH_TOOLS.has(tool.name) || EDIT_PATH_TOOLS.has(tool.name);
    if (!isPathTool) return { content: raw };
    const cwd = safe(() => ctx.getCwd(), config.cwd) || config.cwd;
    const base = typeof raw === 'string' && raw.trim() ? raw.trim() : cwd;
    const abs = path.resolve(cwd, expandHomePath(base));
    const real = realpathLoose(abs);
    return { content: abs, absPaths: real !== abs ? [abs, real] : [abs] };
  };

  const matchesAny = (rules: string[], tool: Tool, input: any, ctx: ToolContext): boolean => {
    if (rules.length === 0) return false;
    const { content, absPaths } = contentFor(tool, input, ctx);
    if (tool.name === 'Bash' && typeof content === 'string') {
      // Name-only rules still apply; content rules are checked against every simple command.
      return bashMatchesAny(rules, content, config.cwd);
    }
    if (absPaths) return absPaths.some((p) => rules.some((r) => matchRule(r, tool.name, p, config.cwd)));
    return rules.some((r) => matchRule(r, tool.name, content, config.cwd));
  };

  const allRules = () => {
    const s = settingsRules();
    return { allow: uniq([...s.allow, ...session.allow]), deny: uniq([...s.deny, ...session.deny]), ask: uniq([...s.ask, ...session.ask]) };
  };

  const decide = (tool: Tool, input: any, ctx: ToolContext): { decision: 'allow' | 'deny' | 'ask'; reason: string } => {
    const rules = allRules();
    const name = tool.name;

    if (matchesAny(rules.deny, tool, input, ctx)) return { decision: 'deny', reason: 'A deny rule matches this action.' };
    if (mode === 'bypassPermissions') return { decision: 'allow', reason: 'Permission checks are bypassed.' };

    if (name === 'ExitPlanMode') {
      return mode === 'plan'
        ? { decision: 'ask', reason: 'Leaving plan mode needs the user to approve the plan.' }
        : { decision: 'allow', reason: 'Not in plan mode.' };
    }

    const readOnly = safe(() => !!tool.isReadOnly(input), false);
    const cwdNow = safe(() => ctx.getCwd(), config.cwd) || config.cwd;

    // Credentials: always ask, whatever the allow rules say (deny rules and bypass mode were handled above).
    if (READ_PATH_TOOLS.has(name) || EDIT_PATH_TOOLS.has(name)) {
      const { absPaths } = contentFor(tool, input, ctx);
      if ((absPaths ?? []).some((p) => isSensitivePath(p))) {
        return { decision: 'ask', reason: 'This file may hold credentials (keys, tokens, .env).' };
      }
    }
    if (name === 'Bash') {
      const cmd = safe(() => tool.ruleContent?.(input), undefined);
      if (typeof cmd === 'string' && bashPathScope(cmd, cwdNow, workspaceRoots()) === 'sensitive') {
        return { decision: 'ask', reason: 'The command touches a file that may hold credentials (keys, tokens, .env).' };
      }
    }

    // Reads outside the workspace need approval unless a path-specific allow rule covers them.
    const readOutside = (): boolean => {
      if (!READ_PATH_TOOLS.has(name)) return false;
      const { absPaths } = contentFor(tool, input, ctx);
      const roots = workspaceRoots();
      if (!(absPaths ?? []).some((p) => !insideAny(p, roots))) return false;
      return !absPaths!.every((p) => pathSpecificAllow(rules.allow).some((r) => matchRule(r, name, p, config.cwd)));
    };
    const networkUnapproved = (): boolean => NETWORK_TOOLS.has(name) && !matchesAny(rules.allow, tool, input, ctx);

    if (mode === 'plan') {
      if (!readOnly) return { decision: 'deny', reason: 'Plan mode is active: only read-only tools may run. Finish the plan and call ExitPlanMode.' };
      if (matchesAny(rules.ask, tool, input, ctx)) return { decision: 'ask', reason: 'An ask rule matches this action.' };
      if (readOutside()) return { decision: 'ask', reason: 'The path is outside the working directory and added directories.' };
      if (networkUnapproved()) return { decision: 'ask', reason: 'Fetching a URL sends data off this machine; approve the domain first.' };
      if (name === 'Bash') {
        const cmd = safe(() => tool.ruleContent?.(input), undefined);
        if (typeof cmd === 'string' && !bashAllowed(rules.allow, cmd, config.cwd, (seg) => bashPathScope(seg, cwdNow, workspaceRoots()))) {
          return { decision: 'ask', reason: 'The command reads outside the working directory.' };
        }
      }
      return { decision: 'allow', reason: 'Read-only action in plan mode.' };
    }

    if (matchesAny(rules.ask, tool, input, ctx)) return { decision: 'ask', reason: 'An ask rule matches this action.' };

    if (EDIT_PATH_TOOLS.has(name)) {
      const { absPaths } = contentFor(tool, input, ctx);
      const roots = workspaceRoots();
      const outside = (absPaths ?? []).some((p) => !insideAny(p, roots));
      if (outside) {
        // Only a path-specific allow rule can pre-approve writes outside the workspace.
        // A bare name such as `Edit(*.md)` matches at any depth, so it only vouches for files inside the workspace.
        const specific = pathSpecificAllow(rules.allow);
        if (absPaths!.every((p) => specific.some((r) => matchRule(r, name, p, config.cwd)))) {
          return { decision: 'allow', reason: 'A path rule allows writing outside the workspace.' };
        }
        return { decision: 'ask', reason: 'The file is outside the working directory and added directories.' };
      }
    }

    if (name === 'Bash') {
      const cmd = safe(() => tool.ruleContent?.(input), undefined);
      if (typeof cmd === 'string' && bashAllowed(rules.allow, cmd, config.cwd, (seg) => bashPathScope(seg, cwdNow, workspaceRoots()))) {
        return { decision: 'allow', reason: 'Allowed by rules (or read-only).' };
      }
      if (typeof cmd !== 'string' && matchesAny(rules.allow, tool, input, ctx)) return { decision: 'allow', reason: 'An allow rule matches.' };
    } else if (matchesAny(rules.allow, tool, input, ctx)) {
      return { decision: 'allow', reason: 'An allow rule matches this action.' };
    }

    if (readOutside()) return { decision: 'ask', reason: 'The path is outside the working directory and added directories.' };
    if (NETWORK_TOOLS.has(name)) return { decision: 'ask', reason: 'Fetching a URL sends data off this machine; approve the domain first.' };
    if (readOnly && name === 'Bash') {
      const cmd = safe(() => tool.ruleContent?.(input), undefined);
      if (typeof cmd !== 'string' || bashPathScope(cmd, cwdNow, workspaceRoots()) !== 'inside') {
        return { decision: 'ask', reason: 'The command reads outside the working directory.' };
      }
    }
    if (readOnly) return { decision: 'allow', reason: 'Read-only action.' };
    if (mode === 'acceptEdits' && EDIT_PATH_TOOLS.has(name)) return { decision: 'allow', reason: 'File edits inside the workspace are auto-accepted.' };
    return { decision: 'ask', reason: 'This action needs approval.' };
  };

  const manager: CrackedPermissionManager = {
    get mode() {
      return mode;
    },
    set mode(m: PermissionMode) {
      mode = m;
    },
    setMode(m: PermissionMode) {
      // permissions.disableBypassPermissionsMode: "disable" keeps bypass mode off however it is asked for
      if (m === 'bypassPermissions' && config.settings?.permissions?.disableBypassPermissionsMode === 'disable') m = 'default';
      if (m === 'default' || m === 'acceptEdits' || m === 'plan' || m === 'bypassPermissions') mode = m;
    },
    check(tool, input, ctx) {
      return decide(tool, input, ctx).decision;
    },
    explain(tool, input, ctx) {
      return decide(tool, input, ctx).reason;
    },
    addRule(kind, rule, scope) {
      const r = String(rule ?? '').trim();
      if (!r || !parseRule(r)) return;
      const list = kind === 'deny' ? session.deny : session.allow;
      if (!list.includes(r)) list.push(r);
      if (scope === 'session') return;
      try {
        updateSettingsFile(scope === 'project' ? 'local' : 'user', config.cwd, config.stateDir, (s) => {
          const perms = (s.permissions ??= {});
          const arr = Array.isArray(perms[kind]) ? (perms[kind] as string[]) : [];
          if (!arr.includes(r)) arr.push(r);
          perms[kind] = uniq(arr);
        });
      } catch {
        // Persisting failed (read-only disk, bad JSON...). The rule stays active for this session.
      }
    },
    rules() {
      return allRules();
    },
    workspaceRoots,
  };
  activeManager = manager;
  return manager;
}
