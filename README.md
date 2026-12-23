# DevNorm

DevNorm helps coding agents decide when a change needs review, check the result against the original request and resume unfinished work. This repository contains the installable DevNorm Kit, with four skills and the `dn` CLI.

**[Quick start](#quick-start)** · [Skills](#choose-a-skill) · [Setup](#connect-a-project) · [Tasks](#run-a-task) · [Health](#check-project-health) · [Troubleshooting](#troubleshooting) · [Project adoption guide](https://github.com/samuelj1519/devnorm-source/blob/main/templates/adoption.md)

**0.1.0 · release** · [Verify this build](CONTRIBUTING.md#verify-a-build) · [Tags](https://github.com/samuelj1519/devnorm/tags) · [Source](https://github.com/samuelj1519/devnorm-source)

## Quick start

You need Git and the [pinned Bun version](https://github.com/samuelj1519/devnorm-source/blob/c8116ad4a51f109404c41f09cf93baf91b001801/.bun-version). The CLI bundles its dependencies. You can try it without registering a project or installing hooks.

**1. Install the skills.** The [Skills CLI](https://github.com/vercel-labs/skills#quick-start) requires Node.js 22.20 or later. Check existing installations before replacing them. Choose your host and the four skills.

```sh
npx skills add samuelj1519/devnorm -g
```

Set `SKILL` to the installed directory containing the main `SKILL.md`. A shared installation might use `SKILL="$HOME/.agents/skills/devnorm"`. Reload the host.

**Prefer a local trial?** Skip installation. You only need Git and Bun. From the root of a [verified Kit checkout](CONTRIBUTING.md#verify-a-build) or a [local preview built from trusted source](https://github.com/samuelj1519/devnorm-source/blob/main/CONTRIBUTING.md), run the following in your shell.

```sh
SKILL="$PWD/skills/devnorm"
```

<details>
<summary>Install a specific build without npx</summary>

Copy all four directories under `skills/` from the verified Kit into the host's skill directory, including nested files. Preserve executable permissions. Keep the four skills and bundled CLI from the same build. Set `SKILL` to the installed main skill directory and reload your host.

</details>

**2. Verify the CLI.** Verify the package's origin before running it. Compare the version with your chosen build. The second command should exit 0 with `ok=true`.

```sh
"$SKILL/bin/dn" --version
"$SKILL/bin/dn" capabilities --json --expect "$SKILL/capabilities.json"
```

If either check fails, [stop and repair the installation](#troubleshooting). Otherwise, put that CLI first in this shell. Check that `command -v dn` points to the executable you just verified.

```sh
export PATH="$SKILL/bin:$PATH"
command -v dn
```

**3. Try a read-only request.** If you installed the skills, try the following request in your project.

> Use devnorm-adopt to inspect this repository. Where would a newcomer get stuck? Leave files and hooks alone. Don't run project checks.

Check that the answer identifies an actual entry point and any missing evidence. Compare it with [the static audit](#connect-a-project). A passing CLI check alone cannot confirm [host loading](#host-checks).

To try the CLI with either setup, compare two changes. Neither command registers a task or edits a project.

```sh
dn route --task "Correct a typo in the checkout message" --direct --brief
dn route --brief --core-product --task "Retry checkout after a timeout"
```

| Example | `class` | `prior_review` | `taskRoutePersisted` |
| --- | --- | --- | --- |
| Wording only | `direct` | `false` | `false` |
| Payment retry | `formal` | `true` | `false` |

The flags supply the facts used for routing. The second change could charge someone twice. In a test environment, resume checkout **without opening the status page first**. Check attempts against the original order and the provider's receipt. Opening the status page might refresh the data and hide a duplicate attempt.

## Choose a skill

Ask your agent in its usual chat. Use `devnorm` for everyday work. Request the other three skills by name.

| Skill | Example request |
| --- | --- |
| [devnorm](skills/devnorm/SKILL.md) | “Use devnorm to resume T1. What still needs verification before delivery?” |
| [devnorm-adopt](skills/devnorm-adopt/SKILL.md) | “Use devnorm-adopt to follow our checkout setup as a newcomer. Where does the first attempt fail?” |
| [devnorm-recall](skills/devnorm-recall/SKILL.md) | “Use devnorm-recall to find out why we ruled out automatic retries. What could change that decision?” |
| [devnorm-health](skills/devnorm-health/SKILL.md) | “Use devnorm-health to inspect recorded findings. Has this failure recurred? Don't run project checks.” |

## Connect a project

Start in the target Git repository. A static audit reports configuration, Git hooks and gaps without running the project's checks.

```sh
dn audit --format md
```

On a new project, missing configuration and a probe marked `not_run` are expected. If you only need an assessment, stop here.

### Register the project

**This step writes files.** Check existing hooks and [ledger upgrades](#upgrades-and-recovery) first. Choose a stable project ID, a persistent state directory outside the checkout and the actual integration branch. Use approved offline checks that work without `.git`. Options such as `--quick` split on whitespace. Put pipelines or multi-step checks in a project script, such as `bun run check`.

The example assumes permission to register the project and install Git hooks. If you manage your own hooks, add `--no-hooks` to keep them. Registration still writes configuration and state.

```sh
dn init --project-id demo --state-dir "$HOME/.local/state/devnorm/demo" \
  --target-branch main --quick "bun test" --full "bun test"
```

1. Check `ok`, `configAction`, `ledger`, `installedHooks`, `skippedHooks` and `hooksInstalled`. A failed setup can leave partial changes. [Inspect them before retrying](#troubleshooting).
2. Run `dn audit` to check the effective `commitCmd`, `quickCmd` and `fullCmd`. Existing values can survive setup. Run `dn audit --probe` only when **all** commands and effects are approved. Commands come from your working tree and run in a copy of HEAD. They can still write outside it. Even on exit 0, require `probe.status=passed` and inspect `probe.results`, `blockers` and `uncovered`.
3. Check that local participants and hooks find the same ledger. Exercise the installed hooks on a disposable branch. Review and land the approved `.devnorm/config.json` on the target baseline before registering a formal task.

<details>
<summary>Existing settings and project instructions</summary>

Use `--update-config` for selected settings. With existing configuration, bare `dn init` can install hooks. Use `--force-hooks` only with explicit approval to replace them. Set `--commit` for a read-only commit check and `--fix` for a separate, explicitly invoked repair. For role selection see `recommended_roles` in full routing output or set a tier such as `--role-review deep`.

The Kit leaves project instructions alone. Add only missing guidance to the file your host reads before the first decision. Point to a real entry point, an approved example and its independent check.

> Start with the user's obstacle and latest confirmed choices. Preserve existing commitments. Prefer the simplest complete path through use, recovery and maintenance. Check uncertain assumptions against actual behavior. Show alternatives on the same input when the user must decide.

</details>

## Run a task

Work on a task branch. Replace example IDs and paths. Read `currentCards` first and retain specialist and later obligations. Use `--area ui,tdd` and `--language zh` where relevant. `dn route --brief` omits model suggestions. No routing decision grants permission to write.

If an earlier write has an unknown outcome, follow [the incident card](skills/devnorm/cards/incident.md) even on a read-only handoff. Query the original operation ID. Do not resend.

| Situation | What to do |
| --- | --- |
| Known, bounded and reversible work that preserves contracts, core workflows and guarantees | Use `--direct`. Verify the result independently, then [check the staged change](#check-a-commit). |
| A core change or a required design review | [Register a plan](#formal-example-with-local-delivery) and obtain the required independent review before dependent implementation. |
| Production impact | Supply `--production` with the actual risk facts. Omit `--direct`. |
| An existing task | [Resume by ID](#resume-a-task) before making changes. |

<details>
<summary>Inspect rules or reserve a task budget</summary>

Use `dn explain` for rule details. For `dn budget` use the same task, cause and stable `--target` for reservation and settlement. Dispatch only on `reserved=true`. A top-up grants no authority.

</details>

### Check a commit

When authorized to commit, stage only the intended files and run `dn gate commit`. Require `ok=true`, `guard.verdict=pass` and `checkStatus=passed` for that index. Exit 0 with `not_run` leaves a check outstanding.

<details>
<summary>Test protection and pre-push checks</summary>

Check discovery against the real test runner. Preserve tests, data and assertions. Verify exceptions independently against the approved diff. Use `dn guard tests` for diagnosis, explicit allowances or checks without a commit. Add `--base REF` for ranges.

Keep Git hooks enabled. Integration targets require the full check. A rejected pre-push preflight stops the batch before project commands start. Inspect `fail` and `fullChecks`. The first failed full check stops subsequent checks. Review eligibility is checked again before the batch passes.

</details>

### Resume a task

With project read access, use the same trusted CLI. Handoff reads project configuration, plan files, working tree metadata, cross-task grant counts and any unbound legacy reviews. With narrower access, consult only authorized records.

```sh
"$SKILL/bin/dn" capabilities --json --expect "$SKILL/capabilities.json" &&
  "$SKILL/bin/dn" handoff --task T1 --brief
```

Check `resume.action`, `resume.planStatus` and `resume.currentCards`. Compare scope, budget, outstanding operations and approvals with the original request and later decisions. A matching plan covers registered inputs only. If the outcome, safeguards or recovery changed, revisit the plan. Re-register changed inputs and repeat applicable reviews. After a target receipt, use a linked task and preserve earlier obligations.

<details>
<summary>Recover full findings and distinguish manual notes</summary>

Use `dn handoff --task T1 --format json` for full evidence. `resume.cards` holds the registered list. Recover a missing list from the original route receipt. Changing it starts a new revision.

Brief output may fold historical findings resolved item by item by a valid successor review. `foldedGaps.count` records the original count and `foldedGaps.resolvedBy` identifies the review. Conflicting verdicts keep original findings visible. A changed base or a re-signed finding can reopen a question. Get fresh review and evidence for each affected item.

In a Markdown export, `--note` and `--next` are manual text, including any links and headings. JSON keeps the original fields. Cite the approved decision and verify authority separately.

</details>

### Formal example with local delivery

This example follows the checkout change through a fast-forward to local `main`. Each role runs its own commands with the required access. Use the same project ledger and the actual identities, IDs and SHAs. An example `PASS` applies only after independent verification.

<details>
<summary>Register the plan, review the change and confirm delivery</summary>

**1. Author A registers the plan.** One customer says, “I was afraid I'd pay twice.” Others left checkout after the timeout. Their reasons are unknown. The duplicate charge risk is worth addressing either way.

Before comparing manual and automatic retries, check whether another attempt is needed. Reuse the provider's receipt for the original operation. If it confirms payment, show the result. If the outcome is unknown, hold the retry, query the original operation ID read-only and test direct recovery in an authorized test environment.

Write `plan.md` on the task branch. Include the provider's receipt rules, the direct-resume test, the expected number of payment attempts and the recovery path. Before registering, check that `git rev-parse --verify 'refs/heads/main^{commit}'` resolves to the intended local base. If your branch differs, replace `main` throughout. For remote delivery, add `--remote origin` at registration.

```sh
dn route --task "Retry checkout after a timeout" --core-product \
  --task-id T1 --plan-file plan.md --target-ref refs/heads/main
```

Check `taskRoutePersisted=true`, `taskId`, `routeRevision` (1 on first registration), `planSha256` and `prior_review`. On an incomplete receipt, check `dn handoff --task T1 --format json` in the original project before retrying. Restore a missing plan from the original.

**2. Independent design reviewer D checks the plan.** Inspect the exact plan against the [prior review requirements](skills/devnorm/cards/prior-review.md) before dependent implementation. Would the same evidence hold if the user never opened the status page? If a design relies on why customers left, what feedback supports that explanation? Record `FAIL` for failed conditions. If the plan changes, register and review it again. When the design passes, record the decision.

```sh
dn review prior --task T1 --author A --reviewer D --plan-file plan.md --verdict PASS
```

**3. A implements and tests the change.** Include the reviewed plan, [check the staged files](#check-a-commit) and commit when authorized. Pin that commit.

```sh
BASE_SHA=$(git rev-parse main)
dn candidate pin --author A --task T1
```

Check the task and Git IDs. Give the reviewer `BASE_SHA` and the returned `candidateId` as `CID`. A formal commit directly on a target requires prior review of the pinned staged candidate and separate review of the resulting commit before push.

**4. Independent reviewer C opens the review.** Set `CID` and `BASE_SHA` to the supplied values in the reviewer's shell.

```sh
dn review open --candidate "$CID" --base "$BASE_SHA" --reviewer C
```

Set `RID` to the returned `reviewId`. Inspect the entire diff and replay the critical paths in a clean copy. Anyone whose changes remain in the candidate is ineligible. If the reviewer contributes to it, use `dn review handoff --review "$RID"` and change reviewers.

Use `FAIL` for mandatory failures and `PENDING` for missing evidence. List outstanding items with `--gaps`. After repair, pin and review again. Attach evidence for each item with `--resolutions '{"rev-xxxx":["evidence for the gap"]}'`. The command can succeed when it records a failure. Sign a pass only when the evidence is complete.

```sh
dn review sign --review "$RID" --reviewer C --verdict PASS
```

**5. The integrator checks the combination.** Use the reviewed `CID` and `BASE_SHA` on the task branch with the pinned commit at `HEAD`. Repeat review and full verification if the candidate or base changes. This command leaves the target unchanged.

```sh
dn gate integrate --base "$BASE_SHA" --task T1
```

After the authorized fast-forward, confirm the result from the actual branch.

```sh
dn review reconcile --task T1 --candidate "$CID" --base "$BASE_SHA" \
  --target-ref refs/heads/main --landed "$(git rev-parse main)"
```

Remote delivery remains open until the authorized push is verified and reconciled with `--remote origin` and the actual landed SHA.

</details>

<details>
<summary>Verify a remote result and read the delivery report</summary>

A bare `dn gate push` checks the local sentinel and returns `readback=not_requested`. After an authorized atomic push, use the expected SHA fixed **before** the write. For a branch alone check that branch. For a release, check all three refs in each repository against the planned commit and annotated tag object.

```sh
dn gate push --remote origin --readback-ref refs/heads/main --expected-sha "$COMMIT"
dn gate push --remote origin --readback-ref "refs/tags/$TAG" --expected-sha "$TAG_OBJECT"
dn gate push --remote origin --readback-ref "refs/tags/$TAG^{}" --expected-sha "$COMMIT"
```

For a rejected push, check the receipt and live refs. For an unknown result, query the original operation ID read-only. Stop on conflict. Use `dn handoff --task T1 --format md` to transfer the current state. Verify the export and destination before sharing.

Write `report.json` for the current candidate with `headSha`, `verified` entries containing `check` and `exit`, and arrays for `gaps`, `unrun` and `uncovered`. Use actual results. Include unavailable host checks.

```sh
dn report check --task T1 --base "$BASE_SHA" --file report.json
```

The inspection can exit 0 with a pending verdict. Only `deliveryVerdict=pass` confirms the report passed. In scripts add `--require-pass`. For a separate direct task omit `--task` and `--base`. Verify deployment and the user outcome separately.

</details>

<details>
<summary>Use a multi-file plan and require specific checks</summary>

For a formal task replace `--plan-file plan.md` with `--plan-set plan.json` in **both** registration and prior review. Use repository-root paths to regular files. Commit the manifest and all listed files. Changes to any of these bytes require registration and applicable review again. Keep result logs outside this list.

```json
{
  "files": ["plan.md", "design.md"],
  "behaviors": [{"stage":"candidate","target":"browser","id":"B1","checks":["V03","V15"]}],
  "checks": [
    {"stage":"candidate", "target":"browser", "id":"V03", "assertion":"browser ready"},
    {"stage":"candidate", "target":"browser", "id":"V15", "assertion":"reject old bundle", "expected":"wrong-version"}
  ]
}
```

Omit both arrays for a file-only plan. Otherwise, identify each check by stage, target and ID. Only `optional: true` makes a row advisory. Pin a known `artifact` SHA-256 when available.

The optional `behaviors` pilot groups checks by user behavior. Give each behavior a unique key within its stage and target. Reference one or more distinct mandatory checks in that scope. Behaviors can share checks. Ungrouped checks still apply. Reviewers should look for missing behaviors. Older clients reject this format. Restore the matching Kit and approved inputs before resuming.

See `dn report --help` for a `runs` example. Keep `verified` as an array, possibly empty. Record the loaded artifact digest, entry, environment, fixture, actor and evidence once per run. Use full Git IDs and the registration receipt. For each result copy the ID and assertion.

| Result | Meaning |
| --- | --- |
| `passed` | The assertion held. An expected rejection also needs the exact `observed` reason. |
| `failed` | The assertion failed. |
| `not_run` | The check was blocked before launch. |
| `error` | The verifier failed after launch. The business outcome is unknown. |

```sh
dn report check --task T1 --base "$BASE_SHA" --stage candidate --file report.json --require-pass
```

Select one stage at a time. The default is `candidate`. For `combination` include `baseSha` and the merged tree. Use the candidate tree for `activation`, `userTask` and `benefit`. Each mandatory row needs one matching `direct` result. Label other evidence `indirect` or `reused` and rerun required checks. Failures take precedence over gaps. Duplicates, unclassified gaps and missing mandatory results prevent a pass.

</details>

## Check project health

Use `dn health status` to inspect recorded findings without running checks. Run `dn health run` only after checking and approving the configured `healthCmds` and their effects.

Exit 0 and `ok=true` mean the report was generated. Only `status=passed` confirms the configured checks. Inspect `failed`, `partial`, `not_run` and `uncovered` locally. A missing report leaves the outcome unknown. Check what the receiving system actually displayed.

<details>
<summary>Fail a job when checks failed or coverage is incomplete</summary>

Use the verified `SKILL` directory from [Quick start](#quick-start).

```sh
bun --no-install -e '
const run = Bun.spawnSync([Bun.argv[1], "health", "run", "--format", "json"])
if (!run.success) process.exit(1)
const report = JSON.parse(run.stdout.toString())
console.log(report.status)
if (report.ok !== true || report.status !== "passed" || report.uncovered.length) process.exit(1)
' "$SKILL/bin/dn"
```

</details>

See [optional follow-up](CONTRIBUTING.md#optional-follow-up) for decisions that need longer observation.

## Repair and recurrence

Check the broken promise with `--area debug`. Two failed repairs under the same hypothesis change the decision even if the task still looks small. Compare these two read-only queries.

```sh
dn route --brief --task "Correct a message" --direct --area debug
dn route --brief --task "Correct a message" --area debug --failed-attempts 2 --reversible --bounded --no-contract --no-core-product --no-guarantee
```

The first returns `direct` with the debug card. The second requires formal work and prior review. Check `signals` and `currentCards`. Record an unavailable environment check separately. Use `--regression` for a confirmed regression and preserve actual risk flags. For a tracked task see `dn route --help` for `--repair`. Reuse the attempt ID on retries. Changing the hypothesis cannot cancel required review.

<details>
<summary>Track a recurring defect in a disposable ledger</summary>

The following example writes synthetic records to a new temporary ledger. Look for `state=active` and event `E1` in the final output.

```sh
(
  set -e
  work=$(mktemp -d)
  cd "$work"
  export DEVNORM_STATE_DIR="$PWD/ledger"
  printf 'Demo ledger in %s\n' "$DEVNORM_STATE_DIR"

  dn health open --cycle C
  dn health finding --cycle C --class once --summary "release repeated" \
    --event E1 --target api --sample replay --affected-version 1 --coverage before
  proof='{
    "class":"once", "target":"api", "measure":"guard", "revision":1,
    "version":"2", "implementation":"commit", "check":"release",
    "runner":"integration", "events":["E1"],
    "bad":{"sample":"duplicate","result":"rejected","reason":"once","evidence":"run/a"},
    "good":{"sample":"new","result":"passed","evidence":"run/b"},
    "deployment":{"target":"api","version":"2","evidence":"readback"}
  }'
  dn health prevent --cycle C --class once --kind auto-ticket --ref T1 \
    --target api --measure guard --owner team --review-at 2027-06-01 \
    --expect-revision 0 --state active --proof "$proof"
  dn health close --cycle C
  dn health status
)
```

In a real project, use the current revision as the next expected base. Use fresh evidence references and check execution independently. A project can track several safeguards per rule.

| State | Required evidence |
| --- | --- |
| `planned` | Omit proof. |
| All other states | Include class, target, measure and new revision. |
| `implemented` | Add version and implementation. |
| `verified` | Add both controls and covered event IDs. |
| `active` | Include matching deployment evidence. |
| `manual` | Use `--kind non-automatable --manual-step` and include execution and exit. |
| `retired` | Include approval, replacement and recovery. |

A new `applicable` occurrence puts affected safeguards back under review. Use `before`, `outside` or `unknown` when appropriate. Link an existing task with `--task` to carry obligations into handoff and reporting.

For an old unscoped ticket, keep its original class, kind and reference. Retire it with an owner, review date, expected revision and approved retirement proof using empty target and measure strings. Omit the two scope flags.

</details>

## Troubleshooting

| What you see | What to check next |
| --- | --- |
| `dn` is missing or capabilities disagree | Stop writes. Keep the original ledger. Restore the complete trusted Kit and repeat the [CLI check](#quick-start). Verify any replacement's origin **before** executing it. |
| `dn init` failed or skipped a hook | Inspect the configuration, ledger location and both hooks. One hook may already be installed. Preserve existing hooks unless replacement was approved. |
| `existing-ledger` or a missing project identity | Register the original directory with `--state-dir`. Stop on missing state or conflicting identities. Restore the trusted association before continuing. |
| Missing source or Kit tag | Stop [release verification](CONTRIBUTING.md#verify-a-build). A matching version or file tree alone cannot establish that both tags exist. |
| `incomplete-route-facts` and exit 2 | Investigate read-only and supply the missing facts. |
| Exit 0 but no usable result | Inspect `probe.status` for audit, `checkStatus` for commit, `status` and `uncovered` for health, or `deliveryVerdict` for reports. |

### Upgrades and recovery

Upgrade skills and CLI together. The same version can identify different builds. Check protocol, operations, source revision, build kind and CLI SHA-256 against the trusted manifest. Older instructions may omit this check. Keep compatibility checks in project tests.

**Before the first write to a version 8 ledger**, including registration, stop old writers and hooks, close connections, back up the ledger and rehearse on a copy. Wait for exclusive access. Read-only version 7 task and health queries preserve the ledger. The first write backs it up and migrates it transactionally. Old untargeted grants cover only untargeted work.

After interruption check version and integrity. To roll back, stop writes, preserve the new ledger and logs, restore the old version and backup separately, then reconcile new writes before resuming. Use explicit handoff and trusted integration checks across clones and machines.

### Host checks

Check discovery, invocation, command execution and a real task separately for each host version and mode. Mark unobservable results `unknown`. The table describes what to test. This build makes no runtime compatibility claim.

<details>
<summary>Host configuration and optional hooks</summary>

| Host | Configuration or check | Runtime |
| --- | --- | --- |
| Codex | Check automatic discovery of `devnorm`. The three [explicit skills](https://developers.openai.com/codex/skills/) set `policy.allow_implicit_invocation: false` in `agents/openai.yaml`. Test both silence and named calls. | `not_run` |
| Claude Code | Check [explicit invocation](https://code.claude.com/docs/en/skills) in skill frontmatter. Test `Stop` in `hooks/claude-settings.json` and message visibility separately. | `not_run` |
| Cursor IDE and CLI | Test each mode with [hook format version 1](https://cursor.com/docs/agent/hooks) in `hooks/cursor/hooks.json`. | `not_run` |
| Google Antigravity CLI and App | Check actual skill paths and loading separately. | `not_run` |
| Grok | Check discovery, invocation and execution. | `not_run` |
| omp | Check discovery, invocation and execution. | `not_run` |

Review optional host templates before use. Claude’s `post-bash` stores up to 200 command characters locally. Review data exposure first. A missing exit code defaults to 0 and cannot prove success. Bind commands to the checked CLI. A stop event or reminder cannot confirm delivery. Git hooks handle commits and pushes.

</details>

## Build and support

This Kit is generated from [DevNorm source](https://github.com/samuelj1519/devnorm-source). A preview can include local edits. For a release confirm both tags and [rebuild the Kit](CONTRIBUTING.md#verify-a-build).

- [CLI](skills/devnorm/bin/dn) (~1020 KB) · [Capabilities](skills/devnorm/capabilities.json) · [Release metadata](release.json)
- [Routing decisions](decision.md) · [Gate requirements](gates.json) · 48 audited Lean 4 theorems
- Source commit `c8116ad4a51f109404c41f09cf93baf91b001801`
- Build hash `26c5198d73d04dd84d7884812f8bfc7bb1fd9de5ce76377fea5a8c42b251ff2a`

[Contributing and feedback](CONTRIBUTING.md) · [Changes](CHANGELOG.md) · [Security](SECURITY.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
