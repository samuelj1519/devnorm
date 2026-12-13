---
name: devnorm
description: Route and verify software changes.
---
Unknown write? Read cards/incident.md. Query original op ID.
Push rejected? Read receipt + live refs.

Use trusted Kit bin/dn (verified copy only if absent). No dumps. `dn capabilities --json --expect <skill>/capabilities.json` checks CLI hash. Fail? Stop, keep ledger, restore Kit.
Task ID/unclear registration? Add `&& dn handoff --task T1`. Match scope/plan/approval.
New? `dn route --task "summary"` with facts. `--direct` only if known, reversible, bounded, no contract/core flow/guarantee changes. Read listed cards. Formal? Verify --task-id registration & required independent prior review.

Verify. To commit, stage, dn guard tests, dn gate commit. Require deliveryVerdict=pass from dn report check --file report.json.
