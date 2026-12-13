import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinCommands } from '../../src/commands/builtins.js';
import { setRuntime } from '../../src/commands/runtime.js';
import { parseArgs } from '../../src/config/args.js';
import { updateSettingsFile } from '../../src/config/settings.js';
import { main } from '../../src/main.js';
import { createCheckpointStore, currentPrompt, userPrompts, withCheckpoints } from '../../src/session/checkpoints.js';
import { createPromptHistory } from '../../src/session/history.js';
import { createSessionStore } from '../../src/session/store.js';
import { getShell, listShells, setShellOwner, startBackgroundShell, killAllShells } from '../../src/tools/shells.js';
import type { CommandContext, Message, Tool, ToolContext } from '../../src/types.js';
import { textStream, toolStream } from '../core/helpers.js';
import { fakeConfig, tmpDir, write } from './helpers.js';

const convo = (text: string): Message[] => [
  { role: 'user', content: text },
  { role: 'assistant', content: `reply to ${text}` },
];
const mode = (p: string) => fs.statSync(p).mode & 0o777;

describe('parity sessions: store', () => {
  it('fork copies transcript, todos and title to a new id; rename sticks', () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/p');
    store.save(id, convo('hello'), { todos: [{ content: 'a', status: 'pending' }] });
    const copy = store.fork(id);
    expect(copy).not.toBe(id);
    expect(store.load(copy)).toEqual(convo('hello'));
    const meta = createSessionStore(state).meta(copy)!;
    expect(meta).toMatchObject({ forkedFrom: id, title: 'hello (fork)', cwd: '/p' });
    expect(meta.todos).toEqual([{ content: 'a', status: 'pending' }]);
    store.rename(id, '  My   work ');
    store.save(id, [...convo('hello'), ...convo('more')]);
    const fresh = createSessionStore(state);
    expect(fresh.meta(id)!.title).toBe('My work');
    expect(fresh.meta(id)!.customTitle).toBe(true);
    expect(() => store.fork('nope')).toThrow();
  });

  it('claim: a live other process blocks, a dead one is taken over, release frees it', async () => {
    const state = tmpDir();
    const store = createSessionStore(state);
    const id = store.create('/p');
    store.save(id, convo('x'));
    expect(store.claim(id)).toBe(true);
    expect(store.heldBy(id)).toBeUndefined(); // our own claim
    const lock = store.pathFor(id)!.replace(/\.jsonl$/, '.lock');
    expect(mode(lock)).toBe(0o600);
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 10000)']);
    try {
      fs.writeFileSync(lock, String(child.pid));
      expect(store.heldBy(id)).toBe(child.pid);
      expect(store.claim(id)).toBe(false);
    } finally {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
    }
    expect(store.heldBy(id)).toBeUndefined();
    expect(store.claim(id)).toBe(true);
    store.release(id);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('two stores in the same directory never share files; dirs are 0700, files 0600', () => {
    const state = tmpDir();
    const a = createSessionStore(state);
    const b = createSessionStore(state);
    const ia = a.create('/same');
    const ib = b.create('/same');
    a.save(ia, convo('A'));
    b.save(ib, convo('B'));
    a.save(ia, [...convo('A'), ...convo('A2')]);
    expect(b.load(ib)).toEqual(convo('B'));
    expect(a.load(ia)).toHaveLength(4);
    expect(mode(path.dirname(a.pathFor(ia)!))).toBe(0o700);
    expect(mode(a.pathFor(ia)!)).toBe(0o600);
    expect(a.list('/same').map((m) => m.title).sort()).toEqual(['A', 'B']);
  });

  it('prompt history creates a private state dir', () => {
    const state = path.join(tmpDir(), 'fresh-state');
    createPromptHistory(state, '/p').append('hi');
    expect(mode(state)).toBe(0o700);
    expect(mode(path.join(state, 'history.jsonl'))).toBe(0o600);
  });

  it('concurrent settings writers do not lose each other\'s keys', async () => {
    const cwd = tmpDir();
    const state = tmpDir();
    const script = (key: string) =>
      `import('${path.resolve('src/config/settings.ts').replace(/\\/g, '/')}').then(m => { for (let i = 0; i < 25; i++) m.updateSettingsFile('user', ${JSON.stringify(cwd)}, ${JSON.stringify(state)}, s => { s.env = s.env || {}; s.env['${key}' + i] = 'x'; }); })`;
    const run = (key: string) =>
      new Promise<number>((resolve) => {
        const c = spawn(process.execPath, ['--import', 'tsx', '-e', script(key)], { stdio: 'ignore' });
        c.on('exit', (code) => resolve(code ?? 1));
      });
    const codes = await Promise.all([run('A'), run('B'), run('C')]);
    expect(codes).toEqual([0, 0, 0]);
    updateSettingsFile('user', cwd, state, () => {});
    const s = JSON.parse(fs.readFileSync(path.join(state, 'settings.json'), 'utf8'));
    expect(Object.keys(s.env)).toHaveLength(75);
    expect(fs.existsSync(path.join(state, 'settings.json.lock'))).toBe(false);
  }, 30_000);

  it('--fork-session parses and needs -c or -r', () => {
    expect(parseArgs(['-c', '--fork-session']).options).toMatchObject({ continue: true, forkSession: true });
    expect(parseArgs(['-r', 'abcd', '--fork-session']).options).toMatchObject({ resume: 'abcd', forkSession: true });
    expect(parseArgs(['--fork-session']).errors[0]).toContain('--fork-session');
  });
});

describe('parity sessions: background shells belong to their session', () => {
  afterEach(() => {
    killAllShells();
    setShellOwner(undefined);
  });

  it('a new session does not see the previous session\'s shells; resuming shows them again', () => {
    setShellOwner('s1');
    const sh = startBackgroundShell('sleep 5', process.cwd(), process.env);
    expect(listShells().map((s) => s.id)).toContain(sh.id);
    setShellOwner('s2');
    expect(listShells().map((s) => s.id)).not.toContain(sh.id);
    expect(getShell(sh.id)).toBeUndefined();
    setShellOwner('s1');
    expect(getShell(sh.id)?.status).toBe('running');
  });
});

describe('parity sessions: checkpoints', () => {
  const fileTool = (name: string, impl: (input: any, ctx: ToolContext) => void): Tool => ({
    name,
    description: '',
    inputSchema: {},
    isReadOnly: () => false,
    renderCall: () => name,
    call: async (input, ctx) => {
      impl(input, ctx);
      return { content: 'ok' };
    },
  });

  it('snapshots before edits and rewinds files changed since a prompt', async () => {
    const state = tmpDir();
    const work = tmpDir();
    const store = createCheckpointStore(state, 'sess-1');
    const messages: Message[] = [];
    const write = withCheckpoints(
      fileTool('Write', (i) => fs.writeFileSync(path.resolve(work, i.file_path), i.content)),
      () => store,
      () => currentPrompt(messages),
    );
    const ctx = { getCwd: () => work } as unknown as ToolContext;
    fs.writeFileSync(path.join(work, 'a.txt'), 'v0');
    messages.push({ role: 'user', content: 'first' });
    await write.call({ file_path: 'a.txt', content: 'v1' }, ctx);
    await write.call({ file_path: 'a.txt', content: 'v1b' }, ctx); // same turn: no second snapshot
    messages.push({ role: 'assistant', content: 'done' }, { role: 'user', content: 'second' });
    await write.call({ file_path: 'a.txt', content: 'v2' }, ctx);
    await write.call({ file_path: 'new.txt', content: 'created' }, ctx);
    expect(store.entries()).toHaveLength(3);
    expect(mode(store.dir)).toBe(0o700);
    expect(mode(path.join(store.dir, 'index.jsonl'))).toBe(0o600);

    const prompts = userPrompts(messages);
    expect(prompts.map((p) => p.text)).toEqual(['first', 'second']);
    expect(store.changedSince(prompts[1]!.index, prompts).sort()).toEqual([path.join(work, 'a.txt'), path.join(work, 'new.txt')]);

    const r = createCheckpointStore(state, 'sess-1').rewindFiles(prompts[1]!.index, prompts);
    expect(r.restored).toEqual([path.join(work, 'a.txt')]);
    expect(r.deleted).toEqual([path.join(work, 'new.txt')]);
    expect(fs.readFileSync(path.join(work, 'a.txt'), 'utf8')).toBe('v1b');
    expect(fs.existsSync(path.join(work, 'new.txt'))).toBe(false);

    store.rewindFiles(prompts[0]!.index, prompts);
    expect(fs.readFileSync(path.join(work, 'a.txt'), 'utf8')).toBe('v0');

    // snapshots for a prompt that is no longer at that index (after compaction) are ignored
    expect(store.changedSince(0, [{ index: 0, text: 'something else' }])).toEqual([]);

    store.copyTo('sess-2');
    expect(createCheckpointStore(state, 'sess-2').entries()).toHaveLength(3);
    store.dropFrom(prompts[1]!.index);
    expect(store.entries()).toHaveLength(1);
  });

  it('/rewind lists prompts and rewinds code and conversation', async () => {
    const state = tmpDir();
    const work = tmpDir();
    const sessions = createSessionStore(state);
    const id = sessions.create(work);
    const cps = createCheckpointStore(state, id);
    setRuntime({ getCheckpoints: () => cps });
    const messages: Message[] = [
      { role: 'user', content: 'make a file' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'change it' },
      { role: 'assistant', content: 'ok' },
    ];
    const file = path.join(work, 'f.txt');
    fs.writeFileSync(file, 'one');
    cps.snapshot({ index: 2, text: 'change it' }, file);
    fs.writeFileSync(file, 'two');
    let resumed = '';
    const ctx = {
      agent: { sessionId: id, messages, model: 'm', todos: [] },
      config: fakeConfig({ homeDir: tmpDir(), cwd: work, stateDir: state }),
      sessions,
      resumeSession: (sid: string) => void (resumed = sid),
    } as unknown as CommandContext;
    const rewind = builtinCommands().find((c) => c.name === 'rewind')!;
    const list = (await rewind.run('', ctx)) as { text: string };
    expect(list.text).toContain('1. make a file');
    expect(list.text).toContain('2. change it  (1 file changed since)');
    expect(((await rewind.run('9', ctx)) as { text: string }).text).toContain('between 1 and 2');
    const r = (await rewind.run('2', ctx)) as { text: string };
    expect(r.text).toContain('Restored 1 file');
    expect(r.text).toContain('change it');
    expect(fs.readFileSync(file, 'utf8')).toBe('one');
    expect(resumed).toBe(id);
    expect(sessions.load(id)).toEqual(messages.slice(0, 2));
    expect(cps.entries()).toHaveLength(0);
    setRuntime({ getCheckpoints: undefined });
  });

  it('/fork and /rename use the session store', async () => {
    const state = tmpDir();
    const sessions = createSessionStore(state);
    const id = sessions.create('/w');
    let resumed = '';
    const ctx = {
      agent: { sessionId: id, messages: convo('topic'), model: 'm', todos: [] },
      config: fakeConfig({ homeDir: tmpDir(), cwd: '/w', stateDir: state }),
      sessions,
      resumeSession: (sid: string) => void (resumed = sid),
    } as unknown as CommandContext;
    const cmds = builtinCommands();
    const fork = cmds.find((c) => c.name === 'fork')!;
    expect(fork.aliases).toContain('branch');
    const r = (await fork.run('Experiment', ctx)) as { text: string };
    expect(resumed).toBeTruthy();
    expect(resumed).not.toBe(id);
    expect(r.text).toContain(`/resume ${id.slice(0, 8)}`);
    expect(sessions.meta(resumed)).toMatchObject({ title: 'Experiment', forkedFrom: id });
    expect(sessions.load(resumed)).toEqual(convo('topic'));
    await cmds.find((c) => c.name === 'rename')!.run('Main line', ctx);
    expect(sessions.meta(id)!.title).toBe('Main line');
  });
});

describe('parity sessions: end to end (print mode, local mock API)', () => {
  let home: string;
  let cwd: string;
  let server: http.Server;
  let replies: string[];
  let bodies: any[];
  const saved: Record<string, string | undefined> = {};
  const envKeys = ['CRACKED_HOME', 'CRACKED_STATE_DIR', 'CRACKED_API_KEY', 'CRACKED_API_URL'];
  const origErr = process.stderr.write.bind(process.stderr);
  const origOut = process.stdout.write.bind(process.stdout);
  let stdout = '';
  let stderr = '';

  beforeEach(async () => {
    home = tmpDir();
    cwd = tmpDir();
    replies = [];
    bodies = [];
    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        bodies.push(JSON.parse(data || '{}'));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(replies.shift() ?? textStream('done'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    for (const k of envKeys) saved[k] = process.env[k];
    process.env.CRACKED_HOME = home;
    process.env.CRACKED_STATE_DIR = path.join(home, 'agent');
    process.env.CRACKED_API_KEY = 'test-key';
    process.env.CRACKED_API_URL = `http://127.0.0.1:${(server.address() as any).port}`;
    write(path.join(home, 'CRACKED.md'), 'base prompt');
    stdout = '';
    stderr = '';
    (process.stderr as any).write = (s: any, ...rest: any[]) => {
      stderr += String(s);
      rest.find((x) => typeof x === 'function')?.();
      return true;
    };
    (process.stdout as any).write = (s: any, ...rest: any[]) => {
      stdout += String(s);
      rest.find((x) => typeof x === 'function')?.();
      return true;
    };
  });

  afterEach(async () => {
    (process.stderr as any).write = origErr;
    (process.stdout as any).write = origOut;
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGHUP');
    await new Promise((r) => server.close(() => r(undefined)));
  });

  const store = () => createSessionStore(path.join(home, 'agent'));

  it('-c restores the saved todo list even when compaction removed the TodoWrite call (integrate: one restore path)', async () => {
    const st = store();
    const id = st.create(cwd);
    // a compacted transcript: no TodoWrite left in the history, but the list was saved with the session
    st.save(id, convo('summary of earlier work'), { cwd, todos: [{ content: 'ship it', status: 'pending' }] });
    stdout = '';
    expect(await main(['-p', '--cwd', cwd, '-c', '/todos'])).toBe(0);
    expect(stdout).toContain('[ ] ship it');
  });

  it('a Write is checkpointed, todos persist, and -c /rewind restores the file', async () => {
    const target = path.join(cwd, 'out.txt');
    fs.writeFileSync(target, 'original');
    replies.push(
      toolStream([
        { id: 't1', name: 'Write', input: { file_path: target, content: 'changed' } },
        { id: 't2', name: 'TodoWrite', input: { todos: [{ content: 'step', status: 'in_progress', activeForm: 'Stepping' }] } },
      ]),
      textStream('wrote it'),
    );
    // Write needs a prior Read of an existing file: read it first in the same run
    replies.unshift(toolStream([{ id: 't0', name: 'Read', input: { file_path: target } }]));
    expect(await main(['-p', '--cwd', cwd, '--dangerously-skip-permissions', 'please change out.txt'])).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe('changed');
    const meta = store().list(cwd)[0]!;
    expect(meta.todos?.[0]?.content).toBe('step');
    expect(fs.existsSync(path.join(home, 'agent', 'checkpoints', meta.id, 'index.jsonl'))).toBe(true);

    stdout = '';
    expect(await main(['-p', '--cwd', cwd, '-c', '/rewind'])).toBe(0);
    expect(stdout).toContain('1. please change out.txt  (1 file changed since)');
    expect(await main(['-p', '--cwd', cwd, '-c', '/rewind 1 code'])).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    expect(store().load(meta.id).length).toBeGreaterThan(2); // code only: conversation kept
    expect(await main(['-p', '--cwd', cwd, '-c', '/rewind 1 conversation'])).toBe(0);
    expect(store().load(meta.id)).toEqual([]);
  }, 20_000);

  it('-c on a session held by another live process continues in a copy', async () => {
    const s = store();
    const id = s.create(cwd);
    s.save(id, convo('held-marker'));
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 10000)']);
    try {
      fs.writeFileSync(s.pathFor(id)!.replace(/\.jsonl$/, '.lock'), String(child.pid));
      expect(await main(['-p', '--cwd', cwd, '-c', 'next'])).toBe(0);
    } finally {
      child.kill('SIGKILL');
    }
    expect(stderr).toContain('open in another cracked process');
    expect(JSON.stringify(bodies)).toContain('held-marker');
    expect(store().load(id)).toEqual(convo('held-marker')); // the original is untouched
    const fork = store().list(cwd).find((m) => m.forkedFrom === id);
    expect(fork).toBeDefined();
    expect(store().load(fork!.id).length).toBeGreaterThan(2);
  }, 20_000);

  it('--fork-session leaves the resumed session as it was', async () => {
    const s = store();
    const id = s.create(cwd);
    s.save(id, convo('orig'));
    expect(await main(['-p', '--cwd', cwd, '-r', id.slice(0, 8), '--fork-session', 'branch off'])).toBe(0);
    expect(store().load(id)).toEqual(convo('orig'));
    const fork = store().list(cwd).find((m) => m.forkedFrom === id)!;
    expect(JSON.stringify(store().load(fork.id))).toContain('branch off');
  }, 20_000);
});
