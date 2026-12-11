import { describe, expect, it } from 'vitest';
import { parseArgs, splitRules } from '../../src/config/args.js';

describe('CLI argument parser', () => {
  it('collects a prompt and print-mode flags', () => {
    const r = parseArgs(['-p', 'explain', 'this', '--output-format', 'json', '--max-turns=3', '--model', 'flash', '--effort', 'low']);
    expect(r.errors).toEqual([]);
    expect(r.options).toEqual({ print: true, prompt: 'explain this', outputFormat: 'json', maxTurns: 3, model: 'flash', effort: 'low' });
  });

  it('handles resume with and without an id', () => {
    expect(parseArgs(['-r']).options.resume).toBe(true);
    expect(parseArgs(['--resume', '3f2a9c1e-aaaa-bbbb-cccc-1234567890ab']).options.resume).toBe('3f2a9c1e-aaaa-bbbb-cccc-1234567890ab');
    const r = parseArgs(['-r', 'fix the tests']);
    expect(r.options.resume).toBe(true);
    expect(r.options.prompt).toBe('fix the tests');
    expect(parseArgs(['-c']).options.continue).toBe(true);
  });

  it('splits tool rules without breaking parentheses', () => {
    expect(splitRules('Read,Bash(git diff:*) Edit, Bash(npm run test, lint)')).toEqual(['Read', 'Bash(git diff:*)', 'Edit', 'Bash(npm run test, lint)']);
    const r = parseArgs(['--allowedTools', 'Read Bash(git log:*)', '--allowedTools', 'Glob', '--disallowedTools', 'WebFetch']);
    expect(r.options.allowedTools).toEqual(['Read', 'Bash(git log:*)', 'Glob']);
    expect(r.options.disallowedTools).toEqual(['WebFetch']);
  });

  it('parses permissions, prompts, dirs and misc flags', () => {
    const r = parseArgs([
      '--permission-mode', 'plan', '--dangerously-skip-permissions', '--append-system-prompt', 'A', '--append-system-prompt', 'B',
      '--system-prompt-file', 'sys.md', '--append-system-prompt-file', 'more.md', '--add-dir', '../x', '--add-dir', '/y',
      '--mcp-config', 'm.json', '--verbose', '--debug', '--', '--not-a-flag',
    ]);
    expect(r.errors).toEqual([]);
    expect(r.options).toMatchObject({
      permissionMode: 'plan',
      dangerouslySkipPermissions: true,
      appendSystemPrompt: 'A\n\nB',
      systemPromptFile: 'sys.md',
      appendSystemPromptFile: 'more.md',
      addDir: ['../x', '/y'],
      mcpConfig: ['m.json'],
      verbose: true,
      debug: true,
      prompt: '--not-a-flag',
    });
  });

  it('reports bad values and unknown options', () => {
    const r = parseArgs(['--effort', 'huge', '--permission-mode', 'yolo', '--output-format', 'xml', '--max-turns', '0', '--wat', '--model']);
    expect(r.errors).toHaveLength(6);
  });

  it('recognises help, version, bundled shorts and subcommands', () => {
    expect(parseArgs(['-h']).help).toBe(true);
    expect(parseArgs(['--version']).version).toBe(true);
    expect(parseArgs(['-pc', 'hi']).options).toMatchObject({ print: true, continue: true, prompt: 'hi' });
    expect(parseArgs(['mcp', 'add', 'srv', 'npx', '-y', 'pkg']).subcommand).toEqual({ name: 'mcp', args: ['add', 'srv', 'npx', '-y', 'pkg'] });
    expect(parseArgs(['config', 'get', 'model']).subcommand).toEqual({ name: 'config', args: ['get', 'model'] });
    expect(parseArgs(['doctor']).subcommand?.name).toBe('doctor');
    expect(parseArgs(['explain', 'mcp']).subcommand).toBeUndefined();
  });
});
