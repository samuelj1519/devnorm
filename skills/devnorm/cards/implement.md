# Implement and check

- Check scope and approval against current decisions even on a plan match. Questions alone change no goal. Pause affected work on unclear limits. Revisit changes to priorities, outcomes, safeguards or recovery. Stay in scope.
- Reuse code, standard libraries and locked dependencies. Isolate scripts offline without prompts. Run `fixCmd` explicitly, inspect and restage.
- Trace competing entrypoints to the final effect. Make the supported path easy to copy. Migrate callers before removing obsolete APIs. Isolate required legacy behavior. Run targeted checks, then replay the user's first action from the original state and verify related invariants.
- Keep tests, data and assertions. `dn gate commit` includes the staged guard. Use `dn guard tests` for standalone diagnostics, explicit allowances or with `--base REF` for ranges. Check blind spots against actual discovery. Stop on pending or weakening. Verify exact-diff approval and independent evidence.
- Switch to formal on regression or two failed repairs under one hypothesis. Keep the task ID. For formal review run `dn candidate pin --author A --task T1` on the task commit or exact staged target. Check task and SHAs. Share `candidateId`.
