import { appendFileSync } from 'node:fs';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useStdin, useStdout } from 'ink';
import { KeyParser, KeyRouter, type KeyHandler } from './keys.js';

export const KeyRouterContext = createContext<KeyRouter | null>(null);

/** Register a key handler at a priority; return true from it to consume the key. */
export function useKeyHandler(fn: KeyHandler, prio: number, active = true): void {
  const router = useContext(KeyRouterContext);
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!router || !active) return;
    return router.add(prio, ref);
  }, [router, prio, active]);
}

/** Owns raw mode + bracketed paste and feeds stdin chunks into the router. */
export function useRawInput(router: KeyRouter): void {
  const { setRawMode, isRawModeSupported, internal_eventEmitter } = useStdin();
  const { stdout } = useStdout();
  useEffect(() => {
    if (isRawModeSupported) setRawMode(true);
    const isTty = !!(stdout as any).isTTY;
    if (isTty) stdout.write('\x1b[?2004h');
    const parser = new KeyParser();
    const onData = (data: string | Buffer) => {
      const chunk = typeof data === 'string' ? data : data.toString('utf8');
      const keys = parser.feed(chunk);
      if (process.env.CRACKED_KEYLOG) appendFileSync(process.env.CRACKED_KEYLOG, JSON.stringify(chunk) + ' => ' + JSON.stringify(keys) + '\n');
      for (const k of keys) router.dispatch(k);
    };
    internal_eventEmitter?.on('input', onData);
    return () => {
      internal_eventEmitter?.removeListener('input', onData);
      if (isTty) stdout.write('\x1b[?2004l');
      if (isRawModeSupported) setRawMode(false);
    };
  }, [router, setRawMode, isRawModeSupported, internal_eventEmitter, stdout]);
}

export function useTerminalSize(): { columns: number; rows: number } {
  const { stdout } = useStdout();
  const get = () => ({ columns: stdout.columns || 80, rows: stdout.rows || 24 });
  const [size, setSize] = useState(get);
  useEffect(() => {
    const on = () => setSize(get());
    stdout.on('resize', on);
    return () => {
      stdout.off('resize', on);
    };
  }, [stdout]);
  return size;
}

export function useInterval(fn: () => void, ms: number | null): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (ms === null) return;
    const id = setInterval(() => ref.current(), ms);
    return () => clearInterval(id);
  }, [ms]);
}

/** Re-render every `ms` while active and return the tick count. */
export function useTick(ms: number, active = true): number {
  const [n, setN] = useState(0);
  useInterval(() => setN((x) => x + 1), active ? ms : null);
  return n;
}
