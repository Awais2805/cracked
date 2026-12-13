#!/usr/bin/env node
// End-to-end smoke test of the installable package:
//   npm pack -> npm install -g --prefix <tmp> <tgz> -> run the installed `cracked` against a
//   localhost mock API (scripts/mock-api.mjs). Never talks to the real API and never reads the
//   real key: HOME, CRACKED_HOME and the key are all temporary.
//
// Usage: node scripts/smoke.mjs [--keep]   (--keep leaves the temp dir for inspection)
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockApi } from './mock-api.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keep = process.argv.includes('--keep');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cracked-smoke-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
let failures = 0;

async function step(name, fn) {
  try {
    await fn();
    console.log(`ok    ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL  ${name}\n      ${String(err?.message ?? err).split('\n').join('\n      ')}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const mock = await startMockApi({ key: 'smoke-key' });
try {
  // 1. pack (prepack builds dist/cracked.mjs) and inspect the tarball's file list
  const packOut = execFileSync(npm, ['pack', '--json', '--pack-destination', tmp], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const packInfo = JSON.parse(packOut.slice(packOut.indexOf('[')))[0];
  const tgz = path.join(tmp, packInfo.filename);
  await step('tarball holds only package.json, README.md and dist/cracked.mjs', () => {
    const files = packInfo.files.map((f) => f.path).sort();
    assert(JSON.stringify(files) === JSON.stringify(['README.md', 'dist/cracked.mjs', 'package.json']), `unexpected files: ${files.join(', ')}`);
  });

  // 2. install into a throwaway prefix; the bundle has no runtime dependencies, so this is offline
  const prefix = path.join(tmp, 'prefix');
  execFileSync(npm, ['install', '-g', '--prefix', prefix, '--offline', '--no-audit', '--no-fund', '--loglevel=error', tgz], { cwd: tmp, stdio: 'inherit' });
  const bin = process.platform === 'win32' ? path.join(prefix, 'cracked.cmd') : path.join(prefix, 'bin', 'cracked');
  await step('installed binary exists', () => assert(fs.existsSync(bin), `${bin} missing`));

  const home = path.join(tmp, 'home');
  const work = path.join(tmp, 'work');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'note.txt'), 'SMOKE-MARKER-7 hello\n');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    CRACKED_HOME: path.join(home, '.cracked'),
    CRACKED_API_KEY: 'smoke-key',
    CRACKED_API_URL: mock.url,
    NO_COLOR: '1',
  };
  // async on purpose: the mock API runs in this process, so a sync spawn would starve it
  const run = (args, extraEnv = {}) =>
    new Promise((resolve) => {
      const child = spawn(bin, args, { cwd: work, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, shell: process.platform === 'win32' });
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
      child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
      child.on('close', (code) => resolve({ code, out, err }));
    });

  await step('cracked --version', async () => {
    const r = await run(['--version']);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert(r.code === 0 && r.out.trim() === `cracked ${pkg.version}`, `exit ${r.code}: ${r.out}${r.err}`);
  });

  await step('cracked --help', async () => {
    const r = await run(['--help']);
    assert(r.code === 0 && /Usage/.test(r.out) && /--print/.test(r.out), `exit ${r.code}: ${r.out}${r.err}`);
  });

  await step('cracked doctor (mock API reachable)', async () => {
    const r = await run(['doctor']);
    assert(r.code === 0, `exit ${r.code}: ${r.out}${r.err}`);
    assert(/\[ok\]\s+API key/.test(r.out), `no API key ok line:\n${r.out}`);
    assert(/\[ok\]\s+API\s+127\.0\.0\.1:\d+ answered/.test(r.out), `API check did not pass:\n${r.out}`);
  });

  await step('cracked doctor without a key fails cleanly', async () => {
    const r = await run(['doctor'], { CRACKED_API_KEY: '' });
    assert(r.code !== 0 && /\[fail\]\s+API key/.test(r.out), `exit ${r.code}: ${r.out}${r.err}`);
  });

  await step('print mode, text', async () => {
    const r = await run(['-p', 'say hi']);
    assert(r.code === 0 && r.out.trim() === 'echo: say hi', `exit ${r.code}: ${r.out}${r.err}`);
  });

  await step('print mode, json, with a Read tool round trip', async () => {
    const r = await run(['-p', '--output-format', 'json', 'please read note.txt']);
    assert(r.code === 0, `exit ${r.code}: ${r.out}${r.err}`);
    const res = JSON.parse(r.out.trim());
    assert(res.type === 'result' && res.is_error === false, `bad result: ${r.out}`);
    assert(/tool said: .*SMOKE-MARKER-7/.test(res.result), `tool result did not reach the model: ${res.result}`);
  });

  await step('print mode, stream-json, with a Read tool round trip', async () => {
    const r = await run(['-p', '--output-format', 'stream-json', 'please read note.txt']);
    assert(r.code === 0, `exit ${r.code}: ${r.out}${r.err}`);
    const events = r.out.trim().split('\n').map((l) => JSON.parse(l));
    const types = events.map((e) => e.type);
    assert(types[0] === 'system' && types.at(-1) === 'result', `bad event order: ${types.join(',')}`);
    const end = events.find((e) => e.type === 'tool_end' && e.name === 'Read');
    assert(end && /SMOKE-MARKER-7/.test(JSON.stringify(end.result)), 'no Read tool_end with the file content');
    assert(/SMOKE-MARKER-7/.test(events.at(-1).result), `final result: ${events.at(-1).result}`);
  });

  await step('print mode, rejected key gives a clear error and exit 1', async () => {
    const r = await run(['-p', 'hi'], { CRACKED_API_KEY: 'wrong-key' });
    assert(r.code === 1 && /401/.test(r.err), `exit ${r.code}: ${r.out}${r.err}`);
  });

  await step('print mode, missing key explains where to put it', async () => {
    const r = await run(['-p', 'hi'], { CRACKED_API_KEY: '' });
    assert(r.code !== 0 && /No API key found/.test(r.err), `exit ${r.code}: ${r.out}${r.err}`);
  });
} finally {
  await mock.close();
  if (keep) console.log(`kept ${tmp}`);
  else fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.log(`\nsmoke: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nsmoke: all checks passed');
