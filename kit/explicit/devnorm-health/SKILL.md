---
name: devnorm-health
description: Run periodic architecture checks and prevent repeat failures.
disable-model-invocation: true
---
# Periodic health

By request only. Keep noisy checks out of pre-commit.

1. `dn health open --cycle C`, then `dn health run` for `healthCmds`. Report missing checks as `not_run` or `uncovered`.
2. `dn health finding --cycle C --class K --event E --summary "..."`. Reuse K per rule, E per incident. Flag blockers with `--blocker`. See `dn health --help` for scope and coverage.
3. On recurrence retest prior safeguards. Check defect, native alternatives, offline concurrency and cost. Register `dn health prevent --class K --kind auto-ticket --ref T` or justify `--kind non-automatable` in `--ref` with steps and exit criteria in `--manual-step`.
4. Route fixes via `devnorm`. Verify rejection reason and legal case. `dn health resolve --cycle C --finding F --evidence "..."` records disposition only.
5. `dn health close --cycle C` enforces `HealthInv`. Check pending owners, dates and revisions in `dn health status`.
6. Optional `dn health feedback` prints a local draft. Redact and obtain approval for exact text and destination before sharing.
