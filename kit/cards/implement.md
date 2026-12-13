---
id: implement
rules: [test-protection, simple-route]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 1.4.2
---
# Implement and check

- Use existing code, standard libraries and locked dependencies. Keep scripts offline, isolated and non-interactive. Run `fixCmd` explicitly, inspect the diff and restage.
- Run the real entrypoint and `dn guard tests` on staged files. Preserve tests, data and assertions. Test weakening requires exact-diff approval and independent verification. Investigate pending cases before proceeding.
- Escalate regressions or two failed repairs to formal work. Keep the task ID across revisions.
- For formal review run `dn candidate pin --author A --task T1` on the committed task branch or exact staged target. Check task and SHAs. Pass `candidateId` to the reviewer.
- Remove dead code after migrating callers.
