import React, { useState } from 'react';
import { Box, Text } from 'ink';
import type { PermissionDecision, PermissionMode, PermissionRequest } from '../../types.js';
import { theme, G } from '../theme.js';
import { useKeyHandler } from '../hooks.js';
import { isKey } from '../keys.js';
import { looksLikeDiff, renderDiff } from '../diff.js';
import { renderMarkdown, wrap } from '../markdown.js';
import * as ed from '../editor.js';

interface Option {
  label: string;
  decide: () => { decision: PermissionDecision; mode?: PermissionMode } | 'feedback';
}

export interface PermissionDialogProps {
  req: PermissionRequest;
  width: number;
  onDone(decision: PermissionDecision, modeAfter?: PermissionMode): void;
}

function buildOptions(req: PermissionRequest): Option[] {
  if (req.toolName === 'ExitPlanMode') {
    return [
      { label: 'Yes, start coding (auto-accept edits)', decide: () => ({ decision: { behavior: 'allow' }, mode: 'acceptEdits' }) },
      { label: 'Yes, start coding (ask for each edit)', decide: () => ({ decision: { behavior: 'allow' }, mode: 'default' }) },
      { label: 'No, keep planning', decide: () => 'feedback' },
    ];
  }
  const opts: Option[] = [{ label: 'Yes', decide: () => ({ decision: { behavior: 'allow' } }) }];
  if (req.suggestedRule) {
    const t = theme();
    opts.push({
      label: `Yes, and don't ask again for ${t.accent(req.suggestedRule)} this session`,
      decide: () => ({ decision: { behavior: 'allow', remember: 'session' } }),
    });
    opts.push({
      label: 'Yes, always (save to project settings)',
      decide: () => ({ decision: { behavior: 'allow', remember: 'project' } }),
    });
  }
  opts.push({ label: 'No, and tell cracked what to do differently', decide: () => 'feedback' });
  return opts;
}

export function PermissionDialog({ req, width, onDone }: PermissionDialogProps) {
  const t = theme();
  const options = React.useMemo(() => buildOptions(req), [req]);
  const [sel, setSel] = useState(0);
  const [feedback, setFeedback] = useState<ed.Buf | null>(null);
  const inner = Math.max(20, width - 4);

  const choose = (i: number) => {
    const o = options[i];
    if (!o) return;
    const r = o.decide();
    if (r === 'feedback') setFeedback(ed.EMPTY);
    else onDone(r.decision, r.mode);
  };

  useKeyHandler((k) => {
    if (feedback) {
      if (k.name === 'escape') {
        setFeedback(null);
        return true;
      }
      if (k.name === 'return' && !k.meta) {
        const fb = feedback.text.trim();
        onDone({ behavior: 'deny', feedback: fb || undefined });
        return true;
      }
      if (isKey(k, 'c', { ctrl: true })) {
        onDone({ behavior: 'deny' });
        return true;
      }
      let b = feedback;
      if (k.name === 'char' && k.text && !k.meta) b = ed.insert(b, k.text);
      else if (k.name === 'paste' && k.text) b = ed.insert(b, k.text.replace(/\r\n?/g, '\n'));
      else if (k.name === 'backspace') b = k.meta ? ed.deleteWordBack(b) : ed.backspace(b);
      else if (k.name === 'delete') b = ed.del(b);
      else if (k.name === 'left') b = k.meta || k.ctrl ? ed.wordLeft(b) : ed.left(b);
      else if (k.name === 'right') b = k.meta || k.ctrl ? ed.wordRight(b) : ed.right(b);
      else if (k.name === 'home' || isKey(k, 'a', { ctrl: true })) b = ed.home(b);
      else if (k.name === 'end' || isKey(k, 'e', { ctrl: true })) b = ed.end(b);
      else if (isKey(k, 'w', { ctrl: true })) b = ed.deleteWordBack(b);
      else if (isKey(k, 'u', { ctrl: true })) b = ed.killLineBack(b);
      setFeedback(b);
      return true;
    }
    if (k.name === 'escape' || isKey(k, 'c', { ctrl: true })) {
      onDone({ behavior: 'deny' });
      return true;
    }
    if (k.name === 'up' || (k.name === 'tab' && k.shift)) {
      setSel((s) => (s <= 0 ? options.length - 1 : s - 1));
      return true;
    }
    if (k.name === 'down' || k.name === 'tab') {
      setSel((s) => (s >= options.length - 1 ? 0 : s + 1));
      return true;
    }
    if (k.name === 'return') {
      choose(sel);
      return true;
    }
    if (k.name === 'char' && k.text && /^[1-9]$/.test(k.text)) {
      const i = +k.text - 1;
      if (i < options.length) {
        setSel(i);
        choose(i);
      }
      return true;
    }
    if (k.name === 'char' && (k.text === 'y' || k.text === 'Y')) {
      choose(0);
      return true;
    }
    if (k.name === 'char' && (k.text === 'n' || k.text === 'N')) {
      choose(options.length - 1);
      return true;
    }
    return true; // modal
  }, 100);

  let detail: string[] = [];
  try {
    if (req.detail) {
      if (req.toolName === 'ExitPlanMode') {
        detail = renderMarkdown(req.detail, { width: inner - 2 }).split('\n');
        if (detail.length > 40) detail = [...detail.slice(0, 40), t.faint(`… +${detail.length - 40} more lines`)];
      } else if (looksLikeDiff(req.detail)) {
        detail = renderDiff(req.detail, { width: inner - 2, maxLines: 30 });
      } else {
        const raw = req.detail.replace(/\n+$/, '').split('\n');
        const shown = raw.slice(0, 20);
        detail = shown.flatMap((l) => wrap(t.text(l), inner - 4).map((s) => t.faint('│ ') + s));
        if (raw.length > 20) detail.push(t.faint(`│ … +${raw.length - 20} more lines`));
      }
    }
  } catch {
    detail = (req.detail ?? '').split('\n').slice(0, 20);
  }

  const optionLines = options.map((o, i) => {
    const active = i === sel && !feedback;
    const num = `${i + 1}.`;
    // long labels wrap under the label, not under the pointer
    const head = active ? t.accent(G.pointer + ' ' + num + ' ') : '  ' + t.faint(num + ' ');
    const indent = ' '.repeat(num.length + 3);
    const label = wrap(o.label, Math.max(8, inner - indent.length)).map((l) => (active ? t.accent.bold(l) : t.text(l)));
    return head + label.join('\n' + indent);
  });

  const fbText = feedback ? feedback.text.slice(0, feedback.cursor) + '█' + feedback.text.slice(feedback.cursor) : '';
  return (
    <Box flexDirection="column" borderStyle="single" borderColor={t.p.accentDim} paddingX={1} width={width}>
      <Text>{t.accent.bold(G.mark + ' ' + req.title)}</Text>
      {req.summary ? <Text>{wrap(t.text.bold(req.summary), inner).join('\n')}</Text> : null}
      {detail.length ? (
        <Box marginTop={1}>
          <Text>{detail.join('\n')}</Text>
        </Box>
      ) : null}
      <Box marginTop={1} flexDirection="column">
        <Text>{t.muted(req.toolName === 'ExitPlanMode' ? 'Ready to code? Here is the plan.' : 'Allow this?')}</Text>
        <Text>{optionLines.join('\n')}</Text>
      </Box>
      {feedback ? (
        <Box marginTop={1} flexDirection="column">
          <Text>{t.muted('Tell cracked what to do differently (enter to send, esc to go back):')}</Text>
          <Text>{t.accent(G.user + ' ') + (feedback.text ? t.text(fbText) : t.faint('█ e.g. use the existing helper instead'))}</Text>
        </Box>
      ) : (
        <Text>{t.faint('↑/↓ or 1-' + options.length + ' to choose · enter confirm · esc deny')}</Text>
      )}
    </Box>
  );
}
