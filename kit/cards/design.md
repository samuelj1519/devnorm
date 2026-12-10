---
id: design
rules: [prior-design-review]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
---
# Design

- Start from one real user task or failing sample; prove what blocks the user before proposing long-term architecture.
- Define key behaviors and independent expectations (contracts, source data, or user samples)—never derive expectations from candidate output.
- Push constraints down the deterministic ladder: types/codebase shape > static/lint > property/behavior tests > formal/runtime invariants > harness gates > prose cards.
- Trace from real entrypoints to the single writer: declare data ownership, trust boundaries, failure/recovery paths, and rollback/migration impact.
- Use formal models only for high-consequence logic (theorem proving for pure invariants, model checking for concurrency/retries/lost acks) and bind models to runtime via codegen or differential tests.
