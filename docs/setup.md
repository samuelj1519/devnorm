# Connect a project

Use the same [verified CLI](../README.md#quick-start) for the audit, registration and checks. Run the static audit first to decide whether registration would help.

## Inspect the repository

Start in the target Git repository. A static audit reports configuration, Git hooks and gaps without running the project's checks.

```sh
dn audit --format md
```

On a new project, missing configuration and a probe marked `not_run` are expected. If you only need an assessment, stop here.

## Register the project

Check the tools for the operations you plan to use. Project checks use `tar` to unpack a Git tree. Integration requires Git with `git merge-tree --write-tree` support. The example assumes a project with working Bun tests.

**This step writes files.** Check existing hooks and [ledger upgrades](troubleshooting.md#upgrades-and-recovery) first. Choose a stable project ID, a persistent state directory outside the checkout and the actual integration branch. Use approved offline checks that work without `.git`. Options such as `--quick` split on whitespace. Put pipelines or multi-step checks in a project script, such as `bun run check`.

The example assumes permission to register the project and install Git hooks. If you manage your own hooks, add `--no-hooks` to keep them. Registration still writes configuration and state. If hooks are absent, report that gap. A delivery report cannot pass while required hook coverage is missing.

```sh
dn init --project-id demo --state-dir "$HOME/.local/state/devnorm/demo" \
  --target-branch main --quick "bun test" --full "bun test"
```

1. Check `ok`, `configAction`, `ledger`, `installedHooks`, `skippedHooks` and `hooksInstalled`. A failed setup can leave partial changes. [Inspect them before retrying](troubleshooting.md).
2. Run `dn audit` to check the effective `commitCmd`, `quickCmd` and `fullCmd`. Existing values can survive setup. Run `dn audit --probe` only when **all** commands and effects are approved. Commands come from your working tree and run in a copy of HEAD. They can still write outside it. Even on exit 0, require `probe.status=passed` and inspect `probe.results`, `blockers` and `uncovered`.
3. Check that local participants and hooks find the same ledger. Exercise the installed hooks on a disposable branch. Review and land the approved `.devnorm/config.json` on the target baseline before registering a formal task.

### Existing settings and project instructions

Use `--update-config` for selected settings. With existing configuration, bare `dn init` can install hooks. Use `--force-hooks` only with explicit approval to replace them. Set `--commit` for a read-only commit check and `--fix` for a separate, explicitly invoked repair. For role selection see `recommended_roles` in full routing output or set a tier such as `--role-review deep`.

The Kit leaves project instructions alone. Add only missing guidance to the file your host reads before the first decision. Point to a real entry point, an approved example and its independent check.

> Start with the user's obstacle and latest confirmed choices. Preserve existing commitments. Prefer the simplest complete path through use, recovery and maintenance. Check uncertain assumptions against actual behavior. Show alternatives on the same input when the user must decide.

## Verify the connection

A fresh clone does not inherit the original checkout’s hooks or ledger registration. For this exercise, use a disposable clone with a task branch, its own project ID and a new state directory. Follow the [registration steps](#register-the-project) there and inspect the paths in both hooks.

1. Stage a harmless change and run `dn gate commit`. Check `guard.verdict=pass` and `checkStatus=passed`. A successful check says nothing about unstaged edits.
2. In the same clone, remove one assertion from a recognized test. Stage it and confirm the gate rejects the change for `assertion-decrease`. Restore that test in both the working tree and the index before continuing.
3. [Register a sample task](workflow.md#formal-example-with-local-delivery) on an isolated branch. Resume it in a fresh session. Compare the task ID, plan digest and next action with the registration receipt.

Keep the CLI and its skills in a stable location. Hooks created with a temporary preview can stop working when the directory disappears. Inspect `git rev-parse --git-path hooks` and the executable paths in both hook files before removing a build.

---

[DevNorm](../README.md) · [Tasks](workflow.md) · [Health and repair](health.md) · [Troubleshooting](troubleshooting.md)
