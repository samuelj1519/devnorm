---
id: metrics
rules: [bounded-dispatch]
sources: [standard/2-任务与协作流程.md, standard/3-质量与标准演进.md]
synced: 2.0.0
---
# Bounded dispatch

Drop metrics that diverge from user outcomes.

Before billable work or retries, run `dn budget reserve --task T1 --target linux --cause build --op O1`. Dispatch only on `reserved=true`. Match project, task, cause and target for grants and settlement. Untargeted grants cover untargeted work only. Top-ups grant no authority.

Check shared funds and authority with `dn budget check --task T1 --target linux`. Stop on unknown cost or balance. Keep uncertain reservations and query the original ID.

Automate repeat findings or justify manual checks. Before adding a daily gate, verify the defect, native alternatives, offline concurrency and cost.
