---
id: design
rules: [prior-design-review]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 1.2.0
---
# Design

- Start from one real user task or failing sample; **subtract before you add**—check if deleting or simplifying existing code solves it before adding abstractions.
- Interrogate hidden premises & failure edges; for non-trivial architecture changes, compare ≥2 substantially different options with explicit rejection reasons.
- Define independent expectations (contracts, source data, user samples)—never derive from candidate output.
- Push constraints down the deterministic ladder (native toolchain first): types/shape > static/lint > property/behavior tests > formal/runtime invariants > harness gates > cards.
- Trace entrypoints to the single writer: declare ownership, trust boundaries, worktree isolation (dynamic ports/outputs), failure/recovery, and rollback impact; bind formal models to runtime via codegen or differential tests.
