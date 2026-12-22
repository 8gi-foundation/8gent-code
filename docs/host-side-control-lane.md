# A lane for checks that must see the host

## The gap

Every control in this repository runs inside the sandbox in
`scripts/run-control.sh`. That sandbox binds the repository tree at `/src`
and nothing else: `HOME` is `/tmp`, the data directory is not bound at all,
and the runner directories are simply not there. It exists for two reasons,
both of them good - a control that has been compromised by a file in the
repository must not be able to read the registration secret (which would let
it register as the runner and take its jobs), and it must not be able to write
a false verdict.

There is one check that cannot live inside that sandbox: the runner-boundary
audit, `scripts/restore-local-services.sh --check`. It compares a runner's
configuration **on the machine** with the file the repository names, and it
reads the mode of the registration secret. It is a host-side check by nature.

So the boundary between the repository and the machine is audited by hand. The
audit can now fail - it counts its findings and exits non-zero - but nothing
schedules it, and a check that runs when a human remembers to run it is not a
control.

## What a host-side lane would need

**1. An explicit, narrow exemption.** The payload of a host-side job must not
be a path into the repository. A job whose payload is `bash
/home/artale/wide/scripts/restore-local-services.sh --check` is the hole the
sandbox was built to close: the repository would decide what runs unsandboxed.
The payload has to be a literal command, or a script outside the repository
whose hash is recorded where the repository cannot reach it.

**2. Evidence the freshness control can judge.** The sandboxed controls write
a sentinel under `~/.8gent/controls/`, and `control-evidence-freshness` judges
those every hour. A host-side job has to write the same kind of sentinel, or
the freshness control will report it as having no evidence - which is
correct, and would make the new lane look like a failure on the first hour.

**3. A place for the verdict to go.** The daemon already records
`lastExitCode` and `lastRun` for every job it runs, on the host, and it is
trusted there. That is the natural home for a host-side verdict.

## Why it is not built yet

The right shape is a change to the daemon and to the registrar, and the
daemon is product code. The seat's rule is that product code is filed, not
patched. So the finding is filed, and this note is what a patch would be
written from.

## What is true today, precisely

- The repository declares four runner configs; the four runner directories on
  this host match them, and all four registration secrets are mode 600.
- `bash scripts/restore-local-services.sh --check` on this host: exit 0.
- The check is wired into nothing. It is run by hand.
