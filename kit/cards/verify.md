---
id: verify
rules: [production-recovery, formal-review-gate]
sources: [standard/2-任务与协作流程.md]
---
# Actual Verification & Acceptance

Claim ONLY what evidence directly proves. Track four layers separately:
1. **Candidate behavior**: fixed version, real CLI/UI/service entrypoint, independent expectation, failure/recovery replay.
2. **Target deployment**: read back deployed artifact, config, and enabled scope from the real target.
3. **User task completion**: independent user runs a representative fresh sample without author help.
4. **Observed value**: verify original user bottleneck improved in real follow-up use (record follow-up owner/window if deferred).

- Proving a formal model ≠ proving runtime code: bind models to implementation via codegen or differential tests and list every unproven assumption.
- Record static, mocked, real-service, native, and real-model results separately; missing env/auth/budget → `not_run` (never pass).
