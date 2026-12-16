---
id: implement
rules: [test-protection, simple-route]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 2.4.0
---
# Implement and check

- Check scope and approval against current decisions even on a plan match. Questions alone change no goal. Pause affected work on unclear limits. Revisit changes to priorities, outcomes, safeguards or recovery. Stay in scope.
- Reuse code, standard libraries and locked dependencies. Isolate scripts offline without prompts. Run `fixCmd` explicitly, inspect and restage.
- Trace competing entrypoints to the final write or render. Migrate callers before removing obsolete APIs. Run targeted checks, then replay the real path and related invariants.
- Keep tests, data and assertions. `dn gate commit` includes the staged guard. Use `dn guard tests` for standalone diagnostics, explicit allowances or with `--base REF` for ranges. Check blind spots against actual discovery. Stop on pending or weakening. Verify exact-diff approval and independent evidence.
- Switch to formal on regression or two failed repairs under one hypothesis. Keep the task ID. For formal review run `dn candidate pin --author A --task T1` on the task commit or exact staged target. Check task and SHAs. Share `candidateId`.
