---
id: prior-review
rules: [prior-design-review, simple-route]
sources: [standard/2-任务与协作流程.md]
synced: 1.4.2
---
# Prior design review

Pause dependent work for core flows, commitments, authority, shared writes, data integrity, migration, recovery or irreversible effects. For unknown impact investigate read-only.

A fresh non-author checks the registered plan, architecture, models and tests.

1. Confirm the task and product principles.
2. Verify assumptions and owner approvals. Compare alternatives for significant decisions.
3. Cover allowed and denied actions, failure, recovery and final writer checks.
4. Specify each critical path's setup, operation, independent expectation, entrypoint and acceptance stage.

After all checks pass, record `dn review prior --task T1 --plan-file plan.md --author A --reviewer D --verdict PASS`. Check for `recorded: true` and `PASS`. Register an unbound plan and repeat the review. Record failures with `FAIL`. Resolve gaps before starting. If the plan changes, register and review it again.
