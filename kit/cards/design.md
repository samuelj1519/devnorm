---
id: design
rules: [prior-design-review, test-protection]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 2.2.0
---
# Design

Start with a blocked user task, evidence, success and forbidden effects. For each critical behavior fix the setup, event order, real entrypoint, independent expectation, stage, target and required checks. Choose the earliest reliable test and verify the final effect.

- Trace rules, conflicts and precedence to the owner. Identify stable IDs, facts vs derived views, legal transitions, final writer, trust, isolation and recovery. If identical signals need different actions, stay read-only until distinguished. Bind models by generation or differential tests.
- Slice end-to-end. For major changes compare two viable designs under equal constraints. Try removal or reuse first. Explain costs added or shifted across deployment, verification, repeated reads and rework. Use the project’s support horizon and risk preferences. Name who bears the cost and what would change the choice.
- Register on the task branch with actual facts. For a core change use `dn route --task "checkout" --core-product --task-id T1 --plan-file plan.md --target-ref refs/heads/main`. For multiple inputs or declared checks substitute `--plan-set plan.json`. Add `--remote origin` for remotes. Match `taskId`, `routeRevision`, `planSha256` and require `taskRoutePersisted=true`. Stop for any required prior review.
