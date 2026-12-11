import type { CommandDef, ExtensionRegistry, SlashCommand } from '../types.js';
import { builtinCommands } from './builtins.js';

export { builtinCommands, transcriptMarkdown, fmtTokens, fmtUsd, bar } from './builtins.js';
export { runDoctor, formatChecks } from './doctor.js';
export { runtime, setRuntime } from './runtime.js';
export { initPrompt, reviewPrompt, securityReviewPrompt } from './prompts.js';

/** Wrap a markdown command definition as a slash command that submits its rendered prompt. */
export function commandFromDef(def: CommandDef): SlashCommand {
  const where = def.plugin ? `plugin ${def.plugin}` : def.source;
  return {
    name: def.name,
    description: `${def.description || '(custom command)'} (${where})`,
    ...(def.argumentHint ? { argumentHint: def.argumentHint } : {}),
    async run(args, ctx) {
      const rendered = await def.render(args, ctx.config.cwd);
      return { type: 'prompt', text: rendered, label: `/${def.name}${args.trim() ? ' ' + args.trim() : ''}` };
    },
  };
}

/** Builtins first, then custom markdown commands. A custom command never shadows a builtin name or alias. */
export function allCommands(ext: ExtensionRegistry): SlashCommand[] {
  const builtins = builtinCommands();
  const taken = new Set<string>();
  for (const c of builtins) {
    taken.add(c.name);
    for (const a of c.aliases ?? []) taken.add(a);
  }
  const out = [...builtins];
  for (const def of ext.commands) {
    if (taken.has(def.name)) {
      if (ext.warnings && !ext.warnings.some((w) => w.includes(def.path))) ext.warnings.push(`${def.path}: /${def.name} is a builtin command name, custom version ignored`);
      continue;
    }
    taken.add(def.name);
    out.push(commandFromDef(def));
  }
  return out;
}

/** Find a command by name or alias (without the leading slash). */
export function findCommand(commands: SlashCommand[], name: string): SlashCommand | undefined {
  const n = name.replace(/^\//, '');
  return commands.find((c) => c.name === n) ?? commands.find((c) => c.aliases?.includes(n));
}

/** Split "/name args..." into its parts; undefined if the input is not a slash command. */
export function parseSlash(input: string): { name: string; args: string } | undefined {
  const m = /^\/([A-Za-z0-9][\w.:-]*)(?:\s+([\s\S]*))?$/.exec(input.trim());
  if (!m) return undefined;
  return { name: m[1]!, args: m[2] ?? '' };
}
