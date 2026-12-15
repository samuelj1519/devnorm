---
id: design
rules: [prior-design-review, test-protection]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 2.3.0
---
# Design

Check the request and confirmed changes for obstacles, priorities and forbidden effects. Fix setup, event order, real entrypoint, independent expectation, stage, target and required checks per critical behavior. Test early and verify the final effect.

- Trace rules, conflicts and precedence to the owner. Identify stable IDs, facts vs derived views, legal transitions, final writer, trust, isolation and recovery. If identical signals need different actions, stay read-only until distinguished. Bind models by generation or differential tests.
- Slice end-to-end. For major changes compare two viable designs under equal constraints, starting with removal or reuse. What breaks without the extra state or service? Price migration, operation, repeated reads, verification and rework by owner, risk and support horizon. Test decisive assumptions before scaling.
- Register actual facts on the task branch, e.g. `dn route --task "checkout" --core-product --task-id T1 --plan-file plan.md --target-ref refs/heads/main`. For multiple inputs or declared checks use `--plan-set plan.json`. For remote delivery add `--remote origin`. Match `taskId`, `routeRevision`, `planSha256` and require `taskRoutePersisted=true`. Stop for any required prior review.
