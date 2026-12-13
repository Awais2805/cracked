import React from 'react';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import type { PermissionMode, TodoItem } from '../../types.js';
import { theme, G } from '../theme.js';
import { formatCost } from '../format.js';
import type { InputMode } from './PromptInput.js';

export interface FooterProps {
  width: number;
  mode: PermissionMode;
  inputMode: InputMode;
  modelAlias: string;
  contextLeftPct: number | null;
  costUsd: number;
  statusLine?: string | null;
  hint?: string | null;
  queued: number;
  verbose: boolean;
}

export function modeHint(mode: PermissionMode): string | null {
  const t = theme();
  switch (mode) {
    case 'acceptEdits':
      return t.ok('»» accept edits on') + t.faint(' (shift+tab to cycle)');
    case 'plan':
      return t.violet('◇ plan mode on') + t.faint(' (shift+tab to cycle)');
    case 'bypassPermissions':
      return t.err('!! bypass permissions on') + t.faint(' (shift+tab to cycle)');
    default:
      return null;
  }
}

export const Footer = React.memo(function Footer(p: FooterProps) {
  const t = theme();
  let left: string;
  if (p.hint) left = t.warn(p.hint);
  else if (p.inputMode === 'bash') left = t.warn('! bash mode') + t.faint(' · runs in the cwd, output joins the context');
  else if (p.inputMode === 'memory') left = t.violet('# memory mode') + t.faint(' · enter picks the memory file');
  else left = modeHint(p.mode) ?? t.faint('? for shortcuts');
  if (p.queued > 0 && !p.hint) left += t.faint(`  ·  ${p.queued} queued`);
  if (p.verbose && !p.hint) left += t.faint('  ·  verbose');

  let right: string;
  if (p.statusLine) right = p.statusLine;
  else {
    const parts = [t.accent(p.modelAlias)];
    if (p.contextLeftPct !== null) {
      const pct = Math.max(0, Math.min(100, Math.round(p.contextLeftPct)));
      const paint = pct < 15 ? t.err : pct < 35 ? t.warn : t.muted;
      parts.push(paint(`${pct}% context left`));
    }
    parts.push(t.muted(formatCost(p.costUsd)));
    right = parts.join(t.faint(' · '));
  }
  const lw = stringWidth(left);
  const rw = stringWidth(right);
  const inner = p.width - 2;
  if (lw + rw + 2 > inner) {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Text wrap="truncate-end">{left}</Text>
        <Text wrap="truncate-end">{right}</Text>
      </Box>
    );
  }
  return (
    <Box paddingX={1}>
      <Text>{left + ' '.repeat(inner - lw - rw) + right}</Text>
    </Box>
  );
});

export const TodoPanel = React.memo(function TodoPanel({ todos, width }: { todos: TodoItem[]; width: number }) {
  const t = theme();
  if (!todos.length) return null;
  const done = todos.filter((x) => x.status === 'completed').length;
  const lines = todos.slice(0, 12).map((x) => {
    const text = x.status === 'in_progress' ? x.activeForm || x.content : x.content;
    const trimmed = stringWidth(text) > width - 6 ? text.slice(0, Math.max(0, width - 7)) + '…' : text;
    if (x.status === 'completed') return t.faint(G.todoDone + ' ') + t.faint.strikethrough(trimmed);
    if (x.status === 'in_progress') return t.accent(G.todoActive + ' ') + t.accent.bold(trimmed);
    return t.muted(G.todoPending + ' ') + t.text(trimmed);
  });
  if (todos.length > 12) lines.push(t.faint(`  … +${todos.length - 12} more`));
  return (
    <Box flexDirection="column" paddingX={1} marginTop={1}>
      <Text>{t.violet.bold('todos') + t.faint(` ${done}/${todos.length} · ctrl+t to hide`)}</Text>
      <Text>{lines.join('\n')}</Text>
    </Box>
  );
});

const SHORTCUTS: Array<[string, string]> = [
  ['/', 'commands'],
  ['@', 'mention a file'],
  ['!', 'bash mode'],
  ['#', 'add to memory'],
  ['enter', 'send (queues while running)'],
  ['ctrl+j / \\⏎', 'newline'],
  ['esc', 'interrupt · esc esc clears'],
  ['←', 'chat list (on an empty prompt)'],
  ['shift+tab', 'cycle permission mode'],
  ['ctrl+o', 'verbose output'],
  ['ctrl+t', 'todo list'],
  ['ctrl+l', 'redraw screen'],
  ['ctrl+c', 'clear · twice to exit'],
  ['↑ / ↓', 'history'],
  ['ctrl+w / ctrl+u', 'delete word / line'],
];

export const ShortcutsPanel = React.memo(function ShortcutsPanel({ width }: { width: number }) {
  const t = theme();
  const keyW = Math.max(...SHORTCUTS.map(([k]) => stringWidth(k))) + 2;
  const colW = keyW + Math.max(...SHORTCUTS.map(([, d]) => stringWidth(d))) + 3;
  const cols = width >= colW * 2 + 2 ? 2 : 1;
  const rows: string[] = [];
  const per = Math.ceil(SHORTCUTS.length / cols);
  for (let r = 0; r < per; r++) {
    let line = '';
    for (let c = 0; c < cols; c++) {
      const e = SHORTCUTS[c * per + r];
      if (!e) continue;
      const cell = t.accent(e[0]) + ' '.repeat(keyW - stringWidth(e[0])) + t.muted(e[1]);
      line += cell + ' '.repeat(Math.max(1, colW - stringWidth(cell)));
    }
    rows.push(line.trimEnd());
  }
  return (
    <Box paddingX={1}>
      <Text>{rows.join('\n')}</Text>
    </Box>
  );
});
