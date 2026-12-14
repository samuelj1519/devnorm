## Summary

- What problem does this solve, and what changed?

## Scope & Admission Check (for new rules/gates/cards)

- [ ] No hand-edits to generated `spec/generated/*`, `spec.lock.json`, or `<!-- devnorm:rule:* -->` blocks
- [ ] Existing tests are not deleted or weakened (`bun run check:test-guard`)
- [ ] Run `bun run eval:kit`. Explain changes to reachable text and compare the outcome with shorter or on-demand guidance

## Verification

List exact commands run and outcomes; explicitly note any `not_run` checks (e.g. `spec:build`, `spec:protocols`, `liveModelAB`):

- `bun run verify`:
- `bun run eval:kit`:
- `not_run`:
