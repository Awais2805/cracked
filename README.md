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
| `--dangerously-skip-permissions` | Same as `--permission-mode bypassPermissions`. Deny rules still apply. |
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
cracked mcp list
cracked mcp add <name> <command> [args...]           # stdio server; use -- before args that start with -
cracked mcp add -t http <name> https://host/mcp -H "Authorization: Bearer ..."
cracked mcp add -e API_TOKEN=... <name> -- npx -y some-mcp-server
cracked mcp add-json <name> '{"command":"node","args":["server.js"]}'
cracked mcp remove <name>
cracked config list | get <key> | set <key> <value> | unset <key>   # --scope user|project|local
cracked doctor
```

Keys may be dotted (`permissions.defaultMode`). Values are parsed as JSON when they parse
(`true`, `70`, `["a","b"]`), otherwise taken as strings.

## Key bindings

| Keys | Action |
| --- | --- |
| `Enter` | Send (while the agent is working, the message is queued) |
| `Ctrl+J` or `\` then `Enter` | New line |
| `Esc` | Interrupt the running turn; `Esc Esc` clears the input |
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
| `#` | Add a note to `CRACKED.md` in the current directory |
| `?` | Show the shortcuts panel |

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
| `~/.config/cracked/key` | API key (or `CRACKED_API_KEY`) |
| `~/.cracked/.cracked` | Provider file; `API_URL=` overrides the API base URL (or set `CRACKED_API_URL`) |
| `~/.cracked/CRACKED.md` | Base system prompt, used verbatim as the first part of every system prompt |
| `~/.cracked/settings.json` | Shared legacy settings; only `model`, `env`, `hooks`, `statusLine`, `enabledPlugins`, `permissions` are read |
| `~/.cracked/agent/settings.json` | User settings |
| `<project>/.cracked/settings.json` | Project settings (commit these) |
| `<project>/.cracked/settings.local.json` | Personal project settings (keep out of git) |
| `<project>/.mcp.json` | Project MCP servers |
| `~/.cracked/agent/CRACKED.md` | User memory: your instructions for every project |
| `CRACKED.md`, `.cracked/CRACKED.md`, `CRACKED.local.md` | Project memory, read from every directory between `/` and the cwd; in subdirectories of the cwd, read when a file there is read |
| `~/.cracked/projects/<slug>/memory/MEMORY.md` | Auto memory for a directory (`<slug>` is the path with `/` replaced by `-`) |
| `~/.cracked/agent/sessions/<slug>/<id>.jsonl` | Saved conversations (metadata line with title and todo list, then the messages) |
| `~/.cracked/agent/sessions/<slug>/<id>.lock` | Marks a conversation as open in a running cracked process |
| `~/.cracked/agent/checkpoints/<id>/` | File contents saved before each edit, for `/rewind` |
| `~/.cracked/agent/history.jsonl` | Prompt history |

`<project>` is the git root containing the cwd, or the cwd itself outside git. `CRACKED_HOME` and
`CRACKED_STATE_DIR` move `~/.cracked` and `~/.cracked/agent` elsewhere.

In short, `~/.cracked/` holds the provider file, the base prompt, auto memory and legacy plugins, and
`~/.cracked/agent/` holds everything of your own: settings, user memory, skills, agents, commands,
output styles, plugins, conversations, checkpoints and history. A project's `.cracked/` holds the
project's settings, skills, agents, commands and optionally its `CRACKED.md`. cracked creates its
state directories readable only by you (`0700`) and conversation, checkpoint, history and lock files
as `0600`.

Settings are merged from lowest to highest precedence: legacy, user, project, local, then command
line flags. Objects merge key by key, permission lists are concatenated (duplicates dropped) and hooks
are concatenated per event.

### Settings keys

| Key | Type | Meaning |
| --- | --- | --- |
| `model` | string | Default model alias or id (`v2`) |
| `smallModel` | string | Model for summaries and web page digests (`flash`) |
| `effort` | string | Default reasoning effort (the model's own default otherwise) |
| `temperature` | number | Sampling temperature (unset by default) |
| `maxOutputTokens` | number | Output token limit per request |
| `autoCompact` | boolean | Compact automatically when the context fills (default `true`) |
| `autoCompactPct` | number | Context percentage that triggers auto-compaction (default `80`) |
| `permissions.defaultMode` | string | `default`, `acceptEdits`, `plan` or `bypassPermissions` |
| `permissions.allow` / `ask` / `deny` | string[] | Permission rules (see below) |
| `permissions.additionalDirectories` | string[] | Extra working directories |
| `hooks` | object | Hook commands per event (see below) |
| `mcpServers` | object | MCP servers by name |
| `enabledPlugins` | object | `"name@marketplace": true` or `"name": false` |
| `statusLine` | object | `{"type":"command","command":"...","padding":0}`; the command's output is shown in the footer |
| `outputStyle` | string | `default`, `explanatory`, `learning`, or a custom style |
| `env` | object | Environment variables set at startup |
| `theme` | string | `dark` or `light` |
| `showThinking` | boolean | Show the model's thinking |
| `verbose` | boolean | Verbose tool output |
| `cleanupPeriodDays` | number | Delete saved conversations older than this (default `30`) |

### Permission rules

`Tool` matches every use of a tool; `Tool(content)` matches specific uses: `Bash(npm test)` an exact
command, `Bash(git diff:*)` a command prefix, `Read(src/**)` / `Edit(*.md)` path globs,
`WebFetch(domain:example.com)` a host, `mcp__server` or `mcp__server__tool` MCP tools. Deny beats ask,
which beats allow. In the `default` mode read-only tools run without asking; `acceptEdits` also allows
file edits inside the working directories; `plan` allows only read-only tools until you approve a plan;
`bypassPermissions` allows everything that is not denied.

### Hooks

Hooks are shell commands run at points in the agent loop. Events: `PreToolUse`, `PostToolUse`,
`UserPromptSubmit`, `Stop`, `SubagentStop`, `Notification`, `SessionStart`, `SessionEnd`, `PreCompact`.

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash|Write", "hooks": [{ "type": "command", "command": "~/bin/check.sh", "timeout": 10 }] }
    ],
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "cat ~/notes/today.md" }] }]
  }
}
```

`matcher` is a regular expression over the tool name (empty or `*` matches everything). Each hook
receives a JSON payload on stdin (`session_id`, `transcript_path`, `cwd`, `hook_event_name` and
event-specific fields such as `tool_name` and `tool_input`). Exit code `2` blocks the action and
sends stderr back to the model. Exit `0` with JSON on stdout may return `{"decision":"block","reason":"..."}`,
`{"continue":false}`, or `{"hookSpecificOutput":{"permissionDecision":"allow|deny|ask","additionalContext":"..."}}`.
Context returned by `SessionStart` is added to the system prompt.

### MCP servers

```json
{
  "mcpServers": {
    "files": { "command": "npx", "args": ["-y", "some-mcp-server"], "env": { "ROOT": "/data" } },
    "docs": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ..." } }
  }
}
```

Servers come from settings, `<project>/.mcp.json`, `--mcp-config` files and enabled plugins. Their tools
are named `mcp__<server>__<tool>`. A server that fails to start is reported and skipped.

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
  default; `block: false` only checks the status). Background subagents end when cracked exits.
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
note at the prompt appends it to `CRACKED.md` in the current directory. `/memory add [target] <note>`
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
  does only one of the two). Changes made by shell commands are not tracked. Conversations and
  checkpoints older than `cleanupPeriodDays` are deleted at startup.
