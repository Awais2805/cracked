/** Transcript item model. Items are plain data; finalised ones go into <Static>. */
import type { HookEvent, Message, PermissionMode, ToolResult } from '../types.js';

export interface HeaderInfo {
  version: string;
  modelAlias: string;
  modelId: string;
  effort: string;
  cwd: string;
  mode: PermissionMode;
  notices: string[];
}

export type Item =
  | { kind: 'header'; id: string; info: HeaderInfo }
  | { kind: 'user'; id: string; text: string; label?: string; queued?: boolean }
  | { kind: 'assistant'; id: string; text: string; cont?: boolean }
  | { kind: 'thinking'; id: string; text: string }
  | {
      kind: 'tool';
      id: string;
      toolId: string;
      name: string;
      label: string;
      status: 'running' | 'ok' | 'error';
      result?: ToolResult;
      durationMs?: number;
      progress?: string;
    }
  | { kind: 'notice'; id: string; level: 'info' | 'warn' | 'error'; text: string }
  | { kind: 'hook'; id: string; event: HookEvent; text: string; blocked?: boolean }
  | { kind: 'compact'; id: string; before: number; after: number; summary: string }
  | { kind: 'retry'; id: string; attempt: number; delayMs: number; error: string }
  | { kind: 'command'; id: string; title: string; text: string }
  | { kind: 'bash'; id: string; command: string; output: string; code: number | null; error?: boolean }
  | { kind: 'memory'; id: string; text: string; file: string }
  | { kind: 'interrupted'; id: string };

let n = 0;
export const newId = (p = 'i') => `${p}${++n}`;

function blockText(content: Message['content']): string {
  if (typeof content === 'string') return content;
  return content
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('\n');
}

export function resultText(r: ToolResult | undefined): string {
  if (!r) return '';
  if (typeof r.content === 'string') return r.content;
  return r.content
    .map((b) => (b.type === 'text' ? b.text : '[image]'))
    .join('\n');
}

/** Turn a stored message history into compact transcript items (used after /resume). */
export function messagesToItems(messages: Message[]): Item[] {
  const items: Item[] = [];
  const toolIdx = new Map<string, number>();
  for (const m of messages) {
    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        if (m.content.trim()) items.push(userItemFromText(m.content));
        continue;
      }
      for (const b of m.content) {
        if (b.type === 'text' && b.text.trim()) items.push(userItemFromText(b.text));
        else if (b.type === 'tool_result') {
          const i = toolIdx.get(b.tool_use_id);
          if (i !== undefined) {
            const it = items[i]!;
            if (it.kind === 'tool') {
              const text = typeof b.content === 'string' ? b.content : b.content.map((x) => (x.type === 'text' ? x.text : '[image]')).join('\n');
              items[i] = { ...it, status: b.is_error ? 'error' : 'ok', result: { content: text, isError: b.is_error } };
            }
          }
        }
      }
    } else {
      if (typeof m.content === 'string') {
        if (m.content.trim()) items.push({ kind: 'assistant', id: newId(), text: m.content });
        continue;
      }
      for (const b of m.content) {
        if (b.type === 'text' && b.text.trim()) items.push({ kind: 'assistant', id: newId(), text: b.text });
        else if (b.type === 'tool_use') {
          toolIdx.set(b.id, items.length);
          items.push({
            kind: 'tool',
            id: newId(),
            toolId: b.id,
            name: b.name,
            label: toolLabel(b.name, b.input),
            status: 'ok',
          });
        }
      }
    }
  }
  return items;
}

/** Transcript items shown when a conversation is resumed: a notice, then up to `max` items. */
export function resumeItems(messages: Message[], name: string, max = 300, verb = 'resumed'): Item[] {
  let items = messagesToItems(messages);
  const dropped = items.length > max ? items.length - max : 0;
  if (dropped) items = items.slice(-max);
  const note: Item = {
    kind: 'notice',
    id: newId(),
    level: 'info',
    text: `${verb} ${name}` + (dropped ? ` · ${dropped} earlier items not shown` : ''),
  };
  return [note, ...items];
}

function userItemFromText(text: string): Item {
  const bash = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(text);
  if (bash) {
    const out = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/.exec(text)?.[1] ?? '';
    return { kind: 'bash', id: newId(), command: bash[1]!, output: out, code: 0 };
  }
  return { kind: 'user', id: newId(), text };
}

/** Best-effort label for a tool call when we only have the stored input. */
export function toolLabel(name: string, input: any): string {
  if (!input || typeof input !== 'object') return name;
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt;
  if (typeof v !== 'string') return name;
  const one = v.split('\n')[0]!;
  return `${name}(${one.length > 80 ? one.slice(0, 79) + '…' : one})`;
}

export { blockText };
