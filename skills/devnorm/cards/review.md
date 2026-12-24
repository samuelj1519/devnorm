# Independent review

Review formal candidates in a fresh **non-author** session on a clean detached copy. Create it with `dn review prep --base main --candidate HEAD` (returns `worktreePath`, `diffSummary`, `riskSignals`, `overlappingWorktrees`, `guard` and `cleanupCmd`). Clean up afterward with `dn review prep --cleanup <worktreePath>`.

- No retained contributor may sign. If your edits enter the candidate, hand off sign-off to another fresh non-author.
- Compare the original task and confirmed changes with the plan and full diff. Check **subtraction** (what layer, state or concept can be removed?) and **user friction** (did setup steps, required flags or permission prompts increase?), plus shared omissions, unverified assumptions, rule conflicts, shifted costs, silent catches, leaked secrets and scope creep.
- Personally replay critical paths inside the isolated worktree instead of trusting author logs. Vary shared write order and check unaffected data.
- For test changes verify owner approval, runner discovery, rejection of the target fault and acceptance of a valid neighbor. For retired APIs verify caller migration and compatibility.
- Report verdict by strict precedence: **FAIL** (mandatory failure, still listing all gaps) > **PENDING** (no known failure, missing evidence or `not_run`) > **PASS** (all required evidence complete).
