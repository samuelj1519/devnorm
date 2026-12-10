import { randomUUID } from "node:crypto";
import {
  getHeadCommit,
  getHeadTree,
  getStagedTree,
  git,
} from "../shared/git.ts";
import { sha256Bytes } from "../shared/hash.ts";
import { openStateDb, withImmediateTx } from "./state.ts";

export function pinCandidate(opts: {
  cwd: string;
  authorSession: string;
  stateDir?: string | undefined;
}) {
  if (!opts.authorSession.trim()) {
    return { ok: false, error: "author-session-required" };
  }
  const headSha = getHeadCommit(opts.cwd);
  const headTree = getHeadTree(opts.cwd);
  const stagedTree = getStagedTree(opts.cwd);
  const id = sha256Bytes(
    `${headSha}:${stagedTree}:${opts.authorSession}`,
  ).slice(0, 16);
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    withImmediateTx(db, () => {
      db.query(
        `INSERT OR REPLACE INTO candidates (id, head_sha, head_tree, staged_tree, author_session, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      ).run(
        id,
        headSha,
        headTree,
        stagedTree,
        opts.authorSession.trim(),
        new Date().toISOString(),
      );
    });
    return {
      ok: true,
      candidateId: id,
      headSha,
      headTree,
      stagedTree,
      authorSession: opts.authorSession.trim(),
    };
  } finally {
    db.close();
  }
}

export function openReview(opts: {
  cwd: string;
  candidateId: string;
  reviewerSession: string;
  baseSha?: string | undefined;
  stateDir?: string | undefined;
}) {
  const reviewer = opts.reviewerSession.trim();
  if (!reviewer) return { ok: false, error: "reviewer-session-required" };

  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    const cand = db
      .query(
        `SELECT id, head_sha, head_tree, staged_tree, author_session FROM candidates WHERE id = ?1`,
      )
      .get(opts.candidateId) as {
      id: string;
      head_sha: string;
      head_tree: string;
      staged_tree: string;
      author_session: string;
    } | null;
    if (!cand) return { ok: false, error: "candidate-not-found" };

    // Hard non-author enforcement (C-Review-Identity)
    if (cand.author_session === reviewer) {
      return {
        ok: false,
        error: "author-cannot-self-review",
        authorSession: cand.author_session,
        reviewerSession: reviewer,
      };
    }

    const reviewId = `rev-${randomUUID().slice(0, 8)}`;
    const baseSha = opts.baseSha ?? cand.head_sha;
    withImmediateTx(db, () => {
      db.query(
        `INSERT INTO reviews (id, candidate_id, base_sha, candidate_tree, author_session, reviewer_session, status, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'open', ?7)`,
      ).run(
        reviewId,
        cand.id,
        baseSha,
        cand.staged_tree,
        cand.author_session,
        reviewer,
        new Date().toISOString(),
      );
    });
    return {
      ok: true,
      reviewId,
      candidateId: cand.id,
      baseSha,
      candidateTree: cand.staged_tree,
      authorSession: cand.author_session,
      reviewerSession: reviewer,
      status: "open",
    };
  } finally {
    db.close();
  }
}

/**
 * Disqualify reviewer if reviewer-authored code or test assertions entered the candidate (Section 2.5).
 */
export function handoffReview(opts: {
  cwd: string;
  reviewId: string;
  reason: string;
  stateDir?: string | undefined;
}) {
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    const row = db
      .query(`SELECT id, status FROM reviews WHERE id = ?1`)
      .get(opts.reviewId) as { id: string; status: string } | null;
    if (!row) return { ok: false, error: "review-not-found" };
    withImmediateTx(db, () => {
      db.query(
        `UPDATE reviews SET status = 'handoff_required', verdict = NULL, disqualified_reason = ?2, updated_at = ?3 WHERE id = ?1`,
      ).run(
        opts.reviewId,
        opts.reason.trim() || "reviewer-edits-entered-candidate",
        new Date().toISOString(),
      );
    });
    return {
      ok: true,
      reviewId: opts.reviewId,
      status: "handoff_required",
      next: "Assign a new independent non-author reviewer for the updated candidate.",
    };
  } finally {
    db.close();
  }
}

export function signReview(opts: {
  cwd: string;
  reviewId: string;
  reviewerSession: string;
  verdict: "PASS" | "FAIL" | "PENDING";
  gaps?: string[] | undefined;
  reviewerAuthoredCode?: boolean | undefined;
  stateDir?: string | undefined;
}) {
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    const row = db
      .query(
        `SELECT id, candidate_id, base_sha, candidate_tree, author_session, reviewer_session, status
         FROM reviews WHERE id = ?1`,
      )
      .get(opts.reviewId) as {
      id: string;
      candidate_id: string;
      base_sha: string;
      candidate_tree: string;
      author_session: string;
      reviewer_session: string;
      status: string;
    } | null;
    if (!row) return { ok: false, error: "review-not-found" };
    if (row.status === "handoff_required") {
      return { ok: false, error: "review-disqualified-handoff-required" };
    }
    if (row.reviewer_session !== opts.reviewerSession.trim()) {
      return { ok: false, error: "reviewer-session-mismatch" };
    }
    if (row.author_session === opts.reviewerSession.trim()) {
      return { ok: false, error: "author-cannot-self-sign" };
    }

    // Auto-disqualify if reviewer reports writing code/assertions into the candidate or git author matches reviewer
    if (opts.reviewerAuthoredCode) {
      return handoffReview({
        cwd: opts.cwd,
        reviewId: opts.reviewId,
        reason: "reviewer-authored-code-or-assertions-entered-candidate",
        stateDir: opts.stateDir,
      });
    }

    // Verify staged tree still matches pinned candidate tree (stale candidate check)
    const currentTree = getStagedTree(opts.cwd);
    if (currentTree !== row.candidate_tree) {
      return {
        ok: false,
        error: "stale-candidate-tree",
        pinnedTree: row.candidate_tree,
        currentTree,
        next: "Re-pin candidate and re-open review on exact tree.",
      };
    }

    // Check commit author email/name collision only if reviewerSession looks like exact git author email
    const headAuthorEmail = git(["log", "-1", "--format=%ae"], {
      cwd: opts.cwd,
    }).stdout.trim();
    if (headAuthorEmail && headAuthorEmail === opts.reviewerSession.trim()) {
      return { ok: false, error: "git-author-matches-reviewer" };
    }

    const gaps = opts.gaps ?? [];
    const receiptHash = sha256Bytes(
      JSON.stringify({
        reviewId: row.id,
        baseSha: row.base_sha,
        candidateTree: row.candidate_tree,
        author: row.author_session,
        reviewer: row.reviewer_session,
        verdict: opts.verdict,
        gaps,
      }),
    );

    withImmediateTx(db, () => {
      db.query(
        `UPDATE reviews SET status = 'signed', verdict = ?2, gaps_json = ?3, updated_at = ?4 WHERE id = ?1`,
      ).run(
        row.id,
        opts.verdict,
        JSON.stringify(gaps),
        new Date().toISOString(),
      );
    });

    return {
      ok: true,
      reviewId: row.id,
      verdict: opts.verdict,
      candidateTree: row.candidate_tree,
      receiptHash,
      gaps,
    };
  } finally {
    db.close();
  }
}
