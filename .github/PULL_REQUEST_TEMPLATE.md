## Summary

- What problem does this solve, and what changed?

## Scope & Admission Check (for new rules/gates/cards)

- [ ] No hand-edits to generated `spec/generated/*`, `spec.lock.json`, or `<!-- devnorm:rule:* -->` blocks
- [ ] Existing tests are not deleted or weakened (`bun run check:test-guard`)
- [ ] Card token budgets (`<= 250` tokens/card, `<= 200` router) and `bun run eval:kit` stay green

## Verification

List exact commands run and outcomes; explicitly note any `not_run` checks (e.g. `spec:build`, `spec:protocols`, `liveModelAB`):

- `bun run verify`:
- `bun run eval:kit`:
- `not_run`:
