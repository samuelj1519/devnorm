# 第三方内容与许可范围

DevNorm 自有程序、标准、形式化规格内核（`spec/`）、`dn` Harness 与微卡片的新增内容采用根目录 MIT 许可（[LICENSE](LICENSE)）。第三方引用与原有声明继续遵守各自许可证，根目录 LICENSE 不替换第三方条款。

固定来源清单见 [vendor/UPSTREAM.json](vendor/UPSTREAM.json)，完整许可原文及适用 NOTICE 位于 `delivery/licenses/`；`devnorm build` 会将其完整内联生成至交付包根目录及每个独立技能目录的 `THIRD_PARTY_NOTICES.md`（不从 Agent 技能入口链接，零上下文 token 占用），且不再随包打包上游原文目录。

交付包内的 CLI 包含 Zod 和 Prettier 的 Babel 解析器。版本由 `bun.lock` 固定，许可与第三方声明见 Zod（`delivery/licenses/zod/LICENSE`）、Prettier（`delivery/licenses/prettier/LICENSE`） 和 Babel（`delivery/licenses/prettier/THIRD-PARTY-NOTICES.md`）。构建时随每个独立技能内联分发，无需使用方安装这些依赖。

Ajv、TypeScript 和 Bun 类型定义用于本仓维护。Bun、Git、Lean 4 与 Java/TLC 由各自运行环境提供，不自动安装，交付包不分发其二进制。
