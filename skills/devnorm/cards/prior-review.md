# Prior design review

Pause changes to core flows, commitments, authority, trust, shared writes or ordering, data integrity, migration, recovery or irreversible effects. Investigate read-only. A fresh non-author checks the exact registered plan, architecture, applicable models and tests.

1. Check priorities and constraints against the request, confirmed changes and product principles.
2. Which unverified assumptions could force a redesign? Include those shared with the strongest alternative. Does the evidence cover the actual entrypoint, version and permissions? Check approvals, rule conflicts and shifted costs. What breaks without each lasting addition?
3. Trace allow, deny, failure and recovery to final effects. Separate shared capacity, wait limits and result ownership.
4. Check each critical behavior against independent expectations, setup, order, entrypoint, target and stage. Contrast ambiguous cases. Who stays unaffected?

Only after all four pass run `dn review prior --task T1 --plan-file plan.md --author A --reviewer D --verdict PASS`. For sets use the registered `--plan-set plan.json`. Match revision, digest, `recorded: true` and `PASS`. Record failures with `FAIL`. Register and review changed or unbound plans. Hold dependent work until gaps close. Name what may proceed.
