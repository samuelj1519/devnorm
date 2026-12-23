# Project health and recurring defects

[Inspect project health](#check-project-health) or [investigate a repeat failure](#repair-and-recurrence). The examples use the verified CLI from [setup](setup.md).

## Check project health

Use `dn health status` to inspect recorded findings without running checks. Run `dn health run` only after checking and approving the configured `healthCmds` and their effects.

Exit 0 and `ok=true` mean the report was generated. Only `status=passed` confirms the configured checks. Inspect `failed`, `partial`, `not_run` and `uncovered` locally. A missing report leaves the outcome unknown. Check what the receiving system actually displayed.

### Fail a job when checks failed or coverage is incomplete

Use the verified `SKILL` directory from [Quick start](../README.md#quick-start).

```sh
bun --no-install -e '
const run = Bun.spawnSync([Bun.argv[1], "health", "run", "--format", "json"])
if (!run.success) process.exit(1)
const report = JSON.parse(run.stdout.toString())
console.log(report.status)
if (report.ok !== true || report.status !== "passed" || report.uncovered.length) process.exit(1)
' "$SKILL/bin/dn"
```

For longer studies, fix the checks and observation period before collecting evidence. Share only synthetic examples.

## Repair and recurrence

Check the broken promise with `--area debug`. Two failed repairs under the same hypothesis change the decision even if the task still looks small. Compare these two read-only queries.

```sh
dn route --brief --task "Correct a message" --direct --area debug
dn route --brief --task "Correct a message" --area debug --failed-attempts 2 --reversible --bounded --no-contract --no-core-product --no-guarantee
```

The first returns `direct` with the debug card. The second requires formal work and prior review. Check `signals` and `currentCards`. Record an unavailable environment check separately. Use `--regression` for a confirmed regression and preserve actual risk flags. For a tracked task see `dn route --help` for `--repair`. Reuse the attempt ID on retries. Changing the hypothesis cannot cancel required review.

### Track a recurring defect in a disposable ledger

The following example writes synthetic records to a new temporary ledger. It sets a sample review date 30 days ahead. Look for `state=active` and event `E1` in the final output.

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
    --target api --measure guard --owner team --review-at "$(bun -e 'console.log(new Date(Date.now()+30*86400000).toISOString().slice(0,10))')" \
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

---

[DevNorm](../README.md) · [Setup](setup.md) · [Tasks](workflow.md) · [Troubleshooting](troubleshooting.md)
