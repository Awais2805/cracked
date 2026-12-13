import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { costUsd, modelInfo, resolveModel } from '../api/models.js';
import { expandHome } from '../config/paths.js';
import { getPath, isUnsafeKey, parseSettingValue, redactSettings, setPath, settingValueProblem, updateSettingsFile } from '../config/settings.js';
import { estimateTokens, estimateToolTokens } from '../core/tokens.js';
import { memoryFilePath, projectInstructionFiles } from '../prompt/system.js';
import type { CommandContext, CommandResult, ContentBlock, Effort, Message, SlashCommand } from '../types.js';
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
        const rows: Array<[string, number, number]> = [
          ['Input', u.input_tokens, costUsd(ctx.agent.model, { input_tokens: u.input_tokens, output_tokens: 0 })],
          ['Output', u.output_tokens, costUsd(ctx.agent.model, { input_tokens: 0, output_tokens: u.output_tokens })],
          ['Cache read', u.cache_read_input_tokens ?? 0, costUsd(ctx.agent.model, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: u.cache_read_input_tokens ?? 0 })],
          ['Cache write', u.cache_creation_input_tokens ?? 0, costUsd(ctx.agent.model, { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0 })],
        ];
        const lines = rows.map(([k, n, c]) => `${k.padEnd(12)} ${fmtTokens(n).padStart(8)} tokens   ${fmtUsd(c).padStart(9)} (at ${ctx.agent.model} rates)`);
        return text(
          [
            'Session usage',
            ...lines,
            `${'Total'.padEnd(12)} ${fmtUsd(ctx.agent.totalCostUsd).padStart(25)} (recorded per request)`,
            `Session time ${fmtDuration(Date.now() - runtime.startedAt)}`,
          ].join('\n'),
        );
      },
    },
    {
      name: 'status',
      description: 'Show version, model, account and environment status',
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
    { name: 'agents', description: 'List subagent types', run: async () => ({ type: 'picker', picker: 'agents' }) },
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
      description: 'Show the instruction and memory files in use (edit opens the memory file)',
      argumentHint: '[edit]',
      run: async (args, ctx) => {
        const memFile = memoryFilePath(ctx.config);
        if (args.trim() === 'edit') {
          fs.mkdirSync(path.dirname(memFile), { recursive: true });
          if (!fs.existsSync(memFile)) fs.writeFileSync(memFile, '# Memory\n\n');
          const err = openInEditor(memFile);
          await ctx.reloadSystemPrompt();
          return text(err ? `Editor problem: ${err}` : `Saved ${memFile}; the system prompt has been reloaded.`);
        }
        const rows: Array<[string, string]> = [];
        const base = fileSize(ctx.config.systemPromptFile);
        rows.push(['base prompt', `${ctx.config.systemPromptFile}${base !== undefined ? ` (${fmtBytes(base)})` : ' (missing)'}`]);
        for (const f of projectInstructionFiles(ctx.config)) rows.push(['project', `${f.path} (${fmtBytes(Buffer.byteLength(f.content))})`]);
        const ms = fileSize(memFile);
        rows.push(['memory', `${memFile}${ms !== undefined ? ` (${fmtBytes(ms)})` : ' (not created yet)'}`]);
        return text(
          [
            'Files loaded into the system prompt:',
            ...rows.map(([k, v]) => `  ${k.padEnd(12)} ${v}`),
            '',
            `Edit them with your editor ($EDITOR is ${process.env.VISUAL || process.env.EDITOR || 'unset'}), or run /memory edit to open the memory file now.`,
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
        return { type: 'prompt', text: initPrompt(existing), label: '/init' };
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
