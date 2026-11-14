# Plaintext credentials and public code: what was found, and what holds it now

Four findings were raised against this machine and this forge. They are
recorded here because a finding that lives only in a chat message is a finding
nobody can check.

## 1. Unreleased code was public

**`artale/8gent-code`** - a copy of the 8GI code, not released,
`private: false`, created 2026-10-04 for the 8SO review, with a
`.gitleaks.toml` inside it.

It was found on the **local instance** - the scratch mirror of the estate's
forge taken on 4 October, which carries about fifty repositories the estate's
own forge does not have, including the `disler/*` scratch copies of other
people's projects. The unauthenticated read of `artale/8gent-code` returned
**200**: anyone could read the code.

The anti-secret protection was there and the protection that was needed was
not. A gitleaks config and a secret-scan workflow stop a secret being
*pushed*; neither stops the code being *read* by anyone the forge publishes
to. For a review copy, visibility is the whole point.

**Now:** it is private, and the unauthenticated read returns **404**.

Every repository the estate owns is private on both forges the estate's boxes
can reach - all 44 on `git.8gi.org`, all 10 on the local instance - and
`scripts/check-repo-visibility.mjs` fails if one is not.

The check reads **three** forges, because there are three:

| forge | what it is | from this box |
|---|---|---|
| `git.8gi.org` | the estate's own, on a public address | read |
| `localhost:3000` | the local instance, a scratch mirror of the estate's forge taken 4 October | read |
| `100.113.137.105:3000` | **the estate's system of record**, where the copy that was public lives | **not readable** |

The copy that was public was on the local instance, so a check that read only
`git.8gi.org` would have missed it.

**What could not be checked:** the estate's system of record - the Mac, at
`100.113.137.105` - is on a tailnet this estate's boxes are not peers of. It
does not answer on any port from here, so the check reports it **unreadable**
(exit 2) rather than clean: the reading that never happened is not a passing
reading. The local instance is a mirror taken on 4 October; it says nothing
about the Mac's state today. Run the check on a machine on the Mac's tailnet
and it covers all three. See #68.

## 2 and 3. The forge token and the tunnel secrets were readable

`.git-credentials.8gi` held the forge token in plain text, and the two
cloudflared tunnel secrets were in plain text too. All three were **mode 444**,
and mode 444 blocks *writing* - it says nothing about reading. A credential
file every local account can read is a credential file every local process can
take.

**Now:** all three carry exactly one ACL entry, `DESKTOP-CLIS4L1\Artale:(F)`,
with inheritance removed. `scripts/check-credential-acls.mjs` reads the ACL and
fails when any identity other than the owner, SYSTEM or Administrators can
read - and when the owner cannot write, because a read-only owner entry would
stop the file being rotated.

The key store, `~/.8gent/keys.env`, had the same problem and is now owner-only
as well.

## 4. A live key in eight `.env` files, on no rotation list

The fal.ai key was in the project's `.env` files, two of them **tracked by
git**, and it was **not** in the key store that the 21 October work wrote -
`C:\Users\Artale\.8gent\keys.env`, last modified `2026-10-21T23:44:48`, which
held four keys and not this one. So it was live and nobody had turned it over.

**Now:** it is on the rotation list, with the reason written beside it, and the
two tracked `.env` files are untracked and ignored.

**What is still open is the rotation itself.** Removing a file from the tree
stops the next leak; only rotating the key makes the copies in the git
history worthless. That is the principal's call - see #65.

## The three rules, in one place

1. **Visibility is a control.** A secret scanner is not a visibility control.
   `scripts/check-repo-visibility.mjs` reads every repository on every forge
   the estate has code on, and fails when one of the estate's is published.
   A scratch copy of somebody else's project is not the estate's leak; the
   check counts those separately, so the exclusion is stated rather than
   silent.
2. **A read-only attribute is not protection.** It blocks writing. The
   protection on Windows is an ACL, and the only way to know it is right is to
   read it - `scripts/check-credential-acls.mjs` does.
3. **A key that was never rotated is a key that was never rotated.** The list
   of keys to turn over lives in one place, and a key that is not on it is not
   being looked after.

## The checks, and where they run

| check | what it holds | where |
|---|---|---|
| `scripts/check-repo-visibility.mjs` | no copy of the estate's code is public, on any forge | the host-side audit |
| `scripts/check-credential-acls.mjs` | no credential file is readable by another account | the host-side audit |
| `scripts/check-8gm-findings.mjs` | a finding carries a citation and a verdict | CI, and hourly |
| `scripts/check-8gm-harness.mjs` | the harness's agents are not empty | CI, and hourly |

The first two need the forge and the machine, so they run from
`scripts/restore-local-services.sh --check` - the host-side audit - rather than
as controls, because a control runs in a sandbox that cannot see either.
