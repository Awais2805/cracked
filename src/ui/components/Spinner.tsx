import React, { useEffect, useState } from 'react';
import chalk from 'chalk';
import { Box, Text } from 'ink';
import { theme, G } from '../theme.js';
import { useTick } from '../hooks.js';
import { formatTokens } from '../format.js';

/** A two-cell braille "charge" wave. */
const CHARGE = ['⡀⠀', '⣀⠀', '⣄⡀', '⣤⣀', '⣦⣄', '⣶⣤', '⣷⣦', '⣿⣶', '⢿⣷', '⠻⣿', '⠛⢿', '⠙⠻', '⠈⠛', '⠀⠙', '⠀⠈', '⠀⠀'];
/** single-cell arc used on running tool rows */
const ARC = ['⠂', '⠆', '⠖', '⠶', '⠷', '⠿', '⠻', '⠛', '⠙', '⠉', '⠁'];

const VERBS = [
  'charging', 'arcing', 'sparking', 'overclocking', 'soldering', 'rewiring', 'conducting', 'jolting',
  'fusing', 'amping up', 'cracking on', 'surging', 'crackling', 'grounding', 'tinkering', 'zapping',
  'hot-wiring', 'tracing', 'spinning up', 'tuning',
];

export const SpinnerGlyph = React.memo(function SpinnerGlyph() {
  const t = theme();
  const n = useTick(90);
  return <Text>{t.accent(ARC[n % ARC.length]!)}</Text>;
});

export interface StatusProps {
  startedAt: number;
  outTokens: number;
  verb?: string;
  activeTodo?: string;
  compacting?: boolean;
}

/** The animated status line shown while a turn runs. */
export const StatusLine = React.memo(function StatusLine(p: StatusProps) {
  const t = theme();
  const n = useTick(80);
  const [verbIdx, setVerbIdx] = useState(() => Math.floor(Math.random() * VERBS.length));
  useEffect(() => {
    const id = setInterval(() => setVerbIdx((i) => (i + 1 + Math.floor(Math.random() * 3)) % VERBS.length), 3500);
    return () => clearInterval(id);
  }, []);
  const secs = Math.floor((Date.now() - p.startedAt) / 1000);
  const verb = p.compacting ? 'compacting' : p.verb ?? VERBS[verbIdx]!;
  // the bolt pulses between the accent and its dim shade
  const bolt = n % 10 < 5 ? t.accent(G.mark) : chalk.hex(t.p.accentDim)(G.mark);
  const frame = t.accent(CHARGE[n % CHARGE.length]!);
  const dots = '.'.repeat(1 + (Math.floor(n / 4) % 3)).padEnd(3);
  const meta = [`${secs}s`];
  if (p.outTokens > 0) meta.push(`↓ ${formatTokens(p.outTokens)} tokens`);
  meta.push('esc to interrupt');
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text>
        {bolt + frame + ' ' + t.accent(verb) + t.accent(dots) + ' ' + t.faint('(' + meta.join(' · ') + ')')}
      </Text>
      {p.activeTodo ? <Text>{'   ' + t.faint('└ ') + t.muted(p.activeTodo)}</Text> : null}
    </Box>
  );
});

