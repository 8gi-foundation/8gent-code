# Headless use

```bash
8gent run "list the TODO comments in src"
8gent run --yes --output-format stream-json "fix the failing test"
echo "Explain this code" | 8gent chat --stdin
8gent rpc
8gent mcp-server --tools=safe
```

| Flag | Meaning |
|---|---|
| `--yes` | Approve ordinary commands without asking. It does not cover a push, a pull request, an issue, a deploy, a setting or a rented service |
| `--allow-send push,pr` | Name what this run may send out with nobody there to say yes: `push`, `pr`, `issue`, `deploy`, `setting`, `rented`, `vercel-read`. It covers this project and its own remotes, this run only, and never a push to main or a forced push. Such a command must stand alone: with anything else on the line it does not run. With `--yes`, the rest of the line is approved too |
| `--output-format stream-json` | One JSON event per line |
| `--provider=<p>`, `--model=<m>` | Choose the model |
| `--cwd=<dir>` | Working directory |
| `--max-turns=<n>` | Cap the turns |
| `--image <path>` | Attach one image |
| `--no-workspace-boundary` | No workspace root, and no read boundary for shell commands |
| `--allow-read <dir>` | Also read that folder. Helpers of `--lead` do not get it |
| `--lead` | The run may split the job and hand parts to helpers. A helper gets the same permission checks as the run |

This covers the commands 8gent runs directly. It does not look inside a script or a package command such as `npm run` or `bun run`. Those can use the network and your files.

8gent asks before a commit runs hooks that come from the project. With nobody there it does not commit, unless you started it with `--yes`, and then only while the hooks and the project's git settings are as they were at the start. Other programs that the project's git settings name, such as a filter, do not run with nobody there, also not with `--yes`.

Leave a run alone only in a project whose scripts you trust.

Exit code is 0 on success, 1 on error.

`stream-json` event types: `session_start`, `tool_use`, `tool_result`, `assistant`, `error`, `result`.

`8gent rpc` speaks JSON-RPC 2.0 over stdin and stdout. Methods: `session.create`, `session.message`, `session.abort`, `session.destroy`, `tools.list`.

`8gent mcp-server` serves 8gent's tools to any MCP client; `--tools=safe` is read-only.
