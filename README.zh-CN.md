# DevNorm

[English](README.md) | 简体中文

[![Verify](https://github.com/samuelj1519/devnorm/actions/workflows/verify.yml/badge.svg)](https://github.com/samuelj1519/devnorm/actions/workflows/verify.yml)
[![TLA+ Protocols](https://github.com/samuelj1519/devnorm/actions/workflows/protocols.yml/badge.svg)](https://github.com/samuelj1519/devnorm/actions/workflows/protocols.yml)
[![DevNorm Kit](https://img.shields.io/github/v/release/samuelj1519/devnorm-kit?label=devnorm-kit)](https://github.com/samuelj1519/devnorm-kit/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

DevNorm 帮助个人和小团队把工程判断交给编程 Agent。人确定目标、取舍并授权写入，Agent 在授权范围内选择方法。`dn` 对任务分级、保护已有测试，并按准确的 Git 对象核对候选证据。正式任务由非作者独立复核。

[长期方向](docs/architecture/direction.md)说明如何在多条可行路线间做选择，以及如何随模型能力提升，逐步撤去不再改善结果的指引。

本仓库维护[标准正文](standard/README.md)、Lean 4 与 TLA+ 模型、CLI 和编译工具。日常使用请安装 [DevNorm Kit](https://github.com/samuelj1519/devnorm-kit)。Kit 由源码标签生成，内含技能和可独立执行的 `dn`。

## 快速开始

准备 Git 和 `.bun-version` 指定的 Bun。可以用以下命令安装共享技能，也可把已验证的 Kit 标签下 `skills/` 中的技能目录复制到宿主技能目录。

```sh
npx skills add samuelj1519/devnorm-kit -g
export PATH="$HOME/.agents/skills/devnorm/bin:$PATH"
command -v dn
dn --version
dn capabilities --json --expect "$HOME/.agents/skills/devnorm/capabilities.json"
```

核对安装路径、版本和实际宿主加载情况。适用宿主包括 Codex、Antigravity（`agy`）、Grok、Claude Code、Cursor 和 `omp`。Git 钩子与可选的宿主钩子分别验证。试用未发布功能时，请在源码仓库生成独立预览，核对随包命令。

```sh
KIT=$(mktemp -d)
bun run build --dirty --out "$KIT"
SKILL="$KIT/skills/devnorm"
"$SKILL/bin/dn" capabilities --json --expect "$SKILL/capabilities.json"
```

确认退出 0 且 `ok=true`，下文的 `dn` 均使用已核对的 `"$SKILL/bin/dn"`。版本号可能相同。能力不匹配时停止写入，保留账本并恢复完整的可信包。

### 接入项目

先用 `dn audit --format md` 做静态检查。登记可能触发迁移。升级前停止旧写入器和钩子，关闭连接，备份账本并在副本演练。以下示例假定已获准登记项目、安装钩子并用 `bun test` 离线检查。

```sh
dn init --project-id demo --state-dir "$HOME/.local/state/devnorm/demo" \
  --target-branch main --quick "bun test" --full "bun test"
```

登记成功后核对工作区实际保留的 `commitCmd`、`quickCmd` 和 `fullCmd`。仅在全部命令已获准、依赖与副作用已查清时运行 `dn audit --probe`。隔离树不能阻止外部写入。

按项目替换稳定 ID、独立的仓外账本目录、目标分支和检查命令。已有配置用 `--update-config` 更新指定字段。替换自管钩子前须取得授权。开始示例任务前，先按项目流程把获批的 `.devnorm/config.json` 纳入目标基线。登记过的账本丢失时先恢复原关联。未登记的临时状态无法保证跨重启或跨克隆延续。

### 执行任务

- 影响已知、有界可恢复，且保持原契约、核心流程与关键保证时，可运行 `dn route --task "修正文案错字" --direct`。独立确认结果。获准提交后暂存预期文件，运行 `dn gate commit`。核对 `ok=true`、`guard.verdict=pass`、`checkStatus=passed`，查清盲区与例外。2.4 之前的版本仍须先执行 `dn guard tests` 并核实项目检查实际执行。
- 改动核心流程时，先在任务分支准备方案，执行 `dn route --task "修改结算流程" --core-product --task-id T1 --plan-file plan.md --target-ref refs/heads/main`。需要远端交付时加 `--remote origin`。核对任务 ID 和方案摘要。仅传事实做分级不会登记任务。
- 阅读返回的卡片。需要前审时，取得非作者批准后再开始实现。固定 T1 的准确候选，完成独立复核与目标检查后，按实际落地结果核销。方案、基线或候选变化时重新取得适用证据。无参 `dn gate push` 只检查本地哨兵。
- 2.x 缺少风险事实时可能退出 2，请按提示补齐。多文件方案在登记与前审时都用 `--plan-set plan.json`。列出必验项后用 `dn report check --task T1 --stage candidate --file report.json --require-pass` 检查。升级与回退见[变更记录](CHANGELOG.md)。
- 可用 `--area ui,tdd` 和 `--language zh` 指明领域及目标语言。影响生产时传 `--production` 并补齐风险事实，不能与 `--direct` 同用。
- 仅获准查看指定记录时只查原件。有项目读取权限时用 `dn handoff --task T1 --format json`，核对登记、方案摘要和下一步。脚本在 `dn report check` 后加 `--require-pass`，仅在 `deliveryVerdict=pass` 时返回 0。目标回执、部署、用户验收与收益分别核实。

完整命令见[项目接入模板](templates/项目接入.md)和 [Kit 操作示例](kit/templates/README.md.tmpl)。已安装的 Kit 以所选标签对应的版本为准。

[设计与验证方案](docs/architecture/design-and-verification.md)说明架构取舍和测试价值。方案清单可用 `behaviors` 关联同阶段、同目标的必验项。先读 `currentCards`，保留专项卡和后续义务。`route --brief` 省略模型建议，`handoff --task T1 --brief` 精简历史，省略该选项可查完整回执。用 `bun scripts/eval/cost.ts runs.jsonl baseline` 离线比较每次严格成功的成本，失败尝试也计入。

## 缺陷处理与自愿反馈

用 `dn route --help` 查询修复尝试的登记方式。用 `dn health --help` 核对独立事件、措施修订和未决责任。首次写入 v8 前先停止旧版写入者，见[迁移和证据示例](kit/templates/README.md.tmpl)。原始经验留在项目内。`dn health feedback` 仅生成离线草稿，按授权脱敏后可自愿通过[问题入口](https://github.com/samuelj1519/devnorm/issues/new/choose)反馈。采纳与发布由维护者决定。

## 模型与实现

| 位置 | 职责 |
| --- | --- |
| [开发标准](standard/README.md)与[正式任务单](templates/正式任务单.md) | 明确职责、授权边界、恢复与验收方式 |
| [Lean 4](spec/DevNormSpec/Task.lean) | 证明[路由决策](spec/generated/decision.md)与任务不变量，导出规则块和[门禁表](spec/generated/gates.json) |
| [TLA+](spec/protocols/ReleaseRefs.tla) | 在有限模型内检验并发和丢回执协议，移除指定守卫后核查反例 |
| `src/dn/`、`src/guard/` | 单文件 CLI、Git 钩子、隔离检查和本地 SQLite 证据。用实际 CLI 和测试运行器核对模型与实现 |
| `kit/`、`evals/` | 主路由、阶段卡片及显式技能 `devnorm-adopt`、`devnorm-recall` 和 `devnorm-health`。离线估算只反映文本规模 |
| `src/kit/` | 确定性编译、按准确输入验证、仓内原子更新与两端分别回读 |

## 维护本仓库

使用 `bun install --frozen-lockfile` 准备锁定依赖。工具要求、固定合入前旧基线、发布预演、授权执行和恢复见[贡献约定](CONTRIBUTING.md)。

| 目标 | 命令 |
| --- | --- |
| 校验锁定产物、规则块、链接与关键指引 | `bun run check:standard` |
| 使用固定工具链重新证明并审计 Lean 规格 | `bun run spec:build` |
| 使用 Java 与固定摘要的 jar 检查 TLA+ 协议和变异 | `bun run spec:protocols` |
| 检查场景路由、卡片和规则覆盖、文本估算变化 | `bun run eval:kit` |
| 核对独立判分记录并计算[题对全对率](verification/reviews/goal-continuity.md) | `bun --no-install scripts/eval/decisions.ts score attempts.json A B` |
| 查看当前构建大小、摘要与预算估算 | `bun run build --dirty` |
| 按改动范围快检 | `bun run verify:quick` |
| 合入或发布前验证准确组合 | `bun run verify --guard-base "$BASE_SHA" --version "$VERSION"` |
| 从源码标签重建并核对 Kit 标签 | `bun run verify-kit "v$VERSION" --kit ../devnorm-kit` |

[架构前审](docs/architecture/prior-review-redesign.md) · [安全策略](SECURITY.md) · [更新日志](CHANGELOG.md) · [MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
