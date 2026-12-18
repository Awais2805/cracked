/**
 * `cracked mcp serve` — expose cracked itself as an MCP server over stdio, so another
 * agent (Claude Code, another cracked, any MCP client) can plug into cracked as a local
 * tool instead of talking to a remote API. Each tool call spawns the same cracked build
 * in headless mode (`-p … --output-format json`), so it runs through the exact same
 * permission engine, folder trust and scope rules as an interactive session — nothing is
 * loosened by going through MCP.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { appVersion } from '../config/index.js';

/** The cracked entry we are running from, so the child is the same build (not some other install). */
function crackedEntry(): string {
  return process.argv[1] ?? fileURLToPath(new URL('../../dist/cracked.mjs', import.meta.url));
}

interface RunResult {
  text: string;
  isError: boolean;
}

/** Run one headless cracked turn and return its final answer (the README result object's `result`). */
function runCracked(prompt: string, cwd: string | undefined, signal: AbortSignal): Promise<RunResult> {
  return new Promise((resolve) => {
    const args = [crackedEntry(), '-p', prompt, '--output-format', 'json'];
    if (cwd) args.push('--cwd', cwd);
    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd: cwd || process.cwd(),
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal,
      });
    } catch (e) {
      resolve({ text: `cracked failed to start: ${(e as Error).message}`, isError: true });
      return;
    }
    let out = '';
    let errOut = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (errOut += d));
    child.on('error', (e) => resolve({ text: `cracked failed to start: ${e.message}`, isError: true }));
    child.on('close', (code) => {
      try {
        const obj = JSON.parse(out.trim());
        const text = typeof obj?.result === 'string' ? obj.result : out.trim();
        resolve({ text: text || '(no output)', isError: Boolean(obj?.is_error) || code !== 0 });
      } catch {
        resolve({ text: out.trim() || errOut.trim() || `cracked exited with code ${code}`, isError: code !== 0 });
      }
    });
  });
}

/** Start the stdio MCP server and resolve when the client disconnects. */
export async function serveMcp(): Promise<number> {
  const server = new McpServer(
    { name: 'cracked', version: appVersion() },
    {
      instructions:
        'cracked is an autonomous offensive-security agent. Call the "cracked" tool with a task; ' +
        'it plans, runs tools and writes files headlessly within the permission and scope rules ' +
        'configured for the target directory, then returns its final answer. For systems you own or ' +
        'are authorised to test.',
    },
  );

  server.registerTool(
    'cracked',
    {
      title: 'Run cracked',
      description:
        'Run the cracked offensive-security agent on a task and return its final answer. It plans, ' +
        'runs recon/tools and writes reports within the permission rules of the target directory — ' +
        'out-of-scope and credential-touching actions are refused non-interactively. For systems you ' +
        'own or are authorised to test.',
      inputSchema: {
        prompt: z.string().describe('The task or question for cracked.'),
        cwd: z
          .string()
          .optional()
          .describe('Directory to run in (defaults to the server cwd). Point it at the engagement folder so its scope and permission rules apply.'),
      },
      annotations: { title: 'Run cracked', openWorldHint: true },
    },
    async ({ prompt, cwd }, extra) => {
      const { text, isError } = await runCracked(prompt, cwd, extra.signal);
      return { content: [{ type: 'text' as const, text }], isError };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
  });
  return 0;
}
