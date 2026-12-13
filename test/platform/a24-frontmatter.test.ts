import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFrontmatter } from '../../src/extensions/frontmatter.js';

describe('a24 parseFrontmatter edge cases', () => {
  afterEach(() => vi.restoreAllMocks());

  it('treats an empty frontmatter block as frontmatter, not body', () => {
    expect(parseFrontmatter('---\n---\nbody')).toEqual({ data: {}, body: 'body' });
    expect(parseFrontmatter('---\r\n---\r\nbody')).toEqual({ data: {}, body: 'body' });
    expect(parseFrontmatter('﻿---\n---')).toEqual({ data: {}, body: '' });
  });

  it('empty block does not swallow a later --- pair in the body', () => {
    expect(parseFrontmatter('---\n---\nx\n---\ny\n---\n')).toEqual({ data: {}, body: 'x\n---\ny\n---\n' });
  });

  it('handles CRLF and a BOM', () => {
    expect(parseFrontmatter('﻿---\r\nname: a\r\nd: b\r\n---\r\nhi\r\n')).toEqual({ data: { name: 'a', d: 'b' }, body: 'hi\r\n' });
  });

  it('stops at the first closing fence; later --- stays in the body', () => {
    expect(parseFrontmatter('---\nname: a\n---\nx\n---\ny')).toEqual({ data: { name: 'a' }, body: 'x\n---\ny' });
  });

  it('leaves text without a closing fence untouched', () => {
    expect(parseFrontmatter('---\nname: a\nbody')).toEqual({ data: {}, body: '---\nname: a\nbody' });
  });

  it('falls back to the lenient parser on invalid YAML', () => {
    const r = parseFrontmatter('---\ndescription: use when: x\n---\nb');
    expect(r.data).toEqual({ description: 'use when: x' });
    expect(r.warning).toMatch(/YAML error/);
  });

  it('does not emit process warnings for YAML warnings such as unknown tags', () => {
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    expect(parseFrontmatter('---\na: !foo bar\n---\n').data).toEqual({ a: 'bar' });
    expect(spy).not.toHaveBeenCalled();
  });
});
