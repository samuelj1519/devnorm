import { git, gitOrThrow, resolvePushRemoteUrl } from "../shared/git.ts";
import { openStateDb, withImmediateTx } from "./state.ts";
import { endpointId, isContributor, routeRevision } from "./tasks.ts";
import { gateIntegrate, evaluateDelivery } from "./gates.ts";
import { z } from "zod";

interface Target {
  cwd: string;
  stateDir?: string | undefined;
  taskId: string;
  candidateId: string;
  targetRef?: string | undefined;
  remote?: string | undefined;
  landed: string;
  reviewer?: string | undefined;
  evidence?: string | undefined;
  cancel?: boolean | undefined;
  base?: string | undefined;
}

export function observeTarget(cwd: string, ref: string, remote?: string) {
  if (!remote)
    return gitOrThrow(["rev-parse", "--verify", ref + "^{commit}"], {
      cwd,
    }).trim();
  const target = resolvePushRemoteUrl(cwd, remote);
  if (!target.ok) throw new Error(target.error);
  const result = git(["ls-remote", "--", target.url, ref], { cwd });
  if (result.code !== 0)
    throw new Error("target-unavailable: retry readback at the same endpoint");
  const rows = result.stdout
    .trim()
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([, name]) => name === ref);
  if (rows.length !== 1) throw new Error("missing-or-ambiguous-target:" + ref);
  return rows[0]![0]!;
}
const batchSchema = z
  .array(
    z
      .object({
        taskId: z.string().trim().min(1),
        candidateId: z.string().regex(/^[0-9a-f]{16}$/),
      })
      .strict(),
  )
  .min(1);

export function reconcileBatch(
  target: Pick<Target, "cwd" | "stateDir" | "landed" | "targetRef" | "remote">,
  input: unknown,
) {
  const batch = batchSchema.safeParse(input);
  if (
    !batch.success ||
    new Set(batch.data.map((row) => row.taskId)).size !== batch.data.length
  )
    return { ok: false, error: "invalid-task-batch" };
  // Share only a successful check for this exact landing during this invocation.
  const verified = new Set<string>();
  const results = [];
  for (const row of batch.data) {
    const result = reconcileOne({ ...target, ...row }, verified);
    results.push({ taskId: row.taskId, ...result });
    if (!result.ok) return { ok: false, results };
  }
  return { ok: true, results };
}

export function reconcile(opts: Target) {
  return reconcileOne(opts);
}

function reconcileOne(opts: Target, verified?: Set<string>) {
  const { cwd, taskId: id, candidateId, remote, landed } = opts;
  const ref = opts.targetRef ?? "refs/heads/main";
  const endpoint = endpointId(cwd, remote);
  const db = openStateDb(cwd, opts.stateDir);
  try {
    const target = db
      .query(
        "SELECT base_sha,receipt FROM task_targets WHERE task_id=? AND target_ref=? AND endpoint=?",
      )
      .get(id, ref, endpoint) as {
      base_sha: string | null;
      receipt: string | null;
    } | null;
    if (!target) return { ok: false, error: "unknown-task-target" };
    if (
      !/^[0-9a-f]{40}$/.test(landed) ||
      observeTarget(cwd, ref, remote) !== landed
    )
      return { ok: false, error: "target-readback-mismatch" };
    if (target.receipt) {
      const previous = JSON.parse(target.receipt);
      if (
        previous.candidateId !== candidateId ||
        previous.landed !== landed ||
        previous.cancel !== !!opts.cancel
      )
        return { ok: false, error: "conflicting-target-receipt" };
      return {
        ok: true,
        receipt: previous,
        repeated: true,
        fullCheck: { status: "not_run" },
      };
    }
    const candidate = db
      .query(
        "SELECT head_sha,staged_tree,head_tree FROM candidates WHERE id=? AND task_id=?",
      )
      .get(candidateId, id) as {
      head_sha: string;
      staged_tree: string;
      head_tree: string;
    } | null;
    if (!candidate) return { ok: false, error: "candidate-task-mismatch" };
    const tree = gitOrThrow(["rev-parse", landed + "^{tree}"], { cwd }).trim();
    const base = opts.base ?? target.base_sha;
    if (
      !base ||
      !/^[0-9a-f]{40}$/.test(base) ||
      !target.base_sha ||
      git(["merge-base", "--is-ancestor", target.base_sha, base], { cwd })
        .code !== 0
    )
      return { ok: false, error: "unproven-target-base" };
    const revision = routeRevision(db, id);
    let fullCheck: ReturnType<typeof gateIntegrate>["fullCheck"] | undefined;
    if (opts.cancel) {
      if (
        !opts.reviewer?.trim() ||
        !opts.evidence?.trim() ||
        landed !== target.base_sha ||
        candidate.staged_tree === tree
      )
        return { ok: false, error: "unproven-cancellation" };
    } else {
      if (
        landed === base ||
        git(["merge-base", "--is-ancestor", base, landed], { cwd }).code !== 0
      )
        return { ok: false, error: "unproven-landing" };
      if (candidate.head_sha !== landed || candidate.staged_tree !== tree) {
        const parents = gitOrThrow(["show", "-s", "--format=%P", landed], {
          cwd,
        })
          .trim()
          .split(" ");
        const staged = candidate.head_tree !== candidate.staged_tree;
        const combination = staged
          ? candidate.staged_tree
          : gitOrThrow(
              ["merge-tree", "--write-tree", base, candidate.head_sha],
              { cwd },
            )
              .trim()
              .split("\n")[0];
        if (
          parents[0] !== base ||
          combination !== tree ||
          (staged && candidate.head_sha !== base)
        )
          return { ok: false, error: "landing-does-not-match-reviewed-tree" };
        const original = evaluateDelivery({
          cwd,
          stateDir: opts.stateDir,
          explicitTaskId: id,
          requireReview: true,
          sourceRef: ref,
          candidateHeadSha: candidate.head_sha,
          candidateTree: candidate.staged_tree,
          combinedTree: tree,
          baseSha: base,
        });
        if (original.verdict !== "pass")
          return { ok: false, error: "source-review-required", original };
      }
      const key = JSON.stringify([endpoint, ref, base, landed, tree]);
      if (verified?.has(key)) {
        fullCheck = { status: "shared" };
      } else {
        const check = gateIntegrate({
          cwd,
          base,
          stateDir: opts.stateDir,
          taskId: id,
          requireReview: true,
          sourceRef: ref,
          candidateSha: landed,
        });
        fullCheck = check.fullCheck;
        if (!check.ok || check.combinedTree !== tree)
          return {
            ok: false,
            error: "landed-evidence-required",
            fail: check.fail,
            fullCheck,
          };
        if (check.fullCheck.status === "executed") verified?.add(key);
      }
    }
    return withImmediateTx(db, () => {
      if (
        routeRevision(db, id) !== revision ||
        endpointId(cwd, remote) !== endpoint ||
        observeTarget(cwd, ref, remote) !== landed
      )
        return { ok: false, error: "target-or-revision-changed" };
      const evidence = opts.cancel
        ? null
        : evaluateDelivery({
            cwd,
            explicitTaskId: id,
            stateDir: opts.stateDir,
            sourceRef: ref,
            candidateTree: tree,
            candidateHeadSha: landed,
            baseSha: base,
            requireReview: true,
          });
      if (evidence && evidence.verdict !== "pass")
        return { ok: false, error: "stale-landing-review", evidence };
      if (
        opts.cancel &&
        (isContributor(db, id, candidateId, opts.reviewer!) ||
          db
            .query(
              "SELECT 1 FROM review_disqualifications WHERE task_id=? AND reviewer_session=?",
            )
            .get(id, opts.reviewer!))
      )
        return { ok: false, error: "independent-cancellation-required" };
      const receipt = {
        taskId: id,
        targetRef: ref,
        endpoint,
        base,
        landed,
        tree,
        candidateId,
        revision,
        approvals: evidence?.approvals,
        cancel: !!opts.cancel,
        reviewer: opts.reviewer,
        evidence: opts.evidence,
        at: new Date().toISOString(),
      };
      const update = db
        .query(
          "UPDATE task_targets SET receipt=? WHERE task_id=? AND target_ref=? AND endpoint=? AND receipt IS NULL",
        )
        .run(JSON.stringify(receipt), id, ref, endpoint);
      if (!update.changes)
        return { ok: false, error: "target-receipt-changed: read again" };
      const remaining = db
        .query(
          "SELECT target_ref,endpoint FROM task_targets WHERE task_id=? AND receipt IS NULL",
        )
        .all(id);
      return {
        ok: true,
        receipt,
        remaining,
        repeated: false,
        fullCheck: fullCheck ?? { status: "not_run" },
      };
    });
  } finally {
    db.close();
  }
}
