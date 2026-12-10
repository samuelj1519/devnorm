# 后续任务：删除 5 个预期失败模型与按模型规则说明（未完成）

更新：2026-12-10（UTC+8）。接手：agy（经 herdr 管理）。前一阶段在新 main 第 3 个提交中以“半成品”状态提交，提交前只跑了 typecheck、format:check、check:test-guard。

## 已在提交中的部分

- 删除 5 个独立业务模型的源文件：`verification/models/{Evidence,Dispatch,Outcome,OutcomeAudit,JourneyAudit}.{tla,cfg,view.mjs}`（共 15 个）。
- `verification/cases.json` 删除对应 5 条用例（evidence、dispatch、outcome、outcomeaudit、journeyaudit），现为 170 条。
- `src/verification/summary.ts`：规则说明改为按规格读取 `verification/models/<Spec>.rules.json`，缺说明时直接报错（`Missing human description <Spec>.<Rule>`）。
- 新增 8 个 `verification/models/*.rules.json`（Coordination、Flow、HealthCycle、InputGate、ReleaseRefs、Retry、TaskPolicy、WorkMethods）。
- `tests/verification/summary.test.ts`：新增缺说明与同名规则分规格的测试，**未运行过**。

## 剩余工作

1. 本地物化结果 `verification/当前结果/`（被 .gitignore 忽略，内容来自证据 `standard-current`）：
   - 删除目录 `evidence/ dispatch/ outcome/ outcomeaudit/ journeyaudit/` 及 `<id>.runner.log` 共 10 项。
   - `results.json` 当前已是 170 条、`inputs.json` 已无这 5 个规格的条目（来源未核实，可能由上一位实现者改过）；以 `bun run evidence:restore:active` 恢复后的内容为准重新核对。
   - 用仓库常规流程重新封存 `standard-current`（evidence pack），更新 `evidence/catalog.json`，再跑 `evidence gc` 清理孤儿对象。
2. 悬空引用（已用 git grep 查过，代码中无引用）：
   - `CHANGELOG.md:35` 提到“7 个独立 .tla”，是 4.1.0 历史条目，建议保留；如需说明，在新版本条目中写删除。
   - `design/硬化提速实施交接.md:181` 为历史设计记录，建议保留。
   - `delivery/conditions.json:397` 引用的是 `verification/models/real-work/Dispatch.tla`（另一份模型，未删除），不要误改。
   - `verification/models/real-work/`、`verification/models/audit-review8/` 下的同名模型是独立副本，不在本次删除范围。
   - 检查 `verification/README.md`、`delivery/maintenance.md`、`standard/` 及英文译文 `delivery/locales/en/` 里是否有模型或用例数量（175、7 个独立模型等）需要更新。
3. 确认 8 个 `*.rules.json` 覆盖 `models:summary` 用到的全部规则；运行 `bun run models:summary` 通过并提交生成的汇总文件。
4. 检查（本阶段都没有跑）：
   - `bun test tests/verification/summary.test.ts`
   - `bun run models:summary`
   - `bun run check:standard`
   - `bun run verify:quick`
   - `bun run test`（全量）
   - `bun run evidence verify`
   - 清空 `verification/当前结果/` 后 `bun run evidence:restore:active`，再 `bun run check:standard`
   - 不需要重跑 TLC 模型（删除不影响其余 170 条用例的结果），除非 check:standard 要求输入哈希一致而必须重跑。

## 参考

- 上一位实现者的过程记录与补丁：Mac 上 `/tmp/devnorm-rebuild/followup-models/`、`/tmp/devnorm-rebuild/kimi-models3.md`（任务）与 `kimi-models3-out.md`（输出）。/tmp 可能被系统清理，需要时尽早复制。
- 历史重建前的完整备份见 `evidence/pruned.json` 中的 `backup` 字段。
