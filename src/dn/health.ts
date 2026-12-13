import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { git } from "../shared/git.ts";
import { ProjectConfigSchema, type ProjectConfig } from "./gates.ts";
import { openStateDb, resolveStateDir, withImmediateTx } from "./state.ts";

const MAX_CONFIG_BYTES = 1024 * 1024; // 1 MiB cap
const MAX_CHECK_BUFFER = 4 * 1024 * 1024; // 4 MiB output buffer
const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;

export type PreventionKind = "auto-ticket" | "non-automatable";

export interface HealthRunCheckResult {
  name: string;
  cmd: string[];
  ok: boolean;
  exit: number | null;
  notRun: boolean;
  timedOut: boolean;
  elapsedMs: number;
  outputPreview: string;
}

export interface HealthRunReport {
  ok: true;
  generatedAt: string;
  repoRoot: string;
  status: "passed" | "partial" | "failed" | "not_run";
  timeoutMs: number;
  totalChecks: number;
  passedCount: number;
  failedCount: number;
  notRunCount: number;
  results: HealthRunCheckResult[];
  uncovered: string[];
}

export interface HealthFindingRecord {
  id: string;
  cycleId: string;
  issueClass: string;
  summary: string;
  isBlocker: boolean;
  resolved: boolean;
  resolveEvidence: string | null;
  owner: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface HealthPreventionRecord {
  issueClass: string;
  kind: PreventionKind;
  ref: string;
  manualStep: string | null;
  cycleId: string | null;
  updatedAt: string;
}

export interface HealthCycleStatus {
  id: string;
  owner: string | null;
  status: "open" | "closed";
  createdAt: string;
  closedAt: string | null;
  findingsCount: number;
  openBlockers: number;
  recurringClasses: Array<{
    issueClass: string;
    totalOccurrences: number;
    hasPrevention: boolean;
  }>;
  missingPreventionClasses: string[];
  canClose: boolean;
  findings: HealthFindingRecord[];
}

export interface HealthStatusReport {
  ok: true;
  generatedAt: string;
  stateStorePresent: boolean;
  cycles: HealthCycleStatus[];
  preventions: HealthPreventionRecord[];
}

function validateDirectory(cwd: string): string | null {
  if (!cwd || !cwd.trim()) return null;
  const resolved = path.resolve(cwd);
  try {
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) return null;
    return resolved;
  } catch {
    return null;
  }
}

function isPathInside(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function readConfinedConfigText(
  repoRoot: string,
):
  | { present: false }
  | { present: true; text: string }
  | { present: true; error: string } {
  const cfgPath = path.join(repoRoot, ".devnorm", "config.json");
  try {
    lstatSync(cfgPath);
  } catch {
    return { present: false };
  }
  try {
    const lst = lstatSync(cfgPath);
    if (lst.isDirectory()) {
      return {
        present: true,
        error: "invalid-project-config:unsafe-or-oversized-file",
      };
    }
    const realRoot = realpathSync(repoRoot);
    const realTarget = realpathSync(cfgPath);
    if (realTarget !== realRoot && !isPathInside(realRoot, realTarget)) {
      return {
        present: true,
        error: "invalid-project-config:unsafe-or-oversized-file",
      };
    }
    const st = statSync(realTarget);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) {
      return {
        present: true,
        error: "invalid-project-config:unsafe-or-oversized-file",
      };
    }
    return { present: true, text: readFileSync(realTarget, "utf8") };
  } catch {
    return {
      present: true,
      error: "invalid-project-config:unsafe-or-oversized-file",
    };
  }
}

export function renderHealthRunMarkdown(r: HealthRunReport): string {
  const lines: string[] = [];
  lines.push("# DevNorm Periodic Health Check Run");
  lines.push("");
  lines.push(`- **Generated**: ${r.generatedAt}`);
  lines.push(`- **Repo Root**: \`${r.repoRoot}\``);
  lines.push(
    `- **Status**: \`${r.status}\` (passed=${r.passedCount}, failed=${r.failedCount}, not_run=${r.notRunCount}, total=${r.totalChecks})`,
  );
  lines.push("");
  lines.push("## Check Results");
  if (r.results.length === 0) {
    lines.push("- (no healthCmds executed)");
  } else {
    for (const c of r.results) {
      const tag = c.notRun
        ? "NOT_RUN"
        : c.timedOut
          ? "TIMEOUT"
          : c.ok
            ? "PASS"
            : `FAIL(exit=${c.exit})`;
      lines.push(
        `- **${c.name}**: \`${tag}\` (${c.elapsedMs}ms) — \`${c.cmd.join(" ")}\``,
      );
      if (!c.ok && c.outputPreview) {
        lines.push(`  - ${c.outputPreview.replace(/\s+/g, " ").slice(0, 200)}`);
      }
    }
  }
  lines.push("");
  lines.push("## Uncovered / Not Run");
  if (r.uncovered.length === 0) {
    lines.push("- (none)");
  } else {
    for (const u of r.uncovered) lines.push(`- ${u}`);
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * `dn health run`: strictly read-only execution of registered `.devnorm/config.json` `healthCmds`
 * (never creates or writes to SQLite). Configured commands should be read-only diagnostics.
 */
export function runHealthChecks(opts: {
  cwd: string;
  timeoutMs?: number | undefined;
  format?: "json" | "md" | undefined;
}):
  | {
      ok: true;
      format: "json" | "md";
      report: HealthRunReport;
      markdown: string;
    }
  | { ok: false; error: string } {
  const format = opts.format ?? "json";
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    return { ok: false, error: "invalid-timeout-ms: positive integer >= 1" };
  }
  const validCwd = validateDirectory(opts.cwd);
  if (!validCwd) {
    return { ok: false, error: `invalid-cwd:${opts.cwd}` };
  }
  const realCwd = realpathSync(validCwd);
  const top = git(["rev-parse", "--show-toplevel"], { cwd: realCwd });
  const repoRoot =
    top.code === 0 && top.stdout.trim()
      ? realpathSync(path.resolve(top.stdout.trim()))
      : realCwd;

  const cfgRead = readConfinedConfigText(repoRoot);
  if (cfgRead.present && "error" in cfgRead) {
    return { ok: false, error: cfgRead.error };
  }

  let parsedCfg: ProjectConfig | null = null;
  if (cfgRead.present) {
    try {
      parsedCfg = ProjectConfigSchema.parse(JSON.parse(cfgRead.text));
    } catch (err) {
      return {
        ok: false,
        error: `invalid-project-config:${String(err).slice(0, 200)}`,
      };
    }
  }

  const healthCmds = parsedCfg?.healthCmds ?? [];
  if (healthCmds.length === 0) {
    const report: HealthRunReport = {
      ok: true,
      generatedAt: new Date().toISOString(),
      repoRoot,
      status: "not_run",
      timeoutMs,
      totalChecks: 0,
      passedCount: 0,
      failedCount: 0,
      notRunCount: 0,
      results: [],
      uncovered: ["healthCmds-not-configured-in-.devnorm/config.json"],
    };
    return {
      ok: true,
      format,
      report,
      markdown: renderHealthRunMarkdown(report),
    };
  }

  const results: HealthRunCheckResult[] = [];
  const uncovered: string[] = [];
  for (const item of healthCmds) {
    const t0 = performance.now();
    const res = spawnSync(item.cmd[0]!, item.cmd.slice(1), {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      maxBuffer: MAX_CHECK_BUFFER,
    });
    const elapsedMs = Math.round(performance.now() - t0);
    const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
    const timedOut = errCode === "ETIMEDOUT";
    const notRun = errCode === "ENOENT" || errCode === "EACCES";
    const exit = res.status;
    const ok = !timedOut && !res.error && exit === 0;
    const outputPreview = (
      res.stderr ||
      res.stdout ||
      (res.error ? String(res.error) : "")
    )
      .trim()
      .slice(0, 300);

    if (notRun) {
      uncovered.push(`not-run:${item.name} (${errCode})`);
    }
    results.push({
      name: item.name,
      cmd: item.cmd,
      ok,
      exit,
      notRun,
      timedOut,
      elapsedMs,
      outputPreview,
    });
  }

  const passedCount = results.filter((r) => r.ok).length;
  const notRunCount = results.filter((r) => r.notRun).length;
  const failedCount = results.filter((r) => !r.ok && !r.notRun).length;
  const status: HealthRunReport["status"] =
    failedCount > 0
      ? "failed"
      : notRunCount === results.length
        ? "not_run"
        : notRunCount > 0
          ? "partial"
          : "passed";

  const report: HealthRunReport = {
    ok: true,
    generatedAt: new Date().toISOString(),
    repoRoot,
    status,
    timeoutMs,
    totalChecks: results.length,
    passedCount,
    failedCount,
    notRunCount,
    results,
    uncovered,
  };
  return {
    ok: true,
    format,
    report,
    markdown: renderHealthRunMarkdown(report),
  };
}

/**
 * `dn health open --cycle <id>`: opens (or idempotently reuses an open) health cycle.
 * Rejects already-closed cycles.
 */
export function openHealthCycle(opts: {
  cwd: string;
  cycleId: string;
  owner?: string | undefined;
  stateDir?: string | undefined;
}) {
  if (!validateDirectory(opts.cwd)) {
    return { ok: false, error: `invalid-cwd:${opts.cwd}` };
  }
  const cycleId = opts.cycleId.trim();
  if (!cycleId) return { ok: false, error: "cycle-id-required" };
  const owner = opts.owner?.trim() || null;

  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const existing = db
        .query(
          `SELECT id, owner, status, created_at, closed_at FROM health_cycles WHERE id = ?1`,
        )
        .get(cycleId) as {
        id: string;
        owner: string | null;
        status: "open" | "closed";
        created_at: string;
        closed_at: string | null;
      } | null;
      if (existing) {
        if (existing.status === "closed") {
          return {
            ok: false,
            error: "cycle-already-closed",
            cycleId: existing.id,
            closedAt: existing.closed_at,
          };
        }
        return {
          ok: true,
          reused: true,
          cycleId: existing.id,
          owner: existing.owner,
          status: existing.status,
          createdAt: existing.created_at,
        };
      }
      const now = new Date().toISOString();
      db.query(
        `INSERT INTO health_cycles (id, owner, status, created_at, closed_at) VALUES (?1, ?2, 'open', ?3, NULL)`,
      ).run(cycleId, owner, now);
      return {
        ok: true,
        reused: false,
        cycleId,
        owner,
        status: "open" as const,
        createdAt: now,
      };
    });
  } finally {
    db.close();
  }
}

/**
 * `dn health finding`: records a finding in an open cycle and reports cumulative occurrence count
 * across cycles + whether structural prevention is required (`count >= 2 && !hasPrevention`).
 */
export function recordHealthFinding(opts: {
  cwd: string;
  cycleId: string;
  issueClass: string;
  summary: string;
  isBlocker?: boolean | undefined;
  owner?: string | undefined;
  stateDir?: string | undefined;
}) {
  if (!validateDirectory(opts.cwd)) {
    return { ok: false, error: `invalid-cwd:${opts.cwd}` };
  }
  const cycleId = opts.cycleId.trim();
  const issueClass = opts.issueClass.trim();
  const summary = opts.summary.trim();
  if (!cycleId) return { ok: false, error: "cycle-id-required" };
  if (!issueClass) return { ok: false, error: "issue-class-required" };
  if (!summary) return { ok: false, error: "summary-required" };
  const isBlocker = opts.isBlocker === true;
  const owner = opts.owner?.trim() || null;

  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const cycle = db
        .query(`SELECT id, status FROM health_cycles WHERE id = ?1`)
        .get(cycleId) as { id: string; status: string } | null;
      if (!cycle) return { ok: false, error: "cycle-not-found", cycleId };
      if (cycle.status === "closed") {
        return { ok: false, error: "cycle-already-closed", cycleId };
      }

      const findingId = `hf-${randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();
      db.query(
        `INSERT INTO health_findings
           (id, cycle_id, issue_class, summary, is_blocker, resolved, resolve_evidence, owner, created_at, resolved_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 0, NULL, ?6, ?7, NULL)`,
      ).run(
        findingId,
        cycleId,
        issueClass,
        summary,
        isBlocker ? 1 : 0,
        owner,
        now,
      );

      const countRow = db
        .query(
          `SELECT COUNT(*) AS cnt FROM health_findings WHERE issue_class = ?1`,
        )
        .get(issueClass) as { cnt: number };
      const prevRow = db
        .query(
          `SELECT issue_class FROM health_preventions WHERE issue_class = ?1`,
        )
        .get(issueClass);
      const classOccurrences = Number(countRow.cnt);
      const hasPrevention = Boolean(prevRow);

      return {
        ok: true,
        findingId,
        cycleId,
        issueClass,
        isBlocker,
        classOccurrences,
        hasPrevention,
        requiresPrevention: classOccurrences >= 2 && !hasPrevention,
      };
    });
  } finally {
    db.close();
  }
}

/**
 * `dn health prevent`: registers monotonic structural prevention (`auto-ticket` or
 * `non-automatable` with mandatory `manualStep`) for an `issueClass`.
 */
export function registerHealthPrevention(opts: {
  cwd: string;
  issueClass: string;
  kind: PreventionKind;
  ref: string;
  manualStep?: string | undefined;
  cycleId?: string | undefined;
  stateDir?: string | undefined;
}) {
  if (!validateDirectory(opts.cwd)) {
    return { ok: false, error: `invalid-cwd:${opts.cwd}` };
  }
  const issueClass = opts.issueClass.trim();
  const ref = opts.ref.trim();
  const manualStep = opts.manualStep?.trim() || null;
  const cycleId = opts.cycleId?.trim() || null;
  if (!issueClass) return { ok: false, error: "issue-class-required" };
  if (opts.kind !== "auto-ticket" && opts.kind !== "non-automatable") {
    return {
      ok: false,
      error: "invalid-prevention-kind: use auto-ticket|non-automatable",
    };
  }
  if (!ref) return { ok: false, error: "prevention-ref-required" };
  if (opts.kind === "non-automatable" && !manualStep) {
    return {
      ok: false,
      error: "manual-step-required-for-non-automatable",
    };
  }

  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      if (cycleId) {
        const cycle = db
          .query(`SELECT id, status FROM health_cycles WHERE id = ?1`)
          .get(cycleId) as { id: string; status: string } | null;
        if (!cycle) return { ok: false, error: "cycle-not-found", cycleId };
        if (cycle.status === "closed") {
          return { ok: false, error: "cycle-already-closed", cycleId };
        }
      }
      const now = new Date().toISOString();
      db.query(
        `INSERT INTO health_preventions (issue_class, kind, ref, manual_step, cycle_id, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(issue_class) DO UPDATE SET
           kind = excluded.kind,
           ref = excluded.ref,
           manual_step = excluded.manual_step,
           cycle_id = excluded.cycle_id,
           updated_at = excluded.updated_at`,
      ).run(issueClass, opts.kind, ref, manualStep, cycleId, now);

      return {
        ok: true,
        issueClass,
        kind: opts.kind,
        ref,
        manualStep,
        cycleId,
        updatedAt: now,
      };
    });
  } finally {
    db.close();
  }
}

/**
 * `dn health resolve`: resolves a specific finding or all open blockers in an open cycle
 * with mandatory verification evidence (idempotent; never clobbers prior evidence).
 */
export function resolveHealthFindings(opts: {
  cwd: string;
  cycleId: string;
  findingId?: string | undefined;
  allBlockers?: boolean | undefined;
  evidence: string;
  stateDir?: string | undefined;
}) {
  if (!validateDirectory(opts.cwd)) {
    return { ok: false, error: `invalid-cwd:${opts.cwd}` };
  }
  const cycleId = opts.cycleId.trim();
  const findingId = opts.findingId?.trim() || null;
  const allBlockers = opts.allBlockers === true;
  const evidence = opts.evidence.trim();

  if (!cycleId) return { ok: false, error: "cycle-id-required" };
  if (!evidence) return { ok: false, error: "resolve-evidence-required" };
  if ((findingId && allBlockers) || (!findingId && !allBlockers)) {
    return {
      ok: false,
      error: "specify-exactly-one-of-finding-or-all-blockers",
    };
  }

  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const cycle = db
        .query(`SELECT id, status FROM health_cycles WHERE id = ?1`)
        .get(cycleId) as { id: string; status: string } | null;
      if (!cycle) return { ok: false, error: "cycle-not-found", cycleId };
      if (cycle.status === "closed") {
        return { ok: false, error: "cycle-already-closed", cycleId };
      }

      const now = new Date().toISOString();
      if (findingId) {
        const row = db
          .query(
            `SELECT id, resolved FROM health_findings WHERE id = ?1 AND cycle_id = ?2`,
          )
          .get(findingId, cycleId) as { id: string; resolved: number } | null;
        if (!row) {
          return {
            ok: false,
            error: "finding-not-found-in-cycle",
            cycleId,
            findingId,
          };
        }
        if (row.resolved === 1) {
          return {
            ok: true,
            cycleId,
            findingId,
            alreadyResolved: true,
            resolvedCount: 0,
          };
        }
        db.query(
          `UPDATE health_findings
           SET resolved = 1, resolve_evidence = ?2, resolved_at = ?3
           WHERE id = ?1 AND resolved = 0`,
        ).run(findingId, evidence, now);
        return {
          ok: true,
          cycleId,
          findingId,
          alreadyResolved: false,
          resolvedCount: 1,
        };
      }

      const res = db
        .query(
          `UPDATE health_findings
           SET resolved = 1, resolve_evidence = ?2, resolved_at = ?3
           WHERE cycle_id = ?1 AND is_blocker = 1 AND resolved = 0`,
        )
        .run(cycleId, evidence, now);
      return {
        ok: true,
        cycleId,
        allBlockers: true,
        resolvedCount: Number(res.changes),
      };
    });
  } finally {
    db.close();
  }
}

function evaluateCycleClosure(
  db: Database,
  cycleId: string,
): {
  openBlockers: number;
  recurringClasses: Array<{
    issueClass: string;
    totalOccurrences: number;
    hasPrevention: boolean;
  }>;
  missingPreventionClasses: string[];
  canClose: boolean;
} {
  const blockerRow = db
    .query(
      `SELECT COUNT(*) AS cnt FROM health_findings
       WHERE cycle_id = ?1 AND is_blocker = 1 AND resolved = 0`,
    )
    .get(cycleId) as { cnt: number };
  const openBlockers = Number(blockerRow.cnt);

  const cycleClasses = db
    .query(
      `SELECT DISTINCT issue_class FROM health_findings WHERE cycle_id = ?1 ORDER BY issue_class`,
    )
    .all(cycleId) as Array<{ issue_class: string }>;

  const recurringClasses: Array<{
    issueClass: string;
    totalOccurrences: number;
    hasPrevention: boolean;
  }> = [];
  const missingPreventionClasses: string[] = [];

  for (const row of cycleClasses) {
    const cls = row.issue_class;
    const totalRow = db
      .query(
        `SELECT COUNT(*) AS cnt FROM health_findings WHERE issue_class = ?1`,
      )
      .get(cls) as { cnt: number };
    const totalOccurrences = Number(totalRow.cnt);
    if (totalOccurrences >= 2) {
      const hasPrevention = Boolean(
        db
          .query(
            `SELECT issue_class FROM health_preventions WHERE issue_class = ?1`,
          )
          .get(cls),
      );
      recurringClasses.push({
        issueClass: cls,
        totalOccurrences,
        hasPrevention,
      });
      if (!hasPrevention) {
        missingPreventionClasses.push(cls);
      }
    }
  }

  return {
    openBlockers,
    recurringClasses,
    missingPreventionClasses,
    canClose: openBlockers === 0 && missingPreventionClasses.length === 0,
  };
}

/**
 * `dn health close --cycle <id>`: atomically enforces Lean 4 `HealthInv`
 * (`closed = true → openBlockers = 0 ∧ (∀ c ∈ cycle, count(c) ≥ 2 → hasPrevention(c))`).
 */
export function closeHealthCycle(opts: {
  cwd: string;
  cycleId: string;
  stateDir?: string | undefined;
}) {
  if (!validateDirectory(opts.cwd)) {
    return { ok: false, error: `invalid-cwd:${opts.cwd}` };
  }
  const cycleId = opts.cycleId.trim();
  if (!cycleId) return { ok: false, error: "cycle-id-required" };

  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const cycle = db
        .query(`SELECT id, status, closed_at FROM health_cycles WHERE id = ?1`)
        .get(cycleId) as {
        id: string;
        status: string;
        closed_at: string | null;
      } | null;
      if (!cycle) return { ok: false, error: "cycle-not-found", cycleId };
      if (cycle.status === "closed") {
        return {
          ok: false,
          error: "cycle-already-closed",
          cycleId,
          closedAt: cycle.closed_at,
        };
      }

      const check = evaluateCycleClosure(db, cycleId);
      if (!check.canClose) {
        const reasons: string[] = [];
        if (check.openBlockers > 0) {
          reasons.push(`open-blockers-remain:${check.openBlockers}`);
        }
        if (check.missingPreventionClasses.length > 0) {
          reasons.push(
            `second-occurrence-requires-prevention:${check.missingPreventionClasses.join(",")}`,
          );
        }
        return {
          ok: false,
          error:
            check.openBlockers > 0
              ? "open-blockers-remain"
              : "second-occurrence-requires-prevention",
          reasons,
          cycleId,
          openBlockers: check.openBlockers,
          missingPreventionClasses: check.missingPreventionClasses,
        };
      }

      const closedAt = new Date().toISOString();
      db.query(
        `UPDATE health_cycles SET status = 'closed', closed_at = ?2 WHERE id = ?1`,
      ).run(cycleId, closedAt);

      return {
        ok: true,
        cycleId,
        closed: true,
        closedAt,
        openBlockers: 0,
        missingPreventionClasses: [] as string[],
      };
    });
  } finally {
    db.close();
  }
}

export function renderHealthStatusMarkdown(r: HealthStatusReport): string {
  const lines: string[] = [];
  lines.push("# DevNorm Health Ledger Status");
  lines.push("");
  lines.push(`- **Generated**: ${r.generatedAt}`);
  lines.push(
    `- **State Store**: ${r.stateStorePresent ? "present" : "absent"}`,
  );
  lines.push(`- **Cycles**: ${r.cycles.length}`);
  lines.push(`- **Registered Preventions**: ${r.preventions.length}`);
  lines.push("");

  for (const c of r.cycles) {
    lines.push(
      `## Cycle \`${c.id}\` (${c.status}${c.status === "open" ? `, canClose=${String(c.canClose)}` : ""})`,
    );
    lines.push(
      `- Owner: ${c.owner ?? "unassigned"} · Findings: ${c.findingsCount} · Open Blockers: ${c.openBlockers}`,
    );
    if (c.missingPreventionClasses.length > 0) {
      lines.push(
        `- Missing Prevention (≥2 occurrences): ${c.missingPreventionClasses.join(", ")}`,
      );
    }
    for (const f of c.findings) {
      const badge = f.isBlocker
        ? f.resolved
          ? "[BLOCKER:RESOLVED]"
          : "[BLOCKER:OPEN]"
        : f.resolved
          ? "[RESOLVED]"
          : "[OPEN]";
      lines.push(
        `  - \`${f.id}\` ${badge} \`${f.issueClass}\`: ${f.summary}${f.resolveEvidence ? ` (evidence: ${f.resolveEvidence})` : ""}`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * `dn health status`: strictly read-only inspection of health cycles, recurring classes, and
 * prevention records (safe on absent DB and legacy DBs lacking `health_*` tables).
 */
export function getHealthStatus(opts: {
  cwd: string;
  cycleId?: string | undefined;
  format?: "json" | "md" | undefined;
  stateDir?: string | undefined;
}):
  | {
      ok: true;
      format: "json" | "md";
      report: HealthStatusReport;
      markdown: string;
    }
  | { ok: false; error: string } {
  const format = opts.format ?? "json";
  if (!validateDirectory(opts.cwd)) {
    return { ok: false, error: `invalid-cwd:${opts.cwd}` };
  }
  const cycleFilter = opts.cycleId?.trim() || null;
  const dbPath = path.join(
    resolveStateDir(opts.cwd, opts.stateDir),
    "state.sqlite",
  );

  if (!existsSync(dbPath)) {
    if (cycleFilter) {
      return { ok: false, error: "cycle-not-found" };
    }
    const report: HealthStatusReport = {
      ok: true,
      generatedAt: new Date().toISOString(),
      stateStorePresent: false,
      cycles: [],
      preventions: [],
    };
    return {
      ok: true,
      format,
      report,
      markdown: renderHealthStatusMarkdown(report),
    };
  }

  try {
    if (!statSync(dbPath).isFile()) {
      return { ok: false, error: "state-db-not-a-file" };
    }
  } catch (err) {
    return { ok: false, error: `state-db-stat-failed:${String(err)}` };
  }

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
    } catch {
      // Non-fatal on strictly read-only filesystems
    }

    const tables = new Set(
      (
        db
          .query(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .all() as Array<{ name: string }>
      ).map((t) => t.name),
    );
    const hasHealthTables =
      tables.has("health_cycles") &&
      tables.has("health_findings") &&
      tables.has("health_preventions");

    if (!hasHealthTables) {
      if (cycleFilter) {
        return { ok: false, error: "cycle-not-found" };
      }
      const report: HealthStatusReport = {
        ok: true,
        generatedAt: new Date().toISOString(),
        stateStorePresent: true,
        cycles: [],
        preventions: [],
      };
      return {
        ok: true,
        format,
        report,
        markdown: renderHealthStatusMarkdown(report),
      };
    }

    const cycleRows = (
      cycleFilter
        ? db
            .query(
              `SELECT id, owner, status, created_at, closed_at FROM health_cycles WHERE id = ?1`,
            )
            .all(cycleFilter)
        : db
            .query(
              `SELECT id, owner, status, created_at, closed_at FROM health_cycles ORDER BY created_at DESC LIMIT 20`,
            )
            .all()
    ) as Array<{
      id: string;
      owner: string | null;
      status: "open" | "closed";
      created_at: string;
      closed_at: string | null;
    }>;

    if (cycleFilter && cycleRows.length === 0) {
      return { ok: false, error: "cycle-not-found" };
    }

    const cycles: HealthCycleStatus[] = cycleRows.map((c) => {
      const findingRows = db!
        .query(
          `SELECT id, cycle_id, issue_class, summary, is_blocker, resolved, resolve_evidence, owner, created_at, resolved_at
           FROM health_findings WHERE cycle_id = ?1 ORDER BY created_at ASC`,
        )
        .all(c.id) as Array<{
        id: string;
        cycle_id: string;
        issue_class: string;
        summary: string;
        is_blocker: number;
        resolved: number;
        resolve_evidence: string | null;
        owner: string | null;
        created_at: string;
        resolved_at: string | null;
      }>;
      const closure = evaluateCycleClosure(db!, c.id);
      return {
        id: c.id,
        owner: c.owner,
        status: c.status,
        createdAt: c.created_at,
        closedAt: c.closed_at,
        findingsCount: findingRows.length,
        openBlockers: closure.openBlockers,
        recurringClasses: closure.recurringClasses,
        missingPreventionClasses: closure.missingPreventionClasses,
        canClose: c.status === "open" && closure.canClose,
        findings: findingRows.map((f) => ({
          id: f.id,
          cycleId: f.cycle_id,
          issueClass: f.issue_class,
          summary: f.summary,
          isBlocker: f.is_blocker === 1,
          resolved: f.resolved === 1,
          resolveEvidence: f.resolve_evidence,
          owner: f.owner,
          createdAt: f.created_at,
          resolvedAt: f.resolved_at,
        })),
      };
    });

    const prevRows = db
      .query(
        `SELECT issue_class, kind, ref, manual_step, cycle_id, updated_at
         FROM health_preventions ORDER BY issue_class ASC`,
      )
      .all() as Array<{
      issue_class: string;
      kind: PreventionKind;
      ref: string;
      manual_step: string | null;
      cycle_id: string | null;
      updated_at: string;
    }>;

    const report: HealthStatusReport = {
      ok: true,
      generatedAt: new Date().toISOString(),
      stateStorePresent: true,
      cycles,
      preventions: prevRows.map((p) => ({
        issueClass: p.issue_class,
        kind: p.kind,
        ref: p.ref,
        manualStep: p.manual_step,
        cycleId: p.cycle_id,
        updatedAt: p.updated_at,
      })),
    };
    return {
      ok: true,
      format,
      report,
      markdown: renderHealthStatusMarkdown(report),
    };
  } catch (err) {
    return { ok: false, error: `state-db-read-failed:${String(err)}` };
  } finally {
    db?.close();
  }
}
