# run_command OS sandbox and Bun launch hygiene (#4009, #4013)

## The programs 8gent starts (#82)

A command could otherwise replace `bun` or the `8gent` launcher, or put a file with that name earlier on PATH, and have it run outside the sandbox at the next start. `packages/permissions/runtime-protection.ts` works out what to protect from the running process and PATH, for every command.

On macOS, a command cannot:

- write, replace, rename, remove or hard link the program running 8gent, the `8gent` launcher, an installed 8gent package, or any symlink on the way to them;
- rename or remove a folder above them;
- create or change `bun`, `bunx`, `node`, `git`, `gh`, `8gent`, `8gent-code`, `8`, `sh`, `bash`, `ps` or `security` in any PATH folder, or in `~/.local/bin`, `~/.bun/bin`, `/usr/local/bin` or `/opt/homebrew/bin`;
- create a PATH folder that does not exist yet, or a missing `~/.local/bin`, `/usr/local/bin` or `/opt/homebrew/bin`. A missing `~/.bun/bin` stays open unless PATH names it, so that `bun install` can create `~/.bun`.

**Programs started by the system's path.** 8gent starts `sh`, `bash`, `ps` and `security` from the system's own folders (`packages/core/system-program.ts`), never from PATH: the safety gates, the shell each command runs in, the keychain calls and the session check. The interpreter of a script hook (`sh`, `bash`, `python3`, `ruby`) is found the same way. The folders are `/bin`, `/usr/bin`, the NixOS system folder, and Termux's and Android's. If none has the program, it does not start. A `hooks.json` PreToolUse gate that needs it then refuses the call; a script hook or a `hooks.yaml` hook that fails does not stop the call (#161). On a Mac, what 8gent itself starts with `bash` gets the system's bash, not a newer one from Homebrew. A script hook that needs another Python or Ruby must be a shell hook that names it by its full path.

**The tradeoff.** PATH folders stay writable, so `npm install -g`, `bun add -g` and `brew install` keep working for other tools. Installing or upgrading one of the names above has to be done in your own terminal, and so does the first install that creates `~/.local/bin`. A source checkout of 8gent is not protected, so it can still be edited.

**On Linux** `bwrap` binds the program, launcher and package read-only. That is less than on macOS, so do not run 8gent unattended on Linux. For unattended work anywhere, start the installed `8gent`, not `bun run` from source.

**How it is tested.** `runtime-protection.test.ts` and `system-program.test.ts` attack copies in a temp folder. `.github/workflows/macos-read-boundary.yml` runs them, on GitHub only: the forge has no Mac runner, so there the live proof is a run by hand on a Mac.

## The boundary

`packages/permissions/run-command-sandbox.ts` wraps every `run_command`, `background_start`, `spawn_agent` shell and `term_spawn` child in an allow-default macOS Seatbelt profile. The profile denies writes, links, renames and metadata changes to 8gent's startup code, secrets and records under `~/.8gent`, under `EIGHT_HOME/.8gent` and under `EIGHT_DATA_DIR`. Reads are still allowed. All four start what `packages/permissions/sandboxed-command.ts` returns. What is typed into a terminal session later runs inside the sandbox the session started with.

| Platform | Mechanism | When it is off |
|----------|-----------|----------------|
| macOS | Seatbelt (`sandbox-exec`), on by default | `EIGHT_SEATBELT=0`, or the host already sandboxes the process |
| Linux | bubblewrap: the data roots read-only, so a missing protected path cannot be created either (writes), and no command at all when a data root is itself a link; Landlock for the read boundary when `EIGHT_OS_READ_BOUNDARY` is `1` or `auto` | `bwrap` missing or unable to create a namespace; Landlock missing from the kernel or no python3 |
| Windows | none | always |

A command never runs without the boundary silently:

- It prints one stderr warning per process.
- It writes a line to `<data root>/audit/run-command-sandbox.jsonl`.
- The TUI footer shows `sandbox off <reason>`.

`EIGHT_SEATBELT=require` refuses to run a command that cannot be sandboxed.

### On Linux: the top level of `~/.8gent` is read-only for a command

Bubblewrap can only protect a path that exists, and a protected file such as `hooks.yaml` often does not. So each data root is bound read-only, and what a command may write is opened again on top: every folder and plain file that is there and not in the protected set. A missing data root is made first, as an empty folder. No empty stand-in for a protected file is made, because a loader could take it for a real one. Both argument sets, with and without a PID namespace, do this.

What a command can notice on Linux: it cannot add, rename or remove a name directly under `~/.8gent` ("Read-only file system" or "Device or resource busy"). A database file kept directly there cannot be written, because it needs a journal beside it. Folders that were there when the command started work as before. In a data root with more entries than fit in one command line (about 48 KiB of paths), the rest stay read-only. 8gent itself runs outside the sandbox and is not affected.

When a data root (or the folder `EIGHT_ME_DIR` names) is itself a link, no command runs on Linux with bubblewrap, attended or not: bubblewrap holds the folder the link leads to, not the link, so a command could replace the link and plant a `hooks.yaml` for the next start. The refusal names the link and says to make it a real folder: remove the link and move the folder it leads to into its place. This covers `run_command`, `background_start`, helpers, terminals and the git and gh tools; a founder cell does not start, and unattended work and cron turns stop. It holds without `EIGHT_SEATBELT=require` too. Without bubblewrap there is no boundary to get past, so commands run as before, with the warning. On macOS a linked `~/.8gent` works, because Seatbelt protects the link as well. A link further up the path, such as a linked home folder, is allowed.

A folder above a data root cannot be renamed or removed by a command, on Linux or macOS, and stays writable inside (8gi-ops#499). On Linux each such folder is a mount of its own, so a file moved from inside it to outside is copied instead of renamed.

`~/.8gent/term/` (and `term/` under `EIGHT_HOME/.8gent` and `EIGHT_DATA_DIR`) is in the protected set. It holds the terminal sessions' tmux socket, the owner records, and the start file each session runs once and removes. A sandboxed command cannot write, rename, replace, link or delete anything there, or the folder itself. On macOS it also cannot connect to the socket by any path, in any letter case or through a link. On Linux with bubblewrap the command sees an empty folder there, so there is no socket to connect to (#171). 8gent and its tmux server run outside the sandbox, so they still use the folder. A start file that a crash left behind is removed at the next start, once the run that wrote it is gone.

The person's own tmux and GNU screen servers get the same cover (#181), because they too run outside the sandbox: `tmux-<uid>` in `/tmp`, `TMPDIR` and `TMUX_TMPDIR`, the folder of the tmux 8gent was started in, and screen's folders (`SCREENDIR`, `~/.screen`, `.screen` in the temp folder, `S-<user>` in the system ones). So `tmux ls` in a sandboxed command does not show your sessions. A command that needs tmux can start its own server in the project with `tmux -S ./name.sock`, and that server stays in the sandbox.

### Every file 8gent trusts in its own folder

`packages/permissions/data-root-files.ts` is the one list. The sandbox takes its protected set from it, and `data-root-files.test.ts` reads the source for names used under `.8gent`: a name that is on neither side of the list fails the test, and so does a table here that says something else. The test reads names written in a path, kept in a constant (imported ones too) or in a written-out list, in script, Swift, shell and Python files. Where it cannot read a name it fails, until that place is explained in the test. A folder handed to another function under a different name is not followed.

A sandboxed command can read these. It cannot change, replace, remove, move, link or make them, under any data root. 8gent saves some of them through a half-saved file first (`settings.json.812.tmp`), so a command cannot make any file or link directly in the folder with `tmp` after a dot in its name either.

| Name | Trusted for | What 8gent does with it |
|------|-------------|--------------------------|
| `permissions.json` | permission | command patterns that run without a card |
| `user-policy.json` | permission | every saved "always" and "never" answer |
| `modes.yaml` | permission | your own modes: the tools each one may use |
| `policies.yaml` | permission | your own policy rules |
| `policy-checksum/` | permission | shows a changed policy file (a file or a folder) |
| `settings.json` | permission | settings, with who post_message may write to |
| `vet-rules.json` | permission | your own rules for commands to refuse |
| `yolo.json` | permission | the one yes to run tools without cards |
| `skills-trust.json` | permission | project skills that may replace yours |
| `allow-loopback.json` | permission | local ports the browser may open |
| `promotion-policy.json` | permission | if a trained model may go live without a person |
| `safe-apps.json` | permission | apps that are never quit for you |
| `cua-configured` | permission | turns the desktop control tools on |
| `telegram.json` | permission | the Telegram bot's key and who may talk to it |
| `kernel/` | permission | the check a trained model must pass, and its training data |
| `user.json` | permission | your name, which is masked before words leave, and your preferences |
| `denials/` | permission | commands refused in a session, so a resume does not run them |
| `roam/` | permission | phones that may watch a session |
| `daemons/` | destination | where daemons with another data folder listen |
| `held-files/` | permission | files that hold words from a private chat |
| `hooks.yaml` | program | commands run on tool events |
| `hooks.json` | program | commands run on tool events |
| `hooks/` | program | the scripts hooks.json runs |
| `gate-cwd/` | program | the empty folder those scripts run in |
| `mcp.json` | program | tool servers to start |
| `table-harness.json` | program | which program an approved Table proposal starts |
| `update-resume.json` | program | how to start again after /update |
| `run.pid` | program | the process the Telegram stop command ends |
| `keybindings.json` | program | what a key does |
| `extensions/` | program | code loaded at start |
| `packages/` | program | installed packages |
| `prompts/` | program | your slash commands |
| `themes/` | program | colours, loaded at start |
| `bin/` | program | helper programs 8gent installed |
| `runtime/` | program | the Node 8gent installed |
| `venvs/` | program | the Python 8gent installed for video |
| `state/` | program | which local model server is ours, and its key |
| `8gent-code/` | program | the checkout a helper 8gent starts from when none is named |
| `repo/` | program | a checkout Lil Eight starts the daemon from |
| `term/` | program | terminal sessions: the tmux socket and start files |
| `cron.json` | schedule | scheduled jobs, shell commands included |
| `routines.json` | schedule | scheduled prompts and scouts |
| `work-queue.jsonl` | schedule | prompts waiting to run, read again at start |
| `sessions-journal.json` | schedule | sessions and turns to carry on after a crash |
| `daemon-state.json` | schedule | what the daemon had open when it stopped |
| `wake-held.json` | schedule | events waiting to wake a session |
| `vessel-work-state.json` | schedule | which board cards a vessel has answered |
| `config.json` | destination | models, wake rules, install answers |
| `providers.json` | destination | model addresses and their keys |
| `failover.json` | destination | which model takes over |
| `router.json` | destination | which model gets which kind of task |
| `roles.json` | destination | which model each helper uses |
| `roles.json.tmp` | destination | roles.json while it is saved (a fixed name) |
| `table-officers.json` | destination | which model answers for each officer |
| `channels.yaml` | destination | chat channels and their addresses |
| `auth-profiles.json` | destination | keys per provider |
| `auth-proxy.json` | destination | the model proxy address |
| `auth-token.enc` | destination | your 8gent sign-in |
| `github-token.enc` | destination | your GitHub sign-in |
| `vault.enc` | destination | saved keys |
| `.env` | destination | keys and settings read at start |
| `keys.env` | destination | saved keys |
| `browser-control.token` | destination | lets a program drive your browser |
| `browser-control.port` | destination | where that token is sent |
| `server.token` | destination | lets a program use the local store |
| `daemon.token` | destination | lets a program use the daemon |
| `daemon.json` | destination | where the daemon listens |
| `relay-pairing-secret` | destination | signs orders to Helm |
| `operator-bot-token.sha256` | destination | stops the bot starting on the wrong token |
| `flow-bridge.json` | destination | pairing with the Flow app |
| `browser-profiles/` | destination | browser sign-ins and their tokens |
| `keys/` | destination | the signing key for goals, grants and Table |
| `secrets/` | destination | the Telegram bot key |
| `audit.jsonl` | record | what tools did |
| `permissions-audit.jsonl` | record | every permission answer |
| `approvals-audit.jsonl` | record | every approval from a channel |
| `daemon.log` | record | the daemon's log |
| `learned.jsonl` | record | what 8gent learned, and when |
| `cell/` | record | self-improvement rounds, their fixed checks and what they spent |
| `audit/` | record | what tools did |
| `sessions/` | record | saved chats |
| `logs/` | record | logs |
| `checkpoints/` | record | points a chat can go back to |
| `me/` | record | the founder's map |

- **permission**: what may happen without asking, or who is let in.
- **program**: something 8gent runs, starts or stops.
- **schedule**: something 8gent does later on its own.
- **destination**: where words or keys go, and the keys.
- **record**: what happened, or what a person confirmed.

Private files (`held-files/`): a file written in a conversation that stays on this computer keeps a mark, also after it is moved or deleted. When such a file is not where it was, 8gent looks for it in the project right before each command starts, after any question or hook, without holding up any other chat. A question can stay open for hours: the look is made after your answer, not before it. The search takes up to 20 seconds, then the command stops and says what to do. This holds for commands, background commands, git and GitHub tools, terminal sessions and shell helpers. Nothing it finds is kept for the next command. Symbol search, the project outline, `locate` and the language server tools look for it too, after they have their answer. Reading a background command's output can wait too, to say which files were left out. No other tool waits for this: what opens a file, such as reading, editing, images, PDFs and notebooks, checks that file by itself. What is left: if you, or a command you approve, move a private file into the project while a command's own search runs (20 seconds at most) or while the command itself runs, that command can read it. The next command cannot. A background command or a terminal session can run for hours, and keeps the list it started with, also after a file moves. Run `8gent permissions private` in your own terminal to make 8gent forget files you deleted. It looks for each one first, asks about the ones it did not find, and refuses inside a chat. On Windows 8gent cannot look for a moved file yet, so the command says that and forgets nothing. A commit carries a private file into git's history, where the mark does not follow; a private chat is told so before it commits.

Saved chats are protected from `private-data.ts`. Everything else in the folder is listed in the same file as plain data, with the reason, and a command may write it.

What a person can notice: a command 8gent runs for you cannot edit your modes, rules, model settings or schedules, install a package into 8gent's own Node (`npm install -g` when that Node is first on the path), or change the video Python. Edit the files yourself, or use 8gent's own commands. 8gent runs outside the sandbox, so your "always" answers, modes and schedules save as before.

The file tools (write, edit, notebooks, office files, decks, speech, screenshots) keep to the same list, also when 8gent is started in your home folder: `packages/permissions/file-tool-gate.ts` refuses the write and names the command to use where there is one. The one exception is `me/proposed/`, where 8gent writes what it proposes for you to confirm. A file inside any `.git` folder can make git start a program, so each write there asks you first and shows the path; with nobody there the answer is no.

### A project's own `.8gent` folder

Nothing in it is protected from a command, on purpose. It is part of the project: git writes it on checkout, pull and stash, and helpers keep their worktrees, messages and results there. Protecting it would make `git checkout` fail in a repository that has the folder in git. What 8gent reads from it cannot give a permission, start a program or schedule one:

| Name | What it can do |
|------|----------------|
| `settings.json` | look and feel, retry limits, and a model among local ones; every other key is dropped (`packages/settings/project.ts`) |
| `config.json` | the vision model and its provider, and `syncToConvex`; the training proxy address in it is ignored |
| `allow-loopback.json` | nothing: 8gent says it is ignored |
| `user.json`, `context/`, `memory/`, `state.db` | text and preferences a model reads |
| `worktrees/`, `messages/`, `result.json`, `kernel/` | work in progress |

A project's `config.json` can choose the vision model and turn sync on, so look at it before you open a project you do not know.

### Launch routes: nothing outside the sandbox starts a program for a command (#199)

Some programs run outside the sandbox and start other programs when asked. A sandboxed command that asks one of them would get out. The routes, and what the sandbox does with each:

| Route | Before | After | How it was checked |
|-------|--------|-------|--------------------|
| launchd: `launchctl kickstart` of a job that is already loaded | ran outside | refused | live, own job, with a control |
| launchd: `launchctl submit`, `load`, `bootstrap`, `start` | refused by launchd itself | refused | live |
| LaunchServices: `open` an app, by name or by path | ran outside | refused (one web link: asked) | live, own app, with a control |
| LaunchServices called by a program of the command's own (no `open` binary) | ran outside | refused | live, with a control |
| A copy of `launchctl` or `open` | killed by the system, sandbox or not | refused | live |
| Apple events to another app (`osascript`, AppleScript, JXA) | allowed | refused | read only: the control needs an Automation consent dialog or one of your own apps |
| Docker or podman socket | connected | refused | live, a stand-in server of our own, with a control |
| An editor's or terminal's socket in the temp folder | connected | refused | live, a stand-in, with a control |
| The same through a symlink or a hard link in the project | connected | refused | live, with a control |
| zellij | | refused by the same socket rule | read only: zellij is not installed here |

On macOS the profile:

- does not run `/bin/launchctl`, `/usr/bin/open` or `/usr/bin/osascript`, matched by path and by signing identity;
- does not let a program look up the services behind them: `com.apple.coreservices.launchservicesd` and `com.apple.coreservices.quarantine-resolver` (LaunchServices still opened an app through the second when only the first was refused), and `com.apple.coreservices.appleevents`;
- refuses every unix socket connection except to the places on this list:

| Allowed | Why |
|---------|-----|
| The workspace root and the folder the command starts in | the command's own sockets: a test server, a tmux of its own, git's fsmonitor. Never `/`, a home folder or a folder above one, because your servers listen there (`~/.docker`, `~/Library`) |
| `/private/var/run/mDNSResponder` | name lookups |
| `/private/var/run/syslog` | `logger` and `syslog(3)` |
| Your ssh key socket (`SSH_AUTH_SOCK`) | only for the git tools, which pass it on purpose, and for a shell command when you pass it with `EIGHT_SHELL_ENV_PASS=SSH_AUTH_SOCK`. It signs with your keys; it starts nothing |

The kernel matches a socket by its real path, so a link in the project to a socket outside is refused. Moving one in would change that path, so a socket outside the places above cannot be renamed or removed, and neither can a folder that holds a listening socket. When macOS will not list its sockets, no project socket is allowed for that command. The terminal sessions' and your own tmux and screen folders stay shut even inside an allowed folder, because their rule comes last.

Under bubblewrap on Linux, the command sees an empty folder at `/run/user/<uid>` (the session bus, systemd's private socket, rootless podman, editor and terminal sockets), `/tmp/zellij-<uid>`, `/tmp/emacs<uid>` and `/tmp/nvim.<user>`, and `/dev/null` at `/var/run/docker.sock`, `/run/docker.sock`, `/run/podman/podman.sock`, `~/.docker/run/docker.sock` and `~/.docker/desktop/docker.sock`. An ssh key socket you passed is put back.

When a command runs `launchctl`, `osascript`, `docker` or `podman` by name, it gets one line saying why, for example `8gent sandbox: launchctl is refused here, because launchd would start the job outside the sandbox. The person can run it in their own terminal.`, and exit status 126. A program that runs one of them itself gets the kernel's `Operation not permitted`. A command that fails because it would install, upgrade or replace bun, node, git, gh or 8gent gets a line that says the same.

`open` can be asked for with one web link (macOS, `packages/permissions/open-one.ts`). As a command of its own it takes one `http` or `https` link. You are asked each time, in every mode, and the question shows the whole link. Nobody there means no. On a yes 8gent opens it itself, outside the sandbox, with your Mac's app for that link: usually the browser, sometimes another app that claims the address. Your hooks run after the yes, and your security policy and vet rules are checked again after them. Every other use is refused with no question: files, folders, apps, scripts, `-a` and all other options, other link schemes, a link with a name or password in it, a link over 2,000 characters, and a link with invisible or direction characters. In a chat that stays on this computer the yes is for that exact link.

What you lose inside a sandboxed command (use your own terminal for these):

- `open` with a file or an app, `open` in a script or a background task, and anything else that opens a browser or an app, such as `python3 -m webbrowser`. One web link is a question (see above). A file is not: open it in your own terminal.
- `launchctl` of any kind, and `osascript`, including `display notification`.
- `docker` and `podman`, including a remote daemon.
- A unix socket in the system temp folder (`os.tmpdir()`): your editors and tmux keep theirs there. Make it in the project instead, or run the command with `TMPDIR=./tmp`.
- On macOS, removing a socket file outside the project (`rm /tmp/x.sock`), or a folder that holds a listening one.
- On macOS, a hard link from outside the project into it (`ln ~/f ./f`). Seatbelt refuses a link that would give a file more rights than it had, and the project may connect to its own sockets. `cp`, `cp -c`, `mv`, symlinks, links inside the project and `git clone` of a local repository still work.
- When the session is rooted at a home folder, a socket of the command's own anywhere in it.
- Signed commits (`git commit -S`, `commit.gpgsign`): gpg-agent's socket is outside on both systems. Unsigned commits work. Not tested.
- On Linux, everything in `/run/user/<uid>`: `systemctl --user`, audio (PipeWire, PulseAudio), Wayland windows, the session bus. Not tested here.

The sandbox limits what a command can reach. It is not a reason to run a program you do not trust.

The live tests are in `run-command-sandbox.test.ts`. Each asks for the route twice: once with the sandbox off, which must leave a mark (the control), and once through the sandbox, which must not. They use only a launchd job, an app and socket servers the test makes, and remove them after. The Linux tests run only on Linux with bubblewrap and skip elsewhere.

### What a terminal session 8gent opened cannot do

Your own terminal is not affected. A session that 8gent opened (`term_spawn`) runs inside this sandbox, and so does everything typed into it, including when you attach and type yourself. In such a session:

- Programs that run with raised rights do not start: `ps`, `top`, `sudo` and `login` fail with `Operation not permitted`. Checked on macOS; not tested on Linux.
- A program that starts its own `sandbox-exec` fails (`sandbox_apply: Operation not permitted`).
- `~/.8gent` settings, hooks, keys and the rest of the protected set cannot be changed, and keys and older saved chats cannot be read.
- 8gent itself refuses to start there (`8gent: refusing to start inside an 8gent tool shell`), because it could print what the session may not read.

To do any of these, use your own terminal.

## The read boundary in the kernel (#4890, macOS slice 1)

`EIGHT_OS_READ_BOUNDARY=1` (default off) adds read rules to the same profile, built by `osReadRules()` from the scope `osReadSpec()` in `read-boundary.ts` hands it, so the kernel and the read card judge the same root:

1. `(deny file-read-data)`: no file is read and no folder listed.
2. Allowed back: the workspace root (`EIGHT_WORKSPACE_ROOT`, else the project), the read allowances (system, include and temp folders), `/allow-read` folders, `~/.8gent`, the macOS system folders (`/usr`, `/System`, `/Library`, `/opt`, `/private/etc`, ...), the `PATH` folders (and `lib`, `libexec`, `share` beside a `bin` under a home), `~/.gitconfig` and `~/.config/git`. The folders above the root can be listed by name only.
3. Denied again, last, so nothing above reopens them: the credential stores (`seatbelt.ts` `sensitiveCredentialPaths()` for every home) and, under `~/.8gent`, memory and brain stores, clients, browser state, audit logs, backups, cron, keys, secrets, sessions, tokens, env files and any `.db`, `.pem` or `.key` file, case-insensitively.

Metadata (`stat`, path lookup) stays allowed. When a person approves a command on a card, the outside paths the command names are added for that run; a path the command builds while it runs never is. The lexical boundary stays in front and explains the card.

The live proof runs in `.github/workflows/macos-read-boundary.yml`, because `sandbox-exec` cannot nest inside a sandboxed session. That workflow also pins the macOS profile byte for byte, so the Linux slice cannot change it.

## The read boundary on Linux and Termux (#4890 slice 2, Landlock)

The same flag, `EIGHT_OS_READ_BOUNDARY=1`, uses Landlock on Linux (ABI v1 or later) and on Termux. `packages/permissions/landlock.ts` holds the rule; `linuxReadPlan()` in `run-command-sandbox.ts` builds it from the same `osReadSpec()` scope as on macOS.

How it runs: a Landlock rule restricts the process that adds it and everything that process starts, so it has to be added in the child, before the shell starts. Bun and Node have no hook there, and Termux runs the Node build. Each command is started as `python3 -I -S -c <helper> F <plan file> -- /bin/sh -c <command>`. The grant lists go in the plan file, not on the command line: a home with thousands of entries would push one argv entry per path past the kernel's 128 KiB limit for a single argument (E2BIG). The plan file is written with mode 0600 in a 0700 folder that belongs to the process and is removed when it exits. The helper opens it with `O_NOFOLLOW`, refuses anything that is not a regular 0600 file owned by the same user, and unlinks it before it applies the rule. The helper calls the Landlock syscalls through ctypes, then `execv`s the shell. python3 is taken from a fixed place (`/usr/bin`, `/usr/local/bin`, `/bin`, Termux's prefix), never from `PATH`. If the helper fails after it starts, it exits 126 with a message and the command does not run. Under bwrap (the write boundary), the helper runs inside bwrap.

What it grants:

1. Read: the workspace root, the read allowances, `/allow-read` folders, the data roots, the temp folder, the `PATH` tool folders, `~/.gitconfig`, `~/.config/git`, and the system folders (`/usr`, `/bin`, `/lib*`, `/etc`, `/opt`, `/proc`, `/sys`, `/dev`, `/snap`, `/nix/store`, the resolver folders under `/run`, and on Android `/system`, `/apex`, `/vendor` and Termux's prefix). All of `/run` is not granted, because it can hold container secrets.
2. Remove and rename: everywhere except the folders that hold a never-read path.
3. From ABI v2, moves across folders (`REFER`) only between granted folders. Landlock refuses any move that would give a file read access it did not have.

The never-read set is the macOS one: `sensitiveCredentialPaths()`, `HOME_NEVER_READ`, the Linux browser and mail stores (`~/.mozilla`, `~/.config/google-chrome`, ...), the protected data roots' `keys/` and `secrets/`, and under the data roots the memory, browser, client, audit, backup, cron, key, secret, session, token and env names plus any `.db`, `.sqlite`, `.pem`, `.key` or `.p12` file.

Landlock only allows. It has no deny that beats an allow, so no folder that holds a never-read path is ever granted whole. Such a folder is granted entry by entry instead, without the never-read entries, and the same goes for any folder below it that holds one. A symlink in such a folder is never granted, because Landlock would grant its target. Inside a data root, a folder is granted whole only after a walk finds nothing private in it. The walk reads one entry at a time (`opendir`) and stops at 2000 entries per command, so a folder of a million entries costs no more than the budget. Any folder it cannot finish stays shut. A real `~/.8gent` can hold over a million entries, so under this rule its large folders cannot be read by commands, while its small ones (config, skills, bin) can.

What this means for a session rooted at the home folder:

- Every file and folder in the home can be read except the never-read set, the same as on macOS.
- The home folder itself, and `~/.config`, `~/.local/share` and `~/.8gent`, cannot be listed: `ls ~` fails and `ls ~/project` works. A listing grant on the home would also reach the names inside `~/.ssh`.
- A file a command creates at the top of the home cannot be read back by that same command. The next command can read it, because the lists are rebuilt for every command.
- Files at the top of the home cannot be removed or renamed. `git config --global` rewrites `~/.gitconfig` by a rename, so it fails. A rename grant on the home would also let `.ssh` be renamed to a readable name.

What it refuses that the macOS rule does not: moving any unreadable outside file into the root (#4894 item 3). `os.rename` fails with EXDEV, and `mv` falls back to a copy, which cannot read the file. Hard links are refused the same way.

Not covered: `stat`. Landlock has no metadata right, so the size and dates of a never-read file stay visible. Nothing on Linux can be built from that alone: a hard link needs `REFER`, and reflink and `copy_file_range` need a file opened for reading.

## When the rule cannot be applied: `1` refuses, `auto` runs with a notice

`EIGHT_OS_READ_BOUNDARY=1` means the person asked for the OS rule, so when the rule cannot be applied, the boundary fails closed. `run_command` does not run the command. It returns `[PERMISSION DENIED] Not run: EIGHT_OS_READ_BOUNDARY=1 asks for the OS read rule, and it cannot be applied here: <reason>.`, followed by the two ways out: unset the flag, or set `EIGHT_OS_READ_BOUNDARY=auto`. That message is the tool result, and the TUI footer shows `sandbox off no read rule`. `background_start`, the `spawn_agent` shell and `term_spawn` are refused the same way.

`EIGHT_OS_READ_BOUNDARY=auto` applies the rule wherever it can. Where it cannot, commands run with the text checks only, and the first `run_command` result of the session starts with one notice: `[notice] The OS read rule is not active here (<reason>), so commands run with the text checks only (EIGHT_OS_READ_BOUNDARY=auto).` The footer shows the same status. Where the rule applies, `auto` builds the same rule as `1`. On macOS the profile is byte-identical either way, and a test pins it.

The reasons it cannot be applied:

- macOS: the host already sandboxes the process (sandbox-exec cannot nest), `sandbox-exec` is missing, or `EIGHT_SEATBELT=0` is set.
- Linux and Termux: a kernel without Landlock, python3 not found, a seccomp filter that kills the probe with SIGSYS (older Android does this), a probe that is still failing after its retry, or `EIGHT_SEATBELT=0`.
- Windows: there is no OS read rule.

The probe runs in its own child process, so a crash there never touches the TUI. A `.env` file can set the flag to `1` but not to `auto`: from a `.env`, only the stricter value counts.

Termux: whether Landlock works depends on the device kernel and Android's seccomp filter. It is detected at runtime and never assumed. With `EIGHT_OS_READ_BOUNDARY=1`, a phone whose kernel lacks Landlock refuses every shell command, so on Termux use `EIGHT_OS_READ_BOUNDARY=auto` unless you know the kernel has Landlock. No Termux device has been proven in CI. The live proof for Linux is `.github/workflows/linux-read-boundary.yml` on ubuntu-latest, run once with Landlock alone and once under bwrap.

## Security env

`EIGHT_SEATBELT`, `EIGHT_OS_READ_BOUNDARY`, `EIGHT_DATA_DIR`, `EIGHT_HOME` and `HOME` are read once, when the module loads. A key that any `.env` file Bun or 8gent could load declares is ignored, whatever its value. The exceptions are `EIGHT_SEATBELT=require` and `EIGHT_OS_READ_BOUNDARY=1`, which are always kept: each can only make the boundary stricter. `EIGHT_FAKE_HOME` only works under `NODE_ENV=test` or `BUN_ENV=test`, and those values must not come from a `.env` file.

## Bun never reads a cwd bunfig.toml or .env

A `bunfig.toml` `preload` in a workspace would run code before the snapshot, and a `.env` file there would set keys. Every Bun process 8gent starts is protected in one of these ways:

- **Spawned children:** `--no-env-file --config=<empty>` via `safeBunFlags()` in `packages/core/bun-flags.ts`.
- **npm and shell launchers:** the same two flags with the shipped empty `bin/bunfig.empty.toml`.
- **Directly executed entry points:** the shebang `#!/usr/bin/env -S bun --no-env-file --config=/dev/null`.
- **Compiled binaries:** built with `--no-compile-autoload-bunfig --no-compile-autoload-dotenv`.

`tests/security/launcher-cwd-config.test.ts` fails if any spawn of `bun` or `process.execPath` in the repo is missing the flags.

**`env -S` needs GNU coreutils 8.30 or newer, or BSD/macOS `env`.** BusyBox `env` has no `-S`. On BusyBox an entry point run directly through its shebang therefore fails to start with an `env` usage error. It never runs without the flags, so it fails closed. Start 8gent through `8gent` (bin/8gent-run.js) or `bin/8gent-cli.sh` there; both pass the flags explicitly.
