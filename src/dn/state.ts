import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sha256Bytes } from "../shared/hash.ts";

/**
 * Default state directory sits OUTSIDE the repository worktree and `.git/`
 * so coding agents operating inside the repo cannot tamper with harness state.
 */
export function resolveStateDir(
  repoDir: string,
  explicitDir?: string | undefined,
): string {
  const envDir = process.env.DEVNORM_STATE_DIR;
  if (explicitDir) return path.resolve(explicitDir);
  if (envDir) return path.resolve(envDir);
  const repoKey = sha256Bytes(path.resolve(repoDir)).slice(0, 12);
  return path.join(tmpdir(), "devnorm-state", repoKey);
}

export function openStateDb(
  repoDir: string,
  explicitDir?: string | undefined,
): Database {
  const dir = resolveStateDir(repoDir, explicitDir);
  mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, "state.sqlite");
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS candidates (
      id TEXT PRIMARY KEY,
      head_sha TEXT NOT NULL,
      head_tree TEXT NOT NULL,
      staged_tree TEXT NOT NULL,
      author_session TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      candidate_id TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      candidate_tree TEXT NOT NULL,
      author_session TEXT NOT NULL,
      reviewer_session TEXT NOT NULL,
      status TEXT NOT NULL,
      verdict TEXT,
      gaps_json TEXT,
      disqualified_reason TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS budgets (
      task_id TEXT PRIMARY KEY,
      cap INTEGER NOT NULL,
      spent INTEGER NOT NULL,
      authorized INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS budget_events (
      event_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      cause TEXT,
      op_id TEXT,
      amount INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS budget_causes (
      task_id TEXT NOT NULL,
      cause TEXT NOT NULL,
      op_id TEXT NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY (task_id, cause)
    );

    CREATE TABLE IF NOT EXISTS hook_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hook TEXT NOT NULL,
      command TEXT,
      exit_code INTEGER,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

export function withImmediateTx<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = fn();
    db.exec("COMMIT");
    return res;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
