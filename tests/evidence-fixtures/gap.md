# Instances (numbering skips row 3)

Rows 1, 2 and 4 are present. Row 3 is not, and nothing marks the hole.

| # | instance | what the instrument reported | what was actually true |
| --- | --- | --- | --- |
| 1 | `.map(m => [m[1],m[2],m[3]])` indexing | "No syntax errors" rc=0 green | the mapped array is indexed [0][1][2], so `m[3]` was `undefined` |
| 2 | `GET /merge_queue` probe | 403 endpoint does not exist alarm | the token lacked scope, and 403 was read as absence |
| 4 | `refs/remotes/forge/main` cited as parent tip | `7a97e5d7` green | a cached ref, and `git ls-remote` said something else |