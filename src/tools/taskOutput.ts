import type { Tool, ToolResult } from '../types.js';
import { errorResult } from './util.js';

export interface TaskOutputInput {
  agent_id: string;
  block?: boolean;
  timeout?: number;
}

const DESCRIPTION = `Read the report of a subagent started with Task, usually one running in the background.

- "agent_id" is the id the Task call returned (for example "agent-2").
- By default the call waits until the subagent finishes ("block": true), up to "timeout" milliseconds (default 600000). Pass "block": false to check its status without waiting.
- The result says whether the subagent is still running, completed, failed or was interrupted, followed by its final report once it has one.`;

const DEFAULT_TIMEOUT_MS = 600_000;

export const taskOutputTool: Tool<TaskOutputInput> = {
  name: 'TaskOutput',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      agent_id: { type: 'string', description: 'The subagent id returned by Task.' },
      block: { type: 'boolean', description: 'Wait for the subagent to finish (default true).' },
      timeout: { type: 'number', description: 'Longest wait in milliseconds when blocking (default 600000).' },
    },
    required: ['agent_id'],
    additionalProperties: false,
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  renderCall(input) {
    return `TaskOutput(${input?.agent_id ?? ''})`;
  },
  validate(input) {
    if (!input || typeof input.agent_id !== 'string' || !input.agent_id.trim()) return 'agent_id is required';
    return undefined;
  },
  async call(input, ctx): Promise<ToolResult> {
    if (!ctx.subagentOutput) return errorResult('Subagents are not available in this session.');
    const block = input.block !== false;
    const timeoutMs = typeof input.timeout === 'number' && input.timeout > 0 ? input.timeout : DEFAULT_TIMEOUT_MS;
    const info = await ctx.subagentOutput(input.agent_id.trim(), { block, timeoutMs, signal: ctx.signal });
    if (!info) return errorResult(`No subagent with id "${input.agent_id}" in this session.`);
    const head = `Subagent ${info.id} (${info.agentType}: ${info.description}) is ${info.status}.`;
    if (info.status === 'running') {
      return { content: `${head} It has not finished yet${block ? ' (the wait timed out)' : ''}; check again later.`, display: { summary: 'Still running' } };
    }
    const report = info.result ?? '(no report)';
    return { content: `${head}\n\n${report}`, isError: info.status === 'failed' ? true : undefined, display: { summary: `${info.agentType} ${info.status}`, body: report } };
  },
};
