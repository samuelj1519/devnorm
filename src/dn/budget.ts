import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  openStateDb,
  withImmediateTx,
  readableTaskSchema,
  resolveStateDir,
} from "./state.ts";

/**
 * Atomic SQLite task budget & dispatch deduplication controller.
 * Each cause and target follow the Dispatch model with one shared task balance.
 * - Duplicate notices for the same (task, cause, target) allocate 0 extra calls.
 * - Funding top-ups NEVER grant authority (`CreditOnlyChangesCap`, `OnlyAuthorized`).
 * - Authority grants NEVER add budget.
 * - One-shot owner grants (`scope: "once"`, CLI default) are consumed atomically on reservation
 *   and optionally bound to a specific `cause`, blocking `stickyGrant` across new causes.
 * - Unscoped authority covers only untargeted work. Targeted grants never toggle the legacy flag.
 * - Atomic `BEGIN IMMEDIATE` reservation prevents concurrent subagent overspend.
 */
interface StoredBudgetRow {
  cap: unknown;
  spent: unknown;
  authorized: unknown;
}

function validateStoredBudgetRow(
  taskId: string,
  row: StoredBudgetRow,
):
  | { ok: true; cap: number; spent: number; authorized: number }
  | {
      ok: false;
      error: "corrupted-budget-row";
      taskId: string;
      rawCap: unknown;
      rawSpent: unknown;
      detail: string;
      deduped?: undefined;
      cap?: undefined;
      spent?: undefined;
      left?: undefined;
      authorized?: undefined;
    } {
  if (
    typeof row.cap !== "number" ||
    !Number.isSafeInteger(row.cap) ||
    row.cap < 0 ||
    typeof row.spent !== "number" ||
    !Number.isSafeInteger(row.spent) ||
    row.spent < 0 ||
    row.spent > row.cap ||
    (row.authorized !== 0 && row.authorized !== 1)
  ) {
    return {
      ok: false,
      error: "corrupted-budget-row",
      taskId,
      rawCap: row.cap,
      rawSpent: row.spent,
      detail:
        "Stored budget row contains non-finite, negative, or inconsistent values (e.g. legacy Infinity/NaN); inspect and repair the ledger manually before continuing.",
    };
  }
  return {
    ok: true,
    cap: row.cap,
    spent: row.spent,
    authorized: row.authorized,
  };
}

export function initBudget(opts: {
  cwd: string;
  taskId: string;
  cap: number;
  authorized: boolean;
  stateDir?: string | undefined;
}) {
  if (!opts.taskId.trim() || !Number.isSafeInteger(opts.cap) || opts.cap < 0) {
    return { ok: false, error: "invalid-budget-init" };
  }
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const existing = db
        .query(
          `SELECT task_id, cap, spent, authorized FROM budget_balances WHERE task_id = ?1`,
        )
        .get(opts.taskId) as {
        task_id: string;
        cap: number;
        spent: number;
        authorized: number;
      } | null;
      if (existing) {
        const valid = validateStoredBudgetRow(opts.taskId, existing);
        if (!valid.ok) return valid;
        return {
          ok: true,
          reused: true,
          taskId: existing.task_id,
          cap: valid.cap,
          spent: valid.spent,
          left: valid.cap - valid.spent,
          authorized: valid.authorized === 1,
        };
      }
      db.query(
        `INSERT INTO budget_balances (task_id, cap, spent, authorized, updated_at) VALUES (?1, ?2, 0, ?3, ?4)`,
      ).run(
        opts.taskId,
        opts.cap,
        opts.authorized ? 1 : 0,
        new Date().toISOString(),
      );
      return {
        ok: true,
        reused: false,
        taskId: opts.taskId,
        cap: opts.cap,
        spent: 0,
        left: opts.cap,
        authorized: opts.authorized,
      };
    });
  } finally {
    db.close();
  }
}

export function topupBudget(opts: {
  cwd: string;
  taskId: string;
  amount: number;
  eventId: string;
  stateDir?: string | undefined;
}) {
  if (
    !opts.eventId.trim() ||
    !Number.isSafeInteger(opts.amount) ||
    opts.amount <= 0
  ) {
    return { ok: false, error: "invalid-topup-id-or-amount" };
  }
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const dup = db
        .query(
          `SELECT event_id, task_id, kind, amount FROM budget_events WHERE event_id = ?1`,
        )
        .get(opts.eventId) as {
        event_id: string;
        task_id: string;
        kind: string;
        amount: number;
      } | null;
      const row = db
        .query(
          `SELECT cap, spent, authorized FROM budget_balances WHERE task_id = ?1`,
        )
        .get(opts.taskId) as {
        cap: number;
        spent: number;
        authorized: number;
      } | null;
      if (dup) {
        if (
          dup.kind !== "topup" ||
          dup.task_id !== opts.taskId ||
          dup.amount !== opts.amount
        ) {
          return {
            ok: false,
            error: "topup-event-id-conflict",
            existingTaskId: dup.task_id,
            existingKind: dup.kind,
            existingAmount: dup.amount,
          };
        }
        if (!row) return { ok: false, error: "task-budget-not-found" };
        const validDupRow = validateStoredBudgetRow(opts.taskId, row);
        if (!validDupRow.ok) return validDupRow;
        return {
          ok: true,
          deduped: true,
          cap: validDupRow.cap,
          left: validDupRow.cap - validDupRow.spent,
          authorized: validDupRow.authorized === 1,
        };
      }
      if (!row) return { ok: false, error: "task-budget-not-found" };
      const validRow = validateStoredBudgetRow(opts.taskId, row);
      if (!validRow.ok) return validRow;
      const newCap = validRow.cap + opts.amount;
      if (!Number.isSafeInteger(newCap)) {
        return { ok: false, error: "budget-cap-overflow" };
      }
      // Strictly never changes `authorized` (CreditOnlyChangesCap)
      db.query(
        `UPDATE budget_balances SET cap = ?2, updated_at = ?3 WHERE task_id = ?1`,
      ).run(opts.taskId, newCap, new Date().toISOString());
      db.query(
        `INSERT INTO budget_events (event_id, task_id, kind, amount, status, created_at) VALUES (?1, ?2, 'topup', ?3, 'applied', ?4)`,
      ).run(opts.eventId, opts.taskId, opts.amount, new Date().toISOString());
      return {
        ok: true,
        deduped: false,
        cap: newCap,
        left: newCap - validRow.spent,
        authorized: validRow.authorized === 1,
      };
    });
  } finally {
    db.close();
  }
}

export type BudgetGrantScope = "once" | "task";

function validTarget(target: string | undefined) {
  return (
    target === undefined ||
    (typeof target === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(target))
  );
}

function taskAuthorized(
  db: Database,
  taskId: string,
  target: string,
  legacy: number,
) {
  if (!target) return legacy === 1;
  return !!db
    .query(
      "SELECT 1 FROM budget_grants WHERE task_id=? AND target=? AND scope='task'",
    )
    .get(taskId, target);
}

function pendingOnce(db: Database, taskId: string, target: string) {
  return (
    db
      .query(
        `SELECT COUNT(*) AS n FROM budget_grants
         WHERE task_id=? AND target=? AND scope='once' AND consumed_by_op IS NULL`,
      )
      .get(taskId, target) as { n: number }
  ).n;
}

export function grantBudgetAuthority(opts: {
  cwd: string;
  taskId: string;
  target?: string | undefined;
  eventId: string;
  scope?: BudgetGrantScope | undefined;
  cause?: string | undefined;
  stateDir?: string | undefined;
}) {
  if (!opts.eventId.trim())
    return { ok: false, error: "empty-grant-id-forbidden" };
  if (!validTarget(opts.target))
    return { ok: false, error: "invalid-budget-target" };
  const target = opts.target ?? "";
  const scope: BudgetGrantScope = opts.scope ?? "task";
  if (opts.cause !== undefined && !opts.cause.trim()) {
    return { ok: false, error: "empty-cause-forbidden" };
  }
  const cause = opts.cause?.trim() || null;
  if (scope === "task" && cause !== null) {
    return { ok: false, error: "task-scope-grant-cannot-specify-cause" };
  }
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const row = db
        .query(
          `SELECT cap, spent, authorized FROM budget_balances WHERE task_id = ?1`,
        )
        .get(opts.taskId) as StoredBudgetRow | null;
      if (!row) return { ok: false, error: "task-budget-not-found" };
      const valid = validateStoredBudgetRow(opts.taskId, row);
      if (!valid.ok) return valid;

      const event = db
        .query(
          "SELECT task_id, kind, cause, target FROM budget_events WHERE event_id = ?",
        )
        .get(opts.eventId) as {
        task_id: string;
        kind: string;
        cause: string | null;
        target: string;
      } | null;
      const grant = db
        .query(
          "SELECT task_id, scope, cause, target FROM budget_grants WHERE event_id = ?",
        )
        .get(opts.eventId) as {
        task_id: string;
        scope: BudgetGrantScope;
        cause: string | null;
        target: string;
      } | null;

      const previous = grant ?? event;
      const legacy =
        !previous && scope === "task" && !target ? 1 : valid.authorized;
      if (previous) {
        // Before budget_grants existed, grants were persistent and unscoped.
        if (
          (event && event.kind !== "grant") ||
          (grant?.scope ?? "task") !== scope ||
          [event, grant].some(
            (g) =>
              g &&
              (g.task_id !== opts.taskId ||
                g.target !== target ||
                (g.cause?.trim() ?? null) !== cause),
          )
        ) {
          return {
            ok: false,
            error: "grant-event-id-conflict",
            eventId: opts.eventId,
            existingTaskId: previous.task_id,
            existingScope: grant?.scope ?? null,
            existingCause: previous.cause,
            existingTarget: previous.target || null,
          };
        }
      } else {
        const now = new Date().toISOString();
        db.query(
          "UPDATE budget_balances SET authorized=?, updated_at=? WHERE task_id=?",
        ).run(legacy, now, opts.taskId);
        db.query(
          `INSERT INTO budget_grants (event_id, task_id, scope, cause, target, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(opts.eventId, opts.taskId, scope, cause, target, now);
        db.query(
          `INSERT INTO budget_events (event_id, task_id, kind, cause, target, amount, status, created_at)
           VALUES (?, ?, 'grant', ?, ?, 0, 'applied', ?)`,
        ).run(opts.eventId, opts.taskId, cause, target, now);
      }
      return {
        ok: true,
        deduped: !!previous,
        scope,
        cause,
        target: target || null,
        cap: valid.cap,
        left: valid.cap - valid.spent,
        authorized: taskAuthorized(db, opts.taskId, target, legacy),
        pendingOnceGrants: pendingOnce(db, opts.taskId, target),
      };
    });
  } finally {
    db.close();
  }
}

function reservation(
  db: Database,
  taskId: string,
  cause: string,
  target: string,
  opId?: string,
) {
  // Legacy causes include Unicode whitespace that SQLite TRIM would miss.
  const rows = db
    .query(
      "SELECT cause, target, op_id, status FROM budget_reservations WHERE task_id=?",
    )
    .all(taskId) as Array<{
    cause: string;
    target: string;
    op_id: string;
    status: string;
  }>;
  const sameCause = rows.filter((r) => r.cause.trim() === cause);
  if (sameCause.some((r) => !!r.target !== !!target))
    return {
      ok: false as const,
      error: "budget-target-mode-conflict",
      taskId,
      cause,
    };
  const matches = sameCause.filter((r) => r.target === target);
  if (matches.length > 1)
    return {
      ok: false as const,
      error: "ambiguous-legacy-budget-cause",
      taskId,
      cause,
      matchingRawCauses: matches.map((r) => r.cause),
    };
  const original = matches[0];
  if (original && original.cause !== cause)
    db.query(
      "UPDATE budget_reservations SET cause=? WHERE task_id=? AND cause=? AND target=?",
    ).run(cause, taskId, original.cause, target);
  if (!original && opId && rows.some((r) => r.op_id.trim() === opId))
    return { ok: false as const, error: "budget-op-id-conflict", taskId, opId };
  return { ok: true as const, original };
}

export function reserveBudget(opts: {
  cwd: string;
  taskId: string;
  target?: string | undefined;
  cause: string;
  opId: string;
  cost?: number | undefined;
  stateDir?: string | undefined;
}) {
  const cost = opts.cost ?? 1;
  const cause = opts.cause.trim();
  const opId = opts.opId.trim();
  if (!cause || !opId || !Number.isSafeInteger(cost) || cost <= 0) {
    return { ok: false, error: "invalid-reserve-args" };
  }
  if (!validTarget(opts.target))
    return { ok: false, error: "invalid-budget-target" };
  const target = opts.target ?? "";
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const row = db
        .query(
          `SELECT cap, spent, authorized FROM budget_balances WHERE task_id = ?1`,
        )
        .get(opts.taskId) as StoredBudgetRow | null;
      if (!row) return { ok: false, error: "unknown-budget-balance" };
      const validRow = validateStoredBudgetRow(opts.taskId, row);
      if (!validRow.ok) return validRow;

      const match = reservation(db, opts.taskId, cause, target, opId);
      if (!match.ok) return { ...match, target: target || null };
      if (match.original) {
        return {
          ok: true,
          deduped: true,
          reserved: false,
          target: target || null,
          existingOpId: match.original.op_id,
          status: match.original.status,
        };
      }

      // Check persistent task-level authority (`allowed`) OR a matching unconsumed one-shot grant (`OwnerGrant`)
      let matchedOnceGrantId: string | null = null;
      if (!taskAuthorized(db, opts.taskId, target, validRow.authorized)) {
        const openOnceGrants = db
          .query(
            `SELECT event_id, cause FROM budget_grants
             WHERE task_id = ?1 AND target = ?2 AND scope = 'once' AND consumed_by_op IS NULL
             ORDER BY rowid ASC`,
          )
          .all(opts.taskId, target) as Array<{
          event_id: string;
          cause: string | null;
        }>;
        const matchedGrant =
          openOnceGrants.find((g) => g.cause === cause) ??
          openOnceGrants.find(
            (g) => g.cause !== null && g.cause.trim() === cause,
          ) ??
          openOnceGrants.find((g) => g.cause === null);
        if (!matchedGrant) {
          return { ok: false, error: "not-authorized" };
        }
        matchedOnceGrantId = matchedGrant.event_id;
      }

      // Check balance BEFORE consuming any one-shot grant so budget-exhausted never burns an owner grant!
      const left = validRow.cap - validRow.spent;
      if (left < cost) {
        return {
          ok: false,
          error: "budget-exhausted",
          cap: validRow.cap,
          spent: validRow.spent,
          left,
        };
      }

      const now = new Date().toISOString();
      const newSpent = validRow.spent + cost;
      if (!Number.isSafeInteger(newSpent)) {
        return { ok: false, error: "budget-spent-overflow" };
      }
      db.query(
        `UPDATE budget_balances SET spent = ?2, updated_at = ?3 WHERE task_id = ?1`,
      ).run(opts.taskId, newSpent, now);
      if (matchedOnceGrantId) {
        db.query(
          `UPDATE budget_grants SET consumed_by_op = ?2, consumed_at = ?3 WHERE event_id = ?1`,
        ).run(matchedOnceGrantId, opId, now);
      }
      db.query(
        `INSERT INTO budget_reservations (task_id, cause, target, op_id, status) VALUES (?, ?, ?, ?, 'reserved')`,
      ).run(opts.taskId, cause, target, opId);
      db.query(
        `INSERT INTO budget_events (event_id, task_id, kind, cause, target, op_id, amount, status, created_at)
         VALUES (?, ?, 'reserve', ?, ?, ?, ?, 'reserved', ?)`,
      ).run(randomUUID(), opts.taskId, cause, target, opId, cost, now);

      return {
        ok: true,
        deduped: false,
        reserved: true,
        target: target || null,
        opId,
        consumedGrantId: matchedOnceGrantId,
        cap: validRow.cap,
        spent: newSpent,
        left: validRow.cap - newSpent,
      };
    });
  } finally {
    db.close();
  }
}

export function settleBudget(opts: {
  cwd: string;
  taskId: string;
  target?: string | undefined;
  cause: string;
  status: "closed" | "paused";
  stateDir?: string | undefined;
}) {
  const cause = opts.cause.trim();
  if (!cause) return { ok: false, error: "cause-not-found" };
  if (!validTarget(opts.target))
    return { ok: false, error: "invalid-budget-target" };
  const target = opts.target ?? "";
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const budgetRow = db
        .query(
          `SELECT cap, spent, authorized FROM budget_balances WHERE task_id = ?1`,
        )
        .get(opts.taskId) as StoredBudgetRow | null;
      if (budgetRow) {
        const validRow = validateStoredBudgetRow(opts.taskId, budgetRow);
        if (!validRow.ok) return validRow;
      }
      const match = reservation(db, opts.taskId, cause, target);
      if (!match.ok) return { ...match, target: target || null };
      if (!match.original) return { ok: false, error: "cause-not-found" };
      db.query(
        "UPDATE budget_reservations SET status=? WHERE task_id=? AND cause=? AND target=?",
      ).run(opts.status, opts.taskId, cause, target);
      return {
        ok: true,
        taskId: opts.taskId,
        cause,
        target: target || null,
        opId: match.original.op_id,
        status: opts.status,
      };
    });
  } finally {
    db.close();
  }
}

export function checkBudget(opts: {
  cwd: string;
  taskId: string;
  target?: string | undefined;
  stateDir?: string | undefined;
}) {
  if (!validTarget(opts.target))
    return { ok: false, error: "invalid-budget-target" };
  const target = opts.target ?? "";
  const path = join(resolveStateDir(opts.cwd, opts.stateDir), "state.sqlite");
  if (!existsSync(path)) return { ok: false, error: "unknown-budget-balance" };
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN");
    const version = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()?.user_version;
    if (!readableTaskSchema(version))
      return { ok: false, error: "unsupported-ledger: use the matching Kit" };
    const row = db
      .query(
        `SELECT cap, spent, authorized FROM budget_balances WHERE task_id = ?1`,
      )
      .get(opts.taskId) as StoredBudgetRow | null;
    if (!row) return { ok: false, error: "unknown-budget-balance" };
    const validRow = validateStoredBudgetRow(opts.taskId, row);
    if (!validRow.ok) return validRow;
    return {
      ok: true,
      taskId: opts.taskId,
      cap: validRow.cap,
      spent: validRow.spent,
      left: validRow.cap - validRow.spent,
      target: target || null,
      authorized: taskAuthorized(db, opts.taskId, target, validRow.authorized),
      pendingOnceGrants: pendingOnce(db, opts.taskId, target),
    };
  } finally {
    db.close();
  }
}
