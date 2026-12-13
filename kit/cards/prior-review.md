---
id: prior-review
rules: [prior-design-review, simple-route]
sources: [standard/2-任务与协作流程.md]
synced: 2.0.0
---
# Prior design review

Pause work affecting core flows, commitments, authority, shared writes, data integrity, migration, recovery or irreversible effects. Investigate unknowns read-only.

A fresh non-author checks the registered plan, architecture, models and tests.

1. Confirm the task and product principles.
2. Verify assumptions, owner approvals and alternatives.
3. Check allow, deny, failure and recovery at the final writer. For shared work separate capacity, wait limits and result ownership.
4. Check each critical path's setup, action, entrypoint, stage and independent expectation. For ambiguity or shared state contrast two cases. Who stays unaffected?

After all pass run `dn review prior --task T1 --plan-file plan.md --author A --reviewer D --verdict PASS`. For sets substitute the registered `--plan-set`. Confirm `recorded: true` and `PASS`. Record failures with `FAIL`. Register and review changed or unbound plans. Resolve gaps before starting.
