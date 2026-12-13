import { z } from "zod";
import type { DeliverySubject, Route } from "./delivery.ts";
import { readPlanSet, StageSchema, type PlanCheck } from "./plan.ts";

const text = z.string().regex(/\S/);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const RunSchema = z.strictObject({
  task: text,
  routeRevision: z.number().int().positive(),
  planSha256: digest,
  headSha: sha,
  stage: StageSchema,
  tree: sha,
  baseSha: sha.optional(),
  target: text,
  artifact: digest,
  entry: text,
  environment: text,
  fixture: text,
  actor: text,
  evidence: text,
  source: z.enum(["direct", "indirect", "reused"]),
  results: z.array(
    z.strictObject({
      id: text,
      assertion: text,
      status: z.enum(["passed", "failed", "error", "not_run"]),
      observed: z.string().optional(),
    }),
  ),
});
type Run = z.infer<typeof RunSchema>;
type Row = { run: Run; result: Run["results"][number] };

function verdict(
  failed: boolean,
  pending: boolean,
): "fail" | "pending" | "pass" {
  return failed ? "fail" : pending ? "pending" : "pass";
}

function mismatch(
  subject: DeliverySubject,
  route: Route,
  { run, result }: Row,
  check: PlanCheck,
) {
  if (run.task !== route.task_id) return "wrong-task";
  if (
    run.routeRevision !== route.route_revision ||
    run.planSha256 !== route.plan_sha256
  )
    return "stale-plan";
  if (run.headSha !== subject.candidateHeadSha) return "stale-head";
  const combination = run.stage === "combination";
  if ((combination || run.baseSha) && run.baseSha !== subject.baseSha)
    return "wrong-base";
  if (run.tree !== (combination ? subject.combinedTree : subject.candidateTree))
    return "wrong-tree";
  if (check.artifact && run.artifact !== check.artifact)
    return "wrong-artifact";
  if (result.assertion !== check.assertion) return "wrong-assertion";
  if (run.source !== "direct") return "not-direct";
  return null;
}

export function checkAcceptance(
  subject: DeliverySubject,
  route: Route | null,
  selected: Run["stage"] | undefined,
  runs: Run[] | undefined,
  failures: string[],
  missing: string[],
) {
  if (!route?.plan_source?.startsWith("set:")) {
    if (selected || runs) missing.push("report-requires-task-with-plan-set");
    return;
  }
  let plan;
  try {
    plan = readPlanSet(
      subject.cwd,
      route.plan_source.slice(4),
      subject.candidateTree,
    );
  } catch {
    missing.push("report-plan-unavailable:" + route.task_id);
    return;
  }
  if (plan.digest !== route.plan_sha256) {
    missing.push("report-plan-mismatch:" + route.task_id);
    return;
  }
  if (!plan.checks.length && !selected && !runs) return;
  const stage = selected ?? "candidate";
  const key = (target: string, id: string) => JSON.stringify([target, id]);
  const rows = new Map<string, Row[]>();
  for (const run of runs ?? []) {
    if (run.stage !== stage) continue;
    for (const result of run.results) {
      const k = key(run.target, result.id);
      const group = rows.get(k) ?? [];
      group.push({ run, result });
      rows.set(k, group);
    }
  }
  // stage_pass_iff: retain every row, require one eligible success per mandatory check.
  const compare = (check: PlanCheck) => {
    const { target, id, assertion } = check;
    const group = rows.get(key(target, id)) ?? [];
    const gaps = new Set<string>(),
      failed = new Set<string>();
    if (!group.length) gaps.add("missing");
    if (group.length > 1) gaps.add("duplicate");
    for (const row of group) {
      const reason = mismatch(subject, route, row, check);
      const { status, observed } = row.result;
      if (reason) gaps.add(reason);
      else if (status === "not_run") gaps.add("not_run");
      else if (status === "error")
        failed.add("verifier-error-business-unknown");
      else if (status === "failed") failed.add("failed");
      else if (check.expected !== undefined && observed !== check.expected)
        failed.add("wrong-rejection-reason");
    }
    const status = verdict(failed.size > 0, gaps.size > 0);
    if (!check.optional) {
      const label = [stage, target, id].join(":") + ":";
      if (failed.size) failures.push(label + [...failed].sort().join(","));
      if (gaps.size) missing.push(label + [...gaps].sort().join(","));
    }
    return {
      target,
      id,
      assertion,
      status,
      reasons: [...failed, ...gaps].sort(),
    };
  };
  const checks = plan.checks.filter((c) => c.stage === stage);
  const required = checks.filter((c) => !c.optional).map(compare);
  const optional = checks.filter((c) => c.optional).map(compare);
  if (!required.length) missing.push("no-required-checks-for-stage:" + stage);
  const result = { stage, required, optional };
  if (!plan.behaviors) return result;
  const byCheck = new Map(required.map((c) => [key(c.target, c.id), c]));
  const behaviors = plan.behaviors
    .filter((b) => b.stage === stage)
    .map(({ target, id, checks }) => {
      const outcomes = checks.map((ref) => {
        // readPlanSet resolves each reference to a mandatory check in this scope.
        const { status, reasons } = byCheck.get(key(target, ref))!;
        return { id: ref, status, reasons };
      });
      const status = verdict(
        outcomes.some((c) => c.status === "fail"),
        outcomes.some((c) => c.status === "pending"),
      );
      return { target, id, status, checks: outcomes };
    });
  return { ...result, behaviors };
}
