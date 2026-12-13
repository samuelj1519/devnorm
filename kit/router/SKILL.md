---
name: devnorm
description: Route and verify software changes.
---
Use the trusted Kit's bin/dn throughout (verified copy only if absent). No dumps, duplicate hashing or unrelated exploration. Each write needs authority.

Before editing, run `dn capabilities --json --expect <skill>/capabilities.json`. Missing, failed or mismatched? Stop, report which, preserve the ledger and restore the trusted Kit.
- Unknown write? Read cards/incident.md. Query only the original operation ID. Push rejected? Check receipt and live refs.
- Task ID or uncertain registration? Chain the check with `&& dn handoff --task T1 --brief`. Match project, scope, revision, plan, applicable approvals and action. Stop on drift or gaps blocking that action.
- New? Run `dn route --task "summary" --brief` with facts. Use `--direct` only if known, reversible, bounded and no contract, core journey or guarantee changes. Investigate missing facts read-only. Formal? Confirm --task-id registration and any required independent prior review before implementation.

Read cards/<id>.md for currentCards together. Keep specialist cards and remaining cards for their stages. Verify real effects. Stage intended changes, run dn guard tests and dn gate commit. Require deliveryVerdict=pass from dn report check --file report.json.
