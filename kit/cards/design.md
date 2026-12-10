---
id: design
rules: [prior-design-review]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
---
# Design

- Start from one real user task or failing sample; prove the bottleneck before proposing long-term architecture.
- Define key behaviors and independent expectations (contracts, source data, user samples)—never derive from candidate output.
- Push constraints down the deterministic ladder (native toolchain first): types/shape > static/lint > property/behavior tests > formal/runtime invariants > harness gates > cards.
- Trace entrypoints to the single writer: declare ownership, trust boundaries, worktree isolation (dynamic ports/outputs), failure/recovery, and rollback impact.
- Use formal models only for high-consequence logic (theorem proving for pure invariants, model checking for concurrency/retries/lost acks) and bind to runtime via codegen or differential tests.
