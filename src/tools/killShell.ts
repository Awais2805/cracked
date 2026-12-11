import type { Tool, ToolResult } from '../types.js';
import { getShell, killShell, listShells } from './shells.js';
import { errorResult } from './util.js';

export interface KillShellInput {
  shell_id: string;
}

const DESCRIPTION = `Stop a background shell started with Bash ("run_in_background": true), killing its whole process tree.

- Pass the id that Bash returned (e.g. "bash_1").
- Use it when a dev server, watcher or long job is no longer needed, or before starting a replacement on the same port.
- Killing a shell that already finished is harmless and just reports its final status.`;

export const killShellTool: Tool<KillShellInput> = {
  name: 'KillShell',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      shell_id: { type: 'string', description: 'The id of the background shell to stop.' },
    },
    required: ['shell_id'],
    additionalProperties: false,
  },
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  renderCall(input) {
    return `KillShell(${input?.shell_id ?? ''})`;
  },
  validate(input) {
    if (!input || typeof input.shell_id !== 'string' || !input.shell_id.trim()) return 'shell_id is required';
    return undefined;
  },
  async call(input): Promise<ToolResult> {
    const before = getShell(input.shell_id);
    if (!before) {
      const ids = listShells().map((s) => `${s.id} (${s.status})`);
      return errorResult(`No background shell with id "${input.shell_id}".${ids.length ? ` Known shells: ${ids.join(', ')}` : ''}`);
    }
    const wasRunning = before.status === 'running';
    const shell = killShell(input.shell_id)!;
    if (!wasRunning) {
      return {
        content: `Shell ${shell.id} had already finished (status: ${shell.status}${shell.exitCode !== null ? `, exit code ${shell.exitCode}` : ''}).`,
        display: { summary: `Already ${shell.status}` },
      };
    }
    return { content: `Shell ${shell.id} was killed.`, display: { summary: 'Killed' } };
  },
};
