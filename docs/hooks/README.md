# Gate hooks in 8gent Code

`~/.8gent/hooks.json` may hold the `hooks` block from a Claude Code `settings.json`
(see `gate-hooks.example.json`). Each `PreToolUse` command then runs before every
matching 8gent tool call, with the same stdin JSON (`tool_name`, `tool_input`, `cwd`)
and the same exit 2 refusal. Code: `packages/hooks/compat-hooks.ts`.

With no `hooks.json`, `"hooks": []`, or no `PreToolUse` entry, none of this runs and
8gent Code behaves as it did before.

## Default deny

Once `hooks.json` lists a `PreToolUse` entry, a tool runs only if the adapter knows
what a gate should see for it. Every other tool refuses with
`<tool> has no gate mapping yet, so it is refused while gate hooks are configured in hooks.json`,
whatever registry it came from (the ToolExecutor switch, the term tools, the native
AI SDK tools, an extension, an MCP path added later). That includes a name such as
`constructor` or `toString`: every table lookup is own-key only, so an
`Object.prototype` member is never taken for a mapping. An empty tool name refuses too.

A tool is allowed through to the gates when it is either:

- **mapped** to the gate tool that judges it (see Tool names below), or
- **on `KEEP_OWN_NAME`**, which has a stated criterion at the top of the list: the
  tool cannot run a command, write a file by path, push or merge, call an arbitrary
  external tool, or drive another program's input.

**Refused under compat until each gets its own mapping PR, test and 8SO read:**

- `term_*` and `write_terminal`: they type into a long-lived PTY, where a command can
  arrive in pieces, as escape sequences or as a heredoc. A gate cannot judge that
  stream reliably.
- `merge_agent_work`, `make_pdf`, `generate_sprite`, `write_notes`, `self_*`.
- `mcp_call_tool` (an MCP server can run anything).
- The desktop and browser drivers: `desktop_type`, `desktop_press`, `desktop_act`,
  `desktop_click`, `desktop_scroll`, `desktop_drag`, `desktop_hover`,
  `desktop_clipboard`, `desktop_quit_app`, `run_computer_task`, `browser_task`,
  `browser_open`.
- `deck_theme` (writes files by path) and `enable_infinite_mode` (starts its own loop).
- `eyes_*`, `handeyes_*`, `travel_*`, `message_agent`, `check_agents`,
  `suggest_spawn`, `read_terminal`, `list_terminals`, `propose_skill_creation`.
- **Extension (plug) tools**: their names cannot be listed ahead of time, so they
  refuse until a plug can declare a mapping.

`compat-hooks.test.ts` enumerates the union of the ToolExecutor switch case labels,
`getTermToolDefs()` names and `Object.keys(agentTools)` from `packages/ai/tools.ts`, and
asserts that every name is mapped, on `KEEP_OWN_NAME`, or refused. It cannot see tools
that are not in those three registries; default deny is what refuses those.

## Where it differs from Claude Code

This adapter exists only to enforce, so it refuses wherever a gate does not clearly allow:

- **Any non-zero exit refuses, exit 1 included.** Claude Code treats exit 1 as a
  non-blocking error and runs the call. Here a gate that crashes refuses.
- **A signal or a timeout refuses.** On timeout the gate's whole process group is killed.
- **`permissionDecision: "ask"` refuses.** No one is here to ask; unattended means no.
  `continue: false` refuses too.
- **A missing script refuses**, including scripts with no extension and the target of
  `bun run <file>`.
- **A malformed file refuses every call**: a `PreToolUse` that is not an array, an
  entry that is not `{matcher?: string, hooks: [{type?: "command", command: string}]}`,
  a `matcher` that does not compile as a regex, an event key under `hooks` that is not
  a known Claude Code event name (`preToolUse`, `"PreToolUse "`, `Pre_Tool_Use`,
  `PreTooIUse`; the list is `COMPAT_EVENT_NAMES`), or a gate block at the top level
  without the `hooks` wrapper.

## Gate integrity

A gate the gated session can rewrite is no gate. So:

- **Gate scripts live in `~/.8gent/hooks/`.** Copy them there; do not point at
  `~/.claude/hooks/` or the project. At load, a command whose script resolves (by real
  path, so symlinks count) outside `~/.8gent/hooks/` makes every call refuse. So does a
  `$CLAUDE_PROJECT_DIR/...` script, a relative script path, an interpreter given by
  path (`/opt/homebrew/bin/bun`: name it bare, `bun`), and a script path behind any
  other `$VAR`.
- **Gates run from `~/.8gent/gate-cwd/`**, an empty directory created on first use.
  Never from the project or from `$HOME`, where Bun would load a planted `bunfig.toml`
  or `.env`. If that directory is not empty, every call refuses.
- **run_command's sandbox cannot write either directory**: `hooks` and `gate-cwd` are in
  `PROTECTED_DATA_DIRS` (`packages/permissions/run-command-sandbox.ts`), next to
  `hooks.json`.
- **The model's file writers cannot target them.** `write_file`, `edit_file` and every
  writer mapped to `Write`/`Edit`/`NotebookEdit` refuse a target in `~/.8gent/hooks/`,
  in the gate cwd, or `hooks.json` itself, in the adapter, whatever the user's Write
  gate says.
- **The env has every key a project `.env` declared removed** (the #4615 rule).
- **The interpreter is not looked up on the session's PATH.** A command that starts
  with a bare `bun` runs this runtime's own binary (`process.execPath`), and every gate
  runs with `PATH=/usr/bin:/bin:/usr/sbin:/sbin`. `~/.local/bin`, `~/.bun/bin` and
  `/opt/homebrew/bin` are writable from run_command, so a shadow `bun`, `sh` or any
  other program planted there is never what a gate runs.
  Which binary that is depends on how 8gent was started:
  - **From source or the npm package under Bun:** the Bun that runs 8gent.
  - **The compiled release binary:** the `8gent` executable itself, started with
    `BUN_BE_BUN=1` so it acts as Bun and runs the gate script. Without that variable it
    would run 8gent's own `run` command with the gate path as a prompt, and the gate
    would never run. `BUN_BE_BUN=1` is set for every bare-`bun` gate, so it is in that
    gate's env and in the env of anything the gate starts.
  - **The Node build** (`EIGHT_RUNTIME=node`, or no Bun installed): there is no Bun to
    run, so every call whose gate starts with a bare `bun` refuses with
    `this 8gent is not running under Bun ...`. Gates that start with another program
    (`sh`, an absolute path inside the gate) still run.
  Limits: this does not protect the real `bun` binary itself, or the `8gent` launcher,
  from being replaced (8gent-code#82). A gate that calls a program found only outside
  the system dirs (for example `gh` in `/opt/homebrew/bin`) cannot find it, exits
  non-zero and so refuses; give such a program by absolute path inside the gate. Only
  a `bun` that starts the command is replaced; a `bun` later in the line is not found
  and refuses.
  On Windows the PATH is not fixed yet.
- **Gates must not take policy from `CLAUDE_PROJECT_DIR`.** It is the session's working
  directory, which may be an untrusted clone. Load policy from your own home only.

When `EIGHT_DATA_DIR` is set (trusted), read `~/.8gent` above as that data dir: the
gate root and gate cwd sit next to the `hooks.json` that is read.

## Which file is read

`hooks.json` is read from `EIGHT_DATA_DIR` (default `~/.8gent`), and `hooks.yaml` from
`EIGHT_HOOKS_YAML`, both through the security snapshot: a value a project `.env`
declares is ignored.

**Daemon cells set `EIGHT_DATA_DIR` to `<cell>/.8gent`** (`packages/daemon/cell-mode.ts`).
A cell has no gates unless `hooks.json` is provisioned in that cell data dir. Do this
before any loop moves to cells.

## Tool names

Mapped tools reach gates under the name a gate matches on: `run_command`, `powershell`
and `background_start` as `Bash`; `git_*`, `gh_*`, `vercel_deploy` and `vercel_set_env`
as `Bash` with the command they run; `spawn_agent` as `Agent`, and as `Bash` too when
`runtime` is `"shell"`; file writers as `Write`/`Edit`/`NotebookEdit`; file readers as
`Read`; `search_files`/`list_files` as `Grep`/`Glob`. Tools on `KEEP_OWN_NAME` keep
their own name. MCP tools are not yet named `mcp__<server>__<tool>`.
