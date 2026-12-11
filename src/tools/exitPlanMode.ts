import type { PermissionRequest, Tool, ToolResult } from '../types.js';
import { getActivePermissionMode } from '../permissions/index.js';
import { errorResult } from './util.js';

export interface ExitPlanModeInput {
  plan: string;
}

const DESCRIPTION = `Present your implementation plan to the user and ask to leave plan mode so you can start making changes.

- Use this only while in plan mode, once you have finished researching and have a concrete plan for a task that involves writing code. Do not use it for pure research or question-answering tasks; just answer those.
- "plan" is the plan in Markdown: the files to change, what changes in each and why, and how you will verify the result. Keep it concise and specific.
- Resolve open questions with the user BEFORE calling this tool; the plan should be ready to execute.
- If the user approves, plan mode ends and you should proceed with the implementation straight away. If they decline, you stay in plan mode: revise the plan using their feedback.`;

export const exitPlanModeTool: Tool<ExitPlanModeInput> = {
  name: 'ExitPlanMode',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      plan: { type: 'string', description: 'The implementation plan, in Markdown.' },
    },
    required: ['plan'],
    additionalProperties: false,
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => false,
  renderCall() {
    return 'ExitPlanMode';
  },
  validate(input) {
    if (!input || typeof input.plan !== 'string' || !input.plan.trim()) return 'plan is required';
    return undefined;
  },
  permissionRequest(input): PermissionRequest {
    return {
      toolName: 'ExitPlanMode',
      input,
      title: 'Ready to code?',
      summary: 'Approve this plan and leave plan mode',
      detail: String(input?.plan ?? ''),
    };
  },
  async call(input, ctx): Promise<ToolResult> {
    if (!input?.plan?.trim()) return errorResult('plan is required');
    const mode = getActivePermissionMode();
    if (mode !== undefined && mode !== 'plan') {
      return {
        content: 'You are not in plan mode, so there is nothing to exit. Continue with the task.',
        display: { summary: 'Not in plan mode' },
      };
    }
    ctx.setPermissionMode?.('default');
    return {
      content: 'Plan approved — proceed. Plan mode is off; start implementing the plan now, tracking progress with TodoWrite if it has several steps.',
      display: { summary: 'Plan approved', body: input.plan },
    };
  },
};
