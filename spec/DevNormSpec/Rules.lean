import DevNormSpec.Core

namespace DevNorm

/-- Single Source of Truth for the 8 core normative rules of DevNorm.
    Generated Markdown rule blocks, Harness gates, and Agent micro-cards derive from this list. -/
def allRules : List Rule := [
  { id := "simple-route"
    version := 6
    sectionPath := "standard/2-任务与协作流程.md"
    zh := "先确认用户任务、预期改善和允许的影响。凡符合第 2.3 节前审条件的变更，先走正式流程；核心用户流程实质改变，即使可回退、对外契约保持，也须先审方案。其余变更在目标、范围、授权明确，影响已知、有界可恢复，原契约和关键保证保持，且能独立有效检查时，直接处理。确认回归或同一行为实质修复后反复失败，转正式任务；环境失败消耗预算，必验项待验。"
    en := "Confirm user task, expected improvement, and allowed impact first. Mandatory prior-review changes—including reversible contract-preserving core-journey changes—route to formal. Only known, reversible, bounded, contract- and guarantee-preserving tasks with an effective outcome check take the direct route. Escalate demonstrated regressions or repeated failed repairs to formal; environment failures consume budget and remain pending."
    appliesSummary := "Every incoming task before editing code or running side-effecting operations."
    requiredGuards := ["priorReview"]
    cards := ["prior-review", "implement"]
    theorems := [
      "DevNorm.facts_all_count",
      "DevNorm.route_direct_iff",
      "DevNorm.route_formal_iff",
      "DevNorm.core_product_never_direct",
      "DevNorm.unknown_never_direct",
      "DevNorm.prior_review_implies_formal"
    ] },
  { id := "prior-design-review"
    version := 6
    sectionPath := "standard/2-任务与协作流程.md"
    zh := "实质改变核心用户流程、产品承诺、权限或信任边界、共享写入或事务顺序、数据完整性、迁移或恢复，或涉及不可逆真实副作用的变更，归入正式任务。相关实现开始前，非作者在新会话核对准确方案、架构、适用模型与测试设计。四项条件须同时满足。任务符合产品原则，假设与取舍有据且已获所需批准，业务分支覆盖允许、拒绝、失败与恢复，关键行为有独立预期与分阶段验法。缺证暂停依赖实现。仅同一任务的未变方案可沿用适用前审，变更后须重新登记并前审。"
    en := "Material changes to core journeys, commitments, authority or trust, shared writes or transaction order, data integrity, migration or recovery, and irreversible real effects require formal review before implementation. A fresh non-author session checks the exact plan, architecture, applicable models and tests. Require all four conditions. The task fits product principles, evidence supports assumptions and trade-offs with approvals in place, business cases cover allow, deny, failure and recovery, and critical behaviors have independent expectations and staged checks. Halt dependent work on gaps. Reuse applicable approval only for the same task and unchanged plan. Register and review changes again."
    appliesSummary := "Formal tasks triggered by coreProduct, unknown, irreversible, or guaranteeChange."
    requiredGuards := ["priorReview"]
    cards := ["design", "prior-review"]
    theorems := [
      "DevNorm.prior_review_implies_formal",
      "DevNorm.revise_preserves_plan",
      "DevNorm.revise_plan_requires_prior",
      "DevNorm.inv_step",
      "DevNorm.guards_necessary"
    ] },
  { id := "test-protection"
    version := 5
    sectionPath := "standard/2-任务与协作流程.md"
    zh := "不得删除或削弱旧测试来换取通过。对暂存版和提交范围执行测试差异检查。简单任务只增断言时由作者证明能检出目标错误。正式任务由主审核对每项变动的理由和实际保护。删除或重命名测试、减少断言、新增跳过、联动修改源码与旧断言、变更预期或放宽保护时，先暂停相关改动。由决策者批准准确差异、理由、替代保障和恢复办法，独立于作者的测试或工具负责人核验或实施。规格、实现、测试与例外在同一原子候选中交独立复核。"
    en := "Never delete or weaken tests to pass. Check staged and committed diffs. For assertion-only additions on simple tasks, the author demonstrates detection of the target error. Formal reviewers check the reason and protection for each change. Pause deletions, renames, assertion reductions, new skips, joint source and existing assertion edits, expectation changes or weaker safeguards. Obtain owner approval of the exact diff, rationale, replacement protection and recovery. An independent test or tool owner verifies or implements it. Submit spec, implementation, tests and exception together for independent review."
    appliesSummary := "Staged changes via `dn gate commit` or `dn guard tests`. Use `dn guard tests --base REF` for a range."
    requiredGuards := ["currentProof"]
    cards := ["implement", "tdd"]
    theorems := [
      "DevNorm.method_step_decreases_measure",
      "DevNorm.env_failure_blocks_apply_fix"
    ] },
  { id := "formal-review-gate"
    version := 5
    sectionPath := "standard/2-任务与协作流程.md"
    zh := "未参与实现的新会话，按评审清单核对任务单、规范、完整改动和证据，并在干净副本上亲自运行关键路径；不得把作者日志当作自己执行。复核者只写获准的报告和证据。候选仍保留某人编写的代码或断言时，该人不得签署。主审参与实现后须换另一非作者签署新候选。已知必检失败判不通过并保留其他缺项；无已知失败而缺必需证据判待验。同一候选返工到限仍不通过即停工上报。"
    en := "A non-author reviewer in a fresh session checks the exact candidate on a clean copy and personally runs critical paths. Verdict precedence: FAIL (known mandatory failure, still listing gaps) > PENDING (no known failure, missing evidence) > PASS. No retained contributor may sign. If reviewer-authored code or assertions enter the candidate, hand off sign-off to another non-author."
    appliesSummary := "All formal tasks before acceptance or target integration."
    requiredGuards := ["independentReview", "currentProof"]
    cards := ["review", "verify"]
    theorems := [
      "DevNorm.inv_step",
      "DevNorm.inv_run",
      "DevNorm.contributor_cannot_review",
      "DevNorm.late_contribution_invalidates_review",
      "DevNorm.task_history_mono",
      "DevNorm.contributor_excluded_after_trace",
      "DevNorm.reach_formal_done",
      "DevNorm.reach_rechecked_after_rework",
      "DevNorm.guards_necessary"
    ] },
  { id := "integration-trusted-full"
    version := 5
    sectionPath := "standard/2-任务与协作流程.md"
    zh := "更新集成目标前，核对授权、目标基线、候选和项目登记的可信全量检查。合并、集成性 cherry-pick、rebase、squash 以及直接提交或推送到目标分支均适用。逐项核对正式任务的适用前审和准确候选的独立复核。由可信检查服务或合入程序对固定目标基线与候选的准确组合执行全部适用测试、依赖与安全检查；目标基线或候选变化时重新复核并验证准确组合。作者自检和任务分支快检不能替代可信全量。"
    en := "Before updating any integration target (merge, cherry-pick, rebase, squash, direct commit or direct push), verify authority and a trusted full verification bound to the exact (target base, candidate) combination. Check applicable prior approvals and independent reviews for every formal task. Repeat review and verification when the base or candidate advances."
    appliesSummary := "Any write to an integration target (`commitTarget`, `pushTarget`, `merge`, `publish`)."
    requiredGuards := ["authorized", "trustedFull", "currentProof", "priorReview", "independentReview"]
    cards := ["close"]
    theorems := [
      "DevNorm.inv_step",
      "DevNorm.auth_mono",
      "DevNorm.auth_mono_run",
      "DevNorm.reach_rechecked_after_base_advance",
      "DevNorm.base_advance_invalidates_review",
      "DevNorm.stale_evidence_stays_invalid",
      "DevNorm.behavior_refs_iff",
      "DevNorm.stage_pass_iff",
      "DevNorm.stage_permutation",
      "DevNorm.stage_failure_dominates",
      "DevNorm.scan_checks_iff",
      "DevNorm.checks_permutation",
      "DevNorm.failed_check_blocks",
      "DevNorm.duplicate_check_blocks",
      "DevNorm.last_wins_counterexample",
      "DevNorm.guards_necessary"
    ] },
  { id := "production-recovery"
    version := 3
    sectionPath := "standard/2-任务与协作流程.md"
    zh := "只要操作改变生产用户可见行为、生产数据或外部效果，须在发布前固定制品、授权、首批范围、观察窗口、行为阈值、停止条件和已演练的恢复方式。发布后从真实入口验证；触发停止条件、证据不足或结果未知时暂停扩量，通过只读信息查明状态并在确认安全与授权后才执行回滚或前向修复。分别记录合入、部署、发布后验证、用户任务与产品收益状态。"
    en := "Any operation altering production behavior, data, or external effects requires pinned artifacts, authorization, rollout scope, observation window, stop criteria, and rehearsed recovery beforehand. On stop criteria, missing evidence, or unknown outcome, halt rollout and query read-only state before rollback or forward fix. Track delivery, service verification, user task completion, and observed value separately."
    appliesSummary := "Production deployments, rollouts, and post-incident recovery."
    requiredGuards := ["authorized"]
    cards := ["verify", "incident"]
    theorems := [
      "DevNorm.outcome_new_id_never_while_unknown",
      "DevNorm.outcome_followup_resets_verification",
      "DevNorm.outcome_inv_step",
      "DevNorm.outcome_inv_counterexample",
      "DevNorm.outcome_history",
      "DevNorm.outcome_completion_requires_confirmation"
    ] },
  { id := "git-delivery"
    version := 5
    sectionPath := "standard/2-任务与协作流程.md"
    zh := "提交、合入、打标签、推送与安装分别按已有授权执行。任务分支提交对准确暂存版执行快检；更新集成目标前完成准确组合的可信全量；远端推送使用原子推送并在推送后从实际推送地址回读所推引用。发布附注标签时另核标签对象及解引用提交 SHA。预演和预演重试只读。续办须匹配原操作、模式与目标，结果未知时只读回查。写入前核对准确旧值和快进方向，不能覆盖他人更新。"
    en := "Commit, integrate, tag, push, and install require separate authorization. Task commits check exact staged trees; target updates require trusted full verification of the combined tree; remote pushes are atomic. Read back each pushed ref at its destination. For annotated tags check both the tag object and peeled commit SHA. Preview and preview retries are read-only. Resume the original operation, mode and targets. Query unknown results without resending. Enforce exact old values and fast-forward checks at write time."
    appliesSummary := "All Git commit, merge, tag, and remote push operations."
    requiredGuards := ["authorized", "trustedFull"]
    cards := ["close"]
    theorems := [
      "DevNorm.auth_mono",
      "DevNorm.reach_direct_done",
      "DevNorm.non_terminal_can_stop"
    ] },
  { id := "bounded-dispatch"
    version := 4
    sectionPath := "standard/2-任务与协作流程.md"
    zh := "自动派工与指标优化由受控执行器按项目、原任务、依据与目标原子认领并预留共享额度。同一依据重复通知不再调用。增额不授权，授权不增额。费用或余额未知、余额不足时暂停计费动作。结果未知时保留预留并按原操作 ID 查询。仅在确认未执行或原幂等键仍有效，且权限与费用齐备时重试。比较效率先判定每项任务是否严格成功，成本计入失败与返工。复核中第二次发现同类问题须登记防复发措施。"
    en := "For automated dispatch and metric optimization, a controller atomically claims work and reserves shared budget by project, original task, cause and target. Duplicate notifications trigger no extra calls. Funding and authority are independent. Stop paid work on unknown cost or unknown or insufficient funds. Retain uncertain reservations and query the original operation ID. Retry only with authority and funding plus confirmed absence or a valid original idempotency key. Establish strict task success before comparing efficiency and include failures and rework in cost. Register prevention on a second occurrence."
    appliesSummary := "Multi-agent dispatch, metric-driven retries, and periodic prevention checks."
    requiredGuards := ["authorized"]
    cards := ["metrics", "incident"]
    theorems := [
      "DevNorm.health_inv_step",
      "DevNorm.health_prevention_guard_necessary",
      "DevNorm.event_replay",
      "DevNorm.applicable_event_reopens",
      "DevNorm.old_proof_rejected",
      "DevNorm.activation_covers_events",
      "DevNorm.closure_preserves_debt"
    ] }
]

def targetChecks : List String :=
  ["authorized", "priorReviewIfRequired", "independentReviewIfFormal", "trustedFull(base,candidate)", "testGuard"]

/-- Harness gate definitions compiled directly into `spec/generated/gates.json`. -/
def allGates : List GateSpec := [
  { op := .commitTask
    requires := ["authorized", "stagedQuickCheck", "testGuard"]
    ruleId := "git-delivery" },
  { op := .pushTask
    requires := ["authorized", "remoteReadback"]
    ruleId := "git-delivery" },
  { op := .commitTarget
    requires := targetChecks
    ruleId := "integration-trusted-full" },
  { op := .pushTarget
    requires := targetChecks ++ ["remoteReadback"]
    ruleId := "integration-trusted-full" },
  { op := .merge
    requires := targetChecks
    ruleId := "integration-trusted-full" },
  { op := .publish
    requires := targetChecks ++ ["annotatedOrSignedTag", "exactOldRefs", "fastForward", "atomicPush", "twoRepoReadback"]
    ruleId := "git-delivery" },
  { op := .install
    requires := ["authorized", "verifiedArtifactHash"]
    ruleId := "git-delivery" }
]

def releaseMutations : List (String × String) :=
  [("noSourceLease", "PreserveForeign"), ("noKitLease", "PreserveForeign"),
   ("kitBeforeSource", "KitFollowsSource"), ("noMode", "PreviewReadOnly"),
   ("noTarget", "PinnedTarget"), ("noOpId", "SameOperation"),
   ("noReadback", "ExactReceipt"), ("blindRetry", "OnlySafeRetry")]

/-- The 4 pure-concurrency / lost-receipt TLA+ protocols retained alongside the Lean 4 kernel. -/
def allProtocols : List ProtocolConfig := [
  { id := "InputGate"
    specFile := "spec/protocols/InputGate.tla"
    cfgFile := "spec/protocols/InputGate.cfg"
    specification := "Spec"
    constants := [("DisabledGuard", "\"none\""), ("MaxWait", "2")]
    invariants := [
      "TypeOK",
      "NoSendWithoutLock",
      "SameGenerationAtSend",
      "NoPromptInApprovalMenu",
      "ApprovalNeedsCompleteRequest",
      "NoResendUnknown",
      "OneInputOwner",
      "ReleaseBeforeSuccess",
      "FailedReleaseStopsInput",
      "BlockedNotified"
    ]
    properties := ["EventuallyTerminal"]
    mutatedGuards := ["unlocked", "promptInMenu", "partialApproval", "resendUnknown"] },
  { id := "ReleaseRefs"
    specFile := "spec/protocols/ReleaseRefs.tla"
    cfgFile := "spec/protocols/ReleaseRefs.cfg"
    specification := "Spec"
    constants := [("DisabledGuard", "\"none\"")]
    invariants := [
      "PreserveForeign",
      "ExactReceipt",
      "KitFollowsSource",
      "AtMostOncePerRepo",
      "PreviewReadOnly",
      "PinnedTarget",
      "SameOperation",
      "OnlySafeRetry"
    ]
    properties := ["EventuallyTerminal"]
    mutatedGuards := releaseMutations.map Prod.fst
    mutationInvariants := releaseMutations },
  { id := "Retry"
    specFile := "spec/protocols/Retry.tla"
    cfgFile := "spec/protocols/Retry.cfg"
    specification := "Spec"
    constants := [("DisabledGuard", "\"none\"")]
    invariants := [
      "OnlySafeRetry",
      "AtMostOneEffect",
      "EveryRequestFunded",
      "HoldOriginal",
      "AbsencePreserved",
      "NewIdAfterResult"
    ]
    properties := ["EventuallyTerminal"]
    mutatedGuards := ["staleAbsence", "expiredKey", "unknownCost", "freeRetry", "releaseOnRetry", "forgetAbsent", "newIdWhileUnknown"] },
  { id := "Dispatch"
    specFile := "spec/protocols/Dispatch.tla"
    cfgFile := "spec/protocols/Dispatch.cfg"
    specification := "Spec"
    constants := [("DisabledGuard", "\"none\"")]
    invariants := [
      "OneReservationPerCause",
      "WithinTaskBudget",
      "CreditOnlyChangesCap",
      "OnlyAuthorized",
      "KnownBeforeSpend",
      "ExplainedBeforeClosure",
      "ReservedBeforeCall",
      "NoTestForMetric",
      "EvidenceRetained"
    ]
    properties := ["ReservationSettles", "EvidenceReachesDecision"]
    mutatedGuards := ["race", "bypass", "stickyGrant", "cheap", "closeUnclear", "grantMoney", "buyAuthority", "reset", "repeat"] }
]

/-- Master list of all theorems audited by `Export.lean` via `Lean.collectAxioms`. -/
def allVerifiedTheorems : List String := [
  "DevNorm.facts_all_count",
  "DevNorm.route_direct_iff",
  "DevNorm.route_formal_iff",
  "DevNorm.core_product_never_direct",
  "DevNorm.unknown_never_direct",
  "DevNorm.prior_review_implies_formal",
  "DevNorm.inv_step",
  "DevNorm.inv_run",
  "DevNorm.auth_mono",
  "DevNorm.auth_mono_run",
  "DevNorm.non_terminal_can_stop",
  "DevNorm.reach_direct_done",
  "DevNorm.reach_formal_done",
  "DevNorm.reach_rechecked_after_rework",
  "DevNorm.reach_rechecked_after_base_advance",
  "DevNorm.guards_necessary",
  "DevNorm.revise_preserves_plan",
  "DevNorm.revise_plan_requires_prior",
  "DevNorm.contributor_cannot_review",
  "DevNorm.late_contribution_invalidates_review",
  "DevNorm.task_history_mono",
  "DevNorm.contributor_excluded_after_trace",
  "DevNorm.base_advance_invalidates_review",
  "DevNorm.stale_evidence_stays_invalid",
  "DevNorm.behavior_refs_iff",
  "DevNorm.stage_pass_iff",
  "DevNorm.stage_permutation",
  "DevNorm.stage_failure_dominates",
  "DevNorm.scan_checks_iff",
  "DevNorm.checks_permutation",
  "DevNorm.failed_check_blocks",
  "DevNorm.duplicate_check_blocks",
  "DevNorm.last_wins_counterexample",
  "DevNorm.outcome_new_id_never_while_unknown",
  "DevNorm.outcome_followup_resets_verification",
  "DevNorm.outcome_inv_step",
  "DevNorm.outcome_inv_counterexample",
  "DevNorm.outcome_history",
  "DevNorm.outcome_completion_requires_confirmation",
  "DevNorm.health_inv_step",
  "DevNorm.health_prevention_guard_necessary",
  "DevNorm.event_replay",
  "DevNorm.applicable_event_reopens",
  "DevNorm.old_proof_rejected",
  "DevNorm.activation_covers_events",
  "DevNorm.closure_preserves_debt",
  "DevNorm.method_step_decreases_measure",
  "DevNorm.env_failure_blocks_apply_fix"
]

end DevNorm
