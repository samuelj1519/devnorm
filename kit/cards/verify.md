---
id: verify
rules: [production-recovery, formal-review-gate]
sources: [standard/2-任务与协作流程.md]
synced: 1.2.0-b
---
# Actual Verification & Acceptance

Claim ONLY what evidence directly proves. Track 4 layers separately:
1. **Candidate**: fixed version, real entrypoint, independent expectation, failure/recovery replay.
2. **Deployed**: read back live artifact, config, and scope from target.
3. **User task**: fresh representative sample run without author help.
4. **Value**: confirm original bottleneck improved (log owner/window if deferred).

- Run a one-command runtime self-check when available (errors, contract/layout/a11y faults).
- Bind formal models to runtime via codegen/differential tests; list all unproven assumptions.
- Separate static, mocked, real-service, native, and live-model runs; unrun → `not_run` (never pass).
