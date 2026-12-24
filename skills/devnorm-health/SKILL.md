---
name: devnorm-health
description: Run configured project health checks and draft voluntary offline feedback.
disable-model-invocation: true
---
# Project health and feedback

Explicit request only. Keep changes out of this workflow; route any fixes through `devnorm`.

- **Run configured checks**: execute `dn health run` only after checking and approving `healthCmds` in `.devnorm/config.json` and their side effects.
  - Exit `0` can still mean `failed`, `partial` or `not_run`. Always read `status` (`passed` only confirms configured checks) and `uncovered`.
  - Use `--format md` for readable output or `--format json` for CI gating. Fail automation unless `ok === true`, `status === "passed"` and `uncovered.length === 0`.
- **Escalate repeat defects**: when the same root cause fails twice under one hypothesis, stop patching and escalate via `dn route --task "<summary>" --area debug --failed-attempts 2`.
- **Draft offline feedback (optional)**: run `dn health feedback --type defect` or `--type practice` to generate a local Markdown/JSON draft. Nothing is uploaded. Redact private data, logs, paths and credentials, and obtain approval for the exact text and destination before sharing.
