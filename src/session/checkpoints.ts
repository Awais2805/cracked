import fs from 'node:fs';
import path from 'node:path';
import type { Message, Tool } from '../types.js';

/**
 * File-edit checkpoints. Before a file tool (Write, Edit, MultiEdit, NotebookEdit) changes a file,
 * the file's current content (or the fact that it did not exist) is saved, once per file per user
 * prompt. Rewinding to a prompt puts every file changed since then back the way it was before that
 * prompt. Changes made by shell commands are not tracked.
 *
 * Layout: `<stateDir>/checkpoints/<session id>/index.jsonl` (one entry per snapshot) and
 * `<n>.bak` blobs, all private to the owner (0700 dirs, 0600 files).
 */

/** files larger than this are not snapshotted (the rewind reports them as not restorable) */
export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

/** tools that change files, and the input field holding the path */
export const FILE_EDIT_TOOLS: Record<string, string> = {
  Write: 'file_path',
  Edit: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
};

export interface CheckpointEntry {
  /** index in the session's messages of the user prompt this change belongs to */
  turn: number;
  /** the start of that prompt (to recognise it after the history changes) */
  prompt: string;
  file: string;
  existed: boolean;
  /** blob name holding the old content (when it existed and was not too large) */
  blob?: string;
  mode?: number;
  tooLarge?: boolean;
  ts: number;
}

export interface RewindResult {
  restored: string[];
  deleted: string[];
  failed: string[];
}

export interface PromptRef {
  /** index in the messages array */
  index: number;
  text: string;
}

const PROMPT_KEY = 120;

/** The text the user typed in a prompt message (hook context left out). */
export function promptText(m: Message): string {
  if (typeof m.content === 'string') return m.content;
  return m.content
    .map((b) => (b.type === 'text' && !b.text.startsWith('<hook-context') && !b.text.startsWith('<background-agents>') ? b.text : ''))
    .filter(Boolean)
    .join(' ');
}

function isPrompt(m: Message): boolean {
  if (m.role !== 'user') return false;
  if (typeof m.content === 'string') return Boolean(m.content.trim());
  return !m.content.some((b) => b.type === 'tool_result') && Boolean(promptText(m).trim());
}

/** The user's prompts in a history (tool results excluded), oldest first. */
export function userPrompts(messages: Message[]): PromptRef[] {
  const out: PromptRef[] = [];
  messages.forEach((m, index) => {
    if (isPrompt(m)) out.push({ index, text: promptText(m).replace(/\s+/g, ' ').trim() });
  });
  return out;
}

/** The prompt that the latest message belongs to, if any. */
export function currentPrompt(messages: Message[]): PromptRef | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isPrompt(messages[i]!)) return { index: i, text: promptText(messages[i]!).replace(/\s+/g, ' ').trim() };
  }
  return undefined;
}

export function checkpointsRoot(stateDir: string): string {
  return path.join(stateDir, 'checkpoints');
}

export interface CheckpointStore {
  readonly dir: string;
  /** save `file` as it is now, unless it was already saved for this turn */
  snapshot(turn: PromptRef, file: string): void;
  entries(): CheckpointEntry[];
  /**
   * Files changed at or after `turn` (each once). With `prompts` (the history's current prompts),
   * only snapshots taken for one of those prompts count: after a compaction or a rewind the message
   * indices of older snapshots no longer mean the same prompt.
   */
  changedSince(turn: number, prompts?: PromptRef[]): string[];
  /** put every file changed at or after `turn` back to its state before that turn */
  rewindFiles(turn: number, prompts?: PromptRef[]): RewindResult;
  /** forget the snapshots at or after `turn` (after the conversation was rewound to it) */
  dropFrom(turn: number): void;
  /** copy all snapshots to another session (a fork) */
  copyTo(sessionId: string): void;
}

function matcher(prompts?: PromptRef[]): (e: CheckpointEntry) => boolean {
  if (!prompts) return () => true;
  const keys = new Set(prompts.map((p) => `${p.index}\u0000${p.text.slice(0, PROMPT_KEY)}`));
  return (e) => keys.has(`${e.turn}\u0000${e.prompt}`);
}

export function createCheckpointStore(stateDir: string, sessionId: string): CheckpointStore {
  const dir = path.join(checkpointsRoot(stateDir), sessionId);
  const index = path.join(dir, 'index.jsonl');
  let cache: CheckpointEntry[] | undefined;

  const load = (): CheckpointEntry[] => {
    if (cache) return cache;
    const out: CheckpointEntry[] = [];
    let raw = '';
    try {
      raw = fs.readFileSync(index, 'utf8');
    } catch {
      /* none yet */
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (typeof e?.file === 'string' && Number.isInteger(e.turn)) out.push(e as CheckpointEntry);
      } catch {
        /* torn line */
      }
    }
    cache = out;
    return out;
  };

  const writeIndex = (entries: CheckpointEntry[]) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(index, entries.map((e) => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
    cache = entries;
  };

  const store: CheckpointStore = {
    dir,

    snapshot(turn, file) {
      const abs = path.resolve(file);
      const entries = load();
      const key = turn.text.slice(0, PROMPT_KEY);
      if (entries.some((e) => e.turn === turn.index && e.prompt === key && e.file === abs)) return;
      const entry: CheckpointEntry = { turn: turn.index, prompt: turn.text.slice(0, PROMPT_KEY), file: abs, existed: false, ts: Date.now() };
      let st: fs.Stats | undefined;
      try {
        st = fs.statSync(abs);
      } catch {
        st = undefined;
      }
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (st?.isFile()) {
        entry.existed = true;
        entry.mode = st.mode & 0o7777;
        if (st.size > MAX_SNAPSHOT_BYTES) {
          entry.tooLarge = true;
        } else {
          const blob = `${entries.length}-${Date.now().toString(36)}.bak`;
          fs.writeFileSync(path.join(dir, blob), fs.readFileSync(abs), { mode: 0o600 });
          entry.blob = blob;
        }
      } else if (st) {
        return; // a directory or device: nothing a file tool could restore
      }
      fs.appendFileSync(index, JSON.stringify(entry) + '\n', { mode: 0o600 });
      entries.push(entry);
    },

    entries() {
      return [...load()];
    },

    changedSince(turn, prompts) {
      const ok = matcher(prompts);
      return [...new Set(load().filter((e) => e.turn >= turn && ok(e)).map((e) => e.file))];
    },

    rewindFiles(turn, prompts) {
      const ok = matcher(prompts);
      const result: RewindResult = { restored: [], deleted: [], failed: [] };
      // the earliest snapshot of each file at or after `turn` holds its state before that turn
      const first = new Map<string, CheckpointEntry>();
      for (const e of load()) {
        if (e.turn < turn || !ok(e)) continue;
        const cur = first.get(e.file);
        if (!cur || e.turn < cur.turn || (e.turn === cur.turn && e.ts < cur.ts)) first.set(e.file, e);
      }
      for (const [file, e] of first) {
        try {
          if (!e.existed) {
            if (fs.existsSync(file)) {
              fs.unlinkSync(file);
              result.deleted.push(file);
            }
            continue;
          }
          if (e.tooLarge || !e.blob) {
            result.failed.push(file);
            continue;
          }
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, fs.readFileSync(path.join(dir, e.blob)));
          if (e.mode !== undefined) fs.chmodSync(file, e.mode);
          result.restored.push(file);
        } catch {
          result.failed.push(file);
        }
      }
      return result;
    },

    dropFrom(turn) {
      const entries = load();
      const keep = entries.filter((e) => e.turn < turn);
      if (keep.length === entries.length) return;
      for (const e of entries) {
        if (e.turn >= turn && e.blob) {
          try {
            fs.unlinkSync(path.join(dir, e.blob));
          } catch {
            /* gone */
          }
        }
      }
      writeIndex(keep);
    },

    copyTo(sessionId) {
      if (!fs.existsSync(dir)) return;
      const target = path.join(checkpointsRoot(stateDir), sessionId);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.cpSync(dir, target, { recursive: true });
    },
  };
  return store;
}

/**
 * Wrap a file tool so it snapshots its target file before changing it. `getTurn` gives the user
 * prompt the change belongs to (undefined: no snapshot), `getStore` the live session's store.
 */
export function withCheckpoints(tool: Tool, getStore: () => CheckpointStore | undefined, getTurn: () => PromptRef | undefined): Tool {
  const field = FILE_EDIT_TOOLS[tool.name];
  if (!field) return tool;
  return {
    ...tool,
    async call(input, ctx) {
      const raw = input?.[field];
      const store = getStore();
      const turn = getTurn();
      if (typeof raw === 'string' && raw.trim() && store && turn) {
        try {
          store.snapshot(turn, path.resolve(ctx.getCwd(), raw));
        } catch {
          /* a failed snapshot must not block the edit */
        }
      }
      return tool.call(input, ctx);
    },
  };
}

/** Remove checkpoint folders untouched for more than `days` days. Never throws. */
export function cleanupCheckpoints(stateDir: string, days = 30): number {
  if (!Number.isFinite(days) || days <= 0) return 0;
  const root = checkpointsRoot(stateDir);
  const cutoff = Date.now() - days * 86_400_000;
  let removed = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return 0;
  }
  for (const n of names) {
    const d = path.join(root, n);
    try {
      const idx = path.join(d, 'index.jsonl');
      const st = fs.statSync(fs.existsSync(idx) ? idx : d);
      if (st.mtimeMs < cutoff) {
        fs.rmSync(d, { recursive: true, force: true });
        removed++;
      }
    } catch {
      /* raced */
    }
  }
  return removed;
}
