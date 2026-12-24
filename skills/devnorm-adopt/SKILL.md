---
name: devnorm-adopt
description: Assess a repository and recommend L0, L1 or L2 DevNorm adoption.
disable-model-invocation: true
---
# Adopt DevNorm (L0 / L1 / L2)

Explicit request only. Leave files, hooks and CI untouched until authorized.

Start with a static audit:

```sh
dn audit --format json
```

Inspect discovery, blind spots, lockfiles, existing hooks, large files, CI and `uncovered` items. Before running `dn audit --probe`, confirm dependencies, side effects and permission to run configured checks (they run in a copy of HEAD and can still reach external resources).

Recommend the smallest tier that solves the team's actual risk:

- **L0 — Zero-config local guardrails** (no `dn init`, no hooks, no repo edits): run `dn guard tests` on diffs and `dn verify --mode quick` before PRs or handoffs. Good for solo work, trials, or repos where you cannot add hooks.
- **L1 — Repo config and Git hooks**: run `dn init --target-branch main --quick "<cmd>" --full "<cmd>"` to write `.devnorm/config.json` and install `pre-commit` (`dn gate commit`) and `pre-push` (`dn gate push --pre-push`). Add optional `antiPatterns`, `secretScan` and `scopeGuard` rules as needed. Use `--no-hooks` if you manage hooks yourself.
- **L2 — Team / CI enforcement**: run `dn gate integrate --base main` (or `dn verify --mode full --base main`), `dn guard tests --base main` and branch protection requiring independent `dn review prep` reviews on formal changes.

Baseline existing debt separately rather than weakening gates to silence old findings. Obtain owner approval for any hook replacement or config change before writing.
