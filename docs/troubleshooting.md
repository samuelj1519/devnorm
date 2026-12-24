# Troubleshoot DevNorm

[Common problems](#common-problems) · [Upgrade to v2.0](#upgrade-to-v20) · [Host checks](#host-checks) · [Remove](#remove-an-installation)

## Common problems

| What you see | What to check next |
| --- | --- |
| `dn` is missing or capabilities mismatch | Restore the complete trusted Kit and rerun [the CLI check](../README.md#quick-start) (`protocolVersion=2`). Verify any substitute's origin before executing it. |
| `dn init` failed or skipped a hook | Inspect `.devnorm/config.json` and both hook files in `git rev-parse --git-path hooks`. Preserve existing hooks unless replacement is approved. |
| `incomplete-route-facts` (exit 1) | Investigate read-only and supply the missing risk flags, or pass `--direct` only after confirming all 6 direct-path facts. |
| Exit `0` with incomplete result | Inspect `probe.status` for `audit`, `checkStatus` for `gate commit`, `status` and `uncovered` for `health run`, or `verdict` for `verify`. |
| `dn op record` returns `op-id-conflict`, `op-already-terminal` or `invalid-op-transition` | Do not mint a new ID to bypass an active or unknown op. Run `dn op status --id <ID>` and verify the real destination state first; mint a new ID only for an authorized retry after confirmed `failed`. |
| `dn review prep --cleanup` refuses to remove a directory | It only removes linked non-main Git worktrees reported by `git worktree list --porcelain`. Check the exact path. |
| Unexpected `secret-scan` or `anti-pattern` finding | Redact real secrets and rotate if committed. For verified exceptions use `allowPaths`/`allowPatterns` in `.devnorm/config.json` or `// devnorm-ignore: <rule-id> <reason>`. |

## Upgrade to v2.0

DevNorm 2.0 is a clean break: it removes the SQLite task ledger, static host regex hook templates (`claude-settings.json`, `hooks/cursor/hooks.json`) and `devnorm-recall`.

1. Upgrade all four skills (`devnorm`, `devnorm-adopt`, `devnorm-verify-design`, `devnorm-health`) and `bin/dn` together. If you used the Skills CLI, inspect `npx skills list -g` and reinstall from the approved source.
2. Remove obsolete keys (`roles`, `requireReleaseReview`, `releaseReview`, `hooksInstalled`, `reuseFull`) from `.devnorm/config.json`.
3. Re-run `dn capabilities --json --expect "$SKILL/capabilities.json"` and confirm `protocolVersion=2`.
4. Check local Git hooks for stale absolute paths pointing at an older build directory.
5. For any in-flight external operations previously tracked elsewhere, preserve their original IDs and record current verified states in `dn op` if needed.

## Host checks

Verify discovery, explicit invocation, command execution and one real task separately for each host version you use. Mark unobservable checks `unknown` or `not_run`.

| Host | What to verify | Runtime |
| --- | --- | --- |
| Codex | Automatic discovery of `devnorm`; explicit-only `policy.allow_implicit_invocation: false` in `agents/openai.yaml` for the other three skills. | `not_run` |
| Claude Code | Frontmatter `disable-model-invocation: true` honored for `devnorm-adopt`, `devnorm-verify-design`, `devnorm-health`; `dn` reachable from shell tool. | `not_run` |
| Cursor IDE and CLI | Skill discovery and shell execution of `dn guard tests` and `dn verify`. | `not_run` |
| Google Antigravity CLI and App | Skill paths loaded cleanly and `devnorm` router followed on a direct vs formal task. | `not_run` |
| Grok | Discovery, invocation and CLI execution. | `not_run` |
| omp | Discovery, invocation and CLI execution. | `not_run` |

Git hooks handle commit and push enforcement independently of host-specific hook configs.

## Remove an installation

First inspect project hooks that still call `dn` and coordinate removal or replacement with the project owner. Keep `.devnorm/config.json` and any `ops.jsonl` receipts if open work references them.

With the Skills CLI (add `--agent <id>` to target one host):

```sh
npx skills remove devnorm devnorm-adopt devnorm-verify-design devnorm-health -g
```

For a manual install, delete only the four copied skill directories and any CLI symlink or `PATH` entry you added, then reload the host and verify `command -v dn`.

---

[DevNorm](../README.md) · [Setup](setup.md) · [Tasks](workflow.md) · [Health checks](health.md)
