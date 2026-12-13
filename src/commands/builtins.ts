import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { costUsd, modelInfo, resolveModel } from '../api/models.js';
import { expandHome } from '../config/paths.js';
import { getPath, isUnsafeKey, parseSettingValue, redactSettings, setPath, settingValueProblem, updateSettingsFile } from '../config/settings.js';
import { estimateTokens, estimateToolTokens } from '../core/tokens.js';
import { addMemoryNote, memoryTargetPath, startupMemoryFiles, type MemoryTarget } from '../prompt/memory.js';
import { memoryFilePath } from '../prompt/system.js';
import { promptText, userPrompts } from '../session/checkpoints.js';
import type { SessionStoreExt } from '../session/store.js';
import type { CommandContext, CommandResult, ContentBlock, Effort, Message, SlashCommand, Usage } from '../types.js';
import { agentsCommand, subagentsCommand } from './agents.js';
import { formatChecks, runDoctor } from './doctor.js';
import { initPrompt, reviewPrompt, securityReviewPrompt } from './prompts.js';
import { runtime } from './runtime.js';

const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const text = (t: string): CommandResult => ({ type: 'text', text: t });

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export function fmtUsd(n: number): string {
  if (n === 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export function bar(fraction: number, width = 30): string {
  const f = Math.min(1, Math.max(0, fraction));
  const full = Math.round(f * width);
  return `[${'#'.repeat(full)}${'.'.repeat(width - full)}]`;
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function fmtDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function modelLabel(id: string, ctx: CommandContext): string {
  const info = ctx.config.models.find((m) => m.id === id);
  return info?.alias ? `${id} (${info.alias})` : id;
}

function fileSize(file: string): number | undefined {
  try {
    return fs.statSync(file).size;
  } catch {
    return undefined;
  }
}

/** Run an editor on a file with the terminal handed over, restoring raw mode afterwards. */
function openInEditor(file: string): string | undefined {
  const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
  const stdin = process.stdin as NodeJS.ReadStream & { isRaw?: boolean };
  const wasRaw = Boolean(stdin.isTTY && stdin.isRaw);
  if (wasRaw) stdin.setRawMode(false);
  try {
    // single-quote the path: JSON.stringify gives double quotes, inside which the shell still expands $(...) and backticks
    const quoted = `'${file.replace(/'/g, `'\\''`)}'`;
    const r = spawnSync(`${editor} ${quoted}`, { stdio: 'inherit', shell: true });
    if (r.error) return `could not start ${editor}: ${r.error.message}`;
    if (r.status !== 0) return `${editor} exited with status ${r.status}`;
    return undefined;
  } finally {
    if (wasRaw) stdin.setRawMode(true);
  }
}

// ───────────────────────────── transcript export ─────────────────────────────

function blockToMarkdown(b: ContentBlock): string {
  switch (b.type) {
    case 'text':
      return b.text;
    case 'thinking':
      return '';
    case 'image':
      return '_[image]_';
    case 'tool_use':
      return `**Tool call: ${b.name}**\n\n\`\`\`json\n${JSON.stringify(b.input, null, 2)}\n\`\`\``;
    case 'tool_result': {
      const body =
        typeof b.content === 'string'
          ? b.content
          : b.content.map((c) => (c.type === 'text' ? c.text : '[image]')).join('\n');
      const clipped = body.length > 4000 ? `${body.slice(0, 4000)}\n... (${body.length - 4000} more characters)` : body;
      return `**Tool result${b.is_error ? ' (error)' : ''}:**\n\n\`\`\`\n${clipped.replace(/```/g, '`​``')}\n\`\`\``;
    }
  }
}

export function transcriptMarkdown(messages: Message[], meta: { sessionId: string; model: string; cwd: string }): string {
  const out = [
    `# cracked session ${meta.sessionId}`,
    '',
    `- Exported: ${new Date().toISOString()}`,
    `- Model: ${meta.model}`,
    `- Directory: ${meta.cwd}`,
    '',
  ];
  for (const m of messages) {
    const blocks = typeof m.content === 'string' ? [m.content] : m.content.map(blockToMarkdown).filter((s) => s.trim());
    if (!blocks.length) continue;
    const onlyResults = typeof m.content !== 'string' && m.content.every((b) => b.type === 'tool_result');
    out.push(`## ${m.role === 'user' ? (onlyResults ? 'Tool output' : 'User') : 'Assistant'}`, '', blocks.join('\n\n'), '');
  }
  return out.join('\n');
}

// ───────────────────────────── the commands ─────────────────────────────

export function builtinCommands(): SlashCommand[] {
  const cmds: SlashCommand[] = [
    {
      name: 'help',
      description: 'Show commands and key bindings',
      run: async () => ({ type: 'picker', picker: 'help' }),
    },
    {
      name: 'clear',
      aliases: ['reset', 'new'],
      description: 'Start a fresh conversation (the current one stays resumable)',
      run: async () => ({ type: 'clear' }),
    },
    {
      name: 'compact',
      description: 'Summarise the conversation to free context',
      argumentHint: '[what to keep]',
      run: async (args, ctx) => {
        if (!ctx.agent.messages.length) return text('Nothing to compact yet.');
        const before = ctx.agent.contextTokens;
        await ctx.agent.compact(ctx.onEvent, args.trim() || undefined, ctx.signal);
        if (ctx.signal.aborted) return text('Compaction cancelled.');
        const after = ctx.agent.contextTokens;
        return text(`Conversation compacted${before ? ` (${fmtTokens(before)} → ${fmtTokens(after)} tokens)` : ''}.`);
      },
    },
    {
      name: 'model',
      description: 'Switch the model',
      argumentHint: '[v1|large|v2|flash|<id>]',
      run: async (args, ctx) => {
        const want = args.trim();
        if (!want) return { type: 'picker', picker: 'model' };
        const id = resolveModel(want);
        const known = ctx.config.models.some((m) => m.id === id);
        ctx.agent.setModel(want);
        ctx.config.model = ctx.agent.model;
        return text(
          `Model set to ${modelLabel(ctx.agent.model, ctx)}.${known ? '' : ' (not a known model id; requests will fail if the provider does not serve it)'}`,
        );
      },
    },
    {
      name: 'effort',
      description: 'Set the reasoning effort',
      argumentHint: `[${EFFORTS.join('|')}]`,
      run: async (args, ctx) => {
        const want = args.trim().toLowerCase();
        if (!want) return { type: 'picker', picker: 'effort' };
        if (!(EFFORTS as readonly string[]).includes(want)) return text(`Unknown effort "${want}". Choose one of: ${EFFORTS.join(', ')}.`);
        ctx.agent.setEffort(want as Effort);
        ctx.config.effort = want as Effort;
        return text(`Effort set to ${want}.`);
      },
    },
    {
      name: 'resume',
      aliases: ['continue'],
      description: 'Resume an earlier conversation',
      argumentHint: '[session id]',
      run: async (args, ctx) => {
        const q = args.trim();
        if (!q) return { type: 'picker', picker: 'resume' };
        const all = ctx.sessions.list();
        const exact = all.find((s) => s.id === q);
        const matches = exact ? [exact] : all.filter((s) => s.id.startsWith(q));
        if (!matches.length) return text(`No session matches "${q}".`);
        if (matches.length > 1) return text(`"${q}" matches ${matches.length} sessions; give more of the id.`);
        const s = matches[0]!;
        ctx.resumeSession(s.id);
        return text(`Resumed ${s.id.slice(0, 8)}: ${s.title || '(untitled)'} (${s.messageCount} messages).`);
      },
    },
    {
      name: 'cost',
      description: 'Show token usage and cost for this session',
      run: async (_args, ctx) => {
        const u = ctx.agent.totalUsage;
        // price each model's tokens at its own rates (subagents and compaction may use other models)
        const byModel = Object.entries(ctx.agent.usageByModel ?? {});
        const priced: Array<[string, Usage]> = byModel.length ? byModel : [[ctx.agent.model, u]];
        const part = (pick: (x: Usage) => Usage) => priced.reduce((sum, [m, x]) => sum + costUsd(m, pick(x)), 0);
        const rows: Array<[string, number, number]> = [
          ['Input', u.input_tokens, part((x) => ({ input_tokens: x.input_tokens, output_tokens: 0 }))],
          ['Output', u.output_tokens, part((x) => ({ input_tokens: 0, output_tokens: x.output_tokens }))],
          ['Cache read', u.cache_read_input_tokens ?? 0, part((x) => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: x.cache_read_input_tokens ?? 0 }))],
          ['Cache write', u.cache_creation_input_tokens ?? 0, part((x) => ({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: x.cache_creation_input_tokens ?? 0 }))],
        ];
        const lines = rows.map(([k, n, c]) => `${k.padEnd(12)} ${fmtTokens(n).padStart(8)} tokens   ${fmtUsd(c).padStart(9)}`);
        if (priced.length > 1) {
          lines.push('By model:');
          for (const [m, x] of priced) lines.push(`  ${m}  ${fmtTokens(x.input_tokens + x.output_tokens + (x.cache_read_input_tokens ?? 0) + (x.cache_creation_input_tokens ?? 0))} tokens  ${fmtUsd(costUsd(m, x))}`);
        }
        return text(
          [
            'Session usage',
            ...lines,
            `${'Total'.padEnd(12)} ${fmtUsd(ctx.agent.totalCostUsd).padStart(25)}`,
            `Session time ${fmtDuration(Date.now() - runtime.startedAt)}`,
          ].join('\n'),
        );
      },
    },
    {
      name: 'status',
      description: 'Show version, model, API and environment status',
      run: async (_args, ctx) => {
        const c = ctx.config;
        const sources = c.settingsSources ?? [];
        const mcp = ctx.mcp?.status() ?? [];
        const ext = ctx.extensions;
        const lines = [
          `cracked ${c.version}`,
          `Session:          ${ctx.agent.sessionId}`,
          `Model:            ${modelLabel(ctx.agent.model, ctx)}, effort ${ctx.agent.effort}`,
          `Working dir:      ${c.cwd}`,
          ...(c.projectRoot && c.projectRoot !== c.cwd ? [`Project root:     ${c.projectRoot}`] : []),
          `API:              ${hostOf(c.apiUrl)} (key ${c.apiKey ? 'configured' : 'MISSING'})`,
          `Permission mode:  ${ctx.permissions.mode}`,
          `Output style:     ${c.settings.outputStyle ?? 'default'}`,
          `Settings files:   ${sources.length ? '' : '(none)'}`,
          ...sources.map((s) => `  ${s.scope.padEnd(8)} ${s.path}${s.error ? `  [error: ${s.error}]` : ''}`),
          `MCP servers:      ${mcp.length ? '' : '(none)'}`,
          ...mcp.map((s) => `  ${s.name}: ${s.status}${s.status === 'connected' ? ` (${s.toolCount} tools)` : ''}${s.error ? ` - ${s.error}` : ''}`),
          `Extensions:       ${ext.skills.length} skills, ${ext.agents.length} agents, ${ext.plugins.filter((p) => p.enabled).length}/${ext.plugins.length} plugins enabled, ${ctx.commands.length} commands`,
        ];
        if (ext.warnings?.length) lines.push(`Load warnings:    ${ext.warnings.length} (run /doctor for details)`);
        return text(lines.join('\n'));
      },
    },
    {
      name: 'config',
      description: 'Show the merged settings, or get/set/unset a user setting',
      argumentHint: '[get <key> | set <key> <value> | unset <key>]',
      run: async (args, ctx) => {
        const m = /^(\S+)?\s*(\S+)?\s*([\s\S]*)$/.exec(args.trim())!;
        const [sub, key] = [m[1], m[2]];
        // The value is the rest of the line verbatim, so whitespace inside it survives.
        const rest = m[3] ? [m[3]] : [];
        if (!sub || sub === 'list' || sub === 'show') {
          return text(
            `Merged settings (secrets redacted):\n${JSON.stringify(redactSettings(ctx.config.settings), null, 2)}\n\nChange one with /config set <key> <value> (written to ${path.join(ctx.config.stateDir, 'settings.json')}).`,
          );
        }
        if (sub === 'get') {
          if (!key) return text('Usage: /config get <key>');
          const v = getPath(redactSettings(ctx.config.settings), key);
          return text(v === undefined ? `${key} is not set.` : `${key} = ${JSON.stringify(v, null, 2)}`);
        }
        if (sub === 'set' || sub === 'unset') {
          if (!key || (sub === 'set' && !rest.length)) return text(`Usage: /config ${sub} <key>${sub === 'set' ? ' <value>' : ''}`);
          if (key.split('.').some(isUnsafeKey)) return text(`Invalid settings key "${key}".`);
          const value = sub === 'set' ? parseSettingValue(rest.join(' ')) : undefined;
          const problem = sub === 'set' ? settingValueProblem(key, value) : undefined;
          if (problem) return text(`Not saved: ${problem}.`);
          try {
            updateSettingsFile('user', ctx.config.cwd, ctx.config.stateDir, (s) => setPath(s, key, value));
          } catch (err: any) {
            return text(`Could not update settings: ${err?.message ?? err}`);
          }
          setPath(ctx.config.settings, key, value);
          const notes: string[] = [];
          if (key === 'model' && typeof value === 'string') {
            ctx.agent.setModel(value);
            ctx.config.model = ctx.agent.model;
          } else if (key === 'effort' && typeof value === 'string' && (EFFORTS as readonly string[]).includes(value)) {
            ctx.agent.setEffort(value as Effort);
            ctx.config.effort = value as Effort;
          } else if (key === 'outputStyle' || key.startsWith('permissions.additionalDirectories')) {
            await ctx.reloadSystemPrompt();
          } else if (key === 'permissions.defaultMode' && typeof value === 'string') {
            notes.push('the new default mode applies to the next session; use /permissions or Shift+Tab to change it now');
          }
          return text(`${sub === 'set' ? `Set ${key} = ${JSON.stringify(value)}` : `Removed ${key}`} in user settings.${notes.length ? ` Note: ${notes.join('; ')}.` : ''}`);
        }
        return text('Usage: /config [list | get <key> | set <key> <value> | unset <key>]');
      },
    },
    {
      name: 'permissions',
      aliases: ['allowed-tools'],
      description: 'View and edit permission rules',
      run: async () => ({ type: 'picker', picker: 'permissions' }),
    },
    agentsCommand,
    subagentsCommand,
    { name: 'skills', description: 'List available skills', run: async () => ({ type: 'picker', picker: 'skills' }) },
    { name: 'plugins', description: 'List and toggle plugins', run: async () => ({ type: 'picker', picker: 'plugins' }) },
    {
      name: 'mcp',
      description: 'Show MCP servers, or reconnect one',
      argumentHint: '[reconnect <name>]',
      run: async (args, ctx) => {
        const [sub, name] = args.trim().split(/\s+/).filter(Boolean);
        if (sub === 'reconnect') {
          if (!ctx.mcp) return text('MCP is not running in this session.');
          if (!name) return text('Usage: /mcp reconnect <name>');
          if (!ctx.mcp.status().some((s) => s.name === name)) return text(`No MCP server named "${name}".`);
          try {
            await ctx.mcp.reconnect(name);
          } catch (err: any) {
            return text(`Reconnecting ${name} failed: ${err?.message ?? err}`);
          }
          const s = ctx.mcp.status().find((x) => x.name === name);
          return text(`${name}: ${s?.status ?? 'unknown'}${s?.error ? ` - ${s.error}` : ''}${s?.status === 'connected' ? ` (${s.toolCount} tools)` : ''}`);
        }
        if (sub) return text('Usage: /mcp [reconnect <name>]');
        return { type: 'picker', picker: 'mcp' };
      },
    },
    { name: 'hooks', description: 'Show configured hooks', run: async () => ({ type: 'picker', picker: 'hooks' }) },
    {
      name: 'memory',
      description: 'Show the instruction and memory files in use; edit or add to one',
      argumentHint: '[edit [project|local|user|auto] | add [project|local|user|auto] <note>]',
      run: async (args, ctx) => {
        const autoFile = memoryFilePath(ctx.config);
        const m = /^(\S+)?\s*([\s\S]*)$/.exec(args.trim())!;
        const sub = m[1];
        let rest = (m[2] ?? '').trim();
        const takeTarget = (fallback: MemoryTarget): MemoryTarget => {
          const t = /^(project|local|user|auto)\b\s*/.exec(rest);
          if (!t) return fallback;
          rest = rest.slice(t[0].length);
          return t[1] as MemoryTarget;
        };
        if (sub === 'edit') {
          const target = takeTarget('auto');
          if (rest) return text('Usage: /memory edit [project|local|user|auto]');
          const file = memoryTargetPath(ctx.config, target, autoFile);
          const personal = target !== 'project';
          fs.mkdirSync(path.dirname(file), { recursive: true, ...(target === 'user' || target === 'auto' ? { mode: 0o700 } : {}) });
          if (!fs.existsSync(file)) fs.writeFileSync(file, target === 'auto' ? '# Memory\n\n' : '', personal ? { mode: 0o600 } : undefined);
          const err = openInEditor(file);
          await ctx.reloadSystemPrompt();
          return text(err ? `Editor problem: ${err}` : `Saved ${file}; the system prompt has been reloaded.`);
        }
        if (sub === 'add') {
          const target = takeTarget('project');
          if (!rest) return text('Usage: /memory add [project|local|user|auto] <note>');
          let file: string;
          try {
            file = addMemoryNote(ctx.config, rest, target, autoFile);
          } catch (err: any) {
            return text(`Could not save the note: ${err?.message ?? err}`);
          }
          await ctx.reloadSystemPrompt();
          return text(`Added to ${file}.`);
        }
        if (sub) return text('Usage: /memory [edit [project|local|user|auto] | add [project|local|user|auto] <note>]');
        const rows: Array<[string, string]> = [];
        const base = fileSize(ctx.config.systemPromptFile);
        rows.push(['base prompt', `${ctx.config.systemPromptFile}${base !== undefined ? ` (${fmtBytes(base)})` : ' (missing)'}`]);
        const files = startupMemoryFiles(ctx.config);
        for (const f of files) {
          rows.push([f.kind, `${f.path} (${fmtBytes(Buffer.byteLength(f.content))})${f.importedFrom ? ` <- @import in ${f.importedFrom}` : ''}`]);
        }
        if (!files.some((f) => f.kind === 'user')) rows.push(['user', `${memoryTargetPath(ctx.config, 'user', autoFile)} (not created yet)`]);
        const ms = fileSize(autoFile);
        rows.push(['auto', `${autoFile}${ms !== undefined ? ` (${fmtBytes(ms)})` : ' (not created yet)'}`]);
        return text(
          [
            'Files loaded into the system prompt:',
            ...rows.map(([k, v]) => `  ${k.padEnd(12)} ${v}`),
            '',
            'CRACKED.md files in subdirectories are loaded when a file there is read.',
            `Edit one with /memory edit [project|local|user|auto] (opens $VISUAL/$EDITOR, now ${process.env.VISUAL || process.env.EDITOR || 'unset'}), or add a line with /memory add [target] <note>.`,
          ].join('\n'),
        );
      },
    },
    {
      name: 'init',
      description: 'Analyse the repository and write or update CRACKED.md',
      run: async (_args, ctx) => {
        const root = ctx.config.projectRoot ?? ctx.config.cwd;
        const existing = fs.existsSync(path.join(root, 'CRACKED.md'));
        return { type: 'prompt', text: initPrompt(existing, root), label: '/init' };
      },
    },
    {
      name: 'review',
      description: 'Review pending changes, a branch diff, or a pull request',
      argumentHint: '[pr number | base branch]',
      run: async (args, ctx) => {
        // an option-like target would reach `git diff` as an option (e.g. --output=<file> writes a file)
        if (args.trim().startsWith('-')) return text('Usage: /review [pr number | base branch]');
        return { type: 'prompt', text: reviewPrompt(ctx.config.cwd, args), label: `/review${args.trim() ? ' ' + args.trim() : ''}` };
      },
    },
    {
      name: 'security-review',
      description: 'Check the pending changes for security vulnerabilities',
      run: async (_args, ctx) => ({ type: 'prompt', text: securityReviewPrompt(ctx.config.cwd), label: '/security-review' }),
    },
    {
      name: 'output-style',
      description: 'Choose how replies are written',
      argumentHint: '[style name]',
      run: async (args, ctx) => {
        const styles = ctx.extensions.outputStyles;
        const current = ctx.config.settings.outputStyle ?? 'default';
        const want = args.trim();
        if (!want) {
          return text(
            [
              'Output styles (set one with /output-style <name>):',
              ...styles.map((s) => `${s.name === current ? '*' : ' '} ${s.name.padEnd(16)} ${s.description}${s.source !== 'builtin' ? ` [${s.source}]` : ''}`),
            ].join('\n'),
          );
        }
        const style = styles.find((s) => s.name === want) ?? styles.find((s) => s.name.toLowerCase() === want.toLowerCase());
        if (!style) return text(`Unknown output style "${want}". Available: ${styles.map((s) => s.name).join(', ')}.`);
        try {
          updateSettingsFile('user', ctx.config.cwd, ctx.config.stateDir, (s) => {
            s.outputStyle = style.name;
          });
        } catch (err: any) {
          return text(`Could not save the setting: ${err?.message ?? err}`);
        }
        ctx.config.settings.outputStyle = style.name;
        await ctx.reloadSystemPrompt();
        return text(`Output style set to ${style.name}.`);
      },
    },
    {
      name: 'todos',
      description: 'Show the current todo list',
      run: async (_args, ctx) => {
        const todos = ctx.agent.todos;
        if (!todos.length) return text('No todos yet.');
        const mark = (s: string) => (s === 'completed' ? '[x]' : s === 'in_progress' ? '[>]' : '[ ]');
        return text(todos.map((t) => `${mark(t.status)} ${t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}`).join('\n'));
      },
    },
    {
      name: 'context',
      description: 'Show how the context window is being used',
      run: async (_args, ctx) => {
        const sys = estimateTokens(runtime.getSystemPrompt?.() ?? '');
        const tools = runtime.getTools?.() ?? [];
        const toolTok = estimateToolTokens(tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })));
        const msgTok = estimateTokens(ctx.agent.messages);
        const window = ctx.agent.contextWindow || modelInfo(ctx.agent.model).contextWindow;
        const estimated = sys + toolTok + msgTok;
        const measured = ctx.agent.contextTokens;
        const used = Math.max(measured, estimated);
        const pct = window ? used / window : 0;
        const row = (k: string, n: number) => `  ${k.padEnd(15)} ${fmtTokens(n).padStart(8)}  ${((n / (window || 1)) * 100).toFixed(1).padStart(5)}%`;
        const autoPct = ctx.config.settings.autoCompact === false ? undefined : (ctx.config.settings.autoCompactPct ?? 80);
        return text(
          [
            `Context: ${fmtTokens(used)} / ${fmtTokens(window)} tokens (${(pct * 100).toFixed(1)}%)`,
            `${bar(pct, 40)}`,
            row('System prompt', sys),
            row(`Tools (${tools.length})`, toolTok),
            row(`Messages (${ctx.agent.messages.length})`, msgTok),
            row('Free', Math.max(0, window - used)),
            measured ? `  (last measured prompt size: ${fmtTokens(measured)}; other figures are estimates)` : '  (figures are estimates until the first reply)',
            autoPct !== undefined ? `Auto-compact at ${autoPct}% of the window.` : 'Auto-compact is off.',
          ].join('\n'),
        );
      },
    },
    {
      name: 'export',
      description: 'Save the conversation as a markdown file',
      argumentHint: '[file]',
      run: async (args, ctx) => {
        const stamp = new Date().toISOString().replace(/:/g, '-').replace(/\..+$/, '');
        const target = args.trim() ? path.resolve(ctx.config.cwd, expandHome(args.trim())) : path.join(ctx.config.cwd, `cracked-session-${stamp}.md`);
        const md = transcriptMarkdown(ctx.agent.messages, { sessionId: ctx.agent.sessionId, model: ctx.agent.model, cwd: ctx.config.cwd });
        try {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, md);
        } catch (err: any) {
          return text(`Export failed: ${err?.message ?? err}`);
        }
        return text(`Conversation exported to ${target} (${ctx.agent.messages.length} messages).`);
      },
    },
    {
      name: 'rename',
      description: 'Name the current conversation (shown in /resume)',
      argumentHint: '<title>',
      run: async (args, ctx) => {
        const title = args.trim();
        const store = ctx.sessions as Partial<SessionStoreExt>;
        if (!title) {
          const cur = store.meta?.(ctx.agent.sessionId)?.title;
          return text(cur ? `This conversation is "${cur}". Rename it with /rename <title>.` : 'Usage: /rename <title>');
        }
        if (typeof store.rename !== 'function') return text('Renaming is not supported by this session store.');
        try {
          store.rename(ctx.agent.sessionId, title);
        } catch (err: any) {
          return text(`Could not rename: ${err?.message ?? err}`);
        }
        return text(`Conversation renamed to "${store.meta?.(ctx.agent.sessionId)?.title ?? title}".`);
      },
    },
    {
      name: 'fork',
      aliases: ['branch'],
      description: 'Copy this conversation into a new session and continue there (the original stays as it is)',
      argumentHint: '[title]',
      run: async (args, ctx) => {
        const store = ctx.sessions as Partial<SessionStoreExt>;
        if (typeof store.fork !== 'function') return text('Forking is not supported by this session store.');
        if (!ctx.agent.messages.length) return text('Nothing to fork yet.');
        const from = ctx.agent.sessionId;
        let copy: string;
        try {
          ctx.sessions.save(from, ctx.agent.messages, { cwd: ctx.config.cwd, model: ctx.agent.model, todos: ctx.agent.todos });
          copy = store.fork(from, ctx.config.cwd);
          if (args.trim()) store.rename?.(copy, args.trim());
          runtime.getCheckpoints?.()?.copyTo(copy);
        } catch (err: any) {
          return text(`Could not fork: ${err?.message ?? err}`);
        }
        ctx.resumeSession(copy);
        return text(`Forked ${from.slice(0, 8)} into ${copy.slice(0, 8)}; you are now in the copy. Return to the original with /resume ${from.slice(0, 8)}.`);
      },
    },
    {
      name: 'rewind',
      aliases: ['checkpoint'],
      description: 'Go back to an earlier prompt: restore the files changed since, the conversation, or both',
      argumentHint: '[n] [both|code|conversation]',
      run: async (args, ctx) => {
        const prompts = userPrompts(ctx.agent.messages);
        const cps = runtime.getCheckpoints?.();
        const [nRaw, modeRaw] = args.trim().split(/\s+/).filter(Boolean);
        if (!nRaw) {
          if (!prompts.length) return text('Nothing to rewind to yet.');
          const lines = prompts.map((p, i) => {
            const changed = cps?.changedSince(p.index, prompts).length ?? 0;
            const t = p.text.length > 70 ? p.text.slice(0, 69) + '…' : p.text;
            return `${String(i + 1).padStart(3)}. ${t}${changed ? `  (${changed} file${changed === 1 ? '' : 's'} changed since)` : ''}`;
          });
          return text(
            [
              'Prompts in this conversation:',
              ...lines,
              '',
              'Rewind with /rewind <n> [both|code|conversation]. "code" restores the files changed by Write, Edit, MultiEdit and',
              'NotebookEdit since that prompt; "conversation" removes that prompt and everything after it; "both" is the default.',
              'Changes made through Bash are not tracked.',
            ].join('\n'),
          );
        }
        const n = Number(nRaw);
        if (!Number.isInteger(n) || n < 1 || n > prompts.length) return text(`Choose a prompt between 1 and ${prompts.length}; /rewind lists them.`);
        const mode = (modeRaw ?? 'both').toLowerCase();
        if (!['both', 'code', 'conversation', 'chat'].includes(mode)) return text('Usage: /rewind <n> [both|code|conversation]');
        const target = prompts[n - 1]!;
        const out: string[] = [];
        if (mode === 'both' || mode === 'code') {
          if (!cps) {
            out.push('File checkpoints are not available in this session.');
          } else {
            const r = cps.rewindFiles(target.index, prompts);
            const total = r.restored.length + r.deleted.length;
            out.push(total || r.failed.length ? `Restored ${total} file${total === 1 ? '' : 's'}.` : 'No files were changed by file tools since that prompt.');
            for (const f of r.restored) out.push(`  restored ${f}`);
            for (const f of r.deleted) out.push(`  deleted  ${f} (it did not exist before)`);
            for (const f of r.failed) out.push(`  could not restore ${f}`);
          }
        }
        if (mode === 'both' || mode === 'conversation' || mode === 'chat') {
          const id = ctx.agent.sessionId;
          try {
            ctx.sessions.save(id, ctx.agent.messages.slice(0, target.index), { cwd: ctx.config.cwd, model: ctx.agent.model, todos: ctx.agent.todos });
          } catch (err: any) {
            return text([...out, `Could not rewind the conversation: ${err?.message ?? err}`].join('\n'));
          }
          cps?.dropFrom(target.index);
          // the removed prompt, as typed (userPrompts collapses whitespace), goes back in the input
          const typed = ctx.agent.messages[target.index];
          ctx.resumeSession(id);
          ctx.setInput?.(typed ? promptText(typed) : target.text);
          out.push(`Conversation rewound to before prompt ${n}. That prompt was:`, '', target.text);
        }
        return text(out.join('\n'));
      },
    },
    {
      name: 'doctor',
      description: 'Check the installation, API access and configuration',
      run: async (_args, ctx) => text(formatChecks(await runDoctor(ctx.config, ctx.extensions, ctx.mcp))),
    },
    { name: 'version', description: 'Show the cracked version', run: async (_args, ctx) => text(`cracked ${ctx.config.version}`) },
    { name: 'exit', aliases: ['quit'], description: 'Exit cracked', run: async () => ({ type: 'exit' }) },
    {
      name: 'add-dir',
      description: 'Allow tools to work in another directory for this session',
      argumentHint: '<path>',
      run: async (args, ctx) => {
        const raw = args.trim();
        if (!raw) return text('Usage: /add-dir <path>');
        const dir = path.resolve(ctx.config.cwd, expandHome(raw));
        let st: fs.Stats;
        try {
          st = fs.statSync(dir);
        } catch {
          return text(`${dir} does not exist.`);
        }
        if (!st.isDirectory()) return text(`${dir} is not a directory.`);
        const perms = (ctx.config.settings.permissions ??= {});
        const list = (perms.additionalDirectories ??= []);
        if (list.includes(dir)) return text(`${dir} is already a working directory.`);
        list.push(dir);
        await ctx.reloadSystemPrompt();
        return text(`Added ${dir} as a working directory for this session.`);
      },
    },
    {
      name: 'bashes',
      description: 'List background shells (kill <id> stops one)',
      argumentHint: '[kill <id>]',
      run: async (args) => {
        const [sub, id] = args.trim().split(/\s+/).filter(Boolean);
        if (!runtime.listBackgroundShells) return text('Background shells are not available in this build.');
        if (sub === 'kill') {
          if (!id) return text('Usage: /bashes kill <id>');
          if (!runtime.killBackgroundShell) return text('Stopping shells is not supported here; ask the model to use KillShell.');
          return text(runtime.killBackgroundShell(id) ? `Stopped ${id}.` : `No running shell ${id}.`);
        }
        const shells = runtime.listBackgroundShells();
        if (!shells.length) return text('No background shells.');
        return text(
          shells
            .map((s) => {
              const age = fmtDuration((s.endedAt ?? Date.now()) - s.startedAt);
              const exit = s.status !== 'running' && s.exitCode !== undefined && s.exitCode !== null ? ` exit ${s.exitCode}` : '';
              return `${s.id.padEnd(10)} ${s.status.padEnd(9)}${exit} ${age.padStart(7)}  ${s.description ? `${s.description}: ` : ''}${s.command}`;
            })
            .join('\n'),
        );
      },
    },
  ];
  return cmds;
}
