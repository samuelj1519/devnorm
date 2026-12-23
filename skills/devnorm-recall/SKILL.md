---
name: devnorm-recall
description: Trace why a decision was made, what superseded it and when to reconsider.
disable-model-invocation: true
---
# Trace a decision

Explicit request only. Resume ordinary work with `devnorm`. For the requested task, topic or period, read only authorized originals. Trace the original goal, trade-off and assumptions to the latest applicable decision. Separate proposals from approvals. Cite decisive versions and sources. Say what changed, what would reverse the choice and what remains disputed or unknown. Stop when answered or access runs out. Past approval grants no new authority.

Use the trusted Kit's `dn handoff --task T1` only with access to project configuration, plan files, working tree metadata, cross-task grant counts and any unbound legacy reviews. Keep those reviews separate. Omit `--task` only for project-wide access.

Prefer full JSON. `--brief` trims output only. Authorize writes and sharing separately.

Include relevant SHAs, budget, blockers, open operation IDs, owner and next action. Query unknown writes by original ID only. Never resend.
