---
id: design
rules: [prior-design-review]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 1.2.0-b
---
# Design

- Start from one real task or failing sample; **subtract before you add**, and split work into end-to-end **vertical slices** fit for one fresh context (never horizontal layer batches).
- Interrogate premises & failure edges; for non-trivial architecture changes, compare ≥2 real options with rejection reasons.
- Define independent expectations (contracts, source data, user samples)—never derive from candidate output.
- Push constraints down the deterministic ladder (native first): types/shape > static/lint > property/behavior tests > formal/runtime invariants > harness gates > cards.
- Trace entrypoints to the single writer: declare ownership, trust boundaries, worktree isolation, failure/recovery, and rollback; bind formal models via codegen or differential tests.
