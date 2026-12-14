import type { Database } from "bun:sqlite";
import { z } from "zod";
import { canonicalJson } from "../shared/hash.ts";

export type PreventionKind = "auto-ticket" | "non-automatable";
type State =
  | "planned"
  | "implemented"
  | "verified"
  | "active"
  | "retired"
  | "manual"
  | "recheck";

export interface HealthPreventionRecord {
  issueClass: string;
  target: string;
  measureId: string;
  revision: number;
  kind: PreventionKind;
  ref: string;
  manualStep: string | null;
  cycleId: string | null;
  updatedAt: string;
  owner: string | null;
  reviewAt: string | null;
  taskId: string | null;
  state: State;
  proof: unknown;
  counterexamples: string[];
}

type MeasureRow = Omit<HealthPreventionRecord, "proof" | "counterexamples"> & {
  proof: string | null;
  counterexamples: string;
};

const fields = `issue_class issueClass, target, measure_id measureId, revision, kind, ref,
  manual_step manualStep, cycle_id cycleId, updated_at updatedAt, owner, review_at reviewAt,
  task_id taskId, state, proof, counterexamples`;

export function currentMeasures(db: Database, where = "1", ...args: string[]) {
  return db
    .query<MeasureRow, string[]>(
      `SELECT ${fields} FROM health_current m WHERE ${where} ORDER BY issue_class,target,measure_id`,
    )
    .all(...args)
    .map((row): HealthPreventionRecord => ({
      ...row,
      counterexamples: JSON.parse(row.counterexamples),
      proof: row.proof && JSON.parse(row.proof),
    }));
}

export function pendingMeasures(
  measures: HealthPreventionRecord[],
  now = Date.now(),
) {
  return measures
    .filter((m) => m.state !== "active" && m.state !== "retired")
    .map(
      ({
        issueClass,
        target,
        measureId,
        revision,
        state,
        taskId,
        owner,
        reviewAt,
        counterexamples,
      }) => ({
        issueClass,
        target,
        measureId,
        revision,
        state,
        taskId,
        owner,
        reviewAt,
        counterexamples,
        overdue: reviewAt !== null && Date.parse(reviewAt) <= now,
      }),
    );
}

export function healthTaskSummary(db: Database, taskId: string) {
  const version = db
    .query<{ user_version: number }, []>("PRAGMA user_version")
    .get()?.user_version;
  if (version !== 8 || !taskId)
    return { history: "unknown" as const, findings: [], pending: [] };
  const findings = db
    .query<
      {
        id: string;
        issueClass: string;
        target: string;
        coverage: string;
        resolved: number;
      },
      [string]
    >(
      "SELECT id, issue_class issueClass,target,coverage,resolved FROM health_events WHERE task_id=? ORDER BY rowid",
    )
    .all(taskId);
  const related = currentMeasures(
    db,
    `task_id=?1 OR EXISTS (
    SELECT 1 FROM health_events e WHERE e.task_id=?1 AND (e.issue_class,e.target)=(m.issue_class,m.target)
  )`,
    taskId,
  );
  return {
    history: "known" as const,
    findings,
    pending: pendingMeasures(related),
  };
}

const text = z.string().trim().min(1);
const identity = {
  class: text,
  target: text,
  measure: text,
  revision: z.int().positive(),
};
const implementation = { ...identity, version: text, implementation: text };
const verification = {
  ...implementation,
  check: text,
  runner: text,
  events: z.array(text),
  bad: z.strictObject({
    sample: text,
    result: z.literal("rejected"),
    reason: text,
    evidence: text,
  }),
  good: z.strictObject({
    sample: text,
    result: z.literal("passed"),
    evidence: text,
  }),
};
function requirement<T extends string, P extends z.ZodType>(
  state: T,
  proof: P,
) {
  return z.object({ state: z.literal(state), proof });
}
const proofSchema = z.discriminatedUnion("state", [
  requirement("planned", z.undefined()),
  requirement("implemented", z.strictObject(implementation)),
  requirement("verified", z.strictObject(verification)),
  requirement(
    "active",
    z.strictObject({
      ...verification,
      deployment: z.strictObject({
        target: text,
        version: text,
        evidence: text,
      }),
    }),
  ),
  requirement(
    "retired",
    z.strictObject({
      ...identity,
      target: z.string(),
      measure: z.string(),
      approval: text,
      replacement: text,
      recovery: text,
    }),
  ),
  requirement(
    "manual",
    z.strictObject({ ...identity, execution: text, exit: text }),
  ),
]);

function append(db: Database, m: HealthPreventionRecord) {
  db.query(
    `INSERT INTO health_measures
    (issue_class,target,measure_id,revision,kind,ref,manual_step,cycle_id,updated_at,owner,review_at,task_id,state,proof,counterexamples)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    m.issueClass,
    m.target,
    m.measureId,
    m.revision,
    m.kind,
    m.ref,
    m.manualStep,
    m.cycleId,
    m.updatedAt,
    m.owner,
    m.reviewAt,
    m.taskId,
    m.state,
    m.proof ? canonicalJson(m.proof) : null,
    JSON.stringify(m.counterexamples),
  );
}

export function invalidateMeasures(
  db: Database,
  measures: HealthPreventionRecord[],
  eventId: string,
  cycleId: string,
  now: string,
) {
  for (const m of measures) {
    if (m.state === "retired") continue;
    append(db, {
      ...m,
      revision: m.revision + 1,
      cycleId,
      state: "recheck",
      proof: null,
      updatedAt: now,
      counterexamples: [...m.counterexamples, eventId],
    });
  }
}

export interface PreventionInput {
  issueClass: string;
  kind: PreventionKind;
  ref: string;
  manualStep?: string | undefined;
  cycleId?: string | undefined;
  measureId?: string | undefined;
  target?: string | undefined;
  owner?: string | undefined;
  reviewAt?: string | undefined;
  taskId?: string | undefined;
  state?: string | undefined;
  expectRevision?: number | undefined;
  proof?: unknown;
}

export function checkContext(
  db: Database,
  cycleId?: string,
  taskId?: string | null,
) {
  if (cycleId) {
    const cycle = db
      .query<{ status: string }, [string]>(
        "SELECT status FROM health_periods WHERE id=?",
      )
      .get(cycleId);
    if (!cycle) return { ok: false, error: "cycle-not-found", cycleId };
    if (cycle.status === "closed")
      return { ok: false, error: "cycle-already-closed", cycleId };
  }
  if (
    taskId &&
    !db.query("SELECT 1 FROM task_routes WHERE task_id=?").get(taskId)
  )
    return { ok: false, error: "health-task-not-registered", taskId };
  return null;
}

export function writeMeasure(db: Database, opts: PreventionInput) {
  const { kind, expectRevision } = opts;
  const issueClass = opts.issueClass.trim(),
    ref = opts.ref.trim();
  const manualStep = opts.manualStep?.trim() || null,
    cycleId = opts.cycleId?.trim() || null;
  const target = opts.target?.trim() || "",
    measureId = opts.measureId?.trim() || "";
  const owner = opts.owner?.trim() || null,
    reviewAt = opts.reviewAt?.trim() || null,
    taskId = opts.taskId?.trim() || null;
  const checked = proofSchema.safeParse({
    state: opts.state ?? "planned",
    proof: opts.proof,
  });
  if (!checked.success) return { ok: false, error: "invalid-measure-proof" };
  const { state, proof: p } = checked.data;
  const scoped = Boolean(
    target ||
    measureId ||
    opts.state ||
    owner ||
    reviewAt ||
    taskId ||
    expectRevision !== undefined ||
    opts.proof !== undefined,
  );
  const retireLegacy = state === "retired" && !measureId && !target;
  if (
    scoped &&
    ((!retireLegacy && (!target || !measureId)) ||
      !cycleId ||
      !owner ||
      !reviewAt ||
      expectRevision === undefined ||
      !Number.isSafeInteger(expectRevision) ||
      expectRevision < 0)
  )
    return {
      ok: false,
      error:
        "measure-requires-cycle-target-measure-owner-review-at-and-expected-revision",
    };
  if (
    (kind === "non-automatable" &&
      !["planned", "manual", "retired"].includes(state)) ||
    (kind === "auto-ticket" && state === "manual")
  )
    return { ok: false, error: "measure-kind-state-mismatch" };
  if (
    kind === "non-automatable" &&
    scoped &&
    (!reviewAt || !Number.isFinite(Date.parse(reviewAt)))
  )
    return { ok: false, error: "manual-review-date-required" };
  const [current] = currentMeasures(
    db,
    "issue_class=? AND target=? AND measure_id=?",
    issueClass,
    target,
    measureId,
  );
  const base = current?.revision ?? 0;
  const revision = (expectRevision ?? base) + 1;
  if (
    p &&
    (p.class !== issueClass ||
      p.target !== target ||
      p.measure !== measureId ||
      p.revision !== revision)
  )
    return { ok: false, error: "measure-proof-mismatch" };
  const next = {
    issueClass,
    target,
    measureId,
    revision,
    kind,
    ref,
    manualStep,
    cycleId,
    owner,
    reviewAt,
    taskId: taskId ?? current?.taskId ?? null,
    state,
    proof: p ?? null,
  };
  if (scoped && expectRevision !== base) {
    if (
      current &&
      canonicalJson({
        ...next,
        updatedAt: current.updatedAt,
        counterexamples: current.counterexamples,
      }) === canonicalJson(current)
    )
      return { ok: true, reused: true, ...current };
    return {
      ok: false,
      error: "stale-measure-revision",
      currentRevision: base,
    };
  }
  const error = checkContext(db, cycleId ?? undefined, taskId);
  if (error) return error;
  if (state === "retired" && current && current.ref !== ref)
    return { ok: false, error: "measure-ref-mismatch" };
  if (state === "retired" && !current)
    return { ok: false, error: "measure-not-found" };
  if (current?.state === "retired")
    return { ok: false, error: "measure-retired" };
  if (scoped && current && current.kind !== kind)
    return { ok: false, error: "measure-kind-changed" };
  const outstanding = current?.counterexamples ?? [];
  if (
    state === "active" &&
    (p.deployment.target !== target || p.deployment.version !== p.version)
  )
    return { ok: false, error: "deployment-mismatch" };
  if (state === "active" || state === "verified") {
    if (
      p.bad.reason !== issueClass ||
      p.good.sample === p.bad.sample ||
      p.good.evidence === p.bad.evidence
    )
      return { ok: false, error: "invalid-control-samples" };
    if (
      db
        .query(
          `SELECT 1 FROM health_measures
      WHERE issue_class=? AND target=? AND measure_id=?
      AND (json_extract(proof,'$.bad.evidence') IN (?4,?5)
        OR json_extract(proof,'$.good.evidence') IN (?4,?5)) LIMIT 1`,
        )
        .get(issueClass, target, measureId, p.bad.evidence, p.good.evidence)
    )
      return { ok: false, error: "stale-control-evidence" };
    const cases = new Set(p.events);
    const prior = db
      .query<{ events: string }, [string, string, string]>(
        `
      SELECT json_extract(proof,'$.events') events FROM health_measures
      WHERE issue_class=? AND target=? AND measure_id=? AND state IN ('active','verified')
      ORDER BY revision DESC LIMIT 1
    `,
      )
      .get(issueClass, target, measureId);
    if (prior && JSON.parse(prior.events).some((id: string) => !cases.has(id)))
      return { ok: false, error: "missing-prior-case" };
    if (
      cases.size !== p.events.length ||
      outstanding.some((id) => !cases.has(id))
    )
      return { ok: false, error: "missing-or-duplicate-counterexample" };
    const events = db
      .query<{ id: string; coverage: string }, [string, string]>(
        "SELECT event_id id,coverage FROM health_events WHERE issue_class=? AND target=?",
      )
      .all(issueClass, target);
    for (const e of events) {
      if (e.coverage === "applicable" && !cases.has(e.id))
        return { ok: false, error: "missing-counterexample" };
      cases.delete(e.id);
    }
    if (cases.size) return { ok: false, error: "event-scope-mismatch" };
  }
  const m = {
    ...next,
    updatedAt: new Date().toISOString(),
    counterexamples: ["active", "retired"].includes(state) ? [] : outstanding,
  };
  append(db, m);
  return { ok: true, ...m };
}
