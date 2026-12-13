import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { bashTool } from '../../src/tools/bash.js';
import { makeCtx, makeTempDir, removeDir, text } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeDir(dir));

describe('a36 bash tool', () => {
  it('tracks the new cwd even when the command installs its own EXIT trap, and keeps the exit status', async () => {
    const ctx = makeCtx(dir);
    const r = await bashTool.call({ command: "mkdir -p s; trap 'echo bye' EXIT; cd s" }, ctx);
    expect(text(r.content)).toContain('bye');
    expect(ctx.cwdNow()).toBe(path.join(dir, 's'));
    const r2 = await bashTool.call({ command: "trap 'true' EXIT; cd ..; false" }, ctx);
    expect(ctx.cwdNow()).toBe(dir);
    expect(text(r2.content)).toMatch(/Exit code: 1/);
  });

  it('a timeout also kills a group member that ignores SIGTERM', async () => {
    const ctx = makeCtx(dir);
    const t0 = Date.now();
    await bashTool.call({ command: "(trap '' TERM; sleep 8); echo x", timeout: 500 }, ctx);
    expect(Date.now() - t0).toBeLessThan(6000);
  }, 20_000);
});
