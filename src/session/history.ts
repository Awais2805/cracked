import fs from 'node:fs';
import path from 'node:path';

const MAX_ENTRIES = 200;
const TAIL_BYTES = 2 * 1024 * 1024;
const MAX_ENTRY_CHARS = 10_000;

export interface PromptHistory {
  /** this project's prompts, oldest first, newest last (at most 200) */
  load(): string[];
  append(entry: string): void;
}

function readTail(file: string): string {
  let fd: number | undefined;
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - TAIL_BYTES);
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1); // drop the partial first line
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Up-arrow prompt history in `<stateDir>/history.jsonl` as {display, project, ts} lines. */
export function createPromptHistory(stateDir: string, cwd: string = process.cwd()): PromptHistory {
  const file = path.join(stateDir, 'history.jsonl');
  const project = path.resolve(cwd);
  return {
    load(): string[] {
      const out: string[] = [];
      for (const line of readTail(file).split('\n')) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec?.project !== project || typeof rec.display !== 'string' || !rec.display) continue;
          if (out[out.length - 1] === rec.display) continue; // collapse immediate repeats
          out.push(rec.display);
        } catch {
          /* skip torn lines */
        }
      }
      return out.slice(-MAX_ENTRIES);
    },
    append(entry: string): void {
      const display = entry.trim();
      if (!display) return;
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        const rec = { display: display.slice(0, MAX_ENTRY_CHARS), project, ts: Date.now() };
        fs.appendFileSync(file, JSON.stringify(rec) + '\n', { mode: 0o600 });
      } catch {
        /* history is best effort */
      }
    },
  };
}
