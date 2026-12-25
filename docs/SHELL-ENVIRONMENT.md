# Shell environment for model-run commands

Commands run through `run_command`, `background_start`, the browser-use fallback and the gh helper get a minimal environment, not a copy of the launching shell's.

## What is passed by default

- Shell basics: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `TZ`, `PWD`, `CI`, `NO_COLOR`, `COLORTERM`, `EIGHT_HEADLESS`, and the Windows equivalents (`ComSpec`, `SystemRoot`, `PATHEXT`, `TEMP` and similar).
- Toolchain paths: `VIRTUAL_ENV`, `CONDA_PREFIX`, `CONDA_DEFAULT_ENV`, `PYTHONPATH`, `JAVA_HOME`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `NODE_ENV`, `NVM_DIR`, `VOLTA_HOME`, `PNPM_HOME`, `BUN_INSTALL`, `the named XDG_ variables`, `KUBECONFIG`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`.
- Proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, either case) when the value has no `user:pass@` part.
- Not passed: `DOCKER_HOST`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`. They name servers that run outside the sandbox (#199).
- Any name ending in `_TOKEN`, `_KEY`, `_SECRET`, `_AUTH`, or containing `PASSW`, `PASSPHRASE`, `CREDENTIAL`, `TOKEN`, `KEY` or `SECRET`, is not passed by default.

## Passing more by name

Export `EIGHT_SHELL_ENV_PASS` in the shell that launches 8gent, listing the names to pass:

```
EIGHT_SHELL_ENV_PASS=NPM_TOKEN,JAVA_HOME 8gent
```

It applies to that session. The keys file cannot set it: any `EIGHT_SHELL_ENV_*` line there is ignored.

## Git and gh

Two git tools get your ssh agent without any setting: `git_push`, and `git_commit` when your own git settings (`git config --global`) turn on commit signing with an ssh key. The other git tools never get it. `run_command` and `background_start` do not get it either: for `git push` over ssh typed there, start 8gent with `EIGHT_SHELL_ENV_PASS=SSH_AUTH_SOCK`.

All git tools run inside the same sandbox as `run_command`. A commit's hooks run there too. `git_push` stops when the repository has a `pre-push` hook or its own settings name a program, because that program would hold your ssh agent: push yourself, or pass the agent to `run_command` as above. A commit signed with your ssh key stops for the same reason when the repository has a commit hook. On a computer with no sandbox, every git tool that would start such a program stops. In a partial clone, `git_checkout` stops when the branch is not downloaded yet: fetch it yourself first. All this holds for both sets of git tools, `packages/eight/tools.ts` and `packages/ai/tools.ts`.

The gh tools run in the sandbox too. The git that gh starts sits next to the GitHub token, so it reaches no remote, and the tool stops when the repository's own settings name a filter or a signing program. Push the branch with `git_push` before `gh_pr_create`. The background check that watches for uncommitted changes follows the same plan as the git tools.

On a computer with no sandbox, `git diff` stops when the repository's own settings name a diff program.

The gh helper (`gh_pr_create`, `gh_issue_create`, `gh_pr_view`) keeps `GH_TOKEN`, `GITHUB_TOKEN` and `GH_HOST`. A `gh` command typed through `run_command` uses gh's own stored login, or the names you pass.

## When a command fails

The first failed command in a session gets one extra line pointing at `EIGHT_SHELL_ENV_PASS`, if the launching shell had variables that were not passed. It never lists names or values.
