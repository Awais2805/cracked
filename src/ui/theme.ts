/**
 * cracked visual identity: an electric acid-green accent, a violet secondary,
 * neutral greys (tuned per dark/light theme) and the usual status colours.
 * Everything that paints goes through here so the palette stays consistent.
 */
import chalk, { type ChalkInstance } from 'chalk';

export type ThemeName = 'dark' | 'light';

export interface Palette {
  accent: string;
  accentDim: string;
  violet: string;
  violetDim: string;
  text: string;
  muted: string;
  faint: string;
  border: string;
  ok: string;
  err: string;
  warn: string;
  info: string;
  codeBg: string;
  addBg: string;
  delBg: string;
}

const DARK: Palette = {
  accent: '#B6FF3B',
  accentDim: '#7FB82A',
  violet: '#8B5CF6',
  violetDim: '#6D4BC2',
  text: '#E6E6E6',
  muted: '#9A9A9A',
  faint: '#5E5E5E',
  border: '#4A4A4A',
  ok: '#4ADE80',
  err: '#F87171',
  warn: '#FACC15',
  info: '#60A5FA',
  codeBg: '#2A3320',
  addBg: '#16351F',
  delBg: '#3F1A1A',
};

const LIGHT: Palette = {
  accent: '#4D8A00',
  accentDim: '#5E8F1F',
  violet: '#6D28D9',
  violetDim: '#7C5BD6',
  text: '#1F1F1F',
  muted: '#5F5F5F',
  faint: '#8A8A8A',
  border: '#B5B5B5',
  ok: '#15803D',
  err: '#B91C1C',
  warn: '#A16207',
  info: '#1D4ED8',
  codeBg: '#E8F5D0',
  addBg: '#D7F5DD',
  delBg: '#FBDADA',
};

export interface Theme {
  name: ThemeName;
  p: Palette;
  accent: ChalkInstance;
  violet: ChalkInstance;
  muted: ChalkInstance;
  faint: ChalkInstance;
  ok: ChalkInstance;
  err: ChalkInstance;
  warn: ChalkInstance;
  info: ChalkInstance;
  text: ChalkInstance;
  code: ChalkInstance;
  addLine: ChalkInstance;
  delLine: ChalkInstance;
}

export function makeTheme(name: ThemeName = 'dark'): Theme {
  const p = name === 'light' ? LIGHT : DARK;
  return {
    name,
    p,
    accent: chalk.hex(p.accent),
    violet: chalk.hex(p.violet),
    muted: chalk.hex(p.muted),
    faint: chalk.hex(p.faint),
    ok: chalk.hex(p.ok),
    err: chalk.hex(p.err),
    warn: chalk.hex(p.warn),
    info: chalk.hex(p.info),
    text: chalk.hex(p.text),
    code: chalk.bgHex(p.codeBg).hex(p.accent),
    addLine: chalk.bgHex(p.addBg).hex(p.ok),
    delLine: chalk.bgHex(p.delBg).hex(p.err),
  };
}

/** Glyphs used across the UI (kept in one place so the look stays coherent). */
export const G = {
  mark: '⌖',
  user: '›',
  assistant: '◆',
  ok: '✓',
  fail: '✗',
  result: '↳',
  thinking: '◌',
  notice: '•',
  hook: '⚑',
  retry: '↻',
  queued: '⋯',
  todoPending: '☐',
  todoActive: '■',
  todoDone: '☒',
  pointer: '▸',
  check: '✓',
} as const;

/**
 * The cracked mascot: a small Corinthian helmet (a masked face), echoing the
 * website hero. Three rows; the eye-slit is in the text colour, the rest accent.
 */
export function mascot(t: Theme): string[] {
  return [t.accent('▟▀▀▙'), t.accent('▐') + t.text('◣◢') + t.accent('▌'), t.accent(' ▀▀ ')];
}

let current: Theme = makeTheme('dark');
export function theme(): Theme {
  return current;
}
export function setTheme(name: ThemeName | undefined): Theme {
  current = makeTheme(name === 'light' ? 'light' : 'dark');
  return current;
}
