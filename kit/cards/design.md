---
id: design
rules: [prior-design-review]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 1.4.2
---
# Design

- Use a real task or failure. Cut needless steps. Size end-to-end slices for a fresh context.
- For major changes compare two viable designs and tradeoffs. Get expected results from contracts or independent data.
- Trace inputs to the final writer. Define ownership, trust, isolation, failure and recovery. Bind formal models via code generation or differential tests.
- Register a stable task ID and plan on the task branch. For core work use `dn route --task "checkout" --core-product --task-id T1 --plan-file plan.md --target-ref refs/heads/main`. For remotes add `--remote origin`. Require `taskRoutePersisted=true` and matching `taskId`, `routeRevision`, `planSha256` before review.
