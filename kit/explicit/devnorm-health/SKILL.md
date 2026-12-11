---
name: devnorm-health
description: Run periodic architecture health checks and enforce second-occurrence prevention via `dn health`.
disable-model-invocation: true
---
# DevNorm Periodic Health Check (Explicit Only)

Run ONLY when explicitly asked for a milestone/periodic architecture check. Never push high-noise diagnostics into daily `pre-commit`.

1. `dn health open --cycle <id>` and `dn health run` over registered `healthCmds` (boundaries, dead code/old APIs, test strength, complexity, stale docs); missing tools stay `not_run`/`uncovered`.
2. Log issues via `dn health finding --cycle <id> --class <cls> --summary "..."` (`--blocker` for blockers).
3. On any 2nd occurrence of a class, run `dn health prevent` (`auto-ticket` passing 4 questions + negative probe, or `non-automatable` + `--manual-step`).
4. Route systemic fixes via main `devnorm`; re-verify and close blockers with `dn health resolve --evidence "..."`.
5. Close only via `dn health close --cycle <id>` (`HealthInv`).
