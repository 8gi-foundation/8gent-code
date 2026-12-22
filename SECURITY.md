# Security

What this repository protects, how, and — just as important — what it does
not.

The model here is deliberately the same shape as the one the OpenCode project
publishes, because theirs is the clearest statement of the trade this
repository makes: *a permission prompt is a user-experience feature, not an
isolation boundary.* Everything below is written so that a reader can tell,
for each thing, whether the protection is a boundary or a courtesy.

## The threat model

The system runs **agents that write code, on machines that hold
credentials, for repositories that other people push to**. Four adversaries
are in scope:

1. **A hostile repository.** Someone pushes a branch, or opens a pull
   request, and the content of that push is executed on our runner.
2. **A hostile agent.** A model is talked into doing something it should not
   — by prompt injection carried in a file it read, or by a rule it wrote
   itself.
3. **A hostile local process.** Anything running as the same user on this
   machine can read what that user can read.
4. **A careless operator.** A secret ends up in a repository, a branch is
   force-pushed over another, a control is deleted and nothing says so.

Out of scope, and stated plainly so that nobody has to guess:

| | why |
|---|---|
| The forge itself (HTTP, tokens, the database) | The forge is a separate deployment with its own threat model. What is in scope is what *this* repository puts into it. |
| The provider keys themselves | They are the provider's to rotate. What is in scope is where they are stored and who can read them. |
| A hostile operator with the user's own credentials | An adversary who already has the account has already won. |

## What is a boundary

### The runner is container-only

The runners that execute other people's code run it in a container whose
configuration is declared in the repository, not on the machine
(`ci/runner/configs/*.yml`). There is no host executor: it was removed, and
the removal is checked.

- The image is named by digest, or built locally from a pinned base. A job
  never reaches a registry to find out what it is running.
- No `privileged: true`, no host networking, no host socket mount.
- The registration secret - the file that lets anyone who can read it
  register as the runner and take its jobs - is written at mode 600 and
  audited.

**This is the boundary.** A job that escapes the container is a
container-escape bug, not a design gap. OpenCode's position is that it does
not sandbox at all and that a user should run it in a Docker container; this
repository runs the *jobs* in containers, always.

### The controls run in a sandbox

Every control in `~/.8gent/cron.json` runs inside the bubblewrap sandbox
(`scripts/run-control.sh`), which binds the repository tree and nothing else:

- the data directory is **not** bound, so a control cannot read the daemon's
  token or the provider credentials;
- the evidence directory is bound read-write, and the recorder writes the
  verdict from inside the sandbox, so a control cannot write its own result
  into the record it is judged by;
- the network is unshared: a control cannot reach anything, including the
  forge it is checking.

**A prompt is not a boundary; a bwrap argument list is.**

### The governance is not refinable

The 8GM harness may refine the harness. It may not refine the rules that
hold it — the coupling rules, the foreign-runtime manifest, the board, the
control registry, or the controls themselves. `scripts/refine-harness.mjs`
refuses any target under those paths, in the tool and in the check.

An agent that can edit the rule that catches it is an agent that can
un-catch itself.

## What is a courtesy, not a boundary

Stated here so that nobody mistakes them for the other kind:

- **The permission prompts.** They tell the operator what is happening. They
  do not stop it.
- **The provider key discipline.** Keys come from the environment
  (`apiKeyEnv`), then from a reference (`apiKeyRef`), and only then as a
  plain `apiKey` — and no provider key is committed to this repository. That
  is a convention this repository keeps, not a boundary the repository
  enforces.
- **The gateway's loopback binding.** The daemon's gateway listens on
  `127.0.0.1` and its operator token is written at mode 600. A local
  adversary is out of scope.
- **The coupling rules.** `architecture.rules.json` says which packages must
  not import which. It is enforced by a control that can be edited by anyone
  who can push — the control is the boundary, not the declaration.

## Credentials at rest

| what | where | mode | checked by |
|---|---|---|---|
| Runner registration secret | `<runner dir>/.runner` | 600 | the runner audit |
| Daemon operator token | `<data dir>/daemon.token` | 600 | the runner audit |
| Daemon auth proxy | `<data dir>/auth-proxy.json` | 600 | the runner audit |
| Provider keys | the environment, or a reference | not on disk | nothing — by design |
| The data directory itself | `<data dir>/` | 700 | the runner audit |

The daemon writes its token at mode 600 by construction
(`packages/daemon/local-link.ts`). The audit is what notices if something
else changes it.

OpenCode's breach was stored provider API keys, read by someone who should
not have had them. The lesson taken: **the check is the property, not the
write that produced it.**

## Reporting a vulnerability

File it as a GitHub security advisory on the repository, or as an issue on the
forge's `8gi-ops` repository with the reproduction.

A report that demonstrates a control that *cannot fail* — a check that
exits 0 whatever it found, an invocation site that does not exist — is worth
more than one that demonstrates a crash. Those are the ones that have been
found here.
