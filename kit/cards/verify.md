---
id: verify
rules: [production-recovery, formal-review-gate]
sources: [standard/2-任务与协作流程.md]
synced: 2.0.0
---
# Verification and acceptance

Report separately.

1. Pinned candidate. Test real entrypoints, diagnostics and recovery with independent samples. For races, vary event order and inspect effects.
2. Artifact, config and scope read from the target.
3. Representative user completing the task unaided.
4. Measured outcomes or follow-up owner and window.

Probe self-checks with wrong artifacts or omissions. Match exact rejection reasons. Missing prerequisites mean `not_run`. Verifier crashes or timeouts fail checks. Business outcome stays unknown.

For production run `dn explain production-recovery`. Require artifact, authority, cohort, window, thresholds, stop criteria and rehearsed recovery.

State model assumptions and simulations. For declared checks see `dn report --help` for runs. Include `headSha`, `verified` (check and exit), `unrun`, `gaps` and `uncovered` hooks.
