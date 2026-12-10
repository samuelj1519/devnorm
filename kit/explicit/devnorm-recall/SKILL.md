---
name: devnorm-recall
description: Recover historical task context, budget, and open op IDs for a specified scope.
disable-model-invocation: true
---
# DevNorm Context Recovery (Explicit Only)

Run ONLY when the user explicitly requests historical context recovery for a named project, topic, or timeframe.
1. Read only the authorized task record, git history, or `dn` state for the requested scope—never broaden access.
2. Output: pinned version/SHA, remaining budget, active blockers, open/unknown op IDs, and concrete next owner/step.
3. Missing history store or permission → report exact gaps and stop.
