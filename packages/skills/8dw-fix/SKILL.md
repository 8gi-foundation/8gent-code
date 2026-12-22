---
name: 8dw-fix
description: 8DW step — minimal fix, with a rule and a reason
trigger: /8dw-fix
tools: [read_file, write_file, edit_file, run_command]
argument-hint: <plan path> <falsify path>
---

# /8dw-fix

Make the change. Nothing else.

## Do

1. **Read the plan and the falsification result.** If falsification failed, you
   are fixing on a check that cannot detect the defect — write that check first,
   or stop.

2. **Fix the cause, not the symptom.** If the check went red because a value is
   never validated, add the validation; do not adjust the expected output.

3. **Minimal.** No drive-by edits, no reformatting, no adjacent refactors. Every
   extra line in the diff is a claim you will have to defend.

4. **Never edit a frozen or ratified record to go green.** A manifest, checksum
   or constitution is changed by re-generating it with the tool's own command, or
   not at all. If a re-freeze is genuinely correct, do it with the supported
   command, show the full field diff, and flag it for human sign-off. A
   re-freeze that changes `train`/`heldout` is a **different experiment** and needs
   approval, not a commit.

5. **Do not weaken a check to make it pass.** If a check is wrong, say so and
   change it deliberately, in its own commit, with the reason.

6. **State the invariant.** What is now guaranteed that was not before, in one
   sentence. If you cannot, the change is not understood.

## Commit

```
fix(<scope>): <what was wrong>

<the observable wrong behaviour, and the command that showed it>

<the change, and why this is the cause rather than a symptom>
Falsified: the check went red on the reintroduced defect — <output line>
<any test added, and what it now holds>

Co-Authored-By: <name> <email>
```

## Output

Pass the commit SHA and the diffstat to the confirm step. State plainly what you
did **not** change and why.
