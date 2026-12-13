import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/config/args.js';

describe('a18 CLI argument edge cases', () => {
  it('does not treat -h/--help after -- in a subcommand as a help request', () => {
    const r = parseArgs(['mcp', 'add', 'srv', '--', 'npx', 'some-server', '--help']);
    expect(r.help).toBe(false);
    expect(r.subcommand).toEqual({ name: 'mcp', args: ['add', 'srv', '--', 'npx', 'some-server', '--help'] });
    expect(parseArgs(['mcp', 'add', 'srv', '--', 'tool', '-h']).help).toBe(false);
    // still honoured before the separator
    expect(parseArgs(['mcp', '--help']).help).toBe(true);
  });

  it('does not swallow a following known flag as the value of a value flag', () => {
    const r = parseArgs(['--model', '-p', 'hi']);
    expect(r.options.model).toBeUndefined();
    expect(r.options.print).toBe(true);
    expect(r.options.prompt).toBe('hi');
    expect(r.errors).toEqual(['--model needs a value']);
    expect(parseArgs(['--add-dir', '--verbose']).errors).toEqual(['--add-dir needs a value']);
    expect(parseArgs(['--cwd', '--']).errors).toEqual(['--cwd needs a value']);
    // --flag=value still allows a dash-leading value, and unknown dash words are still values
    expect(parseArgs(['--append-system-prompt=--verbose']).options.appendSystemPrompt).toBe('--verbose');
    expect(parseArgs(['--append-system-prompt', '-be terse']).options.appendSystemPrompt).toBe('-be terse');
  });

  it('treats a dash-leading argument with spaces as part of the prompt, not an option', () => {
    const r = parseArgs(['-p', '- fix the failing test']);
    expect(r.errors).toEqual([]);
    expect(r.options.prompt).toBe('- fix the failing test');
    expect(parseArgs(['--wat']).errors).toEqual(['unknown option: --wat']);
  });

  it('handles --flag=value, repeated flags, -- and -r forms', () => {
    const r = parseArgs(['--add-dir=a', '--add-dir', 'b', '--mcp-config=x.json', '--mcp-config', 'y.json', '--model=v1', '--model', 'flash']);
    expect(r.errors).toEqual([]);
    expect(r.options).toMatchObject({ addDir: ['a', 'b'], mcpConfig: ['x.json', 'y.json'], model: 'flash' });
    expect(parseArgs(['hello', '--', '-p', 'x']).options).toEqual({ prompt: 'hello -p x' });
    expect(parseArgs(['-r', '--', '-x']).options).toEqual({ resume: true, prompt: '-x' });
    expect(parseArgs(['--resume=abcd']).options.resume).toBe('abcd');
    expect(parseArgs(['--resume=']).options.resume).toBe(true);
  });
});
