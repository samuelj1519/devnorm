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

import {
  checkContext,
  currentMeasures,
  pendingMeasures,
  invalidateMeasures,
  writeMeasure,
  type PreventionInput,
  type HealthPreventionRecord,
} from "./health-measures.ts";
export {
  healthTaskSummary,
  type HealthPreventionRecord,
  type PreventionKind,
} from "./health-measures.ts";

const MAX_CONFIG_BYTES = 1024 * 1024; // 1 MiB cap
const MAX_CHECK_BUFFER = 4 * 1024 * 1024; // 4 MiB output buffer
const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;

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
  eventId: string;
  target: string;
  affectedVersion: string | null;
  taskId: string | null;
  sample: string | null;
  coverage: string;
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
  snapshot: "live" | "frozen" | "unknown";
  clarifications: string[];
  registrations: Pick<
    HealthPreventionRecord,
    "issueClass" | "target" | "measureId" | "revision" | "state"
  >[];
  pending: ReturnType<typeof pendingMeasures>;
}

export interface HealthStatusReport {
  ok: true;
  generatedAt: string;
  stateStorePresent: boolean;
  cycles: HealthCycleStatus[];
  preventions: HealthPreventionRecord[];
  history: "known" | "unknown";
  pending: ReturnType<typeof pendingMeasures>;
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
      if (c.outputPreview) {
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
          `SELECT id, owner, status, created_at, closed_at FROM health_periods WHERE id = ?1`,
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
        `INSERT INTO health_periods (id, owner, status, created_at, closed_at) VALUES (?1, ?2, 'open', ?3, NULL)`,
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

export function recordHealthFinding(opts: {
  cwd: string;
  cycleId: string;
  issueClass: string;
  summary: string;
  isBlocker?: boolean | undefined;
  owner?: string | undefined;
  eventId?: string | undefined;
  target?: string | undefined;
  affectedVersion?: string | undefined;
  taskId?: string | undefined;
  sample?: string | undefined;
  coverage?: string | undefined;
  stateDir?: string | undefined;
}) {
  if (!validateDirectory(opts.cwd))
    return { ok: false, error: `invalid-cwd:${opts.cwd}` };
  const cycleId = opts.cycleId.trim(),
    issueClass = opts.issueClass.trim(),
    summary = opts.summary.trim();
  if (!cycleId) return { ok: false, error: "cycle-id-required" };
  if (!issueClass) return { ok: false, error: "issue-class-required" };
  if (!summary) return { ok: false, error: "summary-required" };
  const isBlocker = opts.isBlocker === true,
    owner = opts.owner?.trim() || null;
  const taskId = opts.taskId?.trim() || null;
  const proposedId = `hf-${randomUUID().slice(0, 12)}`;
  const eventId = opts.eventId?.trim() || proposedId;
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const existing = db
        .query<
          {
            id: string;
            cycle_id: string;
            matches: number;
            target: string;
            affectedVersion: string | null;
            sample: string | null;
            coverage: string;
          },
          Array<string | number | null>
        >(
          `SELECT id,cycle_id,target,affected_version affectedVersion,sample,coverage,
          (issue_class,summary,is_blocker,owner,task_id) IS (?,?,?,?,?) AS matches
          FROM health_events WHERE event_id=?`,
        )
        .get(issueClass, summary, Number(isBlocker), owner, taskId, eventId);
      const target = opts.target?.trim() || existing?.target || "";
      const affectedVersion =
        opts.affectedVersion?.trim() || existing?.affectedVersion || null;
      const sample = opts.sample?.trim() || existing?.sample || null;
      const coverage = opts.coverage ?? existing?.coverage ?? "unknown";
      if (!["applicable", "outside", "before", "unknown"].includes(coverage))
        return { ok: false, error: "invalid-coverage" };
      if (
        existing &&
        (!existing.matches ||
          (existing.target && target !== existing.target) ||
          (existing.affectedVersion &&
            affectedVersion !== existing.affectedVersion) ||
          (existing.sample && sample !== existing.sample) ||
          (existing.coverage !== "unknown" && coverage !== existing.coverage))
      )
        return { ok: false, error: "event-id-conflict", eventId };
      if (coverage !== "unknown" && (!target || !affectedVersion || !sample))
        return {
          ok: false,
          error: "coverage-requires-target-version-and-sample",
        };
      const clarified =
        !!existing &&
        existing.coverage === "unknown" &&
        (existing.target !== target ||
          existing.affectedVersion !== affectedVersion ||
          existing.sample !== sample ||
          existing.coverage !== coverage);
      if (existing?.cycle_id !== cycleId || clarified) {
        const error = checkContext(db, cycleId, taskId);
        if (error) return error;
      }
      const measures = currentMeasures(
        db,
        "issue_class=? AND target=?",
        issueClass,
        target,
      );
      if (!existing || clarified) {
        const now = new Date().toISOString();
        if (!existing) {
          db.query(
            `INSERT INTO health_events
            (id,cycle_id,created_at,event_id,issue_class,summary,is_blocker,owner,target,affected_version,task_id,sample,coverage)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ).run(
            proposedId,
            cycleId,
            now,
            eventId,
            issueClass,
            summary,
            Number(isBlocker),
            owner,
            target,
            affectedVersion,
            taskId,
            sample,
            coverage,
          );
        } else {
          db.query(
            `UPDATE health_events SET target=?,affected_version=?,sample=?,coverage=?
                    WHERE id=? AND coverage='unknown'`,
          ).run(target, affectedVersion, sample, coverage, existing.id);
          if (existing.cycle_id !== cycleId) {
            // The receiving period assumes the obligation, never the occurrence.
            db.query(
              `UPDATE health_periods SET close_snapshot=json_insert(
              coalesce(close_snapshot,'{"clarifications":[]}'),'$.clarifications[#]',?1)
              WHERE id=?2 AND NOT EXISTS(
                SELECT 1 FROM json_each(close_snapshot,'$.clarifications') WHERE value=?1
              )`,
            ).run(eventId, cycleId);
          }
        }
        if (coverage === "applicable")
          invalidateMeasures(db, measures, eventId, cycleId, now);
      }
      const classOccurrences = db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) n FROM health_events WHERE issue_class=?",
        )
        .get(issueClass)!.n;
      const hasPrevention = measures.some((m) => m.state !== "retired");
      return {
        ok: true,
        reused: !!existing,
        clarified,
        findingId: existing?.id ?? proposedId,
        cycleId: existing?.cycle_id ?? cycleId,
        eventId,
        issueClass,
        isBlocker,
        coverage,
        missingFacts:
          coverage === "unknown"
            ? [
                ...(!target ? ["target"] : []),
                ...(!affectedVersion ? ["affected-version"] : []),
                ...(!sample ? ["sample"] : []),
                "coverage",
              ]
            : [],
        classOccurrences,
        hasPrevention,
        requiresPrevention: classOccurrences >= 2 && !hasPrevention,
      };
    });
  } finally {
    db.close();
  }
}

export function registerHealthPrevention(
  opts: PreventionInput & { cwd: string; stateDir?: string | undefined },
) {
  if (!validateDirectory(opts.cwd))
    return { ok: false, error: `invalid-cwd:${opts.cwd}` };
  if (!opts.issueClass.trim())
    return { ok: false, error: "issue-class-required" };
  if (opts.kind !== "auto-ticket" && opts.kind !== "non-automatable")
    return {
      ok: false,
      error: "invalid-prevention-kind: use auto-ticket|non-automatable",
    };
  if (!opts.ref.trim()) return { ok: false, error: "prevention-ref-required" };
  if (opts.kind === "non-automatable" && !opts.manualStep?.trim())
    return { ok: false, error: "manual-step-required-for-non-automatable" };
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => writeMeasure(db, opts));
  } finally {
    db.close();
  }
}

/**
 * `dn health resolve`: resolves a specific finding or all open blockers in an open cycle
 * with a disposition reference. This never verifies or activates a prevention.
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
        .query(`SELECT id, status FROM health_periods WHERE id = ?1`)
        .get(cycleId) as { id: string; status: string } | null;
      if (!cycle) return { ok: false, error: "cycle-not-found", cycleId };
      if (cycle.status === "closed") {
        return { ok: false, error: "cycle-already-closed", cycleId };
      }

      const now = new Date().toISOString();
      if (findingId) {
        const row = db
          .query(
            `SELECT id, resolved FROM health_events WHERE id = ?1 AND cycle_id = ?2`,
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
          `UPDATE health_events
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
          `UPDATE health_events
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
  measures: HealthPreventionRecord[],
  legacy = false,
  clarifications: string[] = [],
) {
  const table = legacy ? "health_findings" : "health_events";
  const openBlockers = db
    .query<{ n: number }, [string]>(
      `SELECT COUNT(*) n FROM ${table} WHERE cycle_id=? AND is_blocker=1 AND resolved=0`,
    )
    .get(cycleId)!.n;
  const groups = db
    .query<{ issueClass: string; target: string; total: number }, string[]>(
      `
    SELECT DISTINCT issue_class AS issueClass,${legacy ? "''" : "target"} AS target,
    (SELECT COUNT(*) FROM ${table} all_events WHERE all_events.issue_class=f.issue_class) AS total
    FROM ${table} f WHERE cycle_id=?
    ${clarifications.length ? "OR event_id IN (SELECT value FROM json_each(?))" : ""}
    ORDER BY issue_class,target
  `,
    )
    .all(
      cycleId,
      ...(clarifications.length ? [JSON.stringify(clarifications)] : []),
    );
  const relevant = measures.filter(
    (m) =>
      m.state !== "retired" &&
      (m.cycleId === cycleId ||
        groups.some(
          (g) => g.issueClass === m.issueClass && g.target === m.target,
        )),
  );
  const classes = new Map<
    string,
    HealthCycleStatus["recurringClasses"][number]
  >();
  for (const g of groups) {
    if (g.total < 2) continue;
    const row = classes.get(g.issueClass) ?? {
      issueClass: g.issueClass,
      totalOccurrences: g.total,
      hasPrevention: true,
    };
    row.hasPrevention &&= relevant.some(
      (m) => m.issueClass === g.issueClass && m.target === g.target,
    );
    classes.set(g.issueClass, row);
  }
  const recurringClasses = [...classes.values()];
  const missingPreventionClasses = recurringClasses
    .filter((c) => !c.hasPrevention)
    .map((c) => c.issueClass);
  return {
    openBlockers,
    clarifications,
    recurringClasses,
    missingPreventionClasses,
    registrations: relevant.map(
      ({ issueClass, target, measureId, revision, state }) => ({
        issueClass,
        target,
        measureId,
        revision,
        state,
      }),
    ),
    pending: pendingMeasures(relevant),
    canClose: openBlockers === 0 && !missingPreventionClasses.length,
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
        .query<
          {
            status: string;
            closed_at: string | null;
            close_snapshot: string | null;
          },
          [string]
        >(
          "SELECT status,closed_at,close_snapshot FROM health_periods WHERE id=?",
        )
        .get(cycleId);
      if (!cycle) return { ok: false, error: "cycle-not-found", cycleId };
      if (cycle.status === "closed") {
        return {
          ok: false,
          error: "cycle-already-closed",
          cycleId,
          closedAt: cycle.closed_at,
        };
      }

      const check = evaluateCycleClosure(
        db,
        cycleId,
        currentMeasures(db),
        false,
        cycle.close_snapshot
          ? JSON.parse(cycle.close_snapshot).clarifications
          : [],
      );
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
      const unknownFacts = db
        .query(
          `SELECT id,target,affected_version affectedVersion,sample,coverage
        FROM health_events WHERE cycle_id=? AND coverage='unknown'`,
        )
        .all(cycleId);
      db.query(
        `UPDATE health_periods SET status = 'closed', closed_at = ?2, close_snapshot=?3 WHERE id = ?1`,
      ).run(cycleId, closedAt, JSON.stringify({ ...check, unknownFacts }));

      return {
        ok: true,
        cycleId,
        closed: true,
        clarifications: check.clarifications,
        registrations: check.registrations,
        pending: check.pending,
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
  lines.push(`- History: ${r.history}`);
  for (const m of r.pending)
    lines.push(
      `- Pending: ${m.issueClass} / ${m.target || "unknown"} / ${m.measureId || m.revision} (${m.state}${m.overdue ? ", overdue" : ""}), owner ${m.owner ?? "unknown"}, review ${m.reviewAt ?? "unknown"}`,
    );
  lines.push("");

  for (const c of r.cycles) {
    lines.push(
      `## Cycle \`${c.id}\` (${c.status}${c.status === "open" ? `, canClose=${String(c.canClose)}` : ""})`,
    );
    lines.push(
      `- Owner: ${c.owner ?? "unassigned"} · Findings: ${c.findingsCount} · Open Blockers: ${c.openBlockers}`,
    );
    lines.push(`- Snapshot: ${c.snapshot}`);
    for (const m of c.pending)
      lines.push(
        `- Carry: ${m.issueClass} / ${m.target || "unknown"} / ${m.measureId || m.revision}, ${m.owner ?? "unknown"}, ${m.reviewAt ?? "unknown"}`,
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

  const result = (
    present: boolean,
    cycles: HealthCycleStatus[] = [],
    preventions: HealthPreventionRecord[] = [],
    history: "known" | "unknown" = "unknown",
  ) => {
    const report: HealthStatusReport = {
      ok: true,
      generatedAt: new Date().toISOString(),
      stateStorePresent: present,
      cycles,
      preventions,
      history,
      pending: pendingMeasures(preventions),
    };
    return {
      ok: true as const,
      format,
      report,
      markdown: renderHealthStatusMarkdown(report),
    };
  };
  let db: Database | undefined;
  try {
    if (!existsSync(dbPath))
      return cycleFilter
        ? { ok: false, error: "cycle-not-found" }
        : result(false);
    if (!statSync(dbPath).isFile())
      return { ok: false, error: "state-db-not-a-file" };
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout=5000; BEGIN");
    const version = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()!.user_version;
    if (version > 8) return { ok: false, error: "unsupported-newer-ledger" };
    const legacy = version < 8;
    const tables = new Set(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_schema WHERE type='table'",
        )
        .all()
        .map((t) => t.name),
    );
    const names = legacy
      ? ["health_cycles", "health_findings", "health_preventions"]
      : ["health_periods", "health_events", "health_measures"];
    if (!names.every((n) => tables.has(n))) {
      if (version >= 7 || names.some((n) => tables.has(n)))
        return { ok: false, error: "incomplete-health-ledger" };
      return cycleFilter
        ? { ok: false, error: "cycle-not-found" }
        : result(true);
    }
    const periods = db
      .query<
        {
          id: string;
          owner: string | null;
          status: "open" | "closed";
          created_at: string;
          closed_at: string | null;
          close_snapshot: string | null;
        },
        string[]
      >(
        `SELECT * FROM ${names[0]} ${cycleFilter ? "WHERE id=?" : "ORDER BY created_at DESC,rowid DESC LIMIT 20"}`,
      )
      .all(...(cycleFilter ? [cycleFilter] : []));
    if (cycleFilter && !periods.length)
      return { ok: false, error: "cycle-not-found" };
    const measures = legacy
      ? db
          .query<HealthPreventionRecord, []>(
            `
      SELECT issue_class issueClass,kind,ref,manual_step manualStep,cycle_id cycleId,updated_at updatedAt,
      '' target,'' measureId,1 revision,'planned' state,NULL owner,NULL reviewAt,NULL taskId,NULL proof
      FROM health_preventions ORDER BY issue_class
    `,
          )
          .all()
          .map((m) => ({ ...m, counterexamples: [] }))
      : currentMeasures(db);
    const findingsFor = db.query<
      Omit<HealthFindingRecord, "isBlocker" | "resolved"> & {
        isBlocker: number;
        resolved: number;
      },
      [string]
    >(`
      SELECT id,cycle_id cycleId,issue_class issueClass,summary,is_blocker isBlocker,resolved,resolve_evidence resolveEvidence,
      owner,created_at createdAt,resolved_at resolvedAt,
      ${
        legacy
          ? "id eventId,'' target,NULL affectedVersion,NULL taskId,NULL sample,'unknown' coverage"
          : "event_id eventId,target,affected_version affectedVersion,task_id taskId,sample,coverage"
      }
      FROM ${names[1]} WHERE cycle_id=? ORDER BY created_at,rowid`);
    const cycles = periods.map((c): HealthCycleStatus => {
      const { unknownFacts = [], ...snapshot } = JSON.parse(
        c.close_snapshot ?? "{}",
      ) as ReturnType<typeof evaluateCycleClosure> & {
        unknownFacts?: Pick<
          HealthFindingRecord,
          "id" | "target" | "affectedVersion" | "sample" | "coverage"
        >[];
      };
      const frozen = new Map(unknownFacts.map((f) => [f.id, f]));
      const findings = findingsFor.all(c.id).map((f) => ({
        ...f,
        ...frozen.get(f.id),
        isBlocker: !!f.isBlocker,
        resolved: !!f.resolved,
      }));
      const open = c.status === "open";
      const closure: ReturnType<typeof evaluateCycleClosure> = open
        ? evaluateCycleClosure(
            db!,
            c.id,
            measures,
            legacy,
            snapshot.clarifications,
          )
        : c.close_snapshot
          ? { ...snapshot, clarifications: snapshot.clarifications ?? [] }
          : {
              openBlockers: findings.filter((f) => f.isBlocker && !f.resolved)
                .length,
              recurringClasses: [],
              clarifications: [],
              missingPreventionClasses: [],
              registrations: [],
              pending: [],
              canClose: false,
            };
      return {
        id: c.id,
        owner: c.owner,
        status: c.status,
        createdAt: c.created_at,
        closedAt: c.closed_at,
        snapshot: open ? "live" : c.close_snapshot ? "frozen" : "unknown",
        findingsCount: findings.length,
        findings,
        ...closure,
        canClose: open && closure.canClose,
      };
    });
    return result(true, cycles, measures, legacy ? "unknown" : "known");
  } catch (err) {
    return { ok: false, error: `state-db-read-failed:${String(err)}` };
  } finally {
    db?.close();
  }
}
