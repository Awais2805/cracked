import React, { useState } from 'react';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import { theme, G } from '../theme.js';
import { useKeyHandler } from '../hooks.js';
import { isKey, type KeyEvent } from '../keys.js';
import { truncateEnd } from '../format.js';

export interface SelectItem<V = string> {
  value: V;
  label: string;
  hint?: string;
  detail?: string;
  current?: boolean;
  disabled?: boolean;
}

export interface SelectListProps<V> {
  title: string;
  subtitle?: string;
  items: SelectItem<V>[];
  width: number;
  maxVisible?: number;
  initialIndex?: number;
  /** read-only lists: enter just closes */
  readOnly?: boolean;
  filterable?: boolean;
  footer?: string;
  onSelect(item: SelectItem<V>, index: number): void;
  onCancel(): void;
  /** extra keys (e.g. 'd' to delete) — return true to consume */
  onKey?(k: KeyEvent, item: SelectItem<V> | undefined): boolean;
  priority?: number;
}

export function SelectList<V>(p: SelectListProps<V>) {
  const t = theme();
  const [idx, setIdx] = useState(Math.max(0, Math.min(p.initialIndex ?? 0, p.items.length - 1)));
  const [filter, setFilter] = useState('');
  const items = p.filterable && filter
    ? p.items.filter((i) => (i.label + ' ' + (i.hint ?? '') + ' ' + (i.detail ?? '')).toLowerCase().includes(filter.toLowerCase()))
    : p.items;
  const sel = Math.max(0, Math.min(idx, items.length - 1));
  const maxVisible = p.maxVisible ?? 10;
  const top = Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), items.length - maxVisible));
  const visible = items.slice(top, top + maxVisible);

  useKeyHandler((k) => {
    if (p.onKey && p.onKey(k, items[sel])) return true;
    if (k.name === 'escape' || isKey(k, 'c', { ctrl: true })) {
      if (filter) setFilter('');
      else p.onCancel();
      return true;
    }
    if (k.name === 'up' || isKey(k, 'p', { ctrl: true })) {
      setIdx(sel <= 0 ? items.length - 1 : sel - 1);
      return true;
    }
    if (k.name === 'down' || isKey(k, 'n', { ctrl: true }) || (k.name === 'tab' && !k.shift)) {
      setIdx(sel >= items.length - 1 ? 0 : sel + 1);
      return true;
    }
    if (k.name === 'pageup') {
      setIdx(Math.max(0, sel - maxVisible));
      return true;
    }
    if (k.name === 'pagedown') {
      setIdx(Math.min(items.length - 1, sel + maxVisible));
      return true;
    }
    if (k.name === 'return') {
      if (p.readOnly) p.onCancel();
      else {
        const it = items[sel];
        if (it && !it.disabled) p.onSelect(it, p.items.indexOf(it));
      }
      return true;
    }
    if (p.filterable) {
      if (k.name === 'backspace') {
        setFilter((f) => f.slice(0, -1));
        return true;
      }
      if (k.name === 'char' && !k.meta && k.text) {
        setFilter((f) => f + k.text);
        setIdx(0);
        return true;
      }
    } else if (k.name === 'char' && k.text && /^[1-9]$/.test(k.text) && !p.readOnly) {
      const it = items[+k.text - 1];
      if (it && !it.disabled) p.onSelect(it, p.items.indexOf(it));
      return true;
    }
    return true; // modal: swallow everything else
  }, p.priority ?? 90);

  const labelW = Math.min(
    Math.max(8, ...visible.map((i) => stringWidth(i.label))),
    Math.floor(p.width * 0.45),
  );
  const lines = visible.map((it, i) => {
    const active = top + i === sel;
    const pointer = active ? t.accent(G.pointer) : ' ';
    const label = truncateEnd(it.label, labelW);
    const lab = it.disabled ? t.faint(label) : active ? t.accent.bold(label) : t.text(label);
    const pad = ' '.repeat(Math.max(0, labelW - stringWidth(label)));
    const cur = it.current ? ' ' + t.ok(G.check) : '  ';
    const hintRoom = Math.max(0, p.width - labelW - 10);
    const extra = [it.hint, it.detail].filter(Boolean).join('  ');
    return `${pointer} ${lab}${pad}${cur} ${t.faint(truncateEnd(extra, hintRoom))}`;
  });
  const footer =
    p.footer ??
    (p.readOnly ? '↑/↓ scroll · esc close' : '↑/↓ select · enter confirm · esc cancel') + (p.filterable ? ' · type to filter' : '');
  return (
    <Box flexDirection="column" borderStyle="single" borderColor={t.p.violetDim} paddingX={1} width={p.width}>
      <Text>
        {t.violet.bold(p.title)}
        {p.subtitle ? '  ' + t.faint(p.subtitle) : ''}
        {filter ? '  ' + t.accent('filter: ' + filter) : ''}
      </Text>
      {items.length === 0 ? <Text>{t.faint('  (nothing here)')}</Text> : <Text>{lines.join('\n')}</Text>}
      {items.length > maxVisible ? <Text>{t.faint(`  ${sel + 1}/${items.length}`)}</Text> : null}
      <Text>{t.faint(footer)}</Text>
    </Box>
  );
}
