# Terminal sessions under your own accounts

8gent can start other coding CLIs in terminal sessions (`term_spawn`), type into them
(`term_send`) and read what they print (`term_read`). This page covers running those
sessions under the separate subscriptions you already pay for: several Claude accounts,
a Codex account, and so on, each in its own session, all driven from one 8gent.

Option one is always 8gent itself on your own machine with an open-weight model. A
vendor account is a rented service: 8gent offers it beside the local option, never
instead of it, and `term_list` marks every account `rented: true`.

## How it works

Each CLI keeps its sign-in in one config folder, chosen by one variable:

| CLI | Variable | Usual folder |
|-----|----------|--------------|
| `claude` | `CLAUDE_CONFIG_DIR` | `~/.claude`, `~/.claude-<name>` |
| `codex` | `CODEX_HOME` | `~/.codex` |

You list your accounts once in `~/.8gent/accounts.json`. When 8gent starts a session
with `account`, the session gets that one variable and nothing else extra, so it runs
signed in as that account. 8gent never reads, copies or prints anything inside those
folders; it only names them.

```json
{
  "accounts": [
    { "name": "claude-personal", "cli": "claude", "configDir": "~/.claude-8gi" },
    { "name": "claude-aoi", "cli": "claude", "configDir": "~/.claude-aoi" },
    { "name": "claude-easyrfp", "cli": "claude", "configDir": "~/.claude-easyrfp" },
    { "name": "claude-helm", "cli": "claude", "configDir": "~/.claude-helm" },
    { "name": "codex", "cli": "codex", "configDir": "~/.codex" }
  ]
}
```

Rules the loader enforces (`packages/terminal-tab/accounts.ts`):

- `name`: lower-case letters, digits and `-`, unique.
- `cli`: `claude` or `codex`. Another CLI is added by adding its one variable to `ACCOUNT_ENV`.
- `configDir`: a folder inside your home folder, not home itself, no `.` or `..` parts.
- A spawn with `account` must use exactly that account's CLI as the command, so one
  vendor's folder never reaches another program.

## Signing in

Sign in once per folder, by hand, in a normal terminal. 8gent never signs in for you.

```bash
CLAUDE_CONFIG_DIR=~/.claude-aoi claude     # then type /login and finish in the browser
CODEX_HOME=~/.codex codex login
```

The sign-in lives in the folder, not the session, so every later session 8gent starts
under that account is already signed in.

## Watching a session

`term_spawn` returns an `attach` line. On a Mac a Terminal window also opens. From any
shell on the same machine, including over ssh from a phone:

```bash
tmux -S ~/.8gent/term/<run>.sock attach -t =8gent-term-<id>    # leave with ctrl-b then d
```

## What this does not do yet

- Sessions end when 8gent closes (by design, see #146). The sign-ins stay, so the next
  run starts signed in, but a conversation in progress is not kept. `claude --continue`
  in a new session picks the last one up.
- The tabs inside the 8gent screen (`write_terminal`, `read_terminal`) do not take an
  account yet. This change covers the `term_*` tools only.

## Running on a server

Nothing here is Mac-only except the optional Terminal window. On a Linux server (for
example a Hetzner box) the same build works: install `tmux`, `claude` and `codex` for the
server user, sign each folder in once over ssh (Claude's `/login` prints a link you can
open on a phone), write `accounts.json`, and run 8gent there. Watch sessions with the
`attach` line over ssh. More sessions per person means more accounts in the file; each
account's usage limit is its own.
