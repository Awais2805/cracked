import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/api/client.js', () => ({
  complete: vi.fn(async (req: any) => ({
    message: { role: 'assistant', content: [{ type: 'text', text: `digest(${req.model}): ${req.messages[0].content.includes('Hello page') ? 'saw page' : 'no page'}` }] },
    stopReason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  })),
}));

import { builtinTools, BUILTIN_TOOL_NAMES, setAgentCatalog, setSkillCatalog } from '../../src/tools/index.js';
import { parseDuckDuckGo, resolveResultUrl } from '../../src/tools/webSearch.js';
import { webFetchTool, clearWebFetchCache } from '../../src/tools/webFetch.js';
import type { AgentDef, SkillDef, SubagentRunOptions } from '../../src/types.js';
import { makeCtx, makeTempDir, text } from './helpers.js';

const dir = makeTempDir();

describe('builtinTools', () => {
  it('returns the tools in the documented order with sane metadata', () => {
    const tools = builtinTools();
    expect(tools.map((t) => t.name)).toEqual([...BUILTIN_TOOL_NAMES]);
    const safe = tools.filter((t) => t.isConcurrencySafe?.({ command: 'npm test' } as any)).map((t) => t.name);
    for (const n of ['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'Task', 'BashOutput']) expect(safe).toContain(n);
    for (const n of ['Edit', 'Write', 'MultiEdit']) expect(safe).not.toContain(n);
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(80);
      expect(t.inputSchema.type).toBe('object');
    }
  });

  it('Task and Skill descriptions list the catalog', async () => {
    const agents: AgentDef[] = [
      { name: 'Explore', description: 'Read-only search agent', tools: ['Read', 'Grep'], systemPrompt: '', source: 'builtin' },
      { name: 'general-purpose', description: 'Does anything', systemPrompt: '', source: 'builtin' },
    ];
    const skills: SkillDef[] = [
      { name: 'pdf-tools:pdf', description: 'Work with PDFs', path: '/s/pdf/SKILL.md', dir: '/s/pdf', source: 'plugin', load: async () => '---\n---\nDo PDF things.' },
    ];
    setAgentCatalog(agents);
    setSkillCatalog(skills);
    const tools = builtinTools();
    const task = tools.find((t) => t.name === 'Task')!;
    const skill = tools.find((t) => t.name === 'Skill')!;
    expect(task.description).toContain('- Explore: Read-only search agent (tools: Read, Grep)');
    expect(task.description).toContain('- general-purpose: Does anything (tools: all)');
    expect(skill.description).toContain('- pdf-tools:pdf: Work with PDFs');
    expect(task.renderCall({ subagent_type: 'Explore', description: 'find auth code', prompt: '' })).toBe('Task(Explore: find auth code)');

    // Skill lookup by suffix
    const ctx = makeCtx(dir);
    const r = await skill.call({ skill: 'pdf', args: 'file.pdf' }, ctx);
    expect(text(r.content)).toBe('Base directory for this skill: /s/pdf\n\n---\n---\nDo PDF things.\n\nARGUMENTS: file.pdf');
    expect((await skill.call({ skill: 'nope' }, ctx)).isError).toBe(true);

    // Task calls runSubagent and validates the type
    let seen: SubagentRunOptions | undefined;
    const tctx = makeCtx(dir, {
      runSubagent: async (o) => {
        seen = o;
        o.onEvent?.({ type: 'tool_start', id: '1', name: 'Grep', input: {}, label: 'Grep("auth")' });
        return 'found it in src/auth.ts';
      },
    });
    const tr = await task.call({ description: 'find auth', prompt: 'look', subagent_type: 'explore' }, tctx);
    expect(text(tr.content)).toBe('found it in src/auth.ts');
    expect(seen?.agentType).toBe('Explore');
    expect(tctx.progress).toContain('Grep("auth")');
    expect(task.validate!({ description: 'x', prompt: 'y', subagent_type: 'Nope' }, tctx)).toMatch(/Unknown subagent_type/);
    expect((await task.call({ description: 'x', prompt: 'y', subagent_type: 'Explore' }, makeCtx(dir))).isError).toBe(true);
  });

  it('TodoWrite stores todos and renders a checklist', async () => {
    const todo = builtinTools().find((t) => t.name === 'TodoWrite')!;
    const ctx = makeCtx(dir);
    const input = {
      todos: [
        { content: 'Write tests', status: 'completed', activeForm: 'Writing tests' },
        { content: 'Fix bug', status: 'in_progress', activeForm: 'Fixing bug' },
        { content: 'Ship', status: 'pending' },
      ],
    };
    expect(todo.validate!(input, ctx)).toBeUndefined();
    expect(todo.validate!({ todos: [{ content: '', status: 'pending' }] }, ctx)).toMatch(/content/);
    const r = await todo.call(input, ctx);
    expect(ctx.todos.get()).toHaveLength(3);
    expect(r.display?.body).toBe('[x] Write tests\n[~] Fixing bug\n[ ] Ship');
  });

  it('ExitPlanMode switches back to default mode', async () => {
    const exit = builtinTools().find((t) => t.name === 'ExitPlanMode')!;
    let mode: string | undefined;
    const ctx = makeCtx(dir, { setPermissionMode: (m) => (mode = m) });
    const req = (await exit.permissionRequest!({ plan: '1. do it' }, ctx)) as any;
    expect(req.title).toBe('Ready to code?');
    expect(req.detail).toBe('1. do it');
    const r = await exit.call({ plan: '1. do it' }, ctx);
    expect(text(r.content)).toMatch(/^Plan approved — proceed/);
    expect(mode).toBe('default');
  });
});

describe('WebSearch parsing', () => {
  it('extracts results and decodes redirect links', () => {
    const html = `
      <div class="result results_links results_links_deep web-result">
        <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1&amp;rut=abc">Example &amp; Docs</a></h2>
        <a class="result__snippet" href="x">The <b>best</b> docs&#x27; page</a>
      </div>
      <div class="result results_links web-result">
        <h2 class="result__title"><a rel="nofollow" class="result__a" href="https://vitest.dev/config/">Vitest Config</a></h2>
        <a class="result__snippet" href="https://vitest.dev/config/">Configure it</a>
      </div>`;
    const r = parseDuckDuckGo(html);
    expect(r).toEqual([
      { title: 'Example & Docs', url: 'https://example.com/docs?a=1', snippet: "The best docs' page" },
      { title: 'Vitest Config', url: 'https://vitest.dev/config/', snippet: 'Configure it' },
    ]);
    expect(resolveResultUrl('https://duckduckgo.com/y.js?ad_domain=x')).toBeNull();
  });
});

describe('WebFetch', () => {
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>t</title><script>evil()</script></head><body><h1>Hello page</h1><p>Some <b>bold</b> text.</p></body></html>');
      } else if (req.url === '/away') {
        res.writeHead(302, { location: 'https://other.example.org/x' });
        res.end();
      } else if (req.url === '/same') {
        res.writeHead(301, { location: '/page' });
        res.end();
      } else {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('nope');
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it('converts HTML to markdown, follows same-host redirects and reports cross-host ones', async () => {
    clearWebFetchCache();
    const ctx = makeCtx(dir);
    const r = await webFetchTool.call({ url: `${base}/same` }, ctx);
    const t = text(r.content);
    expect(t).toContain('# Hello page');
    expect(t).toContain('**bold**');
    expect(t).not.toContain('evil()');
    const away = await webFetchTool.call({ url: `${base}/away` }, ctx);
    expect(text(away.content)).toContain('Redirect target: https://other.example.org/x');
    const missing = await webFetchTool.call({ url: `${base}/missing` }, ctx);
    expect(missing.isError).toBe(true);
    expect(text(missing.content)).toContain('HTTP 404');
    expect(webFetchTool.ruleContent!({ url: 'https://docs.rs/x' })).toBe('domain:docs.rs');
  });

  it('digests with the small model when a prompt is given', async () => {
    const ctx = makeCtx(dir);
    (ctx.config as any).apiKey = 'test-key';
    const r = await webFetchTool.call({ url: `${base}/page`, prompt: 'what is the title?' }, ctx);
    expect(text(r.content)).toBe('digest(test-small): saw page');
    expect(r.display?.summary).toMatch(/cached/);
  });
});
