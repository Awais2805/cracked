import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from '../config/paths.js';

const SHELL_TIMEOUT_MS = 30_000;
const MAX_INLINE_BYTES = 256 * 1024;
const MAX_SHELL_OUTPUT = 100_000;

/** Placeholders third-party plugin files use for their own install directory. */
const PLUGIN_ROOT_PLACEHOLDERS = ['${CLAUDE_PLUGIN_ROOT}', '${CRACKED_PLUGIN_ROOT}', '$CLAUDE_PLUGIN_ROOT', '$CRACKED_PLUGIN_ROOT'];

/** Replace the plugin-root placeholders with the actual directory. */
export function expandPluginRoot(text: string, root: string | undefined): string {
  if (!root) return text;
  let out = text;
  for (const p of PLUGIN_ROOT_PLACEHOLDERS) out = out.split(p).join(root);
  return out;
}

/** Split an argument string like a shell would (quotes group words, backslash escapes). */
export function splitArgs(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | undefined;
  let has = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === '\\' && quote === '"' && i + 1 < input.length) cur += input[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < input.length) {
      cur += input[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

/** Substitute $ARGUMENTS and $1..$9. Without any placeholder, non-empty args are appended. */
export function substituteArguments(body: string, args: string): string {
  const trimmed = args.trim();
  const positional = splitArgs(trimmed);
  let used = false;
  // one pass, so placeholders inside the inserted arguments are left as typed
  let out = body.replace(/\$ARGUMENTS\b|\$([1-9])(?![0-9])/g, (_m, d: string | undefined) => {
    used = true;
    return d === undefined ? trimmed : (positional[Number(d) - 1] ?? '');
  });
  if (!used && trimmed) out = `${out.trimEnd()}\n\nARGUMENTS: ${trimmed}`;
  return out;
}

function fenceFor(content: string): string {
  let longest = 2;
  for (const m of content.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(longest + 1);
}

function runShell(cmd: string, cwd: string): Promise<string> {
  return new Promise((resolve) => {
    const child = execFile(
      'sh',
      ['-c', cmd],
      { cwd, timeout: SHELL_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, encoding: 'utf8', env: process.env },
      (err, stdout, stderr) => {
        let out = `${stdout ?? ''}${stderr ? (stdout ? '\n' : '') + stderr : ''}`.trimEnd();
        if (out.length > MAX_SHELL_OUTPUT) out = out.slice(0, MAX_SHELL_OUTPUT) + '\n... (output truncated)';
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string };
          if (e.killed || e.signal === 'SIGTERM') out += `${out ? '\n' : ''}[command timed out after ${SHELL_TIMEOUT_MS / 1000}s]`;
          else if (typeof e.code === 'number') out += `${out ? '\n' : ''}[exit code ${e.code}]`;
          else out += `${out ? '\n' : ''}[failed to run: ${e.message}]`;
        }
        resolve(out);
      },
    );
    // no input: a command that reads stdin gets EOF instead of waiting for the timeout
    child.stdin?.end();
  });
}

function inlineFile(ref: string, cwd: string): string | undefined {
  const candidates = [ref];
  const stripped = ref.replace(/[.,;:!?)\]}]+$/, '');
  if (stripped && stripped !== ref) candidates.push(stripped);
  for (const cand of candidates) {
    const abs = path.resolve(cwd, expandHome(cand));
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    const trailing = ref.slice(cand.length);
    if (st.isDirectory()) {
      let entries: string[] = [];
      try {
        entries = fs
          .readdirSync(abs, { withFileTypes: true })
          .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
          .sort();
      } catch {
        /* unreadable */
      }
      const body = entries.slice(0, 500).join('\n') + (entries.length > 500 ? `\n... (${entries.length - 500} more)` : '');
      return `\`${cand}\` (directory listing):\n\`\`\`\n${body}\n\`\`\`\n${trailing}`;
    }
    if (!st.isFile()) continue;
    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.subarray(0, 8000).includes(0)) return `\`${cand}\` (binary file, ${st.size} bytes, not inlined)${trailing}`;
    let text = buf.subarray(0, MAX_INLINE_BYTES).toString('utf8');
    if (buf.length > MAX_INLINE_BYTES) text += `\n... (truncated, ${buf.length} bytes total)`;
    const fence = fenceFor(text);
    const lang = path.extname(abs).slice(1);
    return `\`${cand}\`:\n${fence}${lang}\n${text.replace(/\n$/, '')}\n${fence}\n${trailing}`;
  }
  return undefined;
}

/**
 * Expand a command template: plugin root placeholders, $ARGUMENTS / $1..$9, then in one pass
 * !`shell command` (output inlined) and @path references (file contents inlined). Inserted
 * text is never rescanned, so file contents and command output cannot trigger further expansion.
 */
export async function renderTemplate(body: string, args: string, cwd: string, pluginRoot?: string): Promise<string> {
  const text = substituteArguments(expandPluginRoot(body, pluginRoot), args);
  const re = /!`([^`\n]+)`|(^|[\s(])@("[^"\n]+"|[^\s`'"()<>]+)/gm;
  let out = '';
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    out += text.slice(last, idx);
    last = idx + m[0].length;
    if (m[1] !== undefined) {
      out += await runShell(m[1], cwd);
      continue;
    }
    const prefix = m[2] ?? '';
    let ref = m[3]!;
    if (ref.startsWith('"') && ref.endsWith('"')) ref = ref.slice(1, -1);
    const inlined = inlineFile(ref, cwd);
    out += inlined !== undefined ? `${prefix}${inlined}` : m[0];
  }
  out += text.slice(last);
  return out;
}
