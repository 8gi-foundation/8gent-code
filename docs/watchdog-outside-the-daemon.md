# A watchdog outside the daemon

## The gap

Every control in `~/.8gent/cron.json` is scheduled by the daemon. So is
`control-evidence-freshness`, the one that judges whether the other controls
have been running recently.

**The control that watches the control plane is inside the control plane.**

It is not a hypothetical: the daemon died at 2026-11-12T01:08Z and every
control went silent with it, for two days, and nothing said so. The evidence
sentinels' mtimes were the only record, and a file's mtime is not a verdict.

## Why it is hard, and why the obvious answer is wrong

The obvious answer is a cron job. The daemon runs the cron jobs - so that is
exactly the thing that has to be independent.

The second obvious answer is a shell script in the repository, run by the
watchdog. That is worse: the watchdog would be reading the repository it is
watching, and a repository that has been compromised - which is the normal
state of a repository that other people push to - would be able to turn the
watchdog off. The watcher cannot be watched by its subject.

## What the watchdog would have to be

1. **Outside the daemon, and outside the repository it watches.** A separate
   host, a service manager, or a scheduled task owned by the operating system.
   Nothing it reads comes from the tree under test.
2. **A statement about the daemon, not about the controls.** "The daemon has
   not run since 01:08" is a fact the watchdog can establish. "The controls
   are green" is not, because the controls are what the daemon runs.
3. **Capable of stopping something.** Anthropic's point is that an evaluation
   should be monitored "in real time so you can stop a run immediately". A
   watchdog that can only report has to wait for a human to read the report,
   which is the same silence with extra steps. The first capability it needs
   is to restart the daemon, because that is the action that ends the
   silence; the second is to say loudly that it did.
4. **Writing its own record where the daemon cannot reach.** The daemon's
   evidence directory is the daemon's own. The watchdog needs a record the
   daemon cannot write, so that "the daemon says it is fine" and "the daemon
   is fine" are different claims.

## What the watchdog must not be

- **A copy of the control plane.** The controls are the seat's own work and
  they are right; a second implementation of them would drift, and the drift
  would be invisible.
- **A prompt.** The runbook already says it of the daemon: "a process
  started from a tool call is killed when that call's process tree ends". A
  prompt to an agent to check the daemon is not a watchdog; it is an agent
  that will be asleep at the moment it matters.
- **A thing that reads the repository.** See above.

## The honest shape of it

A scheduled task, owned by the operating system, that:

1. checks that the daemon's heartbeat file has moved in the last two hours -
   the heartbeat is written by the daemon, so a stale one is the fact, and it
   is a file the daemon cannot fake without writing to disk;
2. if it has not moved, restarts the daemon, and records that it did;
3. writes that record somewhere the daemon's own evidence directory is not.

Everything else - the controls, the evidence, the verdicts - stays exactly
where it is, because it is working. The daemon dying is not a failure of the
controls; it is a failure of the thing that runs them, and it needs a
watcher that is not that thing.

## Why this is a design note and not an implementation

The daemon is product code, and the seat's rule is that product code is
filed, not patched. The restart mechanism - a scheduled task, a systemd
unit, a launchd agent, or a Windows scheduled task - is also a decision
about the machine, not about the repository. Both need the principal.

The note is what an implementation would be written from.
