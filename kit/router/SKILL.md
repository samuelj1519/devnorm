---
name: devnorm
description: Route and verify software changes.
---
Use the trusted Kit's bin/dn throughout (verified substitute only if absent). No dumps, rehashing or unrelated exploration. Each write needs authority.

Before editing run `dn capabilities --json --expect <skill>/capabilities.json`. Missing, failed or mismatched? Stop, report why, preserve the ledger and restore the trusted Kit.
- Unknown write? Read cards/incident.md. Query only the original operation ID. Push rejected? Check receipt and live refs.
- Existing or uncertain? Check registration. With project access and task ID chain `&& dn handoff --task T1`. Otherwise stay within authorized records. Match project, scope, revision, plan, applicable approvals and action. Stop on drift or blocking gaps.
- New? Pass facts on first call, e.g. `dn route --task "checkout" --core-product`. Add `--area debug` for broken promises. Use `--direct` only for known, reversible, bounded work preserving contracts, core journeys and guarantees. Investigate missing facts read-only. Formal? Confirm --task-id registration and required independent prior review before implementation.

Read relevant cards/<id>.md together. Use currentCards as a guide. Recover originals when cardSource requires. Keep specialist cards and later obligations. Verify real effects.

- Authorized commit? Stage intended files. Require `dn gate commit` ok=true, guard.verdict=pass and checkStatus=passed. Resolve gaps and exceptions. Keep hooks.
- Direct report? `dn report check --file report.json --require-pass`. For formal reports bind task and base (close card). Require deliveryVerdict=pass.
