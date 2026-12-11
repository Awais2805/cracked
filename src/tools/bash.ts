import * as fs from 'node:fs';
import type { PermissionRequest, Tool, ToolContext, ToolResult } from '../types.js';
import { isReadOnlyCommand, suggestBashRule } from './bashParse.js';
import {
  HeadTailBuffer,
  makeCwdFile,
  readAndRemove,
  shellEnv,
  spawnBash,
  startBackgroundShell,
  terminateGroup,
  wrapWithCwdCapture,
} from './shells.js';
import { errorResult, noteContext, oneLine, statOrNull, stripAnsi, throttle } from './util.js';

export const BASH_DEFAULT_TIMEOUT_MS = 120_000;
export const BASH_MAX_TIMEOUT_MS = 600_000;
export const BASH_MAX_OUTPUT = 30_000;

export interface BashInput {
  command: string;
  timeout?: number;
  description?: string;
  run_in_background?: boolean;
}

const DESCRIPTION = `Run a shell command with bash and return its combined stdout and stderr plus the exit code.

How it behaves:
- Each call runs in a fresh bash process, but the working directory carries over: if a command ends in another directory (for example after \`cd\`), later calls start there. Environment variables, aliases and shell functions do NOT carry over between calls.
- Default timeout is 120000 ms (2 minutes); pass "timeout" in milliseconds to change it, up to 600000 ms (10 minutes). On timeout the whole process group is killed.
- Output longer than 30000 characters is shortened: the beginning and the end are kept and the middle is dropped. Pipe through head/tail or write to a file if you need a specific part of very long output.
- stdin is closed, so commands that wait for input will fail or hang until the timeout. Use non-interactive flags (e.g. \`-y\`, \`--yes\`, \`--no-edit\`, \`CI=1\`), and never launch editors, pagers or REPLs.

When to use something else:
- Searching file contents: use Grep, not \`grep\`/\`rg\` here. Finding files by name: use Glob, not \`find\`/\`ls -R\`. Reading files: use Read, not \`cat\`/\`head\`/\`tail\`. Changing files: use Edit/Write, not \`sed -i\`, \`echo >\` or heredocs. The dedicated tools are faster, show better output and respect permissions.
- Reserve Bash for real shell work: builds, tests, package managers, git, running programs, inspecting processes.

Writing commands:
- Quote any path containing spaces or special characters with double quotes, e.g. \`cd "/tmp/my project"\`.
- Prefer absolute paths or the persistent working directory over repeated \`cd\`.
- Chain dependent steps with \`&&\` so a failure stops the chain; use \`;\` only when later steps should run regardless. Independent commands can be issued as separate parallel calls.
- Give a short "description" (5-10 words) of what the command does, in active voice.

Long-running processes:
- Set "run_in_background": true for dev servers, watchers or anything that does not finish on its own. The call returns immediately with a shell id. Read new output with BashOutput(bash_id) and stop it with KillShell(shell_id). Do not append \`&\` yourself, and do not poll with \`sleep\` loops.

Git safety:
- Only create commits when the user asks you to. Never push unless asked, and never force-push (\`--force\`, \`-f\`, \`--force-with-lease\`) to shared branches such as main or master; warn the user if they request it.
- Never change git config, never skip hooks (\`--no-verify\`, \`--no-gpg-sign\`) unless the user explicitly asks, and avoid destructive commands (\`reset --hard\`, \`clean -fd\`, \`checkout -- .\`, \`branch -D\`) unless the user clearly wants them.
- Never use interactive flags such as \`git rebase -i\` or \`git add -i\`.
- Before committing, review \`git status\` and \`git diff\`, stage specific files rather than everything, do not commit secrets (.env files, keys, credentials), and write a concise message that explains why the change was made. Pass multi-line messages with a heredoc, e.g. \`git commit -m "$(cat <<'EOF'\\n...\\nEOF\\n)"\`.
- If a pre-commit hook changes or rejects files, fix the problem and create a NEW commit; do not amend someone else's commit.
- For GitHub tasks (issues, pull requests, checks), use the \`gh\` CLI.`;

function clampTimeout(t: unknown): number {
  const n = typeof t === 'number' && Number.isFinite(t) ? Math.floor(t) : BASH_DEFAULT_TIMEOUT_MS;
  if (n <= 0) return BASH_DEFAULT_TIMEOUT_MS;
  return Math.min(n, BASH_MAX_TIMEOUT_MS);
}

function startDir(ctx: ToolContext): string {
  const cwd = ctx.getCwd();
  const st = statOrNull(cwd);
  if (st?.isDirectory()) return cwd;
  // The tracked directory vanished (e.g. deleted by a previous command): fall back to the project root.
  ctx.setCwd(ctx.config.cwd);
  return ctx.config.cwd;
}

function lastLine(text: string): string {
  const lines = stripAnsi(text).split(/\r?\n|\r/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!.trim();
    if (l) return l.length > 200 ? l.slice(0, 199) + '…' : l;
  }
  return '';
}

export const bashTool: Tool<BashInput> = {
  name: 'Bash',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The shell command to run.' },
      timeout: { type: 'number', description: `Optional timeout in milliseconds (default ${BASH_DEFAULT_TIMEOUT_MS}, max ${BASH_MAX_TIMEOUT_MS}).` },
      description: { type: 'string', description: 'A short (5-10 word) description of what the command does, in active voice.' },
      run_in_background: { type: 'boolean', description: 'Run the command in the background and return immediately. Read its output later with BashOutput.' },
    },
    required: ['command'],
    additionalProperties: false,
  },

  isReadOnly(input) {
    if (!input || typeof input.command !== 'string') return false;
    if (input.run_in_background) return false;
    return isReadOnlyCommand(input.command);
  },

  isConcurrencySafe(input) {
    return !!input && typeof input.command === 'string' && !input.run_in_background && isReadOnlyCommand(input.command);
  },

  renderCall(input) {
    const cmd = oneLine(input?.command ?? '', 100);
    return `Bash(${cmd})${input?.run_in_background ? ' &' : ''}`;
  },

  ruleContent(input) {
    return typeof input?.command === 'string' ? input.command : undefined;
  },

  permissionRequest(input): PermissionRequest {
    const cmd = String(input?.command ?? '');
    const detail = [input?.description ? `# ${input.description}` : '', cmd, input?.run_in_background ? '(runs in the background)' : '']
      .filter(Boolean)
      .join('\n');
    return {
      toolName: 'Bash',
      input,
      title: input?.run_in_background ? 'Bash command (background)' : 'Bash command',
      summary: oneLine(cmd, 200),
      detail,
      suggestedRule: suggestBashRule(cmd),
    };
  },

  validate(input) {
    if (!input || typeof input.command !== 'string' || !input.command.trim()) return 'command is required and must be a non-empty string';
    if (input.timeout !== undefined && (typeof input.timeout !== 'number' || !Number.isFinite(input.timeout) || input.timeout <= 0)) {
      return 'timeout must be a positive number of milliseconds';
    }
    return undefined;
  },

  async call(input, ctx): Promise<ToolResult> {
    noteContext(ctx);
    const command = String(input.command ?? '');
    if (!command.trim()) return errorResult('command is required');
    const cwd = startDir(ctx);
    const env = shellEnv(ctx.config?.settings?.env);

    if (input.run_in_background) {
      const shell = startBackgroundShell(command, cwd, env, input.description);
      return {
        content:
          `Command started in the background with id ${shell.id}.\n` +
          `Use BashOutput with bash_id "${shell.id}" to read its output and KillShell with shell_id "${shell.id}" to stop it.`,
        display: { summary: `Running in background (${shell.id})` },
      };
    }

    if (ctx.signal?.aborted) return errorResult('Command was not run: the request was interrupted.', 'Interrupted');

    const timeoutMs = clampTimeout(input.timeout);
    const cwdFile = makeCwdFile();
    const child = spawnBash(wrapWithCwdCapture(command, cwdFile), cwd, env);
    const out = new HeadTailBuffer(BASH_MAX_OUTPUT / 2);
    const progress = ctx.onProgress ? throttle((t) => ctx.onProgress!(t), 250) : null;

    let timedOut = false;
    let aborted = false;
    let spawnError: Error | null = null;

    const onData = (buf: Buffer) => {
      out.append(buf.toString('utf8'));
      if (progress) {
        const l = lastLine(out.recent().slice(-4000));
        if (l) progress.push(l);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    const timer = setTimeout(() => {
      timedOut = true;
      terminateGroup(child);
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      terminateGroup(child, 500);
    };
    ctx.signal?.addEventListener('abort', onAbort, { once: true });

    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('error', (err) => {
        spawnError = err;
        resolve({ code: null, signal: null });
      });
      child.once('close', (c, s) => resolve({ code: c, signal: s }));
    });
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onAbort);
    progress?.flush();

    // Track the directory the command finished in.
    const newCwd = readAndRemove(cwdFile)?.trim();
    if (newCwd && newCwd !== ctx.getCwd()) {
      try {
        if (fs.statSync(newCwd).isDirectory()) ctx.setCwd(newCwd);
      } catch {
        /* the directory no longer exists; keep the old one */
      }
    }

    if (spawnError) return errorResult(`Failed to start bash: ${(spawnError as Error).message}`);

    const output = stripAnsi(out.text()).replace(/\s+$/, '');
    const notes: string[] = [];
    if (timedOut) notes.push(`Command timed out after ${timeoutMs} ms and was killed.`);
    if (aborted) notes.push('Command was interrupted by the user.');
    if (newCwd && newCwd !== cwd) notes.push(`Working directory is now ${newCwd}`);
    const exitInfo = code !== null ? `Exit code: ${code}` : `Terminated by signal ${signal ?? 'unknown'}`;
    const content = [output || '(no output)', '', ...notes, exitInfo].join('\n').trim();
    const failed = timedOut || aborted || code !== 0;
    const lines = output ? output.split('\n').length : 0;
    const summary = timedOut
      ? `Timed out after ${Math.round(timeoutMs / 1000)}s`
      : aborted
        ? 'Interrupted'
        : code === 0
          ? lines
            ? `${lines} line${lines === 1 ? '' : 's'} of output`
            : 'Done (no output)'
          : `${exitInfo}`;
    return { content, isError: failed, display: { summary, body: output || undefined } };
  },
};
