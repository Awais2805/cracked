import type { CheckpointStore } from '../session/checkpoints.js';
import type { Tool } from '../types.js';

export interface BackgroundShellInfo {
  id: string;
  command: string;
  description?: string;
  status: string;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
}

/**
 * Process-wide facts that slash commands need but CommandContext does not carry (the current
 * system prompt and tool list, the background shell registry). src/main.ts fills these in.
 */
export interface RuntimeInfo {
  startedAt: number;
  getSystemPrompt?(): string;
  getTools?(): Tool[];
  listBackgroundShells?(): BackgroundShellInfo[];
  killBackgroundShell?(id: string): boolean;
  /** absolute path of the live session transcript */
  getTranscriptPath?(): string | undefined;
  /** file-edit checkpoints of the live session */
  getCheckpoints?(): CheckpointStore | undefined;
}

export const runtime: RuntimeInfo = { startedAt: Date.now() };

export function setRuntime(patch: Partial<RuntimeInfo>): void {
  Object.assign(runtime, patch);
}
