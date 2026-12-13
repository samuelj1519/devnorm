---
id: implement
rules: [test-protection, simple-route]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 2.0.0
---
# Implement and check

- Reuse code, standard libraries and locked dependencies. Keep scripts offline, isolated and non-interactive. Run `fixCmd` explicitly, inspect the diff and restage.
- Map competing entrypoints to the final write or render. Migrate callers, then remove obsolete APIs and dead code.
- Run the real entrypoint and `dn guard tests` on staged files. Keep tests, data and assertions. Weakening needs exact-diff approval and independent verification. Investigate pending cases first.
- Switch to formal on regression or two failed repairs. Keep the task ID.
- For formal review run `dn candidate pin --author A --task T1` on the task commit or exact staged target. Check task and SHAs. Share `candidateId`.
