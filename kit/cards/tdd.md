---
id: tdd
rules: [test-protection]
sources: [standard/1-工程原则.md, standard/2-任务与协作流程.md]
synced: 1.2.0-b
---
# Conditional TDD

Apply when business rules are clear or a defect is cheaply reproducible (do not force unit-first on exploratory UI or throwaway spikes).

1. Write one minimal failing test from the independent business expectation (prefer property-based or differential tests for parsers, state machines, rule engines, and rewrites).
2. Confirm it fails for the **target behavior**—environment/setup errors do NOT count as red.
3. Write the smallest implementation to turn it green while preserving all existing protections.
4. Refactor only with tests green; re-run affected checks and verify real end-to-end behavior.
5. Rework and failures share the task budget (`dn budget`); pause at limit rather than looping blindly.
