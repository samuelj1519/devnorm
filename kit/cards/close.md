---
id: close
rules: [integration-trusted-full, git-delivery]
sources: [standard/2-任务与协作流程.md, standard/5-Git与发布协作.md]
synced: 2.4.0
---
# Integrate and close

Each write needs its own authorization.

1. Commit only with a passing `dn gate commit` for the current index, including the guard and actual project check. Formal target writes require applicable prior approval and independent review. Run `dn gate integrate --base main --task T1` before merging. Repeat review and full checks if base or candidate moves.
2. After `git push --atomic`, verify each full ref with `dn gate push --remote origin --readback-ref REF --expected-sha SHA`. Check each pushed branch. For annotated tags verify both object and peeled commit. Check both repos on release. Bare `dn gate push` skips readback. Query unknown writes before retry.
3. Confirm each target with `dn review reconcile --task T1 --candidate ID --landed SHA --target-ref refs/heads/main`. Add `--remote origin` for remote confirmation.
4. Run `dn report check --task T1 --base BASE_SHA --file report.json --require-pass`. For declared checks select `--stage`. Inspect `deliveryVerdict`, failures and gaps. For transfer use `dn handoff --task T1 --format md`. Use `--note` only as needed to cite decisions. Verify originals on resume.
