# Design

Trace one task from first action to recipient. Keep priorities and avoid forbidden effects. Goal unclear? Contrast outcomes on one input without writing.

Before choosing, verify assumptions that could rule out a design. Reuse applicable evidence. If needed, run a minimal check. Defer only choices lacking evidence. Trial code needs authorization and any required prior review.

- Slice end-to-end. For major changes compare two viable designs on equal terms. Start with removal or reuse. What does each addition enable or protect? Weigh migration, operation, checks and rework by owner over time. Explain the design and trade-offs.
- Trace rules, conflicts and precedence to owners. Map stable IDs, facts vs views, legal transitions, final writer, trust, isolation and recovery. Resolve ambiguous signals read-only. Bind models by generation or differential tests.
- Pin setup, order, real entrypoint, independent expectation, stage, target and required checks per critical behavior.
- Register facts on the task branch, e.g. `dn route --task checkout --core-product --task-id T1 --plan-file plan.md --target-ref refs/heads/main`. For multiple inputs or declared checks use `--plan-set plan.json`. For pushes add `--remote origin`. Match taskId, routeRevision, planSha256 and require `taskRoutePersisted=true`. Await required prior review.
