import React, { useState } from 'react';
import { Box, Text } from 'ink';
import chalk from 'chalk';
import { theme, G } from '../theme.js';
import { useKeyHandler } from '../hooks.js';
import { isKey } from '../keys.js';
import * as ed from '../editor.js';

/** A one-line modal text field (used by pickers). */
export function TextField(props: {
  label: string;
  placeholder?: string;
  width: number;
  onSubmit(text: string): void;
  onCancel(): void;
  priority?: number;
}) {
  const t = theme();
  const [buf, setBuf] = useState<ed.Buf>(ed.EMPTY);
  useKeyHandler((k) => {
    if (k.name === 'escape' || isKey(k, 'c', { ctrl: true })) {
      props.onCancel();
      return true;
    }
    if (k.name === 'return') {
      props.onSubmit(buf.text.trim());
      return true;
    }
    let b = buf;
    if (k.name === 'char' && k.text && !k.meta) b = ed.insert(b, k.text);
    else if (k.name === 'paste' && k.text) b = ed.insert(b, k.text.replace(/[\r\n]+/g, ' '));
    else if (k.name === 'backspace') b = k.meta ? ed.deleteWordBack(b) : ed.backspace(b);
    else if (k.name === 'delete') b = ed.del(b);
    else if (k.name === 'left') b = ed.left(b);
    else if (k.name === 'right') b = ed.right(b);
    else if (k.name === 'home' || isKey(k, 'a', { ctrl: true })) b = ed.home(b);
    else if (k.name === 'end' || isKey(k, 'e', { ctrl: true })) b = ed.end(b);
    else if (isKey(k, 'w', { ctrl: true })) b = ed.deleteWordBack(b);
    else if (isKey(k, 'u', { ctrl: true })) b = ed.killLineBack(b);
    setBuf(b);
    return true;
  }, props.priority ?? 95);
  const cp = buf.text.codePointAt(buf.cursor);
  const ch = cp === undefined ? ' ' : String.fromCodePoint(cp);
  const shown = buf.text
    ? buf.text.slice(0, buf.cursor) + chalk.inverse(ch) + buf.text.slice(buf.cursor + (cp === undefined ? 0 : ch.length))
    : chalk.inverse(' ') + t.faint(props.placeholder ?? '');
  return (
    <Box flexDirection="column" borderStyle="single" borderColor={t.p.violetDim} paddingX={1} width={props.width}>
      <Text>{t.violet.bold(props.label)}</Text>
      <Text>{t.accent(G.user) + ' ' + shown}</Text>
      <Text>{t.faint('enter to save · esc to cancel')}</Text>
    </Box>
  );
}
