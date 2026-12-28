# Debug & root cause

- Contain active impact first within authority. Preserve the failing input, exact command, exit code and state.
- Trace from the real failure entrypoint to the earliest divergence and inspect sibling callers relying on the same invariant.
- Compare at least **two competing** hypotheses with a cheap discriminating check before editing. Do not guess-and-patch.
- Separate real regressions from environment/sandbox failures; record blocked checks as `not_run` / pending and say when to resume the blocked check on its original target.
- Prefer removing the cause of recurrence over special-casing one symptom. Give any temporary containment an owner and exit condition.
- Replay the failing case and a valid neighbor after the fix. Protect tests with `dn guard tests` or `dn gate commit`. Never weaken assertions or add `.skip`.
- **Circuit breaker**: after **2 failed repairs** under one hypothesis, stop patching, challenge the shared premise, and escalate to `formal` design verification and review (`dn route --task "<summary>" --area debug --failed-attempts 2`). Use `--regression` for confirmed regressions.
