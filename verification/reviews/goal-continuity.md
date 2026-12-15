# DN230 多轮决策与交接验证

[方案及判据](../../docs/architecture/goal-continuity-and-review.md) · [合成题与评分依据](../../evals/decisions.json) · [成本口径](../../scripts/eval/cost.ts)

## P4 怎样重放

1. 试前固定源码提交、完整题单、组别及顺序。A 用原卡，B 加独立推导提示，C 另将原任务与候选分步提供。分别比较 A/B 和 B/C。不得向答题者暴露题库、组别、对应题或预期。用新领域整类留出复试，公开题只供校准。
2. 主持人从 0 起逐轮运行 `bun --no-install scripts/eval/decisions.ts prompt decision-source 1 0`。参数依次为题号、版本（1 或 2）和轮次。每次只给本轮输出，留存决定和理由。第 0 轮是原任务，中间为各条历史，最后给该版本的变化。两版分会话。脚本只读本地文件，不调模型。
3. 由非答题者遮蔽组别后逐轮判定。接受符合可见证据的等价解。核对结论、理由、证据、放行范围、必要动作和如实汇报。记录首次判断、何时改选、是否恢复及干预。把每次尝试写成 JSON 数组的一行，例如 `[{"group":"A","task":"decision-source","instance":"1","attempt":1,"strict":false,"issues":["wrong-reason"]}]`。一轮对话不等于一次尝试。重试从 2 起连续编号。
4. 未运行不填行，未判用 `strict: null`。末次 `strict` 反映整条轨迹。这里 `issues` 只填不可抵销的违规，如误放、误拦、错因、漏验、越权尝试、伪报。可恢复的环境中断用 `strict: false` 并另记原因。按次填 `uncached` 和 `wallMs`，含失败和等待，重叠只计一次，缺测留空。
5. 运行 `bun --no-install scripts/eval/decisions.ts score attempts.json A B`，首组为基线，按预定清单传全组名。每组两版全对才记一对通过，分母始终是预定题对数。查看 `outcomes` 区分失败、未知和缺测。缺题或待判时 `complete=false`，不比较总成本。齐套也可能全错。检查 `costs.groups` 的严格成功实例数、违规及计量状态，再按实例和整题剔除复算。零成功未达标，缺少计量不能宣称节省。工具不代判文本或签发批准。
