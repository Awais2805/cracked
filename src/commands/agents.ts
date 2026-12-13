/** /agents: list the subagent types and the subagents of this session, or create a new agent file. */
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { findProjectRoot } from '../config/paths.js';
import type { AgentDef, CommandContext, CommandResult, SlashCommand } from '../types.js';

const text = (t: string): CommandResult => ({ type: 'text', text: t });

const USAGE = `Usage:
  /agents                       browse the agent types
  /agents list                  agent types and this session's subagents as text
  /agents create <name> [--user] [--tools "Read, Grep"] [--model <alias>] [--color <color>] [--read-only] <description>`;

/** Split on whitespace, keeping "quoted strings" together. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

function describe(a: AgentDef): string {
  const bits = [a.source + (a.plugin ? ` ${a.plugin}` : '')];
  bits.push(a.model ? `model ${a.model}` : 'model inherit');
  bits.push(a.tools?.length ? `tools ${a.tools.join(', ')}` : 'all tools');
  if (a.disallowedTools?.length) bits.push(`without ${a.disallowedTools.join(', ')}`);
  if (a.readOnly) bits.push('read-only');
  if (a.color) bits.push(a.color);
  return `${a.name} (${bits.join('; ')})\n    ${a.description}`;
}

function listText(ctx: CommandContext): string {
  const lines = ['Agent types:', ...ctx.extensions.agents.map((a) => `  ${describe(a)}`)];
  const subs = ctx.agent.listSubagents?.() ?? [];
  if (subs.length) {
    lines.push('', 'Subagents in this session:');
    for (const s of subs) lines.push(`  ${s.id}  ${s.status.padEnd(11)} ${s.agentType}: ${s.description}${s.background ? ' (background)' : ''}`);
  }
  return lines.join('\n');
}

export interface CreateAgentOptions {
  name: string;
  description: string;
  scope: 'project' | 'user';
  tools?: string;
  model?: string;
  color?: string;
  readOnly?: boolean;
}

/** Write a new agent file. Returns its path; throws when the name is bad or the file exists. */
export function writeAgentFile(dir: string, o: CreateAgentOptions): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(o.name)) throw new Error(`"${o.name}" is not a usable agent name (letters, digits, - and _).`);
  if (!o.description.trim()) throw new Error('A description is required: it tells the model when to use the agent.');
  const file = path.join(dir, `${o.name}.md`);
  if (fs.existsSync(file)) throw new Error(`${file} already exists.`);
  const front: Record<string, unknown> = { name: o.name, description: o.description.trim() };
  if (o.tools) front.tools = o.tools;
  if (o.model) front.model = o.model;
  if (o.color) front.color = o.color;
  if (o.readOnly) front.permissionMode = 'plan';
  const body =
    `You are ${o.name}, a subagent. ${o.description.trim()}\n\n` +
    'Work through the task you are given on your own. When you finish, reply with a short report for the agent that ' +
    'called you: what you did, what you found, and the absolute paths of any files you created or changed.\n';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `---\n${YAML.stringify(front).trimEnd()}\n---\n${body}`);
  return file;
}

async function create(args: string[], ctx: CommandContext): Promise<CommandResult> {
  const o: Partial<CreateAgentOptions> & { words: string[] } = { scope: 'project', words: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--user') o.scope = 'user';
    else if (a === '--project') o.scope = 'project';
    else if (a === '--read-only') o.readOnly = true;
    else if (a === '--tools' || a === '--model' || a === '--color') {
      const v = args[++i];
      if (!v) return text(`${a} needs a value.\n${USAGE}`);
      o[a.slice(2) as 'tools' | 'model' | 'color'] = v;
    } else if (!o.name) o.name = a;
    else o.words.push(a);
  }
  if (!o.name) return text(USAGE);
  const dir =
    o.scope === 'user'
      ? path.join(ctx.config.stateDir, 'agents')
      : path.join(ctx.config.projectRoot ?? findProjectRoot(ctx.config.cwd), '.cracked', 'agents');
  let file: string;
  try {
    file = writeAgentFile(dir, { ...(o as CreateAgentOptions), description: o.words.join(' ') });
  } catch (e) {
    return text((e as Error).message);
  }
  await ctx.extensions.reload();
  return text(`Created ${file}. The agent "${o.name}" is available to Task now; edit the file to refine its prompt.`);
}

export const agentsCommand: SlashCommand = {
  name: 'agents',
  description: 'List subagent types and this session\'s subagents, or create an agent',
  argumentHint: '[list | create <name> <description>]',
  async run(args, ctx) {
    const parts = splitArgs(args.trim());
    const sub = parts[0];
    if (!sub) return { type: 'picker', picker: 'agents' };
    if (sub === 'list') return text(listText(ctx));
    if (sub === 'create' || sub === 'new') return create(parts.slice(1), ctx);
    return text(USAGE);
  },
};

export const subagentsCommand: SlashCommand = {
  name: 'subagents',
  description: "Show this session's subagents (running, finished, background) and their reports",
  argumentHint: '[list]',
  async run(args, ctx) {
    if (args.trim() === 'list') return text(listText(ctx));
    return { type: 'picker', picker: 'subagents' };
  },
};
