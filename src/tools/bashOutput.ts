import type { Tool, ToolResult } from '../types.js';
import { getShell, listShells, takeUnread } from './shells.js';
import { errorResult, oneLine, stripAnsi, truncateMiddle } from './util.js';
import { BASH_MAX_OUTPUT } from './bash.js';

export interface BashOutputInput {
  bash_id: string;
  filter?: string;
}

const DESCRIPTION = `Read the output of a shell started with Bash and "run_in_background": true.

- Returns only the output produced since your previous BashOutput call for that shell, followed by its status (running, completed, failed or killed) and the exit code once it has finished.
- Optional "filter" is a JavaScript regular expression; only matching lines are returned. Lines that do not match are discarded and will not be shown on later calls.
- Check back periodically instead of sleeping; if there is no new output yet, that is reported.
- Stop a shell you no longer need with KillShell.`;

function knownIds(): string {
  const ids = listShells().map((s) => `${s.id} (${s.status})`);
  return ids.length ? `Known shells: ${ids.join(', ')}` : 'No background shells have been started in this session.';
}

export const bashOutputTool: Tool<BashOutputInput> = {
  name: 'BashOutput',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      bash_id: { type: 'string', description: 'The id of the background shell (returned by Bash).' },
      filter: { type: 'string', description: 'Optional regular expression; only output lines matching it are returned.' },
    },
    required: ['bash_id'],
    additionalProperties: false,
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  renderCall(input) {
    return `BashOutput(${input?.bash_id ?? ''}${input?.filter ? `, /${oneLine(input.filter, 30)}/` : ''})`;
  },
  validate(input) {
    if (!input || typeof input.bash_id !== 'string' || !input.bash_id.trim()) return 'bash_id is required';
    if (input.filter !== undefined) {
      try {
        new RegExp(String(input.filter));
      } catch (e) {
        return `filter is not a valid regular expression: ${(e as Error).message}`;
      }
    }
    return undefined;
  },
  async call(input): Promise<ToolResult> {
    const shell = getShell(input.bash_id);
    if (!shell) return errorResult(`No background shell with id "${input.bash_id}". ${knownIds()}`);
    // Compile the filter before taking output, so an invalid one does not consume it.
    let re: RegExp | undefined;
    if (input.filter) {
      try {
        re = new RegExp(String(input.filter));
      } catch (e) {
        return errorResult(`Invalid filter: ${(e as Error).message}`);
      }
    }
    const { text, dropped } = takeUnread(shell, !!re);
    let out = stripAnsi(text);
    if (re) {
      out = out
        .split(/\r?\n/)
        .filter((l) => re!.test(l))
        .join('\n');
    }
    out = truncateMiddle(out.replace(/\s+$/, ''), BASH_MAX_OUTPUT);
    const parts: string[] = [];
    parts.push(`<status>${shell.status}</status>`);
    if (shell.status !== 'running') {
      if (shell.exitCode !== null) parts.push(`<exit_code>${shell.exitCode}</exit_code>`);
      else if (shell.signal) parts.push(`<signal>${shell.signal}</signal>`);
    }
    if (dropped > 0) parts.push(`(${dropped} earlier characters were discarded because they were not read in time)`);
    parts.push(out ? `<output>\n${out}\n</output>` : '(no new output)');
    const lines = out ? out.split('\n').length : 0;
    return {
      content: parts.join('\n'),
      display: { summary: `${shell.status}${lines ? `, ${lines} new line${lines === 1 ? '' : 's'}` : ', no new output'}`, body: out || undefined },
    };
  },
};
