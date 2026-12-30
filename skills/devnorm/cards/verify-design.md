# Design verification

Before coding, choose the cheapest method that can disprove the critical invariant. Required prior review still applies.

- Discrete rules — exhaust a small reference model or use SMT. Bind it to production by generation or differential tests.
- State and retries — use stateful PBT or deterministic simulation against a reference. Keep minimized counterexamples.
- Ordered protocols — optionally model concurrency, leases, crashes and lost receipts with TLA+ or Quint. Require an **Able-to-fail** mutation. Disable a guard and confirm the invariant breaks.
- External assumptions — run a read-only spike against the actual interface, version, permissions or locks before committing to a design. Reuse valid evidence. Mark blocked probes `not_run`.
- Blind spots — have a fresh non-author red-team the assumptions, denial, failure, recovery, common causes and shifted costs without implementation context. Review the exact plan, architecture, models and tests for product fit, evidence, approvals, coverage and independent expectations at each stage.
- Could a smaller first increment test the same assumptions? Check what must run for real and how to detect shortcuts.

Send one complete design for the reviewed scope with goals, constraints and evidence. Flag changes, impacts and open issues. Tie blockers to requirements. Optional suggestions need no reply or action.

Stop when decisive. Model results cannot establish runtime behavior.
