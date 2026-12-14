import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateDelivery } from "../src/dn/delivery.ts";
import { openStateDb } from "../src/dn/state.ts";
import { gitOrThrow } from "../src/shared/git.ts";

test("a v7 delivery snapshot preserves the exact verdict without opening a writer", () => {
  const cwd = mkdtempSync(join(tmpdir(), "dn-v7-"));
  const stateDir = join(cwd, "state");
  gitOrThrow(["init", "-qb", "main"], { cwd });
  const db = openStateDb(cwd, stateDir);
  try {
    db.exec(`
      DROP TABLE repair_attempts;
      PRAGMA user_version=7;
      INSERT INTO task_routes(task_id,tier,prior_review_required,review_required,updated_at)
      VALUES('T','formal',0,1,'now');
      INSERT INTO candidates VALUES('C','head','tree','tree','author','now','T');
      INSERT INTO reviews VALUES('R','C','head','tree','author','peer','signed','PASS',NULL,NULL,'now');
      INSERT INTO review_meta VALUES('R','head',1,'T',1);
    `);
    const read = () => {
      const before = db.query("PRAGMA data_version").get();
      const result = evaluateDelivery({
        cwd,
        stateDir,
        candidateHeadSha: "head",
        candidateTree: "tree",
        baseSha: "head",
        requiredTasks: ["T"],
        requireReview: true,
      });
      expect(db.query("PRAGMA user_version").get()).toEqual({
        user_version: 7,
      });
      expect(db.query("PRAGMA data_version").get()).toEqual(before);
      return result;
    };
    expect(read().missing).toContain(
      "task-reattachment-required:T pin --task or register the original plan",
    );
    db.exec(
      "INSERT INTO task_scopes VALUES('T','repo','refs/heads/main'); INSERT INTO task_targets VALUES('T','refs/heads/main','local','head',NULL)",
    );
    expect(read()).toMatchObject({ verdict: "pass", approvals: ["R"] });
    db.exec("UPDATE reviews SET verdict='PENDING'");
    expect(read().missing).toContain("review-pending-for-candidate:R");
    db.exec("UPDATE reviews SET verdict='FAIL'");
    expect(read()).toMatchObject({
      verdict: "fail",
      failures: ["candidate-has-failed-review:R"],
    });
    db.exec("DROP TABLE review_meta");
    expect(read().verdict).not.toBe("pass");
  } finally {
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("failed copy preserves legacy balances, version and reservations", () => {
  const state = mkdtempSync(join(tmpdir(), "dn-rollback-"));
  const db = new Database(join(state, "state.sqlite"));
  try {
    db.exec(`
      PRAGMA user_version=6;
      CREATE TABLE budgets(task_id,cap,spent,authorized,updated_at);
      INSERT INTO budgets VALUES ('old',1,0,1,'now'), ('old',2,0,1,'later');
      CREATE TABLE budget_causes(task_id,cause,op_id,status);
      INSERT INTO budget_causes VALUES ('old','build','original','paused');
    `);
    expect(() => openStateDb(state, state).close()).toThrow(/UNIQUE/);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 6 });
    expect(db.query("SELECT cap FROM budgets ORDER BY cap").all()).toEqual([
      { cap: 1 },
      { cap: 2 },
    ]);
    expect(db.query("SELECT op_id FROM budget_causes").get()).toEqual({
      op_id: "original",
    });
  } finally {
    db.close();
    rmSync(state, { recursive: true, force: true });
  }
});
