import type {
  AgentApi,
  AgentDef,
  AgentEvent,
  AgentOptions,
  AssistantResult,
  ContentBlock,
  Effort,
  HookEvent,
  HookResult,
  Message,
  PermissionDecision,
  PermissionManager,
  PermissionRequest,
  StreamEvent,
  SubagentInfo,
  SubagentRunOptions,
  TextBlock,
  TodoItem,
  Tool,
  ToolContext,
  ToolResult,
  ToolResultBlock,
  ToolSchema,
  ToolUseBlock,
  Usage,
} from '../types.js';
import { ApiError, isContextOverflowError, streamMessage, type Connection } from '../api/client.js';
import { costUsd, modelInfo, resolveModel } from '../api/models.js';
import { compactMessages } from './compact.js';
import { guardToolResult } from './injection.js';
import { estimateTokens, estimateToolTokens } from './tokens.js';

export const DEFAULT_MAX_OUTPUT_TOKENS = 32000;
export const DEFAULT_AUTO_COMPACT_PCT = 80;
export const MAX_ATTEMPTS = 8;
export const MAX_PARALLEL_TOOLS = 8;
export const MAX_STOP_HOOK_CONTINUATIONS = 3;
export const INTERRUPTED_RESULT = 'Interrupted by user';
export const DENIED_RESULT = 'The user denied this action.';
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

/** Internal options not part of the public contract (used for subagents). */
interface InternalOptions {
  isSubagent?: boolean;
  agentId?: string;
  agentType?: string;
  /** only read-only tool calls may run (Explore, Plan, agents with readOnly), whatever the permission mode */
  readOnly?: boolean;
  /** retry base delay override (tests) */
  retryBaseMs?: number;
}

class AbortedError extends Error {
  constructor() {
    super(INTERRUPTED_RESULT);
    this.name = 'AbortError';
  }
}

function isAbort(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return !!e && typeof e === 'object' && (e as { name?: string }).name === 'AbortError';
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  try { return String(e); } catch { return 'unknown error'; }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new AbortedError());
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new AbortedError()); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Resolve with the promise, or reject with AbortedError as soon as the signal fires. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => { /* swallow late failure */ });
    return Promise.reject(new AbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

function blocksOf(m: Message): ContentBlock[] {
  return typeof m.content === 'string' ? (m.content ? [{ type: 'text', text: m.content }] : []) : m.content;
}

function textOf(m: Message | undefined): string {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  return m.content.filter((b): b is TextBlock => b.type === 'text').map((b) => b.text).join('');
}

function resultContentText(c: ToolResult['content']): string {
  if (typeof c === 'string') return c;
  return c.map((b) => (b.type === 'text' ? b.text : '[image]')).join('\n');
}

function emptyUsage(): Usage {
  return { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
}

function addUsage(into: Usage, u: Usage): void {
  into.input_tokens += u.input_tokens || 0;
  into.output_tokens += u.output_tokens || 0;
  into.cache_read_input_tokens = (into.cache_read_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  into.cache_creation_input_tokens = (into.cache_creation_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
}

/**
 * Make a history valid for the API: every assistant tool_use is followed by a user message carrying
 * a tool_result for it (synthesised as interrupted when missing), and orphan tool_results are dropped.
 */
export function repairHistory(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (m.role === 'user' && Array.isArray(m.content)) {
      // drop tool_results whose tool_use is not in the immediately preceding assistant message
      const prev = out[out.length - 1];
      const ids = new Set(prev?.role === 'assistant' ? blocksOf(prev).filter((b): b is ToolUseBlock => b.type === 'tool_use').map((b) => b.id) : []);
      const content = m.content.filter((b) => b.type !== 'tool_result' || ids.has(b.tool_use_id));
      if (content.length === 0) continue;
      out.push({ role: 'user', content });
    } else {
      out.push(m);
    }
    if (m.role !== 'assistant') continue;
    const uses = blocksOf(m).filter((b): b is ToolUseBlock => b.type === 'tool_use');
    if (!uses.length) continue;
    const next = messages[i + 1];
    const have = new Set(
      next?.role === 'user' && Array.isArray(next.content)
        ? next.content.filter((b): b is ToolResultBlock => b.type === 'tool_result').map((b) => b.tool_use_id)
        : [],
    );
    const missing = uses.filter((u) => !have.has(u.id));
    if (!missing.length) continue;
    const synth: ToolResultBlock[] = missing.map((u) => ({ type: 'tool_result', tool_use_id: u.id, content: INTERRUPTED_RESULT, is_error: true }));
    if (next?.role === 'user') {
      // merge synthetic results into the next user message (results must come first)
      const nextBlocks = blocksOf(next);
      messages = [...messages];
      messages[i + 1] = { role: 'user', content: [...synth, ...nextBlocks] };
    } else {
      out.push({ role: 'user', content: synth });
    }
  }
  return out;
}

/** The todo list as the last successful TodoWrite call in a history left it (restores todos on resume). */
export function todosFromHistory(messages: Message[]): TodoItem[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'assistant') continue;
    const uses = blocksOf(m).filter((b): b is ToolUseBlock => b.type === 'tool_use' && b.name === 'TodoWrite');
    for (let k = uses.length - 1; k >= 0; k--) {
      const u = uses[k]!;
      const next = messages[i + 1];
      const res = next && Array.isArray(next.content)
        ? next.content.find((b): b is ToolResultBlock => b.type === 'tool_result' && b.tool_use_id === u.id)
        : undefined;
      if (!res || res.is_error) continue;
      const todos = (u.input as { todos?: unknown })?.todos;
      if (!Array.isArray(todos)) continue;
      return todos.filter(
        (t): t is TodoItem => !!t && typeof t.content === 'string' && ['pending', 'in_progress', 'completed'].includes(t.status),
      );
    }
  }
  return [];
}

let syntheticIdCounter = 0;

/**
 * Give every tool_use in `blocks` an id that is a non-empty string and unique across `history` and
 * the message itself. Models behind compatible APIs sometimes omit ids or reuse them (e.g. `call_0`),
 * which would pair tool_results ambiguously and make the provider reject every later request.
 */
export function ensureUniqueToolUseIds(blocks: ContentBlock[], history: Message[]): ContentBlock[] {
  const seen = new Set<string>();
  for (const m of history) {
    if (m.role !== 'assistant') continue;
    for (const b of blocksOf(m)) if (b.type === 'tool_use' && typeof b.id === 'string') seen.add(b.id);
  }
  return blocks.map((b) => {
    if (b.type !== 'tool_use') return b;
    let id = b.id;
    if (typeof id !== 'string' || !id || seen.has(id)) {
      do id = `toolu_cracked_${Date.now().toString(36)}_${(++syntheticIdCounter).toString(36)}`; while (seen.has(id));
      b = { ...b, id };
    }
    seen.add(id);
    return b;
  });
}

const JSON_TYPES: Record<string, (v: unknown) => boolean> = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  array: (v) => Array.isArray(v),
  object: (v) => !!v && typeof v === 'object' && !Array.isArray(v),
  null: (v) => v === null,
};

/**
 * Basic JSON-schema validation: the input is an object, required keys are present, and top-level
 * properties have the declared primitive type. Numeric and boolean strings are coerced in place.
 */
export function validateAgainstSchema(input: any, schema: Record<string, any> | undefined): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Tool input must be a JSON object.';
  if (!schema || typeof schema !== 'object') return undefined;
  const required: string[] = Array.isArray(schema.required) ? schema.required : [];
  const missing = required.filter((k) => input[k] === undefined || input[k] === null);
  if (missing.length) return `Missing required parameter${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`;
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const problems: string[] = [];
  for (const [key, def] of Object.entries<any>(props)) {
    const v = input[key];
    if (v === undefined || !def || typeof def !== 'object') continue;
    const types: string[] = Array.isArray(def.type) ? def.type : typeof def.type === 'string' ? [def.type] : [];
    if (!types.length || types.some((t) => JSON_TYPES[t]?.(v) ?? true)) continue;
    if (v === null && !required.includes(key)) { delete input[key]; continue; }
    if (typeof v === 'string') {
      const t = v.trim();
      if ((types.includes('number') || types.includes('integer')) && t !== '' && Number.isFinite(Number(t))) {
        const n = Number(t);
        if (types.includes('number') || Number.isInteger(n)) { input[key] = n; continue; }
      }
      if (types.includes('boolean') && (t === 'true' || t === 'false')) { input[key] = t === 'true'; continue; }
      if ((types.includes('array') || types.includes('object')) && /^[[{]/.test(t)) {
        try {
          const parsed = JSON.parse(t);
          if (types.some((ty) => JSON_TYPES[ty]?.(parsed))) { input[key] = parsed; continue; }
        } catch { /* fall through */ }
      }
    }
    problems.push(`${key} must be of type ${types.join(' or ')} (got ${Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v})`);
  }
  if (!problems.length) return undefined;
  return `Invalid input: ${problems.join('; ')}`;
}

/** Run tasks with a concurrency limit, preserving result order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

type Emit = (e: AgentEvent) => void;

/** Tools a subagent never gets: it cannot start subagents of its own or leave plan mode. */
const SUBAGENT_EXCLUDED_TOOLS = new Set(['Task', 'TaskOutput', 'ExitPlanMode']);

interface SubagentRecord {
  info: SubagentInfo;
  defn: AgentDef;
  child: Agent;
  /** settles when the current run ends */
  done?: Promise<string>;
  /** spend already added to the parent */
  rolled: { usage: Usage; cost: number; byModel?: Record<string, Usage> };
  /** a finished background run whose completion the parent model has not been told about */
  unannounced: boolean;
}

/**
 * The parent's permission manager as a subagent sees it: the same rules and mode, but the mode
 * cannot be changed from inside the subagent.
 */
function subagentPermissions(parent: PermissionManager): PermissionManager {
  return {
    get mode() { return parent.mode; },
    set mode(_m) { /* a subagent cannot change the session's permission mode */ },
    setMode() { /* a subagent cannot change the session's permission mode */ },
    check: (tool, input, ctx) => parent.check(tool, input, ctx),
    addRule: (kind, rule, scope) => parent.addRule(kind, rule, scope),
    rules: () => parent.rules(),
  };
}

function isReadOnlyCall(tool: Tool, input: any): boolean {
  try { return tool.isReadOnly(input) === true; } catch { return false; }
}

interface StreamOutcome {
  result?: AssistantResult;
  /** content salvaged when aborted mid-stream */
  partial?: ContentBlock[];
  aborted: boolean;
}

export class Agent implements AgentApi {
  readonly sessionId: string;
  messages: Message[];
  model: string;
  effort: Effort;
  todos: TodoItem[] = [];
  totalCostUsd = 0;
  totalUsage: Usage = emptyUsage();
  /** usage per model id (subagents and compaction can use other models than this.model) */
  usageByModel: Record<string, Usage> = {};
  contextTokens = 0;
  contextWindow: number;

  private readonly opts: AgentOptions;
  private readonly internal: InternalOptions;
  private tools: Tool[];
  private systemPrompt: string;
  private cwd: string;
  private readonly readFileState = new Map<string, number>();
  private readonly ctx: ToolContext;
  private signal: AbortSignal = new AbortController().signal;
  private subagentCount = 0;
  private readonly subagents = new Map<string, SubagentRecord>();
  private permissionQueue: Promise<unknown> = Promise.resolve();
  /** message count when contextTokens was last measured; -1 = stale */
  private contextMeasuredAt = -1;
  private running = false;
  /** set by a hook that returned {"continue": false} during tool execution; ends the turn after the batch */
  private hookStop: { event: HookEvent; reason: string } | undefined;

  constructor(opts: AgentOptions, internal: InternalOptions = {}) {
    this.opts = opts;
    this.internal = internal;
    this.sessionId = opts.sessionId;
    this.model = resolveModel(opts.config.model);
    this.effort = opts.config.effort ?? modelInfo(this.model).defaultEffort;
    this.contextWindow = modelInfo(this.model).contextWindow;
    this.tools = [...opts.tools];
    this.systemPrompt = opts.systemPrompt;
    this.messages = repairHistory(opts.messages ? [...opts.messages] : []);
    this.cwd = opts.config.cwd;
    if (this.messages.length) {
      this.contextTokens = this.estimateContext();
    }
    // one restore path: the list saved with the session (it survives compaction), else the last TodoWrite
    this.todos = opts.todos?.length ? [...opts.todos] : this.messages.length ? todosFromHistory(this.messages) : [];

    const self = this;
    this.ctx = {
      config: opts.config,
      getCwd: () => self.cwd,
      setCwd: (dir: string) => { if (typeof dir === 'string' && dir) self.cwd = dir; },
      get signal() { return self.signal; },
      readFileState: this.readFileState,
      todos: {
        get: () => self.todos,
        set: (t: TodoItem[]) => { self.todos = Array.isArray(t) ? t : []; },
      },
      onProgress: undefined,
      runSubagent: (o: SubagentRunOptions) => self.runSubagent(o),
      extensions: opts.extensions,
      setPermissionMode: (m) => {
        if (opts.setPermissionMode) opts.setPermissionMode(m);
        else opts.permissions.setMode(m);
      },
      isSubagent: internal.isSubagent ?? false,
      agentId: internal.agentId,
      subagentOutput: (id, o) => self.subagentOutput(id, o),
    };
  }

  // ───────────────────────────── public API ─────────────────────────────

  clear(): void {
    this.messages = [];
    this.todos = [];
    this.contextTokens = 0;
    this.contextMeasuredAt = -1;
    this.readFileState.clear();
    this.persist();
  }

  setModel(modelOrAlias: string): void {
    this.model = resolveModel(modelOrAlias);
    this.contextWindow = modelInfo(this.model).contextWindow;
  }

  setEffort(e: Effort): void { this.effort = e; }
  setSystemPrompt(p: string): void { this.systemPrompt = p; }
  setTools(tools: Tool[]): void { this.tools = [...tools]; }

  listSubagents(): SubagentInfo[] {
    return [...this.subagents.values()].map((r) => ({ ...r.info, unannounced: r.unannounced && r.info.status !== 'running' }));
  }

  async compact(onEvent: (e: AgentEvent) => void, instructions?: string, signal?: AbortSignal): Promise<void> {
    const emit = this.safeEmit(onEvent);
    const sig = signal ?? new AbortController().signal;
    if (!this.messages.length) {
      emit({ type: 'notice', level: 'info', text: 'Nothing to compact yet.' });
      return;
    }
    try {
      await this.doCompact(emit, false, sig, instructions);
    } catch (e) {
      if (isAbort(e, sig)) emit({ type: 'notice', level: 'warn', text: 'Compaction cancelled.' });
      else emit({ type: 'notice', level: 'error', text: `Compaction failed: ${errMsg(e)}` });
    }
  }

  async run(input: string | ContentBlock[], onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<void> {
    const emit = this.safeEmit(onEvent);
    if (this.running) {
      emit({ type: 'notice', level: 'error', text: 'A turn is already running.' });
      emit({ type: 'turn_end', stopReason: 'busy', interrupted: false });
      return;
    }
    this.running = true;
    this.signal = signal;
    emit({ type: 'turn_start' });
    try {
      this.messages = repairHistory(this.messages);
      const promptText = typeof input === 'string' ? input : input.filter((b): b is TextBlock => b.type === 'text').map((b) => b.text).join('\n');
      let content: string | ContentBlock[] = typeof input === 'string' ? input : [...input];

      if (!this.internal.isSubagent) {
        const hr = await this.runHook('UserPromptSubmit', { prompt: promptText }, undefined, emit);
        if (hr.stop) {
          emit({ type: 'hook', event: 'UserPromptSubmit', text: hr.stopReason || 'Stopped by a UserPromptSubmit hook.', blocked: true });
          emit({ type: 'turn_end', stopReason: 'hook_stopped', interrupted: false });
          return;
        }
        if (hr.block) {
          const reason = hr.reason || 'Prompt blocked by a UserPromptSubmit hook.';
          emit({ type: 'hook', event: 'UserPromptSubmit', text: reason, blocked: true });
          emit({ type: 'turn_end', stopReason: 'hook_blocked', interrupted: false });
          return;
        }
        if (hr.additionalContext) {
          const blocks: ContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
          content = [...blocks, { type: 'text', text: `<hook-context event="UserPromptSubmit">\n${hr.additionalContext}\n</hook-context>` }];
        }
      }
      if (signal.aborted) {
        emit({ type: 'turn_end', stopReason: null, interrupted: true });
        return;
      }
      this.appendUser(content);
      await this.loop(emit, signal);
    } catch (e) {
      // loop() handles its own failures; this is a last-resort guard so run() never rejects
      const interrupted = isAbort(e, signal);
      this.messages = repairHistory(this.messages);
      this.persist();
      if (!interrupted) emit({ type: 'notice', level: 'error', text: errMsg(e) });
      emit({ type: 'turn_end', stopReason: interrupted ? null : 'error', interrupted });
    } finally {
      this.running = false;
    }
  }

  // ───────────────────────────── loop ─────────────────────────────

  private async loop(emit: Emit, signal: AbortSignal): Promise<void> {
    let stopContinuations = 0;
    let iterations = 0;
    const maxTurns =
      typeof this.opts.maxTurns === 'number'
        ? this.opts.maxTurns
        : typeof this.opts.config.settings?.maxTurns === 'number'
          ? (this.opts.config.settings.maxTurns as number)
          : Infinity;

    while (true) {
      if (signal.aborted) return this.endInterrupted(emit);
      if (++iterations > maxTurns) {
        emit({ type: 'notice', level: 'warn', text: `Stopped after ${maxTurns} model turns (maxTurns).` });
        emit({ type: 'turn_end', stopReason: 'max_turns', interrupted: false });
        return;
      }

      try {
        await this.maybeAutoCompact(emit, signal);
      } catch (e) {
        if (isAbort(e, signal)) return this.endInterrupted(emit);
        emit({ type: 'notice', level: 'warn', text: `Auto-compaction failed: ${errMsg(e)}` });
      }

      this.announceBackgroundResults();

      let outcome: StreamOutcome;
      try {
        outcome = await this.callModel(emit, signal);
      } catch (e) {
        if (isAbort(e, signal)) return this.endInterrupted(emit);
        emit({ type: 'notice', level: 'error', text: errMsg(e) });
        emit({ type: 'turn_end', stopReason: 'error', interrupted: false });
        return;
      }

      if (outcome.aborted) {
        const partial = ensureUniqueToolUseIds(outcome.partial ?? [], this.messages);
        if (partial.length) {
          const msg: Message = { role: 'assistant', content: partial };
          this.append(msg);
          emit({ type: 'assistant_message', message: msg });
          const uses = partial.filter((b): b is ToolUseBlock => b.type === 'tool_use');
          if (uses.length) {
            this.append({ role: 'user', content: uses.map((u) => this.interruptedResult(u.id)) });
          }
        }
        return this.endInterrupted(emit, true);
      }

      const result = outcome.result!;
      const assistant: Message = { role: 'assistant', content: ensureUniqueToolUseIds(blocksOf(result.message), this.messages) };
      this.append(assistant);
      emit({ type: 'assistant_message', message: assistant });
      this.recordUsage(result.usage, this.model, emit);

      const uses = blocksOf(assistant).filter((b): b is ToolUseBlock => b.type === 'tool_use');
      if (!uses.length) {
        if (result.stopReason === 'max_tokens') {
          emit({ type: 'notice', level: 'warn', text: 'The response hit the output token limit (maxOutputTokens) and was cut off.' });
        }
        const stopEvent: HookEvent = this.internal.isSubagent ? 'SubagentStop' : 'Stop';
        const hr = await this.runHook(
          stopEvent,
          { stop_hook_active: stopContinuations > 0, ...(this.internal.isSubagent ? { agent_type: this.internal.agentType } : {}) },
          undefined,
          emit,
        );
        if (hr.stop) {
          // {"continue": false} ends the turn even if another hook asked to keep going
          emit({ type: 'hook', event: stopEvent, text: hr.stopReason || `Stopped by a ${stopEvent} hook.` });
          emit({ type: 'turn_end', stopReason: 'hook_stopped', interrupted: false });
          return;
        }
        if (hr.block && stopContinuations < MAX_STOP_HOOK_CONTINUATIONS && !signal.aborted) {
          stopContinuations++;
          const reason = hr.reason || 'A stop hook asked you to continue.';
          emit({ type: 'hook', event: stopEvent, text: reason, blocked: true });
          this.appendUser([{ type: 'text', text: `${stopEvent} hook feedback:\n${reason}` }]);
          continue;
        }
        emit({ type: 'turn_end', stopReason: result.stopReason, interrupted: false });
        return;
      }

      this.hookStop = undefined;
      const results = await this.executeTools(uses, emit, signal);
      this.append({ role: 'user', content: results });
      if (signal.aborted) return this.endInterrupted(emit, true);
      if (this.hookStop) {
        const { event, reason } = this.hookStop;
        this.hookStop = undefined;
        emit({ type: 'hook', event, text: reason, blocked: true });
        emit({ type: 'turn_end', stopReason: 'hook_stopped', interrupted: false });
        return;
      }
    }
  }

  private endInterrupted(emit: Emit, alreadyRepaired = false): void {
    if (!alreadyRepaired) {
      this.messages = repairHistory(this.messages);
      this.persist();
    }
    emit({ type: 'turn_end', stopReason: null, interrupted: true });
  }

  private interruptedResult(id: string): ToolResultBlock {
    return { type: 'tool_result', tool_use_id: id, content: INTERRUPTED_RESULT, is_error: true };
  }

  // ───────────────────────────── model calls ─────────────────────────────

  private get conn(): Connection {
    return { apiUrl: this.opts.config.apiUrl, apiKey: this.opts.config.apiKey };
  }

  private maxOutputTokens(): number {
    const v = Number(this.opts.config.settings?.maxOutputTokens);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_MAX_OUTPUT_TOKENS;
  }

  private toolSchemas(): ToolSchema[] {
    const out: ToolSchema[] = [];
    const seen = new Set<string>();
    for (const t of this.enabledTools()) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      out.push({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      });
    }
    return out;
  }

  private enabledTools(): Tool[] {
    return this.tools.filter((t) => {
      try { return t.isEnabled ? t.isEnabled(this.opts.config) !== false : true; } catch { return false; }
    });
  }

  private async callModel(emit: Emit, signal: AbortSignal): Promise<StreamOutcome> {
    let forcedCompact = false;
    const base = this.internal.retryBaseMs ?? BASE_DELAY_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.streamOnce(emit, signal);
      } catch (e) {
        if (isAbort(e, signal)) throw new AbortedError();
        if (isContextOverflowError(e) && !forcedCompact && this.messages.length > 1) {
          forcedCompact = true;
          emit({ type: 'notice', level: 'warn', text: 'The conversation exceeds the context window; compacting and retrying.' });
          await this.doCompact(emit, true, signal);
          attempt--; // the compaction retry does not count against the retry budget
          continue;
        }
        const retryable = e instanceof ApiError ? e.retryable : false;
        if (!retryable || attempt >= MAX_ATTEMPTS) throw e;
        const exp = Math.min(MAX_DELAY_MS, base * 2 ** (attempt - 1));
        let delay = Math.round(exp * (0.75 + Math.random() * 0.25));
        if (e instanceof ApiError && typeof e.retryAfterMs === 'number') {
          delay = Math.min(MAX_RETRY_AFTER_MS, Math.max(e.retryAfterMs, 0));
        }
        emit({ type: 'retry', attempt, delayMs: delay, error: errMsg(e) });
        await sleep(delay, signal);
      }
    }
  }

  private async streamOnce(emit: Emit, signal: AbortSignal): Promise<StreamOutcome> {
    const gen = streamMessage(
      {
        model: this.model,
        system: this.systemPrompt,
        messages: this.messages,
        tools: this.toolSchemas(),
        maxTokens: this.maxOutputTokens(),
        effort: this.effort,
        temperature: typeof this.opts.config.settings?.temperature === 'number' ? this.opts.config.settings.temperature : undefined,
        signal,
      },
      this.conn,
    );
    const live = new Map<number, ContentBlock>();
    const done = new Map<number, ContentBlock>();
    // usage reported so far; a request that is cut short still consumed (and is billed for) its input
    let seen: Usage | undefined;
    const recordPartial = () => {
      if (seen) this.recordUsage(seen, this.model, emit, false);
      seen = undefined;
    };
    const salvage = (): ContentBlock[] => {
      const out: ContentBlock[] = [];
      const idx = new Set([...live.keys(), ...done.keys()]);
      for (const i of [...idx].sort((a, b) => a - b)) {
        const fin = done.get(i);
        const b = fin ?? live.get(i)!;
        if (b.type === 'text' && b.text.trim()) out.push({ type: 'text', text: b.text });
        else if (b.type === 'tool_use' && fin) out.push(b);
        else if (b.type === 'thinking' && fin && b.thinking.trim() && b.signature) out.push({ type: 'thinking', thinking: b.thinking, signature: b.signature });
        // partial thinking and unfinished tool calls are dropped
      }
      // a turn of thinking alone is not a valid assistant message
      return out.some((b) => b.type !== 'thinking') ? out : [];
    };
    try {
      while (true) {
        const r = await gen.next();
        if (r.done) {
          if (signal.aborted) { recordPartial(); return { aborted: true, partial: salvage() }; }
          return { result: r.value, aborted: false };
        }
        const ev: StreamEvent = r.value;
        switch (ev.type) {
          case 'message_start':
          case 'message_stop':
            seen = ev.usage;
            break;
          case 'block_start':
            live.set(ev.index, ev.block);
            break;
          case 'text_delta': {
            const b = live.get(ev.index);
            if (b?.type === 'text') b.text += ev.text;
            emit({ type: 'text_delta', text: ev.text });
            break;
          }
          case 'thinking_delta':
            emit({ type: 'thinking_delta', text: ev.text });
            break;
          case 'block_stop':
            done.set(ev.index, ev.block);
            break;
          default:
            break;
        }
        if (signal.aborted) {
          void gen.return(undefined as never).catch(() => {});
          recordPartial();
          return { aborted: true, partial: salvage() };
        }
      }
    } catch (e) {
      recordPartial();
      if (isAbort(e, signal)) return { aborted: true, partial: salvage() };
      throw e;
    }
  }

  private recordUsage(usage: Usage, model: string, emit: Emit, countsAsContext = true): void {
    const u: Usage = {
      input_tokens: usage.input_tokens || 0,
      output_tokens: usage.output_tokens || 0,
      cache_read_input_tokens: usage.cache_read_input_tokens || 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens || 0,
    };
    addUsage(this.totalUsage, u);
    addUsage((this.usageByModel[model] ??= emptyUsage()), u);
    this.totalCostUsd += costUsd(model, u);
    if (countsAsContext) {
      this.contextTokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + u.output_tokens;
      this.contextMeasuredAt = this.messages.length;
    }
    emit({ type: 'usage', usage: u, contextTokens: this.contextTokens, contextWindow: this.contextWindow, costUsd: this.totalCostUsd });
  }

  // ───────────────────────────── compaction ─────────────────────────────

  private estimateContext(): number {
    return estimateTokens(this.messages) + estimateTokens(this.systemPrompt) + estimateToolTokens(this.toolSchemas());
  }

  private async maybeAutoCompact(emit: Emit, signal: AbortSignal): Promise<void> {
    const settings = this.opts.config.settings ?? {};
    if (settings.autoCompact === false) return;
    if (this.messages.length < 3) return;
    const pctRaw = Number(settings.autoCompactPct);
    const pct = Number.isFinite(pctRaw) && pctRaw > 0 ? Math.min(99, Math.max(10, pctRaw)) : DEFAULT_AUTO_COMPACT_PCT;
    const threshold = (this.contextWindow * pct) / 100;
    const estimate = this.estimateContext();
    const known = this.contextMeasuredAt >= 0 ? this.contextTokens : 0;
    if (Math.max(estimate, known) < threshold) return;
    await this.doCompact(emit, true, signal);
  }

  private async doCompact(emit: Emit, auto: boolean, signal: AbortSignal, instructions?: string): Promise<void> {
    const tokensBefore = Math.max(this.estimateContext(), this.contextMeasuredAt >= 0 ? this.contextTokens : 0);
    const hr = await this.runHook('PreCompact', { trigger: auto ? 'auto' : 'manual', custom_instructions: instructions ?? '' }, auto ? 'auto' : 'manual', emit);
    let extra = instructions;
    if (hr.additionalContext) extra = [instructions, hr.additionalContext].filter(Boolean).join('\n');
    emit({ type: 'compact_start', auto });
    const smallModel = this.opts.config.smallModel ? resolveModel(this.opts.config.smallModel) : this.model;
    const res = await compactMessages(repairHistory(this.messages), {
      conn: this.conn,
      model: smallModel,
      instructions: extra,
      signal,
    });
    if (res.usage) this.recordUsage(res.usage, smallModel, emit, false);
    this.messages = res.messages;
    this.readFileState.clear(); // file contents are no longer in context; force re-reads before edits
    this.contextTokens = this.estimateContext();
    this.contextMeasuredAt = -1;
    this.persist();
    emit({ type: 'compact_end', summary: res.summary, tokensBefore, tokensAfter: this.contextTokens });
    emit({ type: 'usage', usage: emptyUsage(), contextTokens: this.contextTokens, contextWindow: this.contextWindow, costUsd: this.totalCostUsd });
  }

  // ───────────────────────────── tools ─────────────────────────────

  private findTool(name: string): Tool | undefined {
    return this.enabledTools().find((t) => t.name === name);
  }

  private isConcurrencySafe(block: ToolUseBlock): boolean {
    const tool = this.findTool(block.name);
    if (!tool?.isConcurrencySafe) return false;
    try { return tool.isConcurrencySafe(block.input) === true; } catch { return false; }
  }

  private async executeTools(uses: ToolUseBlock[], emit: Emit, signal: AbortSignal): Promise<ToolResultBlock[]> {
    const results: ToolResultBlock[] = new Array(uses.length);
    let i = 0;
    while (i < uses.length) {
      if (signal.aborted) {
        // still emit tool_start/tool_end so every call shown in the UI gets closed
        for (let k = i; k < uses.length; k++) results[k] = await this.runToolUse(uses[k], emit, signal);
        break;
      }
      if (this.isConcurrencySafe(uses[i])) {
        let j = i;
        while (j < uses.length && this.isConcurrencySafe(uses[j])) j++;
        const batch = uses.slice(i, j);
        const out = await mapLimit(batch, MAX_PARALLEL_TOOLS, (b) => this.runToolUse(b, emit, signal));
        out.forEach((r, k) => { results[i + k] = r; });
        i = j;
      } else {
        results[i] = await this.runToolUse(uses[i], emit, signal);
        i++;
      }
    }
    return results;
  }

  private async runToolUse(block: ToolUseBlock, emit: Emit, signal: AbortSignal): Promise<ToolResultBlock> {
    const tool = this.findTool(block.name);
    let label = block.name;
    if (tool) {
      try { label = tool.renderCall(block.input) || block.name; } catch { /* keep name */ }
    }
    const started = Date.now();
    emit({ type: 'tool_start', id: block.id, name: block.name, input: block.input, label });
    let result: ToolResult;
    if (signal.aborted) {
      result = { content: INTERRUPTED_RESULT, isError: true };
    } else {
      try {
        result = await this.toolPipeline(tool, block, emit, signal);
      } catch (e) {
        if (isAbort(e, signal)) result = { content: INTERRUPTED_RESULT, isError: true };
        else result = { content: `Error: ${errMsg(e)}`, isError: true };
      }
    }
    if (result.content === undefined || result.content === null || (typeof result.content === 'string' && !result.content)) {
      result = { ...result, content: '(no output)' };
    }
    emit({ type: 'tool_end', id: block.id, name: block.name, result, durationMs: Date.now() - started });
    const out: ToolResultBlock = { type: 'tool_result', tool_use_id: block.id, content: guardToolResult(block.name, result.content) };
    if (result.isError) out.is_error = true;
    return out;
  }

  /** Context handed to one tool call: shares all agent state, with progress routed to this call. */
  private callContext(id: string, emit: Emit, signal: AbortSignal): ToolContext {
    const onProgress = (text: string) => {
      if (typeof text === 'string' && text) emit({ type: 'tool_progress', id, text });
    };
    const ctx: ToolContext = Object.create(this.ctx);
    // pin this turn's signal: a tool still running after an interrupt must not see the next turn's signal
    Object.defineProperty(ctx, 'signal', { value: signal, enumerable: true });
    ctx.onProgress = onProgress;
    ctx.runSubagent = (o: SubagentRunOptions) => this.runSubagent(o, onProgress);
    return ctx;
  }

  private async toolPipeline(tool: Tool | undefined, block: ToolUseBlock, emit: Emit, signal: AbortSignal): Promise<ToolResult> {
    if (!tool) {
      const names = this.enabledTools().map((t) => t.name).join(', ');
      return { content: `Error: no tool named "${block.name}" is available. Available tools: ${names || '(none)'}`, isError: true };
    }
    let input = block.input;
    if (input && typeof input === 'object' && '__parse_error__' in input) {
      return {
        content: `Error: the tool input was not valid JSON (${(input as any).__parse_error__}). The output may have been cut off; retry with a smaller input.`,
        isError: true,
      };
    }
    const schemaErr = validateAgainstSchema(input, tool.inputSchema);
    if (schemaErr) return { content: `Error: ${schemaErr}`, isError: true };

    const ctx = this.callContext(block.id, emit, signal);
    const vErr = await raceAbort(Promise.resolve(tool.validate ? tool.validate(input, ctx) : undefined), signal);
    if (vErr) return { content: `Error: ${vErr}`, isError: true };

    // read-only agents: enforced here, before hooks and permission modes can allow anything
    const readOnlyBlock = (): ToolResult | undefined =>
      this.internal.readOnly && !isReadOnlyCall(tool, input)
        ? {
            content: `${tool.name} was blocked: the ${this.internal.agentType ?? 'current'} agent is read-only and may not modify files or run commands that change anything. Report what should change instead.`,
            isError: true,
          }
        : undefined;
    const blockedEarly = readOnlyBlock();
    if (blockedEarly) return blockedEarly;

    // PreToolUse hook
    const pre = await this.runHook('PreToolUse', { tool_name: tool.name, tool_input: input }, tool.name, emit);
    if (pre.stop) {
      this.hookStop ??= { event: 'PreToolUse', reason: pre.stopReason || 'Stopped by a PreToolUse hook.' };
      return { content: `The PreToolUse hook stopped the agent: ${this.hookStop.reason}`, isError: true };
    }
    if (pre.block || pre.permissionDecision === 'deny') {
      const reason = pre.reason || 'Blocked by a PreToolUse hook.';
      emit({ type: 'hook', event: 'PreToolUse', text: `${tool.name}: ${reason}`, blocked: true });
      return { content: `This action was blocked by a PreToolUse hook: ${reason}`, isError: true };
    }
    if (pre.updatedInput) {
      input = { ...(input && typeof input === 'object' ? input : {}), ...pre.updatedInput };
      const err = validateAgainstSchema(input, tool.inputSchema);
      const vErr2 = err ?? (await raceAbort(Promise.resolve(tool.validate ? tool.validate(input, ctx) : undefined), signal));
      if (vErr2) return { content: `Error: the input rewritten by a PreToolUse hook is invalid: ${vErr2}`, isError: true };
      // the rewritten input is what runs: judge it again (permission rules below also see only the rewrite)
      const blockedLate = readOnlyBlock();
      if (blockedLate) return blockedLate;
    }

    // permissions: deny rules (and plan mode) always win; otherwise a hook decision overrides the rules
    let decision: 'allow' | 'deny' | 'ask';
    try {
      decision = this.opts.permissions.check(tool, input, ctx);
    } catch (e) {
      return { content: `Error: the permission check failed: ${errMsg(e)}`, isError: true };
    }
    const forceAsk = decision !== 'deny' && pre.permissionDecision === 'ask';
    if (decision !== 'deny' && pre.permissionDecision) decision = pre.permissionDecision;
    if (decision === 'deny') {
      const plan = this.opts.permissions.mode === 'plan';
      return {
        content: plan
          ? `Permission to use ${tool.name} was denied: plan mode is active and only read-only tools may run. Finish your plan, then call ExitPlanMode to ask the user to approve it.`
          : `Permission to use ${tool.name} was denied by the permission settings.`,
        isError: true,
      };
    }
    if (decision === 'ask') {
      const answer = await this.askUser(tool, input, ctx, signal, forceAsk);
      if (answer.behavior === 'deny') {
        const fb = answer.feedback?.trim();
        return { content: fb ? `${DENIED_RESULT} The user said: ${fb}` : DENIED_RESULT, isError: true };
      }
    }

    // call
    if (signal.aborted) throw new AbortedError();
    let result: ToolResult;
    try {
      result = await raceAbort(Promise.resolve().then(() => tool.call(input, ctx)), signal);
    } catch (e) {
      if (isAbort(e, signal)) throw e;
      result = { content: `Error: ${errMsg(e)}`, isError: true };
    }
    if (!result || typeof result !== 'object') result = { content: String(result ?? '') };

    // PostToolUse hook
    const post = await this.runHook(
      'PostToolUse',
      { tool_name: tool.name, tool_input: input, tool_response: { content: resultContentText(result.content), is_error: !!result.isError } },
      tool.name,
      emit,
    );
    if (post.stop) this.hookStop ??= { event: 'PostToolUse', reason: post.stopReason || 'Stopped by a PostToolUse hook.' };
    const notes: string[] = [];
    if (post.additionalContext) notes.push(post.additionalContext);
    if (post.block && post.reason) {
      notes.push(`PostToolUse hook feedback: ${post.reason}`);
      emit({ type: 'hook', event: 'PostToolUse', text: `${tool.name}: ${post.reason}`, blocked: true });
    }
    if (notes.length) {
      const extra = notes.join('\n');
      result = typeof result.content === 'string'
        ? { ...result, content: result.content ? `${result.content}\n\n${extra}` : extra }
        : { ...result, content: [...result.content, { type: 'text', text: extra }] };
    }
    return result;
  }

  /** Ask the user (serialised so parallel tools never open two dialogs at once). */
  private askUser(tool: Tool, input: any, ctx: ToolContext, signal: AbortSignal, forceAsk = false): Promise<PermissionDecision> {
    const run = async (): Promise<PermissionDecision> => {
      if (signal.aborted) throw new AbortedError();
      // a rule added while this call waited in the queue may now allow it (unless a hook demanded a prompt)
      try {
        const again = this.opts.permissions.check(tool, input, ctx);
        if (again === 'allow' && !forceAsk) return { behavior: 'allow' };
        if (again === 'deny') return { behavior: 'deny' };
      } catch { /* fall through to asking */ }
      let req: PermissionRequest | undefined;
      try {
        req = tool.permissionRequest ? await tool.permissionRequest(input, ctx) : undefined;
      } catch { req = undefined; }
      if (!req) {
        let summary = tool.name;
        try { summary = tool.renderCall(input) || tool.name; } catch { /* ignore */ }
        let detail: string | undefined;
        try { detail = JSON.stringify(input, null, 2); } catch { /* ignore */ }
        req = { toolName: tool.name, input, title: tool.name, summary, detail };
      }
      const decision = await raceAbort(Promise.resolve(this.opts.askPermission(req)), signal);
      if (decision?.behavior === 'allow') {
        if (decision.remember) {
          try {
            this.opts.permissions.addRule('allow', req.suggestedRule ?? tool.name, decision.remember);
          } catch (e) {
            // persistence failure must not lose the user's approval for this call
            void e;
          }
        }
        return decision;
      }
      return decision?.behavior === 'deny' ? decision : { behavior: 'deny' };
    };
    const p = this.permissionQueue.then(run, run);
    this.permissionQueue = p.catch(() => undefined);
    return p;
  }

  // ───────────────────────────── hooks ─────────────────────────────

  private async runHook(event: HookEvent, payload: Record<string, any>, matchTarget: string | undefined, emit: Emit): Promise<HookResult> {
    let r: HookResult;
    try {
      r = (await this.opts.hooks.run(event, { cwd: this.cwd, ...payload }, matchTarget)) ?? {};
    } catch (e) {
      emit({ type: 'hook', event, text: `${event} hook error: ${errMsg(e)}` });
      return {};
    }
    for (const err of r.errors ?? []) emit({ type: 'hook', event, text: err });
    if (r.systemMessage) emit({ type: 'hook', event, text: r.systemMessage });
    return r;
  }

  // ───────────────────────────── subagents ─────────────────────────────

  private async runSubagent(o: SubagentRunOptions, progress?: (text: string) => void): Promise<string> {
    if (this.internal.isSubagent) return 'Error: subagents cannot start further subagents.';
    let rec: SubagentRecord;
    if (o.resume) {
      const found = this.findSubagent(o.resume);
      if (!found) {
        const ids = [...this.subagents.keys()].join(', ') || '(none)';
        return `Error: no subagent with id "${o.resume}" in this session. Known ids: ${ids}`;
      }
      if (found.info.status === 'running') return `Error: subagent ${found.info.id} is still running; wait for it with TaskOutput before resuming it.`;
      rec = found;
      if (o.description) rec.info.description = o.description;
    } else {
      const defs: AgentDef[] = this.opts.extensions?.agents ?? [];
      const defn =
        defs.find((d) => d.name === o.agentType) ?? defs.find((d) => d.name.toLowerCase() === String(o.agentType ?? '').toLowerCase());
      if (!defn) {
        const names = defs.map((d) => d.name).join(', ') || '(none)';
        return `Error: unknown agent type "${o.agentType}". Valid agent types: ${names}`;
      }
      rec = this.createSubagent(defn, o);
    }
    rec.info.background = !!o.background;
    try { o.onStart?.(rec.info.id); } catch { /* caller bug */ }

    if (!o.background) {
      const p = this.executeSubagent(rec, o, o.signal ?? this.signal, progress);
      rec.done = p;
      return p;
    }

    // background: its own abort signal, so ending the parent's turn does not stop it
    rec.done = this.executeSubagent(rec, { ...o, onEvent: undefined }, new AbortController().signal);
    rec.done.then(
      () => { rec.unannounced = true; },
      (e) => {
        rec.info.status = 'failed';
        rec.info.endedAt = Date.now();
        rec.info.result = `Error: ${errMsg(e)}`;
        rec.unannounced = true;
      },
    );
    return (
      `Started ${rec.defn.name} subagent ${rec.info.id} in the background. ` +
      `You will be told when it finishes; read its report with TaskOutput (agent_id "${rec.info.id}"). ` +
      'Carry on with other work meanwhile.'
    );
  }

  private createSubagent(defn: AgentDef, o: SubagentRunOptions): SubagentRecord {
    const wanted = o.model ?? defn.model;
    const model = !wanted || wanted === 'inherit' ? this.model : resolveModel(wanted);
    const strip = (t: string) => t.replace(/\(.*$/, '').trim();
    const allowed = defn.tools && !defn.tools.includes('*') ? new Set(defn.tools.map(strip)) : undefined;
    const denied = new Set((defn.disallowedTools ?? []).map(strip));
    const tools = this.tools.filter(
      (t) => !SUBAGENT_EXCLUDED_TOOLS.has(t.name) && (!allowed || allowed.has(t.name)) && !denied.has(t.name),
    );
    const n = ++this.subagentCount;
    const id = `agent-${n}`;
    const childId = `${this.sessionId}-sub-${n}`;
    const date = new Date().toISOString().slice(0, 10);
    const systemPrompt =
      `${defn.systemPrompt.trim()}\n\n# Environment\n` +
      `- Working directory: ${this.cwd}\n- Platform: ${process.platform}\n- Date: ${date}\n\n` +
      (defn.readOnly ? 'You are read-only: tools that modify files or state are blocked.\n\n' : '') +
      'You are running as a subagent for another agent. Work autonomously; you cannot ask the user questions. ' +
      'When done, reply with a concise final report: that last message is all the caller will see.';

    const child = new Agent(
      {
        config: { ...this.opts.config, model, cwd: this.cwd },
        tools,
        permissions: subagentPermissions(this.opts.permissions),
        askPermission: this.opts.askPermission,
        hooks: this.opts.hooks,
        extensions: this.opts.extensions,
        systemPrompt,
        sessionId: childId,
        setPermissionMode: () => { /* subagents cannot change the permission mode */ },
      },
      { isSubagent: true, agentId: childId, agentType: defn.name, readOnly: !!defn.readOnly, retryBaseMs: this.internal.retryBaseMs },
    );
    child.effort = this.effort;
    const rec: SubagentRecord = {
      info: { id, agentType: defn.name, description: o.description, status: 'running', background: !!o.background, startedAt: Date.now() },
      defn,
      child,
      rolled: { usage: emptyUsage(), cost: 0 },
      unannounced: false,
    };
    this.subagents.set(id, rec);
    return rec;
  }

  private findSubagent(id: string): SubagentRecord | undefined {
    const key = String(id ?? '').trim();
    if (!key) return undefined;
    const exact = this.subagents.get(key);
    if (exact) return exact;
    const matches = [...this.subagents.values()].filter((r) => r.info.id.endsWith(`-${key}`) || r.info.id.startsWith(key));
    return matches.length === 1 ? matches[0] : undefined;
  }

  /** Run one prompt on a subagent and build its report. Spend is rolled into this agent as a delta. */
  private async executeSubagent(rec: SubagentRecord, o: SubagentRunOptions, signal: AbortSignal, progress?: (text: string) => void): Promise<string> {
    const { child, defn } = rec;
    rec.info.status = 'running';
    rec.info.startedAt = Date.now();
    rec.info.endedAt = undefined;
    rec.info.result = undefined;
    rec.unannounced = false;
    let toolUses = 0;
    let lastError = '';
    let interrupted = false;
    let stopReason: string | null = null;
    const started = Date.now();
    try {
      await child.run(
        o.prompt,
        (ev) => {
          try { o.onEvent?.(ev); } catch { /* caller bug must not break the child */ }
          if (ev.type === 'tool_start') {
            toolUses++;
            progress?.(ev.label);
          } else if (ev.type === 'retry') {
            progress?.(`retrying (${ev.attempt}): ${ev.error}`);
          } else if (ev.type === 'compact_start') {
            progress?.('compacting context');
          } else if (ev.type === 'notice' && ev.level === 'error') {
            lastError = ev.text;
          } else if (ev.type === 'turn_end') {
            interrupted = ev.interrupted;
            stopReason = ev.stopReason;
          }
        },
        signal,
      );
    } finally {
      // roll the child's new spend into the parent
      const delta: Usage = {
        input_tokens: child.totalUsage.input_tokens - rec.rolled.usage.input_tokens,
        output_tokens: child.totalUsage.output_tokens - rec.rolled.usage.output_tokens,
        cache_read_input_tokens: (child.totalUsage.cache_read_input_tokens ?? 0) - (rec.rolled.usage.cache_read_input_tokens ?? 0),
        cache_creation_input_tokens: (child.totalUsage.cache_creation_input_tokens ?? 0) - (rec.rolled.usage.cache_creation_input_tokens ?? 0),
      };
      addUsage(this.totalUsage, delta);
      for (const [m, u] of Object.entries(child.usageByModel)) {
        const before = rec.rolled.byModel?.[m] ?? emptyUsage();
        addUsage((this.usageByModel[m] ??= emptyUsage()), {
          input_tokens: u.input_tokens - before.input_tokens,
          output_tokens: u.output_tokens - before.output_tokens,
          cache_read_input_tokens: (u.cache_read_input_tokens ?? 0) - (before.cache_read_input_tokens ?? 0),
          cache_creation_input_tokens: (u.cache_creation_input_tokens ?? 0) - (before.cache_creation_input_tokens ?? 0),
        });
      }
      this.totalCostUsd += child.totalCostUsd - rec.rolled.cost;
      rec.rolled = {
        usage: { ...child.totalUsage },
        cost: child.totalCostUsd,
        byModel: Object.fromEntries(Object.entries(child.usageByModel).map(([m, u]) => [m, { ...u }])),
      };
    }

    const last = [...child.messages].reverse().find((m) => m.role === 'assistant');
    let text = textOf(last).trim();
    if (!text) text = lastError ? `Error: ${lastError}` : '(the subagent produced no final message)';
    if (interrupted) text = `${text}\n\n[Subagent interrupted by user]`;
    const tokens = child.totalUsage.input_tokens + child.totalUsage.output_tokens +
      (child.totalUsage.cache_read_input_tokens ?? 0) + (child.totalUsage.cache_creation_input_tokens ?? 0);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const report = `${text}\n\n[${defn.name} subagent: ${toolUses} tool use${toolUses === 1 ? '' : 's'} · ${tokens.toLocaleString('en-US')} tokens · ${secs}s]`;
    rec.info.status = interrupted ? 'interrupted' : stopReason === 'error' ? 'failed' : 'completed';
    rec.info.endedAt = Date.now();
    rec.info.result = report;
    return report;
  }

  private async subagentOutput(
    id: string,
    o: { block: boolean; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<SubagentInfo | undefined> {
    const rec = this.findSubagent(id);
    if (!rec) return undefined;
    if (o.block && rec.info.status === 'running' && rec.done) {
      const waits: Array<Promise<unknown>> = [rec.done.catch(() => undefined)];
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (o.timeoutMs && o.timeoutMs > 0) waits.push(new Promise((r) => { timer = setTimeout(r, o.timeoutMs); }));
      const sig = o.signal;
      let onAbort: (() => void) | undefined;
      if (sig) waits.push(new Promise((r) => { onAbort = () => r(undefined); if (sig.aborted) r(undefined); else sig.addEventListener('abort', onAbort, { once: true }); }));
      try {
        await Promise.race(waits);
      } finally {
        if (timer) clearTimeout(timer);
        if (sig && onAbort) sig.removeEventListener('abort', onAbort);
      }
    }
    if (rec.info.status !== 'running') rec.unannounced = false;
    return { ...rec.info };
  }

  /** Tell the model (in the message about to be sent) which background subagents have finished. */
  private announceBackgroundResults(): void {
    const done = [...this.subagents.values()].filter((r) => r.unannounced && r.info.status !== 'running');
    if (!done.length) return;
    const last = this.messages[this.messages.length - 1];
    if (last?.role !== 'user') return;
    for (const r of done) r.unannounced = false;
    const lines = done.map((r) => `- ${r.info.id} (${r.info.agentType}: ${r.info.description}) ${r.info.status}. Read its report with TaskOutput.`);
    const note: TextBlock = { type: 'text', text: `<background-agents>\nBackground subagents finished:\n${lines.join('\n')}\n</background-agents>` };
    this.messages[this.messages.length - 1] = { role: 'user', content: [...blocksOf(last), note] };
    this.persist();
  }

  // ───────────────────────────── history ─────────────────────────────

  private appendUser(content: string | ContentBlock[]): void {
    const last = this.messages[this.messages.length - 1];
    if (last?.role === 'user') {
      // consecutive user messages are merged so roles keep alternating
      const merged: ContentBlock[] = [...blocksOf(last), ...(typeof content === 'string' ? [{ type: 'text', text: content } as TextBlock] : content)];
      this.messages[this.messages.length - 1] = { role: 'user', content: merged };
      this.persist();
      return;
    }
    this.append({ role: 'user', content });
  }

  private append(m: Message): void {
    this.messages.push(m);
    this.persist();
  }

  private persist(): void {
    if (!this.opts.onPersist) return;
    try { this.opts.onPersist(this.messages); } catch { /* persistence must never break the loop */ }
  }

  private safeEmit(onEvent: (e: AgentEvent) => void): Emit {
    return (e: AgentEvent) => {
      try { onEvent(e); } catch { /* a UI error must not break the loop */ }
    };
  }
}
