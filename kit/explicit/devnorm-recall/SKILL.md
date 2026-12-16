---
name: devnorm-recall
description: Recover historical task context, budget, and open op IDs for a specified scope.
disable-model-invocation: true
---
# Recover context

Explicit request only. For a task, topic or time limit read only authorized originals. Stop and report missing access, history or evidence.

Use the trusted Kit's `dn handoff --task T1` only with access to project configuration, plan files, working tree metadata, cross-task grant counts and any unbound legacy reviews. Keep those reviews separate. Omit `--task` only for project-wide access.

Prefer full JSON. `--brief` trims task JSON on stdout without limiting reads. Transfer via `--format md` only as needed. Authorize writes and sharing separately.

Report relevant versions, SHAs, budget, blockers, open operation IDs, next owner and action. Check approval scope against current decisions. Query unknown writes by original ID only. Never resend.
