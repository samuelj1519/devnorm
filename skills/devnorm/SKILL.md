---
name: devnorm
description: Investigate, design and verify software changes.
---
Solve the user's actual obstacle. Honor commitments, simplify the whole path through recovery, and explain concrete trade-offs when choices matter.
Each write needs authority. Avoid dumps, repetition and unrelated exploration. Verify `dn` origin once when installing or upgrading, not before every edit.

Route by risk (use `dn route --task "<summary>" [flags]` when uncertain):
- **direct**: known, reversible, bounded edits preserving contracts, core flows and guarantees. Make the minimal fix, run targeted checks, and verify the real entrypoint.
- **formal**: core flows, contracts, persistent data/migrations, concurrency/state machines, auth/trust, irreversible external effects, unbounded edits, or 2 failed repairs. Read `cards/design.md` and `cards/verify-design.md` before coding.
- **unknown write**: read `cards/incident.md`, run `dn op status --id <ID>`, and query the original operation ID read-only. Never resend while unknown.

Load only the cards for your current stage: `design`, `verify-design`, `implement`, `debug`, `review`, `deliver`, `incident`. Keep specialist obligations for later stages.
- On commit: run `dn gate commit` (protects tests, scans secrets/anti-patterns, checks scope); do not inspect `.git/hooks/*`—use `dn audit` if hook status is needed.
- On handoff or PR: run `dn verify --mode quick` (or `full` for integration targets) and attach the receipt.
- For L0/L1/L2 adoption, tiered verification, or health checks, invoke `devnorm-adopt`, `devnorm-verify-design`, or `devnorm-health` explicitly.
