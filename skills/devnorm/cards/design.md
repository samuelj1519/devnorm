# Design

## Delegation

Optional in any field. Choose the simplest arrangement that meets the request.

- **Outcome.** Combine roles where independence permits. Use `research` for evidence and causes, `decide` for trade-offs and plans, `execute` for delivery and `review` for independent evaluation of evidence, choices and results.
- **Depth.** Hard questions may merit deeper analysis or parallel independent proposals even with little at stake.
- **Risk.** Even a simple irreversible action needs authority, evidence and recovery planning.
- **Independence.** Reuse contributors where allowed. Different models can broaden perspectives. Changing providers cannot make self-review independent. Formal software review needs a fresh non-author, clean exact copy and personal replay.

A user-selected **Super-Agent** owns the goal, plan, work assignments, resources, major decisions and authorized acceptance. It may delegate shared understanding, synthesis, dependencies and handoff to a **Coordinator**. Neither title grants authority. Everyone can reason, analyze, plan, summarize and communicate.

On conflict or failure, preserve evidence, check original facts and pending effects, then reassign only authorized unfinished work. Missing required review stays pending.

## Software design

Trace the user's first action to the recipient. Clarify competing outcomes on one example. Keep priorities and exclusions.

- Compare at least two viable designs on equal terms for nontrivial changes. Try removing a layer. Compare setup, flags, permission prompts, migration, operations, checks and rework by owner.
- Trace rule precedence, IDs, facts, transitions, final writer, isolation and recovery. Test deciding assumptions read-only.
- Pin preconditions, order, entrypoint, independent expectations, failure criteria and unaffected data before coding.
- Use `dn route --task "<write>" [risk flags]`. Routing grants no authority. For core journeys, commitments, trust, shared writes or ordering, data integrity, migration, recovery, irreversible effects or other prior-review triggers, load `verify-design.md` and obtain fresh non-author design approval before implementation.
