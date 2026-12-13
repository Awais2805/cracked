# cracked: architecture and build contract

cracked is an original terminal coding agent (TypeScript + Ink) for the abliteration.ai API.
It is NOT a reskin or a copy of any other product. Write all code from scratch: do not copy code,
prompt text, ASCII art, or exact visual styling from other proprietary agent CLIs. Common UX
conventions for terminal agents (a prompt box, streaming output, tool-call rows, permission prompts,
slash commands) are fine. Do not use the words Claude or Anthropic anywhere in the source, the UI,
prompts, or env var names. The only exception is the wire header `anthropic-version`,
which the API requires; it is confined to src/api/client.ts.

## Facts about the provider (verified)
- Base URL `https://api.abliteration.ai`. Key file `~/.config/cracked/key`; the URL can be overridden by `API_URL=` in `~/.cracked/.cracked` (a shell-style file).
- Use `POST /v1/messages` with headers `x-api-key: <key>`, `anthropic-version: 2023-06-01` and `content-type: application/json`.
  Tool use, `tool_result` blocks and `stream: true` SSE all work, with the standard events: message_start, content_block_start/delta/stop
  with text_delta / thinking_delta / signature_delta / input_json_delta, message_delta, message_stop.
  The models emit `thinking` blocks unprompted. They must be kept, with their signature, when sent back in the history.
- `GET /v1/models` (Bearer auth) lists the models. The OpenAI-compatible endpoint is broken; don't use it.
- Models (alias → id, context): v1 → abliterated-model (262144), large → abliterated-model-large (1000000),
  v2 → abliterated-model-large-v2 (1000000, **default**, effort high), flash → abliterated-model-large-flash (1048576, effort medium, also the small/fast model).
  Pricing per token for abliterated-model: input 1e-6, output 3e-6, cache read 1e-7 (use as the default for all of them).
- NEVER print or log the API key.

## On-disk layout
- `~/.cracked/CRACKED.md`: the base system prompt (identity and rules). Always used verbatim as the first part of the system prompt.
- `~/.cracked/projects/<cwd-slug>/memory/MEMORY.md`: auto-memory index, loaded into the prompt. The slug is the cwd with `/` replaced by `-` (`/home/user` → `-home-user`).
- `~/.cracked/agent/`: this app's own state (`Config.stateDir`):
  `settings.json` (user settings), `CRACKED.md` (user memory), `sessions/<project-slug>/<id>.jsonl` (+ `<id>.lock` while open),
  `checkpoints/<id>/` (file snapshots for /rewind), `history.jsonl` (prompt history),
  `skills/<name>/SKILL.md`, `agents/*.md`, `commands/*.md`, `output-styles/*.md`, `plugins/<name>/`, `logs/`.
- Project level: `<repo>/.cracked/settings.json`, `<repo>/.cracked/settings.local.json`, `<repo>/.cracked/{skills,agents,commands}`,
  `<repo>/.mcp.json`, and the `CRACKED.md` project instruction files (`<dir>/CRACKED.md` and `<dir>/.cracked/CRACKED.md`, walking from the cwd up to /, plus `CRACKED.local.md`).
  Loading, `@path` imports (depth 5, cycle-safe), on-demand subdirectory memory and quick-add live in `src/prompt/memory.ts`;
  file-edit checkpoints in `src/session/checkpoints.ts` (main.ts wraps the Read and file-edit tools with both).
- Legacy plugins: `~/.cracked/plugins/cache/<marketplace>/<plugin>/<version>/` with `skills/`, `agents/`, `commands/`, `hooks/hooks.json`,
  `.mcp.json`, and a manifest at `.claude-plugin/plugin.json` or `plugin.json`. Enabled set: `enabledPlugins` in `~/.cracked/settings.json` (keys `name@marketplace`),
  merged with `enabledPlugins` in our own settings. Pick the highest version directory. `${CLAUDE_PLUGIN_ROOT}` and `${CRACKED_PLUGIN_ROOT}` in hook and MCP commands both expand to the plugin root
  (the first is only a legacy placeholder string inside third-party files; never name our own env vars like that).

## Module ownership and exports (agents edit ONLY their own dirs; `src/types.ts` is frozen except for added optional fields)

### A1 Core engine: `src/api/**`, `src/core/**`, `test/core/**`
- `src/api/models.ts`: `MODELS: ModelInfo[]`, `resolveModel(aliasOrId: string): string`, `modelInfo(id: string): ModelInfo`, `costUsd(model: string, u: Usage): number`, `EFFORT_BUDGET: Record<Effort, number>`
- `src/api/client.ts`: `streamMessage(req: ModelRequest, conn: {apiUrl: string; apiKey: string}): AsyncGenerator<StreamEvent, AssistantResult>`,
  `complete(req, conn): Promise<AssistantResult>`, `class ApiError extends Error { status?: number; retryable: boolean }`, `listModels(conn)`
- `src/core/agent.ts`: `class Agent implements AgentApi` with `constructor(opts: AgentOptions)`. It runs the tool loop and the permission pipeline
  (validate → PreToolUse hook → permissions.check → askPermission → call → PostToolUse hook), runs concurrency-safe tools in parallel, handles Esc abort
  (writes synthetic "interrupted" tool_results so the history stays valid), retries with backoff (429/5xx/network), auto-compacts at `autoCompactPct`,
  fires the Stop and UserPromptSubmit hooks, tracks usage and cost, and implements `ToolContext.runSubagent` (subagents = a fresh Agent with the AgentDef system prompt, a filtered tool set, no Task tool, and its own model).
- `src/core/hooks.ts`: `createHookRunner(getHooks: () => Partial<Record<HookEvent, HookMatcher[]>>, base: {sessionId: string; cwd: string; transcriptPath?: string}): HookRunner`.
  Each hook gets its JSON payload on stdin. Exit code 2 means block, with stderr as the reason. Exit 0 with JSON stdout `{decision:"block",reason}`, `{hookSpecificOutput:{permissionDecision, updatedInput, additionalContext}}`, `{systemMessage}` or `{continue:false, stopReason}` is honoured; `continue:false` sets `HookResult.stop` (end the turn), never `block` (which for Stop hooks means "keep going").
  Matchers are regexes over the tool name (`*` or an empty matcher means all).
- `src/core/compact.ts`: summarisation via `config.smallModel` and a structured summary prompt (our own wording).
- `src/core/tokens.ts`: a rough token estimator.

### A2 Tools, permissions and MCP: `src/tools/**`, `src/permissions/**`, `src/mcp/**`, `test/tools/**`
- `src/tools/index.ts`: `builtinTools(): Tool[]`, with:
  Bash (persistent cwd, timeout, `run_in_background`), BashOutput, KillShell, Read (line numbers, offset/limit, images → ImageBlock, .ipynb, PDF via pdftotext if present),
  Write, Edit (exact unique match, replace_all, needs a prior Read, mtime staleness check, returns a diff), MultiEdit, Glob, Grep (pure JS; the system `grep -rn` may be a fallback;
  do NOT shell out to `rg`, which is a shell function on this machine), LS, NotebookEdit, WebFetch (fetch, HTML→markdown via turndown, then optionally digested with the small model; if it does, use `complete` from src/api/client),
  WebSearch (DuckDuckGo HTML endpoint, no key), TodoWrite, Task (calls `ctx.runSubagent`; its description lists the AgentDefs from `ctx.extensions.agents`), Skill (loads a SKILL.md from `ctx.extensions.skills` and returns its body plus its base dir),
  ExitPlanMode (calls `ctx.setPermissionMode('default')` once the user approves the plan through the permission prompt).
- `src/permissions/index.ts`: `createPermissionManager(config: Config): PermissionManager`. Rule syntax: `Tool`, `Tool(content)`, `Bash(prefix:*)`, path globs for Read/Edit/Write via picomatch, `mcp__server` / `mcp__server__tool`.
  Modes: default (read-only tools are allowed, everything else asks), acceptEdits (file edits inside the cwd are auto-allowed), plan (only read-only tools; anything else is denied with a message telling the model to finish planning and call ExitPlanMode),
  bypassPermissions (everything is allowed; deny rules still apply). Deny beats ask beats allow. Persistent rules are written with `updateSettingsFile` from `src/config/settings.ts` (owned by A4).
- `src/mcp/index.ts`: `createMcpManager(config: Config, plugins: PluginDef[]): McpManager`, using `@modelcontextprotocol/sdk` stdio/http/sse clients. Tools are named `mcp__<server>__<tool>`. A failed server must never crash the app.

### A3 TUI: `src/ui/**`
- `src/ui/App.tsx`: `startInteractive(deps: AppDeps): Promise<void>`, which renders the Ink app and resolves on exit.
- See the UI spec in the A3 brief.

### A4 Platform: `src/cli.ts`, `src/main.ts`, `src/config/**`, `src/prompt/**`, `src/session/**`, `src/commands/**`, `src/extensions/**`, `scripts/**`, `bin/**`, `README.md`, `test/platform/**`
- `src/config/index.ts`: `loadConfig(opts: CliOptions): Promise<Config>`. `src/config/settings.ts`: `loadSettings(cwd, stateDir)`, `updateSettingsFile(scope: 'user'|'project'|'local', cwd: string, stateDir: string, mutate: (s: Settings) => void): void`.
- `src/prompt/system.ts`: `buildSystemPrompt(config: Config, ext: ExtensionRegistry, tools: Tool[]): Promise<string>`. It is made of CRACKED.md (verbatim) + an environment block (cwd, git repo?, branch and short status, platform, date, model) + project CRACKED.md files + memory + the output style + a skills list (name: description) + config.appendSystemPrompt.
- `src/session/store.ts`: `createSessionStore(stateDir: string): SessionStore`. `src/session/history.ts`: `createPromptHistory(stateDir: string)`.
- `src/extensions/index.ts`: `loadExtensions(config: Config): Promise<ExtensionRegistry>`, covering user, project and plugin skills, agents, commands and output styles, plus the builtin agents (general-purpose, Explore = read-only search, Plan = read-only architect)
  and builtin output styles (default, explanatory, learning). Frontmatter is parsed with the `yaml` package. Plugin hooks and mcpServers end up in PluginDef.
- `src/commands/index.ts`: `builtinCommands(): SlashCommand[]` and `allCommands(ext: ExtensionRegistry): SlashCommand[]`. The builtins: help, clear (alias reset/new), compact, model, effort, resume (alias continue), cost, status, config, permissions (alias allowed-tools),
  agents, skills, plugins, mcp, hooks, memory, init (writes a CRACKED.md for the repo via a model prompt), review, output-style, todos, context, export, doctor, version, exit (alias quit), add-dir, bug→none. Custom markdown commands return `{type:'prompt'}`.
- `src/main.ts`: wiring. It builds the config, extensions, tools (builtin + MCP), permissions, hooks (user/project settings + plugin hooks), the session store, the agent and the commands, and runs SessionStart and SessionEnd.
  The interactive path goes to `startInteractive`. The print mode (`-p`) streams text to stdout (`--output-format text|json|stream-json`), and its permission asker denies unless the mode is bypass or a rule allows.
- `src/cli.ts`: a hand-written argument parser: `[prompt]`, `-p/--print`, `-c/--continue`, `-r/--resume [id]`, `--model`, `--effort`, `--permission-mode`, `--dangerously-skip-permissions`,
  `--append-system-prompt[-file]`, `--system-prompt-file`, `--allowedTools`, `--disallowedTools`, `--add-dir`, `--output-format`, `--max-turns`, `--verbose`, `--debug`, `-v/--version`, `-h/--help`, `--mcp-config`,
  and subcommands `cracked mcp list|add|remove`, `cracked config get|set|list`, `cracked doctor`.
- `scripts/build.mjs`: esbuild bundles `src/cli.ts` → `dist/cracked.mjs` (platform node, format esm, a banner adding createRequire, external: none required except optional native modules). `bin/cracked` is a node shim.

## Conventions
- ESM TypeScript, strict. Import with explicit `.js` suffixes for local files (`import {x} from '../api/client.js'`); esbuild and tsx handle that.
- Everything an agent writes must pass `npx tsc --noEmit -p .` for its own files. Stubs of other agents' modules may not exist yet: code against the
  exported names above and the types in src/types.ts.
- Tests use vitest under `test/<area>/`.
