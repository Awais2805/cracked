/**
 * cracked — shared contracts. EVERY module codes against these types.
 * Do not change a signature here without telling the integrator (it breaks other modules).
 * Adding optional fields is fine.
 */

// ───────────────────────────── Messages (wire format: /v1/messages) ─────────────────────────────

export type Role = 'user' | 'assistant';

export interface TextBlock { type: 'text'; text: string }
export interface ThinkingBlock { type: 'thinking'; thinking: string; signature?: string }
export interface ImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string };
}
export interface ToolUseBlock { type: 'tool_use'; id: string; name: string; input: any }
export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string | Array<TextBlock | ImageBlock>;
  is_error?: boolean;
}
export type ContentBlock = TextBlock | ThinkingBlock | ImageBlock | ToolUseBlock | ToolResultBlock;

export interface Message {
  role: Role;
  content: string | ContentBlock[];
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, any>; // JSON schema, type: 'object'
}

// ───────────────────────────── API client (src/api) ─────────────────────────────

export interface ModelRequest {
  model: string;
  system: string;
  messages: Message[];
  tools?: ToolSchema[];
  maxTokens: number;
  effort?: Effort;            // client maps to a thinking budget
  temperature?: number;       // only sent when set
  signal?: AbortSignal;
}

/** Normalised streaming events produced by api/client.ts streamMessage(). */
export type StreamEvent =
  | { type: 'message_start'; id: string; model: string; usage: Usage }
  | { type: 'block_start'; index: number; block: ContentBlock }
  | { type: 'text_delta'; index: number; text: string }
  | { type: 'thinking_delta'; index: number; text: string }
  | { type: 'tool_input_delta'; index: number; partialJson: string }
  | { type: 'block_stop'; index: number; block: ContentBlock } // finalised; tool_use input parsed
  | { type: 'message_stop'; stopReason: string | null; usage: Usage };

export interface AssistantResult {
  message: Message;        // role 'assistant', content = finalised blocks
  stopReason: string | null;
  usage: Usage;
}

// ───────────────────────────── Configuration (src/config) ─────────────────────────────

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';

export interface HookCommand { type: 'command'; command: string; timeout?: number /* seconds */; /** extra env vars (plugin hooks get their plugin root) */ env?: Record<string, string> }
export interface HookMatcher { matcher?: string; hooks: HookCommand[] }
export type HookEvent =
  | 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop' | 'SubagentStop'
  | 'Notification' | 'SessionStart' | 'SessionEnd' | 'PreCompact';

export interface McpServerConfig {
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** Merged settings (user < project < local < CLI flags). All fields optional in files. */
export interface Settings {
  model?: string;              // alias (v1/large/v2/flash) or provider id
  smallModel?: string;         // used for compaction summaries, titles, web-fetch digest
  effort?: Effort;
  temperature?: number;
  maxOutputTokens?: number;
  autoCompact?: boolean;       // default true
  autoCompactPct?: number;     // % of context window at which to compact; default 80
  permissions?: {
    defaultMode?: PermissionMode;
    allow?: string[];          // rules like "Bash(git status:*)", "Edit", "Read(src/**)", "mcp__srv__tool"
    deny?: string[];
    ask?: string[];
    additionalDirectories?: string[];
    /** "disable": bypassPermissions mode can not be entered (flag, settings or Shift+Tab) */
    disableBypassPermissionsMode?: 'disable';
  };
  hooks?: Partial<Record<HookEvent, HookMatcher[]>>;
  mcpServers?: Record<string, McpServerConfig>;
  enabledPlugins?: Record<string, boolean>; // "name@marketplace" or "name" -> enabled
  statusLine?: { type: 'command'; command: string; padding?: number };
  outputStyle?: string;
  env?: Record<string, string>;
  theme?: 'dark' | 'light';
  showThinking?: boolean;
  verbose?: boolean;
  cleanupPeriodDays?: number;
  /** a shell command whose stdout is the API key (used when CRACKED_API_KEY is not set) */
  apiKeyHelper?: string;
  /** trailer text the model adds to git commits / pull request bodies it writes; "" = none */
  attribution?: { commit?: string; pr?: string };
  disableAllHooks?: boolean;
  /** project .mcp.json approvals; only read from user, local and managed settings */
  enableAllProjectMcpServers?: boolean;
  enabledMcpjsonServers?: string[];
  disabledMcpjsonServers?: string[];
  /** servers (from any source) that are configured but not started */
  disabledMcpServers?: string[];
  [k: string]: unknown;
}

export interface ModelInfo { id: string; alias?: string; label: string; contextWindow: number; defaultEffort: Effort }

export interface Config {
  appName: 'cracked';
  version: string;
  apiUrl: string;              // https://api.abliteration.ai
  apiKey: string;              // never log/print
  homeDir: string;             // ~/.cracked  (shared state: CRACKED.md, projects/<slug>/memory, legacy plugins)
  stateDir: string;            // ~/.cracked/agent (this app's own settings.json, sessions, history, plugins, skills, agents, commands)
  cwd: string;
  model: string;               // resolved provider id
  smallModel: string;          // resolved provider id
  effort: Effort;
  models: ModelInfo[];
  settings: Settings;          // merged
  permissionMode: PermissionMode;
  systemPromptFile: string;    // ~/.cracked/CRACKED.md
  appendSystemPrompt?: string;
  verbose: boolean;
  printMode: boolean;
  /** (A4, optional) git root or cwd: where project settings / .cracked dirs live */
  projectRoot?: string;
  /** (A4, optional) settings files that were found, lowest precedence first (for /status, /doctor) */
  settingsSources?: Array<{ scope: 'legacy' | 'user' | 'project' | 'local' | 'cli' | 'managed'; path: string; error?: string; warnings?: string[] }>;
  /** folder trust: when trusted is false, the project's risky settings (withheld) and .mcp.json were not loaded */
  trust?: { root: string; trusted: boolean; withheld: string[] };
}

// ───────────────────────────── Tools (src/tools) ─────────────────────────────

export interface PermissionRequest {
  toolName: string;
  input: any;
  title: string;            // e.g. "Bash command"
  summary: string;          // e.g. "git push origin main"
  detail?: string;          // e.g. unified diff for edits, full command text
  suggestedRule?: string;   // rule to persist on "always allow", e.g. "Bash(git push:*)"
}
export type PermissionDecision =
  | { behavior: 'allow'; remember?: 'session' | 'project' | 'user' }
  | { behavior: 'deny'; feedback?: string };

export interface TodoItem { content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm?: string }

export interface ToolDisplay {
  /** short result line shown under the tool call, e.g. "Read 120 lines" */
  summary?: string;
  /** optional longer body (collapsed by default in UI) */
  body?: string;
  /** unified diff for file edits (UI renders coloured) */
  diff?: string;
}

export interface ToolResult {
  content: string | Array<TextBlock | ImageBlock>;
  isError?: boolean;
  display?: ToolDisplay;
}

export interface ToolContext {
  config: Config;
  getCwd(): string;
  setCwd(dir: string): void;
  signal: AbortSignal;
  /** files read this session: abs path -> mtimeMs at read time (Edit/Write require a prior Read) */
  readFileState: Map<string, number>;
  todos: { get(): TodoItem[]; set(t: TodoItem[]): void };
  /** emit progress lines while a tool runs (e.g. bash output tail, subagent activity) */
  onProgress?(text: string): void;
  /** run a sub-agent (implemented by core; used by the Task tool) */
  runSubagent?(opts: SubagentRunOptions): Promise<string>;
  /** extensions registry (skills for the Skill tool) */
  extensions?: ExtensionRegistry;
  /** permission mode switch (ExitPlanMode tool) */
  setPermissionMode?(m: PermissionMode): void;
  /** whether this tool context belongs to a subagent */
  isSubagent?: boolean;
  agentId?: string;
  /** (optional) report of a subagent by id; waits for a running one when `block` is set (TaskOutput tool) */
  subagentOutput?(id: string, opts: { block: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<SubagentInfo | undefined>;
}

export interface Tool<I = any> {
  name: string;
  /** model-facing description */
  description: string;
  inputSchema: Record<string, any>;
  /** true if it never mutates anything (auto-allowed in default mode) */
  isReadOnly(input: I): boolean;
  /** concurrency-safe tools in one assistant turn may run in parallel */
  isConcurrencySafe?(input: I): boolean;
  /** UI label, e.g. Read(src/app.ts) or Bash(npm test) */
  renderCall(input: I): string;
  /** build the permission request shown to the user */
  permissionRequest?(input: I, ctx: ToolContext): Promise<PermissionRequest> | PermissionRequest;
  /** permission matching content for rules: Bash->command, Edit/Write/Read->path, WebFetch->"domain:host" */
  ruleContent?(input: I): string | undefined;
  /** optional validation before permission check; return error string to reject */
  validate?(input: I, ctx: ToolContext): Promise<string | undefined> | string | undefined;
  call(input: I, ctx: ToolContext): Promise<ToolResult>;
  /** hide from model unless enabled */
  isEnabled?(config: Config): boolean;
}

// ───────────────────────────── Permissions (src/permissions) ─────────────────────────────

export interface PermissionManager {
  mode: PermissionMode;
  setMode(m: PermissionMode): void;
  /** decide without asking */
  check(tool: Tool, input: any, ctx: ToolContext): 'allow' | 'deny' | 'ask';
  /** add a rule (persist to settings file when scope != session) */
  addRule(kind: 'allow' | 'deny', rule: string, scope: 'session' | 'project' | 'user'): void;
  rules(): { allow: string[]; deny: string[]; ask: string[] };
}

/** UI supplies this; core calls it when check() === 'ask'. */
export type AskPermissionFn = (req: PermissionRequest) => Promise<PermissionDecision>;

// ───────────────────────────── Hooks (src/core/hooks.ts) ─────────────────────────────

export interface HookResult {
  /** block the action; reason fed back to model (PreToolUse/UserPromptSubmit/Stop) */
  block?: boolean;
  reason?: string;
  /** extra context appended (UserPromptSubmit/SessionStart/PostToolUse) */
  additionalContext?: string;
  /** PreToolUse may force a decision */
  permissionDecision?: 'allow' | 'deny' | 'ask';
  /** non-blocking hook failures (non-zero exit other than 2, timeouts), for display */
  errors?: string[];
  /** {"continue": false}: stop the agent after this point (wins over block, e.g. for Stop hooks) */
  stop?: boolean;
  /** shown to the user when stop is set */
  stopReason?: string;
  /** {"systemMessage": "..."}: a notice shown to the user (not to the model) */
  systemMessage?: string;
  /** PreToolUse hookSpecificOutput.updatedInput: replaces the tool input before it runs */
  updatedInput?: Record<string, unknown>;
}
export interface HookRunner {
  run(event: HookEvent, payload: Record<string, any>, matchTarget?: string): Promise<HookResult>;
}

// ───────────────────────────── Extensions: skills, agents, commands, plugins (src/extensions) ─────

export interface SkillDef {
  name: string;               // plugin skills namespaced "plugin:skill"
  description: string;
  path: string;               // abs path to SKILL.md
  dir: string;
  source: 'user' | 'project' | 'plugin' | 'builtin';
  plugin?: string;
  allowedTools?: string[];
  /** lazy: full markdown body (frontmatter stripped) */
  load(): Promise<string>;
}

export interface AgentDef {
  name: string;               // "general-purpose", "Explore", "plugin:agent"
  description: string;        // when to use (shown to model in Task tool description)
  tools?: string[];           // undefined = all tools except Task
  model?: string;             // alias or 'inherit'
  systemPrompt: string;
  source: 'builtin' | 'user' | 'project' | 'plugin';
  plugin?: string;
  /** (optional) tools removed from the agent's set, applied after `tools` */
  disallowedTools?: string[];
  /** (optional) the agent may only run read-only tool calls, enforced by core whatever the permission mode */
  readOnly?: boolean;
  /** (optional) display colour from the agent file's frontmatter */
  color?: string;
  /** (optional) absolute path of the agent's markdown file */
  path?: string;
}

export interface CommandDef {
  name: string;               // custom markdown command "/name" or "plugin:name"
  description: string;
  argumentHint?: string;
  allowedTools?: string[];
  model?: string;
  path: string;
  source: 'user' | 'project' | 'plugin';
  plugin?: string;
  /** expand $ARGUMENTS / $1.. / !`cmd` / @file into the prompt text */
  render(args: string, cwd: string): Promise<string>;
}

export interface PluginDef {
  name: string;
  marketplace?: string;
  version?: string;
  root: string;
  description?: string;
  enabled: boolean;
  hooks?: Partial<Record<HookEvent, HookMatcher[]>>;
  mcpServers?: Record<string, McpServerConfig>;
}

export interface OutputStyleDef { name: string; description: string; prompt: string; source: string }

export interface ExtensionRegistry {
  skills: SkillDef[];
  agents: AgentDef[];
  commands: CommandDef[];
  plugins: PluginDef[];
  outputStyles: OutputStyleDef[];
  /** (A4, optional) non-fatal load problems (broken frontmatter, bad JSON, ...) */
  warnings?: string[];
  reload(): Promise<void>;
}

export interface SubagentRunOptions {
  agentType: string;          // AgentDef.name
  description: string;        // 3-5 word label
  prompt: string;
  model?: string;
  signal: AbortSignal;
  onEvent?: (e: AgentEvent) => void;
  /** (optional) start the subagent and return its id at once; fetch the report later with subagentOutput */
  background?: boolean;
  /** (optional) id of an earlier subagent to continue with its own history; `prompt` is the next message */
  resume?: string;
  /** (optional) told the subagent's id as soon as it is known */
  onStart?: (id: string) => void;
}

/** (optional) state of a subagent started in this session. */
export interface SubagentInfo {
  id: string;
  agentType: string;
  description: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  background: boolean;
  startedAt: number;
  endedAt?: number;
  /** final report of the last run, once it has finished */
  result?: string;
  /** (optional) finished in the background and the parent model has not been told yet */
  unannounced?: boolean;
}

// ───────────────────────────── Agent loop (src/core) ─────────────────────────────

export type AgentEvent =
  | { type: 'turn_start' }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'assistant_message'; message: Message }           // finalised assistant message
  | { type: 'tool_start'; id: string; name: string; input: any; label: string }
  | { type: 'tool_progress'; id: string; text: string }
  | { type: 'tool_end'; id: string; name: string; result: ToolResult; durationMs: number }
  | { type: 'usage'; usage: Usage; contextTokens: number; contextWindow: number; costUsd: number }
  | { type: 'compact_start'; auto: boolean }
  | { type: 'compact_end'; summary: string; tokensBefore: number; tokensAfter: number }
  | { type: 'retry'; attempt: number; delayMs: number; error: string }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string }
  | { type: 'hook'; event: HookEvent; text: string; blocked?: boolean }
  | { type: 'turn_end'; stopReason: string | null; interrupted: boolean };

export interface AgentOptions {
  config: Config;
  tools: Tool[];
  permissions: PermissionManager;
  askPermission: AskPermissionFn;
  hooks: HookRunner;
  extensions: ExtensionRegistry;
  systemPrompt: string;
  messages?: Message[];        // resumed history
  /** the todo list saved with a resumed session; when absent it is rebuilt from the last TodoWrite in `messages` */
  todos?: TodoItem[];
  sessionId: string;
  onPersist?(messages: Message[]): void; // called after each message is appended
  setPermissionMode?(m: PermissionMode): void;
  /** (A4, optional) stop the tool loop after this many model turns (print mode --max-turns) */
  maxTurns?: number;
}

/** Implemented in src/core/agent.ts as `export class Agent implements AgentApi` */
export interface AgentApi {
  readonly sessionId: string;
  messages: Message[];
  model: string;
  effort: Effort;
  todos: TodoItem[];
  totalCostUsd: number;
  totalUsage: Usage;
  contextTokens: number;       // last known prompt size
  contextWindow: number;
  /** run one user turn to completion (tool loop). Resolves at turn_end. */
  run(input: string | ContentBlock[], onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<void>;
  /** summarise history and replace it */
  compact(onEvent: (e: AgentEvent) => void, instructions?: string, signal?: AbortSignal): Promise<void>;
  clear(): void;
  setModel(modelOrAlias: string): void;
  setEffort(e: Effort): void;
  setSystemPrompt(p: string): void;
  /** replace the tool list (e.g. after MCP servers connect) */
  setTools(tools: Tool[]): void;
  /** (optional) subagents started in this session, oldest first */
  listSubagents?(): SubagentInfo[];
  /** (optional) usage per model id, so costs can be priced at each model's own rates */
  usageByModel?: Record<string, Usage>;
}

// ───────────────────────────── Sessions (src/session) ─────────────────────────────

export interface SessionMeta {
  id: string;
  cwd: string;
  title: string;               // first user prompt, trimmed
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  model: string;
  path: string;
  /** (optional) the todo list when the session was last saved */
  todos?: TodoItem[];
  /** (optional) the session this one was forked from */
  forkedFrom?: string;
  /** (optional) true once the user named the session; automatic titles never replace it */
  customTitle?: boolean;
}

export interface SessionStore {
  create(cwd: string): string;                       // returns new session id
  save(id: string, messages: Message[], meta?: Partial<SessionMeta>): void; // persist full list (atomic)
  load(id: string): Message[];
  list(cwd?: string): SessionMeta[];                  // newest first
  latest(cwd: string): SessionMeta | undefined;
}

// ───────────────────────────── Slash commands (src/commands) ─────────────────────────────

export type CommandResult =
  | { type: 'text'; text: string }                    // show to user (not sent to model)
  | { type: 'prompt'; text: string; label?: string }  // submit to the model as a user turn
  | { type: 'clear' }
  | { type: 'exit' }
  | { type: 'picker'; picker: 'model' | 'resume' | 'effort' | 'permissions' | 'agents' | 'mcp' | 'config' | 'help' | 'skills' | 'plugins' | 'hooks' | 'rewind' | 'subagents' }
  | { type: 'none' };

export interface CommandContext {
  agent: AgentApi;
  config: Config;
  permissions: PermissionManager;
  extensions: ExtensionRegistry;
  sessions: SessionStore;
  mcp?: McpManager;
  commands: SlashCommand[];
  /** UI hooks */
  setPermissionMode(m: PermissionMode): void;
  resumeSession(id: string): void;
  reloadSystemPrompt(): Promise<void>;
  /** (optional, interactive only) put text in the prompt input, e.g. the prompt a rewind removed */
  setInput?(text: string): void;
  signal: AbortSignal;
  onEvent(e: AgentEvent): void; // for commands that run the model (e.g. /compact)
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  description: string;
  argumentHint?: string;
  hidden?: boolean;
  run(args: string, ctx: CommandContext): Promise<CommandResult>;
}

// ───────────────────────────── MCP (src/mcp) ─────────────────────────────

export interface McpServerStatus { name: string; status: 'connecting' | 'connected' | 'failed' | 'disabled'; error?: string; toolCount: number; source: string }
export interface McpManager {
  start(): Promise<void>;          // connect all configured servers (settings + project .mcp.json + plugins)
  tools(): Tool[];                 // adapted tools named mcp__<server>__<tool>
  status(): McpServerStatus[];
  reconnect(name: string): Promise<void>;
  close(): Promise<void>;
}

// ───────────────────────────── Interactive UI wiring (src/ui, built by src/main.ts) ─────────────────────────────

export interface AppDeps {
  config: Config;
  agent: AgentApi;
  permissions: PermissionManager;
  extensions: ExtensionRegistry;
  sessions: SessionStore;
  mcp: McpManager;
  commands: SlashCommand[];             // builtin + custom markdown + plugin commands
  hooks: HookRunner;
  /** UI registers its permission dialog here; the agent's askPermission forwards to it */
  setPermissionAsker(fn: AskPermissionFn): void;
  /** replace the live agent (resume / clear-with-new-session); returns the new one */
  switchSession(id: string | null): AgentApi;
  reloadSystemPrompt(): Promise<void>;
  /** prompt history for up-arrow, newest last */
  history: { load(): string[]; append(entry: string): void };
  initialPrompt?: string;
}
