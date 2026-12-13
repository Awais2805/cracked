import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { builtinCommands } from '../../src/commands/builtins.js';
import {
  addMemoryNote,
  expandImports,
  importRefs,
  MAX_IMPORT_DEPTH,
  nestedMemoryFor,
  startupMemoryFiles,
  userMemoryPath,
  withNestedMemory,
} from '../../src/prompt/memory.js';
import { buildSystemPrompt, memoryFilePath } from '../../src/prompt/system.js';
import type { CommandContext, ExtensionRegistry, Tool, ToolContext } from '../../src/types.js';
import { fakeConfig, tmpDir, write } from './helpers.js';

const noExt: ExtensionRegistry = {
  skills: [],
  agents: [],
  commands: [],
  outputStyles: [],
  plugins: [],
  reload: async () => {},
} as unknown as ExtensionRegistry;

function setup() {
  const homeDir = tmpDir('cracked-home-');
  const root = tmpDir('cracked-repo-');
  fs.mkdirSync(path.join(root, '.git'));
  const cwd = path.join(root, 'pkg');
  fs.mkdirSync(cwd);
  const config = fakeConfig({ homeDir, cwd, projectRoot: root });
  return { homeDir, root, cwd, config };
}

describe('parity memory: loading', () => {
  it('loads user memory first, then project files from the root down, plus .local', async () => {
    const { root, cwd, config } = setup();
    write(userMemoryPath(config), 'USER-PREF');
    write(path.join(root, 'CRACKED.md'), 'ROOT-RULES');
    write(path.join(root, 'CRACKED.local.md'), 'ROOT-LOCAL');
    write(path.join(cwd, '.cracked', 'CRACKED.md'), 'PKG-HIDDEN');
    write(config.systemPromptFile, 'BASE');
    const files = startupMemoryFiles(config);
    expect(files.map((f) => f.kind)).toEqual(['user', 'project', 'local', 'project']);
    const prompt = await buildSystemPrompt(config, noExt, []);
    const order = ['BASE', '# User instructions', 'USER-PREF', '# Project instructions', 'ROOT-RULES', 'ROOT-LOCAL', 'PKG-HIDDEN'];
    let at = -1;
    for (const marker of order) {
      const i = prompt.indexOf(marker);
      expect(i, marker).toBeGreaterThan(at);
      at = i;
    }
  });

  it('never treats the base prompt as memory, even when cwd is the home directory', () => {
    const homeDir = tmpDir();
    const userHome = path.dirname(homeDir);
    const config = fakeConfig({ homeDir, cwd: userHome, systemPromptFile: path.join(homeDir, 'CRACKED.md') });
    write(config.systemPromptFile, 'BASE');
    expect(startupMemoryFiles(config).some((f) => f.content === 'BASE')).toBe(false);
  });
});

describe('parity memory: @imports', () => {
  it('finds references outside code, ignoring e-mail addresses', () => {
    const md = ['See @docs/a.md and @~/x.md.', 'mail me: me@example.com', '`@not/this.md`', '```', '@nor/this.md', '```', '@./b.md'].join('\n');
    expect(importRefs(md)).toEqual(['docs/a.md', '~/x.md', './b.md']);
  });

  it('resolves relative to the importing file, nests, and stops cycles', () => {
    const dir = tmpDir();
    const a = write(path.join(dir, 'CRACKED.md'), 'top @sub/b.md');
    write(path.join(dir, 'sub', 'b.md'), 'B imports @c.md and @../CRACKED.md');
    write(path.join(dir, 'sub', 'c.md'), 'C imports @b.md');
    const seen = new Set([fs.realpathSync(a)]);
    const out = expandImports(a, fs.readFileSync(a, 'utf8'), seen);
    expect(out.map((f) => path.relative(dir, f.path))).toEqual([path.join('sub', 'b.md'), path.join('sub', 'c.md')]);
    expect(out[1]!.importedFrom).toBe(path.join(dir, 'sub', 'b.md'));
  });

  it(`follows at most ${MAX_IMPORT_DEPTH} hops`, () => {
    const dir = tmpDir();
    for (let i = 0; i < 10; i++) write(path.join(dir, `f${i}.md`), `level ${i} @f${i + 1}.md`);
    const top = path.join(dir, 'f0.md');
    const out = expandImports(top, fs.readFileSync(top, 'utf8'), new Set([top]));
    expect(out.map((f) => path.basename(f.path))).toEqual(['f1.md', 'f2.md', 'f3.md', 'f4.md', 'f5.md']);
  });

  it('imported files reach the system prompt', async () => {
    const { root, config } = setup();
    write(path.join(root, 'CRACKED.md'), 'rules: @docs/style.md');
    write(path.join(root, 'docs', 'style.md'), 'IMPORTED-STYLE');
    const prompt = await buildSystemPrompt(config, noExt, []);
    expect(prompt).toContain('IMPORTED-STYLE');
    expect(prompt).toContain('(imported by');
  });
});

describe('parity memory: nested directories on demand', () => {
  it('returns subdirectory files between the cwd and the read file, once', () => {
    const { cwd } = setup();
    write(path.join(cwd, 'src', 'CRACKED.md'), 'SRC');
    write(path.join(cwd, 'src', 'deep', 'CRACKED.local.md'), 'DEEP');
    const seen = new Set<string>();
    const first = nestedMemoryFor(path.join(cwd, 'src', 'deep', 'x.ts'), cwd, seen);
    expect(first.map((f) => f.content)).toEqual(['SRC', 'DEEP']);
    expect(nestedMemoryFor(path.join(cwd, 'src', 'y.ts'), cwd, seen)).toEqual([]);
    expect(nestedMemoryFor('/etc/passwd', cwd, new Set())).toEqual([]);
    expect(nestedMemoryFor(path.join(cwd, 'top.ts'), cwd, new Set())).toEqual([]);
  });

  it('the Read wrapper appends them to the tool result', async () => {
    const { cwd } = setup();
    write(path.join(cwd, 'lib', 'CRACKED.md'), 'LIB-RULES');
    const fakeRead: Tool = {
      name: 'Read',
      description: '',
      inputSchema: {},
      isReadOnly: () => true,
      renderCall: () => 'Read',
      call: async () => ({ content: 'file body' }),
    };
    const seen = new Set<string>();
    const wrapped = withNestedMemory(fakeRead, () => seen, () => cwd);
    const ctx = { getCwd: () => cwd } as unknown as ToolContext;
    const r1 = await wrapped.call({ file_path: 'lib/a.ts' }, ctx);
    expect(r1.content).toContain('file body');
    expect(r1.content).toContain('LIB-RULES');
    const r2 = await wrapped.call({ file_path: 'lib/b.ts' }, ctx);
    expect(r2.content).toBe('file body');
  });
});

describe('parity memory: quick add and /memory', () => {
  it('addMemoryNote writes to each target, creating private files for personal targets', () => {
    const { root, config } = setup();
    const auto = memoryFilePath(config);
    const p = addMemoryNote(config, '# use pnpm', 'project', auto);
    expect(p).toBe(path.join(root, 'CRACKED.md'));
    expect(fs.readFileSync(p, 'utf8')).toBe('# Project notes\n\n- use pnpm\n');
    addMemoryNote(config, 'second\nline', 'project', auto);
    expect(fs.readFileSync(p, 'utf8')).toContain('- second line\n');
    const u = addMemoryNote(config, 'tabs please', 'user', auto);
    expect(u).toBe(userMemoryPath(config));
    expect(fs.statSync(u).mode & 0o777).toBe(0o600);
    const l = addMemoryNote(config, 'my local', 'local', auto);
    expect(l).toBe(path.join(root, 'CRACKED.local.md'));
    const a = addMemoryNote(config, 'auto fact', 'auto', auto);
    expect(a).toBe(auto);
    expect(fs.readFileSync(a, 'utf8')).toContain('- auto fact');
    expect(() => addMemoryNote(config, '  # ', 'project', auto)).toThrow();
  });

  it('/memory add saves and reloads; /memory lists kinds; /init names the root', async () => {
    const { root, config } = setup();
    let reloads = 0;
    const ctx = { config, reloadSystemPrompt: async () => void reloads++ } as unknown as CommandContext;
    const memory = builtinCommands().find((c) => c.name === 'memory')!;
    const r = await memory.run('add user prefer short answers', ctx);
    expect(r).toMatchObject({ type: 'text' });
    expect(fs.readFileSync(userMemoryPath(config), 'utf8')).toContain('- prefer short answers');
    expect(reloads).toBe(1);
    await memory.run('add keep tests green', ctx);
    expect(fs.readFileSync(path.join(root, 'CRACKED.md'), 'utf8')).toContain('- keep tests green');
    const list = (await memory.run('', ctx)) as { text: string };
    expect(list.text).toMatch(/user\s+.*agent\/CRACKED\.md/);
    expect(list.text).toMatch(/project\s+.*CRACKED\.md/);
    expect(list.text).toContain('auto');
    const init = builtinCommands().find((c) => c.name === 'init')!;
    const p = (await init.run('', ctx)) as { text: string };
    expect(p.text).toContain(`${root}/CRACKED.md`);
  });
});
