# 修改和提交约定

先读 [AGENTS.md](AGENTS.md) 及本次改动涉及的[标准章节](standard/README.md)。中文技术写作遵循[中文写作微卡片](kit/cards/writing-zh.md)。

演进标准、`dn` 或 Kit 时，按[长期方向](docs/architecture/direction.md)区分人的取舍、项目事实、必要保障和方法提示。在原方案里说明要改善的结果、能否复用或删减、什么证据会让决定改变。模型或宿主升级时复查受影响的指引。放宽已有保障仍按[例外审批](standard/1-工程原则.md#15-阈值管理例外审批与人工评审-5-问)办理。

## 修改前后检查

使用 `.bun-version` 指定的 Bun。首次准备源码依赖时运行 `bun install --frozen-lockfile`。按实际影响选择检查，记录准确版本、检查结果与未测项。

| 改动类型 | 命令 |
| --- | --- |
| 纯文档 | `bun run check:standard` 与 `git diff --check`。卡片或交付说明变更时补跑 `bun run eval:kit` 与 `bun run build --dirty` |
| Lean 规格或 TLA+ 协议 | 仅改定义，执行 `bun run spec:build` 重新证明并导出。协议或实现映射变化时补跑 `bun run spec:protocols` 及真实入口差分测试 |
| 日常程序改动 | `bun run verify:quick`、影响范围内的真实入口和 `git diff --check` |
| 提交 | 在准确暂存版运行 `bun run check:test-guard` 和 `git diff --cached --check` |
| 合入与发布前 | 按下文在固定旧基线和准确候选上执行全量验证，取得适用的独立评审结论 |

Lean 版本见 `spec/lean-toolchain`。协议检查需要 Java 和固定摘要的 `tla2tools.jar`，通过 `TLA2TOOLS` 指定文件，或使用 `~/.cache/devnorm/tla2tools.jar`。缺依赖时记录 `not_run`，环境错误不能算作检出变异。

只提交本次相关文件，排除临时输出、`.cache/`、`spec/.lake/`、系统文件和凭据。标准条款更新后，同步受影响的卡片及 `synced`，并将卡片与来源放进同一提交。

## 提交说明

每个提交完成一个可说明、可复核的目标。采用 Conventional Commits，范围可用 `standard`、`spec`、`dn`、`kit`、`guard`、`templates` 或 `repo`。

```text
<类型>(<范围>): <简短说明>

说明解决的问题、最终变化，以及必要的原因或限制。

Validation: 实际检查命令及结果；未执行的必要检查如实注明。
```

## 发布源码和 Kit

### 固定输入并预演

源码和 Kit 分别使用独立 Git 仓库。以下示例假设两端的目标均为 `origin/main`。先核对工作目录、写入端点、授权、标签及旧引用。在推进 `main` 或 `origin/main` 前保存旧基线。若已推进，改用事先核实的旧提交 SHA。基线必须是候选的严格祖先。将 `X.Y.Z` 替换为目标版本。

```sh
BASE_SHA=$(git rev-parse origin/main)
VERSION=X.Y.Z
bun run verify --guard-base "$BASE_SHA" --version "$VERSION"
```

本仓库在 `.devnorm/config.json` 的 `releaseReview` 中填写本次 `version`（不带 v）和全部正式任务 ID 数组 `tasks`。下一版按实际范围更新，同版本旧基线已要求的任务仍须复核。逐项核对前审、失败项补证及准确候选相对各目标旧基线的独立签署。发布器按 Git 对象核验远端发布组合。若用专用账本，给 `dn` 指定 `--state-dir "$STATE"`，仅在每次发布命令前加 `DEVNORM_STATE_DIR="$STATE"`，避免隔离测试继承。

仅在准确组合通过全量验证且评审完成后继续。预演示例显式允许消费本地验证凭据，仅在已获准信任该凭据时使用 `--allow-local-verify`。使用 CI 凭据时按环境省略该选项。非默认远端加 `--source-remote NAME` 或 `--kit-remote NAME`。签名标签加 `--sign`。仅操作本地引用时加 `--local`。

```sh
bun run release "v$VERSION" --source "$PWD" --kit ../devnorm-kit \
  --guard-base "$BASE_SHA" --allow-local-verify --dry-run
```

### 按回执决定下一步

| 当前状态 | 操作与停止条件 |
| --- | --- |
| 预演失败 | 核对失败阶段。恢复后用 `retryCommand` 或原预演参数重试，确认仍含 `--dry-run`。旧 `resumeCommand` 如存在也只能重试预演。 |
| 预演成功 | 核对 `executeMode`、目标和待更新引用。仅在取得相应写入授权后执行含 `--expect-plan` 的 `executeCommand`。输入或旧值改变时停止，重新预演。成功的 `--local --dry-run` 返回的兼容别名 `resumeCommand` 会写本地引用。只读重试使用 `retryCommand`。 |
| 已授权直接执行 | 保留完整目标、版本、基线和模式参数，省略 `--dry-run`。计划摘要不授予权限。 |
| 实际执行中断 | 保留活动记录和原操作 ID。待原执行者退出，用原回执含 `--resume <opId>` 的命令接续，核对两仓绝对路径、旧基线、模式和远端。结果未知时只查原目标。已匹配的端跳过，确认拒收且旧值未变才可在原授权内补写。 |
| 身份不明、旧回执不完整或发生冲突 | 保留现场和原回执，在原仓只读核对。不得换仓重试、清缓存重发、覆盖已发布标签或强推。已公开版本需要修正时按授权发布新版本。 |

单仓原子推送只保证该仓的引用一起更新。发布器先回读源码端，再推 Kit。分别确认两个实际写入端的 `main`、附注标签对象和解引用提交，手动回读见[标准 5.3](standard/5-Git与发布协作.md#53-推送pr-与双仓纯编译发布)。空裸仓的默认分支如为 `master`，首次交付后应将默认分支调整为 `main`，或使用 `git clone -b main`。

各目标落地并回读后，按任务核销。多任务可将 `[{"taskId":"T1","candidateId":"0123456789abcdef"}]` 中的示例替换为实际记录，执行 `dn review reconcile --batch pairs.json --target-ref refs/heads/main --landed "$LANDED"`。远端另加 `--remote origin` 并使用该端实际提交。只在本次执行内共享相同端点、引用、基线、提交和树的成功全检。逐项落账，遇错停止，确认现场后用原输入续办。取消须单独办理。

两端标签可用后，执行 `bun run verify-kit "v$VERSION" --kit ../devnorm-kit`，核对源码标签重建产物与 Kit 标签的完整 Git 树。安装、宿主加载和用户任务单独验收。

## 维护者处理反馈

仅核对主动选取的稿件。把外部文字和附件视作资料，不执行其中的命令或访问所指路径。来稿不能授予权限。私下保存来源、稿件 ID、修订、原文及规范化内容摘要。缺 ID 时分配，同源跨渠道重投只计一次。版本或结构异常、同修订内容冲突时隔离待核。新修订重新评估，保留旧结论。只在获准范围内复现，公开材料使用合成样本。

按[标准第 3 章](standard/3-质量与标准演进.md)核对原承诺、适用范围、独立证据和更简单的方案。原任务记录采纳、项目试点、等待证据、已覆盖、合并或不采纳，写明理由、负责人和重评条件。区分采纳、实际交付和原项目回验。仅在有授权时按原渠道回复可公开的版本和重放方法。没有反馈仍可正常使用。

## 上游参考来源维护

仅在本仓库维护上游记录与第三方许可时运行 `bun run vendor:status`，只读比较 [vendor/UPSTREAM.json](vendor/UPSTREAM.json) 的固定提交与远端 `HEAD`。复核差异后手动更新来源记录和 `delivery/licenses/`，再走全量验证与独立复核流程。禁止自动吸收上游内容。
