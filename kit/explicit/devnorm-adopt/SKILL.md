---
name: devnorm-adopt
description: Audit a legacy repo, trim over-engineered gates, and plan vertical-slice DevNorm adoption.
disable-model-invocation: true
---
# DevNorm Legacy Adoption (Explicit Only)

Run ONLY when explicitly asked to adopt DevNorm in an existing repo. Never mutate files, hooks, or CI during audit.

1. Run read-only `dn audit --format json` (add `--probe` once commands exist; symlinks `node_modules`) for Git, hooks, lockfiles, `test-guard`, CI, and isolated-tree facts.
2. Score legacy gates on 4 questions (real bugs? native-replaceable? offline/worktree-safe? worthwhile?) into keep / CI-only / retire; removals need decision-maker approval.
3. Freeze static debt in baselines; list zero-test areas, unsupported languages, missing hooks, and large blobs in `uncovered` / `not_run`.
4. Draft ≤1-page `AGENTS.md`, `.devnorm/config.json`, and 3–5 vertical slices.
5. Hand off edits to `devnorm` (`dn route` → prior review → slices → review → `dn gate`).
