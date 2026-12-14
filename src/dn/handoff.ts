import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { git } from "../shared/git.ts";
import { loadProjectConfig, type RolesMap } from "./gates.ts";
import { taskView, layers, type ViewInput } from "./resume.ts";
import { resolveStateDir } from "./state.ts";

export interface HandoffCandidate {
  taskId: string | null;
  id: string;
  headSha: string;
  headTree: string;
  stagedTree: string;
  authorSession: string;
  createdAt: string;
}

export interface HandoffReview {
  taskId: string | null;
  id: string;
  candidateId: string;
  headSha: string | null;
  tree: string;
  routeRevision: number | null;
  baseSha: string;
  historical?: boolean;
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
  pendingOnceGrants: number;
  updatedAt: string;
}

export interface HandoffOpenOp {
  taskId: string;
  cause: string;
  opId: string;
  target?: string;
  status: string;
}

export interface HandoffState {
  present: boolean;
  latestCandidate: HandoffCandidate | null;
  reviews: HandoffReview[];
  budgets: HandoffBudget[];
  openOps: HandoffOpenOp[];
  error: string | null;
}

export interface HandoffSnapshot {
  taskId: string | null;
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
  stateStore: HandoffState;
  resume: ReturnType<typeof taskView> | null;
  layers: ReturnType<typeof layers>;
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
  const st = git(
    [
      "--no-optional-locks",
      "-c",
      "core.quotePath=false",
      "status",
      "--porcelain",
    ],
    {
      cwd,
    },
  );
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

export function readSession(
  cwd: string,
  stateDir: string | undefined,
  taskId: string | undefined,
  head: string | null,
  report?: ViewInput["report"],
) {
  const view = (stateStore: HandoffState, db?: Database, matched = false) => ({
    resume: taskId
      ? taskView({ cwd, head, taskId, report, matched }, stateStore, db)
      : null,
    stateStore,
  });
  let present = false;
  const empty = (error: string | null) =>
    view({
      present,
      latestCandidate: null,
      reviews: [],
      budgets: [],
      openOps: [],
      error,
    });
  let db: Database | null = null;
  try {
    const dbPath = path.join(resolveStateDir(cwd, stateDir), "state.sqlite");
    if (!existsSync(dbPath)) return empty(null);
    present = true;
    if (!statSync(dbPath).isFile()) return empty("state-db-not-a-file");
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 5000; BEGIN;");

    const tables = new Set(
      (
        db
          .query(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .all() as Array<{ name: string }>
      ).map((t) => t.name),
    );

    // Older budget-only projects can have an entirely unbound review history.
    // Keep those records visibly unbound and never mix them with named tasks.
    const scoped = tables.has("review_meta") && tables.has("candidates");
    const legacy =
      scoped &&
      !!taskId &&
      tables.has("task_routes") &&
      !db
        .query(
          "SELECT 1 FROM candidates WHERE task_id IS NOT NULL UNION ALL SELECT 1 FROM task_routes UNION ALL SELECT 1 FROM review_meta WHERE task_id IS NOT NULL",
        )
        .get();
    const filter = legacy ? null : (taskId ?? null);
    const candidates = scoped
      ? (db
          .query(
            `SELECT id, head_sha headSha, head_tree headTree, staged_tree stagedTree,
          author_session authorSession, created_at createdAt, task_id taskId
         FROM candidates WHERE ?1 IS NULL OR task_id=?1
         ORDER BY created_at DESC,rowid DESC LIMIT CASE WHEN ?1 IS NULL THEN 1 ELSE -1 END`,
          )
          .all(filter) as HandoffCandidate[])
      : [];
    // Pinning a previous tree returns its existing ID and original creation time.
    const selected =
      filter && head
        ? candidates.find(
            (c) =>
              c.headSha === head &&
              (report
                ? c.stagedTree === c.headTree
                : git(["diff", "--cached", "--quiet", c.stagedTree, "--"], {
                    cwd,
                  }).code === 0),
          )
        : undefined;

    const reviewRows =
      scoped && tables.has("reviews")
        ? (db
            .query(
              `WITH scoped AS (
             SELECT r.*, m.route_revision, COALESCE(m.task_id,c.task_id) task_id,
               COALESCE(m.candidate_head_sha,c.head_sha) head,
               row_number() OVER (ORDER BY r.updated_at DESC,r.rowid DESC) n
             FROM reviews r LEFT JOIN review_meta m ON m.review_id=r.id
             LEFT JOIN candidates c ON c.id=r.candidate_id
             WHERE ?1 IS NULL OR COALESCE(m.task_id,c.task_id)=?1)
             SELECT * FROM scoped WHERE n<=5 OR status='open' OR verdict IN ('FAIL','PENDING') ORDER BY n`,
            )
            .all(filter) as Array<{
            id: string;
            task_id: string | null;
            candidate_id: string;
            head: string | null;
            candidate_tree: string;
            base_sha: string;
            route_revision: number | null;
            status: string;
            verdict: string | null;
            reviewer_session: string;
            gaps_json: string | null;
            disqualified_reason: string | null;
            updated_at: string;
          }>)
        : [];

    const balances = tables.has("budget_balances")
      ? "budget_balances"
      : "budgets";
    const reservations = tables.has("budget_reservations")
      ? "budget_reservations"
      : "budget_causes";
    const budgetRows = tables.has(balances)
      ? (db
          .query(
            `SELECT task_id,cap,spent,authorized,updated_at FROM ${balances}
       WHERE ?1 IS NULL OR task_id=?1 ORDER BY updated_at DESC LIMIT 10`,
          )
          .all(taskId ?? null) as {
          task_id: string;
          cap: number;
          spent: number;
          authorized: number;
          updated_at: string;
        }[])
      : [];
    const openOpRows = tables.has(reservations)
      ? (db
          .query(
            `SELECT task_id,cause,op_id,status,${reservations === "budget_causes" ? "''" : "target"} AS target
      FROM ${reservations} WHERE (?1 IS NULL OR task_id=?1) AND status!='closed'
      ORDER BY task_id,cause,target`,
          )
          .all(taskId ?? null) as {
          task_id: string;
          cause: string;
          op_id: string;
          status: string;
          target: string;
        }[])
      : [];

    const pendingGrantsByTask = new Map<string, number>();
    if (tables.has("budget_grants")) {
      const grantCounts = db
        .query(
          `SELECT task_id, COUNT(*) AS n FROM budget_grants
           WHERE scope = 'once' AND consumed_by_op IS NULL ${reservations === "budget_causes" ? "" : "AND target=''"}
           GROUP BY task_id`,
        )
        .all() as Array<{ task_id: string; n: number }>;
      for (const g of grantCounts) {
        pendingGrantsByTask.set(g.task_id, g.n);
      }
    }

    const expectedTables = ["candidates", "reviews", balances, reservations];
    const missingTables = expectedTables.filter((t) => !tables.has(t));

    return view(
      {
        present: true,
        latestCandidate: selected ?? candidates[0] ?? null,
        reviews: reviewRows.map((r) => ({
          id: r.id,
          taskId: r.task_id,
          candidateId: r.candidate_id,
          headSha: r.head,
          tree: r.candidate_tree,
          baseSha: r.base_sha,
          routeRevision: r.route_revision,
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
          pendingOnceGrants: pendingGrantsByTask.get(b.task_id) ?? 0,
          updatedAt: b.updated_at,
        })),
        openOps: openOpRows.map((o) => ({
          taskId: o.task_id,
          cause: o.cause,
          opId: o.op_id,
          ...(o.target ? { target: o.target } : {}),
          status: o.status,
        })),
        error:
          missingTables.length > 0
            ? `missing-state-tables:${missingTables.join(",")}`
            : null,
      },
      db,
      !!selected,
    );
  } catch (err) {
    return empty(
      `state-db-read-failed:${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (db) db.close();
  }
}

export function renderHandoffMarkdown(s: HandoffSnapshot): string {
  const headLabel = s.repo.headSha ?? (s.repo.isGit ? "unborn" : "none");
  const lines: string[] = [
    "# DevNorm Session Handoff",
    "Task: " + (s.taskId ?? "all"),
    "",
    `- Generated: \`${s.generatedAt}\``,
    `- Repo: \`${s.repo.cwd}\``,
    `- Git: branch \`${s.repo.branch ?? "none"}\` · HEAD \`${headLabel}\` · dirty \`${s.repo.dirty}\` (${s.repo.changedTotal} changed)`,
    `- Config: present \`${s.config.present}\` · hooksInstalled \`${s.config.hooksInstalled ?? "unset"}\`${s.config.error ? ` · error: \`${s.config.error}\`` : ""}`,
  ];

  if (s.resume) {
    const r = s.resume;
    lines.splice(
      2,
      0,
      `- ${r.role} · ${r.instruction} · ${r.currentCards?.join(", ")}`,
      ...(r.taskRoutePersisted
        ? ["- 登记卡片 " + (r.cards?.join(", ") ?? "请回查原分级回执")]
        : []),
      ...(r.repair?.active ?? []).map(
        (a) =>
          `- 修复失败 ${a.behavior} / ${a.hypothesis} × ${a.failedAttempts}`,
      ),
      ...(r.health?.history === "unknown"
        ? ["- 当前账本无法核实防复发历史"]
        : []),
      ...(r.health?.findings ?? []).map(
        (f) => `- 关联问题 ${f.id} · ${f.issueClass} · ${f.coverage}`,
      ),
      ...(r.health?.pending ?? []).map(
        (m) =>
          `- 防复发待办 ${m.issueClass} / ${m.target} · ${m.measureId} r${m.revision} · ${m.state} · ${m.owner ?? "待分配"}`,
      ),
      ...(r.behaviors ?? []).map(
        (b) => `- ${b.stage} / ${b.target} / ${b.id} → ${b.checks.join(", ")}`,
      ),
      `- 修订 ${r.routeRevision ?? "未知"} · 方案 ${r.planSource ?? "未知"} ${r.planSha256 ?? ""} (${r.planStatus}) · 前审 ${r.priorReview?.applicable ? r.priorReview.verdict : "待核对原件"}`,
      `- 候选 ${s.layers.candidate} · 基线 ${r.evidence?.subject.base ?? "未知"} · 组合全检 ${s.layers.combination}`,
      ...r.failures.map((x) => "- 失败 " + x),
      ...r.missing.map((x) => "- 缺项 " + x),
      ...r.observations.map((x) => "- " + x),
      ...r.targets.map(
        (t) =>
          `- 历史核销 ${t.targetRef} ${t.endpoint} · ${t.status} ${t.receipt?.landed ?? ""} ${t.receipt?.at ?? ""}`,
      ),
    );
  }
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
  if (s.stateStore.error) lines.push("- State warning: " + s.stateStore.error);
  if (!s.stateStore.present) {
    if (!s.stateStore.error) lines.push("- No `state.sqlite` recorded yet.");
  } else {
    const c = s.stateStore.latestCandidate;
    lines.push(
      c
        ? `- Latest candidate: \`${c.id}\` (task \`${c.taskId ?? "unbound"}\`, head \`${c.headSha.slice(0, 12)}\`, stagedTree \`${c.stagedTree.slice(0, 12)}\`, author \`${c.authorSession}\`)`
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
          `  - \`${r.id}\` ${r.historical ? "[历史] " : ""}task=\`${r.taskId ?? "unbound"}\` (${r.status} / ${r.verdict ?? "unsigned"}) reviewer=\`${r.reviewerSession}\`${disq}${gaps}`,
        );
      }
    }
    if (s.stateStore.budgets.length > 0) {
      lines.push("- Budgets:");
      for (const b of s.stateStore.budgets) {
        const onceSuffix =
          b.pendingOnceGrants > 0
            ? `, pendingOnceGrants=${b.pendingOnceGrants}`
            : "";
        lines.push(
          `  - \`${b.taskId}\`: ${b.spent}/${b.cap} (remaining ${b.remaining}, authorized=${b.authorized}${onceSuffix})`,
        );
      }
    }
    if (s.stateStore.openOps.length > 0) {
      lines.push("- Open/Unknown Ops (query read-only before any retry):");
      for (const o of s.stateStore.openOps) {
        lines.push(
          `  - task=\`${o.taskId}\` cause=\`${o.cause}\` ${o.target ? "target=" + o.target + " " : ""}opId=\`${o.opId}\` status=\`${o.status}\``,
        );
      }
    }
  }

  if (s.note) {
    lines.push("", "## Decisions & Notes", "", s.note);
  }
  if (s.next) {
    lines.push("", "## Next Step (manual note only)", "", s.next);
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
  const repo = readGitSummary(opts.cwd);
  const session = readSession(opts.cwd, opts.stateDir, taskId, repo.headSha);
  const snapshot: HandoffSnapshot = {
    ok: true,
    taskId: taskId ?? null,
    generatedAt: new Date().toISOString(),
    resume: session.resume,
    layers: layers(session.resume),
    repo,
    config: readConfigSummary(opts.cwd),
    stateStore: session.stateStore,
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

// Keep the decision intact. The full view also lists files and historical reviews.
export function briefHandoff(snapshot: HandoffSnapshot) {
  const { repo, stateStore, config, ...decision } = snapshot;
  const { cwd, branch, headSha, dirty, changedTotal } = repo;
  const { reviews, ...state } = stateStore;
  return {
    ...decision,
    repo: { cwd, branch, headSha, dirty, changedTotal },
    config: { hooksInstalled: config.hooksInstalled, error: config.error },
    stateStore: {
      ...state,
      reviews: reviews.filter(
        (r) => !r.historical || r.gaps.length || r.verdict === "FAIL",
      ),
    },
    full: "Repeat without --brief",
  };
}
