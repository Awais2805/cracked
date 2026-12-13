import type { AgentDef, AgentEvent, Tool, ToolContext, ToolResult } from '../types.js';
import { getAgentCatalog, setAgentCatalog } from './catalog.js';
import { errorResult, oneLine } from './util.js';

export interface TaskInput {
  description: string;
  prompt: string;
  subagent_type?: string;
  model?: string;
  run_in_background?: boolean;
  resume?: string;
}

const INTRO = `Hand a self-contained task to a subagent that works autonomously with its own tools and context, then reports back once.

Available agent types:`;

const GUIDANCE = `
When to use it:
- Broad searches or investigations that may take many rounds of Grep/Glob/Read: the subagent does the digging and returns only the conclusions, keeping your context small.
- Independent pieces of work that can run in parallel: send several Task calls in the SAME message to run them concurrently.
- Work that matches a specialised agent type listed above.

When not to use it:
- Reading one known file, or searching for one specific symbol or filename: use Read, Grep or Glob directly; it is faster.
- Tasks that need back-and-forth with the user: subagents cannot ask questions.

How to brief a subagent:
- It starts with no memory of this conversation. Write a complete prompt: the goal, relevant paths and facts you already know, constraints, and exactly what to return (e.g. "a list of file:line locations with one-line explanations").
- State whether it should only research or also change code.
- Give a short "description" (3-5 words) for the UI.
- Its final report is returned to you, not shown to the user: relay what matters in your own reply.
- Treat its findings as reliable leads, but verify critical claims before acting on them.

Options:
- "model" overrides the agent's model for this run (an alias such as flash, or "inherit").
- "run_in_background": true returns at once with the agent's id; keep working and read its report later with TaskOutput. You are told when it finishes.
- Every report ends with the agent's id. To continue that agent with its earlier context intact, call Task again with "resume" set to the id and the follow-up in "prompt".
- Explore and Plan are read-only: calls that would modify anything are blocked, so do not send them editing work.`;

function describeAgents(agents: AgentDef[]): string {
  if (agents.length === 0) return '- general-purpose: a capable agent for research and multi-step tasks (tools: all)';
  return agents
    .map((a) => {
      const tools = a.tools && a.tools.length ? a.tools.join(', ') : 'all';
      return `- ${a.name}: ${oneLine(a.description || 'No description.', 400)} (tools: ${tools})`;
    })
    .join('\n');
}

function availableAgents(ctx?: ToolContext): AgentDef[] {
  const fromCtx = ctx?.extensions?.agents;
  if (Array.isArray(fromCtx) && fromCtx.length) return fromCtx;
  return getAgentCatalog();
}

function resolveAgent(name: string, agents: AgentDef[]): AgentDef | undefined {
  const n = String(name ?? '').trim();
  if (!n) return undefined;
  return (
    agents.find((a) => a.name === n) ??
    agents.find((a) => a.name.toLowerCase() === n.toLowerCase()) ??
    agents.find((a) => a.name.includes(':') && a.name.split(':').pop()!.toLowerCase() === n.toLowerCase())
  );
}

export function createTaskTool(): Tool<TaskInput> {
  return {
    name: 'Task',
    get description() {
      return `${INTRO}\n${describeAgents(getAgentCatalog())}\n${GUIDANCE}`;
    },
    get inputSchema() {
      const names = getAgentCatalog().map((a) => a.name);
      return {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'A short (3-5 word) label for the task.' },
          prompt: { type: 'string', description: 'The full, self-contained instructions for the subagent.' },
          subagent_type: {
            type: 'string',
            description: names.length ? `Which agent to use: one of ${names.join(', ')}. Not needed with resume.` : 'Which agent to use, e.g. general-purpose.',
          },
          model: { type: 'string', description: 'Optional model alias or id for this subagent ("inherit" uses yours).' },
          run_in_background: { type: 'boolean', description: 'Run the subagent in the background and return its id at once.' },
          resume: { type: 'string', description: 'Id of an earlier subagent to continue; "prompt" is the follow-up message.' },
        },
        required: ['description', 'prompt'],
        additionalProperties: false,
      };
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    renderCall(input) {
      const type = input?.resume ? `resume ${input.resume}` : input?.subagent_type || 'general-purpose';
      return `Task(${type}: ${oneLine(input?.description ?? '', 60)})${input?.run_in_background ? ' &' : ''}`;
    },
    ruleContent(input) {
      return input?.subagent_type;
    },
    validate(input, ctx) {
      if (!input || typeof input.prompt !== 'string' || !input.prompt.trim()) return 'prompt is required';
      if (typeof input.description !== 'string' || !input.description.trim()) return 'description is required (3-5 words)';
      if (input.resume !== undefined && (typeof input.resume !== 'string' || !input.resume.trim())) return 'resume must be an agent id';
      if (input.resume) return undefined;
      if (typeof input.subagent_type !== 'string' || !input.subagent_type.trim()) return 'subagent_type is required';
      const agents = availableAgents(ctx);
      if (agents.length && !resolveAgent(input.subagent_type, agents)) {
        return `Unknown subagent_type "${input.subagent_type}". Available: ${agents.map((a) => a.name).join(', ')}`;
      }
      return undefined;
    },
    async call(input, ctx): Promise<ToolResult> {
      if (ctx.extensions?.agents?.length) setAgentCatalog(ctx.extensions.agents);
      if (ctx.isSubagent) return errorResult('Subagents cannot start further subagents. Do the work directly with your own tools.');
      if (!ctx.runSubagent) return errorResult('Subagents are not available in this session.');
      const resume = input.resume?.trim() || undefined;
      const agents = availableAgents(ctx);
      const def = !resume && agents.length ? resolveAgent(input.subagent_type ?? '', agents) : undefined;
      if (!resume && agents.length && !def) {
        return errorResult(`Unknown subagent_type "${input.subagent_type}". Available: ${agents.map((a) => a.name).join(', ')}`);
      }
      const agentType = def?.name ?? (input.subagent_type ?? '').trim();
      let agentId: string | undefined;
      let toolCalls = 0;
      const onEvent = (e: AgentEvent) => {
        if (!ctx.onProgress) return;
        try {
          if (e.type === 'tool_start') {
            toolCalls++;
            ctx.onProgress(e.label);
          } else if (e.type === 'retry') {
            ctx.onProgress(`retrying (attempt ${e.attempt})`);
          }
        } catch {
          /* progress must not break the task */
        }
      };
      const started = Date.now();
      try {
        const report = await ctx.runSubagent({
          agentType,
          description: input.description.trim(),
          prompt: input.prompt,
          signal: ctx.signal,
          onEvent,
          ...(input.model?.trim() ? { model: input.model.trim() } : {}),
          ...(input.run_in_background ? { background: true } : {}),
          ...(resume ? { resume } : {}),
          onStart: (id) => { agentId = id; },
        });
        const secs = Math.round((Date.now() - started) / 1000);
        let text = (report ?? '').trim() || '(The subagent finished without a report.)';
        if (text.startsWith('Error:')) return errorResult(text);
        if (input.run_in_background) {
          return { content: text, display: { summary: `Running in the background${agentId ? ` as ${agentId}` : ''}` } };
        }
        if (agentId) text += `\n\nagent_id: ${agentId} (pass it as "resume" to continue this agent)`;
        return {
          content: text,
          display: { summary: `Done (${toolCalls} tool use${toolCalls === 1 ? '' : 's'}, ${secs}s)`, body: text },
        };
      } catch (e) {
        if (ctx.signal.aborted) return errorResult('The subagent was interrupted.', 'Interrupted');
        return errorResult(`The subagent failed: ${(e as Error)?.message ?? String(e)}`);
      }
    },
  };
}
