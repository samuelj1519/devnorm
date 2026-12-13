import type { Database } from "bun:sqlite";
import {
  git,
  resolveGitRepoRoot,
  resolvePushRemoteUrl,
} from "../shared/git.ts";
import { sha256Bytes } from "../shared/hash.ts";

export function sourceRef(cwd: string) {
  return git(["symbolic-ref", "-q", "HEAD"], { cwd }).stdout.trim() || "HEAD";
}
export function endpointId(cwd: string, remote?: string) {
  if (!remote) return "local";
  const target = resolvePushRemoteUrl(cwd, remote);
  if (!target.ok) throw new Error(target.error);
  return sha256Bytes(target.url);
}
export function attachScope(db: Database, cwd: string, id: string) {
  db.query("INSERT OR IGNORE INTO task_scopes VALUES(?,?,?)").run(
    id,
    resolveGitRepoRoot(cwd) ?? cwd,
    sourceRef(cwd),
  );
}
export function registerTargets(
  db: Database,
  cwd: string,
  id: string,
  target?: string,
  remote?: string,
) {
  const existing = db
    .query("SELECT 1 FROM task_targets WHERE task_id=?")
    .get(id);
  if (existing && !target && !remote) return;
  const ref = target ?? "refs/heads/main";
  if (
    !ref.startsWith("refs/heads/") ||
    git(["check-ref-format", ref], { cwd }).code !== 0
  )
    throw new Error("invalid-target-ref");
  const base =
    git(["rev-parse", "--verify", ref + "^{commit}"], { cwd }).stdout.trim() ||
    null;
  const insert = db.query(
    "INSERT OR IGNORE INTO task_targets(task_id,target_ref,endpoint,base_sha) VALUES(?,?,?,?)",
  );
  insert.run(id, ref, "local", base);
  if (remote) {
    const target = resolvePushRemoteUrl(cwd, remote);
    if (!target.ok) throw new Error(target.error);
    const result = git(["ls-remote", "--", target.url, ref], { cwd });
    if (result.code !== 0) throw new Error("target-base-unreadable");
    const old = result.stdout
      .trim()
      .split("\n")
      .map((row) => row.split("\t"))
      .find(([, name]) => name === ref)?.[0];
    insert.run(id, ref, sha256Bytes(target.url), old ?? base);
  }
}
export function activeTasks(
  db: Database,
  cwd: string,
  ref = sourceRef(cwd),
  acrossWorktrees = false,
) {
  const rows = db
    .query(
      `SELECT DISTINCT s.task_id FROM task_scopes s JOIN task_targets t USING(task_id)
    WHERE t.receipt IS NULL AND s.source_ref=? AND (s.worktree=? OR ?=1) ORDER BY s.task_id`,
    )
    .all(ref, resolveGitRepoRoot(cwd) ?? cwd, Number(acrossWorktrees)) as {
    task_id: string;
  }[];
  return rows.map((r) => r.task_id);
}
export function routeRevision(db: Database, id: string | null) {
  return (
    (
      db
        .query("SELECT route_revision FROM task_routes WHERE task_id=?")
        .get(id) as { route_revision: number } | null
    )?.route_revision ?? null
  );
}
export function isContributor(
  db: Database,
  id: string | null,
  candidate: string,
  person: string,
) {
  const subject = db
    .query("SELECT head_sha,staged_tree FROM candidates WHERE id=?")
    .get(candidate) as { head_sha: string; staged_tree: string } | null;
  if (!subject) return true;
  if (
    db
      .query(
        "SELECT 1 FROM candidates WHERE head_sha=? AND staged_tree=? AND author_session=?",
      )
      .get(subject.head_sha, subject.staged_tree, person)
  )
    return true;
  if (!id) return false;
  if (
    db
      .query(
        "SELECT 1 FROM contributor_clearance WHERE task_id=? AND candidate_id=? AND contributor=?",
      )
      .get(id, candidate, person)
  )
    return false;
  return !!db
    .query(
      `SELECT 1 FROM candidates WHERE task_id=?1 AND author_session=?2
    UNION ALL SELECT 1 FROM prior_reviews WHERE task_id=?1 AND author_session=?2`,
    )
    .get(id, person);
}

export function linkFindings(
  db: Database,
  cwd: string,
  row: {
    id: string;
    task_id: string | null;
    reviewer_session: string;
    candidate_id: string;
    candidate_tree: string;
    candidate_head_sha: string | null;
  },
  resolutions?: Record<string, string[]>,
) {
  if (!row.task_id) return [];
  const old = db
    .query(
      `SELECT r.id,r.reviewer_session,r.gaps_json,r.verdict FROM reviews r JOIN candidates c ON c.id=r.candidate_id JOIN review_meta m ON m.review_id=r.id
    WHERE COALESCE(m.task_id,c.task_id)=? AND r.status='signed' AND r.verdict IN ('FAIL','PENDING')
      AND (c.head_sha!=? OR c.staged_tree!=?) AND r.id!=?
      AND c.rowid < (SELECT rowid FROM candidates WHERE id=?)`,
    )
    .all(
      row.task_id,
      row.candidate_head_sha,
      row.candidate_tree,
      row.id,
      row.candidate_id,
    ) as {
    id: string;
    reviewer_session: string;
    gaps_json: string | null;
    verdict: string;
  }[];
  const links = [];
  for (const key of Object.keys(resolutions ?? {}))
    if (!old.some((r) => r.id === key))
      throw new Error("invalid-predecessor:" + key);
  for (const previous of old) {
    const gaps = JSON.parse(previous.gaps_json ?? "[]");
    const evidence = resolutions?.[previous.id];
    const closed = db
      .query(
        `WITH RECURSIVE lineage(cid) AS (
      SELECT predecessor FROM candidate_lineage WHERE candidate_id=? UNION
      SELECT predecessor FROM candidate_lineage JOIN lineage ON candidate_id=cid)
      SELECT l.review_id,c.head_sha FROM review_links l JOIN reviews pass ON l.review_id=pass.id JOIN candidates c ON pass.candidate_id=c.id JOIN lineage ON cid=c.id
       WHERE l.predecessor=? AND pass.verdict='PASS' AND pass.status='signed'
       AND NOT EXISTS(SELECT 1 FROM review_disqualifications d WHERE d.review_id=pass.id)`,
      )
      .all(row.candidate_id, previous.id) as {
      review_id: string;
      head_sha: string;
    }[];
    const ancestor = closed.find(
      (c) =>
        row.candidate_head_sha &&
        git(
          ["merge-base", "--is-ancestor", c.head_sha, row.candidate_head_sha],
          { cwd },
        ).code === 0,
    );
    if (ancestor && !evidence) {
      db.query("INSERT OR IGNORE INTO review_links VALUES(?,?,?)").run(
        row.id,
        previous.id,
        JSON.stringify({ inheritedFrom: ancestor.review_id }),
      );
      links.push(previous.id);
      continue;
    }
    const implicit =
      previous.verdict === "FAIL" &&
      old.length === 1 &&
      gaps.length === 0 &&
      previous.reviewer_session === row.reviewer_session;
    if (!implicit && !evidence) continue;
    if (
      evidence &&
      (!Array.isArray(evidence) ||
        evidence.length !== Math.max(1, gaps.length) ||
        evidence.some((e) => typeof e !== "string" || !e.trim()))
    )
      throw new Error("one-evidence-per-gap:" + previous.id);
    db.query("INSERT OR IGNORE INTO review_links VALUES(?,?,?)").run(
      row.id,
      previous.id,
      JSON.stringify(
        evidence ?? ["sole predecessor reviewed again by original reviewer"],
      ),
    );
    links.push(previous.id);
  }
  return links;
}

// Ref names locate unfinished obligations. Losing a locator never settles them.
export function unresolvedScopes(db: Database, cwd: string) {
  const scopes = db
    .query(
      `SELECT r.task_id,s.source_ref FROM task_routes r LEFT JOIN task_scopes s USING(task_id)
   WHERE r.tier='formal' AND (s.source_ref IS NULL OR EXISTS(SELECT 1 FROM task_targets t WHERE t.task_id=r.task_id AND t.receipt IS NULL))`,
    )
    .all() as { task_id: string; source_ref: string | null }[];
  if (!scopes.length) return [];
  const refs = git(["for-each-ref", "--format=%(refname)", "refs/heads/"], {
    cwd,
  });
  if (refs.code !== 0) throw new Error("task-refs-unreadable");
  const known = new Set([...refs.stdout.trim().split("\n"), sourceRef(cwd)]);
  const found = new Set(
    scopes
      .filter((s) => s.source_ref && known.has(s.source_ref))
      .map((s) => s.task_id),
  );
  return [
    ...new Set(
      scopes.filter((s) => !found.has(s.task_id)).map((s) => s.task_id),
    ),
  ];
}

export function removedContribution(
  db: Database,
  id: string | null,
  candidate: string,
  person: string,
) {
  return (
    !!id &&
    !!db
      .query(
        "SELECT 1 FROM contributor_clearance WHERE task_id=? AND candidate_id=? AND contributor=?",
      )
      .get(id, candidate, person)
  );
}
