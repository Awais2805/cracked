import type { ContentBlock, Message, Usage } from '../types.js';
import { complete, isContextOverflowError, resultText, type Connection } from '../api/client.js';
import { modelInfo } from '../api/models.js';
import { estimateTokens } from './tokens.js';

/**
 * History compaction: render the conversation as a plain transcript (images stripped, huge tool
 * output truncated), ask the model for a structured summary, and replace the history with one user
 * message carrying the summary plus the latest user request when it is still pending.
 */

export interface CompactOptions {
  conn: Connection;
  model: string;
  instructions?: string;
  signal?: AbortSignal;
  maxTokens?: number;
}

export interface CompactResult {
  summary: string;
  messages: Message[];
  usage?: Usage;
  /** number of oldest messages dropped because the transcript did not fit the summariser */
  droppedMessages?: number;
}

const MAX_TOOL_RESULT_CHARS = 6000;
const MAX_TOOL_INPUT_CHARS = 1500;
const MAX_TEXT_CHARS = 20000;
const MAX_ATTEMPTS = 6;

export const SUMMARY_SYSTEM_PROMPT = `You write handover notes for a software engineering assistant. You will be shown the transcript of a working session between a user and a coding assistant that can run tools (reading and editing files, running shell commands, searching). The transcript will be deleted and replaced by your notes, so the assistant must be able to carry on the work from your notes alone.

Write the notes in Markdown with exactly these sections:

## User's goals and requests
Every distinct thing the user asked for, in order, with their exact wording when it matters. Include constraints, preferences and corrections the user gave.

## Key technical facts and decisions
Architecture, APIs, commands, conventions, configuration and anything learned about the environment. Record decisions with the reason they were made.

## Files touched
Each file read, created or modified, with its path, what was done to it and why. Include short code excerpts only when they are essential to continue.

## Errors and fixes
Problems hit (failing commands, test failures, tool errors) and how each was resolved, or that it is still open.

## Pending work
Tasks requested but not finished yet, and anything promised to the user.

## Current state and next step
What was happening at the very end of the transcript, and the single next action to take.

Be specific and factual: paths, names, numbers and error messages beat vague prose. Do not invent anything. Do not address the user. Output only the notes.`;

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${s.slice(0, head)}\n…[${s.length - max} characters omitted]…\n${s.slice(-tail)}`;
}

function blocksOf(m: Message): ContentBlock[] {
  return typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
}

function toolResultText(content: string | Array<ContentBlock>): string {
  if (typeof content === 'string') return content;
  return content
    .map((c) => (c.type === 'text' ? c.text : c.type === 'image' ? '[image omitted]' : ''))
    .filter(Boolean)
    .join('\n');
}

/** Render messages as a plain-text transcript suitable for summarisation. */
export function renderTranscript(messages: Message[]): string {
  const toolNames = new Map<string, string>();
  const parts: string[] = [];
  for (const m of messages) {
    for (const b of blocksOf(m)) {
      switch (b.type) {
        case 'text':
          if (b.text.trim()) parts.push(`[${m.role}]\n${truncate(b.text, MAX_TEXT_CHARS)}`);
          break;
        case 'image':
          parts.push(`[${m.role}] [image omitted]`);
          break;
        case 'thinking':
          break; // private reasoning is not carried over
        case 'tool_use': {
          toolNames.set(b.id, b.name);
          let input = '';
          try { input = JSON.stringify(b.input); } catch { input = String(b.input); }
          parts.push(`[assistant tool call] ${b.name} ${truncate(input, MAX_TOOL_INPUT_CHARS)}`);
          break;
        }
        case 'tool_result': {
          const name = toolNames.get(b.tool_use_id) ?? 'tool';
          const body = truncate(toolResultText(b.content as string | ContentBlock[]), MAX_TOOL_RESULT_CHARS);
          parts.push(`[${name} result${b.is_error ? ' (error)' : ''}]\n${body}`);
          break;
        }
        default:
          break;
      }
    }
  }
  return parts.join('\n\n');
}

function userText(m: Message): string {
  return blocksOf(m)
    .map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image omitted]' : ''))
    .filter((t) => t.trim())
    .join('\n');
}

const SUMMARY_INTRO =
  'This session continues from an earlier conversation that was summarised because it grew too long for the context window. ' +
  'The summary below covers everything up to this point:\n\n';
const PENDING_MID_HEAD = "The user's most recent request, which you were still working on when the conversation was summarised:\n\n";
const PENDING_MID_TAIL = '\n\nContinue from the current state described above without asking the user to repeat anything.';
const PENDING_OPEN_HEAD = "The user's most recent request (not yet answered):\n\n";

/**
 * The user-typed request in a message. Blocks written by an earlier compaction are not a request:
 * the summary block is dropped and a carried-over pending block yields the original request text.
 */
function requestText(m: Message): { text: string; carriedMidTask: boolean } {
  let carriedMidTask = false;
  const parts = blocksOf(m).map((b) => {
    if (b.type === 'image') return '[image omitted]';
    if (b.type !== 'text') return '';
    if (b.text.startsWith(SUMMARY_INTRO)) return '';
    if (b.text.startsWith(PENDING_MID_HEAD) && b.text.endsWith(PENDING_MID_TAIL)) {
      carriedMidTask = true;
      return b.text.slice(PENDING_MID_HEAD.length, -PENDING_MID_TAIL.length);
    }
    if (b.text.startsWith(PENDING_OPEN_HEAD)) return b.text.slice(PENDING_OPEN_HEAD.length);
    return b.text;
  });
  return { text: parts.filter((t) => t.trim()).join('\n'), carriedMidTask };
}

/**
 * The latest user-typed request (not tool results) and whether it is still pending,
 * i.e. the assistant has not produced a final answer (an assistant message without tool calls) after it.
 */
export function findPendingRequest(messages: Message[]): { text: string; midTask: boolean } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const { text, carriedMidTask } = requestText(m);
    if (!text) {
      // a tool-result-only message, or an earlier summary with nothing pending (the request was answered)
      if (blocksOf(m).some((b) => b.type === 'text' && b.text.startsWith(SUMMARY_INTRO))) return undefined;
      continue;
    }
    const after = messages.slice(i + 1);
    const finished = after.some(
      (a) => a.role === 'assistant' && !blocksOf(a).some((b) => b.type === 'tool_use') && userText({ role: 'user', content: a.content }).length > 0,
    );
    if (finished) return undefined;
    return { text, midTask: after.length > 0 || carriedMidTask };
  }
  return undefined;
}

function extractSummary(raw: string): string {
  let s = raw.trim();
  const tagged = s.match(/<summary>([\s\S]*?)<\/summary>/i);
  if (tagged) s = tagged[1].trim();
  return s;
}

export function buildCompactedHistory(summary: string, pending?: { text: string; midTask: boolean }): Message[] {
  const blocks: ContentBlock[] = [
    {
      type: 'text',
      text: SUMMARY_INTRO + summary,
    },
  ];
  if (pending) {
    blocks.push({
      type: 'text',
      text: pending.midTask
        ? `${PENDING_MID_HEAD}${pending.text}${PENDING_MID_TAIL}`
        : `${PENDING_OPEN_HEAD}${pending.text}`,
    });
  }
  return [{ role: 'user', content: blocks }];
}

export async function compactMessages(messages: Message[], opts: CompactOptions): Promise<CompactResult> {
  if (!messages.length) throw new Error('Nothing to compact: the conversation is empty.');
  const pending = findPendingRequest(messages);
  const window = modelInfo(opts.model).contextWindow;
  const maxTokens = opts.maxTokens ?? 8192;
  const budget = Math.floor(window * 0.85) - maxTokens - estimateTokens(SUMMARY_SYSTEM_PROMPT) - 500;

  let start = 0;
  // pre-trim so the first attempt usually fits
  while (start < messages.length - 1 && estimateTokens(renderTranscript(messages.slice(start))) > budget) {
    start += Math.max(1, Math.ceil((messages.length - start) * 0.1));
  }

  start = alignStart(messages, start);

  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) throw abortErr();
    const transcript = renderTranscript(messages.slice(start));
    const note = start > 0 ? `(The first ${start} messages of the session were too long to include and are not shown.)\n\n` : '';
    const extra = opts.instructions?.trim() ? `\n\nAdditional instructions for these notes: ${opts.instructions.trim()}` : '';
    try {
      const r = await complete(
        {
          model: opts.model,
          system: SUMMARY_SYSTEM_PROMPT,
          messages: [
            {
              role: 'user',
              content: `${note}<transcript>\n${transcript || '(empty)'}\n</transcript>\n\nWrite the handover notes for this session now.${extra}`,
            },
          ],
          maxTokens,
          effort: 'low',
          signal: opts.signal,
        },
        opts.conn,
      );
      const summary = extractSummary(resultText(r));
      if (!summary) throw new Error('The summary model returned an empty summary.');
      return { summary, messages: buildCompactedHistory(summary, pending), usage: r.usage, droppedMessages: start || undefined };
    } catch (e) {
      lastErr = e;
      if (opts.signal?.aborted) throw e;
      if (!isContextOverflowError(e) || start >= messages.length - 1) throw e;
      start = alignStart(messages, start + Math.max(1, Math.ceil((messages.length - start) * 0.25)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Compaction failed');
}

/**
 * Move a split point off user messages that carry tool results, so the trimmed transcript does not
 * open with results whose tool calls were dropped. Never moves past the last message.
 */
function alignStart(messages: Message[], start: number): number {
  while (start > 0 && start < messages.length - 1 && messages[start].role === 'user' && blocksOf(messages[start]).some((b) => b.type === 'tool_result')) start++;
  return start;
}

function abortErr(): Error {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}
