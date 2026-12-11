# 修改和提交约定

先读 [AGENTS.md](AGENTS.md) 及本次改动涉及的 [标准章节](standard/README.md)。中文技术写作遵循 [中文写作微卡片](kit/cards/writing-zh.md)。

## 修改前后检查

| 改动类型 | 命令 |
| --- | --- |
| 纯文档改动 | `bun run check:standard` 与 `git diff --check` |
| 修改 Lean 规格或 TLA+ 协议 | `bun run spec:build`（协议有变时本地按需补跑 `bun run spec:protocols`，复用 `TLA2TOOLS` 或 `~/.cache/devnorm/tla2tools.jar`） |
| 日常程序改动 | `bun run verify:quick` 与 `git diff --check` |
| 合入与发布前 | `bun run verify`（按 Git tree SHA 缓存复用 CI 证明） |

仅提交相关文件，排除临时输出、`.cache/`、`spec/.lake/`、系统文件和凭据。

## 提交说明

每个提交完成一个可说明、可复核的目标，采用 Conventional Commits：

```text
<类型>(<范围>): <简短说明>

说明解决的问题、最终变化，以及必要的原因或限制。

Validation: 实际检查命令及结果；未执行的必要检查如实注明。
```

范围可用 `standard`、`spec`、`dn`、`kit`、`guard`、`templates` 或 `repo`。

## 推送与发布

本仓库长期保留 `main`。正式发布通过两条命令完成：`bun run verify` 取得 `HEAD^{tree}` 的全量验证证明，随后按授权执行 `bun run release vX.Y.Z --kit ../devnorm-kit`（内存构建 + git plumbing 写入 Kit + 签名标签 + 两仓 `git push --atomic` + `ls-remote` 回读验证）。任意一方可通过 `bun run verify-kit vX.Y.Z --kit ../devnorm-kit` 在 1 秒内重算确认 `Kit == build(sourceTag)`。

## 上游参考来源维护

仅在本仓库维护上游参考记录与第三方许可时执行，不在业务项目使用：

1. 运行 `bun run vendor:status`，只读检查 [vendor/UPSTREAM.json](vendor/UPSTREAM.json) 中固定提交与上游远端 `HEAD` 的差异。
2. 如需更新记录或补充许可声明，手动修改 [vendor/UPSTREAM.json](vendor/UPSTREAM.json) 与 `delivery/licenses/`，并复核 `git diff`。
3. 运行 `bun run verify` 并走正常非作者复核与提交，不自动吸收上游内容。
