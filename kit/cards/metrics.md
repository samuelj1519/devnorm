---
id: metrics
rules: [bounded-dispatch]
sources: [standard/2-任务与协作流程.md, standard/3-质量与标准演进.md]
---
# Bounded Dispatch & Metric Optimization

- Distinguish diagnostic metrics (clues) from hard gates (block registered stage only).
- Before automated retries or metric-driven fixes, run `dn budget reserve --task <id> --cause <c> --op <op>`:
  - Duplicate notices for the same cause trigger 0 extra calls.
  - Budget top-ups never grant authority; authority grants never add budget.
  - Unknown or zero balance pauses billable work; read-only queries use a bounded stop-loss quota.
- If a proxy metric diverges from real user outcomes, pause optimization while keeping hard gates intact.
- Second occurrence of the same review finding class requires a prevention ticket or documented non-automatable reason before closing (`HealthInv`).
