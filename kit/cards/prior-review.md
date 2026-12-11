---
id: prior-review
rules: [prior-design-review, simple-route]
sources: [standard/2-任务与协作流程.md]
synced: 1.2.0-b
---
# Prior Design Review (Non-Author)

Mandatory before editing runtime code when altering core user journeys (even if reversible), product commitments, trust/authority boundaries, shared writes, migration/recovery, or irreversible side effects.

Approve ONLY when all 4 hold in a fresh non-author session (use `recommended_roles.design` / `review` deep tier):
1. Solves a real user task and matches agreed product principles.
2. Premises & failure edges are interrogated with evidence; non-trivial architecture changes compare ≥2 real options (plus subtraction check) and record owner approvals.
3. Result-changing branches specify allow, deny, failure, recovery, and final-writer rechecks.
4. Every critical behavior defines initial state, operation, independent expectation, verification entrypoint, and stage gate.

Missing required evidence → halt dependent implementation and report exact blockers.
