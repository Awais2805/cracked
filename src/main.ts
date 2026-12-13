import { parseArgs } from './config/args.js';
import { ConfigError, loadConfig } from './config/index.js';
import { mergeHooks, settingsProblems } from './config/settings.js';
import { settleStartupTrust } from './config/startup.js';
import { askYesNo } from './config/trust.js';
import { allCommands, findCommand, parseSlash } from './commands/index.js';
import { setRuntime, type BackgroundShellInfo } from './commands/runtime.js';
import { Agent } from './core/agent.js';
import { backgroundFollowUp, unannouncedBackground, waitForBackground } from './core/background.js';
import { createHookRunner } from './core/hooks.js';
import { loadExtensions, pluginHooks } from './extensions/index.js';
import { createMcpManager } from './mcp/index.js';
import { createPermissionManager } from './permissions/index.js';
import { buildSystemPrompt } from './prompt/system.js';
import { startupMemoryFiles, withNestedMemory } from './prompt/memory.js';
import { cleanupCheckpoints, createCheckpointStore, currentPrompt, withCheckpoints, type CheckpointStore } from './session/checkpoints.js';
import { createPromptHistory } from './session/history.js';
import { createSessionStore } from './session/store.js';
import * as toolsMod from './tools/index.js';
import type {
  AgentApi,
  AgentEvent,
  AppDeps,
  AskPermissionFn,
  CommandContext,
  Config,
  ContentBlock,
  HookEvent,
  HookResult,
  HookRunner,
  Message,
  PermissionMode,
  Tool,
} from './types.js';

export interface MainExtras {
  /** text piped on stdin (print mode); prepended to the prompt */
  stdinText?: string;
}

const MCP_PRINT_WAIT_MS = 30_000;
/** follow-up turns print mode runs for background subagents that finish after the answer */
const MAX_BACKGROUND_ROUNDS = 5;
const SHUTDOWN_HOOK_MS = 5_000;
const MCP_CLOSE_MS = 3_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(undefined), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Write to stdout and wait until it is flushed (pipes are asynchronous). */
function writeOut(s: string): Promise<void> {
  return new Promise((resolve) => {
    if (!s) return resolve();
    process.stdout.write(s, () => resolve());
  });
}

function textOf(m: Message | undefined): string {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  return m.content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

/**
 * Build everything (config, extensions, tools, permissions, hooks, sessions, the agent, commands)
 * and run either the interactive UI or one print-mode turn. Resolves with the process exit code.
 */
export async function main(argv: string[], extras: MainExtras = {}): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.errors.length) {
    process.stderr.write(`cracked: ${parsed.errors.join('\n')}\nRun "cracked --help" for usage.\n`);
    return 2;
  }
  const opts = parsed.options;
  if (opts.debug) process.env.CRACKED_DEBUG = '1';

  let config: Config;
  try {
    config = await loadConfig(opts);
  } catch (err: any) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    throw err;
  }
  for (const p of settingsProblems(config.settingsSources ?? [])) process.stderr.write(`warning: settings: ${p}\n`);
  // folder trust and .mcp.json approvals: asked on a terminal before the UI starts, refused otherwise
  try {
    config = await settleStartupTrust(config, {
      interactive: !config.printMode && Boolean(process.stdin.isTTY && process.stderr.isTTY),
      ask: (q) => askYesNo(q),
      warn: (m) => process.stderr.write(`warning: ${m}\n`),
      reload: () => loadConfig(opts),
    });
  } catch (err: any) {
    process.stderr.write(`${err?.message ?? err}\n`);
    return 1;
  }
  const printMode = config.printMode;
  if (opts.maxTurns) config.settings.maxTurns = opts.maxTurns;

  const debug = (msg: string) => {
    if (opts.debug) process.stderr.write(`[debug] ${msg}\n`);
  };

  // sessions + cleanup
  const sessions = createSessionStore(config.stateDir);
  const removed = sessions.cleanup(typeof config.settings.cleanupPeriodDays === 'number' ? config.settings.cleanupPeriodDays : 30);
  if (removed) debug(`removed ${removed} old session file(s)`);
  cleanupCheckpoints(config.stateDir, typeof config.settings.cleanupPeriodDays === 'number' ? config.settings.cleanupPeriodDays : 30);

  // extensions
  const ext = await loadExtensions(config);
  if (config.verbose && ext.warnings?.length) {
    for (const w of ext.warnings) process.stderr.write(`warning: ${w}\n`);
  }
  const setCatalogs = () => {
    (toolsMod as any).setAgentCatalog?.(ext.agents);
    (toolsMod as any).setSkillCatalog?.(ext.skills);
  };
  setCatalogs();

  // permissions and tool filtering
  const permissions = createPermissionManager(config);
  permissions.setMode(config.permissionMode);
  for (const r of opts.allowedTools ?? []) permissions.addRule('allow', r, 'session');
  for (const r of opts.disallowedTools ?? []) permissions.addRule('deny', r, 'session');
  const removedTools = (opts.disallowedTools ?? []).filter((r) => !r.includes('('));
  const toolAllowed = (t: Tool) =>
    !removedTools.some((r) => t.name === r || (r.startsWith('mcp__') && t.name.startsWith(`${r}__`))) &&
    (typeof t.isEnabled === 'function' ? t.isEnabled(config) : true);

  // per-session state that wraps the builtin tools: edit checkpoints and on-demand nested memory
  let checkpoints: CheckpointStore | undefined;
  let memorySeen = new Set<string>();
  const wrapTool = (t: Tool): Tool =>
    t.name === 'Read'
      ? withNestedMemory(t, () => memorySeen, () => config.cwd)
      : withCheckpoints(t, () => checkpoints, () => (agent ? currentPrompt(agent.messages) : undefined));
  const builtin = toolsMod.builtinTools().map(wrapTool);
  const mcp = createMcpManager(config, ext.plugins.filter((p) => p.enabled));
  let mcpUp = false;
  const currentTools = (): Tool[] => [...builtin, ...(mcpUp ? mcp.tools() : [])].filter(toolAllowed);

  // which session; one held open by another live cracked process is continued in a copy, so the two
  // processes never overwrite each other's transcript
  const notices: string[] = [];
  const takeSession = (id: string, fork = false): string => {
    const holder = sessions.heldBy(id);
    if (fork || holder !== undefined) {
      const copy = sessions.fork(id, config.cwd);
      createCheckpointStore(config.stateDir, id).copyTo(copy);
      if (holder !== undefined) notices.push(`Session ${id.slice(0, 8)} is open in another cracked process (pid ${holder}); continuing in a copy, ${copy.slice(0, 8)}.`);
      id = copy;
    }
    sessions.claim(id);
    return id;
  };
  let sessionId: string;
  let initialMessages: Message[] | undefined;
  let startSource: 'startup' | 'resume' = 'startup';
  let openResumePicker = false;
  if (typeof opts.resume === 'string') {
    const id = sessions.resolveId(opts.resume, config.cwd);
    if (!id) {
      process.stderr.write(`No session matches "${opts.resume}" (it may be ambiguous). Run cracked -r to pick one.\n`);
      return 1;
    }
    sessionId = takeSession(id, opts.forkSession);
    initialMessages = sessions.load(sessionId);
    startSource = 'resume';
  } else if (opts.continue || (opts.resume === true && printMode)) {
    const latest = sessions.latest(config.cwd);
    if (latest) {
      sessionId = takeSession(latest.id, opts.forkSession);
      initialMessages = sessions.load(sessionId);
      startSource = 'resume';
    } else {
      if (!printMode) debug('no earlier session in this directory; starting a new one');
      sessionId = sessions.create(config.cwd);
      sessions.claim(sessionId);
    }
  } else {
    sessionId = sessions.create(config.cwd);
    sessions.claim(sessionId);
    openResumePicker = opts.resume === true;
  }
  for (const n of notices) process.stderr.write(`${n}\n`);
  notices.length = 0;
  const enterSession = (id: string) => {
    checkpoints = createCheckpointStore(config.stateDir, id);
    memorySeen = new Set();
    startupMemoryFiles(config, memorySeen);
    (toolsMod as any).setShellOwner?.(id);
  };
  enterSession(sessionId);
  // `-r --fork-session` without an id: the session picked in the UI is forked
  let forkNextResume = Boolean(opts.forkSession && openResumePicker);

  // hooks: a stable proxy whose target follows the live session
  const getHooks = () => (config.settings.disableAllHooks === true ? {} : mergeHooks(config.settings.hooks, pluginHooks(ext)));
  const makeRunner = (id: string) =>
    createHookRunner(getHooks, { sessionId: id, cwd: config.cwd, transcriptPath: sessions.pathFor(id) });
  let hookRunner = makeRunner(sessionId);
  const hooks: HookRunner = { run: (event: HookEvent, payload: Record<string, any>, target?: string) => hookRunner.run(event, payload, target) };
  const safeHook = async (event: HookEvent, payload: Record<string, any>, runner: HookRunner = hooks): Promise<HookResult> => {
    try {
      // SessionStart matchers select on the source, SessionEnd matchers on the reason
      const target = typeof payload.source === 'string' ? payload.source : typeof payload.reason === 'string' ? payload.reason : undefined;
      return (await runner.run(event, payload, target)) ?? {};
    } catch (err: any) {
      debug(`${event} hook failed: ${err?.message ?? err}`);
      return {};
    }
  };

  // system prompt (+ SessionStart context)
  let sessionContext = '';
  const composeSystemPrompt = async () => {
    const base = await buildSystemPrompt(config, ext, currentTools());
    return sessionContext.trim() ? `${base}\n\n# Session context\n${sessionContext.trim()}` : base;
  };
  const start = await safeHook('SessionStart', { source: startSource });
  if (start.additionalContext) sessionContext = start.additionalContext;
  let systemPrompt = await composeSystemPrompt();

  // permission asker: print mode denies; the UI installs its dialog via setPermissionAsker
  let asker: AskPermissionFn = async (req) => ({
    behavior: 'deny',
    feedback: `Not allowed: ${req.title}${req.summary ? ` (${req.summary})` : ''} needs approval, and this run is non-interactive. Allow it with --allowedTools "${req.suggestedRule ?? req.toolName}" or choose a --permission-mode.`,
  });
  const askPermission: AskPermissionFn = (req) => asker(req);

  const setPermissionMode = (m: PermissionMode) => {
    permissions.setMode(m);
    config.permissionMode = m;
  };

  let persistWarned = false;
  let agent: AgentApi;
  const makeAgent = (id: string, messages?: Message[]): AgentApi => {
    const todos = messages?.length ? sessions.meta(id)?.todos : undefined;
    return new Agent({
      config,
      tools: currentTools(),
      permissions,
      askPermission,
      hooks,
      extensions: ext,
      systemPrompt,
      ...(messages ? { messages } : {}),
      ...(todos?.length ? { todos } : {}),
      sessionId: id,
      onPersist: (msgs) => {
        try {
          const live = agent && agent.sessionId === id ? agent : undefined;
          sessions.save(id, msgs, { cwd: config.cwd, model: live ? live.model : config.model, todos: live ? live.todos : [] });
        } catch (err: any) {
          if (!persistWarned) {
            persistWarned = true;
            process.stderr.write(`warning: could not save the session: ${err?.message ?? err}\n`);
          }
        }
      },
      setPermissionMode,
      ...(opts.maxTurns ? { maxTurns: opts.maxTurns } : {}),
    });
  };
  agent = makeAgent(sessionId, initialMessages);

  const reloadSystemPrompt = async () => {
    systemPrompt = await composeSystemPrompt();
    agent.setSystemPrompt(systemPrompt);
  };

  // slash commands; refreshed when the extension registry reloads
  const commands = allCommands(ext);
  const originalReload = ext.reload.bind(ext);
  ext.reload = async () => {
    await originalReload();
    commands.splice(0, commands.length, ...allCommands(ext));
    setCatalogs();
    await reloadSystemPrompt();
  };

  // MCP in the background; tools are swapped in when ready
  const mcpReady = mcp
    .start()
    .then(() => {
      mcpUp = true;
      agent.setTools(currentTools());
    })
    .catch((err: any) => {
      process.stderr.write(`warning: MCP startup failed: ${err?.message ?? err}\n`);
    });

  // background shells registry (owned by the tools module), when available
  let shellsMod: any;
  try {
    shellsMod = await import('./tools/shells.js');
  } catch {
    shellsMod = undefined;
  }
  const listShellsFn: (() => any[]) | undefined = (toolsMod as any).listShells ?? shellsMod?.listShells;
  const killShellFn: ((id: string) => unknown) | undefined = (toolsMod as any).killShell ?? shellsMod?.killShell;
  setRuntime({
    startedAt: Date.now(),
    getSystemPrompt: () => systemPrompt,
    getTools: currentTools,
    getTranscriptPath: () => sessions.pathFor(agent.sessionId),
    getCheckpoints: () => checkpoints,
    ...(typeof listShellsFn === 'function'
      ? {
          listBackgroundShells: (): BackgroundShellInfo[] =>
            listShellsFn().map((s: any) => ({
              id: String(s.id),
              command: String(s.command ?? ''),
              ...(s.description ? { description: String(s.description) } : {}),
              status: String(s.status ?? 'unknown'),
              startedAt: Number(s.startedAt ?? Date.now()),
              ...(s.endedAt ? { endedAt: Number(s.endedAt) } : {}),
              exitCode: s.exitCode ?? null,
            })),
        }
      : {}),
    ...(typeof killShellFn === 'function'
      ? {
          killBackgroundShell: (id: string) => {
            const r: any = killShellFn(id);
            return Boolean(r);
          },
        }
      : {}),
  });

  // shutdown
  let shuttingDown: Promise<void> | undefined;
  const shutdown = (reason: string): Promise<void> => {
    if (!shuttingDown) {
      shuttingDown = (async () => {
        try {
          await withTimeout(safeHook('SessionEnd', { reason }), SHUTDOWN_HOOK_MS);
        } catch {
          /* ignore */
        }
        try {
          await withTimeout(mcp.close(), MCP_CLOSE_MS);
        } catch {
          /* ignore */
        }
      })();
    }
    return shuttingDown;
  };
  const onSigterm = () => {
    void shutdown('signal').finally(() => process.exit(143));
  };
  const onSighup = () => {
    void shutdown('signal').finally(() => process.exit(129));
  };
  process.on('SIGTERM', onSigterm);
  process.on('SIGHUP', onSighup);

  if (printMode) {
    return runPrint();
  }

  // ───────────── interactive ─────────────
  const switchSession = (id: string | null): AgentApi => {
    notices.length = 0;
    const old = agent;
    config.model = old.model;
    config.effort = old.effort;
    const oldRunner = hookRunner;
    void safeHook('SessionEnd', { reason: id ? 'resume' : 'clear' }, oldRunner);
    let newId: string;
    if (id) {
      newId = id === old.sessionId ? id : takeSession(id, forkNextResume);
      forkNextResume = false;
    } else {
      newId = sessions.create(config.cwd);
      sessions.claim(newId);
    }
    if (newId !== old.sessionId) sessions.release(old.sessionId);
    const messages = id ? sessions.load(newId) : undefined;
    hookRunner = makeRunner(newId);
    enterSession(newId);
    agent = makeAgent(newId, messages);
    void safeHook('SessionStart', { source: id ? 'resume' : 'clear' }).then(async (r) => {
      sessionContext = r.additionalContext ?? '';
      try {
        await reloadSystemPrompt();
      } catch {
        /* keep the previous prompt */
      }
    });
    return agent;
  };

  const history = createPromptHistory(config.stateDir, config.cwd);
  const promptParts = [extras.stdinText?.trim(), opts.prompt?.trim()].filter(Boolean);
  const initialPrompt = openResumePicker ? '/resume' : promptParts.length ? promptParts.join('\n\n') : undefined;

  const deps: AppDeps = {
    config,
    get agent() {
      return agent;
    },
    set agent(a: AgentApi) {
      agent = a;
    },
    permissions,
    extensions: ext,
    sessions,
    mcp,
    commands,
    hooks,
    setPermissionAsker: (fn: AskPermissionFn) => {
      asker = fn;
    },
    switchSession,
    reloadSystemPrompt,
    history,
    ...(initialPrompt ? { initialPrompt } : {}),
  };

  const onSigint = () => {
    // Ink handles Ctrl+C in raw mode; this only fires for an external `kill -INT`
    void shutdown('signal').finally(() => process.exit(130));
  };
  process.on('SIGINT', onSigint);

  try {
    const { startInteractive } = await import('./ui/App.js');
    await startInteractive(deps);
  } finally {
    process.off('SIGINT', onSigint);
    await shutdown('exit');
  }
  return 0;

  // ───────────── print mode ─────────────
  async function runPrint(): Promise<number> {
    const format = opts.outputFormat ?? 'text';
    const started = Date.now();
    let prompt = [extras.stdinText?.trim(), opts.prompt?.trim()].filter(Boolean).join('\n\n');
    if (!prompt) {
      process.stderr.write('cracked: print mode needs a prompt (as an argument or on stdin).\n');
      await shutdown('exit');
      return 2;
    }

    const controller = new AbortController();
    let interrupts = 0;
    const onSigint = () => {
      interrupts++;
      if (interrupts > 1) {
        void shutdown('signal').finally(() => process.exit(130));
        return;
      }
      controller.abort();
    };
    process.on('SIGINT', onSigint);

    let isError = false;
    let errorText = '';
    let endedWithNewline = true;
    let turns = 0;
    // the answer of THIS run (agent.messages may hold earlier turns of a resumed session)
    let lastAssistant: Message | undefined;
    const emitJson = (obj: unknown) => writeOut(JSON.stringify(obj) + '\n');
    // the README's result object: {type:"result", result, session_id, usage, cost_usd, is_error, ...}
    const resultObject = (subtype: string, result: string, failed: boolean, error: string) => ({
      type: 'result',
      subtype,
      result,
      session_id: agent.sessionId,
      usage: agent.totalUsage,
      cost_usd: agent.totalCostUsd,
      is_error: failed,
      num_turns: turns,
      duration_ms: Date.now() - started,
      ...(failed && error ? { error } : {}),
    });
    const pending: Promise<void>[] = [];

    const onEvent = (e: AgentEvent) => {
      if (e.type === 'turn_start') turns++;
      if (e.type === 'assistant_message') lastAssistant = e.message;
      if (e.type === 'notice' && e.level === 'error') {
        isError = true;
        errorText = e.text;
      }
      if (format === 'stream-json') {
        pending.push(emitJson({ ...e, session_id: agent.sessionId }));
        return;
      }
      // one line per retry on stderr (json output stays clean); otherwise a dead API looks like a hang
      if (e.type === 'retry') process.stderr.write(`retrying (attempt ${e.attempt}) in ${Math.round(e.delayMs / 1000)}s: ${e.error}\n`);
      if (format === 'text') {
        if (e.type === 'text_delta') {
          if (e.text) endedWithNewline = e.text.endsWith('\n');
          pending.push(writeOut(e.text));
        } else if (e.type === 'notice' && e.level !== 'info') {
          process.stderr.write(`${e.level}: ${e.text}\n`);
        } else if (e.type === 'tool_start' && config.verbose) {
          process.stderr.write(`> ${e.label}\n`);
        }
      }
    };

    // wait for MCP so its tools are usable in this single turn
    await withTimeout(mcpReady, MCP_PRINT_WAIT_MS);

    if (format === 'stream-json') {
      await emitJson({
        type: 'system',
        subtype: 'init',
        session_id: agent.sessionId,
        model: agent.model,
        cwd: config.cwd,
        permission_mode: permissions.mode,
        tools: currentTools().map((t) => t.name),
      });
    }

    // a leading slash command is expanded (or answered) here
    const slash = parseSlash(prompt);
    const cmd = slash ? findCommand(commands, slash.name) : undefined;
    if (slash && cmd) {
      const ctx: CommandContext = {
        agent,
        config,
        permissions,
        extensions: ext,
        sessions,
        mcp,
        commands,
        setPermissionMode,
        resumeSession: (id: string) => {
          const newId = id === agent.sessionId ? id : takeSession(id);
          if (newId !== agent.sessionId) sessions.release(agent.sessionId);
          enterSession(newId);
          agent = makeAgent(newId, sessions.load(newId));
        },
        reloadSystemPrompt,
        signal: controller.signal,
        onEvent,
      };
      try {
        const r = await cmd.run(slash.args, ctx);
        if (r.type === 'prompt') {
          prompt = r.text;
        } else {
          const out = r.type === 'text' ? r.text : r.type === 'picker' ? `/${cmd.name} is interactive; run it inside cracked.` : '';
          const failed = r.type === 'picker' || isError || controller.signal.aborted;
          await Promise.all(pending);
          if (format === 'text') await writeOut(out ? `${out}\n` : '');
          else await emitJson(resultObject('command', out, failed, failed ? errorText || (controller.signal.aborted ? 'interrupted' : '') : ''));
          process.off('SIGINT', onSigint);
          await shutdown('exit');
          return failed ? 1 : 0;
        }
      } catch (err: any) {
        const msg = `/${cmd.name} failed: ${err?.message ?? err}`;
        await Promise.all(pending);
        if (format === 'text') process.stderr.write(`${msg}\n`);
        else await emitJson(resultObject('error', msg, true, msg));
        process.off('SIGINT', onSigint);
        await shutdown('exit');
        return 1;
      }
    }

    try {
      await agent.run(prompt, onEvent, controller.signal);
      // like an interactive session, let background subagents finish and give the model their
      // reports before answering (they would otherwise be killed when cracked exits)
      for (let round = 0; round < MAX_BACKGROUND_ROUNDS && !controller.signal.aborted; round++) {
        await waitForBackground(agent, controller.signal);
        const done = unannouncedBackground(agent.listSubagents?.() ?? []);
        if (!done.length || controller.signal.aborted) break;
        await agent.run(backgroundFollowUp(done), onEvent, controller.signal);
      }
    } catch (err: any) {
      isError = true;
      errorText = String(err?.message ?? err);
      if (format === 'text') process.stderr.write(`error: ${errorText}\n`);
    }
    if (controller.signal.aborted) {
      isError = true;
      errorText ||= 'interrupted';
    }
    await Promise.all(pending);

    const result = textOf(lastAssistant);
    if (format === 'text') {
      if (!endedWithNewline) await writeOut('\n');
    } else {
      await emitJson(resultObject(isError ? 'error' : 'success', isError && !result ? errorText : result, isError, errorText));
    }
    process.off('SIGINT', onSigint);
    await shutdown('exit');
    return isError ? 1 : 0;
  }
}
