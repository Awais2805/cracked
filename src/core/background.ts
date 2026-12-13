import type { AgentApi, SubagentInfo } from '../types.js';

/** Background subagents still running. */
export function runningBackground(list: SubagentInfo[]): SubagentInfo[] {
  return list.filter((s) => s.background && s.status === 'running');
}

/** Background subagents that finished and that the model has not been told about yet. */
export function unannouncedBackground(list: SubagentInfo[]): SubagentInfo[] {
  return list.filter((s) => s.background && s.status !== 'running' && s.unannounced);
}

/**
 * The prompt for a turn started only because background subagents finished. The agent adds the
 * <background-agents> note (ids, status, how to read the reports) to this message itself.
 */
export function backgroundFollowUp(done: SubagentInfo[]): string {
  const ids = done.map((s) => s.id).join(', ');
  return `Background subagent${done.length === 1 ? '' : 's'} ${ids} finished. Read the report${done.length === 1 ? '' : 's'} with TaskOutput and continue.`;
}

/** Wait until no background subagent is running (or the signal aborts). */
export async function waitForBackground(agent: Pick<AgentApi, 'listSubagents'>, signal: AbortSignal, pollMs = 200): Promise<void> {
  while (!signal.aborted && runningBackground(agent.listSubagents?.() ?? []).length) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, pollMs);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
