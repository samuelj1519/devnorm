---
id: implement
rules: [test-protection, simple-route]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 1.2.0-b
---
# Implement & Self-Check

- Reuse repo code, stdlib, and locked deps; never auto-install at runtime.
- Wire one real path; keep scripts non-interactive and worktree-safe (dynamic ports, isolated outputs, single lockfile writer).
- Run explicit `fixCmd` for formatting/autofix; use sample-tested AST codemods for repo-wide edits.
- Run `dn guard tests` before commit; never drop tests/assertions, add `.skip/.only`, or edit assertions with code without exact-diff approval.
- Escalate regressions or 2 failed fixes on one hypothesis to `formal`; run `dn candidate pin --author <session>` before review.
- Delete deprecated APIs and dead code once callers migrate.
