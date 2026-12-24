# Tiered design verification

Match verification depth to the failure mode before writing production code. Run only the cheapest tier that can disprove the design's core invariant.

1. **Executable reference model or SMT (discrete rules/policies)**: write a small pure model (e.g. TypeScript table) and check all combinations exhaustively or with Z3. Bind runtime code to the model via codegen or differential tests.
2. **Stateful PBT or DST (state machines/retries)**: drive random command sequences with `fast-check`, `Hypothesis`, or `proptest` (or deterministic simulation testing) against a simple reference model. Retain minimized counterexamples as regression tests.
3. **Optional Quint / TLA+ (distributed/multi-repo protocols)**: model concurrency, leases, crashes and lost receipts only when ordering matters. Run a mandatory **Able-to-fail** mutation check (disable one guard and confirm the invariant breaks) so the spec cannot pass vacuously.
4. **Minimal read-only real-env spike (external assumptions)**: probe the real API, CLI, version, permissions or lock behavior read-only before committing to a design. Reuse existing evidence; mark blocked probes `not_run`.
5. **Fresh-session adversarial red-team (blind spots)**: ask a non-author session with no implementation context to attack assumptions, missing deny/failure/recovery paths, shared failure modes, and shifted costs.

Stop when the decisive invariant is covered or falsified. Never mistake a green model check for observed runtime behavior.
