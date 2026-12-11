import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config, PermissionMode, Settings, TodoItem, ToolContext } from '../../src/types.js';

export function makeTempDir(prefix = 'cracked-test-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

export function makeConfig(cwd: string, overrides: Partial<Config> = {}, settings: Settings = {}): Config {
  return {
    appName: 'cracked',
    version: '0.0.0-test',
    apiUrl: 'http://127.0.0.1:9',
    apiKey: '',
    homeDir: path.join(cwd, '.home'),
    stateDir: path.join(cwd, '.state'),
    cwd,
    model: 'test-model',
    smallModel: 'test-small',
    effort: 'medium',
    models: [],
    settings,
    permissionMode: 'default' as PermissionMode,
    systemPromptFile: path.join(cwd, 'CRACKED.md'),
    verbose: false,
    printMode: true,
    ...overrides,
  };
}

export function makeCtx(cwd: string, extra: Partial<ToolContext> = {}, config?: Config): ToolContext & { cwdNow(): string; progress: string[] } {
  let current = cwd;
  let todos: TodoItem[] = [];
  const progress: string[] = [];
  const ctx = {
    config: config ?? makeConfig(cwd),
    getCwd: () => current,
    setCwd: (d: string) => {
      current = d;
    },
    signal: new AbortController().signal,
    readFileState: new Map<string, number>(),
    todos: { get: () => todos, set: (t: TodoItem[]) => (todos = t) },
    onProgress: (t: string) => progress.push(t),
    cwdNow: () => current,
    progress,
    ...extra,
  };
  return ctx as ToolContext & { cwdNow(): string; progress: string[] };
}

export function text(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b: any) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n');
  return String(content);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
