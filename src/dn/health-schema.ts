import type { Database } from "bun:sqlite";

// Runs inside the ledger migration transaction. Keep the old names occupied
// by read-only views even for statements prepared before the version change.
export function migrateHealth(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS health_periods (
      id TEXT PRIMARY KEY, owner TEXT,
      status TEXT NOT NULL CHECK(status IN ('open','closed')),
      created_at TEXT NOT NULL, closed_at TEXT, close_snapshot TEXT
    );
    CREATE TABLE IF NOT EXISTS health_events (
      id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, issue_class TEXT NOT NULL,
      summary TEXT NOT NULL, is_blocker INTEGER NOT NULL CHECK(is_blocker IN (0,1)),
      resolved INTEGER NOT NULL DEFAULT 0 CHECK(resolved IN (0,1)),
      resolve_evidence TEXT, owner TEXT, created_at TEXT NOT NULL, resolved_at TEXT,
      event_id TEXT NOT NULL UNIQUE, target TEXT NOT NULL DEFAULT '',
      affected_version TEXT, task_id TEXT, sample TEXT,
      coverage TEXT NOT NULL DEFAULT 'unknown'
        CHECK(coverage IN ('before','outside','applicable','unknown'))
    );
    CREATE INDEX IF NOT EXISTS health_event_cycle ON health_events(cycle_id);
    CREATE INDEX IF NOT EXISTS health_event_class ON health_events(issue_class,target);
    CREATE INDEX IF NOT EXISTS health_event_task ON health_events(task_id);
    CREATE TABLE IF NOT EXISTS health_measures (
      issue_class TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('auto-ticket','non-automatable')),
      ref TEXT NOT NULL, manual_step TEXT, cycle_id TEXT, updated_at TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '', measure_id TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
      state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN
        ('planned','implemented','verified','active','manual','recheck','retired')),
      owner TEXT, review_at TEXT, task_id TEXT, proof TEXT,
      counterexamples TEXT NOT NULL DEFAULT '[]',
      CHECK(target='' OR (measure_id<>'' AND owner IS NOT NULL AND review_at IS NOT NULL)),
      PRIMARY KEY(issue_class,target,measure_id,revision)
    );
    CREATE INDEX IF NOT EXISTS health_measure_task ON health_measures(task_id);
    CREATE VIEW IF NOT EXISTS health_current AS
      SELECT m.* FROM health_measures m WHERE NOT EXISTS (
        SELECT 1 FROM health_measures n
        WHERE (n.issue_class,n.target,n.measure_id)=(m.issue_class,m.target,m.measure_id)
        AND n.revision>m.revision
      );
  `);
  for (const [oldName, newName, fields] of [
    ["health_cycles", "health_periods", "id,owner,status,created_at,closed_at"],
    [
      "health_findings",
      "health_events",
      "id,cycle_id,issue_class,summary,is_blocker,resolved,resolve_evidence,owner,created_at,resolved_at",
    ],
    [
      "health_preventions",
      "health_measures",
      "issue_class,kind,ref,manual_step,cycle_id,updated_at",
    ],
  ] as const) {
    if (
      db
        .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
        .get(oldName)
    ) {
      const event = newName === "health_events";
      // A multi-statement exec can mask a constraint failure before DROP.
      db.query(
        `INSERT INTO ${newName}(${fields}${event ? ",event_id" : ""})
        SELECT ${fields}${event ? ",id" : ""} FROM ${oldName}`,
      ).run();
      db.exec(`DROP TABLE ${oldName}`);
    }
    const source =
      newName === "health_measures"
        ? "health_current WHERE state<>'retired'"
        : newName;
    db.exec(
      `CREATE VIEW IF NOT EXISTS ${oldName} AS SELECT ${fields} FROM ${source}`,
    );
  }
}
