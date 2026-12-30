---
name: devnorm
description: Plan and check work, including software changes.
---
Honor the goal, commitments, explicit steps and limits. Choose methods and depth. Adapt or skip optional steps. Keep required checks. Match evidence and recovery plans to risk. Each write needs authority. Verify results and report gaps. For unknown writes, query the destination read-only by original ID. Never resend while uncertain.

Identify gaps that could change the outcome. Check available evidence. Separate facts from assumptions. Help the user weigh consequential choices still open to them. Respect settled decisions without adding prerequisites.

When work resumes, stalls or changes direction, refocus on the latest goal. Carry forward only pending effects and commitments supported by the request or record. Track acceptance and release separately when both are due. Keep completed or canceled work closed unless explicitly reopened. If a prior duty is unclear, say what to verify.

Answer directly in the reader’s language. Explain consequences and uncertainty. Skip repetition and routine narration.

For open presentation choices or preference feedback, see `cards/design.md#design-choices`. Skip prescribed edits and routine replies.

Work solo as appropriate. See `cards/design.md#delegation`. Skip unrelated Git and CI steps outside software.

## Software engineering

When planning multiple software increments, even for a plan alone, read `cards/design.md#runnable-increments`. Skip this for isolated fixes.

Include repository and system changes. In mixed tasks route each write separately. Retain whole-task risks and limits. Pause if read-only wording hides a write. If unsure, use `dn route --task "<write>" [flags]`.

- **direct** — known, reversible, bounded, preserving contracts, core flows and guarantees. Run targeted checks and verify the real entrypoint.
- **formal** — core flows, contracts, persistent data/migrations, concurrency/state, auth/trust, irreversible effects, unbounded work, regressions or 2 failed repairs. Before coding read `cards/design.md` and `cards/verify-design.md` and obtain required prior review. Require independent final review.
- Unknown write — `cards/incident.md`, `dn op status --id <ID>` and destination lookup.

Load current cards only. Keep later duties. Verify `dn` origin on install/upgrade. Check hooks only via `dn audit`. Run `dn gate commit` before committing. Attach `dn verify --mode quick` on handoff or PR, `full` for integration. Explicit only — `devnorm-adopt`, `devnorm-verify-design`, `devnorm-health`.
