# Changelog

Changes to the development standard, CLI and skills ship together. Each version has matching tags in [source](https://github.com/samuelj1519/devnorm-source/tags) and [DevNorm](https://github.com/samuelj1519/devnorm/tags).

## [2.3.0] - 2026-12-30

- Check available evidence before asking users to settle consequential choices. Reserve comparisons of multiple designs for nontrivial architecture changes.
- Plan the current runnable increment in detail and outline later ones. Adjust the sequence as the project evolves and renew review when frozen inputs change.
- Focus regression checks and follow-up reviews on affected behavior. Distinguish blockers from suggestions and reuse applicable evidence while preserving mandatory checks.
- Let maintainers replay a single decision for a reversible guidance change and use broader comparisons before generalizing.

## [2.2.0] - 2026-12-28

- Plan software changes around a runnable first outcome through the intended architecture. Keep parallel work focused on that outcome and check earlier behavior as each capability lands.
- Carry forward outstanding commitments when work resumes. Verify unclear outcomes, track acceptance and release separately when both are due, and keep completed or canceled work closed unless explicitly reopened.

## [2.1.0] - 2026-12-27

- Apply common principles to research, decisions and writing. Standalone work outside software engineering can skip Git and CI setup.
- Add optional delegation guidance for working alone or with others. Choose roles, depth and independent perspectives according to the task, with no required model or coordination tool.
- Bring risk, recovery and authorization into the main skill. Keep the eight core rules, software routing, independent review and delivery checks intact.

## [2.0.1] - 2026-12-25

- Accept retired v1 keys in historical `HEAD:.devnorm/config.json` during `dn gate commit`, `dn guard tests`, and `dn gate push --pre-push`, while keeping staged configs strictly validated and reporting `configSource`, `configIssues`, and `detail` on schema errors.
- Fix `CliExit` handling in `src/dn/cli-core.ts` (`guard` and `gate commit`) and filter vanished test paths in `verify --affected` (and include `tests/dn-v2.test.ts` for `src/dn/` changes).
- Update `devnorm` skill, `deliver.md`, and `CONTRIBUTING.md` to avoid directly reading `.git/hooks/*` (use `dn audit` instead).
- Add explicit Subtraction and User-friction review checks to `design.md` and `review.md`.

## [2.0.0] - 2026-12-24

Major clean-break simplification for modern coding agents and models.

- Replace the Lean 4 build/export pipeline with an executable TypeScript reference spec (`src/spec/rules.ts`) and exhaustive 64-combination route checks; keep `ReleaseRefs.tla` and `Retry.tla` as standalone optional protocol specs.
- Streamline `dn` to 15 focused, zero-SQLite operations (`protocolVersion: 2`), removing the single-machine SQLite review/budget/CAPA health ledger and regex bash hooks.
- Add `dn verify` (machine-collected JSON/Markdown receipts), `dn review prep` (isolated review worktrees and overlap checks), and `dn op record|status` (monotonic JSONL idempotent operation receipts).
- Upgrade `test-guard` with AI anti-pattern detection (assertionless/tautological tests, silent empty `catch {}`), redacted secret/private-path scanning, and scope guard limits.
- Redesign the capability pack to 4 skills (`devnorm`, `devnorm-adopt`, `devnorm-verify-design`, `devnorm-health`) and 7 high-leverage micro-cards with L0/L1/L2 progressive adoption.
- Accept retired v1 keys when reading historical base/remote `.devnorm/config.json` objects during `gate integrate` and `gate push --pre-push`, while keeping current configs strictly validated.

## [0.1.0] - 2026-12-23

Initial public baseline for DevNorm.

- Use four agent skills to work on a task, adopt a project, trace a decision or investigate recurring issues.
- Route changes, record reviews, protect existing tests and check delivery with the bundled `dn` CLI.
- Inspect the English development standard, Lean rules and TLA+ models in the source repository.
- Rebuild the installable files from the matching source tag and compare the complete Git tree.
