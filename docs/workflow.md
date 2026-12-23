# Work on a task

[Choose a route](#choose-a-route) · [Check a commit](#check-a-commit) · [Resume](#resume-a-task) · [Formal walkthrough](#formal-example-with-local-delivery) · [Delivery report](#verify-a-remote-result-and-read-the-delivery-report) · [Multi-file plans](#use-a-multi-file-plan-and-require-specific-checks)

## Choose a route

Work on a task branch. Replace example IDs and paths. Read `currentCards` first and retain specialist and later obligations. Use `--area ui,tdd` and `--language zh` where relevant. `dn route --brief` omits model suggestions. No routing decision grants permission to write.

If an earlier write has an unknown outcome, follow `$SKILL/cards/incident.md` even on a read-only handoff. Query the original operation ID. Do not resend.

| Situation | What to do |
| --- | --- |
| Known, bounded and reversible work that preserves contracts, core workflows and guarantees | Use `--direct`. Verify the result independently, then [check the staged change](#check-a-commit). |
| A core change or a required design review | [Register a plan](#formal-example-with-local-delivery) and obtain the required independent review before dependent implementation. |
| Production impact | Supply `--production` with the actual risk facts. Omit `--direct`. |
| An existing task | [Resume by ID](#resume-a-task) before making changes. |

### Inspect rules or reserve a task budget

Use `dn explain` for rule details. For `dn budget` use the same task, cause and stable `--target` for reservation and settlement. Dispatch only on `reserved=true`. A top-up grants no authority.

## Check a commit

When authorized to commit, stage only the intended files and run `dn gate commit`. Require `ok=true`, `guard.verdict=pass` and `checkStatus=passed` for that index. Exit 0 with `not_run` leaves a check outstanding.

### Test protection and pre-push checks

Check discovery against the real test runner. Preserve tests, data and assertions. Verify exceptions independently against the approved diff. Use `dn guard tests` for diagnosis, explicit allowances or checks without a commit. Add `--base REF` for ranges.

Keep Git hooks enabled. Integration targets require the full check. A rejected pre-push preflight stops the batch before project commands start. Inspect `fail` and `fullChecks`. The first failed full check stops subsequent checks. Review eligibility is checked again before the batch passes.

## Resume a task

With project read access, use the same trusted CLI. Handoff reads project configuration, plan files, working tree metadata, cross-task grant counts and any unbound legacy reviews. With narrower access, consult only authorized records.

```sh
"$SKILL/bin/dn" capabilities --json --expect "$SKILL/capabilities.json" &&
  "$SKILL/bin/dn" handoff --task T1 --brief
```

Check `resume.action`, `resume.planStatus` and `resume.currentCards`. Compare scope, budget, outstanding operations and approvals with the original request and later decisions. A matching plan covers registered inputs only. If the outcome, safeguards or recovery changed, revisit the plan. Re-register changed inputs and repeat applicable reviews. After a target receipt, use a linked task and preserve earlier obligations.

### Recover full findings and distinguish manual notes

Use `dn handoff --task T1 --format json` for full evidence. `resume.cards` holds the registered list. Recover a missing list from the original route receipt. Changing it starts a new revision.

Brief output may fold historical findings resolved item by item by a valid successor review. `foldedGaps.count` records the original count and `foldedGaps.resolvedBy` identifies the review. Conflicting verdicts keep original findings visible. A changed base or a re-signed finding can reopen a question. Get fresh review and evidence for each affected item.

In a Markdown export, `--note` and `--next` are manual text, including any links and headings. JSON keeps the original fields. Cite the approved decision and verify authority separately.

## Formal example with local delivery

This example follows the checkout change through a fast-forward to local `main`. Each role runs its own commands with the required access. Use the same project ledger and the actual identities, IDs and SHAs. An example `PASS` applies only after independent verification.

**1. Author A registers the plan.** One customer says, “I was afraid I'd pay twice.” Others left checkout after the timeout. Their reasons are unknown. The duplicate charge risk is worth addressing either way.

Before comparing manual and automatic retries, check whether another attempt is needed. Reuse the provider's receipt for the original operation. If it confirms payment, show the result. If the outcome is unknown, hold the retry, query the original operation ID read-only and test direct recovery in an authorized test environment.

Write `plan.md` on the task branch. Include the provider's receipt rules, the direct-resume test, the expected number of payment attempts and the recovery path. Before registering, check that `git rev-parse --verify 'refs/heads/main^{commit}'` resolves to the intended local base. If your branch differs, replace `main` throughout. For remote delivery, add `--remote origin` at registration.

```sh
dn route --task "Retry checkout after a timeout" --core-product \
  --task-id T1 --plan-file plan.md --target-ref refs/heads/main
```

Check `taskRoutePersisted=true`, `taskId`, `routeRevision` (1 on first registration), `planSha256` and `prior_review`. On an incomplete receipt, check `dn handoff --task T1 --format json` in the original project before retrying. Restore a missing plan from the original.

**2. Independent design reviewer D checks the plan.** Inspect the exact plan against the prior review requirements in `$SKILL/cards/prior-review.md` before dependent implementation. Would the same evidence hold if the user never opened the status page? If a design relies on why customers left, what feedback supports that explanation? Record `FAIL` for failed conditions. If the plan changes, register and review it again. When the design passes, record the decision.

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

**5. The integrator checks the combination.** Use the reviewed `CID` and `BASE_SHA` on the task branch with the pinned commit at `HEAD`. Repeat review and full verification if the candidate or base changes. Check for a passing gate before continuing.

```sh
dn gate integrate --base "$BASE_SHA" --task T1
```

The gate leaves `main` unchanged. Only an authorized integrator should advance it. Set `REVIEWED_SHA` to the full commit SHA from the independently reviewed candidate. Use a clean worktree. Stop if the base has moved.

```sh
(
  set -e
  test "$(git rev-parse HEAD)" = "$REVIEWED_SHA"
  test "$(git rev-parse main)" = "$BASE_SHA"
  git switch main
  test "$(git rev-parse HEAD)" = "$BASE_SHA"
  git merge --ff-only "$REVIEWED_SHA"
  test "$(git rev-parse main)" = "$REVIEWED_SHA"
)
```

Check the result before recording delivery. If the output is unclear, inspect the local refs and the original task before attempting another write. After a confirmed fast-forward, record the receipt.

```sh
dn review reconcile --task T1 --candidate "$CID" --base "$BASE_SHA" \
  --target-ref refs/heads/main --landed "$(git rev-parse main)"
```

Remote delivery remains open until the authorized push is verified and reconciled with `--remote origin` and the actual landed SHA.

## Verify a remote result and read the delivery report

A bare `dn gate push` checks the local sentinel and returns `readback=not_requested`. After an authorized atomic push, use the expected SHA fixed **before** the write. For a branch alone check that branch. For a release, set `TAG` to the full tag name, including the leading `v`. Set `TAG_OBJECT` to the annotated tag object ID. Check all three refs in each repository against the planned commit and annotated tag object.

```sh
dn gate push --remote origin --readback-ref refs/heads/main --expected-sha "$COMMIT"
dn gate push --remote origin --readback-ref "refs/tags/$TAG" --expected-sha "$TAG_OBJECT"
dn gate push --remote origin --readback-ref "refs/tags/$TAG^{}" --expected-sha "$COMMIT"
```

For a rejected push, check the receipt and live refs. For an unknown result, query the original operation ID read-only. Stop on conflict. Use `dn handoff --task T1 --format md` to transfer the current state. Verify the export and destination before sharing.

Write `report.json` for the current candidate with `headSha`, `verified` entries containing `check` and `exit`, and arrays for `gaps`, `unrun` and `uncovered`. Use actual results. Include unavailable host checks. If hooks are absent, report the gap explicitly. Use `dn report --help` to see the expected JSON fields.

```sh
dn report check --task T1 --base "$BASE_SHA" --file report.json
```

The inspection can exit 0 with a pending verdict. Only `deliveryVerdict=pass` confirms the report passed. In scripts add `--require-pass`. For a separate direct task omit `--task` and `--base`. Verify deployment and the user outcome separately.

## Use a multi-file plan and require specific checks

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

---

[DevNorm](../README.md) · [Setup](setup.md) · [Health and repair](health.md) · [Troubleshooting](troubleshooting.md)
