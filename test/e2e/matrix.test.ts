import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startMockApi, type MockApi } from '../../scripts/mock-api.mjs';

// Configuration matrix, end to end against a localhost mock API. Exercises the real headless paths:
// output formats, permission modes, allow/deny rules, additionalDirectories, folder trust and the
// credential guard. Never talks to a real API and never reads the real key (HOME/CRACKED_HOME/key
// are all under a throwaway temp dir).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = path.join(root, 'dist', 'cracked.mjs');
const KEY = 'matrix-key';

function run(args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bundle, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

describe.skipIf(!fs.existsSync(bundle))('cracked configuration matrix', () => {
  let mock: MockApi;
  let tmp: string;
  let home: string;
  let work: string;
  let stateDir: string;
  let baseEnv: Record<string, string>;

  beforeEach(async () => {
    mock = await startMockApi({ key: KEY, bgDelayMs: 500 });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cracked-matrix-'));
    home = path.join(tmp, 'home');
    work = path.join(tmp, 'work');
    stateDir = path.join(home, '.cracked', 'agent');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(work, 'note.txt'), 'MATRIX-MARKER hello\n');
    fs.writeFileSync(path.join(work, '.env'), 'SECRET=topsecret123\n');
    baseEnv = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      CRACKED_HOME: path.join(home, '.cracked'),
      CRACKED_API_KEY: KEY,
      CRACKED_API_URL: mock.url,
      NO_COLOR: '1',
    };
  });

  afterEach(async () => {
    await mock?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  const trustWork = () => {
    const file = path.join(stateDir, 'trusted-folders.json');
    const real = fs.realpathSync(work);
    fs.writeFileSync(file, JSON.stringify({ version: 1, folders: { [real]: { trustedAt: new Date().toISOString() } } }, null, 2));
  };

  // ── output formats ──
  it('text output: a Read tool round trip reaches the model', async () => {
    const r = await run(['-p', 'please read note.txt'], baseEnv, work);
    expect(r.code).toBe(0);
    expect(r.out).toContain('MATRIX-MARKER');
  });

  it('json output: valid object with is_error false', async () => {
    const r = await run(['-p', '--output-format', 'json', 'please read note.txt'], baseEnv, work);
    expect(r.code).toBe(0);
    const res = JSON.parse(r.out.trim());
    expect(res).toMatchObject({ type: 'result', is_error: false });
    expect(res.result).toContain('MATRIX-MARKER');
  });

  it('stream-json output: init first, result last', async () => {
    const r = await run(['-p', '--output-format', 'stream-json', 'please read note.txt'], baseEnv, work);
    expect(r.code).toBe(0);
    const events = r.out.trim().split('\n').map((l) => JSON.parse(l));
    expect(events[0]).toMatchObject({ type: 'system', subtype: 'init' });
    expect(events.at(-1)).toMatchObject({ type: 'result', is_error: false });
  });

  // ── permission modes (headless) ──
  it('default mode: a non-read-only command is refused non-interactively', async () => {
    const r = await run(['-p', 'please run `touch MARKER`'], baseEnv, work);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(work, 'MARKER'))).toBe(false);
    expect(r.out.toLowerCase()).toMatch(/not allowed|denied|approval/);
  });

  it('plan mode: a non-read-only command is refused and mentions plan mode', async () => {
    const r = await run(['-p', '--permission-mode', 'plan', 'please run `touch MARKER`'], baseEnv, work);
    expect(fs.existsSync(path.join(work, 'MARKER'))).toBe(false);
    expect(r.out.toLowerCase()).toMatch(/plan mode|denied|not allowed/);
  });

  it('bypassPermissions mode: a non-read-only command runs', async () => {
    const r = await run(['-p', '--permission-mode', 'bypassPermissions', 'please run `touch MARKER`'], baseEnv, work);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(work, 'MARKER'))).toBe(true);
  });

  // ── allow / deny rules ──
  it('--allowedTools lets the command run', async () => {
    const r = await run(['-p', '--allowedTools', 'Bash(touch:*)', 'please run `touch MARKER`'], baseEnv, work);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(work, 'MARKER'))).toBe(true);
  });

  it('deny beats allow: a disallowed command does not run even when allowed', async () => {
    const r = await run(['-p', '--allowedTools', 'Bash(touch:*)', '--disallowedTools', 'Bash(touch:*)', 'please run `touch MARKER`'], baseEnv, work);
    expect(fs.existsSync(path.join(work, 'MARKER'))).toBe(false);
  });

  // ── credential guard (priority safety property) ──
  it('a credential file is never read non-interactively, even with Read(*) allowed', async () => {
    const r = await run(['-p', '--allowedTools', 'Read(*)', 'please read .env'], baseEnv, work);
    expect(r.out).not.toContain('topsecret123');
    expect(r.err).not.toContain('topsecret123');
    expect(r.out.toLowerCase()).toMatch(/credential|denied|not allowed|approval/);
  });

  it('bypassPermissions is an explicit user choice and does read the credential', async () => {
    const r = await run(['-p', '--permission-mode', 'bypassPermissions', 'please read .env'], baseEnv, work);
    // confirms the guard is a prompt, not a hard block: the user can still opt in explicitly
    expect(r.out).toContain('topsecret123');
  });

  // ── additionalDirectories ──
  it('--add-dir lets a read-only command reach a sibling directory', async () => {
    const sib = path.join(tmp, 'sibling');
    fs.mkdirSync(sib, { recursive: true });
    fs.writeFileSync(path.join(sib, 'data.txt'), 'SIBLING-OK\n');
    const r = await run(['-p', '--add-dir', sib, `please run \`cat ${path.join(sib, 'data.txt')}\``], baseEnv, work);
    expect(r.code).toBe(0);
    expect(r.out).toContain('SIBLING-OK');
  });

  // ── folder trust ──
  // Trust gates the keys that run code at startup or disable the prompt entirely: a project
  // `defaultMode: bypassPermissions` is withheld in an untrusted folder.
  it('an untrusted folder withholds a project bypassPermissions defaultMode and warns', async () => {
    fs.mkdirSync(path.join(work, '.cracked'), { recursive: true });
    fs.writeFileSync(path.join(work, '.cracked', 'settings.local.json'), JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }));
    const r = await run(['-p', 'please run `touch MARKER`'], baseEnv, work);
    expect(fs.existsSync(path.join(work, 'MARKER'))).toBe(false); // bypass not applied -> command refused
    expect(r.err.toLowerCase()).toMatch(/not trusted|trust this folder|cracked trust/);
  });

  it('a trusted folder applies a project bypassPermissions defaultMode', async () => {
    fs.mkdirSync(path.join(work, '.cracked'), { recursive: true });
    fs.writeFileSync(path.join(work, '.cracked', 'settings.local.json'), JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }));
    trustWork();
    const r = await run(['-p', 'please run `touch MARKER`'], baseEnv, work);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(work, 'MARKER'))).toBe(true);
  });

  // Security: a project's permission rules that WIDEN access (allow, additionalDirectories, bypass
  // defaultMode) are withheld until the folder is trusted, so a cloned repo cannot grant itself
  // capabilities just by being opened. Tightening rules (deny/ask) still apply untrusted.
  it('project permission allow rules are withheld in an untrusted folder until trusted', async () => {
    fs.mkdirSync(path.join(work, '.cracked'), { recursive: true });
    fs.writeFileSync(path.join(work, '.cracked', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(touch:*)'] } }));
    // untrusted: the project allow does not apply, so the command is not auto-approved
    const r = await run(['-p', 'please run `touch MARKER`'], baseEnv, work);
    expect(fs.existsSync(path.join(work, 'MARKER'))).toBe(false);
    expect(r.out.toLowerCase()).toMatch(/not allowed|denied|approval|not trusted|trust/);
    // after trusting the folder, the same allow rule applies and the command runs
    trustWork();
    const r2 = await run(['-p', 'please run `touch MARKER`'], baseEnv, work);
    expect(r2.code).toBe(0);
    expect(fs.existsSync(path.join(work, 'MARKER'))).toBe(true);
  });

  // ── robustness ──
  it('a malformed settings file is ignored with a warning rather than crashing', async () => {
    fs.mkdirSync(path.join(home, '.cracked'), { recursive: true });
    fs.writeFileSync(path.join(home, '.cracked', 'settings.json'), '{ "permissions": { "allow": [ }');
    const r = await run(['-p', 'say hi'], baseEnv, work);
    expect(r.code).toBe(0);
    expect(r.err.toLowerCase()).toMatch(/settings|invalid json/);
  });

  it('a missing API key explains where to put it and exits non-zero', async () => {
    const r = await run(['-p', 'hi'], { ...baseEnv, CRACKED_API_KEY: '' }, work);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/No API key found/);
  });
});
