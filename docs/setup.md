# Connect a project

Use the same [verified CLI](../README.md#quick-start) for audits, checks and hooks. Start read-only and pick the smallest adoption tier that fits the project.

## Adoption tiers (L0 / L1 / L2)

| Tier | Changes required | What you get |
| --- | --- | --- |
| **L0 — Zero config** | None (no `dn init`, no hooks) | Run `dn guard tests` on diffs and `dn verify --mode quick` before PRs or handoffs. |
| **L1 — Repo config & hooks** | `.devnorm/config.json` + local Git hooks | Automated `pre-commit` (`dn gate commit`) and `pre-push` (`dn gate push --pre-push`) with test protection, anti-pattern warnings, secret/private-path scanning and optional scope limits. |
| **L2 — CI & team gates** | L1 + CI workflow & branch protection | Enforced `dn gate integrate --base main` (or `dn verify --mode full --base main`) and `dn guard tests --base main` plus independent `dn review prep` reviews on formal changes. |

## Inspect the repository (read-only)

Run a static audit inside the target Git repository. It reports configuration, hooks, large files, CI coverage and gaps without running project commands.

```sh
dn audit --format md
```

Missing configuration and a probe marked `not_run` are expected on a new repo. For an L0 trial, stop here and run `dn guard tests` or `dn verify --mode quick --cmd "bun test"` whenever you want checks.

## Enable L1 (config and Git hooks)

Project checks unpack a Git tree with `tar`. Integration checks require Git with `git merge-tree --write-tree`. Commands passed to `--quick`, `--full` or `--commit` split on whitespace; wrap pipelines or multi-step checks in a project script such as `bun run check`.

**This step writes files.** Inspect existing hooks first. Add `--no-hooks` if you manage Git hooks yourself.

```sh
dn init --target-branch main --quick "bun test" --full "bun test"
```

1. Check `ok`, `configAction`, `installedHooks` and `skippedHooks`. Use `--update-config` to update specific keys without overwriting unrelated settings, and `--force-hooks` only with approval to replace existing hooks.
2. Run `dn audit` to verify effective `commitCmd`, `quickCmd` and `fullCmd`. Run `dn audit --probe` only when **all** configured commands and side effects are approved (they run in a copy of HEAD but can still reach external resources). Require `probe.status=passed` and inspect `blockers` and `uncovered`.
3. Exercise hooks on a disposable branch and commit the approved `.devnorm/config.json`.

### Optional `.devnorm/config.json` v2 keys

```json
{
  "commitCmd": ["bun", "run", "format:check"],
  "quickCmd": ["bun", "test"],
  "fullCmd": ["bun", "run", "verify:tree"],
  "healthCmds": [{ "name": "tests", "cmd": ["bun", "test"] }],
  "allowFile": "verification/test-guard-allow.json",
  "targetBranches": ["main"],
  "antiPatterns": { "mode": "warn" },
  "secretScan": { "enabled": true, "allowPaths": [], "allowPatterns": [] },
  "scopeGuard": { "allowPaths": [], "maxFiles": 25 }
}
```

- `antiPatterns.mode`: `"off"`, `"warn"` (default) or `"error"`. Flags newly added assertionless tests, tautological/mock-only tests and silent empty `catch {}` blocks.
- `secretScan`: scans added lines for API keys, tokens, PEM private keys and local private paths. Supports `allowPaths`, `allowPatterns` and inline `// devnorm-ignore: secret-scan <reason>`.
- `scopeGuard`: optional path allowlist (`Bun.Glob` patterns) and `maxFiles` budget for bounded diffs.

## Verify the connection

In a disposable clone with a task branch:

1. Stage a harmless edit and run `dn gate commit`. Confirm `ok=true`, `guard.verdict=pass` and `checkStatus=passed`.
2. Delete one assertion from a recognized test, stage it and confirm `dn gate commit` rejects it for `assertion-decrease`. Restore the test in both the working tree and index.
3. Run `dn verify --mode quick --format md` and inspect the generated receipt (`headSha`, `guard`, `check`, `uncovered`).

Keep the CLI and skills in a stable location. Check `git rev-parse --git-path hooks` before removing a temporary build referenced by local hooks.

---

[DevNorm](../README.md) · [Tasks](workflow.md) · [Health checks](health.md) · [Troubleshooting](troubleshooting.md)
