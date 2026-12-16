---
name: devnorm-health
description: Inspect project health, run approved checks or manage recurring findings.
disable-model-invocation: true
---
# Periodic health

Explicit request only. Use the trusted Kit's `bin/dn`.

- Inspect with `dn health status` and stop.
- `dn health run` executes project `healthCmds`. Verify permission and effects first. Report `not_run` and `uncovered`.
- Before authorized writes require `dn capabilities --json --expect <skill>/capabilities.json` against the main skill. Keep isolated findings in the task. Route fixes via `devnorm`.

For systemic issues reuse an open cycle or `dn health open --cycle C`. Record `dn health finding --cycle C --class K --event E --summary "..."`. Reuse K per rule, E per incident. Flag blockers with `--blocker`.

On recurrence retest prior safeguards. Check defects, native alternatives, offline concurrency and cost. Keep noisy checks out of pre-commit. Register `dn health prevent --class K --kind auto-ticket --ref T` or justify `--kind non-automatable` in `--ref` with steps and exit criteria in `--manual-step`.

Verify each revision against the original failure and a valid case. Check activation separately. `dn health resolve --cycle C --finding F --evidence "..."` records disposition only. `dn health close --cycle C` enforces `HealthInv`. Check pending owners, dates and revisions.

Optional `dn health feedback` drafts offline. Redact and obtain approval for exact text and destination before sharing.
