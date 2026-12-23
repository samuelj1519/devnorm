---
name: devnorm-adopt
description: Assess one real workflow and propose the smallest useful DevNorm adoption change.
disable-model-invocation: true
---
# Assess project adoption

Explicit request only. Use the trusted Kit's `bin/dn`.

Start with static `dn audit --format json`. Leave files, hooks and CI untouched. Check discovery, blind spots, lockfiles, hooks, large blobs and CI. Report blockers, `uncovered` and `not_run`. The 120-line warning is diagnostic.

Before `--probe`, verify working configuration, dependencies, side effects and permission to execute all configured checks. A HEAD archive can link dependencies and allow external writes.

Follow one real request. Can a newcomer find the decisive constraint, use the supported path from its real start and check what the recipient gets? Recommend the smallest correction at the source, or none if covered. For an unresolved choice, identify existing evidence worth revisiting and its cost.

Baseline debt. Assess gates by real defects, native alternatives, offline concurrency and cost. Reductions require owner approval of the exact change, equivalent protection and recovery.

Route authorized edits via `devnorm` and `dn route`. Follow applicable prior review. Authorize `dn init` and hook replacement separately.
