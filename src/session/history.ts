import fs from 'node:fs';
import path from 'node:path';

const MAX_ENTRIES = 200;
const CHUNK_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_CHARS = 10_000;

export interface PromptHistory {
  /** this project's prompts, oldest first, newest last (at most 200) */
  load(): string[];
  append(entry: string): void;
}

/**
 * Calls `visit` on each complete line of `file`, newest first, reading backwards in chunks so a long
 * shared file (other projects append to it too) never hides this project's older prompts.
 * Stops when `visit` returns false, at the start of the file, or after MAX_SCAN_BYTES.
 */
function eachLineBackwards(file: string, visit: (line: string) => boolean): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    let pos = fs.fstatSync(fd).size;
    const stopAt = Math.max(0, pos - MAX_SCAN_BYTES);
    let carry = Buffer.alloc(0); // bytes of the line that straddles the chunk boundary
    while (pos > stopAt) {
      const start = Math.max(stopAt, pos - CHUNK_BYTES);
      const chunk = Buffer.alloc(pos - start);
      fs.readSync(fd, chunk, 0, chunk.length, start);
      pos = start;
      const buf = carry.length ? Buffer.concat([chunk, carry]) : chunk;
      let end = buf.length;
      for (let i = buf.length - 1; i >= 0; i--) {
        if (buf[i] !== 0x0a) continue;
        if (!visit(buf.subarray(i + 1, end).toString('utf8'))) return;
        end = i;
      }
      carry = buf.subarray(0, end);
    }
    // the first line of the file is complete; a line cut by MAX_SCAN_BYTES is not
    if (pos === 0 && carry.length) visit(carry.toString('utf8'));
  } catch {
    /* missing or unreadable file: no history */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** true when the file is non-empty and its last byte is not a newline (a torn write) */
function endsMidLine(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return false;
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    return b[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const code = s.charCodeAt(max - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max); // don't split a surrogate pair
}

/** Up-arrow prompt history in `<stateDir>/history.jsonl` as {display, project, ts} lines. */
export function createPromptHistory(stateDir: string, cwd: string = process.cwd()): PromptHistory {
  const file = path.join(stateDir, 'history.jsonl');
  const project = path.resolve(cwd);
  return {
    load(): string[] {
      const newestFirst: string[] = [];
      eachLineBackwards(file, (line) => {
        if (!line.trim()) return true;
        try {
          const rec = JSON.parse(line);
          if (rec?.project !== project || typeof rec.display !== 'string' || !rec.display) return true;
          if (newestFirst[newestFirst.length - 1] === rec.display) return true; // collapse immediate repeats
          newestFirst.push(rec.display);
        } catch {
          /* skip torn lines */
        }
        return newestFirst.length < MAX_ENTRIES;
      });
      return newestFirst.reverse();
    },
    append(entry: string): void {
      const display = entry.trim();
      if (!display) return;
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        const rec = { display: truncate(display, MAX_ENTRY_CHARS), project, ts: Date.now() };
        // a torn last line (crash mid-write) must not swallow this record too
        const lead = endsMidLine(file) ? '\n' : '';
        fs.appendFileSync(file, lead + JSON.stringify(rec) + '\n', { mode: 0o600 });
      } catch {
        /* history is best effort */
      }
    },
  };
}
