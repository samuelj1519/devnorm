# Implement and check

- Keep each write within scope. If priorities, contracts, safeguards or recovery change, pause affected work.
- Reuse existing code, libraries and pinned dependencies. Never auto-install at runtime. Run `fixCmd` explicitly, inspect and restage.
- Trace competing paths to the final writer. Migrate callers before retiring APIs. Sample large repeatable edits first.
- Test independent expectations before or alongside logic. For clear rules, first show the right failure. Target checks to the change, then replay the user's first action and a valid neighbor.
- At each usable increment, replay affected earlier working paths through the same interface. Check shared invariants. Reuse valid evidence and combine replays where each outcome is checked. Preserve mandatory checks.
- Preserve tests, assertions and data. Stage only intended files. When authorized, run `dn gate commit` with its built-in staged guard. Use `dn guard tests` for separate checks or ranges (`--base REF`).
- After **2 failed repairs** under one hypothesis, stop, challenge it and escalate to formal via `dn route --task "<write>" --failed-attempts 2`.
