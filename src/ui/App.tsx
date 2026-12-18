/**
 * The interactive cracked TUI. startInteractive() renders the Ink app and
 * resolves when the user exits.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Static, Text, render, useApp, useStdout } from 'ink';
import type {
  AgentApi,
  AgentEvent,
  AppDeps,
  CommandContext,
  CommandResult,
  Message,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  SessionStore,
  TodoItem,
} from '../types.js';
import { setTheme, theme, G } from './theme.js';
import { KeyRouter } from './keys.js';
import { KeyRouterContext, useInterval, useKeyHandler, useRawInput, useTerminalSize } from './hooks.js';
import { newId, resumeItems, type HeaderInfo, type Item } from './items.js';
import { splitStable, renderMarkdown } from './markdown.js';
import * as ed from './editor.js';
import { ItemView, ToolRow, type ViewOpts } from './components/ItemView.js';
import { StatusLine } from './components/Spinner.js';
import { PromptInput, modeOf } from './components/PromptInput.js';
import { Footer, TodoPanel, ShortcutsPanel } from './components/Footer.js';
import { PermissionDialog } from './components/PermissionDialog.js';
import { MemoryTargetPicker, Picker, type PickerKind } from './components/Pickers.js';
import { bashContextMessage, runBash, runStatusLine } from './actions.js';
import { addMemoryNote, type MemoryTarget } from '../prompt/memory.js';
import { memoryFilePath } from '../prompt/system.js';
import { backgroundFollowUp, unannouncedBackground } from '../core/background.js';
import { modelAlias, tildify, plural, formatCost } from './format.js';
import { warmFiles } from './files.js';
import { wrap } from './markdown.js';

const MODES: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
const FLUSH_MS = 33;
const CLEAR_SCREEN = '\x1b[2J\x1b[3J\x1b[H';

interface Controller {
  clear(): void;
  sessionId?: string;
  costUsd?: number;
}

type Overlay =
  | { kind: 'permission'; req: PermissionRequest; resolve: (d: PermissionDecision) => void }
  | { kind: 'picker'; picker: PickerKind }
  | { kind: 'memory'; note: string };

interface LiveState {
  text: string;
  textCont: boolean;
  thinking: string;
  tools: Array<Extract<Item, { kind: 'tool' }>>;
  /** The latest retry notice. Shown in place (not appended per attempt) and cleared when output resumes. */
  retry?: { attempt: number; delayMs: number; error: string };
}

const EMPTY_LIVE: LiveState = { text: '', textCont: false, thinking: '', tools: [] };

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length]![b.length]!;
}

function buildHeader(deps: AppDeps, agent: AgentApi, mode: PermissionMode): HeaderInfo {
  const notices: string[] = [];
  try {
    for (const s of deps.mcp.status()) {
      if (s.status === 'failed') notices.push(`MCP server ${s.name} failed${s.error ? ': ' + s.error : ''}`);
    }
  } catch {
    /* mcp not ready */
  }
  try {
    const ext = deps.extensions;
    const parts: string[] = [];
    if (ext.skills.length) parts.push(plural(ext.skills.length, 'skill'));
    const enabledPlugins = ext.plugins.filter((p) => p.enabled).length;
    if (enabledPlugins) parts.push(plural(enabledPlugins, 'plugin'));
    if (ext.commands.length) parts.push(plural(ext.commands.length, 'custom command'));
    if (parts.length) notices.push(`loaded ${parts.join(', ')}`);
  } catch {
    /* ignore */
  }
  return {
    version: deps.config.version,
    modelAlias: modelAlias(deps.config, agent.model),
    modelId: agent.model,
    effort: agent.effort,
    cwd: deps.config.cwd,
    mode,
    notices,
  };
}

function textOf(m: Message, type: 'text' | 'thinking'): string {
  if (typeof m.content === 'string') return type === 'text' ? m.content : '';
  return m.content
    .map((b) => (b.type === 'text' && type === 'text' ? b.text : b.type === 'thinking' && type === 'thinking' ? b.thinking : ''))
    .filter(Boolean)
    .join('\n\n');
}

/** The word for the transcript notice after a command switched sessions. */
export function resumeVerb(commandName: string): string {
  if (commandName === 'fork' || commandName === 'branch') return 'forked';
  if (commandName === 'rewind' || commandName === 'checkpoint') return 'rewound';
  return 'resumed';
}

/** A session's title for notices, falling back to its id. */
function sessionName(deps: AppDeps, id: string): string {
  try {
    const meta = deps.sessions.list(deps.config.cwd).find((s) => s.id === id);
    if (meta?.title) return '"' + meta.title.slice(0, 60) + '"';
  } catch {
    /* fall back to the id */
  }
  return id;
}

export function App({ deps, ctl }: { deps: AppDeps; ctl: Controller }) {
  const t = theme();
  const { exit } = useApp();
  const { stdout } = useStdout();
  const { columns, rows } = useTerminalSize();

  const agentRef = useRef<AgentApi>(deps.agent);
  ctl.sessionId = deps.agent.sessionId;
  const [mode, setModeState] = useState<PermissionMode>(() => deps.permissions.mode ?? deps.config.permissionMode ?? 'default');
  const [staticItems, setStaticItems] = useState<Item[]>(() => {
    const header: Item = { kind: 'header', id: newId('h'), info: buildHeader(deps, deps.agent, deps.permissions.mode ?? 'default') };
    // started with -c / -r <id>: show the conversation being continued, as /resume does
    const msgs = deps.agent.messages ?? [];
    return msgs.length ? [header, ...resumeItems(msgs, sessionName(deps, deps.agent.sessionId))] : [header];
  });
  const [staticKey, setStaticKey] = useState(0);
  const [live, setLive] = useState<LiveState>(EMPTY_LIVE);
  const [running, setRunning] = useState(false);
  const [turnStart, setTurnStart] = useState(0);
  const [outTokens, setOutTokens] = useState(0);
  const [compacting, setCompacting] = useState(false);
  const [queue, setQueue] = useState<string[]>([]);
  const [buf, setBuf] = useState<ed.Buf>(ed.EMPTY);
  const [overlays, setOverlays] = useState<Overlay[]>([]);
  const [verbose, setVerbose] = useState<boolean>(!!(deps.config.verbose || deps.config.settings.verbose));
  const [showTodos, setShowTodos] = useState(true);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [hint, setHint] = useState<string | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [stats, setStats] = useState(() => ({
    contextTokens: deps.agent.contextTokens ?? 0,
    contextWindow: deps.agent.contextWindow ?? 0,
    cost: deps.agent.totalCostUsd ?? 0,
  }));
  const [history, setHistory] = useState<string[]>(() => {
    try {
      return deps.history.load();
    } catch {
      return [];
    }
  });
  const pastes = useRef(new Map<string, string>()).current;
  const showThinking = !!deps.config.settings.showThinking;

  // streaming accumulators (mutated by events, flushed to state on a timer)
  const acc = useRef({
    text: '',
    committed: 0,
    msgHasOutput: false,
    thinking: '',
    sawTextDelta: false,
    sawThinkingDelta: false,
    tools: new Map<string, Extract<Item, { kind: 'tool' }>>(),
    usageOut: 0,
    charsSinceUsage: 0,
    dirty: false,
    interruptedShown: false,
  });
  const flushTimer = useRef<NodeJS.Timeout | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const queueRef = useRef<string[]>([]);
  const pendingModeRef = useRef<PermissionMode | null>(null);
  const hintTimer = useRef<NodeJS.Timeout | null>(null);
  const ctrlCArmed = useRef(false);
  const submitRef = useRef<(text: string) => void>(() => {});
  const exitingRef = useRef(false);

  const pushStatic = useCallback((...items: Item[]) => {
    if (items.length) setStaticItems((prev) => [...prev, ...items]);
  }, []);

  const redraw = useCallback(() => {
    try {
      ctl.clear();
      stdout.write(CLEAR_SCREEN);
    } catch {
      /* ignore */
    }
    setStaticKey((k) => k + 1);
  }, [ctl, stdout]);

  // ───── resize: re-flow everything once the size settles ─────
  const lastCols = useRef(columns);
  useEffect(() => {
    if (columns === lastCols.current) return;
    lastCols.current = columns;
    const id = setTimeout(redraw, 200);
    return () => clearTimeout(id);
  }, [columns, redraw]);

  const syncFromAgent = useCallback(() => {
    const a = agentRef.current;
    try {
      const td = a.todos ?? [];
      setTodos((prev) => (JSON.stringify(prev) === JSON.stringify(td) ? prev : td.map((x) => ({ ...x }))));
    } catch {
      /* ignore */
    }
    try {
      const m = deps.permissions.mode;
      if (m) setModeState(m);
    } catch {
      /* ignore */
    }
  }, [deps]);

  const setMode = useCallback(
    (m: PermissionMode) => {
      try {
        deps.permissions.setMode(m);
      } catch {
        /* ignore */
      }
      // the manager may refuse a mode (disableBypassPermissionsMode), so show what it actually holds
      setModeState(deps.permissions.mode ?? m);
    },
    [deps],
  );

  // ───── streaming flush ─────
  const flush = useCallback(() => {
    flushTimer.current = null;
    const a = acc.current;
    if (!a.dirty) return;
    a.dirty = false;
    const pending = a.text.slice(a.committed);
    const { stable, tail } = splitStable(pending);
    if (stable) {
      pushStatic({ kind: 'assistant', id: newId(), text: stable, cont: a.msgHasOutput });
      a.msgHasOutput = true;
      a.committed += pending.length - tail.length;
    }
    setLive({
      text: a.text.slice(a.committed),
      textCont: a.msgHasOutput,
      thinking: a.thinking,
      tools: [...a.tools.values()],
    });
    setOutTokens(a.usageOut + Math.round(a.charsSinceUsage / 4));
  }, [pushStatic]);

  const scheduleFlush = useCallback(() => {
    acc.current.dirty = true;
    if (!flushTimer.current) flushTimer.current = setTimeout(flush, FLUSH_MS);
  }, [flush]);

  const flushNow = useCallback(() => {
    if (flushTimer.current) {
      clearTimeout(flushTimer.current);
      flushTimer.current = null;
    }
    acc.current.dirty = true;
    flush();
  }, [flush]);

  const commitThinking = useCallback(() => {
    const a = acc.current;
    if (a.thinking.trim()) pushStatic({ kind: 'thinking', id: newId(), text: a.thinking });
    a.thinking = '';
  }, [pushStatic]);

  /** Commit whatever text is still pending as a final assistant item. */
  const commitText = useCallback(() => {
    const a = acc.current;
    const rest = a.text.slice(a.committed);
    if (rest.trim()) pushStatic({ kind: 'assistant', id: newId(), text: rest.replace(/^\n+/, ''), cont: a.msgHasOutput });
    a.text = '';
    a.committed = 0;
    a.msgHasOutput = false;
  }, [pushStatic]);

  const onEvent = useCallback(
    (e: AgentEvent) => {
      const a = acc.current;
      try {
        switch (e.type) {
          case 'turn_start':
            break;
          case 'thinking_delta':
            a.sawThinkingDelta = true;
            a.thinking += e.text;
            a.charsSinceUsage += e.text.length;
            scheduleFlush();
            break;
          case 'text_delta':
            if (a.thinking) {
              flushNow();
              commitThinking();
            }
            a.sawTextDelta = true;
            a.text += e.text;
            a.charsSinceUsage += e.text.length;
            scheduleFlush();
            break;
          case 'assistant_message': {
            flushNow();
            if (!a.sawThinkingDelta && !a.thinking) {
              const th = textOf(e.message, 'thinking');
              if (th.trim()) a.thinking = th;
            }
            commitThinking();
            if (!a.sawTextDelta && !a.text) a.text = textOf(e.message, 'text');
            commitText();
            a.sawTextDelta = false;
            a.sawThinkingDelta = false;
            setLive((l) => ({ ...l, text: '', thinking: '', textCont: false }));
            break;
          }
          case 'tool_start': {
            flushNow();
            a.tools.set(e.id, {
              kind: 'tool',
              id: newId('t'),
              toolId: e.id,
              name: e.name,
              label: e.label || e.name,
              status: 'running',
            });
            scheduleFlush();
            break;
          }
          case 'tool_progress': {
            const it = a.tools.get(e.id);
            if (it) {
              a.tools.set(e.id, { ...it, progress: e.text });
              scheduleFlush();
            }
            break;
          }
          case 'tool_end': {
            const it = a.tools.get(e.id);
            a.tools.delete(e.id);
            flushNow();
            pushStatic({
              kind: 'tool',
              id: it?.id ?? newId('t'),
              toolId: e.id,
              name: e.name,
              label: it?.label ?? e.name,
              status: e.result?.isError ? 'error' : 'ok',
              result: e.result,
              durationMs: e.durationMs,
            });
            if (e.name === 'ExitPlanMode' && pendingModeRef.current && !e.result?.isError) {
              const m = pendingModeRef.current;
              pendingModeRef.current = null;
              setMode(m);
            }
            syncFromAgent();
            break;
          }
          case 'usage': {
            a.usageOut += e.usage?.output_tokens ?? 0;
            a.charsSinceUsage = 0;
            const ag = agentRef.current;
            setStats((s) => ({
              contextTokens: e.contextTokens ?? s.contextTokens,
              contextWindow: e.contextWindow || s.contextWindow,
              cost: ag.totalCostUsd || e.costUsd || s.cost,
            }));
            scheduleFlush();
            break;
          }
          case 'compact_start':
            flushNow();
            setCompacting(true);
            break;
          case 'compact_end':
            setCompacting(false);
            pushStatic({ kind: 'compact', id: newId(), before: e.tokensBefore, after: e.tokensAfter, summary: e.summary });
            setStats((s) => ({ ...s, contextTokens: e.tokensAfter }));
            break;
          case 'retry':
            if (flushTimer.current) {
              clearTimeout(flushTimer.current);
              flushTimer.current = null;
            }
            a.text = '';
            a.committed = 0;
            a.thinking = '';
            a.msgHasOutput = false;
            a.sawTextDelta = false;
            a.sawThinkingDelta = false;
            a.dirty = false;
            setLive((l) => ({ ...l, text: '', thinking: '', textCont: false, retry: { attempt: e.attempt, delayMs: e.delayMs, error: e.error } }));
            break;
          case 'notice':
            flushNow();
            pushStatic({ kind: 'notice', id: newId(), level: e.level, text: e.text });
            break;
          case 'hook':
            flushNow();
            pushStatic({ kind: 'hook', id: newId(), event: e.event, text: e.text, blocked: e.blocked });
            break;
          case 'turn_end': {
            flushNow();
            commitThinking();
            commitText();
            // any tool rows still running at the end were interrupted
            for (const it of a.tools.values()) pushStatic({ ...it, status: 'error', result: { content: 'interrupted', isError: true } });
            a.tools.clear();
            setLive(EMPTY_LIVE);
            if (e.interrupted && !a.interruptedShown) {
              a.interruptedShown = true;
              pushStatic({ kind: 'interrupted', id: newId() });
            }
            if (pendingModeRef.current) {
              const m = pendingModeRef.current;
              pendingModeRef.current = null;
              setMode(m);
            }
            syncFromAgent();
            break;
          }
        }
      } catch (err) {
        // never let a bad event kill the UI
        try {
          pushStatic({ kind: 'notice', id: newId(), level: 'error', text: `ui: failed to render event ${e?.type}: ${(err as Error).message}` });
        } catch {
          /* ignore */
        }
      }
    },
    [scheduleFlush, flushNow, commitThinking, commitText, pushStatic, setMode, syncFromAgent],
  );

  // ───── permission asker ─────
  useEffect(() => {
    deps.setPermissionAsker(
      (req) =>
        new Promise<PermissionDecision>((resolve) => {
          flushNow();
          setOverlays((o) => [...o, { kind: 'permission', req, resolve }]);
          try {
            stdout.write('\x07');
          } catch {
            /* ignore */
          }
          deps.hooks.run('Notification', { message: 'cracked needs your permission to use ' + req.toolName, notification_type: 'permission_prompt' }).catch(() => {});
        }),
    );
  }, [deps, flushNow, stdout]);

  const resolvePermission = useCallback(
    (decision: PermissionDecision, modeAfter?: PermissionMode) => {
      setOverlays((o) => {
        const first = o.find((x) => x.kind === 'permission');
        if (first && first.kind === 'permission') {
          if (modeAfter && decision.behavior === 'allow') {
            pendingModeRef.current = modeAfter;
            if (modeAfter === 'acceptEdits') setMode('acceptEdits');
          }
          setTimeout(() => first.resolve(decision), 0);
        }
        return o.filter((x) => x !== first);
      });
    },
    [setMode],
  );

  const denyAllPermissions = useCallback(() => {
    setOverlays((o) => {
      for (const x of o) if (x.kind === 'permission') setTimeout(() => x.resolve({ behavior: 'deny' }), 0);
      return o.filter((x) => x.kind !== 'permission');
    });
  }, []);

  // ───── turn runner ─────
  const interrupt = useCallback(() => {
    const ac = abortRef.current;
    if (!ac || ac.signal.aborted) return;
    ac.abort();
    denyAllPermissions();
  }, [denyAllPermissions]);

  const beginBusy = useCallback(() => {
    const ac = new AbortController();
    abortRef.current = ac;
    runningRef.current = true;
    const a = acc.current;
    a.usageOut = 0;
    a.charsSinceUsage = 0;
    a.interruptedShown = false;
    setOutTokens(0);
    setTurnStart(Date.now());
    setRunning(true);
    return ac;
  }, []);

  const statusBusy = useRef(false);
  const refreshStatusLine = useCallback(() => {
    const cmd = deps.config.settings.statusLine?.command;
    if (!cmd || statusBusy.current) return;
    statusBusy.current = true;
    const ag = agentRef.current;
    const info = deps.config.models.find((m) => m.id === ag.model);
    const payload = {
      session_id: ag.sessionId,
      cwd: deps.config.cwd,
      workspace: { current_dir: deps.config.cwd },
      model: { id: ag.model, display_name: info?.alias ?? info?.label ?? ag.model },
      effort: ag.effort,
      permission_mode: deps.permissions.mode,
      version: deps.config.version,
      cost: { total_cost_usd: ag.totalCostUsd ?? 0 },
      context: { used_tokens: ag.contextTokens ?? 0, window: ag.contextWindow ?? 0 },
    };
    runStatusLine(cmd, payload, deps.config.cwd)
      .then((line) => {
        if (line !== null) setStatusText(line);
      })
      .finally(() => {
        statusBusy.current = false;
      });
  }, [deps]);

  useEffect(() => {
    if (!deps.config.settings.statusLine?.command) return;
    refreshStatusLine();
    const id = setInterval(refreshStatusLine, 5000);
    return () => clearInterval(id);
  }, [deps, refreshStatusLine]);

  const endBusy = useCallback(
    (startedAt: number, notify: boolean) => {
      runningRef.current = false;
      abortRef.current = null;
      setRunning(false);
      setCompacting(false);
      const ag = agentRef.current;
      setStats((s) => ({
        contextTokens: ag.contextTokens || s.contextTokens,
        contextWindow: ag.contextWindow || s.contextWindow,
        cost: ag.totalCostUsd || s.cost,
      }));
      syncFromAgent();
      refreshStatusLine();
      if (notify && Date.now() - startedAt > 30_000) {
        deps.hooks.run('Notification', { message: 'cracked is waiting for your input', notification_type: 'idle_prompt' }).catch(() => {});
      }
      // send the next queued message
      if (queueRef.current.length && !exitingRef.current) {
        const next = queueRef.current.shift()!;
        setQueue([...queueRef.current]);
        setTimeout(() => submitRef.current(next), 0);
      }
    },
    [deps, syncFromAgent, refreshStatusLine],
  );

  const runTurn = useCallback(
    async (input: string, showUser = true, label?: string) => {
      if (showUser) pushStatic({ kind: 'user', id: newId('u'), text: input, label });
      const ac = beginBusy();
      const started = Date.now();
      const a = acc.current;
      a.text = '';
      a.committed = 0;
      a.msgHasOutput = false;
      a.thinking = '';
      a.sawTextDelta = false;
      a.sawThinkingDelta = false;
      a.tools.clear();
      try {
        await agentRef.current.run(input, onEvent, ac.signal);
      } catch (err) {
        flushNow();
        commitThinking();
        commitText();
        if (!ac.signal.aborted) {
          pushStatic({ kind: 'notice', id: newId(), level: 'error', text: (err as Error)?.message ?? String(err) });
        }
      } finally {
        flushNow();
        commitThinking();
        commitText();
        for (const it of a.tools.values()) pushStatic({ ...it, status: 'error', result: { content: 'interrupted', isError: true } });
        a.tools.clear();
        setLive(EMPTY_LIVE);
        if (ac.signal.aborted && !a.interruptedShown) {
          a.interruptedShown = true;
          pushStatic({ kind: 'interrupted', id: newId() });
        }
        endBusy(started, true);
      }
    },
    [beginBusy, endBusy, onEvent, flushNow, commitThinking, commitText, pushStatic],
  );

  const doExit = useCallback(() => {
    if (exitingRef.current) return;
    exitingRef.current = true;
    abortRef.current?.abort();
    denyAllPermissions();
    ctl.sessionId = agentRef.current.sessionId;
    ctl.costUsd = agentRef.current.totalCostUsd;
    setHint(null);
    setTimeout(() => exit(), 30);
  }, [exit, denyAllPermissions, ctl]);

  const resetForNewAgent = useCallback(
    (agent: AgentApi, extra: Item[]) => {
      agentRef.current = agent;
      ctl.sessionId = agent.sessionId;
      setStats({ contextTokens: agent.contextTokens ?? 0, contextWindow: agent.contextWindow ?? 0, cost: agent.totalCostUsd ?? 0 });
      setTodos([]);
      try {
        ctl.clear();
        stdout.write(CLEAR_SCREEN);
      } catch {
        /* ignore */
      }
      setStaticItems([{ kind: 'header', id: newId('h'), info: buildHeader(deps, agent, deps.permissions.mode ?? 'default') }, ...extra]);
      setStaticKey((k) => k + 1);
    },
    [ctl, deps, stdout],
  );

  const resume = useCallback(
    (id: string, verb = 'resumed') => {
      try {
        const agent = deps.switchSession(id);
        resetForNewAgent(agent, resumeItems(agent.messages ?? [], sessionName(deps, id), undefined, verb));
        setTimeout(syncFromAgent, 0);
      } catch (e) {
        pushStatic({ kind: 'notice', id: newId(), level: 'error', text: `could not resume: ${(e as Error).message}` });
      }
    },
    [deps, resetForNewAgent, pushStatic, syncFromAgent],
  );

  // ───── slash commands ─────
  const runCommand = useCallback(
    async (text: string) => {
      const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim());
      if (!m) return;
      const name = m[1]!;
      const args = m[2] ?? '';
      const cmd = deps.commands.find((c) => c.name === name || c.aliases?.includes(name));
      pushStatic({ kind: 'user', id: newId('u'), text: text.trim() });
      if (!cmd) {
        const names = deps.commands.filter((c) => !c.hidden).flatMap((c) => [c.name, ...(c.aliases ?? [])]);
        let best = '';
        let bestD = Infinity;
        for (const n of names) {
          const d = n.startsWith(name) ? 0 : levenshtein(name, n);
          if (d < bestD) {
            bestD = d;
            best = n;
          }
        }
        const sugg = best && bestD <= Math.max(2, Math.floor(name.length / 2)) ? ` · did you mean /${best}?` : ' · try /help';
        pushStatic({ kind: 'notice', id: newId(), level: 'error', text: `unknown command /${name}${sugg}` });
        return;
      }
      const ac = beginBusy();
      const started = Date.now();
      let result: CommandResult = { type: 'none' };
      const ctx: CommandContext = {
        agent: agentRef.current,
        config: deps.config,
        permissions: deps.permissions,
        extensions: deps.extensions,
        sessions: deps.sessions,
        mcp: deps.mcp,
        commands: deps.commands,
        setPermissionMode: (pm) => setMode(pm),
        resumeSession: (id) => resume(id, resumeVerb(cmd.name)),
        reloadSystemPrompt: () => deps.reloadSystemPrompt(),
        setInput: (value) => setBuf({ text: value, cursor: value.length }),
        signal: ac.signal,
        onEvent,
      };
      try {
        result = (await cmd.run(args, ctx)) ?? { type: 'none' };
      } catch (err) {
        if (!ac.signal.aborted) pushStatic({ kind: 'notice', id: newId(), level: 'error', text: `/${cmd.name} failed: ${(err as Error).message}` });
      }
      flushNow();
      commitText();
      endBusy(started, false);
      switch (result.type) {
        case 'text':
          if (result.text.trim()) pushStatic({ kind: 'command', id: newId(), title: '/' + cmd.name, text: result.text });
          break;
        case 'prompt':
          setTimeout(() => {
            void runTurn(result.type === 'prompt' ? result.text : '', false);
          }, 0);
          break;
        case 'clear': {
          let agent: AgentApi = agentRef.current;
          try {
            agent = deps.switchSession(null);
          } catch (e) {
            try {
              agentRef.current.clear();
            } catch {
              /* ignore */
            }
          }
          resetForNewAgent(agent, []);
          break;
        }
        case 'exit':
          doExit();
          break;
        case 'picker':
          setOverlays((o) => [...o, { kind: 'picker', picker: result.type === 'picker' ? result.picker : 'help' }]);
          break;
        default:
          break;
      }
      syncFromAgent();
    },
    [deps, pushStatic, beginBusy, endBusy, setMode, resume, onEvent, flushNow, commitText, runTurn, resetForNewAgent, doExit, syncFromAgent],
  );

  // ───── bash + memory modes ─────
  const runBashMode = useCallback(
    async (command: string) => {
      const ac = beginBusy();
      const started = Date.now();
      try {
        const r = await runBash(command, deps.config.cwd, ac.signal);
        const output = [r.stdout.replace(/\n+$/, ''), r.stderr.replace(/\n+$/, '')].filter(Boolean).join('\n');
        pushStatic({ kind: 'bash', id: newId(), command, output: r.interrupted ? output + '\n(interrupted)' : output, code: r.code, error: r.code !== 0 && !r.stdout.trim() });
        try {
          agentRef.current.messages.push({ role: 'user', content: bashContextMessage(command, r) });
        } catch {
          /* ignore */
        }
      } finally {
        endBusy(started, false);
      }
    },
    [deps, beginBusy, endBusy, pushStatic],
  );

  const runMemory = useCallback(
    async (note: string, target: MemoryTarget) => {
      try {
        const file = addMemoryNote(deps.config, note, target, memoryFilePath(deps.config));
        pushStatic({ kind: 'memory', id: newId(), text: note, file: tildify(file) });
        await deps.reloadSystemPrompt();
      } catch (e) {
        pushStatic({ kind: 'notice', id: newId(), level: 'error', text: `could not save memory: ${(e as Error).message}` });
      }
    },
    [deps, pushStatic],
  );

  // ───── submit ─────
  const handleSubmit = useCallback(
    (raw: string) => {
      const text = raw.replace(/\s+$/, '');
      if (!text.trim()) return;
      setBuf(ed.EMPTY);
      setShowShortcuts(false);
      const mode = modeOf(text);
      if (mode === 'memory') {
        const note = text.slice(1).trim();
        if (note) setOverlays((o) => [...o, { kind: 'memory', note }]);
        return;
      }
      if (runningRef.current) {
        queueRef.current.push(text);
        setQueue([...queueRef.current]);
        return;
      }
      pastes.clear();
      try {
        deps.history.append(text);
      } catch {
        /* ignore */
      }
      setHistory((h) => (h[h.length - 1] === text ? h : [...h, text]));
      if (mode === 'bash') {
        const cmd = text.slice(1).trim();
        if (cmd) void runBashMode(cmd);
        return;
      }
      if (/^\/[\w:.-]+(\s|$)/.test(text)) {
        void runCommand(text);
        return;
      }
      void runTurn(text);
    },
    [deps, runMemory, runBashMode, runCommand, runTurn, pastes],
  );
  submitRef.current = handleSubmit;

  // ───── mount: initial prompt, file index warmup, late MCP failures ─────
  useEffect(() => {
    void warmFiles(deps.config.cwd);
    if (deps.initialPrompt) {
      const p = deps.initialPrompt;
      setTimeout(() => submitRef.current(p), 50);
    }
    const reported = new Set<string>();
    try {
      for (const s of deps.mcp.status()) if (s.status === 'failed') reported.add(s.name);
    } catch {
      /* ignore */
    }
    let ticks = 0;
    const id = setInterval(() => {
      ticks++;
      try {
        for (const s of deps.mcp.status()) {
          if (s.status === 'failed' && !reported.has(s.name)) {
            reported.add(s.name);
            pushStatic({ kind: 'notice', id: newId(), level: 'warn', text: `MCP server ${s.name} failed${s.error ? ': ' + s.error : ''} · /mcp to retry` });
          }
        }
      } catch {
        /* ignore */
      }
      if (ticks > 30) clearInterval(id);
    }, 1000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ───── background subagents: when one finishes while idle, let the model see its report ─────
  const bgTriggered = useRef(new Set<string>());
  useInterval(() => {
    if (runningRef.current || exitingRef.current || queueRef.current.length) return;
    let done: ReturnType<typeof unannouncedBackground> = [];
    try {
      done = unannouncedBackground(agentRef.current.listSubagents?.() ?? []).filter((s) => !bgTriggered.current.has(s.id));
    } catch {
      return;
    }
    if (!done.length) return;
    // once per subagent, so a failing follow-up turn does not loop
    for (const s of done) bgTriggered.current.add(s.id);
    pushStatic({
      kind: 'notice',
      id: newId(),
      level: 'info',
      text: done.map((s) => `background agent ${s.id} (${s.agentType}) ${s.status}`).join(' · '),
    });
    void runTurn(backgroundFollowUp(done), false);
  }, 1000);

  // ───── global keys ─────
  const onCtrlCEmpty = useCallback(() => {
    if (runningRef.current) {
      interrupt();
      return;
    }
    if (ctrlCArmed.current) {
      doExit();
      return;
    }
    ctrlCArmed.current = true;
    setHint('press ctrl+c again to exit');
    if (hintTimer.current) clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => {
      ctrlCArmed.current = false;
      setHint(null);
    }, 1500);
  }, [interrupt, doExit]);

  const hasOverlay = overlays.length > 0;
  useKeyHandler((k) => {
    if (k.name === 'tab' && k.shift) {
      const cur = deps.permissions.mode ?? mode;
      const next = MODES[(MODES.indexOf(cur) + 1) % MODES.length]!;
      setMode(next);
      return true;
    }
    if (k.ctrl && k.name === 'o') {
      setVerbose((v) => !v);
      setTimeout(redraw, 0);
      return true;
    }
    if (k.ctrl && k.name === 'l') {
      redraw();
      return true;
    }
    if (k.ctrl && k.name === 't') {
      setShowTodos((v) => !v);
      return true;
    }
    return false;
  }, 50, !hasOverlay);

  // ───── render ─────
  const width = Math.max(20, columns);
  const viewOpts: ViewOpts = useMemo(() => ({ width: width - 1, verbose, showThinking }), [width, verbose, showThinking]);
  const top = overlays[0];
  const permOverlay = overlays.find((o) => o.kind === 'permission');
  const active = permOverlay ?? top;
  const ag = agentRef.current;
  const activeTodo = todos.find((x) => x.status === 'in_progress');
  const ctxLeft = stats.contextWindow > 0 ? 100 - (stats.contextTokens / stats.contextWindow) * 100 : null;
  const maxLive = Math.max(6, rows - 14);

  return (
    <Box flexDirection="column" width={width}>
        <Static key={staticKey} items={staticItems}>
          {(item) => <ItemView key={item.id} item={item} opts={viewOpts} />}
        </Static>
        <LiveRegion live={live} width={width - 1} verbose={verbose} showThinking={showThinking} maxLines={maxLive} />
        {running && active?.kind !== 'permission' ? (
          <StatusLine startedAt={turnStart} outTokens={outTokens} compacting={compacting} activeTodo={activeTodo?.activeForm || activeTodo?.content} />
        ) : null}
        {queue.length ? (
          <Box flexDirection="column" marginTop={1}>
            {queue.map((q, i) => (
              <Text key={i}>{t.faint(G.user + ' ' + wrap(q.split('\n')[0]!, width - 14)[0] + '  ' + G.queued + ' queued')}</Text>
            ))}
          </Box>
        ) : null}
        {showTodos && todos.length > 0 && !active ? <TodoPanel todos={todos} width={width} /> : null}
        <Box marginTop={1} flexDirection="column">
          {active?.kind === 'permission' ? (
            <PermissionDialog key={active.req.toolName + active.req.summary} req={active.req} width={width - 1} onDone={resolvePermission} />
          ) : active?.kind === 'memory' ? (
            <MemoryTargetPicker
              deps={deps}
              note={active.note}
              width={width - 1}
              onDone={(target) => {
                setOverlays((o) => o.filter((x) => x !== active));
                if (target) void runMemory(active.note, target);
              }}
            />
          ) : active?.kind === 'picker' ? (
            <Picker
              kind={active.picker}
              deps={deps}
              agent={ag}
              width={width - 1}
              onClose={(msg) => {
                setOverlays((o) => o.filter((x) => x !== active));
                if (msg) pushStatic({ kind: 'notice', id: newId(), level: 'info', text: msg });
                syncFromAgent();
              }}
              onResume={(id) => {
                setOverlays((o) => o.filter((x) => x !== active));
                resume(id);
              }}
              onCommand={(cmdText) => void runCommand(cmdText)}
            />
          ) : (
            <PromptInput
              buf={buf}
              setBuf={setBuf}
              width={width - 1}
              running={running}
              cwd={deps.config.cwd}
              commands={deps.commands}
              history={history}
              pastes={pastes}
              placeholder={running ? 'type to queue a message…' : undefined}
              onSubmit={handleSubmit}
              onInterrupt={interrupt}
              onCtrlCEmpty={onCtrlCEmpty}
              onExit={doExit}
              showShortcuts={showShortcuts}
              onShortcutsChange={setShowShortcuts}
              onRewind={() => setOverlays((o) => [...o, { kind: 'picker', picker: 'rewind' }])}
              onChatList={() => setOverlays((o) => [...o, { kind: 'picker', picker: 'resume' }])}
            />
          )}
          {!active && showShortcuts ? <ShortcutsPanel width={width} /> : null}
          {!active ? (
            <Footer
              width={width}
              mode={mode}
              inputMode={modeOf(buf.text)}
              modelAlias={modelAlias(deps.config, ag.model)}
              contextLeftPct={ctxLeft}
              costUsd={stats.cost}
              statusLine={statusText}
              hint={hint}
              queued={0}
              verbose={verbose}
            />
          ) : null}
        </Box>
    </Box>
  );
}

/** Owns raw input and provides the key router to everything below it. */
function Root({ deps, ctl }: { deps: AppDeps; ctl: Controller }) {
  const router = useMemo(() => new KeyRouter(), []);
  useRawInput(router);
  return (
    <KeyRouterContext.Provider value={router}>
      <App deps={deps} ctl={ctl} />
    </KeyRouterContext.Provider>
  );
}

/** The in-progress region: streaming text tail, thinking, running tools. */
const LiveRegion = React.memo(function LiveRegion({
  live,
  width,
  verbose,
  showThinking,
  maxLines,
}: {
  live: LiveState;
  width: number;
  verbose: boolean;
  showThinking: boolean;
  maxLines: number;
}) {
  const t = theme();
  const body = Math.max(10, width - 3);
  let thinking: React.ReactNode = null;
  if (live.thinking.trim()) {
    const lines = live.thinking.trim().split('\n');
    const shown = verbose || showThinking ? lines.slice(-Math.min(8, maxLines)) : [lines[lines.length - 1]!];
    const wrapped = shown.flatMap((l) => wrap(l, body)).slice(-8);
    thinking = (
      <Box flexDirection="row" marginTop={1}>
        <Box width={2} flexShrink={0}>
          <Text>{t.faint(G.thinking)}</Text>
        </Box>
        <Text>{t.faint.italic('thinking… ') + '\n' + t.faint.italic(wrapped.join('\n'))}</Text>
      </Box>
    );
  }
  let text: React.ReactNode = null;
  if (live.text.trim()) {
    text = (
      <Box flexDirection="row" marginTop={1}>
        <Box width={2} flexShrink={0}>
          <Text>{live.textCont ? ' ' : t.violet(G.assistant)}</Text>
        </Box>
        <Box flexDirection="column">
          <TailText text={live.text} width={body} maxLines={maxLines} />
        </Box>
      </Box>
    );
  }
  const retry = live.retry ? (
    <Box flexDirection="row" marginTop={1}>
      <Box width={2} flexShrink={0}>
        <Text>{t.warn(G.retry)}</Text>
      </Box>
      <Text>
        {t.warn(`retrying in ${Math.round(live.retry.delayMs / 100) / 10}s`) +
          t.faint(` (attempt ${live.retry.attempt}) `) +
          t.muted(wrap(live.retry.error.replace(/\s+/g, ' '), Math.max(10, body - 30)).slice(0, 2).join('\n'))}
      </Text>
    </Box>
  ) : null;
  return (
    <Box flexDirection="column">
      {retry}
      {thinking}
      {text}
      {live.tools.map((it) => (
        <ToolRow key={it.id} item={it} width={width} verbose={verbose} />
      ))}
    </Box>
  );
});

function TailText({ text, width, maxLines }: { text: string; width: number; maxLines: number }) {
  // render the tail markdown, then show only its last lines so the live region stays short
  const t = theme();
  let rendered: string;
  try {
    rendered = renderMarkdown(text, { width, noHighlight: text.length > 4000 });
  } catch {
    rendered = wrap(text, width).join('\n');
  }
  const lines = rendered.split('\n');
  if (lines.length <= maxLines) return <Text>{rendered}</Text>;
  return (
    <Text>{t.faint(`… ${lines.length - maxLines} more lines above (streaming)`) + '\n' + lines.slice(-maxLines + 1).join('\n')}</Text>
  );
}

/** Render the interactive app and resolve when the user exits. */
export async function startInteractive(deps: AppDeps): Promise<void> {
  setTheme(deps.config.settings?.theme);
  // Take over the terminal: clear the screen and scrollback so the session
  // starts at the top of a clean page (like Claude Code). TTY-only.
  if (process.stdout.isTTY) process.stdout.write(CLEAR_SCREEN);
  const ctl: Controller = { clear: () => {} };
  const inst = render(<Root deps={deps} ctl={ctl} />, { exitOnCtrlC: false, patchConsole: true });
  ctl.clear = () => inst.clear();
  try {
    await inst.waitUntilExit();
  } finally {
    try {
      process.stdout.write('\x1b[?2004l');
    } catch {
      /* ignore */
    }
  }
  process.stdout.write(byeLine(ctl.sessionId, ctl.costUsd ?? deps.agent.totalCostUsd, deps.sessions, deps.config.cwd) + '\n');
}

/** The goodbye line; it offers a resume command only for a session that was saved. */
export function byeLine(sid: string | undefined, cost: number | undefined, sessions: Pick<SessionStore, 'list'>, cwd: string): string {
  const t = theme();
  const parts = [t.accent(G.mark) + ' ' + t.muted('bye')];
  // a session nobody wrote to was never saved, so `cracked -r <id>` would not find it
  const saved = (() => {
    try {
      return !!sid && sessions.list(cwd).some((s) => s.id === sid);
    } catch {
      return false;
    }
  })();
  if (saved) parts.push(t.faint(`resume with: cracked -r ${sid}`));
  if (cost) parts.push(t.faint(formatCost(cost)));
  return parts.join(t.faint(' · '));
}

export default startInteractive;
