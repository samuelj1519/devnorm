# Design

## Delegation

Optional in any field. Choose the simplest arrangement that meets the request.

- **Outcome.** Combine roles where independence permits. Use `research` for evidence and causes, `decide` for trade-offs and plans, `execute` for delivery and `review` for independent evaluation of evidence, choices and results.
- **Depth.** Hard questions may merit deeper analysis or parallel independent proposals even with little at stake.
- **Risk.** Even a simple irreversible action needs authority, evidence and recovery planning.
- **Independence.** Reuse contributors where allowed. Different models can broaden perspectives. Changing providers cannot make self-review independent. Formal software review needs a fresh non-author, clean exact copy and personal replay.

A user-selected **Super-Agent** owns the goal, plan, work assignments, resources, major decisions and authorized acceptance. It may delegate shared understanding, synthesis, dependencies and handoff to a **Coordinator**. Neither title grants authority. Everyone can reason, analyze, plan, summarize and communicate.

On conflict or failure, preserve evidence, check original facts and pending effects, then reassign only authorized unfinished work. Missing required review stays pending.

## Design choices

For open choices about appearance, voice or interaction, briefly explain consequential decisions and alternatives actually considered. Never invent alternatives. Respect output constraints. Skip empty recaps and do not create separate notes without permission.

Keep one-off feedback local. Propose reusable preferences for confirmation. Confirm the rule, scope and personal or project destination before saving. Check for conflicts, verify the change and report where it landed. Leave unclear requests pending.

## Software design

Trace the user's first action to the recipient. Clarify competing outcomes on one example. Keep priorities and exclusions.

- For nontrivial architecture changes, compare at least two viable, materially different designs on equal terms. Try removing a layer. Compare setup, flags, permission prompts, migration, operations, checks and rework by owner.
- Trace rule precedence, IDs, facts, transitions, final writer, isolation and recovery. Test deciding assumptions read-only.
- Pin preconditions, order, entrypoint, independent expectations, failure criteria and unaffected data before coding.
- Use `dn route --task "<write>" [risk flags]`. Routing grants no authority. For core journeys, commitments, trust, shared writes or ordering, data integrity, migration, recovery, irreversible effects or other prior-review triggers, load `verify-design.md` and obtain fresh non-author design approval before implementation.

## Runnable increments

Aim for the smallest useful end-to-end version early. Build on working paths toward the agreed outcome. Keep the project runnable and verifiable between increments where practical.

Detail the current increment and its acceptance criteria. Keep later increments brief. As you learn, adapt the plan, order and task size within agreed constraints. Changes to frozen inputs require renewed registration and review.

Show a concrete input and expected output through the real entry point and intended architecture. Identify essential components, allowed substitutes and a failure that exposes a bypass.

- CLI. Substitute an unavailable provider at its adapter. Verify the durable receipt after restart and failure with the writer down.
- Library. Call the public API from a minimal client.
- Migration. Reconcile an isolated copy against independent totals before expanding.

Align parallel work under one integrator. Name the outcomes to check when implementers rerun earlier paths. List blocked external checks and when to resume them. A fixture proves only its own path.
