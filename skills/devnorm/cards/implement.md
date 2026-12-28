# Implement and check

- Keep each write within scope. If priorities, contracts, safeguards or recovery change, pause affected work.
- Reuse existing code, libraries and pinned dependencies. Never auto-install at runtime. Run `fixCmd` explicitly, inspect and restage.
- Trace competing paths to the final writer. Migrate callers before retiring APIs. Sample large repeatable edits first.
- Test independent expectations before or alongside logic. For clear rules, first show the right failure. Run targeted checks, then replay the user's first action and a valid neighbor. Recheck earlier working paths through the same interface as each increment lands.
- Preserve tests, assertions and data. Use `dn guard tests` (ranges add `--base REF`) for weak tests, silent catches, secrets, private paths and scope.
- Stage only intended files. Use `dn gate commit` when authorized. After **2 failed repairs** under one hypothesis, stop, challenge it and escalate to formal via `dn route --task "<write>" --failed-attempts 2`.
