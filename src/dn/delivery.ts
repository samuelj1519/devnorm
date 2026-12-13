import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import { git, gitBuffer, gitOrThrow } from "../shared/git.ts";
import { sha256Bytes } from "../shared/hash.ts";
import { readPlanSet } from "./plan.ts";
import {
  findDisqualifyingHandoff,
  loadDisqualificationsForReviewer,
} from "./review.ts";
import { CURRENT_SCHEMA_VERSION, resolveStateDir } from "./state.ts";
import {
  activeTasks,
  isContributor,
  sourceRef,
  unresolvedScopes,
  removedContribution,
} from "./tasks.ts";

export interface DeliverySubject {
  cwd: string;
  candidateTree: string;
  candidateHeadSha: string;
  baseSha: string | null;
  combinedTree?: string | undefined;
  sourceRef?: string | string[] | undefined;
  explicitTaskId?: string | undefined;
  requiredTasks?: readonly string[] | undefined;
  requireReview?: boolean | undefined;
  stateDir?: string | undefined;
}
interface Review {
  id: string;
  candidate_id: string;
  candidate_tree: string;
  head: string | null;
  base_sha: string;
  reviewer_session: string;
  status: string;
  verdict: string | null;
  task: string | null;
  route_revision: number | null;
  base_explicit: number | null;
}
export interface Route {
  facts_fingerprint?: string | null;
  tier: "direct" | "formal";
  task_id: string;
  summary: string | null;
  route_revision: number;
  prior_review_required: number;
  review_required: number;
  plan_sha256: string | null;
  plan_source: string | null;
}
export function priorEvidence(db: Database, route: Route) {
  const rows = db
    .query(
      `
    SELECT p.id, p.verdict, p.reviewer_session, p.route_revision, p.plan_sha256,
      EXISTS(SELECT 1 FROM candidates WHERE task_id=p.task_id AND author_session=p.reviewer_session) contributor
    FROM prior_reviews p WHERE p.task_id=? AND p.reviewer_session IS NOT p.author_session
    ORDER BY p.rowid DESC`,
    )
    .all(route.task_id) as {
    id: string;
    verdict: string;
    reviewer_session: string;
    route_revision: number | null;
    plan_sha256: string | null;
    contributor: number;
  }[];
  const seen = new Set<string>();
  const approvals: string[] = [],
    failures: string[] = [],
    history: string[] = [];
  for (const row of rows) {
    if (
      row.route_revision !== route.route_revision ||
      row.plan_sha256 !== route.plan_sha256 ||
      seen.has(row.reviewer_session)
    ) {
      history.push(row.id);
      continue;
    }
    seen.add(row.reviewer_session);
    if (row.verdict === "FAIL") failures.push(row.id);
    else if (row.verdict === "PASS" && !row.contributor) approvals.push(row.id);
    else history.push(row.id);
  }
  const verdict = !route.prior_review_required
    ? "not_applicable"
    : failures.length
      ? "fail"
      : approvals.length
        ? "pass"
        : "pending";
  return { verdict, approvals, failures, history };
}

function planMatches(s: DeliverySubject, r: Route) {
  // The original programmatic route-only API used no task description or plan.
  if (r.plan_source === "route") return !r.summary && r.plan_sha256 === null;
  if (!r.plan_sha256 || !r.plan_source) return false;
  if (r.plan_source === "external") return /^[0-9a-f]{64}$/.test(r.plan_sha256);
  const set = r.plan_source.startsWith("set:");
  if (!set && !r.plan_source.startsWith("file:")) return false;
  for (const tree of new Set([
    s.candidateTree,
    s.combinedTree ?? s.candidateTree,
  ])) {
    try {
      if (set) {
        if (
          readPlanSet(s.cwd, r.plan_source.slice(4), tree).digest !==
          r.plan_sha256
        )
          return false;
        continue;
      }
      const name = r.plan_source.slice(5);
      if (
        !/^100(644|755) blob /.test(
          gitOrThrow(
            ["ls-tree", "--full-tree", tree, "--", ":(literal)" + name],
            {
              cwd: s.cwd,
            },
          ),
        )
      )
        return false;
      if (
        sha256Bytes(
          gitBuffer(["cat-file", "blob", tree + ":" + name], { cwd: s.cwd }),
        ) !== r.plan_sha256
      )
        return false;
    } catch {
      return false;
    }
  }
  return true;
}
function empty(s: DeliverySubject) {
  return {
    subject: {
      head: s.candidateHeadSha,
      tree: s.candidateTree,
      base: s.baseSha,
      combinedTree: s.combinedTree,
    },
    required: [] as string[],
    planSets: [] as string[],
    failures: [] as string[],
    missing: [] as string[],
    observations: [] as string[],
    approvals: [] as string[],
  };
}
function decide(
  s: DeliverySubject,
  out: ReturnType<typeof empty>,
  db: Database,
) {
  const { cwd, candidateHeadSha: head, candidateTree: tree, baseSha: base } = s;
  const { failures, missing, required, observations, approvals } = out;
  const version = (
    db.query("PRAGMA user_version").get() as { user_version: number }
  ).user_version;
  if (version !== CURRENT_SCHEMA_VERSION) {
    missing.push(
      "ledger-migration-required: open the original ledger with dn candidate pin before delivery",
    );
    if (version === 5 || version === 6) {
      const known = db
        .query(
          "SELECT id FROM reviews WHERE status='signed' AND verdict='FAIL' AND candidate_tree=?",
        )
        .all(tree) as { id: string }[];
      for (const r of known)
        failures.push("candidate-has-failed-review:" + r.id);
    }
    return;
  }
  const refs = s.sourceRef ?? sourceRef(cwd);
  const ids = new Set(
    (Array.isArray(refs) ? refs : [refs]).flatMap((ref) =>
      activeTasks(db, cwd, ref, true),
    ),
  );
  for (const task of unresolvedScopes(db, cwd)) {
    ids.add(task);
    missing.push(
      "task-reattachment-required:" +
        task +
        " pin --task or register the original plan",
    );
  }
  if (s.explicitTaskId) ids.add(s.explicitTaskId);
  for (const id of s.requiredTasks ?? []) ids.add(id);
  const candidates = db
    .query("SELECT id,head_sha,staged_tree,task_id FROM candidates")
    .all() as {
    id: string;
    head_sha: string;
    staged_tree: string;
    task_id: string | null;
  }[];
  const reviews = db
    .query(
      `SELECT r.id,r.candidate_id,r.candidate_tree,r.base_sha,r.reviewer_session,r.status,r.verdict,
    COALESCE(m.candidate_head_sha,c.head_sha) head, m.base_explicit,m.route_revision,COALESCE(m.task_id,c.task_id) task
    FROM reviews r LEFT JOIN review_meta m ON m.review_id=r.id LEFT JOIN candidates c ON c.id=r.candidate_id
    WHERE r.author_session!=r.reviewer_session`,
    )
    .all() as Review[];
  const history = new Set<string>();
  if (base !== head && (candidates.length || reviews.length)) {
    const span = gitOrThrow(["rev-list", base ? base + ".." + head : head], {
      cwd,
    });
    for (const sha of span.trim().split("\n")) if (sha) history.add(sha);
  }
  const completed = new Set(
    (
      db
        .query(
          "SELECT task_id FROM task_targets GROUP BY task_id HAVING count(receipt)=count(*)",
        )
        .all() as { task_id: string }[]
    ).map((t) => t.task_id),
  );
  for (const c of candidates) {
    if (!c.task_id || completed.has(c.task_id)) continue;
    if (
      (c.head_sha === head && c.staged_tree === tree) ||
      history.has(c.head_sha)
    )
      ids.add(c.task_id);
  }
  let anonymous = false;
  for (const r of reviews) {
    if (r.task && completed.has(r.task) && !ids.has(r.task)) continue;
    if (r.candidate_tree !== tree && !(r.head && history.has(r.head))) continue;
    if (r.task) ids.add(r.task);
    else anonymous = true;
  }
  const groups: (string | null)[] = [...ids];
  if (anonymous || (!groups.length && s.requireReview)) groups.push(null);
  const everyone = new Set<string>();
  for (const c of candidates)
    if (c.head_sha === head && c.staged_tree === tree) everyone.add(c.id);
  const eligible = (r: Review, id: string | null) => {
    if (!r.head || !everyone.has(r.candidate_id)) return false;
    if (
      [id, ...ids].some((t) =>
        isContributor(db, t, r.candidate_id, r.reviewer_session),
      )
    )
      return false;
    if (removedContribution(db, id, r.candidate_id, r.reviewer_session))
      return true;
    const disqualifications = loadDisqualificationsForReviewer(
      db,
      r.reviewer_session,
    );
    return !findDisqualifyingHandoff({
      cwd,
      reviewerSession: r.reviewer_session,
      candidateId: r.candidate_id,
      candidateTree: tree,
      candidateHeadSha: head,
      baseSha: base ?? head,
      baseExplicit: base !== null,
      taskId: id,
      disqualifications,
    });
  };
  for (const id of groups) {
    const route = (
      id ? db.query("SELECT * FROM task_routes WHERE task_id=?").get(id) : null
    ) as Route | null;
    const rows = reviews.filter((r) => r.task === id);
    const exact = rows.filter((r) => r.candidate_tree === tree);
    const label = id ?? "unbound";
    const planSet = route?.plan_source?.startsWith("set:");
    if (planSet) out.planSets.push(label);
    if (
      id &&
      s.requiredTasks?.includes(id) &&
      (route?.tier !== "formal" || !route.review_required)
    )
      missing.push("required-formal-task-unavailable:" + id);
    if (!route && id && s.explicitTaskId === id && !rows.length)
      missing.push("unknown-task:" + id);
    if (
      !route?.review_required &&
      !route?.prior_review_required &&
      !s.requireReview &&
      !rows.length
    )
      continue;
    required.push(label);
    if (route?.prior_review_required) {
      const prior = priorEvidence(db, route);
      if (prior.verdict === "fail") failures.push("failed-prior-review:" + id);
      if (!prior.approvals.length)
        missing.push("missing-non-author-prior-review:" + id);
    }
    if (
      route &&
      (route.prior_review_required || planSet) &&
      !planMatches(s, route)
    )
      missing.push(
        "plan-mismatch:" +
          id +
          " register and independently review the exact plan",
      );
    const passes = exact.filter(
      (r) => r.status === "signed" && r.verdict === "PASS",
    );
    const matchBase = (r: Review) =>
      base === null ||
      r.base_sha === base ||
      (!route &&
        r.base_explicit === 0 &&
        r.base_sha === head &&
        git(["merge-base", "--is-ancestor", base, head], { cwd }).code === 0);
    const valid = passes.filter(
      (r) =>
        matchBase(r) &&
        r.head === head &&
        (!route || r.route_revision === route.route_revision) &&
        eligible(r, id),
    );
    approvals.push(...valid.map((r) => r.id));
    if (!valid.length) {
      missing.push("missing-non-author-pass-review:" + label + " tree=" + tree);
      if (passes.length && !passes.some(matchBase))
        missing.push("review-base-mismatch:" + label);
      if (passes.some((r) => r.head !== head))
        missing.push("review-head-mismatch:" + label);
    }
    for (const r of rows) {
      if (
        r.status !== "signed" ||
        (r.verdict !== "FAIL" && r.verdict !== "PENDING")
      )
        continue;
      const same = r.candidate_tree === tree && (!r.head || r.head === head);
      if (!same && !id && r.candidate_tree !== tree) continue;
      if (
        !same &&
        valid.some((v) =>
          db
            .query(
              "SELECT 1 FROM review_links WHERE review_id=? AND predecessor=?",
            )
            .get(v.id, r.id),
        )
      )
        continue;
      if (r.verdict === "FAIL")
        failures.push("candidate-has-failed-review:" + r.id);
      else missing.push("review-pending-for-candidate:" + r.id);
    }
    if (valid.length)
      observations.push(
        label + " approved by " + valid.map((v) => v.id).join(","),
      );
  }
}
export function evaluateDelivery(s: DeliverySubject, snapshot?: Database) {
  const out = empty(s);
  try {
    if (snapshot) decide(s, out, snapshot);
    else {
      const file = path.join(
        resolveStateDir(s.cwd, s.stateDir),
        "state.sqlite",
      );
      if (existsSync(file)) {
        const db = new Database(file, { readonly: true });
        try {
          db.transaction(() => decide(s, out, db))();
        } finally {
          db.close();
        }
      } else if (s.requireReview || s.explicitTaskId || s.requiredTasks?.length)
        out.missing.push("missing-non-author-pass-review: no ledger");
    }
  } catch (e) {
    out.missing.push("ledger-unavailable:" + String(e));
  }
  const verdict: "pass" | "pending" | "fail" = out.failures.length
    ? "fail"
    : out.missing.length
      ? "pending"
      : "pass";
  return { ...out, verdict };
}
