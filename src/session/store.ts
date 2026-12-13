import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../config/paths.js';
import { projectSlug } from '../prompt/system.js';
import type { Message, SessionMeta, SessionStore, TodoItem } from '../types.js';

const TITLE_MAX = 80;
const HEAD_CHUNK = 64 * 1024;
/** temp files from writeFileAtomic (`.<id>.jsonl.<pid>.<ms>.<rand>.tmp`) that a crash left behind */
const ORPHAN_TMP = /^\..+\.jsonl\.\d+\.\d+\.[a-z0-9]*\.tmp$/;
/** a temp file older than this cannot belong to a save still in flight */
const ORPHAN_AGE_MS = 60 * 60 * 1000;

interface MetaRecord extends Omit<SessionMeta, 'path'> {
  type: 'meta';
  version: 1;
}

export interface SessionStoreExt extends SessionStore {
  /** absolute path of the transcript file for an id (it may not exist yet) */
  pathFor(id: string): string | undefined;
  /** resolve a full id from a unique prefix, searching every project */
  resolveId(idOrPrefix: string, cwd?: string): string | undefined;
  /** delete sessions older than `days`; returns how many were removed */
  cleanup(days: number): number;
  /** the full metadata record of a session (todos included) */
  meta(id: string): SessionMeta | undefined;
  /** give a session a title of the user's choosing */
  rename(id: string, title: string): void;
  /** copy a saved session (transcript, todos, title) to a new id and return that id */
  fork(id: string, cwd?: string): string;
  /**
   * Mark a session as open in this process. Returns false when another live cracked process holds
   * it (two writers would overwrite each other's transcript). A lock left by a dead process is taken over.
   */
  claim(id: string): boolean;
  /** drop this process's claim on a session */
  release(id: string): void;
  /** pid of the live process holding a session, if it is not this one */
  heldBy(id: string): number | undefined;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/** claims of this process, released on exit */
const claimed = new Set<string>();
let exitHook = false;

function sessionsRoot(stateDir: string): string {
  return path.join(stateDir, 'sessions');
}

function textOf(m: Message): string {
  if (typeof m.content === 'string') return m.content;
  return m.content
    // hook context appended to the prompt is not part of what the user typed
    .map((b) => (b.type === 'text' && !b.text.startsWith('<hook-context') ? b.text : ''))
    .filter(Boolean)
    .join(' ');
}

/** The first real user prompt (not a tool result), collapsed to one line. */
export function titleFrom(messages: Message[]): string {
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const t = textOf(m).replace(/\s+/g, ' ').trim();
    if (!t) continue;
    return t.length > TITLE_MAX ? t.slice(0, TITLE_MAX - 1) + '…' : t;
  }
  return '';
}

/** Read the first line of a file without reading the whole thing. */
function readFirstLine(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    let acc = '';
    const buf = Buffer.alloc(HEAD_CHUNK);
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) return acc || undefined;
      acc += buf.toString('utf8', 0, n);
      const nl = acc.indexOf('\n');
      if (nl >= 0) return acc.slice(0, nl);
      pos += n;
      if (pos > 16 * HEAD_CHUNK) return undefined; // a meta line is never this long
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readMeta(file: string): SessionMeta | undefined {
  const line = readFirstLine(file);
  if (!line) return undefined;
  try {
    const rec = JSON.parse(line);
    if (rec?.type !== 'meta' || typeof rec.id !== 'string') return undefined;
    return {
      id: rec.id,
      cwd: String(rec.cwd ?? ''),
      title: String(rec.title ?? ''),
      createdAt: String(rec.createdAt ?? ''),
      updatedAt: String(rec.updatedAt ?? rec.createdAt ?? ''),
      messageCount: Number(rec.messageCount ?? 0),
      model: String(rec.model ?? ''),
      path: file,
      ...(Array.isArray(rec.todos) && rec.todos.length ? { todos: rec.todos as TodoItem[] } : {}),
      ...(typeof rec.forkedFrom === 'string' ? { forkedFrom: rec.forkedFrom } : {}),
      ...(rec.customTitle === true ? { customTitle: true } : {}),
    };
  } catch {
    return undefined;
  }
}

export function createSessionStore(stateDir: string): SessionStoreExt {
  const root = sessionsRoot(stateDir);
  /** sessions known to this process: id -> {file, meta} */
  const known = new Map<string, { file: string; meta: Omit<SessionMeta, 'path'> }>();

  const projectDirs = (): string[] => {
    try {
      return fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => path.join(root, d.name));
    } catch {
      return [];
    }
  };

  const findFile = (id: string): string | undefined => {
    const k = known.get(id);
    if (k && fs.existsSync(k.file)) return k.file;
    for (const dir of projectDirs()) {
      const f = path.join(dir, `${id}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
    return k?.file;
  };

  /** `<id>.lock` beside the transcript (the directory follows the session's cwd) */
  const lockPath = (id: string): string => {
    const file = findFile(id) ?? path.join(root, projectSlug(process.cwd()), `${id}.jsonl`);
    return file.replace(/\.jsonl$/, '.lock');
  };

  const listDir = (dir: string): SessionMeta[] => {
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
    } catch {
      return [];
    }
    const out: SessionMeta[] = [];
    for (const n of names) {
      const meta = readMeta(path.join(dir, n));
      if (meta) out.push(meta);
    }
    return out;
  };

  const store: SessionStoreExt = {
    create(cwd: string): string {
      const id = randomUUID();
      const now = new Date().toISOString();
      const abs = path.resolve(cwd);
      known.set(id, {
        file: path.join(root, projectSlug(abs), `${id}.jsonl`),
        meta: { id, cwd: abs, title: '', createdAt: now, updatedAt: now, messageCount: 0, model: '' },
      });
      return id;
    },

    save(id: string, messages: Message[], meta?: Partial<SessionMeta>): void {
      let entry = known.get(id);
      if (!entry) {
        const existingFile = findFile(id);
        const existing = existingFile ? readMeta(existingFile) : undefined;
        const cwd = path.resolve(meta?.cwd ?? existing?.cwd ?? process.cwd());
        const now = new Date().toISOString();
        entry = {
          file: existingFile ?? path.join(root, projectSlug(cwd), `${id}.jsonl`),
          meta: existing
            ? { ...existing }
            : { id, cwd, title: '', createdAt: now, updatedAt: now, messageCount: 0, model: '' },
        };
        delete (entry.meta as Partial<SessionMeta>).path;
        known.set(id, entry);
      }
      // a session keeps the cwd it was created in (it decides where the file lives and which
      // directory lists it), even when it is resumed from another directory
      const { path: _ignored, cwd: _cwd, ...rest } = meta ?? {};
      const m = entry.meta;
      Object.assign(m, rest, { id });
      m.updatedAt = new Date().toISOString();
      m.messageCount = messages.length;
      // the title is the first prompt; once set it survives compaction, which replaces that prompt
      if (!meta?.title) m.title = m.title || titleFrom(messages);
      if (Array.isArray(m.todos) && !m.todos.length) delete m.todos;
      const record: MetaRecord = { type: 'meta', version: 1, ...m };
      const lines = [JSON.stringify(record), ...messages.map((message) => JSON.stringify({ type: 'message', message }))];
      // transcripts can hold secrets: keep new session dirs private to the owner
      fs.mkdirSync(path.dirname(entry.file), { recursive: true, mode: 0o700 });
      writeFileAtomic(entry.file, lines.join('\n') + '\n', 0o600);
    },

    load(id: string): Message[] {
      const file = findFile(id);
      if (!file || !fs.existsSync(file)) throw new Error(`session not found: ${id}`);
      const messages: Message[] = [];
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          const content = rec?.message?.content;
          if (rec?.type === 'message' && (rec.message?.role === 'user' || rec.message?.role === 'assistant') && (typeof content === 'string' || Array.isArray(content))) {
            messages.push(rec.message as Message);
          } else if (rec?.type === 'meta' && !known.has(id)) {
            const meta = readMeta(file);
            if (meta) {
              const { path: _p, ...m } = meta;
              known.set(id, { file, meta: m });
            }
          }
        } catch {
          /* a torn line: skip it */
        }
      }
      return messages;
    },

    list(cwd?: string): SessionMeta[] {
      let metas: SessionMeta[];
      if (cwd) {
        // different directories can share a slug ("/a/b-c" and "/a-b/c"), so check the recorded cwd
        const abs = path.resolve(cwd);
        metas = listDir(path.join(root, projectSlug(abs))).filter((m) => !m.cwd || path.resolve(m.cwd) === abs);
      } else {
        metas = projectDirs().flatMap(listDir);
      }
      return metas.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    },

    latest(cwd: string): SessionMeta | undefined {
      return store.list(cwd).find((m) => m.messageCount > 0);
    },

    pathFor(id: string): string | undefined {
      return findFile(id);
    },

    resolveId(idOrPrefix: string, cwd?: string): string | undefined {
      const q = idOrPrefix.trim().toLowerCase(); // ids are lower-case UUIDs; the CLI accepts any case
      if (!q) return undefined;
      const pools = cwd ? [store.list(cwd), store.list()] : [store.list()];
      for (const pool of pools) {
        const exact = pool.find((m) => m.id === q);
        if (exact) return exact.id;
        const matches = pool.filter((m) => m.id.startsWith(q));
        if (matches.length === 1) return matches[0]!.id;
        if (matches.length > 1) return undefined; // ambiguous
      }
      return undefined;
    },

    meta(id: string): SessionMeta | undefined {
      const file = findFile(id);
      const k = known.get(id);
      if (k && file) return { ...k.meta, path: file };
      return file ? readMeta(file) : undefined;
    },

    rename(id: string, title: string): void {
      const t = title.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
      if (!t) throw new Error('empty title');
      const file = findFile(id);
      const messages = file && fs.existsSync(file) ? store.load(id) : [];
      store.save(id, messages, { title: t, customTitle: true });
    },

    fork(id: string, cwd?: string): string {
      const src = store.meta(id);
      if (!src) throw new Error(`session not found: ${id}`);
      const messages = store.load(id);
      const newId = store.create(cwd ?? src.cwd);
      const title = src.title ? `${src.title.slice(0, TITLE_MAX - 7)} (fork)` : '';
      store.save(newId, messages, {
        model: src.model,
        forkedFrom: id,
        ...(title ? { title } : {}),
        ...(src.todos ? { todos: src.todos } : {}),
      });
      return newId;
    },

    claim(id: string): boolean {
      if (store.heldBy(id) !== undefined) return false;
      const file = lockPath(id);
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        writeFileAtomic(file, String(process.pid), 0o600);
      } catch {
        return true; // locking is best effort; an unwritable dir also fails the save, which warns
      }
      claimed.add(file);
      if (!exitHook) {
        exitHook = true;
        process.once('exit', () => {
          for (const f of claimed) {
            try {
              if (fs.readFileSync(f, 'utf8').trim() === String(process.pid)) fs.unlinkSync(f);
            } catch {
              /* gone */
            }
          }
        });
      }
      return true;
    },

    release(id: string): void {
      const file = lockPath(id);
      claimed.delete(file);
      try {
        if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.unlinkSync(file);
      } catch {
        /* not held */
      }
    },

    heldBy(id: string): number | undefined {
      try {
        const pid = Number(fs.readFileSync(lockPath(id), 'utf8').trim());
        return pid !== process.pid && pidAlive(pid) ? pid : undefined;
      } catch {
        return undefined;
      }
    },

    cleanup(days: number): number {
      if (!Number.isFinite(days) || days <= 0) return 0;
      const cutoff = Date.now() - days * 86_400_000;
      const tmpCutoff = Math.max(cutoff, Date.now() - ORPHAN_AGE_MS);
      let removed = 0;
      for (const dir of projectDirs()) {
        let names: string[] = [];
        try {
          names = fs.readdirSync(dir);
        } catch {
          continue;
        }
        for (const n of names) {
          const orphan = ORPHAN_TMP.test(n);
          if (n.endsWith('.lock')) {
            // a lock whose transcript is gone and whose process is dead
            const f = path.join(dir, n);
            try {
              if (!fs.existsSync(f.replace(/\.lock$/, '.jsonl')) && !pidAlive(Number(fs.readFileSync(f, 'utf8').trim()))) fs.unlinkSync(f);
            } catch {
              /* raced */
            }
            continue;
          }
          if (!orphan && !n.endsWith('.jsonl')) continue;
          const f = path.join(dir, n);
          try {
            if (fs.statSync(f).mtimeMs < (orphan ? tmpCutoff : cutoff)) {
              fs.unlinkSync(f);
              if (!orphan) removed++;
            }
          } catch {
            /* raced with another process */
          }
        }
        try {
          if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
        } catch {
          /* not empty or gone */
        }
      }
      return removed;
    },
  };
  return store;
}

/** Remove sessions older than `days` (default 30). Never throws. */
export function cleanupSessions(stateDir: string, days = 30): number {
  try {
    return createSessionStore(stateDir).cleanup(days);
  } catch {
    return 0;
  }
}
