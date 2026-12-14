import type { Database } from "bun:sqlite";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { git, resolveGitRepoRoot } from "../shared/git.ts";
import { sha256File } from "../shared/hash.ts";
import {
  evaluateDelivery,
  priorEvidence,
  type DeliverySubject,
  type Route,
} from "./delivery.ts";
import { mergeTreeFor } from "./gates.ts";
import { healthTaskSummary } from "./health-measures.ts";
import type { HandoffState } from "./handoff.ts";
import { readPlanSet } from "./plan.ts";
import { repairHistory, summarizeRepairs } from "./repair.ts";
import { isReadOnlyTask, registeredCards, specialistCards } from "./route.ts";
import { readableTaskSchema, registeredProject } from "./state.ts";
import { sourceRef } from "./tasks.ts";

export interface ViewInput {
  cwd: string;
  head: string | null;
  matched: boolean;
  taskId: string;
  report?:
    | {
        resolveSubject: (
          ref: string | null,
          route: Route | null,
        ) => DeliverySubject | undefined;
        failures: string[];
        missing: string[];
      }
    | undefined;
}

function workingPlan(root: string, route: Route) {
  let behaviors: ReturnType<typeof readPlanSet>["behaviors"];
  function status() {
    if (route.plan_source === "external") return "external";
    try {
      if (route.plan_source?.startsWith("set:")) {
        const plan = readPlanSet(root, route.plan_source.slice(4));
        if (plan.digest !== route.plan_sha256) return "changed";
        behaviors = plan.behaviors;
        return "matched";
      }
      if (!route.plan_source?.startsWith("file:"))
        return route.prior_review_required ? "unbound" : "not_applicable";
      const name = route.plan_source.slice(5);
      const file = path.resolve(root, name);
      if (
        !name.startsWith("../") &&
        path.relative(root, file) === name &&
        realpathSync(file) === file &&
        statSync(file).isFile() &&
        sha256File(file) === route.plan_sha256
      )
        return "matched";
    } catch {
      /* Missing or unreadable original. */
    }
    return "changed";
  }
  return { planStatus: status(), behaviors };
}

function readTargets(db: Database, route: Route) {
  const rows = db
    .query(
      `SELECT t.target_ref targetRef, t.endpoint, t.base_sha baseSha, t.receipt
    FROM task_targets t WHERE task_id=? ORDER BY endpoint='local' DESC,target_ref,endpoint`,
    )
    .all(route.task_id) as {
    targetRef: string;
    endpoint: string;
    baseSha: string | null;
    receipt: string | null;
  }[];
  return rows.map(({ receipt: raw, ...target }) => {
    if (raw === null) return { ...target, status: "unknown", receipt: null };
    const receipt = JSON.parse(raw) as {
      taskId: string;
      targetRef: string;
      endpoint: string;
      revision: number;
      base: string;
      candidateId: string;
      landed: string;
      at: string;
      cancel: boolean;
    };
    if (
      receipt.taskId !== route.task_id ||
      receipt.revision !== route.route_revision ||
      receipt.targetRef !== target.targetRef ||
      receipt.endpoint !== target.endpoint ||
      typeof receipt.cancel !== "boolean" ||
      !receipt.at ||
      !receipt.landed ||
      !db
        .query("SELECT 1 FROM candidates WHERE id=? AND task_id=?")
        .get(receipt.candidateId, route.task_id)
    )
      throw new Error("task-receipt-mismatch");
    return {
      ...target,
      status: receipt.cancel ? "cancelled" : "landed",
      receipt,
    };
  });
}

function step<A extends string>(action: A, role: string, instruction: string) {
  return { action, role, instruction };
}

export function taskView(input: ViewInput, state: HandoffState, db?: Database) {
  const { cwd, taskId, head, report } = input;
  const version = db?.query("PRAGMA user_version").get() as
    { user_version: number } | undefined;
  const readable = db && readableTaskSchema(version?.user_version);
  const route = readable
    ? (db
        .query("SELECT * FROM task_routes WHERE task_id=?")
        .get(taskId) as Route | null)
    : null;
  const targets = route && db ? readTargets(db, route) : [];
  const priorReview = route && db ? priorEvidence(db, route) : null;
  const root = resolveGitRepoRoot(cwd) ?? cwd;
  const projectId = db ? registeredProject(cwd) : null;
  const scope =
    route?.tier !== "formal" ||
    !!db
      ?.query(
        "SELECT 1 FROM task_scopes WHERE task_id=? AND source_ref=? AND (worktree=? OR ?=1)",
      )
      .get(taskId, sourceRef(cwd), root, Number(!!projectId));
  const { planStatus, behaviors } =
    route && scope ? workingPlan(root, route) : { planStatus: "unknown" };
  const planVerified =
    planStatus === "matched" || planStatus === "not_applicable";
  const candidate =
    state.latestCandidate?.taskId === taskId ? state.latestCandidate : null;
  const local = targets.filter((t) => t.endpoint === "local");
  const target = local.length === 1 ? local[0] : null;
  const ref = target?.receipt?.base ?? target?.targetRef ?? null;
  const reportSubject = report?.resolveSubject(ref, route);
  const failures = [...(report?.failures ?? [])],
    missing = [...(report?.missing ?? [])];
  const base = report
    ? (reportSubject?.baseSha ?? null)
    : ref
      ? git(["rev-parse", "--verify", ref + "^{commit}"], {
          cwd,
        }).stdout.trim() || null
      : null;
  const current = scope && input.matched;
  const subject: DeliverySubject | undefined = report
    ? reportSubject
    : scope && candidate && head
      ? {
          cwd: root,
          explicitTaskId: taskId,
          candidateHeadSha: head,
          candidateTree: current
            ? candidate.stagedTree
            : git(["rev-parse", "HEAD^{tree}"], { cwd }).stdout.trim(),
          baseSha: base,
        }
      : undefined;
  if (!report && subject && base && head && base !== head) {
    if (current && candidate?.headTree !== subject.candidateTree) {
      missing.push("uncommitted-candidate");
    } else {
      const merged = mergeTreeFor(root, base, head);
      if ("error" in merged) missing.push(merged.error);
      else subject.combinedTree = merged.tree;
    }
  }
  const evidence = subject && db ? evaluateDelivery(subject, db) : null;
  if (evidence) {
    failures.push(...evidence.failures);
    missing.push(...evidence.missing);
  }
  if (!readable || state.error)
    missing.push(
      state.error ?? (db ? "ledger-migration-required" : "missing-ledger"),
    );
  else if (!route) missing.push("unknown-task:" + taskId);
  if (!scope) missing.push("verify-task-worktree:" + taskId);
  if (!planVerified && route && scope)
    missing.push("working-plan-" + planStatus + ":" + taskId);
  if (!evidence) {
    if (priorReview?.verdict === "fail")
      failures.push("failed-prior-review:" + taskId);
    if (priorReview?.verdict === "pending")
      missing.push("missing-non-author-prior-review:" + taskId);
  }
  if (!candidate && route?.review_required)
    missing.push("candidate-not-pinned");
  if (candidate && !current && scope && !report)
    missing.push("candidate-changed");
  if (candidate && !base) missing.push("verify-target-base");
  for (const row of state.reviews) {
    row.historical =
      (!current && !report) ||
      row.headSha !== subject?.candidateHeadSha ||
      row.tree !== subject?.candidateTree ||
      row.routeRevision !== route?.route_revision ||
      row.baseSha !== subject?.baseSha;
  }
  const rework = state.reviews.filter(
    (r) =>
      r.taskId === taskId &&
      failures.includes("candidate-has-failed-review:" + r.id),
  );
  const observations =
    new Set(rework.map((r) => r.headSha + ":" + r.tree)).size > 1
      ? ["跨候选仍有复核失败，统筹按原复核 ID 和行为核对返工原因。"]
      : [];
  const hasReceipt = targets.some((t) => t.receipt);
  function next() {
    if (state.openOps.length)
      return step(
        "query_operation",
        "执行者",
        "保留预留，不重发。只读查询原操作 ID " +
          state.openOps.map((o) => o.opId).join(", "),
      );
    if (!readable || state.error)
      return step(
        "restore_ledger",
        "统筹",
        "核对原项目，恢复原账本关联并确认版本。",
      );
    if (!route || (!scope && !hasReceipt))
      return step(
        "verify_registration",
        "统筹",
        "在原项目和任务分支核对登记修订。",
      );
    if (isReadOnlyTask(route.summary))
      return step(
        "read_only",
        "执行者",
        "仅按原请求只读调查。需要变更时先核实授权，再按实际范围重新分级。",
      );
    if (planStatus === "changed" || planStatus === "unbound")
      return hasReceipt
        ? step("new_task", "统筹", "新方案另立关联任务，保留原任务未结义务。")
        : step("revise_plan", "执行者", "按原 ID 重登准确方案，完成适用前审。");
    if (failures.length)
      return step("repair", "执行者", "先处理失败，再补齐缺项并独立复核。");
    if (planStatus === "external")
      return step(
        "verify_plan",
        "非作者主审",
        "核对外部方案原件、版本与摘要。",
      );
    if (hasReceipt)
      return targets.some((t) => !t.receipt)
        ? step(
            "confirm_target",
            "发布负责人",
            "仅按原操作查询未确认目标的回执。",
          )
        : step(
            "accounted",
            "统筹",
            "逐端核对核销与取消记录，另验实际启用和用户结果。",
          );
    if (priorReview?.verdict === "pending")
      return step("prior_review", "非作者主审", "按登记修订独立前审原方案。");
    if (!candidate && !head)
      return step("verify_registration", "统筹", "核对原任务分支与基线。");
    if (!candidate)
      return step("implement", "执行者", "按原授权范围实现并固定候选。");
    if (
      !current &&
      (!report || subject?.candidateHeadSha !== candidate.headSha)
    )
      return step("pin_candidate", "执行者", "重新固定候选并按当前基线独审。");
    if (
      evidence?.missing.some((m) =>
        m.startsWith("plan-mismatch:" + taskId + " "),
      )
    )
      return step(
        "verify_plan",
        "执行者",
        "核对候选树和组合树中的方案路径与内容。若方案已变，按原 ID 重新登记和前审。",
      );
    if (candidate && !base)
      return step("verify_base", "统筹", "核对各目标基线，逐个验证组合。");
    if (missing.length)
      return step("review", "非作者主审", "按准确基线补证并复核候选。");
    return step(
      "verify_combination",
      "合入负责人",
      "在准确基线上运行 dn gate integrate 验证组合，单独核实授权与各端回执。",
    );
  }
  const instruction = next();
  const cards = {
    query_operation: ["incident"],
    restore_ledger: ["incident"],
    verify_registration: ["design"],
    read_only: route?.tier === "formal" ? ["design"] : [],
    revise_plan: ["design"],
    new_task: ["design"],
    verify_plan: ["design", "prior-review"],
    prior_review: ["prior-review", "design"],
    implement: ["implement"],
    pin_candidate: ["implement"],
    review: ["review", "verify"],
    repair:
      priorReview?.verdict === "fail"
        ? ["design", "prior-review"]
        : ["debug", "verify"],
    verify_combination: ["verify", "close"],
    confirm_target: ["incident", "close"],
    accounted: ["close"],
    verify_base: ["review", "close"],
  };
  const registered = registeredCards(route?.facts_fingerprint);
  const activeCards = cards[instruction.action];
  if (
    instruction.action === "read_only" ||
    activeCards.some((id) =>
      ["design", "implement", "debug", "review"].includes(id),
    )
  )
    activeCards.push(...specialistCards(registered ?? []));
  const health =
    route && scope && db ? healthTaskSummary(db, taskId) : undefined;
  const repair =
    route && scope && db && version?.user_version === 8
      ? summarizeRepairs(repairHistory(db, taskId))
      : undefined;
  return {
    ...instruction,
    ...(health &&
    (health.history === "unknown" ||
      health.pending.length ||
      health.findings.length)
      ? { health }
      : {}),
    cards: registered,
    ...(route &&
      !registered && { cardSource: "original-route-receipt-required" }),
    currentCards: [...new Set(activeCards)],
    ...(behaviors && { behaviors }),
    ...(repair && { repair }),
    projectId,
    taskId,
    taskRoutePersisted: readable ? !!route : null,
    summary: route?.summary ?? null,
    routeRevision: route?.route_revision ?? null,
    planSha256: route?.plan_sha256 ?? null,
    planSource: route?.plan_source ?? null,
    planStatus,
    priorReview: priorReview && {
      ...priorReview,
      applicable: !!route?.prior_review_required && planVerified && scope,
    },
    rework: rework.map((r) => r.id),
    failures: [...new Set(failures)],
    missing: [...new Set(missing)],
    targets,
    evidence,
    observations,
  };
}

export function layers(
  resume: ReturnType<typeof taskView> | null,
  verdict?: string,
) {
  const targets = resume?.targets ?? [];
  function endpoint(local: boolean) {
    const states = new Set(
      targets
        .filter((t) => (t.endpoint === "local") === local)
        .map((t) => t.status),
    );
    if (!states.size) return targets.length ? "not_applicable" : "unknown";
    return states.size === 1 ? [...states][0] : "mixed";
  }
  return {
    candidate:
      verdict ??
      (resume?.failures.length
        ? "fail"
        : resume?.missing.length
          ? "pending"
          : (resume?.evidence?.verdict ?? "not_run")),
    combination:
      resume?.evidence || verdict || !resume?.routeRevision
        ? "unknown"
        : "not_run",
    local: endpoint(true),
    remote: endpoint(false),
    activation: "unknown",
    userTask: "unknown",
    benefit: "unknown",
  };
}
