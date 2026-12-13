---
id: implement
rules: [test-protection, simple-route]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 2.1.0
---
# Implement and check

- Confirm scope and required approval. If a new branch changes outcomes, safeguards or recovery, revisit the plan. Stay in scope while waiting.
- Reuse code, standard libraries and locked dependencies. Keep scripts offline, isolated and non-interactive. Run `fixCmd` explicitly, inspect and restage.
- Trace competing entrypoints to the final write or render. Migrate callers before removing obsolete APIs. Run targeted checks, then replay the real path and related invariants.
- Run `dn guard tests` on staged files. Keep tests, data and assertions. Stop for pending changes or weakening. Require exact-diff approval and independent verification.
- Switch to formal on regression or two failed repairs under one hypothesis. Keep the task ID. For formal review run `dn candidate pin --author A --task T1` on the task commit or exact staged target. Check task and SHAs. Share `candidateId`.
