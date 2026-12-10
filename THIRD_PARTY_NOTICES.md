# 第三方内容与许可范围

DevNorm 自有程序、标准、形式化规格内核（`spec/`）、`dn` Harness 与微卡片的新增内容采用根目录 MIT 许可（[LICENSE](LICENSE)）。第三方引用与原有声明继续遵守各自许可证，根目录 LICENSE 不替换第三方条款。

固定来源清单见 [vendor/UPSTREAM.json](vendor/UPSTREAM.json)，完整许可原文及适用 NOTICE 位于 `delivery/licenses/`；`devnorm build` 会将其完整内联生成至交付包根目录及每个独立技能目录的 `THIRD_PARTY_NOTICES.md`（不从 Agent 技能入口链接，零上下文 token 占用），且不再随包打包上游原文目录。

Zod、Ajv、TypeScript、Bun 类型定义和 Prettier 的准确依赖由 `bun.lock` 固定，仅用于本仓库维护；Bun、Git、Lean 4 与 Java/TLC 属于各自运行环境，运行时不自动安装，也不随包分发其二进制。
