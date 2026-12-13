/**
 * MCP tool naming, shared by the MCP manager (which names tools) and the permission rules
 * (which must name them the same way, or a rule written with the raw server name never matches).
 */
import { createHash } from 'node:crypto';

export const MAX_TOOL_NAME = 64;

export function sanitizeName(s: string): string {
  return String(s).replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * The server segment must never contain "__" or start/end with "_": otherwise a server named
 * "github__evil" would produce mcp__github__evil__x, which permission rules read as server "github".
 */
export function serverSegment(server: string): string {
  return sanitizeName(server).replace(/_{2,}/g, '_').replace(/^_|_$/g, '-');
}

export function mcpToolName(server: string, tool: string): string {
  const full = `mcp__${serverSegment(server)}__${sanitizeName(tool)}`;
  if (full.length <= MAX_TOOL_NAME) return full;
  const hash = createHash('sha1').update(full).digest('hex').slice(0, 8);
  return `${full.slice(0, MAX_TOOL_NAME - 9)}_${hash}`;
}
