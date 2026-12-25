# Releasing 8gent Code

Releases go through a pull request. Nothing in CI pushes to main (#3658).

## How a release happens

1. PRs merge to main as usual. Nobody edits `package.json`'s version or
   `CHANGELOG.md` in a feature PR (#3575).
2. After every merge, the **Release PR** workflow
   (`.github/workflows/release-pr.yml`) rebuilds branch `release/next` from
   main and opens or refreshes one pull request titled `release: vX.Y.Z`. It
   carries the version in `package.json`, `bin/8gent.ts` and the README
   badge, plus the `CHANGELOG.md` section built from the merged PR titles
   since the previous release.
3. A maintainer merges that PR when a release is wanted. The workflow then
   tags the commit where the version landed and starts `release.yml`
   (GitHub Release and npm publish) and `release-binaries.yml` (installers)
   on that tag.

Do not edit the release branch by hand: the next merge to main rebuilds it.

## Install it and start it, before every release

    bun scripts/pack-smoke.ts                                        # the npm package
    bun scripts/pack-smoke.ts --bin dist/bin/8gent-darwin-arm64      # each binary this machine can run

The first builds and packs 8gent, installs the package in an empty folder with a home of its own and
uses it: `--version`, `chat` and `run` with a stand-in model, a command that needs a yes (it must not
run when nobody can say it), and the terminal app until its first screen. The second does the same for a
compiled binary, without the terminal app (`scripts/smoke-compiled.sh` covers that).

It is a required step. When every check passed it writes `dist/pack-smoke.json` with the
version and the commit, and `scripts/release.py` publishes nothing when that file is missing or names
another commit. With `--skip-build` or `--bin` it writes no such file. `release.yml` runs it before npm,
`release-binaries.yml` runs it on the Mac binary, and in full before `scripts/release.py`.

## The version number

`bun scripts/release-version.ts next` prints the next version. It is
computed from max(`package.json`, highest `v*` tag in the same major line),
bumped, then stepped past any tag that already exists. Tags from another
major line (the pre-reset `v1.0.0` to `v2.1.0` from March 2026 are still on
origin) never pull the version up. On 8 Oct 2026, with `package.json` at
0.18.0 and tags `v0.18.1` and `v0.19.0` orphaned off main, the next version
is 0.19.1.

The bump is a patch unless a PR title or body merged since the previous
release carries `[bump:minor]` or `[bump:major]`. To override the next
proposal, run the Release PR workflow by hand (Actions, "Release PR", "Run
workflow") with `bump` set to `minor` or `major`. `feat:` alone does not
raise the level: a minor or major release is an explicit decision.

## CI on the release PR

GitHub does not start `pull_request` workflows for a PR created with the
default `GITHUB_TOKEN`. Two ways to get CI on the release PR:

- Set a repository secret `RELEASE_PAT`: a fine-grained token with contents
  and pull-requests write on this repository. The workflow uses it to push
  the branch and open the PR, and CI runs on every refresh. The token must
  belong to a machine account that is not a bypass actor on the main
  ruleset, be scoped to this repository with contents and pull-requests
  write only, and carry an expiry; otherwise the token could do what this
  workflow exists to prevent.
- Without it, close and reopen the release PR (or push an empty commit to
  `release/next`) to start CI before merging.

The tag job always uses `GITHUB_TOKEN` and starts the publish workflows with
`workflow_dispatch`, so a tag is published exactly once whether or not
`RELEASE_PAT` is set.

## Files that stay off GitHub

A file that says "not for" followed by "GitHub" must never be pushed there. One check,
`scripts/private-file-guard.py`, reads every commit GitHub does not have yet and refuses if any of them
holds such a file, also when a later commit removed it. It names the file and the commit.

- **By hand, before any push or tag:** `python3 scripts/private-file-guard.py check <remote> <branch or tag>`
- **On every push from a clone:** `python3 scripts/private-file-guard.py install --private-host <your forge>`.
  Nothing installs this for you, and it leaves an existing hook alone.
- **In a release:** `scripts/release.py` checks the files it uploads, and its commits against each GitHub
  remote. If the commits are not going to GitHub, pass `--channel-only`.

Once a marked file is in the history, that history cannot go to GitHub. Send one clean commit per release
instead: the release's files, with GitHub's own version of each marked file, on top of GitHub's present main.

    base=$(git rev-parse <github remote>/main)       # fetch it first
    git merge-base --is-ancestor "$base" vX.Y.Z      # must succeed, see below
    export GIT_INDEX_FILE=$(mktemp -u)
    git read-tree vX.Y.Z
    git reset --quiet "$base" -- <each marked file>
    git commit-tree "$(git write-tree)" -p "$base" -m "release: vX.Y.Z"
    unset GIT_INDEX_FILE

Then run the check on the commit it prints, and open the pull request from that. The second line matters: if
the release does not contain GitHub's main, the clean commit silently undoes whatever was merged only there.
Merge GitHub's main into ours first. After the release, merge the clean commit back into our main, so that
the line succeeds next time.

## Recovery

- **A release PR merged but nothing was tagged.** Push anything to main, or
  run the Release PR workflow by hand: it sees an untagged version and tags
  it. `bun scripts/release-version.ts commit X.Y.Z` prints the commit it will
  tag.
- **A tag exists that was never released** (as `v0.18.1` and `v0.19.0` on
  1 Oct 2026). Nothing to do; the next proposal is computed past it.
- **The CHANGELOG section is wrong.** Fix the PR titles it came from, or edit
  `CHANGELOG.md` on `release/next` and merge before the next push to main
  rebuilds the branch. `bun scripts/changelog-release.ts --version X.Y.Z`
  prints the section locally.

## Tests

- `bun test scripts/lib/release-version.test.ts`: next version past existing
  tags, the CHANGELOG section against a git history in the wedged state, no
  `git push ... main` in any workflow.
- `bun test tests/security/workflow-injection.test.ts`: no `${{ }}` inside a
  `run:` script of `release-pr.yml`, every action pinned to a commit SHA, and
  crafted versions and inputs execute nothing (#3214).
