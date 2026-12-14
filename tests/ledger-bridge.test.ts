import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { checkBudget, initBudget, reserveBudget } from "../src/dn/budget.ts";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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

test("an unscoped v7 ticket can be retired once with evidence, never promoted by inference", () => {
  const cwd = mkdtempSync(join(tmpdir(), "dn-exit-"));
  try {
    const run = (...args: string[]) => {
      const p = Bun.spawnSync(
        [
          process.execPath,
          "--no-install",
          join(import.meta.dir, "../src/dn/cli.ts"),
          "health",
          ...args,
        ],
        { cwd, env: { ...process.env, DEVNORM_STATE_DIR: cwd } },
      );
      return JSON.parse(p.stdout.toString());
    };
    const db = new Database(join(cwd, "state.sqlite"));
    db.exec(`
   PRAGMA user_version=7;
   CREATE TABLE health_preventions(issue_class TEXT PRIMARY KEY,kind,ref,manual_step,cycle_id,updated_at);
   INSERT INTO health_preventions VALUES ('once','auto-ticket','T',NULL,NULL,'old');
  `);
    db.close();
    expect(run("open", "--cycle", "B").ok).toBe(true);
    const update = [
      "prevent",
      "--cycle",
      "B",
      "--class",
      "once",
      "--kind",
      "auto-ticket",
      "--ref",
      "T",
      "--owner",
      "team",
      "--review-at",
      "2027-01-01",
      "--expect-revision",
      "1",
    ];
    const proof = {
      class: "once",
      target: "",
      measure: "",
      revision: 2,
      approval: "ADR2",
      replacement: "api/constraint",
      recovery: "ADR1",
    };
    expect(
      run(...update, "--state", "active", "--proof", JSON.stringify(proof)).ok,
    ).toBe(false);
    expect(run(...update, "--state", "retired").ok).toBe(false);
    const retire = [
      ...update,
      "--state",
      "retired",
      "--proof",
      JSON.stringify(proof),
    ];
    expect(run(...retire)).toMatchObject({
      ok: true,
      state: "retired",
      revision: 2,
    });
    expect(run(...retire)).toMatchObject({
      ok: true,
      reused: true,
      revision: 2,
    });
    expect(run("status").pending).toEqual([]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("budget inspection never creates a ledger or upgrades a reader to a writer", () => {
  const cwd = mkdtempSync(join(tmpdir(), "dn-balance-"));
  const task = { cwd, taskId: "B", stateDir: join(cwd, "state") };
  try {
    expect(checkBudget(task)).toMatchObject({
      error: "unknown-budget-balance",
    });
    expect(existsSync(task.stateDir)).toBe(false);
    initBudget({ ...task, cap: 8, authorized: true });
    reserveBudget({ ...task, cause: "batch", opId: "op-1" });
    const path = join(task.stateDir, "state.sqlite");
    const db = new Database(path);
    try {
      for (const version of [8, 7, 9]) {
        db.exec("PRAGMA user_version=" + version);
        const before = db.query("PRAGMA data_version").get();
        expect(checkBudget(task)).toMatchObject(
          version === 9
            ? { ok: false }
            : { ok: true, cap: 8, spent: 1, left: 7, authorized: true },
        );
        expect(db.query("PRAGMA user_version").get()).toEqual({
          user_version: version,
        });
        expect(db.query("PRAGMA data_version").get()).toEqual(before);
      }
      expect(existsSync(path + ".v7.bak")).toBe(false);
    } finally {
      db.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
