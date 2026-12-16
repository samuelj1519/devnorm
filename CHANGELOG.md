# Changelog

## 2.4.0 (2026-12-16)

- Use `dn gate commit` once before a normal commit. Check `ok=true`, `guard.verdict=pass` and `checkStatus=passed`. The guard now reports discovery gaps and approval evidence. A blocked guard stops before project commands run.
- Keep standalone `dn guard tests` for diagnosis, explicit allowances and range checks. Git hooks still recheck at write time. Older Kits still require both explicit steps.
- Separate static adoption checks from authorized probes, scope history recovery to permitted records and distinguish health queries from commands and cycle changes. The ledger format remains v8. Upgrade the skill and CLI together.

## 2.3.0 (2026-12-15)

- Revisit the user’s priority and latest constraints when resuming work. A matching plan covers only registered inputs. Use the existing handoff note for an approved reference.
- Challenge alternatives during independent review and limit expansion to verified assumptions. Report overall outcomes, assisted cases and remaining gaps separately.
- No new mandatory step, dependency, CLI operation or ledger migration from 2.2.0. Maintainer evaluation cases stay out of the Kit.

## 2.2.0 (2026-12-14)

- Choose a repair against real impact, support horizon and authority. Route confirmed regressions and repeated failed repairs to the debug card. Optionally record distinct attempts with `dn route --repair`.
- Track recurring events and scoped safeguards separately. Preserve closure snapshots, owners and new counterexamples. A ticket alone does not establish effectiveness.
- Use `dn health feedback` to prepare an offline draft. No automatic sharing, model calls, account or new dependency.
- Before the first v8 write, stop older writers and close connections. Read-only v7 task and health queries leave the database unchanged. Migration saves a verified backup. Keep all writers on the same version. Stop writes and reconcile new records before rollback.

## 2.1.0 (2026-12-13)

- Compare architecture alternatives against real constraints. Plan independent checks for critical outcomes, recovery and unaffected state.
- Optionally map behaviors to mandatory checks within one stage and target. Existing plans keep their semantics. Upgrade the complete Kit before using mappings. Restore the matching CLI and original plan on rollback.
- Use current-stage cards and opt-in brief receipts. Preserve approvals, outstanding actions and full evidence. Review exact test replacement evidence.
- Report estimated text growth separately from verified behavior and measured cost per strict success. No new runtime dependency or ledger migration.

## 2.0.1 (2026-12-13)

- 修复 2.0.0 源码仓在干净环境中的两处验证失败。Git 钩子可使用固定的源码入口，无需预装全局 dn。根目录的依赖链接与实体目录均被忽略，其他未跟踪文件仍可检出。Kit 使用规则与 2.0.0 一致。

## 2.0.0 (2026-12-13)

- **升级前**停用旧写入器，备份原账本并在副本演练升级至 v7。整体更换技能和 CLI，用 `dn capabilities --json --expect` 指定随包清单核对。旧脚本仅传任务描述可能收到 `incomplete-route-facts` 并退出 2。补充事实，仅在满足直接任务全部条件时用 `--direct`。命令不接受重复选项。
- 正式任务支持准确方案前审、按目标追踪、非作者复核和 `dn handoff` 续办。可选 `--plan-set` 固定多文件方案和必验项。`dn report check --task T1 --stage candidate --require-pass` 可检查漏项、错版、错因和检查器失败。旧单文件报告不推断必验集合。
- 发布前核对版本对应的必审任务。相同落地组合支持批量核销。更新中英文选卡、反例、复发复验与宿主配置指引，Cursor 模板位于 `hooks/cursor/hooks.json`。实际加载与业务收益须另验。
- 需要回退时保留新账本和日志，旧版配升级前的备份在隔离目录恢复。升级后已有写入须先对账，不能覆盖新记录或用空库续办。

## 1.4.0 (2026-12-11)

新增周期性架构体检调度与 `HealthInv` 原子账本命令 `dn health`，以及显式按需能力包 `devnorm-health`（补齐入场 `devnorm-adopt`、交接 `devnorm-recall`、演进 `devnorm-health` 三阶段显式能力包闭环；全量向下兼容 `1.3.x`，日常路由与 12 张阶段微卡片 Token 零增长）：

### `dn` Harness（`src/dn/`）
- **可选体检配置 `healthCmds`**：`.devnorm/config.json` 新增向下兼容的 `healthCmds`（1–10 项具名只读体检命令，`cmd[0]` 禁空白且 `name` 去重）。
- **周期体检调度与 `HealthInv` 原子账本 `dn health`**：新增 `dn health <run|open|finding|prevent|resolve|close|status>`：
  - `run`（严格只读不落库）在仓库根路径约束下有界执行 `healthCmds`，未配置或工具缺失（`ENOENT`/`EACCES`）如实记 `not_run` / `uncovered`；
  - `open` / `finding` / `prevent` / `resolve` / `close` 基于外部 `--state-dir` SQLite WAL（`BEGIN IMMEDIATE`）与 Lean 4 `Health.lean` 精确同构，跨周期累计同类问题第 2 次发现且未登记防复发措施或存在未核销阻断项时硬阻断结案；
  - `status` 严格只读并兼容无 `health_*` 表的旧 `state.sqlite`。

### 显式能力包、标准与差分测试（`kit/explicit/`、`standard/`、`tests/`）
- **显式技能 `devnorm-health`**：新增 `kit/explicit/devnorm-health/SKILL.md`（`disable-model-invocation: true`，`<= 250` raw tokens），随 `buildKit` 自动投影至 `skills/devnorm-health/` 与独立 `THIRD_PARTY_NOTICES.md`（全包 35 文件、`explicitSkillCount: 3`、`agentReachableTokens: 3142`）。
- **Lean 4 `Health.lean` ↔ SQLite 差分测试**：新增 60 条随机单周期轨迹与多周期跨类隔离测试，验证 `HealthInv` 100% 一致；同步 `standard/3-质量与标准演进.md`（§3.1–3.2）与中英文 README / Kit README 模板。

## 1.3.0 (2026-12-11)

新增存量项目只读接入诊断命令 `dn audit` 与显式按需接入能力包 `devnorm-adopt`，补齐显式技能确定性校验与老项目渐进接入指引（全量向下兼容 `1.2.x`，日常路由与 12 张阶段微卡片 Token 零增长）：

### `dn` Harness（`src/dn/`）
- **存量项目只读诊断 `dn audit`**：新增 `dn audit [--cwd <dir>] [--format json|md] [--probe] [--large-file-mb <N>] [--probe-timeout-ms <ms>]`，离线只读扫描 Git 状态、大体积跟踪 blob（`-z` NUL 路径并过滤子模块）、未纳管 Git hooks 与 `core.hooksPath`、锁文件、`test-guard` 未覆盖语言/测试候选、CI 兜底与 `AGENTS.md` 体积，并对磁盘读取施加正则文件、`realpathSync` 路径约束与 1 MiB 上限；支持显式 `--probe` 在隔离 `git archive` 目录中有界超时试跑项目命令。
- **隔离树临时目录清理修复**：导出并修复 `materializeTreeIsolated` 异常路径下的临时目录泄漏。

### 显式能力包与编译器（`kit/explicit/`、`src/kit/`、`src/spec/`）
- **显式接入技能 `devnorm-adopt`**：新增 `kit/explicit/devnorm-adopt/SKILL.md`（`disable-model-invocation: true`，245 raw tokens），围绕 `dn audit` 摸底、历史门禁「准入 4 问」退场审批、基线冻结与垂直切片拆单编排老项目冷启动，所有实际修改严格交回主 `devnorm` 流程执行。
- **显式技能自动校验与投影**：`src/kit/cards.ts` 新增 `loadAndValidateExplicitSkills`（校验 `disable-model-invocation: true`、目录名对齐、≤250 raw tokens、LF 换行与零禁止外链），接入 `check:standard` 与 `buildKit` 自动投影独立 `SKILL.md` 与 `THIRD_PARTY_NOTICES.md`。

### 标准与接入模板（`standard/`、`templates/`）
- 在 `standard/2-任务与协作流程.md`（§2.1）与 `templates/项目接入.md` 串联存量项目渐进接入要点与核对清单。

## 1.2.0 (2026-12-11)

补齐跨宿主角色档位路由、确定性会话交接快照、轻量化方案拷问/垂直切片/收口去水，并首次实测跑通全部 4 个 TLA+ 并发协议与守卫变异检查（全量向下兼容 `1.1.x`）：

### `dn` Harness（`src/dn/`）
- **按角色分配模型与推理档位**：`.devnorm/config.json` 与 `dn init` 新增可选 `roles`（`--role-design`/`--role-implement`/`--role-review`/`--role-research`，支持 `tier`、`model`、`reasoning` 且 fail-closed 严格校验）；`dn route` 输出主机无关的 `recommended_roles`，仅覆盖 `tier` 时自动联动默认 `reasoning`。
- **只读会话交接快照 `dn handoff`**：新增 `dn handoff [--format json|md] [--out <path>] [--task <id>] [--note <text>] [--next <step>]`，离线只读汇总 Git 状态（支持 UTF-8 中文路径）、配置、候选、复核、预算与未决操作 ID，对损坏配置/空库优雅降级并拦截 `.git/` 与 `stateDir` 误写，与 `devnorm-recall` 形成读写闭环。

### 标准、模板与微卡片（`standard/`、`templates/`、`kit/`）
- **方案拷问、减法优先、垂直切片与收口去水**：零新增微卡片，将“减法优先”“前提/多方案拷问”“垂直切片拆单”与“提交/复核前 diff 去水（Unslop）”精炼融入现有标准、模板与 `prior-review`/`design`/`review`/`close` 四张微卡片（全包微卡片 `2,466 tokens`，10/10 Eval 场景通过）。

### 形式化协议与发布工程（`spec/`、`src/kit/`、`.github/workflows/`）
- **TLA+ TLC 实测跑通与按需 CI**：修复 `ReleaseRefs.tla` 在远端并发写入且中断耗尽时缺少 CAS 拒推回读迁移（`PushSourceRejected`/`PushKitRejected`）导致的死锁，本地 4 个协议 + 23 次 `DisabledGuard` 守卫变异共 27 次 TLC 全部通过；`src/spec/sync.ts` 支持 `TLA2TOOLS` → `~/.cache/devnorm/tla2tools.jar` 与 `JAVA`/`PATH`/`mise` 韧性探测，新增按路径触发的 `.github/workflows/protocols.yml`。
- **规范 `devnorm-kit` 发布提交**：`src/kit/release.ts` 自动按 Conventional Commits（`chore(release): release devnorm-kit v<version>`）+ `CHANGELOG.md` 变更正文 + 标准 Git trailers 生成交付包提交。

## 1.1.1 (2026-12-11)

精简交付包技能清单并修正微卡片新鲜度元数据，全量向下兼容 `1.1.0`：

- **移除维护者专用技能 `devnorm-sources`**：不再随 `devnorm-kit` 分发仅限源码仓维护者使用的 `devnorm-sources` 技能（现包含 `devnorm` 与 `devnorm-recall` 两个技能，全包约 `2,517 tokens`）；原有的 3 步上游参考维护流程收纳至 `CONTRIBUTING.md`，完整保留 `vendor/UPSTREAM.json`、`delivery/licenses/`、`bun run vendor:status` 与各独立技能单元的 `THIRD_PARTY_NOTICES.md`。
- **修复 `writing-zh` 新鲜度元数据**：移除 `kit/cards/writing-zh.md` frontmatter 中对 `CONTRIBUTING.md` 的反向引用，避免维护 `CONTRIBUTING.md` 时误触发 `cards:freshness` 门禁。

## 1.1.0 (2026-12-11)

吸收现代项目模板与 Model + Harness 日常工程底座实践，全量向下兼容 `1.0.0`：

### 标准、模板与微卡片（`standard/`、`templates/`、`kit/cards/`）
- **4 层反馈环与自愈分离**：明确区分提交级（`< 1 s` 只读）、迭代级（秒级）、交付级（开发者/Agent/CI 共用离线 DoD）与低频巡检级（联网安全/许可/模糊/基准），分离只读检查与显式一键自愈，要求项目脚本全程零交互调用。
- **反“表演式代码”指标与作用域豁免**：明确禁止将 100% 覆盖率、严苛复杂度/行数阈值、变异测试或私有注释设为日常硬卡点（仅作诊断报告）；生产代码从严、测试代码按作用域定向放宽且局部豁免必附理由。
- **多 Worktree 并发与外部重工具回退**：明确动态端口（`port: 0`/env）、独立产物目录、单一锁文件写者，以及外部重二进制「环境变量 → 本地版本复用 → 缺失指引」不污染生产依赖图。
- **一键运行态可观测自检**：在验证与 UI 验收章节鼓励提供 Agent 一键可执行的运行态自检命令，拦截未捕获异常、契约失败、横向溢出与无障碍违例。
- **门禁「准入 4 问」与 `≤ 1 页` 接入模板**：在质量演进章节加入新增门禁反膨胀过滤（抓真错 / 原生可替代 / 离线并发安全 / 反馈划算），并将 `templates/项目接入.md` 收敛为常驻四要素且不复述配置文件细则。

### `dn` Harness（`src/dn/`）
- `.devnorm/config.json` 与 `dn init` 新增向下兼容的可选字段 `commitCmd`（`--commit`）与 `fixCmd`（`--fix`）。
- `dn gate commit` 优先在隔离暂存树上只读执行 `commitCmd`（未设时回退 `quickCmd`），绝不静默改写暂存区；`dn gate commit` 与 `dn gate integrate` 失败且已配置 `fixCmd` 时均输出 `fixHint` 指引显式自愈。

## 1.0.0 (2026-12-10)

DevNorm 1.0.0 正式版：以 **Lean 4 Core SSOT + `dn` 确定性 Harness + 极简微卡片能力包（`devnorm-kit`）** 为核心的 Model + Harness 协作开发标准。

### 标准与形式化内核（`standard/`、`templates/`、`spec/`）
- 精炼为 **6 份核心标准文档** 与 **3 份极简模板**，覆盖确定性阶梯、死代码/旧 API 清理、AST codemod、Property-based/Differential 测试、Evidence Review 与四层验证证据。
- **Lean 4 Core（v4.19.0，无 Mathlib）** 作为唯一事实源：22 条内核证明定理，`-DwarningAsError=true` 与 `Lean.collectAxioms` 零 `sorryAx` 审计；64/64 路由穷举、无界 `Nat` 状态机归纳证明与守卫必要性定理；8 处规范条款自动同步至 `standard/` 并由 `spec.lock.json` 锁定。
- **4 个纯净并发 TLA+ 协议**（`InputGate`、`ReleaseRefs`、`Retry`、`Dispatch`），`.cfg` 自动导出。

### `dn` 确定性 Harness 与极简交付包（`src/dn/`、`kit/`、`evals/`）
- 单文件零依赖 `dn` CLI（`skills/devnorm/bin/dn`，~507 KB）：提供 `init`（一键安装跨宿主 Git `pre-commit`/`pre-push` 通用硬门禁与 `.devnorm/config.json`）、`route`、`explain`、`candidate pin`、`review`（非作者防自签与自改交接）、`guard tests`（行保真词法剥离 4 规则测试守卫）、`gate`（隔离树提交/合并/推送门禁）、`budget`（原子 SQLite 预算去重）、`report check` 与宿主 `hook`。
- 交付包包含 **1 个主路由（193 tok）+ 12 张懒加载微卡片（每张 ≤250 tok）+ 2 个显式辅助技能**，全包 **~2.5k tok**，完整保留 MIT/Apache-2.0/`NOTICE.md` 许可声明。
- 内置 Lean↔TS 64/64 差分测试、`Dispatch.tla`↔SQLite 状态机差分测试、`test-guard` 随机性质测试与 10 场景 `bun run eval:kit` 评估套件。

### 亚秒级构建与可重算发布（`src/kit/`）
- 纯内存确定性编译器 `bun run build`（<200 ms）、按 Git tree SHA 缓存的全量验证 `bun run verify`、Git plumbing + CAS + 原子推送 + `ls-remote` 回读发布 `bun run release`，以及 `<1 s` 独立数学重算验证 `bun run verify-kit`。
