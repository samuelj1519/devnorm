# DevNorm

English | [简体中文](README.zh-CN.md)

[![Verify](https://github.com/samuelj1519/devnorm/actions/workflows/verify.yml/badge.svg)](https://github.com/samuelj1519/devnorm/actions/workflows/verify.yml)
[![TLA+ Protocols](https://github.com/samuelj1519/devnorm/actions/workflows/protocols.yml/badge.svg)](https://github.com/samuelj1519/devnorm/actions/workflows/protocols.yml)
[![DevNorm Kit](https://img.shields.io/github/v/release/samuelj1519/devnorm-kit?label=devnorm-kit)](https://github.com/samuelj1519/devnorm-kit/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

DevNorm helps individuals and small teams delegate engineering decisions to coding agents. The human owner sets goals, decides which trade-offs are acceptable and authorizes writes. Agents choose methods within those bounds. `dn` routes work, protects existing tests and checks candidate evidence against Git objects. Formal work requires independent review.

Our [long-term direction (Chinese)](docs/architecture/direction.md) explains how to choose between viable approaches and retire guidance that no longer improves outcomes as models advance.

This repository contains the [standard](standard/README.md), Lean 4 and TLA+ models, CLI and build tools. Install [DevNorm Kit](https://github.com/samuelj1519/devnorm-kit) to use the skills and bundled CLI. The Kit is generated from source tags.

## Get started

Use Git and the Bun version in `.bun-version`. Install the shared skills with the following command or copy the `skills/` directories from a verified Kit tag into your host's skill directory.

```sh
npx skills add samuelj1519/devnorm-kit -g
export PATH="$HOME/.agents/skills/devnorm/bin:$PATH"
command -v dn
dn --version
dn capabilities --json --expect "$HOME/.agents/skills/devnorm/capabilities.json"
```

Confirm the installed path, version and actual host loading. Agent Skills hosts include Codex, Antigravity (`agy`), Grok, Claude Code, Cursor and `omp`. Git hooks and optional host hooks need separate checks. To try unreleased features, build and check a local preview in the source repository.

```sh
KIT=$(mktemp -d)
bun run build --dirty --out "$KIT"
SKILL="$KIT/skills/devnorm"
"$SKILL/bin/dn" capabilities --json --expect "$SKILL/capabilities.json"
```

Require exit 0 and `ok=true`. Use that exact `"$SKILL/bin/dn"` for the examples below. Versions can coincide. On mismatch stop writes, preserve the ledger and restore the complete trusted package.

### Adopt in a project

Start with static `dn audit --format md`. Registration can trigger a migration. Before upgrading, stop old writers and hooks, close connections, back up the ledger and rehearse on a copy. The example assumes permission to register the project and install hooks, with `bun test` approved for offline checks.

```sh
dn init --project-id demo --state-dir "$HOME/.local/state/devnorm/demo" \
  --target-branch main --quick "bun test" --full "bun test"
```

Only after setup succeeds, inspect the effective `commitCmd`, `quickCmd` and `fullCmd`, including retained settings. Run `dn audit --probe` only if all are authorized and their dependencies and side effects are understood. The HEAD archive does not prevent external writes.

Use your own stable project ID and dedicated directory. For tracked settings, use `--update-config` to change selected fields. Only replace existing hooks with authorization. Review and land the approved `.devnorm/config.json` on the integration branch before starting the example task. Recover a missing registered ledger before proceeding. An unregistered temporary ledger cannot guarantee continuity across restarts or clones.

### Run a task

- For a known, bounded and reversible change preserving contracts, core journeys and guarantees, use `dn route --task "Correct a typo" --direct`. Verify independently. For an authorized commit stage intended files and run `dn gate commit`. Require `ok=true`, `guard.verdict=pass` and `checkStatus=passed`. Check discovery gaps and exceptions. Before 2.4 run `dn guard tests` separately first and verify the project check ran.
- For a core change, prepare the plan on a task branch. Run `dn route --task "Change checkout" --core-product --task-id T1 --plan-file plan.md --target-ref refs/heads/main`. Add `--remote origin` if the task includes remote delivery. Check the task ID and digest. Classification alone leaves the task unregistered.
- Read `currentCards` together and retain specialist and later cards. Obtain applicable non-author design approval before coding. Pin the candidate to T1, obtain independent sign-off, run the target gate and reconcile the actual result. Repeat the applicable checks if the plan, base or candidate changes. A bare `dn gate push` checks the local sentinel only.
- With 2.x, incomplete risk facts can exit 2. Supply the missing facts. For a multi-file plan use `--plan-set plan.json` in both registration and prior review. Optionally define mandatory checks and run `dn report check --task T1 --stage candidate --file report.json --require-pass`. See the [upgrade notes](CHANGELOG.md).
- Use `--area ui,tdd` and `--language zh` to guide card selection. Declare production impact with `--production` and supply risk facts. Omit `--direct` for production.
- With project access, resume by ID with `dn handoff --task T1 --format json`. For narrower access read only authorized records. Check registration, plan digest and next action before writing. For automation add `--require-pass` to `dn report check` to require `deliveryVerdict=pass`. Check receipts, deployment and user outcomes separately.

The [design and verification plan](docs/architecture/design-and-verification.md) explains architecture decisions and test value. Optionally group mandatory checks with `behaviors` in a plan set. Use the matching CLI and review the original inputs. `route --brief` omits model suggestions and `handoff --task T1 --brief` keeps the decision while trimming history. Omit the flag for full detail. Use `bun scripts/eval/cost.ts runs.jsonl baseline` for offline comparisons including failed attempts.

See the [Kit walkthrough](kit/templates/README.md.tmpl) for complete commands, and the [adoption template](templates/项目接入.md) for existing projects. The installed Kit corresponds to its tag. Use a source preview to try changes that have yet to ship.

## Defects and feedback

Use `dn route --help` for repair attempts and `dn health --help` for event IDs, scoped safeguards and outstanding work. Stop old writers before the first v8 write. See the [migration and evidence example](kit/templates/README.md.tmpl). Project evidence stays local. An authorized user can share a reviewed, sanitized `dn health feedback` draft via [Issues](https://github.com/samuelj1519/devnorm/issues/new/choose). The maintainer decides adoption and release.

## Models and implementation

| Area | Scope |
| --- | --- |
| [Standard](standard/README.md) and [task template](templates/正式任务单.md) | Responsibilities, approval boundaries, recovery and acceptance |
| [Lean 4](spec/DevNormSpec/Task.lean) | [Routing decisions](spec/generated/decision.md), task invariants, generated rules and [gate requirements](spec/generated/gates.json) |
| [TLA+](spec/protocols/ReleaseRefs.tla) | Bounded protocols for concurrency and lost receipts. Mutations check that removing selected guards produces a counterexample. |
| `src/dn/` and `src/guard/` | Single-file CLI, Git hooks, isolated checks and local SQLite evidence. CLI and runner tests check the mapping to real behavior. |
| `kit/` and `evals/` | Router, stage cards, explicit `devnorm-adopt`, `devnorm-recall` and `devnorm-health` skills. Offline estimates track text growth. |
| `src/kit/` | Deterministic projection, verification bound to exact inputs, atomic updates within each repository and separate readback of both targets |

## Maintain this repository

Prepare locked dependencies with `bun install --frozen-lockfile`. See [CONTRIBUTING.md](CONTRIBUTING.md) for prerequisites, the fixed pre-integration baseline, release preview, authorized execution and recovery.

| Goal | Command |
| --- | --- |
| Check locked outputs, rule blocks, links and essential instructions | `bun run check:standard` |
| Rebuild and audit Lean proofs with the pinned toolchain | `bun run spec:build` |
| Check affected TLA+ protocols and mutations with Java and the pinned jar | `bun run spec:protocols` |
| Measure card routing, reachability and estimated text growth | `bun run eval:kit` |
| [Score paired decisions](verification/reviews/goal-continuity.md) from independently reviewed attempts | `bun --no-install scripts/eval/decisions.ts score attempts.json A B` |
| Inspect current build size, digest and estimates | `bun run build --dirty` |
| Run affected checks | `bun run verify:quick` |
| Verify the exact combination before integration or release | `bun run verify --guard-base "$BASE_SHA" --version "$VERSION"` |
| Compare the Kit tag with a fresh build of the source tag | `bun run verify-kit "v$VERSION" --kit ../devnorm-kit` |

[Architecture review](docs/architecture/prior-review-redesign.md) · [Security](SECURITY.md) · [Changes](CHANGELOG.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
