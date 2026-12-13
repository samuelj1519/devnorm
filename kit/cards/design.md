---
id: design
rules: [prior-design-review]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 2.0.0
---
# Design

- Slice work end-to-end. Compare two designs for major changes.
- Define the final writer, trust boundaries, isolation and recovery. Contrast histories with identical signals or reused IDs needing different actions. Stay read-only without distinguishing evidence.
- Derive expectations from contracts or independent data. Bind models by generation or differential tests.
- Register on the task branch. For core work use `dn route --task "checkout" --core-product --task-id T1 --plan-file plan.md --target-ref refs/heads/main`. For multiple files substitute `--plan-set plan.json`. Add `--remote origin` for remotes. Match `taskId`, `routeRevision`, `planSha256` and require `taskRoutePersisted=true`.
