# cracked

A terminal coding agent for the [abliteration.ai](https://abliteration.ai) API. It reads and edits
your code, runs commands, searches the web, delegates to subagents, and keeps going until the task is
done, asking before anything risky.

## Install

Requirements: Node.js 20 or newer to run cracked, git (recommended). Building from source and
running the tests need Node.js 22.12 or newer.

cracked ships as one bundled file (`dist/cracked.mjs`) with no runtime dependencies. To install it
as a global command from a checkout:

```sh
npm ci                     # build tools only; nothing here is needed at runtime
npm pack                   # builds dist/cracked.mjs and writes cracked-<version>.tgz
npm install -g ./cracked-*.tgz
```

`npm install -g` here works offline. Use `--prefix <dir>` to install somewhere other than npm's
global prefix (the command then lands in `<dir>/bin`).

To run straight from the checkout instead, build once and link the launcher onto your PATH (it
follows symlinks to find `dist/`):

```sh
npm ci && npm run build    # bundles src/ into dist/cracked.mjs
ln -s "$PWD/bin/cracked" ~/.local/bin/cracked   # or anywhere on your PATH
```

Put your API key in `~/.config/cracked/key` (one line, readable only by you):

```sh
mkdir -p ~/.config/cracked
printf '%s' 'YOUR_KEY' > ~/.config/cracked/key && chmod 600 ~/.config/cracked/key
```

`CRACKED_API_KEY` in the environment takes precedence over the file. Check the setup with
`cracked doctor`.

For development, `npm run dev -- [args]` runs the TypeScript sources directly, `npm test` runs the
test suite (the end-to-end tests in `test/e2e` run `dist/` and are skipped until you build) and
`npm run typecheck` runs the type checker. `npm run smoke` packs the package, installs it into a
temporary prefix and runs the installed command against a local mock API
(`node scripts/mock-api.mjs [port]` starts that mock on its own; its key is `test-key`).

## Usage

```sh
cracked                          # interactive session in the current directory
cracked "add a --json flag"      # interactive, starting with a prompt
cracked -c                       # continue the latest conversation here
cracked -r                       # pick an earlier conversation to resume
cracked -r 3f2a9c1e              # resume by id (a unique prefix is enough)
cracked -c --fork-session        # continue in a new session copied from the latest one

cracked -p "summarise README.md"                    # print the answer and exit
git diff | cracked -p "write a commit message"      # stdin is prepended to the prompt
cracked -p --output-format json "..."               # one JSON result object
cracked -p --output-format stream-json "..."        # one JSON event per line
cracked -p "/review main"                           # slash commands work in print mode too
```

### Options

| Option | Meaning |
| --- | --- |
| `-p, --print` | Run one prompt non-interactively and print the answer. Piped stdin implies this. |
| `--output-format text\|json\|stream-json` | Print-mode output. `json` prints `{type:"result", result, session_id, usage, cost_usd, is_error, ...}`. |
| `-c, --continue` | Continue the most recent conversation in this directory. |
| `-r, --resume [id]` | Resume a conversation by id, or choose from a list. |
| `--fork-session` | With `-c` or `-r`: continue in a new session that starts as a copy; the original is left as it was. |
| `-m, --model <alias\|id>` | `v1`, `large`, `v2` (default), `flash`, or a provider model id. |
| `--effort <level>` | Reasoning effort: `low`, `medium`, `high`, `xhigh`, `max`. |
| `--permission-mode <mode>` | `default`, `acceptEdits`, `plan`, `bypassPermissions`. |
| `--dangerously-skip-permissions` | Same as `--permission-mode bypassPermissions`. Deny rules still apply. Refused when `permissions.disableBypassPermissionsMode` is `"disable"`. |
| `--allowedTools <rules>` | Extra allow rules for this run, e.g. `"Read,Bash(git diff:*)"`. |
| `--disallowedTools <rules>` | Deny rules for this run. A bare tool name (`WebFetch`, `mcp__server`) also hides the tool. |
| `--add-dir <path>` | Another directory the tools may work in (repeatable). |
| `--system-prompt-file <file>` | Use this file instead of `~/.cracked/CRACKED.md` as the base prompt. |
| `--append-system-prompt <text>` / `--append-system-prompt-file <file>` | Add text at the end of the system prompt. |
| `--mcp-config <file>` | Load MCP servers from a JSON file (`{"mcpServers": {...}}`), repeatable. |
| `--max-turns <n>` | Stop the tool loop after `n` model turns. |
| `--verbose`, `--debug` | More output on stderr. |
| `-v, --version`, `-h, --help` | Version, help. |

### Management commands

```sh
cracked mcp serve                                    # run cracked ITSELF as an MCP server over stdio
cracked mcp list                                     # every server, with the source and .mcp.json approval state
cracked mcp add <name> <command> [args...]           # stdio server; use -- before args that start with -
cracked mcp add -t http <name> https://host/mcp -H "Authorization: Bearer ..."
cracked mcp add -e API_TOKEN=... <name> -- npx -y some-mcp-server
cracked mcp add -s project <name> <command>          # into <project>/.mcp.json, shared with the team
cracked mcp add-json <name> '{"command":"node","args":["server.js"]}'
cracked mcp get <name>
cracked mcp remove <name> [-s user|project|local]
cracked mcp approve <name...> | --all                # allow servers from the project's .mcp.json
cracked mcp reject <name...> | --all
cracked mcp reset-project-choices                    # forget those decisions; you are asked again
cracked config list | get <key> | set <key> <value> | unset <key>   # --scope user|project|local (default user)
cracked config add <key> <value...>                  # append to a list, e.g. permissions.allow
cracked config remove <key> <value...>               # remove from a list
cracked trust [path] | --revoke [path] | --list      # folder trust (see below)
cracked doctor
```

`cracked mcp` scopes: `local` (the default) writes `.cracked/settings.local.json`, `project` writes
`<project>/.mcp.json`, `user` writes your user settings. Config keys may be dotted
(`permissions.defaultMode`). Values are parsed as JSON when they parse (`true`, `70`, `["a","b"]`),
otherwise taken as strings. `config set` refuses a value of the wrong type for a known key.

`cracked doctor` checks the API key (file, `CRACKED_API_KEY` or `apiKeyHelper`), that the API answers,
Node.js, git, every settings file, folder trust and pending `.mcp.json` approvals, hooks, the base
prompt, extensions and each MCP server.

## Key bindings

| Keys | Action |
| --- | --- |
| `Enter` | Send (while the agent is working, the message is queued) |
| `Ctrl+J` or `\` then `Enter` | New line |
| `←` | On an empty prompt: open the chat list to switch to another conversation (same as `/resume`) |
| `Esc` | Interrupt the running turn; `Esc Esc` clears the input, or on an empty input opens the rewind picker |
| `Shift+Tab` | Cycle the permission mode (default, accept edits, plan, bypass) |
| `Ctrl+O` | Toggle verbose tool output |
| `Ctrl+T` | Show or hide the todo list |
| `Ctrl+L` | Redraw the screen |
| `Ctrl+C` | Clear the input; twice to exit |
| `Up` / `Down` | Prompt history (per project) |
| `Ctrl+W` / `Ctrl+U` | Delete word / line |
| `/` | Slash commands (with completion) |
| `@` | Mention a file (its path is completed) |
| `!` | Bash mode: run a shell command directly |
| `#` | Add a note to memory (then pick project, local, user or auto) |
| `?` | Show or hide the shortcuts panel (on an empty input) |

## Slash commands

| Command | What it does |
| --- | --- |
| `/help` | Commands and key bindings |
| `/clear` (`/reset`, `/new`) | Start a fresh conversation; the old one stays resumable |
| `/compact [instructions]` | Summarise the conversation to free context |
| `/model [alias]`, `/effort [level]` | Switch model or effort (no argument opens a picker) |
| `/resume [id]` (`/continue`) | Resume an earlier conversation |
| `/rename <title>` | Name the current conversation (the name is shown when resuming) |
| `/fork [title]` (`/branch`) | Copy the conversation into a new session and continue there |
| `/rewind [n] [both\|code\|conversation]` (`/checkpoint`) | List the prompts, or go back to prompt `n`: restore files changed since, drop the conversation from there, or both |
| `/cost` | Token usage and cost for the session |
| `/context` | How the context window is used (system prompt, tools, messages) |
| `/status` | Version, model, API host, permission mode, settings files, MCP, extension counts |
| `/config [get\|set\|unset ...]` | Show the merged settings (secrets redacted) or change user settings |
| `/permissions` (`/allowed-tools`) | View and edit permission rules |
| `/agents [list\|create ...]` | Browse agent types; `list` also shows this session's subagents; `create` writes a new agent file (see Subagents) |
| `/subagents [list]` | Open this session's subagents (running, finished, background) with their status and reports; `list` prints them as text |
| `/skills`, `/plugins`, `/hooks` | Browse extensions; `/plugins` toggles plugins |
| `/mcp [reconnect <name>]` | MCP server status, reconnect a server |
| `/memory [edit\|add] [project\|local\|user\|auto] [note]` | List the memory files in use; `edit` opens one in `$EDITOR` (default `auto`), `add` appends a note (default `project`) |
| `/init` | Analyse the repository and write or update `CRACKED.md` at the project root |
| `/review [pr\|branch]` | Code review of pending changes, a branch diff, or a pull request (via `gh`) |
| `/security-review` | Security review of the pending changes |
| `/output-style [name]` | Choose an output style (saved in user settings) |
| `/todos` | The current todo list (restored when a conversation is resumed) |
| `/export [file]` | Save the conversation as markdown |
| `/add-dir <path>` | Let the tools work in another directory for this session |
| `/bashes [kill <id>]` | Background shells started by the agent |
| `/doctor`, `/version`, `/exit` (`/quit`) | Diagnostics, version, quit |

Custom commands (below) appear in the same list.

## Configuration

### Files

| Path | Purpose |
| --- | --- |
| `~/.config/cracked/key` | API key (or `CRACKED_API_KEY`, or the `apiKeyHelper` setting) |
| `~/.cracked/.cracked` | Provider file; `API_URL=` overrides the API base URL (or set `CRACKED_API_URL`) |
| `~/.cracked/CRACKED.md` | Base system prompt, used verbatim as the first part of every system prompt |
| `~/.cracked/settings.json` | Shared legacy settings; only `model`, `env`, `hooks`, `statusLine`, `enabledPlugins`, `permissions` are read |
| `~/.cracked/agent/settings.json` | User settings |
| `<project>/.cracked/settings.json` | Project settings (commit these) |
| `<project>/.cracked/settings.local.json` | Personal project settings (keep out of git; your `.mcp.json` approvals are saved here) |
| `<project>/.mcp.json` | Project MCP servers (need approval, see below) |
| `/etc/cracked/managed-settings.json` | Managed settings set by an administrator (macOS: `/Library/Application Support/cracked/`, Windows: `%ProgramData%\cracked\`; or `CRACKED_MANAGED_SETTINGS`) |
| `~/.cracked/agent/trusted-folders.json` | Folders you have trusted |
| `~/.cracked/agent/CRACKED.md` | User memory: your instructions for every project |
| `CRACKED.md`, `.cracked/CRACKED.md`, `CRACKED.local.md` | Project memory, read from every directory between `/` and the cwd; in subdirectories of the cwd, read when a file there is read |
| `~/.cracked/projects/<slug>/memory/MEMORY.md` | Auto memory for a directory (`<slug>` is the path with `/` replaced by `-`) |
| `~/.cracked/agent/sessions/<slug>/<id>.jsonl` | Saved conversations (metadata line with title and todo list, then the messages) |
| `~/.cracked/agent/sessions/<slug>/<id>.lock` | Marks a conversation as open in a running cracked process |
| `~/.cracked/agent/checkpoints/<id>/` | File contents saved before each edit, for `/rewind` |
| `~/.cracked/agent/history.jsonl` | Prompt history |

`<project>` is the git root containing the cwd, or the cwd itself outside git. When cracked creates
`.cracked/settings.local.json` in a git repository it adds it to the repository's `.git/info/exclude`
(unless git already ignores it), so it stays out of commits without changing any tracked file.

In short, `~/.cracked/` holds the provider file, the base prompt, auto memory and legacy plugins, and
`~/.cracked/agent/` holds everything of your own: settings, user memory, skills, agents, commands,
output styles, plugins, conversations, checkpoints and history. A project's `.cracked/` holds the
project's settings, skills, agents, commands and optionally its `CRACKED.md`. cracked creates its
state directories readable only by you (`0700`) and conversation, checkpoint, history and lock files
as `0600`.

### Precedence

Settings are merged from lowest to highest precedence:

1. legacy `~/.cracked/settings.json`
2. user `~/.cracked/agent/settings.json`
3. project `.cracked/settings.json`
4. local `.cracked/settings.local.json`
5. command line flags (`--add-dir`, `--mcp-config`)
6. managed settings (nothing can override these)

Objects merge key by key and a later scalar replaces an earlier one. Permission lists (`allow`, `ask`,
`deny`, `additionalDirectories`) are concatenated with duplicates dropped, so a lower layer can never
remove a deny rule. Hooks are concatenated per event. `--model`, `--effort` and `--permission-mode`
override the corresponding settings for the run. A file that does not parse is ignored as a whole (with a
warning); a value of the wrong type is dropped and the rest of the file still applies.

### Folder trust

A project's own files arrive with the repository, so they could run commands on your machine just by
being opened. These settings from `.cracked/settings.json` and `.cracked/settings.local.json` apply
only after you trust the folder: `hooks`, `mcpServers`, `statusLine`, `apiKeyHelper`, `env`, and any
permission rule that **widens** access — `permissions.allow`, `permissions.additionalDirectories`, and
`permissions.defaultMode: "bypassPermissions"`. The project's `.mcp.json` also needs trust. Rules that
only **tighten** (`permissions.deny`, `permissions.ask`) and everything else (model, output style, ...)
apply straight away — so a cloned repo can make cracked more cautious, never less, until you trust it.

When an interactive session starts in an untrusted folder that has such settings, cracked lists them
and asks `Trust this folder? [y/N]` before the UI opens. Trusting a folder also trusts every folder
below it, and is remembered in `~/.cracked/agent/trusted-folders.json`. In print mode, or without a
terminal, nothing is asked: the settings are left out with a warning. Use `cracked trust` to trust the
current project, `cracked trust --revoke` to undo it and `cracked trust --list` to see the list.

### Settings keys

| Key | Type | Meaning |
| --- | --- | --- |
| `model` | string | Default model alias or id (`v2`) |
| `smallModel` | string | Model for summaries and web page digests (`flash`) |
| `effort` | string | Default reasoning effort (the model's own default otherwise) |
| `temperature` | number | Sampling temperature (unset by default) |
| `maxOutputTokens` | number | Output token limit per request |
| `maxTurns` | number | Stop the tool loop after this many model turns |
| `autoCompact` | boolean | Compact automatically when the context fills (default `true`) |
| `autoCompactPct` | number | Context percentage that triggers auto-compaction (default `80`) |
| `permissions.defaultMode` | string | `default`, `acceptEdits`, `plan` or `bypassPermissions` |
| `permissions.allow` / `ask` / `deny` | string[] | Permission rules (see below) |
| `permissions.additionalDirectories` | string[] | Extra working directories |
| `permissions.disableBypassPermissionsMode` | `"disable"` | Never enter `bypassPermissions` (refuses the flag, the setting and `Shift+Tab`) |
| `hooks` | object | Hook commands per event (see below) |
| `disableAllHooks` | boolean | Run no hooks at all |
| `mcpServers` | object | MCP servers by name |
| `disabledMcpServers` | string[] | Configured servers (from any source) that are not started |
| `enableAllProjectMcpServers` | boolean | Approve every server in the project's `.mcp.json` |
| `enabledMcpjsonServers` / `disabledMcpjsonServers` | string[] | Approve / reject named `.mcp.json` servers |
| `enabledPlugins` | object | `"name@marketplace": true` or `"name": false` |
| `statusLine` | object | `{"type":"command","command":"..."}`; the command gets session JSON on stdin (model, cwd, permission mode, cost, context use) and its first non-empty line is shown in the footer, refreshed every few seconds |
| `outputStyle` | string | `default`, `explanatory`, `learning`, or a custom style |
| `env` | object | Environment variables set at startup (also seen by tools and hooks) |
| `apiKeyHelper` | string | Shell command that prints the API key; run once at startup (10 s limit) when `CRACKED_API_KEY` is not set, before the key file is tried |
| `attribution` | object | `{"commit": "...", "pr": "..."}`: a line the model ends its git commit messages / pull request descriptions with. Unset or `""` (the default) adds nothing |
| `theme` | string | `dark` or `light` |
| `showThinking` | boolean | Show the model's thinking |
| `verbose` | boolean | Verbose tool output |
| `cleanupPeriodDays` | number | Delete saved conversations older than this (default `30`) |

The three `.mcp.json` approval keys are only read from user, local and managed settings; a project
file cannot approve its own servers.

Not supported, and reported as such when present: `includeCoAuthoredBy` (cracked adds no attribution
of its own; use `attribution`), `forceLoginMethod` (there is no account login, only an API key),
`awsAuthRefresh` and `awsCredentialExport` (cracked only talks to its own provider), `otelHeadersHelper`
(there is no telemetry). An `apiKeyHelper` is not re-run during a session.

### Environment variables

| Variable | Meaning |
| --- | --- |
| `CRACKED_API_KEY` | API key; wins over `apiKeyHelper` and the key file |
| `CRACKED_API_URL` | API base URL; wins over `API_URL=` in `~/.cracked/.cracked` |
| `CRACKED_HOME` | Moves `~/.cracked` |
| `CRACKED_STATE_DIR` | Moves `~/.cracked/agent` (user settings, sessions, history, trust list) |
| `CRACKED_MANAGED_SETTINGS` | Path of the managed settings file |
| `CRACKED_DEBUG` | Print stack traces on fatal errors (`--debug` sets it) |
| `CRACKED_KEYLOG` | Debugging aid: append raw terminal input and the parsed keys to this file |
| `CRACKED_PROJECT_DIR` | Set by cracked for hook commands: the session's working directory |
| `CRACKED_AGENT` | Set to `1` in commands the agent runs, so scripts can tell |
| `${CRACKED_PLUGIN_ROOT}` | Placeholder expanded to the plugin directory in plugin hook and MCP server commands |

### Permission rules

`Tool` matches every use of a tool; `Tool(content)` matches specific uses: `Bash(npm test)` an exact
command, `Bash(git diff:*)` a command prefix, `Read(src/**)` / `Edit(*.md)` path globs,
`WebFetch(domain:example.com)` a host, `mcp__server` or `mcp__server__tool` MCP tools. Deny beats ask,
which beats allow. In the `default` mode read-only tools run without asking inside the project (see below); `acceptEdits` also allows
file edits inside the working directories; `plan` allows only read-only tools until you approve a plan;
`bypassPermissions` allows everything that is not denied.

### Security and prompt injection

cracked reads files, web pages and command output that other people wrote, and the model is
abliterated, so it won't refuse an instruction just because it looks malicious. The permission layer is
therefore the real boundary, and it assumes any content may be hostile:

- **Credentials always ask.** Reading `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/cracked/key`, `.netrc`,
  `.env*`, `*.pem`, `*.key` and similar needs your approval every time, whether through Read, Grep or a
  shell command. This includes `cd`, globs (`.e*`), redirects (`< .env`) and `$HOME`, and applies even
  when an allow rule covers the tool. Only a deny rule or `bypassPermissions` changes that.
- **Reads outside the project ask.** Read, Grep, Glob, LS and read-only shell commands run without asking
  only inside the working directory and `additionalDirectories`, or under a path-specific allow rule
  such as `Read(//etc/**)`.
- **Network fetches ask.** WebFetch needs approval for each domain (`WebFetch(domain:docs.example.com)`),
  so injected text can't leak data by putting it in a URL.
- **Tool output is data, not instructions.** The system prompt tells the model that only you give
  instructions. Web and MCP results are wrapped in `<untrusted-content>`. Output that looks like an
  injection attempt (fake system turns, "ignore previous instructions", requests to read keys or send
  them to a URL) gets a security notice in front, so the agent reports it to you instead of acting on it.

Don't use `--dangerously-skip-permissions` on code or sites you don't trust.

### Hooks

Hooks are shell commands (`sh -c`, in the session's working directory) run at points in the agent loop.

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash|Write", "hooks": [{ "type": "command", "command": "~/bin/check.sh", "timeout": 10 }] }
    ],
    "SessionStart": [{ "matcher": "startup", "hooks": [{ "type": "command", "command": "cat ~/notes/today.md" }] }]
  }
}
```

`matcher` is a regular expression matched against the whole target (empty or `*` matches everything);
`timeout` is in seconds (default 60). Matching hooks run in parallel and identical commands run once.
Every hook gets a JSON object on stdin with `session_id`, `transcript_path`, `cwd`, `hook_event_name`
and the event's fields:

| Event | When | Matcher target | Extra input fields | What it can do |
| --- | --- | --- | --- | --- |
| `PreToolUse` | before a tool runs | tool name | `tool_name`, `tool_input` | block the call, decide its permission, rewrite its input |
| `PostToolUse` | after a tool ran | tool name | `tool_name`, `tool_input`, `tool_response` (`content`, `is_error`) | add feedback or context for the model |
| `UserPromptSubmit` | before a prompt is sent | (none) | `prompt` | block the prompt, add context |
| `Notification` | cracked needs permission or has waited for input | (none) | `message` | side effects only |
| `Stop` | the agent is about to finish its turn | (none) | `stop_hook_active` | make it continue (`decision: "block"`) |
| `SubagentStop` | a subagent is about to finish | (none) | `stop_hook_active`, `agent_type` | make it continue |
| `PreCompact` | before compaction | `manual` or `auto` | `trigger`, `custom_instructions` | add summary instructions (stdout JSON `additionalContext`) |
| `SessionStart` | start, resume, `/clear` | `startup`, `resume` or `clear` | `source` | add context to the system prompt |
| `SessionEnd` | exit, `/clear`, resume, signal | `exit`, `clear`, `resume` or `signal` | `reason` | side effects only |

Exit codes: `0` is success, and stdout may carry JSON (below); plain stdout from `UserPromptSubmit` and
`SessionStart` is added as context. `2` blocks: for `PreToolUse` the tool does not run and stderr goes to
the model; for `PostToolUse` stderr goes to the model; for `UserPromptSubmit` the prompt is dropped and
stderr is shown; for `Stop`/`SubagentStop` the agent continues with stderr as its instruction; for other
events it has no effect. Any other exit code (or a timeout) is a non-blocking error shown to you.

JSON output (exit 0):

| Field | Effect |
| --- | --- |
| `"continue": false`, `"stopReason": "..."` | Stop the agent: the turn ends (after the current batch of tool calls; a `PreToolUse` hook also skips its tool). `stopReason` is shown to you. For `Stop` hooks this wins over another hook's `decision: "block"`. |
| `"decision": "block"`, `"reason": "..."` | Same as exit 2, with `reason` instead of stderr. `"decision": "approve"` on `PreToolUse` allows the call. |
| `"systemMessage": "..."` | A notice shown to you (not to the model). |
| `"hookSpecificOutput": {"permissionDecision": "allow"\|"deny"\|"ask", "permissionDecisionReason": "..."}` | `PreToolUse`: decide the permission. Deny rules in settings still win over `allow`. |
| `"hookSpecificOutput": {"updatedInput": {...}}` | `PreToolUse`: fields that replace the tool's input before it runs (checked against the tool's schema). |
| `"hookSpecificOutput": {"additionalContext": "..."}` (or top-level `additionalContext`) | Context for the model (`UserPromptSubmit`, `PostToolUse`, `SessionStart`, `PreCompact`). |

Hooks from settings and from enabled plugins are combined; `disableAllHooks: true` turns them all off.
Project hooks need folder trust.

### MCP servers

```json
{
  "mcpServers": {
    "files": { "command": "npx", "args": ["-y", "some-mcp-server"], "env": { "ROOT": "/data" } },
    "docs": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ..." } }
  }
}
```

Servers come from settings, the project's `.mcp.json` (same `mcpServers` format, at the project root),
`--mcp-config` files and enabled plugins; on a name clash settings win over `.mcp.json`, which wins over
plugins. `${VAR}` and `${VAR:-default}` in commands, args, env, URLs and headers are expanded from the
environment. Tools are named `mcp__<server>__<tool>`. A server that fails to start is reported and
skipped.

Servers from `.mcp.json` start only when the folder is trusted and the server is approved. In an
interactive session cracked asks about each new one (`Start the MCP server "x" from .mcp.json?`) and
saves your answer in `.cracked/settings.local.json`; in print mode unapproved servers are skipped with a
warning. Approve ahead of time with `cracked mcp approve <name>` (or `--all`), or set
`enableAllProjectMcpServers`.

#### cracked as an MCP server

`cracked mcp serve` runs cracked **itself** as an MCP server over stdio, so another agent (Claude Code,
another cracked, any MCP client) can plug into cracked as a local tool — no HTTP API in between. It
exposes one tool, `cracked(prompt, cwd?)`, which runs a headless cracked turn in `cwd` and returns the
result. Because each call is a normal headless run, it goes through the **same permission engine, folder
trust and scope rules** as an interactive session: out-of-scope and credential-touching actions are
refused non-interactively, so plugging in never loosens anything.

Point a client at it like any stdio server. For example, to let Claude Code drive cracked:

```sh
claude mcp add cracked -- cracked mcp serve
# then, inside Claude Code, the tool appears as mcp__cracked__cracked
```

Or from another cracked, add it to settings / `.mcp.json`:

```json
{ "mcpServers": { "cracked": { "command": "cracked", "args": ["mcp", "serve"] } } }
```

The child inherits the environment, so it uses whatever `CRACKED_API_KEY` (or key file) the parent has;
set `--cwd` via the tool's `cwd` argument to aim it at a specific engagement folder.

### Skills

A skill is a directory with a `SKILL.md`, in `~/.cracked/agent/skills/<name>/`,
`<project>/.cracked/skills/<name>/` or a plugin's `skills/`. The model sees each skill's name and
description and loads the body with the Skill tool when it fits the task.

```markdown
---
name: release-notes
description: Draft release notes from merged changes. Use when asked for a changelog or release notes.
---
Steps to follow...
```

Loading is progressive: only `name` and `description` are in the system prompt, and the body (with
the skill's directory, so it can point at scripts and reference files beside it) enters the
conversation only when the Skill tool loads it. Skills do not grant permissions; use permission rules.

### Subagents

The model delegates work with the Task tool. A subagent starts with a fresh context (its own system
prompt, the task prompt, no memory of the conversation), works with its own tools, and returns one
final report to the caller. Several Task calls in one reply run in parallel.

Built in: `general-purpose` (every tool), `Explore` (fast read-only search) and `Plan` (read-only
architect that returns a step-by-step plan). Add your own as markdown files in `~/.cracked/agents/`,
`~/.cracked/agent/agents/` (wins over the first on a name clash), `<project>/.cracked/agents/` (wins
over both) or a plugin's `agents/`, or run `/agents create`:

```markdown
---
name: test-writer
description: Writes focused unit tests for a given module.
tools: Read, Grep, Glob, Edit, Write, Bash
disallowedTools: WebFetch
model: flash
color: green
---
You write unit tests...
```

| Field | Meaning |
| --- | --- |
| `name` | Agent type (defaults to the file name) |
| `description` | When to use it; the model sees it in the Task tool |
| `tools` | Comma list or YAML list of tools (omit for all); `Bash(git:*)` counts as `Bash` |
| `disallowedTools` | Tools to remove from the set |
| `model` | Alias, id, or `inherit` (the default: the caller's model) |
| `color` | Display colour |
| `permissionMode: plan` | Makes the agent read-only. Other modes are ignored: an agent file cannot raise its permissions |

```sh
/agents create test-writer --tools "Read, Write, Bash" --model flash --color green Writes unit tests
/agents create scout --user --read-only Looks around without changing anything
/agents list
```

`create` writes `<project>/.cracked/agents/<name>.md` (or `~/.cracked/agent/agents/` with `--user`)
with a starter prompt to edit.

What a Task call can do:

- `model` overrides the agent's model for one run.
- `run_in_background: true` returns the agent id at once. The parent keeps working, is told when the
  subagent finishes (in its next request), and reads the report with the TaskOutput tool (waits by
  default; `block: false` only checks the status). When one finishes while an interactive session is
  idle, a turn starts on its own so the model can read the report. Print mode (`-p`) waits for
  background subagents to finish and lets the model read their reports before it answers. Background
  subagents still running when an interactive session exits are stopped.
- Every report ends with `agent_id: agent-N`. A later Task call with `resume: "agent-N"` continues
  that subagent with its own earlier context.

Rules the code enforces, whatever the prompt says:

- Subagents get no Task, TaskOutput or ExitPlanMode tool, so they cannot start subagents or leave
  plan mode, and they cannot change the session's permission mode. They follow the session's mode and
  rules, and their permission prompts go to you.
- `Explore`, `Plan` and agents with `permissionMode: plan` are read-only: any call that is not
  read-only (for example a Bash command that writes a file) is blocked before hooks and permission
  modes are consulted, so it stays blocked in `bypassPermissions` mode too.
- Each subagent has its own todo list. Its token usage and cost are added to the session's `/cost`.

### Custom commands

Markdown files in `~/.cracked/agent/commands/`, `<project>/.cracked/commands/` or a plugin's
`commands/` become slash commands. Subdirectories namespace them (`commands/git/sync.md` is
`/git:sync`), and plugin commands are named `/<plugin>:<name>`.

```markdown
---
description: Explain a file
argument-hint: <file> [focus]
---
Explain @$1, focusing on $2. Current branch: !`git branch --show-current`
```

`$ARGUMENTS` is the whole argument string and `$1` to `$9` are its words (quotes group words). Without
any placeholder the arguments are appended. `` !`command` `` runs in the working directory (30 second
limit) and is replaced by its output, and `@path` is replaced by the file's contents in a fenced block.
Inserted output is never expanded again.

### Plugins

A plugin bundles skills, agents, commands, output styles, hooks (`hooks/hooks.json`) and MCP servers
(`.mcp.json`). Plugins in `~/.cracked/agent/plugins/<name>/` are enabled unless `enabledPlugins` sets
them to `false`. Plugins installed in `~/.cracked/plugins/cache/<marketplace>/<plugin>/<version>/` are
used when `enabledPlugins["<plugin>@<marketplace>"]` is `true` (the highest version is picked). The
manifest is a `plugin.json` at the plugin root or in its hidden manifest directory, and
`${CRACKED_PLUGIN_ROOT}` in hook and server commands expands to the plugin directory.

### Output styles

`default` keeps replies short and task-focused, `explanatory` adds brief insights about the code and
the choices made, and `learning` leaves small meaningful pieces for you to write. Add your own in
`~/.cracked/agent/output-styles/<name>.md` (frontmatter `name`, `description`; the body is the
instruction text), then select it with `/output-style <name>`.

### Memory

Memory files are markdown instructions added to the system prompt, in this order:

1. **User memory**, `~/.cracked/agent/CRACKED.md`: your preferences for every project.
2. **Project memory**, from `/` down to the cwd: `CRACKED.md`, `.cracked/CRACKED.md` and
   `CRACKED.local.md` in each directory (`.local` is for personal notes; keep it out of git). Files
   closer to the cwd come later and win on conflicts.
3. **Auto memory**, `~/.cracked/projects/<slug>/memory/MEMORY.md`.

Memory files in subdirectories below the cwd are loaded on demand: the first time a file in such a
directory is read, that directory's memory files are added to the result of the read.

A memory file can pull in other files with `@path` (relative to the file, absolute, or `~/...`), for
example `See @docs/conventions.md`. Imports are followed up to 5 levels deep, each file is loaded
once (so cycles stop), and `@` inside code spans or code blocks, or in the middle of a word such as an
e-mail address, is not an import.

`/init` analyses the repository and writes `CRACKED.md` at the project root. Typing `#` followed by a
note at the prompt asks where it goes (project `CRACKED.md` at the project root, `local`
`CRACKED.local.md`, `user` or `auto` memory), appends it there and reloads the system prompt. `/memory add [target] <note>`
appends to the project (default), `local`, `user` or `auto` file and reloads the system prompt;
`/memory edit [target]` opens one in your editor; `/memory` lists every file in use.

### Conversations

Every conversation is saved under its own id, so several cracked processes can run in the same
directory or in different ones without touching each other's transcripts. A conversation that is
already open in another running cracked process is not written by two processes: `-c`, `-r` and
`/resume` continue in a copy instead (`-c` and `-r` print a note; the copy's title ends in "(fork)"). Settings files are updated under a lock, so
concurrent changes (for example "always allow" from two sessions) are all kept.

- `/clear` starts a new conversation with a new id; the old one stays resumable.
- Titles default to the first prompt; `/rename` sets one.
- `/fork` (or `--fork-session` with `-c`/`-r`) copies a conversation, its todo list and its
  checkpoints into a new one.
- The todo list is saved with the conversation and comes back when it is resumed.
- Background shells belong to the conversation that started them: after `/clear` they keep running
  but are listed (and reachable by the model) again only when that conversation is resumed.
- `/export [file]` writes the conversation as markdown.
- Before Write, Edit, MultiEdit or NotebookEdit changes a file, its previous content is saved.
  `/rewind` lists your prompts; `/rewind <n>` puts the files back as they were before prompt `n`
  and removes that prompt and everything after it from the conversation (`code` or `conversation`
  does only one of the two). The removed prompt is put back in the input so you can edit and resend
  it. `Esc Esc` on an empty input opens the same rewind as a picker (enter rewinds both, `c` code
  only, `v` conversation only). Changes made by shell commands are not tracked. Conversations and
  checkpoints older than `cleanupPeriodDays` are deleted at startup.
