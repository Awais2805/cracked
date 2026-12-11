import React from 'react';
import { Box, Text } from 'ink';
import { theme, G } from '../theme.js';
import { renderMarkdown, wrap } from '../markdown.js';
import { renderDiff, diffStats, looksLikeDiff } from '../diff.js';
import { resultText, type Item } from '../items.js';
import { formatTokens, formatDuration, firstLine } from '../format.js';
import { Header } from './Header.js';
import { SpinnerGlyph } from './Spinner.js';

export interface ViewOpts {
  width: number;
  verbose: boolean;
  showThinking: boolean;
}

function safe(fn: () => string, fallback: string): string {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** A row with a fixed-width gutter glyph and a body. */
function Row({ glyph, children, marginTop = 1 }: { glyph: string; children: React.ReactNode; marginTop?: number }) {
  return (
    <Box flexDirection="row" marginTop={marginTop}>
      <Box width={2} flexShrink={0}>
        <Text>{glyph}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        {children}
      </Box>
    </Box>
  );
}

function clipLines(lines: string[], max: number, t = theme()): string[] {
  if (lines.length <= max) return lines;
  const more = lines.length - max;
  return [...lines.slice(0, max), t.faint(`… +${more} more line${more === 1 ? '' : 's'} (ctrl+o to expand)`)];
}

export function AssistantBody({ text, width, noHighlight }: { text: string; width: number; noHighlight?: boolean }) {
  const out = safe(() => renderMarkdown(text, { width, noHighlight }), text);
  return <Text>{out}</Text>;
}

/** Splits "Name(args)" into a bold name and muted args. */
export function toolLabelStyled(label: string): string {
  const t = theme();
  const i = label.indexOf('(');
  if (i <= 0) return t.text.bold(label);
  return t.text.bold(label.slice(0, i)) + t.muted(label.slice(i));
}

export function ToolBody({ item, width, verbose }: { item: Extract<Item, { kind: 'tool' }>; width: number; verbose: boolean }) {
  const t = theme();
  const r = item.result;
  const lines: string[] = [];
  const inner = Math.max(10, width - 2);
  if (item.status === 'running') {
    if (item.progress) {
      const pl = item.progress.split('\n').filter((l) => l.trim());
      const last = pl[pl.length - 1] ?? '';
      lines.push(t.faint(wrap(last, inner)[0] ?? ''));
    }
  } else if (r) {
    const text = resultText(r);
    const diff = r.display?.diff;
    if (r.isError) {
      const errLines = text.split('\n').filter((l) => l.trim());
      for (const l of clipLines(errLines, verbose ? 200 : 4)) lines.push(...wrap(t.err(l), inner));
    } else {
      if (r.display?.summary) {
        lines.push(t.muted(r.display.summary));
      } else if (diff) {
        const s = diffStats(diff);
        lines.push(t.muted(`${t.ok('+' + s.added)} ${t.err('-' + s.removed)} lines`));
      } else if (text.trim()) {
        const tl = text.replace(/\n+$/, '').split('\n');
        const show = verbose ? 200 : 3;
        for (const l of clipLines(tl, show)) lines.push(t.faint(wrap(l, inner)[0] ?? ''));
      } else {
        lines.push(t.faint('(no output)'));
      }
      if (verbose && r.display?.body) {
        const bl = r.display.body.replace(/\n+$/, '').split('\n');
        for (const l of clipLines(bl, 200)) lines.push(...wrap(t.faint(l), inner));
      }
      if (verbose && r.display?.summary && !diff && text.trim()) {
        const tl = text.replace(/\n+$/, '').split('\n');
        for (const l of clipLines(tl, 200)) lines.push(...wrap(t.faint(l), inner));
      }
    }
    if (diff && !r.isError) {
      lines.push(...safe(() => renderDiff(diff, { width: inner, maxLines: verbose ? 0 : 40 }).join('\n'), diff).split('\n'));
    }
    if (verbose && item.durationMs !== undefined) lines.push(t.faint(`took ${formatDuration(item.durationMs)}`));
  }
  if (!lines.length) return null;
  return (
    <Box flexDirection="row">
      <Box width={2} flexShrink={0}>
        <Text>{t.faint(G.result)}</Text>
      </Box>
      <Text>{lines.join('\n')}</Text>
    </Box>
  );
}

export function ToolRow({ item, width, verbose }: { item: Extract<Item, { kind: 'tool' }>; width: number; verbose: boolean }) {
  const t = theme();
  const glyph =
    item.status === 'running' ? <SpinnerGlyph /> : <Text>{item.status === 'ok' ? t.ok(G.ok) : t.err(G.fail)}</Text>;
  return (
    <Box flexDirection="row" marginTop={1}>
      <Box width={2} flexShrink={0}>
        {glyph}
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        <Text>{toolLabelStyled(item.label || item.name)}</Text>
        <ToolBody item={item} width={width - 2} verbose={verbose} />
      </Box>
    </Box>
  );
}

function boxLines(text: string, width: number): string {
  const lines: string[] = [];
  for (const l of text.replace(/\n+$/, '').split('\n')) lines.push(...wrap(l, Math.max(10, width)));
  return lines.join('\n');
}

export const ItemView = React.memo(function ItemView({ item, opts }: { item: Item; opts: ViewOpts }) {
  const t = theme();
  const { width, verbose, showThinking } = opts;
  const body = Math.max(10, width - 3);
  try {
    switch (item.kind) {
      case 'header':
        return <Header info={item.info} width={width} />;
      case 'user': {
        const text = item.label ?? item.text;
        const lines = wrap(text, body).join('\n');
        return (
          <Row glyph={t.accent.bold(G.user)}>
            <Text>{t.text(lines)}</Text>
          </Row>
        );
      }
      case 'assistant':
        return (
          <Row glyph={item.cont ? ' ' : t.violet(G.assistant)}>
            <AssistantBody text={item.text} width={body} />
          </Row>
        );
      case 'thinking': {
        const text = item.text.trim();
        if (!text) return null;
        const expanded = verbose || showThinking;
        const shown = expanded ? text : firstLine(text);
        const more = !expanded && text.includes('\n');
        const lines = wrap(t.faint.italic(shown), body);
        if (!expanded && lines.length > 1) lines.length = 1;
        return (
          <Row glyph={t.faint(G.thinking)}>
            <Text>
              {lines.join('\n')}
              {more ? t.faint(' (ctrl+o to expand)') : ''}
            </Text>
          </Row>
        );
      }
      case 'tool':
        return <ToolRow item={item} width={width} verbose={verbose} />;
      case 'notice': {
        const paint = item.level === 'error' ? t.err : item.level === 'warn' ? t.warn : t.muted;
        return (
          <Row glyph={paint(G.notice)}>
            <Text>{paint(wrap(item.text, body).join('\n'))}</Text>
          </Row>
        );
      }
      case 'hook':
        return (
          <Row glyph={item.blocked ? t.err(G.hook) : t.violet(G.hook)}>
            <Text>
              {t.faint(item.event + ' hook') + ' ' + (item.blocked ? t.err('blocked: ') : '') + t.muted(wrap(item.text, body - 12).join('\n'))}
            </Text>
          </Row>
        );
      case 'compact':
        return (
          <Row glyph={t.accent('≡')}>
            <Text>
              {t.muted(`conversation compacted, ${formatTokens(item.before)} → ${formatTokens(item.after)} tokens`)}
              {verbose && item.summary ? '\n' + t.faint(wrap(item.summary, body).join('\n')) : ''}
            </Text>
          </Row>
        );
      case 'retry':
        return (
          <Row glyph={t.warn(G.retry)}>
            <Text>
              {t.warn(`retrying in ${Math.round(item.delayMs / 100) / 10}s`) + t.faint(` (attempt ${item.attempt}) `) + t.muted(wrap(item.error, body - 30).join('\n'))}
            </Text>
          </Row>
        );
      case 'command':
        return (
          <Box flexDirection="column" marginTop={1} borderStyle="single" borderColor={t.p.border} paddingX={1} width={Math.max(20, width - 1)}>
            {item.title ? <Text>{t.violet.bold(item.title)}</Text> : null}
            <Text>{boxLines(item.text, width - 5)}</Text>
          </Box>
        );
      case 'bash': {
        const out = item.output.replace(/\n+$/, '');
        const ol = out ? out.split('\n') : [];
        const shown = clipLines(ol, verbose ? 400 : 20);
        const paint = item.error ? t.err : t.muted;
        return (
          <Box flexDirection="column" marginTop={1}>
            <Box flexDirection="row">
              <Box width={2} flexShrink={0}>
                <Text>{t.warn.bold('!')}</Text>
              </Box>
              <Text>{t.text(wrap(item.command, body).join('\n'))}</Text>
            </Box>
            <Box flexDirection="row">
              <Box width={2} flexShrink={0}>
                <Text>{t.faint(G.result)}</Text>
              </Box>
              <Text>
                {shown.length ? shown.map((l) => wrap(paint(l), body - 1).join('\n')).join('\n') : t.faint('(no output)')}
                {item.code !== null && item.code !== 0 ? '\n' + t.err(`exit ${item.code}`) : ''}
              </Text>
            </Box>
          </Box>
        );
      }
      case 'memory':
        return (
          <Row glyph={t.violet.bold('#')}>
            <Text>{t.text(wrap(item.text, body).join('\n')) + '\n' + t.faint(`saved to ${item.file}`)}</Text>
          </Row>
        );
      case 'interrupted':
        return (
          <Row glyph={t.err('■')} marginTop={0}>
            <Text>{t.err('interrupted') + t.faint(' · what should cracked do instead?')}</Text>
          </Row>
        );
      default:
        return null;
    }
  } catch (e) {
    return <Text>{String((item as any).text ?? '')}</Text>;
  }
});

export { looksLikeDiff };
