# Troubleshoot DevNorm

[Common problems](#common-problems) · [Upgrade and recover](#upgrades-and-recovery) · [Host checks](#host-checks) · [Remove](#remove-an-installation)

## Common problems

| What you see | What to check next |
| --- | --- |
| `dn` is missing or capabilities disagree | Stop writes. Keep the original ledger. Restore the complete trusted Kit and repeat the [CLI check](../README.md#quick-start). Verify any replacement's origin **before** executing it. |
| `dn init` failed or skipped a hook | Inspect the configuration, ledger location and both hooks. One hook may already be installed. Preserve existing hooks unless replacement was approved. |
| `existing-ledger` or a missing project identity | Register the original directory with `--state-dir`. Stop on missing state or conflicting identities. Restore the trusted association before continuing. |
| Missing source or Kit tag | Stop release verification. A matching version or file tree alone cannot establish that both tags exist. |
| `incomplete-route-facts` and exit 2 | Investigate read-only and supply the missing facts. |
| Exit 0 but no usable result | Inspect `probe.status` for audit, `checkStatus` for commit, `status` and `uncovered` for health, or `deliveryVerdict` for reports. |

## Upgrades and recovery

Upgrade the four skills and CLI together. Save the original skill paths, `release.json` if available and a copy of any local edits. Use the same installation method and host selection as before. If you installed with the Skills CLI, check `npx skills list -g` for the current source and rerun the [installation](../README.md#quick-start). Check both shared links and any independent copies.

Reopen the host and compare `command -v dn` with the expected executable. Recheck `dn capabilities --json --expect "$SKILL/capabilities.json"`. Review existing Git hooks for absolute paths to earlier installations. The same version can identify different builds. Check protocol, operations, source revision, build kind and CLI SHA-256 against the trusted manifest. Older instructions may omit this check. Keep compatibility checks in project tests.

**Before the first write to a version 8 ledger**, including registration, stop old writers and hooks, close connections, back up the ledger and rehearse on a copy. Wait for exclusive access. Read-only version 7 task and health queries preserve the ledger. The first write backs it up and migrates it transactionally. Old untargeted grants cover only untargeted work.

After interruption check version and integrity. To roll back, stop writes, preserve the new ledger and logs, restore the old version and backup separately, then reconcile new writes before resuming. Use explicit handoff and trusted integration checks across clones and machines.

## Host checks

Check discovery, invocation, command execution and a real task separately for each host version and mode. Mark unobservable results `unknown`. The table describes what to test. A local CLI check cannot establish host compatibility.

### Host configuration and optional hooks

| Host | Configuration or check | Runtime |
| --- | --- | --- |
| Codex | Check automatic discovery of `devnorm`. The three [explicit skills](https://developers.openai.com/codex/skills/) set `policy.allow_implicit_invocation: false` in `agents/openai.yaml`. Test both silence and named calls. | `not_run` |
| Claude Code | Check [explicit invocation](https://code.claude.com/docs/en/skills) in skill frontmatter. Test `Stop` in `hooks/claude-settings.json` and message visibility separately. | `not_run` |
| Cursor IDE and CLI | Test each mode with [hook format version 1](https://cursor.com/docs/agent/hooks) in `hooks/cursor/hooks.json`. | `not_run` |
| Google Antigravity CLI and App | Check actual skill paths and loading separately. | `not_run` |
| Grok | Check discovery, invocation and execution. | `not_run` |
| omp | Check discovery, invocation and execution. | `not_run` |

Review optional host templates before use. Claude’s `post-bash` stores up to 200 command characters locally. Review data exposure first. A missing exit code defaults to 0 and cannot prove success. Bind commands to the checked CLI. A stop event or reminder cannot confirm delivery. Git hooks handle commits and pushes.

## Remove an installation

First identify shared installations and project hooks that still call `dn`. Coordinate their removal or replacement with the project owner. Restore previous hooks from a known backup where applicable. Keep project configuration, evidence and ledgers available for unfinished work.

For a Skills CLI installation, the following command targets all linked hosts. To remove skills from just one host, add `--agent` with its identifier. Review the proposed paths before confirming.

```sh
npx skills remove devnorm devnorm-adopt devnorm-health devnorm-recall -g
```

For a manual installation, remove only the four directories you copied and any CLI link you created. Remove the corresponding shell path setting. Reload the host, then check the skills list and `command -v dn` for another installation.

---

[DevNorm](../README.md) · [Setup](setup.md) · [Tasks](workflow.md) · [Health and repair](health.md)
