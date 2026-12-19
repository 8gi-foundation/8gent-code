# Gate hooks in 8gent Code

`~/.8gent/hooks.json` may hold the `hooks` block from a Claude Code `settings.json`
(see `gate-hooks.example.json`). Each `PreToolUse` command then runs before every
matching 8gent tool call, with the same stdin JSON (`tool_name`, `tool_input`, `cwd`)
and the same exit 2 refusal. Code: `packages/hooks/compat-hooks.ts`.

## Where it differs from Claude Code

This adapter exists only to enforce, so it refuses wherever a gate does not clearly allow:

- **Any non-zero exit refuses, exit 1 included.** Claude Code treats exit 1 as a
  non-blocking error and runs the call. Here a gate that crashes refuses.
- **A signal or a timeout refuses.** On timeout the gate's whole process group is killed.
- **`permissionDecision: "ask"` refuses.** No one is here to ask; unattended means no.
  `continue: false` refuses too.
- **A missing script refuses**, including `$CLAUDE_PROJECT_DIR/...`, relative paths,
  scripts with no extension and the target of `bun run <file>`.
- **A malformed file refuses every call**: a `PreToolUse` that is not an array, an
  entry that is not `{matcher?: string, hooks: [{type?: "command", command: string}]}`,
  or a gate block at the top level without the `hooks` wrapper.

## Where a gate runs

- **cwd is the home directory, never the project.** Bun reads `bunfig.toml` and `.env`
  from the cwd, so a project could otherwise preload code into every gate. Relative
  script paths in `hooks.json` resolve against the home directory. The project
  directory reaches the gate as `cwd` in the stdin JSON and as `CLAUDE_PROJECT_DIR`.
- **The env has every key a project `.env` declared removed** (the #4615 rule).
- **Gates must not take policy from `CLAUDE_PROJECT_DIR`.** It is the session's working
  directory, which may be an untrusted clone. Load policy from your own home only.

## Which file is read

`hooks.json` is read from `EIGHT_DATA_DIR` (default `~/.8gent`), and `hooks.yaml` from
`EIGHT_HOOKS_YAML`, both through the security snapshot: a value a project `.env`
declares is ignored.

**Daemon cells set `EIGHT_DATA_DIR` to `<cell>/.8gent`** (`packages/daemon/cell-mode.ts`).
A cell has no gates unless `hooks.json` is provisioned in that cell data dir. Do this
before any loop moves to cells.

## Tool names

8gent tools reach gates under the name a gate matches on: `run_command`, `powershell`
and `background_start` as `Bash`; `git_*`, `gh_*`, `vercel_deploy` and `vercel_set_env`
as `Bash` with the command they run; `spawn_agent` as `Agent`, and as `Bash` too when
`runtime` is `"shell"`; file writers as `Write`/`Edit`/`NotebookEdit`; file readers as
`Read`; `search_files`/`list_files` as `Grep`/`Glob`. Every other tool keeps its own name
and is listed, with why, in `KEEP_OWN_NAME`. A new tool with neither fails the tests.
MCP tools are not yet named `mcp__<server>__<tool>`.
