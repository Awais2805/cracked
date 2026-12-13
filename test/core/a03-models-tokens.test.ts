import { describe, expect, it } from 'vitest';
import { costUsd, DEFAULT_MODEL, modelInfo, resolveModel } from '../../src/api/models.js';
import { estimateTokens } from '../../src/core/tokens.js';
import type { Message } from '../../src/types.js';

const usage = { input_tokens: 1000, output_tokens: 1000 };

describe('a03 costUsd', () => {
  it('prices unknown models whose id matches an Object.prototype key with the default rates', () => {
    const expected = costUsd('abliterated-model', usage);
    for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const c = costUsd(id, usage);
      expect(Number.isFinite(c), id).toBe(true);
      expect(c).toBeCloseTo(expected, 12);
    }
  });
});

describe('a03 resolveModel', () => {
  it('does not crash on a non-string model (bad settings.json or agent frontmatter) and falls back to the default', () => {
    expect(resolveModel(2 as unknown as string)).toBe(DEFAULT_MODEL);
    expect(resolveModel({} as unknown as string)).toBe(DEFAULT_MODEL);
    expect(resolveModel(undefined as unknown as string)).toBe(DEFAULT_MODEL);
    expect(modelInfo(2 as unknown as string).id).toBe(DEFAULT_MODEL);
  });

  it('still resolves aliases and ids case-insensitively', () => {
    expect(resolveModel(' FLASH ')).toBe('abliterated-model-large-flash');
    expect(resolveModel('Abliterated-Model')).toBe('abliterated-model');
    expect(resolveModel('custom-x')).toBe('custom-x');
  });
});

describe('a03 estimateTokens', () => {
  it('does not throw on malformed content (e.g. from a damaged session file)', () => {
    const bad = [
      { role: 'user', content: { text: 'hi' } },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: { oops: 1 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'y', content: null }] },
    ] as unknown as Message[];
    expect(() => estimateTokens(bad)).not.toThrow();
    expect(Number.isFinite(estimateTokens(bad))).toBe(true);
  });
});
