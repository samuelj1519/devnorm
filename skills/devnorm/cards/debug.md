# Debug & Root Cause

- Contain active impact first within authority; preserve the failing sample, raw command, exit code, and state.
- Trace from failure entrypoint to the earliest point of divergence and inspect sibling callers relying on the same invariant.
- Test at least two competing causes with the cheapest distinguishing observation. Start from the user's actual first action. A preliminary check may itself change state.
- Distinguish real product regressions from environment/sandbox failures; record environment blocks as `not_run` / pending.
- Prefer removing the cause of recurrence. A local fix may cover every entry. Give temporary containment an owner and an exit condition.
- For serious incidents explain why the defect escaped, spread or defeated earlier measures. Keep evidence in the task. Link systemic follow-up via health.
- Replay the failure and a valid neighbor. Protect tests with `dn gate commit` when committing or `dn guard tests` separately. Never weaken tests. After 2 failed repairs under one hypothesis, challenge the premise and escalate to `formal` with prior review. Use `--regression` or `--failed-attempts 2` as applicable. For tracked attempts see `dn route --help` (`--repair`).
