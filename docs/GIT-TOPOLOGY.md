# The forge topology

Measured 2026-11-27. The machine-readable form is `config/git-topology.json`;
`scripts/check-git-topology.mjs` fails when the clone and that declaration
disagree. This document is the record behind the declaration.

## Why it is written down

The same repository name lives on more than one forge, and one clone held a
remote for each of them. The seat's lineage was reachable at six different
heads, and the clone carried nine remotes, every one of them push-enabled,
two of them carrying a credential in the URL. Nothing bound a push to a
declared canonical host, so a push to the wrong remote was accepted - and one
of those remotes was the mirror of a public repository.

A topology nobody has written down is a topology nobody can push to
deliberately.

## The instances

| id | address | version | what it is |
|---|---|---|---|
| `vps` | `https://git.8gi.org` | 17.0.0 | the estate's forge: `artale/8gent-code-ship`, `artale/8gi-ops`, `artale/8gi-governance` |
| `box` | `http://localhost:3000` | 16.0.5 | this box's own forge, also reached as `https://desktop-clis4l1.tailbd056e.ts.net` |
| `old-tailnet-address` | `http://100.113.137.105:3000` | - | dead: every connect timed out on 2026-11-27, from WSL and from Windows |

`localhost:3000` and `desktop-clis4l1.tailbd056e.ts.net` are one instance:
the repositories they hold have the same ids (`artale/8gent-code` id 70,
`artale/8gent-code-ship` id 75, `8gi-foundation/8gent-code` id 64). A
repository's id is per instance, so the same path with the same id on two
addresses is one repository reached by two names, and a different id is a
different repository.

## The repositories, and the heads they hold

| instance | path | id | head (main) | what it is |
|---|---|---|---|---|
| `vps` | `artale/8gent-code-ship` | 51 | `2ce16240` | **the seat's ship repo - canonical** |
| `vps` | `artale/8gent-code` | 30 | `d2d9897d` | a fork of the archive; not where the seat's work goes |
| `vps` | `8gi-foundation/8gent-code` | 42 | `3d179b12` | a pull mirror of GitHub |
| `vps` | `8gi-foundation/8gent-code-archive` | 8 | - | a pull mirror of GitHub |
| `vps` | `artale/8gi-ops` | 40 | `405ec0f1` | the estate's ops repository, archived; the seat's findings are filed on its issue 11 |
| `vps` | `artale/8gi-governance` | 29 | `07b0a641` | the seat's fork of the governance repository |
| `box` | `artale/8gent-code` | 70 | `1cc566fb` | a copy on the development instance, and a different history |
| `box` | `artale/8gent-code-ship` | 75 | `d8f40712` | a copy on the development instance, and a different history |
| `box` | `8gi-foundation/8gent-code` | 64 | `ffae079e` | a copy on the development instance |
| `box` | `artale/self-compact-pi-agent` | 1 | - | a different product; it is not the seat's lineage |

Six heads for one lineage: `2ce16240`, `d8f40712`, `d2d9897d`, `1cc566fb`,
`3d179b12`, `ffae079e`. Each is a place a push can land, and until this was
written down, four of them were push-enabled in a single clone.

## The rule

**One push target per clone.** The canonical push target is

```
https://git.8gi.org/artale/8gent-code-ship.git
```

Every other remote is fetch only. Its push URL is the sentinel `DISABLED`, a
URL git cannot use, so a push to it fails loudly instead of writing to a host
nobody declared.

**No credential in a remote URL.** The credential belongs in the credential
store, where it can be rotated for one host. In a remote URL it is copied
into every clone of the repository, printed by `git remote -v`, and written
into the finding that names it.

## The check

```
node scripts/check-git-topology.mjs      # 0 pass, 2 violation, 3 declaration-invalid, 4 nothing-declared, 5 no-clone
bun test scripts/check-git-topology.test.mjs
```

It reads the clone it runs in - the remotes git itself reports - and the
declaration. It never writes: every git call it makes is `rev-parse` or
`config --get`. It reports; it does not fix.

## What was changed in the seat's clone, and why

Before, the ship clone carried nine remotes, all push-enabled, four of them
with a credential in the URL:

```
remote.gh.url         https://github.com/8gi-foundation/8gent-code.git
remote.forge.url      https://git.8gi.org/artale/8gent-code-ship.git
remote.org.url        https://desktop-clis4l1.tailbd056e.ts.net/8gi-foundation/8gent-code.git
remote.mac.url        https://desktop-clis4l1.tailbd056e.ts.net/artale/8gent-code.git
remote.localforge.url http://artale:<token>@localhost:3000/artale/8gent-code.git
remote.lf2.url        http://artale:<token>@localhost:3000/artale/8gent-code.git
remote.lf3.url        http://artale:<token>@localhost:3000/artale/self-compact-pi-agent.git
remote.sc.url         http://artale:<token>@localhost:3000/artale/self-compact-pi-agent.git
```

After: `forge` is the only push target; every other remote has the push URL
`DISABLED`; the credentials came out of the fetch URLs and the credential
store supplies them. The check reports `8 remote(s), one push target`.

Two of those remotes were the same repository twice (`lf2` and `localforge`),
and two of them were a different product (`lf3` and `sc`).

## Measuring it again

```
GET /api/v1/version and GET /api/v1/repos/{owner}/{repo} on each host, with the credential that host's store holds
git ls-remote <url> refs/heads/main
git config --get-regexp '^remote\..*\.(url|pushurl)$' in the clone
```

The heads in the table were read with `git ls-remote` on 2026-11-27. The
ids came from the API, with the token each host's store holds; the local
instance's store entry is a password rather than an API token, so the API
answers `401 token is malformed` and the read has to be made as basic auth.
That is a fact about the credential, not about the repository.
