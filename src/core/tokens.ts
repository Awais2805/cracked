import type { ContentBlock, Message, ToolSchema } from '../types.js';

/** Rough token estimate: about 3.5 characters per token; an image counts as about 1600 tokens. */
const CHARS_PER_TOKEN = 3.5;
export const IMAGE_TOKENS = 1600;
const MESSAGE_OVERHEAD = 4;

function blockChars(b: ContentBlock | undefined | null): { chars: number; images: number } {
  if (!b || typeof b !== 'object') return { chars: 0, images: 0 };
  switch (b.type) {
    case 'text':
      return { chars: b.text?.length ?? 0, images: 0 };
    case 'thinking':
      return { chars: (b.thinking?.length ?? 0) + (b.signature?.length ?? 0), images: 0 };
    case 'image':
      return { chars: 0, images: 1 };
    case 'tool_use': {
      let json = '';
      try { json = JSON.stringify(b.input ?? {}); } catch { /* circular */ }
      return { chars: json.length + (b.name?.length ?? 0) + 20, images: 0 };
    }
    case 'tool_result': {
      if (typeof b.content === 'string') return { chars: b.content.length + 20, images: 0 };
      let chars = 20;
      let images = 0;
      for (const c of Array.isArray(b.content) ? b.content : []) {
        const r = blockChars(c);
        chars += r.chars;
        images += r.images;
      }
      return { chars, images };
    }
    default: {
      let json = '';
      try { json = JSON.stringify(b); } catch { /* ignore */ }
      return { chars: json.length, images: 0 };
    }
  }
}

function isMessage(x: unknown): x is Message {
  return !!x && typeof x === 'object' && 'role' in (x as object) && 'content' in (x as object);
}

/** Estimate tokens for a string, a message, a message list, or a content-block list. */
export function estimateTokens(input: string | Message | Message[] | ContentBlock[] | null | undefined): number {
  if (input == null) return 0;
  if (typeof input === 'string') return Math.ceil(input.length / CHARS_PER_TOKEN);
  const list = Array.isArray(input) ? input : [input];
  let chars = 0;
  let images = 0;
  let overhead = 0;
  for (const item of list as Array<Message | ContentBlock>) {
    if (isMessage(item)) {
      overhead += MESSAGE_OVERHEAD;
      if (typeof item.content === 'string') chars += item.content.length;
      else for (const b of Array.isArray(item.content) ? item.content : []) {
        const r = blockChars(b);
        chars += r.chars;
        images += r.images;
      }
    } else {
      const r = blockChars(item as ContentBlock);
      chars += r.chars;
      images += r.images;
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS + overhead;
}

/** Estimate tokens taken by tool schemas sent with every request. */
export function estimateToolTokens(tools: ToolSchema[] | undefined): number {
  if (!tools?.length) return 0;
  let chars = 0;
  for (const t of tools) {
    try { chars += JSON.stringify(t).length; } catch { /* ignore */ }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}
