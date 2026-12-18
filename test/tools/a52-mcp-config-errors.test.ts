import { afterEach, describe, expect, it } from 'vitest';
import { createMcpManager } from '../../src/mcp/index.js';
import type { McpManager } from '../../src/types.js';
import { makeConfig, makeTempDir, removeDir } from './helpers.js';

/**
 * A misconfigured MCP server must surface as a `failed` status with a clear reason and must never
 * throw out of start(); a failed server contributes no tools and does not disturb the others. None
 * of these cases reaches the network: they fail while building the transport.
 */
let mgr: McpManager | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await mgr?.close();
  mgr = undefined;
  for (const d of dirs.splice(0)) removeDir(d);
});

function manager(servers: Record<string, any>): McpManager {
  const dir = makeTempDir();
  dirs.push(dir);
  const config = makeConfig(dir, {}, { mcpServers: servers });
  mgr = createMcpManager(config, []);
  return mgr;
}

describe('a52 MCP config errors surface gracefully', () => {
  it('a stdio server with no command fails cleanly without throwing', async () => {
    const m = manager({ broken: { type: 'stdio' } });
    await expect(m.start()).resolves.toBeUndefined();
    const s = m.status().find((x) => x.name === 'broken')!;
    expect(s.status).toBe('failed');
    expect(s.error).toMatch(/command/i);
    expect(m.tools()).toHaveLength(0);
  });

  it('a server with an invalid URL fails with an "invalid url" reason', async () => {
    const m = manager({ bad: { type: 'http', url: 'not a url' } });
    await m.start();
    const s = m.status().find((x) => x.name === 'bad')!;
    expect(s.status).toBe('failed');
    expect(s.error).toMatch(/invalid url/i);
  });

  it('a failing server does not stop a sibling from being reported, and tools() excludes it', async () => {
    const m = manager({ broken: { type: 'stdio' }, alsoBroken: { type: 'http', url: ':::' } });
    await m.start();
    const names = m.status().map((x) => `${x.name}:${x.status}`).sort();
    expect(names).toEqual(['alsoBroken:failed', 'broken:failed']);
    expect(m.tools()).toHaveLength(0);
  });

  it('reconnect() of an unknown server name is a no-op, not a throw', async () => {
    const m = manager({ broken: { type: 'stdio' } });
    await m.start();
    await expect(m.reconnect('does-not-exist')).resolves.toBeUndefined();
    // the real server is still listed and unchanged
    expect(m.status().map((x) => x.name)).toEqual(['broken']);
  });

  it('a disabled server stays disabled and is never connected', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    const config = makeConfig(dir, {}, { mcpServers: { off: { type: 'stdio', command: 'true' } }, disabledMcpServers: ['off'] } as any);
    mgr = createMcpManager(config, []);
    await mgr.start();
    const s = mgr.status().find((x) => x.name === 'off')!;
    expect(s.status).toBe('disabled');
    expect(mgr.tools()).toHaveLength(0);
  });
});
