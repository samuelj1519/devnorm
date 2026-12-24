# Project health and feedback

[Run health checks](#run-health-checks) · [Escalate repeat defects](#escalate-repeat-defects) · [Draft offline feedback](#draft-offline-feedback)

## Run health checks

Configure `healthCmds` in `.devnorm/config.json` (1 to 10 named commands), then inspect and approve their side effects before running:

```sh
dn health run --format md
dn health run --format json
```

Exit `0` and `ok=true` only mean the report completed. Always inspect `status` and `uncovered`:

- `passed`: every configured command exited `0` with nothing uncovered.
- `partial` / `failed` / `not_run`: at least one check failed, was skipped, or lacked prerequisites.

### Gate CI on true health pass

Use the verified `SKILL` directory from [Quick start](../README.md#quick-start):

```sh
bun --no-install -e '
const run = Bun.spawnSync([Bun.argv[1], "health", "run", "--format", "json"])
if (!run.success) process.exit(1)
const report = JSON.parse(run.stdout.toString())
console.log(report.status)
if (report.ok !== true || report.status !== "passed" || report.uncovered.length) process.exit(1)
' "$SKILL/bin/dn"
```

## Escalate repeat defects

Use `--area debug` when actual behavior diverges from promised behavior. After **2 failed repairs** under the same hypothesis, stop patching, challenge the shared premise and escalate to formal design verification and review:

```sh
dn route --task "Correct a checkout message" --direct --area debug
dn route --task "Correct a checkout message" --area debug --failed-attempts 2 \
  --reversible --bounded --no-contract --no-core-product --no-guarantee
```

The first returns `direct` with `debug`. The second escalates to `formal` with `prior_review=true`, loading `design`, `verify-design` and `debug`. Environment or sandbox errors stay `not_run` / pending and do not count as substantive failed repairs.

## Draft offline feedback

Optionally create a sanitized local feedback draft before filing an issue or sharing a lesson:

```sh
dn health feedback --type defect --format md
dn health feedback --type practice --format json
```

Nothing is uploaded automatically. Remove private paths, credentials, logs and customer data, and get approval for the exact text and destination before sharing.

---

[DevNorm](../README.md) · [Setup](setup.md) · [Tasks](workflow.md) · [Troubleshooting](troubleshooting.md)
