---
name: devnorm-health
description: Run periodic architecture checks and prevent repeat failures.
disable-model-invocation: true
---
# Periodic health

By request only. Keep noisy checks out of pre-commit.

1. `dn health open --cycle C` then `dn health run` for `healthCmds`. Missing tools stay `not_run`/`uncovered`.
2. `dn health finding --cycle C --class K --summary "..."`. Reuse K for the same violated rule. Add `--blocker` for blockers.
3. On each recurrence retest prior safeguards. Find missed cases. Use `dn health prevent --class K --kind auto-ticket --ref T` after checking defect, native alternatives, offline concurrency and cost. If automation is infeasible use `--kind non-automatable`, justify in `--ref` and give steps and exit criteria in `--manual-step`.
4. Route systemic fixes via `devnorm`. Check the rejection reason and a valid case. Run `dn health resolve --cycle C --finding F --evidence "..."` with results.
5. `dn health close --cycle C` enforces `HealthInv`.
