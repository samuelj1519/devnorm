---
id: verify
rules: [production-recovery, formal-review-gate]
sources: [standard/2-任务与协作流程.md]
synced: 1.4.2
---
# Verification and acceptance

Record separately:
1. Pinned candidate checks using independent samples, real entrypoints, diagnostics and recovery.
2. Artifact, configuration and scope read from the deployed target.
3. A representative user completing the task unaided.
4. Measured outcomes or follow-up owner and window.

For production run `dn explain production-recovery`. Require artifact, authority, cohort, window, thresholds, stop criteria and rehearsed recovery.

Bind models by generation or differential tests. State assumptions and simulations. Report `headSha`, `verified` (check and exit), `unrun`, `gaps` and `uncovered` hooks.
