---
id: prior-review
rules: [prior-design-review, simple-route]
sources: [standard/2-任务与协作流程.md]
synced: 1.1.0
---
# Prior Design Review (Non-Author)

Mandatory before editing runtime code when altering core user journeys (even if reversible), product commitments, trust/authority boundaries, shared writes, migration/recovery, or irreversible side effects.

Approve ONLY when all 4 hold in a fresh non-author session:
1. Solves a real user task and matches agreed product principles.
2. Key assumptions have evidence; required owner approvals are recorded.
3. Result-changing branches specify allow, deny, failure, recovery, and final-writer rechecks.
4. Every critical behavior defines initial state, operation, independent expectation, verification entrypoint, and stage gate.

Missing required evidence → halt dependent implementation and report exact blockers.
