---
name: devnorm-verify-design
description: Run on-demand tiered design verification before implementing high-risk changes.
disable-model-invocation: true
---
# Tiered design verification

Explicit request only. Before coding a high-risk design (core contracts, persistent data/migrations, concurrency, auth/trust, retries, or irreversible external effects), pick the cheapest verification tier capable of falsifying the design's core invariant.

1. **Name the invariant and failure mode**: state what must never happen, the triggering inputs or interleavings, and what runtime boundary enforces it. Stop if one concrete counterexample already settles the design.
2. **Select the lowest sufficient tier**:
   - **Tier 1 — Executable reference model or SMT (Z3)**: pure state/policy tables and discrete rules. Enumerate all combinations exhaustively or check satisfiability; bind implementation to the model via codegen or differential tests.
   - **Tier 2 — Stateful PBT or DST**: state machines, parsers, caches and retry logic. Use `fast-check`, `Hypothesis`, `proptest`, or deterministic simulation testing against a tiny oracle; save failing shrunk traces as tests.
   - **Tier 3 — Optional Quint / TLA+ protocol check**: distributed workflows, leases, crashes and lost receipts. Require an **Able-to-fail** mutation run (disable a guard and confirm TLC/Quint finds a counterexample) before trusting a green check.
   - **Tier 4 — Minimal read-only real-env spike**: external APIs, CLIs, permissions, versions and locks. Run the smallest read-only probe against the real surface; record blocked probes as `not_run`.
   - **Tier 5 — Fresh-session adversarial red-team review**: run a separate non-author session with only the request, constraints and proposed design to hunt for blind spots, missing deny/failure/recovery paths, and shifted costs.
3. **Report honestly**: separate proven model properties, bounded explorations, observed real-environment behavior and `not_run` gaps. List trusted assumptions and what would invalidate the result. Do not edit production code until blocking design flaws are resolved.
