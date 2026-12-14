---
id: prior-review
rules: [prior-design-review, simple-route]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 2.2.0
---
# Prior design review

Pause changes to core flows, commitments, authority or trust, shared writes or ordering, data integrity, migration, recovery or irreversible effects. Investigate unknowns read-only. A fresh non-author reviews the exact registered plan, architecture, applicable models and tests.

1. Does the task fit user needs and product principles?
2. Are assumptions, trade-offs and approvals supported? Challenge rejected designs, rule conflicts and costs shifted to later steps.
3. Trace allow, deny, failure and recovery to the final effect. For shared work separate capacity, wait limits and result ownership.
4. Check every critical behavior against independent expectations, setup, event order, entrypoint, target and stage. Contrast ambiguous cases. Who stays unaffected?

Only after all four pass run `dn review prior --task T1 --plan-file plan.md --author A --reviewer D --verdict PASS`. For sets substitute the registered `--plan-set plan.json`. Match revision, digest, `recorded: true` and `PASS`. Record failures with `FAIL`. Register and review changed or unbound plans. Hold dependent work until gaps close.
