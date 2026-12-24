# Implement and check

- Stay in scope and honor current decisions. Pause affected work if priorities, contracts, safeguards or recovery change.
- Reuse existing code, standard libraries and pinned dependencies. Never auto-install tools at runtime. Run `fixCmd` explicitly, inspect and restage.
- Trace competing entrypoints to the final writer. Migrate callers before removing obsolete APIs so agents do not copy dead patterns. For large structural edits use a repeatable script or AST transform tested on a sample first.
- Write tests from independent expectations before or alongside logic. For clear rules, confirm the new test fails for the right reason first. Run targeted checks, then replay the user's actual first action and a valid neighbor.
- Keep tests, data and assertions intact. Run `dn guard tests` standalone (or `--base REF` for ranges) to catch weakened tests, assertionless/tautological/mock-only tests, silent `catch {}`, secrets, private paths and scope drift.
- Stage only intended files and run `dn gate commit` when authorized. After **2 failed repairs** under one hypothesis, stop patching, challenge the premise and escalate to `formal` (`dn route --failed-attempts 2`).
