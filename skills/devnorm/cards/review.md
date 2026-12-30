# Independent review

In a fresh **non-author** session use `dn review prep --base main --candidate HEAD`. Check the exact commit, tree, guard, risk signals and overlapping worktrees. Use the clean detached `worktreePath`. Finish with the returned `cleanupCmd`.

- No retained contributor may sign. Transfer sign-off if your work enters the candidate. Model changes and acceptance authority cannot establish independence.
- Compare the original task, confirmed changes, plan and full diff. Look for removable complexity, user friction, omissions, assumptions, conflicting rules, shifted costs, silent catches, secrets and scope drift.
- Personally replay critical paths. Vary shared write order and check unaffected data. Preserve original evidence.
- For staged delivery compare the replay with the original acceptance criteria and permitted substitutes. Keep unmet outcomes open. Revisit affected design approval if the core path changes or evidence requirements shrink.
- Check test approvals, discovery, rejection of the target fault and a valid neighbor. Verify caller migration and compatibility for retired APIs.
- Focus re-review on changes and their effects. Reopen findings on new evidence or changed assumptions. Separate blockers from suggestions.
- Sign for this candidate. **FAIL** for any mandatory failure, listing gaps. Otherwise **PENDING** for missing evidence or required checks marked `not_run`. **PASS** only with complete passing evidence.
