import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { git } from "../shared/git.ts";
import { loadProjectConfig, type RolesMap } from "./gates.ts";
import { resolveStateDir } from "./state.ts";

export interface HandoffCandidate {
  id: string;
  headSha: string;
  headTree: string;
  stagedTree: string;
  authorSession: string;
  createdAt: string;
}

export interface HandoffReview {
  id: string;
  candidateId: string;
  status: string;
  verdict: string | null;
  reviewerSession: string;
  gaps: string[];
  disqualifiedReason: string | null;
  updatedAt: string;
}

export interface HandoffBudget {
  taskId: string;
  cap: number;
  spent: number;
  remaining: number;
  authorized: boolean;
  updatedAt: string;
}

export interface HandoffOpenOp {
  taskId: string;
  cause: string;
  opId: string;
  status: string;
}

export interface HandoffSnapshot {
  ok: true;
  generatedAt: string;
  repo: {
    cwd: string;
    isGit: boolean;
    branch: string | null;
    headSha: string | null;
    headTree: string | null;
    dirty: boolean;
    changedTotal: number;
    changedFiles: string[];
  };
  config: {
    present: boolean;
    hooksInstalled: boolean | null;
    roles: RolesMap | null;
    error: string | null;
  };
  stateStore: {
    present: boolean;
    latestCandidate: HandoffCandidate | null;
    reviews: HandoffReview[];
    budgets: HandoffBudget[];
    openOps: HandoffOpenOp[];
    error: string | null;
  };
  note: string | null;
  next: string | null;
}

export interface HandoffOptions {
  cwd: string;
  taskId?: string | undefined;
  note?: string | undefined;
  next?: string | undefined;
  outPath?: string | undefined;
  format?: "json" | "md" | undefined;
  stateDir?: string | undefined;
}

export type HandoffResult =
  | {
      ok: true;
      format: "json" | "md";
      writtenTo: string | null;
      snapshot: HandoffSnapshot;
      markdown: string;
    }
  | {
      ok: false;
      error: string;
    };

function safeParseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function isInsideDir(targetAbs: string, parentAbs: string): boolean {
  const rel = path.relative(path.resolve(parentAbs), path.resolve(targetAbs));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readGitSummary(cwd: string): HandoffSnapshot["repo"] {
  const probe = git(["rev-parse", "--is-inside-work-tree"], { cwd });
  if (probe.code !== 0 || probe.stdout.trim() !== "true") {
    return {
      cwd: path.resolve(cwd),
      isGit: false,
      branch: null,
      headSha: null,
      headTree: null,
      dirty: false,
      changedTotal: 0,
      changedFiles: [],
    };
  }
  const sym = git(["symbolic-ref", "--short", "HEAD"], { cwd });
  const branch = sym.code === 0 ? sym.stdout.trim() : "HEAD";
  const head = git(["rev-parse", "HEAD"], { cwd });
  const headSha = head.code === 0 ? head.stdout.trim() : null;
  const tree = headSha ? git(["rev-parse", "HEAD^{tree}"], { cwd }) : null;
  const headTree = tree && tree.code === 0 ? tree.stdout.trim() : null;
  const st = git(["-c", "core.quotePath=false", "status", "--porcelain"], {
    cwd,
  });
  const allChanged =
    st.code === 0
      ? st.stdout
          .split("\n")
          .map((l) => l.trimEnd())
          .filter(Boolean)
      : [];
  return {
    cwd: path.resolve(cwd),
    isGit: true,
    branch,
    headSha,
    headTree,
    dirty: allChanged.length > 0,
    changedTotal: allChanged.length,
    changedFiles: allChanged.slice(0, 30),
  };
}

function readConfigSummary(cwd: string): HandoffSnapshot["config"] {
  try {
    const cfg = loadProjectConfig(cwd);
    return {
      present: cfg !== null,
      hooksInstalled: cfg?.hooksInstalled ?? null,
      roles: cfg?.roles ?? null,
      error: null,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      present: true,
      hooksInstalled: null,
      roles: null,
      error: `invalid-project-config:${detail}`,
    };
  }
}

function readStateSummary(
  cwd: string,
  stateDir?: string | undefined,
  taskId?: string | undefined,
): HandoffSnapshot["stateStore"] {
  const dbPath = path.join(resolveStateDir(cwd, stateDir), "state.sqlite");
  if (!existsSync(dbPath)) {
    return {
      present: false,
      latestCandidate: null,
      reviews: [],
      budgets: [],
      openOps: [],
      error: null,
    };
  }
  try {
    if (!statSync(dbPath).isFile()) {
      return {
        present: true,
        latestCandidate: null,
        reviews: [],
        budgets: [],
        openOps: [],
        error: "state-db-not-a-file",
      };
    }
  } catch (err) {
    return {
      present: true,
      latestCandidate: null,
      reviews: [],
      budgets: [],
      openOps: [],
      error: `state-db-stat-failed:${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
    } catch {
      // Non-fatal on strictly immutable/read-only filesystems
    }

    const tables = new Set(
      (
        db
          .query(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .all() as Array<{ name: string }>
      ).map((t) => t.name),
    );

    const candRow = tables.has("candidates")
      ? (db
          .query(
            `SELECT id, head_sha, head_tree, staged_tree, author_session, created_at
             FROM candidates ORDER BY created_at DESC LIMIT 1`,
          )
          .get() as {
          id: string;
          head_sha: string;
          head_tree: string;
          staged_tree: string;
          author_session: string;
          created_at: string;
        } | null)
      : null;

    const reviewRows = tables.has("reviews")
      ? (db
          .query(
            `SELECT id, candidate_id, status, verdict, reviewer_session, gaps_json, disqualified_reason, updated_at
             FROM reviews ORDER BY updated_at DESC LIMIT 5`,
          )
          .all() as Array<{
          id: string;
          candidate_id: string;
          status: string;
          verdict: string | null;
          reviewer_session: string;
          gaps_json: string | null;
          disqualified_reason: string | null;
          updated_at: string;
        }>)
      : [];

    const budgetRows = tables.has("budgets")
      ? ((taskId
          ? db
              .query(
                `SELECT task_id, cap, spent, authorized, updated_at
                 FROM budgets WHERE task_id = ?1`,
              )
              .all(taskId)
          : db
              .query(
                `SELECT task_id, cap, spent, authorized, updated_at
                 FROM budgets ORDER BY updated_at DESC LIMIT 10`,
              )
              .all()) as Array<{
          task_id: string;
          cap: number;
          spent: number;
          authorized: number;
          updated_at: string;
        }>)
      : [];

    const openOpRows = tables.has("budget_causes")
      ? ((taskId
          ? db
              .query(
                `SELECT task_id, cause, op_id, status
                 FROM budget_causes WHERE task_id = ?1 AND status != 'closed'
                 ORDER BY task_id, cause`,
              )
              .all(taskId)
          : db
              .query(
                `SELECT task_id, cause, op_id, status
                 FROM budget_causes WHERE status != 'closed'
                 ORDER BY task_id, cause`,
              )
              .all()) as Array<{
          task_id: string;
          cause: string;
          op_id: string;
          status: string;
        }>)
      : [];

    const expectedTables = [
      "candidates",
      "reviews",
      "budgets",
      "budget_causes",
    ];
    const missingTables = expectedTables.filter((t) => !tables.has(t));

    return {
      present: true,
      latestCandidate: candRow
        ? {
            id: candRow.id,
            headSha: candRow.head_sha,
            headTree: candRow.head_tree,
            stagedTree: candRow.staged_tree,
            authorSession: candRow.author_session,
            createdAt: candRow.created_at,
          }
        : null,
      reviews: reviewRows.map((r) => ({
        id: r.id,
        candidateId: r.candidate_id,
        status: r.status,
        verdict: r.verdict,
        reviewerSession: r.reviewer_session,
        gaps: safeParseStringArray(r.gaps_json),
        disqualifiedReason: r.disqualified_reason,
        updatedAt: r.updated_at,
      })),
      budgets: budgetRows.map((b) => ({
        taskId: b.task_id,
        cap: b.cap,
        spent: b.spent,
        remaining: Math.max(0, b.cap - b.spent),
        authorized: b.authorized === 1,
        updatedAt: b.updated_at,
      })),
      openOps: openOpRows.map((o) => ({
        taskId: o.task_id,
        cause: o.cause,
        opId: o.op_id,
        status: o.status,
      })),
      error:
        missingTables.length > 0
          ? `missing-state-tables:${missingTables.join(",")}`
          : null,
    };
  } catch (err) {
    return {
      present: true,
      latestCandidate: null,
      reviews: [],
      budgets: [],
      openOps: [],
      error: `state-db-read-failed:${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (db) db.close();
  }
}

export function renderHandoffMarkdown(s: HandoffSnapshot): string {
  const headLabel = s.repo.headSha ?? (s.repo.isGit ? "unborn" : "none");
  const lines: string[] = [
    "# DevNorm Session Handoff",
    "",
    `- Generated: \`${s.generatedAt}\``,
    `- Repo: \`${s.repo.cwd}\``,
    `- Git: branch \`${s.repo.branch ?? "none"}\` · HEAD \`${headLabel}\` · dirty \`${s.repo.dirty}\` (${s.repo.changedTotal} changed)`,
    `- Config: present \`${s.config.present}\` · hooksInstalled \`${s.config.hooksInstalled ?? "unset"}\`${s.config.error ? ` · error: \`${s.config.error}\`` : ""}`,
  ];

  if (s.repo.changedFiles.length > 0) {
    lines.push("", "## Changed Files", "");
    for (const f of s.repo.changedFiles) lines.push(`- \`${f}\``);
    if (s.repo.changedTotal > s.repo.changedFiles.length) {
      lines.push(
        `- ... (${s.repo.changedTotal - s.repo.changedFiles.length} more)`,
      );
    }
  }

  lines.push("", "## Harness State", "");
  if (!s.stateStore.present) {
    lines.push("- No `state.sqlite` recorded yet.");
  } else {
    if (s.stateStore.error) {
      lines.push(`- State warning: \`${s.stateStore.error}\``);
    }
    const c = s.stateStore.latestCandidate;
    lines.push(
      c
        ? `- Latest candidate: \`${c.id}\` (head \`${c.headSha.slice(0, 12)}\`, stagedTree \`${c.stagedTree.slice(0, 12)}\`, author \`${c.authorSession}\`)`
        : "- Latest candidate: none",
    );
    if (s.stateStore.reviews.length > 0) {
      lines.push("- Recent reviews:");
      for (const r of s.stateStore.reviews) {
        const gaps = r.gaps.length > 0 ? ` · gaps: ${r.gaps.join("; ")}` : "";
        const disq = r.disqualifiedReason
          ? ` · disqualified: ${r.disqualifiedReason}`
          : "";
        lines.push(
          `  - \`${r.id}\` (${r.status} / ${r.verdict ?? "unsigned"}) reviewer=\`${r.reviewerSession}\`${disq}${gaps}`,
        );
      }
    }
    if (s.stateStore.budgets.length > 0) {
      lines.push("- Budgets:");
      for (const b of s.stateStore.budgets) {
        lines.push(
          `  - \`${b.taskId}\`: ${b.spent}/${b.cap} (remaining ${b.remaining}, authorized=${b.authorized})`,
        );
      }
    }
    if (s.stateStore.openOps.length > 0) {
      lines.push("- Open/Unknown Ops (query read-only before any retry):");
      for (const o of s.stateStore.openOps) {
        lines.push(
          `  - task=\`${o.taskId}\` cause=\`${o.cause}\` opId=\`${o.opId}\` status=\`${o.status}\``,
        );
      }
    }
  }

  if (s.note) {
    lines.push("", "## Decisions & Notes", "", s.note);
  }
  if (s.next) {
    lines.push("", "## Next Step", "", s.next);
  }
  return lines.join("\n") + "\n";
}

function validateOutPath(
  cwd: string,
  rawOutPath: string,
  stateDir?: string | undefined,
): { ok: true; abs: string } | { ok: false; error: string } {
  const trimmed = rawOutPath.trim();
  if (!trimmed) {
    return { ok: false, error: "empty-out-path" };
  }
  const abs = path.resolve(cwd, trimmed);
  const resolvedState = resolveStateDir(cwd, stateDir);
  if (isInsideDir(abs, resolvedState)) {
    return { ok: false, error: "forbidden-out-path:inside-state-dir" };
  }
  const gitDirProbe = git(["rev-parse", "--absolute-git-dir"], { cwd });
  if (gitDirProbe.code === 0 && gitDirProbe.stdout.trim()) {
    if (isInsideDir(abs, gitDirProbe.stdout.trim())) {
      return { ok: false, error: "forbidden-out-path:inside-git-dir" };
    }
  }
  const parts = abs.split(path.sep);
  if (parts.includes(".git")) {
    return { ok: false, error: "forbidden-out-path:inside-git-dir" };
  }
  if (existsSync(abs)) {
    try {
      if (statSync(abs).isDirectory()) {
        return { ok: false, error: "invalid-out-path:target-is-directory" };
      }
    } catch (err) {
      return {
        ok: false,
        error: `invalid-out-path:${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { ok: true, abs };
}

export function createHandoff(opts: HandoffOptions): HandoffResult {
  const format = opts.format ?? "json";
  let validatedOut: string | null = null;
  if (opts.outPath !== undefined) {
    const checked = validateOutPath(opts.cwd, opts.outPath, opts.stateDir);
    if (!checked.ok) return checked;
    validatedOut = checked.abs;
  }

  const taskId = opts.taskId?.trim() || undefined;
  const snapshot: HandoffSnapshot = {
    ok: true,
    generatedAt: new Date().toISOString(),
    repo: readGitSummary(opts.cwd),
    config: readConfigSummary(opts.cwd),
    stateStore: readStateSummary(opts.cwd, opts.stateDir, taskId),
    note: opts.note?.trim() || null,
    next: opts.next?.trim() || null,
  };
  const markdown = renderHandoffMarkdown(snapshot);

  if (validatedOut) {
    try {
      mkdirSync(path.dirname(validatedOut), { recursive: true });
      writeFileSync(
        validatedOut,
        format === "md" ? markdown : JSON.stringify(snapshot, null, 2) + "\n",
        "utf8",
      );
    } catch (err) {
      return {
        ok: false,
        error: `handoff-write-failed:${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { ok: true, format, writtenTo: validatedOut, snapshot, markdown };
}
