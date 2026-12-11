import React from 'react';
import { Box, Text } from 'ink';
import { theme, G } from '../theme.js';
import { tildify } from '../format.js';
import type { HeaderInfo } from '../items.js';

const MODE_LABEL: Record<string, string> = {
  acceptEdits: 'accept edits',
  plan: 'plan',
  bypassPermissions: 'bypass permissions',
};

export const Header = React.memo(function Header({ info, width }: { info: HeaderInfo; width: number }) {
  const t = theme();
  const w = Math.min(Math.max(30, width), 78);
  const inner = w - 4;
  const cwd = tildify(info.cwd);
  const cwdShown = cwd.length > inner - 7 ? '…' + cwd.slice(cwd.length - (inner - 8)) : cwd;
  const row = (k: string, v: string) => t.faint(k.padEnd(7)) + v;
  const lines: string[] = [];
  lines.push(t.accent.bold(`${G.mark} cracked`) + ' ' + t.faint('v' + info.version));
  lines.push('');
  lines.push(row('model', t.text(info.modelAlias) + (info.modelAlias !== info.modelId ? t.faint(' · ' + info.modelId) : '')));
  lines.push(row('effort', t.text(info.effort)));
  lines.push(row('cwd', t.text(cwdShown)));
  if (info.mode !== 'default') lines.push(row('mode', modeColor(info.mode)(MODE_LABEL[info.mode] ?? info.mode)));
  const tip = (k: string, v: string) => t.accent(k) + ' ' + t.muted(v);
  const tips = [tip('/help', 'commands'), tip('@', 'mention files'), tip('!', 'shell'), tip('#', 'memory')];
  return (
    <Box flexDirection="column">
      <Box flexDirection="column" borderStyle="single" borderColor={t.p.violetDim} paddingX={1} width={w}>
        <Text>{lines.join('\n')}</Text>
        <Text>{'\n' + tips.join(t.faint('  ·  '))}</Text>
      </Box>
      {info.notices.map((n, i) => (
        <Text key={i}>{' ' + t.warn(G.notice) + ' ' + t.muted(n)}</Text>
      ))}
    </Box>
  );
});

export function modeColor(mode: string) {
  const t = theme();
  if (mode === 'acceptEdits') return t.ok;
  if (mode === 'plan') return t.violet;
  if (mode === 'bypassPermissions') return t.err;
  return t.muted;
}
