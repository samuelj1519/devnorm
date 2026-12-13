# DevNorm 协作

本项目采用仓库内开发标准 1.4，遵循 **Lean 4 SSOT + `dn` Harness + 独立非作者复核** 的极简高保障架构。先读 [CONTRIBUTING.md](CONTRIBUTING.md) 和当前任务；需要定位细则时从 [standard/README.md](standard/README.md) 进入。

- 程序使用 `.bun-version` 指定的 Bun、TypeScript 与已有 Git；依赖以 `bun.lock` 固定，运行时不自动安装。Lean 4（`spec/lean-toolchain`）和 `tla2tools.jar` 同样不自动安装。
- 8 条核心规范条款的唯一事实源为 `spec/DevNormSpec/Rules.lean`；`spec/generated/*`、`spec.lock.json` 及 `standard/**/*.md` 中的 `<!-- devnorm:rule:* -->` 块均为生成物，不手改。修改 `spec/` 后运行 `bun run spec:build` 重新证明并同步。
- 不删除或削弱旧测试来换取通过；所有提交与合入均须通过 `bun run check:test-guard`（行保真注释/字符串剥离分词器，覆盖 `delete-or-rename`、`assertion-decrease`、`new-skip`、`source-and-assertion`）。
- 改动实质改变核心用户流程、产品承诺、权限或信任边界、共享写入或事务顺序、数据完整性、迁移或恢复，或涉及不可逆真实副作用时，必须先记录方案、架构及适用形式化模型评审的准确输入与非作者结论，再改运行代码。
- 标准任务由非作者主审在新会话复核准确候选；主审编写的代码或断言进入候选时，须通过 `dn review handoff` 换另一非作者签署。
- 提交、合入、打标签、推送、安装与公开发布分别按已有授权执行；不为已获准步骤重复请求确认。
- 纯文档改动执行 `bun run check:standard` 和 `git diff --check`；日常代码改动运行 `bun run verify:quick`；合入与发布前对准确组合固定基线 SHA 执行 `bun run verify --guard-base "$BASE_SHA" --version X.Y.Z`，通过后用 `bun run release vX.Y.Z --kit ../devnorm-kit --guard-base "$BASE_SHA"`（Kit 远端非 `origin` 时加 `--kit-remote <name>`；非 CI 环境消费本地 `.cache/verify` 凭据须显式加 `--allow-local-verify`；需 GPG/SSH 签名标签时加 `--sign`）生成纯编译投影、原子推送并回读远端引用，且随时可用 `bun run verify-kit vX.Y.Z --kit ../devnorm-kit` 秒级独立重算验证（目标 ~1 s，随机器环境波动）。
