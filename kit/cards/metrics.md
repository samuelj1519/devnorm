---
id: metrics
rules: [bounded-dispatch]
sources: [standard/2-任务与协作流程.md, standard/3-质量与标准演进.md]
synced: 2.2.0
---
# Budget and cost

Check funds and authority with `dn budget check --task T1 --target linux`. Before billable work or retries run `dn budget reserve --task T1 --target linux --cause build --op O1`. Dispatch only on `reserved=true`. Match project, task, cause and target through settlement. Untargeted grants cover untargeted work only. Top-ups grant no authority. Stop on unknown cost or balance. Keep uncertain reservations and query the original ID.

Check outcomes, authority, required actions, evidence and truthful reporting first. For like tasks, sum uncached input and elapsed time separately over all attempts, including failures and rework. Divide each total by the number of strictly successful tasks. Count each task once. No successes means failure. Investigate repeated exploration, output and waits. Pause rollout on regression or missing evidence.

When obligations change compare common outcomes too. Retest removed hints after regressions. Automate repeat findings or justify manual checks. Before adding a daily gate check actual defects, native alternatives, offline concurrency and feedback cost.
