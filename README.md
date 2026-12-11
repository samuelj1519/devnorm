# DevNorm

> Lean 4 verified engineering standard, deterministic `dn` Harness CLI, and sub-second verifiable Agent skill projection (`~2.5k tokens`).

English | [简体中文](README.zh-CN.md)

[![Verify](https://github.com/samuelj1519/devnorm/actions/workflows/verify.yml/badge.svg)](https://github.com/samuelj1519/devnorm/actions/workflows/verify.yml)
[![TLA+ Protocols](https://github.com/samuelj1519/devnorm/actions/workflows/protocols.yml/badge.svg)](https://github.com/samuelj1519/devnorm/actions/workflows/protocols.yml)
[![DevNorm Kit](https://img.shields.io/github/v/release/samuelj1519/devnorm-kit?label=devnorm-kit)](https://github.com/samuelj1519/devnorm-kit/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

DevNorm is a **Model + Harness** software collaboration standard for solo engineers and small teams. Humans own goals, product commitments, and authorization; deterministic rules are enforced by a Lean 4 / TLA+ specification kernel and the `dn` Harness CLI; AI coding agents load only minimal stage micro-cards on demand to exercise engineering judgment.

This repository holds the authoritative standard (`standard/`, Chinese), formal specifications (`spec/`), `dn` Harness CLI (`src/dn/`), and in-memory compiler (`src/kit/`). The installable AI Agent package is published as a pure compiled projection at **[samuelj1519/devnorm-kit](https://github.com/samuelj1519/devnorm-kit)** (`~2.5k tokens` total; works with **Codex, Antigravity `agy`, Grok, Claude Code, Cursor, and `omp`**; independently recomputable from source tags in `< 1 s`).

```text
spec/ (Lean 4 Core: 22 theorems, 0 sorryAx + 4 TLA+ protocols, 27/27 TLC runs)
  ├──► spec/generated/ + spec.lock.json ──► auto-synced rule blocks in standard/*.md
  ├──► src/dn/ (single-file zero-dep CLI + SQLite WAL + Git hooks)
  └──► src/kit/build.ts (< 200 ms) ──► devnorm-kit (1 router + 12 micro-cards + bin/dn)
                                         └── verify-kit <tag> (< 1 s byte-for-byte parity)
```

## Quick Start

### Install the Agent Skill Pack (Recommended)

```sh
npx skills add samuelj1519/devnorm-kit -g
```

Enable the `dn` CLI and universal Git `pre-commit` / `pre-push` hooks (requires Bun per `.bun-version`):

```sh
chmod +x ~/.agents/skills/devnorm/bin/dn
mkdir -p ~/.local/bin && ln -sf ~/.agents/skills/devnorm/bin/dn ~/.local/bin/dn
dn init --quick "bun run verify:quick" --full "bun run verify"
# Optional: separate <1s read-only commit check, explicit autofix, and host-agnostic role tiers:
# dn init --commit "bun run format:check" --fix "bun run format:write" --quick "bun run verify:quick" --full "bun run verify" --role-review deep
```

For offline or tag-pinned installs, clone `https://github.com/samuelj1519/devnorm-kit.git` at `--branch v1.4.0 --depth 1` and copy `skills/` into `~/.agents/skills/`.

### Explore & Maintain This Repository

| Goal | Entrypoint |
| --- | --- |
| Read the engineering standard (6 core docs, ZH) | [Standard Home](standard/README.md) |
| Inspect the Lean 4 proved 64-row route table & kernel | [Decision Table](spec/generated/decision.md) · [Lean 4 Kernel](spec/DevNormSpec/Task.lean) |
| Adopt DevNorm in a project (3 minimal templates, ZH) | [Project Setup](standard/2-任务与协作流程.md#21-项目准备与有界派工) · [Adoption Template](templates/项目接入.md) |
| Read the `v1.0.0` architecture redesign prior review | [Prior Design Review](docs/architecture/prior-review-redesign.md) |

## Core Architecture

| Component | Path | Responsibility & Guarantees |
| --- | --- | --- |
| **Concise Standard & Templates** | `standard/`, `templates/` | 6 core docs + 3 templates covering the deterministic ladder, 4-tier feedback loops, vertical slicing, design interrogation, diff unslop, property/differential testing, and Evidence Review |
| **Lean 4 SSOT + TLA+ Protocols** | `spec/`, `spec.lock.json` | 22 Lean 4 Core theorems (`-DwarningAsError=true`, zero `sorryAx`), 64/64 exhaustive routing table, 8 auto-synced rule blocks, 4 pure-concurrency TLA+ protocols (`27/27` TLC + `DisabledGuard` mutation runs passing) |
| **`dn` Deterministic Harness** | `src/dn/`, `src/guard/` | Single-file zero-dependency CLI (`~530 KB`): `init`, `audit`, `route` (with `recommended_roles`), `explain`, `candidate`, `review`, `guard tests` (comment/string-stripped 4-rule tokenizer), `gate`, `budget`, `handoff`, `health`, `report`, `hook` |
| **Ultra-Lean Micro-Cards & Eval** | `kit/`, `evals/`, `tests/` | 1 router (`193 tokens`) + 12 lazy-loaded stage cards (`≤ 250 tokens` each) + 3 explicit skills (`devnorm-recall`, `devnorm-adopt`, `devnorm-health`); Lean↔TS & TLA↔SQLite differential tests, PBT, and 10-scenario `eval:kit` |
| **In-Memory Compiler & Release** | `src/kit/` | Sub-200 ms deterministic memory build, tree-SHA cached verification, Git plumbing + CAS atomic release (`Conventional Commits` + changelog body), and `< 1 s` `verify-kit` recomputation |

## Maintenance Commands

| Goal | Command | Notes |
| --- | --- | --- |
| Doc, lock & card budget check (Bun only) | `bun run check:standard` | `< 50 ms`; verifies `spec.lock.json`, generated rule blocks, card token caps, and all relative links/anchors |
| Rebuild Lean 4 proofs & export SSOT | `bun run spec:build` | Requires pinned `lake` (`spec/lean-toolchain`); zero `sorryAx` audit, incremental 1–4 s |
| Run 4 TLA+ concurrency protocols & mutations | `bun run spec:protocols` | Requires `java` (e.g. `mise use -g java@temurin-25`) and pinned `tla2tools.jar` (`TLA2TOOLS` or `~/.cache/devnorm/tla2tools.jar`); on-demand for protocol edits |
| Run routing, coverage & token budget eval | `bun run eval:kit` | `< 20 ms`; checks 10 high-risk scenarios, 12/12 cards, 8/8 rules, and per-scenario token caps |
| Preview compiled `devnorm-kit` build | `bun run build --dirty --out /tmp/kit` | `< 200 ms`; emits standalone `bin/dn` + `~2.5k tokens` micro-cards |
| Affected quick check / full verification | `bun run verify:quick` / `bun run verify` | Standard, test-guard, card freshness, build assertions, typecheck, format, differential/property tests |
| Atomic two-repo release (`devnorm` → `devnorm-kit`) | `bun run release vX.Y.Z --kit ../devnorm-kit` | Git plumbing + CAS + annotated tags + `git push --atomic` + `ls-remote` readback |
| Independently verify any `devnorm-kit` tag | `bun run verify-kit vX.Y.Z --kit ../devnorm-kit` | `< 1 s` mathematical recomputation `Kit == build(sourceTag)` |

## Community & Licenses

- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) · Security: [SECURITY.md](SECURITY.md) · Changelog: [CHANGELOG.md](CHANGELOG.md)
- Original DevNorm content is licensed under [MIT](LICENSE); third-party attributions and licenses are preserved verbatim in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
