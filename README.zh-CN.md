# DevNorm

> Lean 4 形式化验证开发标准、确定性 `dn` Harness CLI 与亚秒级可重算 Agent 能力包（全包约 `2.5k tokens`）。

[English](README.md) | 简体中文

[![Verify](https://github.com/samuelj1519/devnorm/actions/workflows/verify.yml/badge.svg)](https://github.com/samuelj1519/devnorm/actions/workflows/verify.yml)
[![TLA+ Protocols](https://github.com/samuelj1519/devnorm/actions/workflows/protocols.yml/badge.svg)](https://github.com/samuelj1519/devnorm/actions/workflows/protocols.yml)
[![DevNorm Kit](https://img.shields.io/github/v/release/samuelj1519/devnorm-kit?label=devnorm-kit)](https://github.com/samuelj1519/devnorm-kit/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

DevNorm 是一套面向个人与小团队的 **Model + Harness** 协作开发规范。人负责目标、产品承诺与授权；确定性规则由形式化内核与 `dn` Harness 强制执行；模型只在授权范围内按需读取极简微卡片并做出工程判断。

本仓库维护标准正文、形式化规格内核、`dn` Harness CLI 与交付包编译器；面向 AI Agent 的可安装能力包发布在独立纯编译投影仓库 **[DevNorm Kit](https://github.com/samuelj1519/devnorm-kit)**（全包约 `2.5k tokens`，支持 **Codex、Antigravity `agy`、Grok、Claude Code、Cursor 与 `omp`**，任何人可在 1 秒内从源码标签重算验证）。

```text
spec/（Lean 4 Core：22 定理零 sorryAx + 4 个 TLA+ 并发协议 27/27 TLC 通过）
  ├──► spec/generated/ + spec.lock.json ──► 自动同步 standard/*.md 生成条款块
  ├──► src/dn/（单文件零依赖 CLI + SQLite WAL + 跨宿主 Git hooks）
  └──► src/kit/build.ts（< 200 ms）──► devnorm-kit（1 路由 + 12 微卡片 + bin/dn）
                                         └── verify-kit <tag>（< 1 s 逐字节重算验真）
```

## 快速开始

### 安装 Agent 能力包（推荐）

```sh
npx skills add samuelj1519/devnorm-kit -g
```

开启 `dn` CLI 与跨宿主 Git 硬门禁（需本机已有 Bun，见 `.bun-version`）：

```sh
chmod +x ~/.agents/skills/devnorm/bin/dn
mkdir -p ~/.local/bin && ln -sf ~/.agents/skills/devnorm/bin/dn ~/.local/bin/dn
dn init --quick "bun run verify:quick" --full "bun run verify"
# 可选：分离极速只读提交检查、一键自愈与跨宿主角色档位：
# dn init --commit "bun run format:check" --fix "bun run format:write" --quick "bun run verify:quick" --full "bun run verify" --role-review deep
```

如需离线安装或严格锁定 Git 标签，也可使用 `git clone --branch v1.4.0 --depth 1 https://github.com/samuelj1519/devnorm-kit.git` 手动复制 `skills/` 到 `~/.agents/skills/`。

### 阅读与维护本仓库

| 目标 | 入口 |
| --- | --- |
| 阅读开发标准（6 份核心文档） | [标准首页](standard/README.md) |
| 查看 Lean 4 证明的路由决策表与规则内核 | [路由决策表](spec/generated/decision.md) · [Lean 4 内核](spec/DevNormSpec/Task.lean) |
| 为项目接入标准与模板（3 份极简模板） | [项目准备](standard/2-任务与协作流程.md#21-项目准备与有界派工) · [接入模板](templates/项目接入.md) |
| 查看架构重构前置设计评审记录 | [前置设计评审记录](docs/architecture/prior-review-redesign.md) |

## 核心架构

| 组件 | 路径 | 职责与保障 |
| --- | --- | --- |
| **精炼开发标准与模板** | `standard/`、`templates/` | 6 份核心文档 + 3 份模板，覆盖确定性阶梯、4 层反馈环、方案拷问、垂直切片、diff 去水、死代码清理、AST codemod、性质/差分测试与 Evidence Review |
| **Lean 4 SSOT + TLA+ 协议** | `spec/`、`spec.lock.json` | 22 条 Lean 4 Core 定理（`-DwarningAsError=true`、零 `sorryAx`）、64/64 路由穷举、8 条条款自动同步、4 个并发 TLA+ 协议（`27/27` TLC + 守卫变异通过） |
| **`dn` 确定性 Harness** | `src/dn/`、`src/guard/` | 单文件零依赖 CLI（约 530 KB）：`init`、`audit`、`route`、`explain`、`candidate`、`review`、`guard tests`、`gate`、`budget`、`handoff`、`health`、`report`、`hook` |
| **极简微卡片与 Eval 套件** | `kit/`、`evals/`、`tests/` | 1 个主路由（193 tokens）+ 12 张阶段微卡片（每张 ≤ 250 tokens）+ 3 个显式技能（`devnorm-recall`、`devnorm-adopt`、`devnorm-health`）；内置 Lean↔TS、TLA↔SQLite 差分测试、PBT 与 10 场景 `eval:kit` |
| **内存编译器与可重算发布** | `src/kit/` | 亚秒级内存构建、按 Git tree 缓存的全量验证、Git plumbing + CAS 原子发布与 `< 1 s` `verify-kit` 重算校验 |

## 核心维护命令

| 目标 | 命令 | 说明 |
| --- | --- | --- |
| 纯文档与锁一致性检查（仅需 Bun） | `bun run check:standard` | `< 50 ms`，校验 `spec.lock.json`、生成条款块、微卡片预算与全部链接锚点 |
| 编译 Lean 4 定理并重新导出 SSOT | `bun run spec:build` | 需已安装的固定版 `lake`，零 `sorryAx` 审计，增量 1–4 s |
| 运行 4 个并发 TLA+ 协议与变异检查 | `bun run spec:protocols` | 需已安装的 `java`（如 `mise use -g java@temurin-25`）与固定 SHA 的 `tla2tools.jar`（`TLA2TOOLS` 或 `~/.cache/devnorm/tla2tools.jar`），仅协议变更时按需运行 |
| 运行微卡片路由与预算 Eval 套件 | `bun run eval:kit` | `< 20 ms`，校验 10 个高危场景、12/12 卡片与 8/8 规则覆盖及 Token 上限 |
| 亚秒级内存构建交付包预览 | `bun run build --dirty --out /tmp/kit` | `< 200 ms`，输出含零依赖 `bin/dn` 与约 `2.5k tokens` 微卡片的完整包 |
| 按受影响范围快检 / 全量验证 | `bun run verify:quick` / `bun run verify` | 含标准、测试守卫、构建断言、类型、格式、差分/性质测试与 Eval |
| 一键双仓发布（源码 → `devnorm-kit`） | `bun run release vX.Y.Z --kit ../devnorm-kit` | Git plumbing + CAS 更新 + 附注/签名标签 + 原子推送 + `ls-remote` 回读 |
| 独立数学重算验证任意 Kit 标签 | `bun run verify-kit vX.Y.Z --kit ../devnorm-kit` | `< 1 s` 重算 `Kit == build(sourceTag)`，无需信任发布者手写收据 |

## 文档与许可说明

- 贡献约定：[CONTRIBUTING.md](CONTRIBUTING.md) · 安全策略：[SECURITY.md](SECURITY.md) · 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 本仓库自有内容采用 [MIT](LICENSE) 许可，第三方许可与上游来源声明随包完整保留在 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
