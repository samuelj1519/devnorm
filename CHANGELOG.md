# Changelog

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
