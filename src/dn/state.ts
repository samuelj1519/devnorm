import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { git, gitOrThrow, resolveGitRepoRoot } from "../shared/git.ts";
import { sha256Bytes } from "../shared/hash.ts";

interface Registration {
  projectId: string;
  dir: string;
  uuid: string;
}
function registration(cwd: string): Registration | null {
  if (!process.env.GIT_DIR) {
    let dir = realpathSync(cwd);
    while (!existsSync(path.join(dir, ".git"))) {
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
  if (!resolveGitRepoRoot(cwd)) throw new Error("ledger-repo-unreadable");
  const r = git(["config", "--local", "--get", "devnorm.ledger"], { cwd });
  if (r.code === 1) return null;
  if (r.code !== 0) throw new Error("ledger-registration-unreadable");
  const value = JSON.parse(r.stdout);
  if (!value?.projectId || !value.uuid || !path.isAbsolute(value.dir))
    throw new Error("invalid-ledger-registration");
  return value;
}
export function registeredProject(cwd: string) {
  return registration(cwd)?.projectId ?? null;
}

export function resolveStateDir(repoDir: string, explicitDir?: string): string {
  const requested = explicitDir || process.env.DEVNORM_STATE_DIR;
  const reg = registration(repoDir);
  if (reg) {
    if (
      !existsSync(reg.dir) ||
      realpathSync(reg.dir) !== reg.dir ||
      (requested &&
        (!existsSync(requested) || realpathSync(requested) !== reg.dir))
    )
      throw new Error(
        "registered-state-directory-changed: restore original ledger",
      );
    const file = path.join(reg.dir, "state.sqlite");
    if (!existsSync(file) || realpathSync(file) !== file)
      throw new Error("registered-ledger-missing: restore original ledger");
    const db = new Database(file, { readonly: true });
    try {
      if (
        !db
          .query("SELECT 1 FROM project_identity WHERE project_id=? AND uuid=?")
          .get(reg.projectId, reg.uuid)
      )
        throw new Error("ledger-project-mismatch");
    } finally {
      db.close();
    }
    return reg.dir;
  }
  if (requested) return path.resolve(requested);
  const normalized =
    resolveGitRepoRoot(repoDir) ??
    (existsSync(repoDir) ? realpathSync(repoDir) : path.resolve(repoDir));
  return path.join(
    tmpdir(),
    "devnorm-state",
    sha256Bytes(normalized).slice(0, 12),
  );
}

export function registerLedger(
  cwd: string,
  projectId: string,
  requested?: string,
) {
  const root = resolveGitRepoRoot(cwd);
  if (!root || !projectId.trim())
    throw new Error("project-id-and-repo-required");
  const prev = registration(root);
  if (prev && prev.projectId !== projectId)
    throw new Error("ledger-project-mismatch");
  const dir = path.resolve(
    requested ||
      process.env.DEVNORM_STATE_DIR ||
      prev?.dir ||
      path.join(
        homedir(),
        ".local/state/devnorm",
        sha256Bytes(projectId).slice(0, 24),
      ),
  );
  const old = resolveStateDir(root);
  if (
    !prev &&
    existsSync(path.join(old, "state.sqlite")) &&
    path.resolve(old) !== dir &&
    (!existsSync(dir) || realpathSync(old) !== realpathSync(dir))
  )
    throw new Error(
      "existing-ledger: register the original --state-dir before moving it",
    );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const absolute = realpathSync(dir);
  if (absolute === root || absolute.startsWith(root + path.sep))
    throw new Error("state-dir-must-be-external");
  const db = openStateDb(root, absolute);
  try {
    const reg = withImmediateTx(db, () => {
      db.query(
        "INSERT OR IGNORE INTO project_identity(singleton,project_id,uuid) VALUES(1,?,?)",
      ).run(projectId, randomUUID());
      const row = db
        .query("SELECT project_id,uuid FROM project_identity")
        .get() as { project_id: string; uuid: string };
      if (row.project_id !== projectId)
        throw new Error("ledger-project-mismatch");
      return { projectId, uuid: row.uuid, dir: absolute };
    });
    gitOrThrow(["config", "--local", "devnorm.ledger", JSON.stringify(reg)], {
      cwd: root,
    });
    return { projectId, dir: absolute };
  } finally {
    db.close();
  }
}

export const CURRENT_SCHEMA_VERSION = 7;
function backup(dbPath: string, version: number) {
  const dest = dbPath + ".v" + version + ".bak";
  const temp = dest + "." + randomUUID();
  try {
    // VACUUM needs a separate reader while the migrating writer holds BEGIN IMMEDIATE.
    const source = new Database(dbPath, { readonly: true });
    try {
      source.exec("VACUUM INTO '" + temp.replaceAll("'", "''") + "'");
    } finally {
      source.close();
    }
    const check = new Database(temp, { readonly: true });
    try {
      if (
        (
          check.query("PRAGMA integrity_check").get() as {
            integrity_check: string;
          }
        ).integrity_check !== "ok"
      )
        throw new Error("ledger-backup-invalid");
    } finally {
      check.close();
    }
    linkSync(temp, existsSync(dest) ? dest + "." + randomUUID() : dest);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}
function migrateBudget(db: Database) {
  const oldTable = db.query(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
  );
  if (oldTable.get("budgets"))
    db.exec(`
      INSERT INTO budget_balances SELECT task_id, cap, spent, authorized, updated_at FROM budgets;
      DROP TABLE budgets;
    `);
  if (oldTable.get("budget_causes"))
    db.exec(`
      INSERT INTO budget_reservations(task_id, cause, op_id, status)
        SELECT task_id, cause, op_id, status FROM budget_causes;
      DROP TABLE budget_causes;
    `);
  for (const table of ["budget_events", "budget_grants"]) {
    if (
      !db
        .query("SELECT 1 FROM pragma_table_info(?) WHERE name='target'")
        .get(table)
    )
      db.exec(
        `ALTER TABLE ${table} ADD COLUMN target TEXT NOT NULL DEFAULT ''`,
      );
  }
  // v1.4.0 ignores user_version. Its old names must stay occupied and read-only,
  // even for connections that were opened before migration.
  db.exec(`
    CREATE VIEW IF NOT EXISTS budgets AS SELECT * FROM budget_balances;
    CREATE VIEW IF NOT EXISTS budget_causes AS
      SELECT task_id, cause, op_id, status FROM budget_reservations WHERE target='';
  `);
}

export function openStateDb(
  repoDir: string,
  explicitDir?: string | undefined,
): Database {
  const dir = resolveStateDir(repoDir, explicitDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(dir, "state.sqlite");
  const db = new Database(dbPath, { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const verRow = db.query("PRAGMA user_version;").get() as {
      user_version: number;
    } | null;
    if (verRow?.user_version === CURRENT_SCHEMA_VERSION) {
      return db;
    }
    const version = verRow?.user_version ?? 0;
    if (version > CURRENT_SCHEMA_VERSION)
      throw new Error("unsupported-newer-ledger");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    withImmediateTx(db, () => {
      const current = (
        db.query("PRAGMA user_version").get() as { user_version: number }
      ).user_version;
      if (current === CURRENT_SCHEMA_VERSION) return;
      if (current !== version) throw new Error("ledger-version-changed");
      if (version > 0 || db.query("SELECT 1 FROM sqlite_schema LIMIT 1").get())
        backup(dbPath, version);
      db.exec(`
    CREATE TABLE IF NOT EXISTS project_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),project_id TEXT NOT NULL,uuid TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_scopes(task_id TEXT NOT NULL,worktree TEXT NOT NULL,source_ref TEXT NOT NULL, PRIMARY KEY(task_id,worktree,source_ref));
    CREATE TABLE IF NOT EXISTS task_targets(task_id TEXT NOT NULL, target_ref TEXT NOT NULL, endpoint TEXT NOT NULL, base_sha TEXT, receipt TEXT, PRIMARY KEY(task_id,target_ref,endpoint));
    CREATE TABLE IF NOT EXISTS review_links(review_id TEXT NOT NULL, predecessor TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(review_id,predecessor));
    CREATE TABLE IF NOT EXISTS contributor_clearance(task_id TEXT, candidate_id TEXT, contributor TEXT, reviewer TEXT, evidence TEXT NOT NULL, PRIMARY KEY(task_id,candidate_id,contributor));
    CREATE TABLE IF NOT EXISTS candidate_lineage(candidate_id TEXT NOT NULL, predecessor TEXT NOT NULL, PRIMARY KEY(candidate_id,predecessor));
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

    CREATE TABLE IF NOT EXISTS review_meta (
      review_id TEXT PRIMARY KEY,
      candidate_head_sha TEXT NOT NULL,
      base_explicit INTEGER NOT NULL CHECK (base_explicit IN (0, 1)),
      task_id TEXT
    );

    CREATE TABLE IF NOT EXISTS review_disqualifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id TEXT NOT NULL,
      reviewer_session TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      candidate_tree TEXT NOT NULL,
      candidate_head_sha TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      task_id TEXT,
      changed_paths_json TEXT NOT NULL,
      patch_ids_json TEXT NOT NULL DEFAULT '[]',
      file_blobs_json TEXT NOT NULL DEFAULT '{}',
      added_lines_json TEXT NOT NULL DEFAULT '{}',
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_review_disq_reviewer
      ON review_disqualifications (reviewer_session);

    CREATE TABLE IF NOT EXISTS task_routes (
      task_id TEXT PRIMARY KEY,
      tier TEXT NOT NULL CHECK (tier IN ('direct', 'formal')),
      prior_review_required INTEGER NOT NULL CHECK (prior_review_required IN (0, 1)),
      review_required INTEGER NOT NULL CHECK (review_required IN (0, 1)),
      summary TEXT,
      route_revision INTEGER NOT NULL DEFAULT 1,
      plan_sha256 TEXT,
      facts_fingerprint TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prior_reviews (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      author_session TEXT,
      reviewer_session TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('PASS', 'FAIL')),
      detail TEXT,
      route_revision INTEGER,
      plan_sha256 TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_prior_reviews_task
      ON prior_reviews (task_id, created_at);

    CREATE TABLE IF NOT EXISTS review_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor_session TEXT NOT NULL,
      verdict TEXT,
      detail TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS budget_balances (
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

    CREATE TABLE IF NOT EXISTS budget_reservations (
      task_id TEXT NOT NULL,
      cause TEXT NOT NULL,
      op_id TEXT NOT NULL,
      status TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (task_id, cause, target)
    );

    CREATE TABLE IF NOT EXISTS budget_grants (
      event_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('once', 'task')),
      cause TEXT,
      consumed_by_op TEXT,
      created_at TEXT NOT NULL,
      consumed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_budget_grants_task_open
      ON budget_grants (task_id, scope, consumed_by_op);

    CREATE TABLE IF NOT EXISTS hook_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hook TEXT NOT NULL,
      command TEXT,
      exit_code INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS health_cycles (
      id TEXT PRIMARY KEY,
      owner TEXT,
      status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
      created_at TEXT NOT NULL,
      closed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS health_findings (
      id TEXT PRIMARY KEY,
      cycle_id TEXT NOT NULL,
      issue_class TEXT NOT NULL,
      summary TEXT NOT NULL,
      is_blocker INTEGER NOT NULL CHECK (is_blocker IN (0, 1)),
      resolved INTEGER NOT NULL CHECK (resolved IN (0, 1)),
      resolve_evidence TEXT,
      owner TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_health_findings_cycle
      ON health_findings (cycle_id);

    CREATE INDEX IF NOT EXISTS idx_health_findings_class
      ON health_findings (issue_class);

    CREATE TABLE IF NOT EXISTS health_preventions (
      issue_class TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('auto-ticket', 'non-automatable')),
      ref TEXT NOT NULL,
      manual_step TEXT,
      cycle_id TEXT,
      updated_at TEXT NOT NULL
    );
  `);
      migrateBudget(db);
      const candidateCols = new Set(
        (
          db.query(`PRAGMA table_info(candidates)`).all() as Array<{
            name: string;
          }>
        ).map((c) => c.name),
      );
      if (!candidateCols.has("task_id")) {
        db.exec(`ALTER TABLE candidates ADD COLUMN task_id TEXT;`);
      }
      const reviewMetaCols = new Set(
        (
          db.query(`PRAGMA table_info(review_meta)`).all() as Array<{
            name: string;
          }>
        ).map((c) => c.name),
      );
      if (!reviewMetaCols.has("task_id")) {
        db.exec(`ALTER TABLE review_meta ADD COLUMN task_id TEXT;`);
      }
      const disqCols = new Set(
        (
          db
            .query(`PRAGMA table_info(review_disqualifications)`)
            .all() as Array<{
            name: string;
          }>
        ).map((c) => c.name),
      );
      if (!disqCols.has("patch_ids_json")) {
        db.exec(
          `ALTER TABLE review_disqualifications ADD COLUMN patch_ids_json TEXT NOT NULL DEFAULT '[]';`,
        );
      }
      if (!disqCols.has("file_blobs_json")) {
        db.exec(
          `ALTER TABLE review_disqualifications ADD COLUMN file_blobs_json TEXT NOT NULL DEFAULT '{}';`,
        );
      }
      if (!disqCols.has("added_lines_json")) {
        db.exec(
          `ALTER TABLE review_disqualifications ADD COLUMN added_lines_json TEXT NOT NULL DEFAULT '{}';`,
        );
      }
      const taskRouteCols = new Set(
        (
          db.query(`PRAGMA table_info(task_routes)`).all() as Array<{
            name: string;
          }>
        ).map((c) => c.name),
      );
      if (!taskRouteCols.has("route_revision")) {
        db.exec(
          `ALTER TABLE task_routes ADD COLUMN route_revision INTEGER NOT NULL DEFAULT 1;`,
        );
      }
      if (!taskRouteCols.has("plan_sha256")) {
        db.exec(`ALTER TABLE task_routes ADD COLUMN plan_sha256 TEXT;`);
      }
      if (!taskRouteCols.has("facts_fingerprint")) {
        db.exec(`ALTER TABLE task_routes ADD COLUMN facts_fingerprint TEXT;`);
      }
      const priorReviewCols = new Set(
        (
          db.query(`PRAGMA table_info(prior_reviews)`).all() as Array<{
            name: string;
          }>
        ).map((c) => c.name),
      );
      if (!priorReviewCols.has("route_revision")) {
        db.exec(`ALTER TABLE prior_reviews ADD COLUMN route_revision INTEGER;`);
      }
      if (!priorReviewCols.has("plan_sha256")) {
        db.exec(`ALTER TABLE prior_reviews ADD COLUMN plan_sha256 TEXT;`);
      }
      if (!taskRouteCols.has("plan_source"))
        db.exec("ALTER TABLE task_routes ADD COLUMN plan_source TEXT");
      if (!reviewMetaCols.has("route_revision"))
        db.exec("ALTER TABLE review_meta ADD COLUMN route_revision INTEGER");
      db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
    });
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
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
