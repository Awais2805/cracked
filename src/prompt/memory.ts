import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config, Tool, ToolResult } from '../types.js';

/** How many `@path` hops an import chain may take (a file imported by an imported file is 2). */
export const MAX_IMPORT_DEPTH = 5;
/** Instruction file names looked for in each directory, in load order. */
export const INSTRUCTION_NAMES = ['CRACKED.md', path.join('.cracked', 'CRACKED.md'), 'CRACKED.local.md'] as const;

export type MemoryKind = 'user' | 'project' | 'local' | 'nested' | 'import' | 'auto';

export interface MemoryFile {
  path: string;
  content: string;
  kind: MemoryKind;
  /** for imports: the file whose `@path` pulled this one in */
  importedFrom?: string;
}

type MemConfig = Pick<Config, 'cwd' | 'homeDir' | 'stateDir' | 'systemPromptFile'> & { projectRoot?: string };

function readIfFile(file: string): string | undefined {
  try {
    if (!fs.statSync(file).isFile()) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** User memory: instructions that apply to every project (`~/.cracked/agent/CRACKED.md`). */
export function userMemoryPath(config: Pick<Config, 'stateDir'>): string {
  return path.join(config.stateDir, 'CRACKED.md');
}

/**
 * The `@path` references in a memory file, in order. A reference starts a word (`@` at the start of
 * a line or after whitespace, so e-mail addresses do not count) and is ignored inside fenced code
 * blocks and inline code spans.
 */
export function importRefs(content: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of content.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const noCode = line.replace(/`[^`]*`/g, ' ');
    const re = /(^|\s)@([^\s`]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(noCode))) {
      const ref = m[2]!.replace(/[),.;:!?]+$/, '');
      if (ref) out.push(ref);
    }
  }
  return out;
}

function resolveRef(ref: string, fromFile: string): string {
  if (ref === '~' || ref.startsWith('~/')) return path.join(os.homedir(), ref.slice(1));
  return path.resolve(path.dirname(fromFile), ref);
}

/**
 * The files a memory file imports, depth first, each directly after the file that imports it.
 * `seen` holds real paths already loaded (cycles and repeats are skipped); missing files and
 * references that are not files (an `@mention` of a person, say) are ignored.
 */
export function expandImports(file: string, content: string, seen: Set<string>, depth = 1): MemoryFile[] {
  if (depth > MAX_IMPORT_DEPTH) return [];
  const out: MemoryFile[] = [];
  for (const ref of importRefs(content)) {
    const target = resolveRef(ref, file);
    const real = realOrResolved(target);
    if (seen.has(real)) continue;
    const body = readIfFile(target);
    if (body === undefined) continue;
    seen.add(real);
    out.push({ path: target, content: body, kind: 'import', importedFrom: file });
    out.push(...expandImports(target, body, seen, depth + 1));
  }
  return out;
}

/** `/` first, the given directory last. */
function ancestorsDownTo(dir: string): string[] {
  const dirs: string[] = [];
  let d = path.resolve(dir);
  for (;;) {
    dirs.unshift(d);
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return dirs;
}

function dirFiles(dir: string, kindOf: (name: string) => MemoryKind, seen: Set<string>, exclude: string[]): MemoryFile[] {
  const out: MemoryFile[] = [];
  for (const rel of INSTRUCTION_NAMES) {
    const file = path.join(dir, rel);
    const content = readIfFile(file);
    if (content === undefined || !content.trim()) continue;
    const real = realOrResolved(file);
    if (seen.has(real) || exclude.includes(real)) continue;
    seen.add(real);
    out.push({ path: file, content, kind: kindOf(rel) });
    out.push(...expandImports(file, content, seen));
  }
  return out;
}

/**
 * Every instruction file loaded at session start, lowest priority first: user memory, then the
 * project files from `/` down to the cwd (`CRACKED.md`, `.cracked/CRACKED.md`, `CRACKED.local.md`
 * in each directory), each followed by the files it imports. The base prompt is never included.
 * `seen` (real paths) is filled in, so the caller can skip these files later.
 */
export function startupMemoryFiles(config: MemConfig, seen: Set<string> = new Set()): MemoryFile[] {
  const exclude = [config.systemPromptFile, path.join(config.homeDir, 'CRACKED.md')].map(realOrResolved);
  const out: MemoryFile[] = [];
  const user = userMemoryPath(config);
  const userBody = readIfFile(user);
  const userReal = realOrResolved(user);
  if (userBody !== undefined && userBody.trim() && !exclude.includes(userReal)) {
    seen.add(userReal);
    out.push({ path: user, content: userBody, kind: 'user' });
    out.push(...expandImports(user, userBody, seen));
  }
  const kindOf = (rel: string): MemoryKind => (rel === 'CRACKED.local.md' ? 'local' : 'project');
  for (const d of ancestorsDownTo(config.cwd)) out.push(...dirFiles(d, kindOf, seen, exclude));
  return out;
}

/**
 * Instruction files in the directories between the cwd (exclusive) and `file`'s directory
 * (inclusive) that are not in `seen` yet. Used when a tool reads a file in a subdirectory, so that
 * directory's own CRACKED.md is loaded on demand. Files outside the cwd load nothing.
 */
export function nestedMemoryFor(file: string, cwd: string, seen: Set<string>): MemoryFile[] {
  const root = path.resolve(cwd);
  const dir = path.dirname(path.resolve(root, file));
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return [];
  const out: MemoryFile[] = [];
  let d = root;
  for (const part of rel.split(path.sep)) {
    d = path.join(d, part);
    out.push(...dirFiles(d, () => 'nested', seen, []));
  }
  return out;
}

/** The text block that carries on-demand memory to the model inside a tool result. */
export function nestedMemoryText(files: MemoryFile[]): string {
  return [
    '<project-instructions>',
    'Instructions for the directory you just read from. Follow them while working on files there; they take priority over general guidance.',
    ...files.map((f) => `## ${f.path}${f.importedFrom ? ` (imported by ${f.importedFrom})` : ''}\n${f.content.trimEnd()}`),
    '</project-instructions>',
  ].join('\n\n');
}

/**
 * Wrap a file-reading tool (Read) so that a successful read in a subdirectory of the cwd appends
 * that directory's instruction files, once per session. `seen` is the live per-session set.
 */
export function withNestedMemory(tool: Tool, getSeen: () => Set<string>, getCwd: () => string): Tool {
  return {
    ...tool,
    async call(input, ctx) {
      const result = await tool.call(input, ctx);
      const file = typeof input?.file_path === 'string' ? input.file_path : undefined;
      if (result.isError || !file) return result;
      let files: MemoryFile[] = [];
      try {
        files = nestedMemoryFor(path.resolve(ctx.getCwd(), file), getCwd(), getSeen());
      } catch {
        return result;
      }
      if (!files.length) return result;
      const extra = nestedMemoryText(files);
      const content: ToolResult['content'] =
        typeof result.content === 'string' ? `${result.content}\n\n${extra}` : [...result.content, { type: 'text', text: extra }];
      return { ...result, content };
    },
  };
}

// ───────────────────────────── quick add (`#`) ─────────────────────────────

export type MemoryTarget = 'project' | 'local' | 'user' | 'auto';

/** The file a quick-add note goes to for each target. */
export function memoryTargetPath(config: MemConfig, target: MemoryTarget, autoMemoryPath: string): string {
  const root = config.projectRoot ?? config.cwd;
  switch (target) {
    case 'project':
      return path.join(root, 'CRACKED.md');
    case 'local':
      return path.join(root, 'CRACKED.local.md');
    case 'user':
      return userMemoryPath(config);
    case 'auto':
      return autoMemoryPath;
  }
}

/**
 * Append `note` as a bullet to the memory file for `target`, creating the file (and its directory)
 * when needed. Personal files (local, user, auto) are created readable only by the owner.
 * Returns the file path.
 */
export function addMemoryNote(config: MemConfig, note: string, target: MemoryTarget, autoMemoryPath: string): string {
  const text = note.trim().replace(/^#+\s*/, '').trim().replace(/\s*\n\s*/g, ' ');
  if (!text) throw new Error('empty note');
  const file = memoryTargetPath(config, target, autoMemoryPath);
  const personal = target !== 'project';
  let prefix = '';
  const current = readIfFile(file);
  if (current === undefined) {
    fs.mkdirSync(path.dirname(file), { recursive: true, ...(personal && target !== 'local' ? { mode: 0o700 } : {}) });
    prefix = target === 'auto' ? '# Memory\n\n' : target === 'user' ? '# My preferences\n\n' : '# Project notes\n\n';
  } else if (current.length && !current.endsWith('\n')) {
    prefix = '\n';
  }
  fs.appendFileSync(file, `${prefix}- ${text}\n`, personal ? { mode: 0o600 } : undefined);
  return file;
}
