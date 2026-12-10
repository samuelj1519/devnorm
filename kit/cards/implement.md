---
id: implement
rules: [test-protection, simple-route]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
---
# Implement & Self-Check

- Check existing repo code, stdlib, and locked deps first; never auto-install packages at runtime.
- Wire one real observable path first; verify outputs/side effects against independent expectations.
- For repo-wide edits, write a repeatable AST codemod/script (sample-tested first) instead of manual multi-file edits.
- Run `dn guard tests` before committing; never delete tests, drop assertions, add `.skip/.only`, or alter assertions alongside production code without owner approval bound to the exact diff.
- Escalate regressions or 2 consecutive failed repairs on one hypothesis to `formal`; pin formal candidates with `dn candidate pin --author <session>` before independent review.
- Delete deprecated APIs and dead code immediately once callers migrate so agents cannot copy them.
