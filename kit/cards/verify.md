---
id: verify
rules: [production-recovery, formal-review-gate]
sources: [standard/2-任务与协作流程.md]
synced: 2.3.0
---
# Verification and acceptance

Record each outcome separately.

1. Pinned candidate. Test real entrypoints through final effects with independent samples. Probe diagnostics and recovery. Vary race order and check unaffected data.
2. Artifact, config and scope read from the target.
3. Representative user completing the task unaided.
4. Benefit or follow-up owner and window. Give overall and subgroup rates. Who needed help and why? Safe stops and assisted recoveries aren't unaided successes.

Probe self-checks with wrong artifacts and omissions for exact rejection reasons. Missing prerequisites mean `not_run`. Verifier crashes or timeouts fail checks with business outcome unknown.

For production run `dn explain production-recovery`. Require artifact, authority, cohort, window, thresholds, stop criteria and rehearsed recovery.

State model assumptions and simulations. See `dn report --help` for `runs`. Each required check needs one matching direct result at its stage and target. Include `headSha`, `verified` (check and exit), `unrun`, `gaps` and `uncovered` hooks.
