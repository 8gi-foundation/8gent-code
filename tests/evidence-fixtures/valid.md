# Instances (well-formed fixture)

Every row records what the instrument reported and what was actually true.

| # | instance | what the instrument reported | what was actually true |
| --- | --- | --- | --- |
| 1 | `verify-fresh.sh` grep for sopwt | test passed (8/8) green | passed only in a worktree named `sopwt` |
| 2 | excluded-parse file count | 5,850 excluded files green | the authoring machine's installed `node_modules` |
| 3 | runner registration probe | 404 no runner registered alarm | the runner existed at `/admin/actions/runners` |