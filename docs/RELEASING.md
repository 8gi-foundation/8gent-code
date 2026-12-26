# Releasing 8gent Code

Releases go through a pull request. Nothing in CI pushes to main (#3658).

## How a release happens

1. PRs merge to main as usual. Nobody edits `package.json`'s version or
   `CHANGELOG.md` in a feature PR (#3575).
2. When a release is wanted, a maintainer makes a branch from main and runs
   `bun scripts/release-version.ts apply X.Y.Z` (version in `package.json`,
   `bin/8gent.ts` and the README badge) and
   `bun scripts/changelog-release.ts --version X.Y.Z --write` (the
   `CHANGELOG.md` section), then opens a pull request titled `release: vX.Y.Z`.
3. After that PR is merged, the maintainer tags the commit where the version
   landed and starts `release.yml` (GitHub Release and npm publish) and
   `release-binaries.yml` (installers) by hand on that tag.

No workflow starts on a push to main, so a merge alone never tags or
publishes anything.

## The version number

`bun scripts/release-version.ts next` prints the next version. It is
computed from max(`package.json`, highest `v*` tag in the same major line),
bumped, then stepped past any tag that already exists. Tags from another
major line (the pre-reset `v1.0.0` to `v2.1.0` from March 2026 are still on
origin) never pull the version up. On 8 Oct 2026, with `package.json` at
0.18.0 and tags `v0.18.1` and `v0.19.0` orphaned off main, the next version
is 0.19.1.

The bump is a patch unless a PR title or body merged since the previous
release carries `[bump:minor]` or `[bump:major]`. `--bump minor` or
`--bump major` overrides it. `feat:` alone does not raise the level: a minor or major release is an explicit decision.

## Recovery

- **A release PR merged but nothing was tagged.** That is expected until
  someone tags it. `bun scripts/release-version.ts commit X.Y.Z` prints the
  commit to tag.
- **A tag exists that was never released** (as `v0.18.1` and `v0.19.0` on
  1 Oct 2026). Nothing to do; the next proposal is computed past it.
- **The CHANGELOG section is wrong.** Fix the PR titles it came from, or edit
  `CHANGELOG.md` on the release branch. `bun scripts/changelog-release.ts --version X.Y.Z`
  prints the section locally.

## Tests

- `bun test scripts/lib/release-version.test.ts`: next version past existing
  tags, the CHANGELOG section against a git history in the wedged state, no
  `git push ... main` in any workflow.
- `bun test tests/security/workflow-injection.test.ts`: no title,
  branch name or input is expanded inside a `run:` script of any workflow (#3214).
