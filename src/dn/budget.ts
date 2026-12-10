import { openStateDb, withImmediateTx } from "./state.ts";

/**
 * Atomic SQLite task budget & dispatch deduplication controller.
 * Isomorphic to `spec/protocols/Dispatch.tla`:
 * - Duplicate notices for the same (task, cause) allocate 0 extra calls.
 * - Funding top-ups NEVER grant authority (`CreditOnlyChangesCap`, `OnlyAuthorized`).
 * - Authority grants NEVER add budget.
 * - Atomic `BEGIN IMMEDIATE` reservation prevents concurrent subagent overspend.
 */
export function initBudget(opts: {
  cwd: string;
  taskId: string;
  cap: number;
  authorized: boolean;
  stateDir?: string | undefined;
}) {
  if (!opts.taskId.trim() || opts.cap < 0) {
    return { ok: false, error: "invalid-budget-init" };
  }
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const existing = db
        .query(
          `SELECT task_id, cap, spent, authorized FROM budgets WHERE task_id = ?1`,
        )
        .get(opts.taskId) as {
        task_id: string;
        cap: number;
        spent: number;
        authorized: number;
      } | null;
      if (existing) {
        return {
          ok: true,
          reused: true,
          taskId: existing.task_id,
          cap: existing.cap,
          spent: existing.spent,
          left: existing.cap - existing.spent,
          authorized: existing.authorized === 1,
        };
      }
      db.query(
        `INSERT INTO budgets (task_id, cap, spent, authorized, updated_at) VALUES (?1, ?2, 0, ?3, ?4)`,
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
  if (!opts.eventId.trim() || opts.amount <= 0) {
    return { ok: false, error: "invalid-topup-id-or-amount" };
  }
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const dup = db
        .query(`SELECT event_id FROM budget_events WHERE event_id = ?1`)
        .get(opts.eventId);
      const row = db
        .query(`SELECT cap, spent, authorized FROM budgets WHERE task_id = ?1`)
        .get(opts.taskId) as {
        cap: number;
        spent: number;
        authorized: number;
      } | null;
      if (!row) return { ok: false, error: "task-budget-not-found" };
      if (dup) {
        return {
          ok: true,
          deduped: true,
          cap: row.cap,
          left: row.cap - row.spent,
          authorized: row.authorized === 1,
        };
      }
      const newCap = row.cap + opts.amount;
      // Strictly never changes `authorized` (CreditOnlyChangesCap)
      db.query(
        `UPDATE budgets SET cap = ?2, updated_at = ?3 WHERE task_id = ?1`,
      ).run(opts.taskId, newCap, new Date().toISOString());
      db.query(
        `INSERT INTO budget_events (event_id, task_id, kind, amount, status, created_at) VALUES (?1, ?2, 'topup', ?3, 'applied', ?4)`,
      ).run(opts.eventId, opts.taskId, opts.amount, new Date().toISOString());
      return {
        ok: true,
        deduped: false,
        cap: newCap,
        left: newCap - row.spent,
        authorized: row.authorized === 1,
      };
    });
  } finally {
    db.close();
  }
}

export function grantBudgetAuthority(opts: {
  cwd: string;
  taskId: string;
  eventId: string;
  stateDir?: string | undefined;
}) {
  if (!opts.eventId.trim())
    return { ok: false, error: "empty-grant-id-forbidden" };
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const dup = db
        .query(`SELECT event_id FROM budget_events WHERE event_id = ?1`)
        .get(opts.eventId);
      const row = db
        .query(`SELECT cap, spent, authorized FROM budgets WHERE task_id = ?1`)
        .get(opts.taskId) as {
        cap: number;
        spent: number;
        authorized: number;
      } | null;
      if (!row) return { ok: false, error: "task-budget-not-found" };
      if (dup) {
        return {
          ok: true,
          deduped: true,
          cap: row.cap,
          left: row.cap - row.spent,
          authorized: row.authorized === 1,
        };
      }
      // Strictly never increases `cap`
      db.query(
        `UPDATE budgets SET authorized = 1, updated_at = ?2 WHERE task_id = ?1`,
      ).run(opts.taskId, new Date().toISOString());
      db.query(
        `INSERT INTO budget_events (event_id, task_id, kind, amount, status, created_at) VALUES (?1, ?2, 'grant', 0, 'applied', ?3)`,
      ).run(opts.eventId, opts.taskId, new Date().toISOString());
      return {
        ok: true,
        deduped: false,
        cap: row.cap,
        left: row.cap - row.spent,
        authorized: true,
      };
    });
  } finally {
    db.close();
  }
}

export function reserveBudget(opts: {
  cwd: string;
  taskId: string;
  cause: string;
  opId: string;
  cost?: number | undefined;
  stateDir?: string | undefined;
}) {
  const cost = opts.cost ?? 1;
  if (!opts.cause.trim() || !opts.opId.trim() || cost <= 0) {
    return { ok: false, error: "invalid-reserve-args" };
  }
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const existingCause = db
        .query(
          `SELECT op_id, status FROM budget_causes WHERE task_id = ?1 AND cause = ?2`,
        )
        .get(opts.taskId, opts.cause) as {
        op_id: string;
        status: string;
      } | null;
      if (existingCause) {
        return {
          ok: true,
          deduped: true,
          reserved: false,
          existingOpId: existingCause.op_id,
          status: existingCause.status,
        };
      }
      const row = db
        .query(`SELECT cap, spent, authorized FROM budgets WHERE task_id = ?1`)
        .get(opts.taskId) as {
        cap: number;
        spent: number;
        authorized: number;
      } | null;
      if (!row) return { ok: false, error: "unknown-budget-balance" };
      if (row.authorized !== 1) return { ok: false, error: "not-authorized" };
      const left = row.cap - row.spent;
      if (left < cost) {
        return {
          ok: false,
          error: "budget-exhausted",
          cap: row.cap,
          spent: row.spent,
          left,
        };
      }

      const newSpent = row.spent + cost;
      db.query(
        `UPDATE budgets SET spent = ?2, updated_at = ?3 WHERE task_id = ?1`,
      ).run(opts.taskId, newSpent, new Date().toISOString());
      db.query(
        `INSERT INTO budget_causes (task_id, cause, op_id, status) VALUES (?1, ?2, ?3, 'reserved')`,
      ).run(opts.taskId, opts.cause, opts.opId);
      db.query(
        `INSERT INTO budget_events (event_id, task_id, kind, cause, op_id, amount, status, created_at)
         VALUES (?1, ?2, 'reserve', ?3, ?4, ?5, 'reserved', ?6)`,
      ).run(
        `res:${opts.taskId}:${opts.opId}`,
        opts.taskId,
        opts.cause,
        opts.opId,
        cost,
        new Date().toISOString(),
      );

      return {
        ok: true,
        deduped: false,
        reserved: true,
        opId: opts.opId,
        cap: row.cap,
        spent: newSpent,
        left: row.cap - newSpent,
      };
    });
  } finally {
    db.close();
  }
}

export function settleBudget(opts: {
  cwd: string;
  taskId: string;
  cause: string;
  status: "closed" | "paused";
  stateDir?: string | undefined;
}) {
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const existing = db
        .query(
          `SELECT op_id FROM budget_causes WHERE task_id = ?1 AND cause = ?2`,
        )
        .get(opts.taskId, opts.cause) as { op_id: string } | null;
      if (!existing) return { ok: false, error: "cause-not-found" };
      db.query(
        `UPDATE budget_causes SET status = ?3 WHERE task_id = ?1 AND cause = ?2`,
      ).run(opts.taskId, opts.cause, opts.status);
      return {
        ok: true,
        taskId: opts.taskId,
        cause: opts.cause,
        opId: existing.op_id,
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
  stateDir?: string | undefined;
}) {
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    const row = db
      .query(`SELECT cap, spent, authorized FROM budgets WHERE task_id = ?1`)
      .get(opts.taskId) as {
      cap: number;
      spent: number;
      authorized: number;
    } | null;
    if (!row) return { ok: false, error: "unknown-budget-balance" };
    return {
      ok: true,
      taskId: opts.taskId,
      cap: row.cap,
      spent: row.spent,
      left: row.cap - row.spent,
      authorized: row.authorized === 1,
    };
  } finally {
    db.close();
  }
}
