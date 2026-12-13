import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkBudget,
  grantBudgetAuthority,
  initBudget,
  reserveBudget,
  settleBudget,
} from "../src/dn/budget.ts";
import { CURRENT_SCHEMA_VERSION, openStateDb } from "../src/dn/state.ts";
import { bundleDnCli } from "../src/kit/build.ts";

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "dn-budget-"));
  return {
    cwd,
    dbPath: join(cwd, "state.sqlite"),
    task: { cwd, stateDir: cwd, taskId: "T" },
    [Symbol.dispose]: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

test("migration preserves the original operation, backs up v0 and v6, and stops pre-opened writers", () => {
  for (const version of [0, 6]) {
    using f = fixture();
    const old = new Database(f.dbPath);
    try {
      old.exec(`
        PRAGMA user_version=${version};
        CREATE TABLE budgets(task_id TEXT PRIMARY KEY,cap INTEGER,spent INTEGER,authorized INTEGER,updated_at TEXT);
        INSERT INTO budgets VALUES ('T',5,1,1,'old');
        CREATE TABLE budget_causes(task_id TEXT,cause TEXT,op_id TEXT,status TEXT,PRIMARY KEY(task_id,cause));
        INSERT INTO budget_causes VALUES ('T','　build ','original','paused');
        CREATE TABLE budget_events(event_id TEXT PRIMARY KEY,task_id TEXT,kind TEXT,cause TEXT,op_id TEXT,amount INTEGER,status TEXT,created_at TEXT);
        INSERT INTO budget_events VALUES ('res:T:original','T','reserve','　build ','original',1,'reserved','old');
      `);
      if (version === 6)
        old.exec(`
          INSERT INTO budgets VALUES ('B',3,0,0,'old');
          CREATE TABLE budget_grants(event_id TEXT PRIMARY KEY,task_id TEXT,scope TEXT,cause TEXT,consumed_by_op TEXT,created_at TEXT,consumed_at TEXT);
          INSERT INTO budget_grants VALUES('legacy','B','once','build',NULL,'old',NULL);
          INSERT INTO budget_events VALUES('legacy','B','grant','build',NULL,0,'applied','old');
        `);
      const settle = old.query(
        "UPDATE budget_causes SET status='closed' WHERE task_id='T' AND cause=?",
      );
      const spend = old.query(
        "UPDATE budgets SET spent=spent+1 WHERE task_id='T'",
      );
      const action = { ...f.task, cause: "build", opId: "replacement" };
      expect(reserveBudget({ ...action, target: "macos" })).toMatchObject({
        error: "budget-target-mode-conflict",
      });
      expect(old.query("PRAGMA user_version").get()).toEqual({
        user_version: CURRENT_SCHEMA_VERSION,
      });
      const backup = new Database(f.dbPath + ".v" + version + ".bak", {
        readonly: true,
      });
      try {
        expect(backup.query("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
        expect(backup.query("PRAGMA user_version").get()).toEqual({
          user_version: version,
        });
        expect(backup.query("SELECT * FROM budget_causes").get()).toEqual({
          task_id: "T",
          cause: "　build ",
          op_id: "original",
          status: "paused",
        });
      } finally {
        backup.close();
      }
      expect(reserveBudget(action)).toMatchObject({
        existingOpId: "original",
        reserved: false,
        status: "paused",
      });
      expect(
        settleBudget({ ...action, target: "macos", status: "closed" }),
      ).toMatchObject({ error: "budget-target-mode-conflict" });
      expect(() => settle.run("build")).toThrow(/view/);
      expect(() => spend.run()).toThrow(/view/);
      expect(
        old
          .query("SELECT target,op_id FROM budget_events WHERE task_id='T'")
          .all(),
      ).toEqual([{ target: "", op_id: "original" }]);
      if (version === 6) {
        const prior = { ...action, taskId: "B" };
        expect(reserveBudget({ ...prior, target: "linux" })).toMatchObject({
          error: "not-authorized",
        });
        expect(
          grantBudgetAuthority({
            ...prior,
            eventId: "legacy",
            scope: "once",
            target: "linux",
          }),
        ).toMatchObject({ error: "grant-event-id-conflict" });
        expect(reserveBudget(prior)).toMatchObject({
          reserved: true,
          consumedGrantId: "legacy",
        });
      }
      expect(checkBudget(f.task)).toMatchObject({ spent: 1 });
      expect(reserveBudget(action)).toMatchObject({
        reserved: false,
        status: "paused",
      });
      expect(settleBudget({ ...action, status: "closed" })).toMatchObject({
        ok: true,
        opId: "original",
      });
    } finally {
      old.close();
    }
  }
});

test("failed conversion rolls back all DDL and leaves original rows readable", () => {
  using f = fixture();
  const db = new Database(f.dbPath);
  try {
    db.exec(`
      PRAGMA user_version=6;
      CREATE TABLE budgets(task_id TEXT PRIMARY KEY,cap INTEGER,spent INTEGER,authorized INTEGER,updated_at TEXT);
      INSERT INTO budgets VALUES ('T',3,1,1,'old');
      CREATE TABLE budget_causes(task_id TEXT,cause TEXT,op_id TEXT);
      INSERT INTO budget_causes VALUES ('T','compile','unfinished');
    `);
    expect(() => openStateDb(f.cwd, f.cwd)).toThrow(/status/);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 6 });
    expect(db.query("SELECT * FROM budgets").get()).toMatchObject({ spent: 1 });
    expect(db.query("SELECT * FROM budget_causes").get()).toMatchObject({
      op_id: "unfinished",
    });
    expect(
      db
        .query("SELECT name FROM sqlite_schema WHERE name='budget_balances'")
        .get(),
    ).toBeNull();
  } finally {
    db.close();
  }
});

test("authority is local to each target, grants and partial reservations roll back together", () => {
  using f = fixture();
  const work = { ...f.task, cause: "ci", opId: "op" };
  const linux = { ...work, target: "linux" };
  const grant = { ...linux, eventId: "grant", scope: "once" as const };
  expect(initBudget({ ...f.task, authorized: true, cap: 3 })).toMatchObject({
    ok: true,
  });
  for (const target of ["", " linux", "mac/os", "m".repeat(65)]) {
    expect(grantBudgetAuthority({ ...grant, target })).toMatchObject({
      error: "invalid-budget-target",
    });
    expect(reserveBudget({ ...work, target })).toMatchObject({
      error: "invalid-budget-target",
    });
    expect(settleBudget({ ...work, target, status: "closed" })).toMatchObject({
      error: "invalid-budget-target",
    });
  }
  expect(reserveBudget(linux)).toMatchObject({ error: "not-authorized" });
  expect(grantBudgetAuthority(grant)).toMatchObject({
    cap: 3,
    authorized: false,
    pendingOnceGrants: 1,
  });
  expect(grantBudgetAuthority({ ...grant, target: "macos" })).toMatchObject({
    error: "grant-event-id-conflict",
  });
  expect(reserveBudget({ ...work, target: "macos" })).toMatchObject({
    error: "not-authorized",
  });
  expect(reserveBudget({ ...linux, cause: "other" })).toMatchObject({
    error: "not-authorized",
  });
  const db = openStateDb(f.cwd, f.cwd);
  try {
    db.exec(
      "CREATE TRIGGER interrupt BEFORE INSERT ON budget_events BEGIN SELECT RAISE(ABORT,'interrupted'); END;",
    );
    expect(() => reserveBudget(linux)).toThrow(/interrupted/);
    expect(checkBudget(linux)).toMatchObject({
      spent: 0,
      pendingOnceGrants: 1,
    });
    db.exec("DROP TRIGGER interrupt");
    expect(reserveBudget(linux)).toMatchObject({
      reserved: true,
      consumedGrantId: "grant",
    });
    expect(reserveBudget(work)).toMatchObject({
      error: "budget-target-mode-conflict",
    });
    expect(
      reserveBudget({ ...linux, cause: "other", opId: "op2" }),
    ).toMatchObject({ error: "not-authorized" });
    expect(grantBudgetAuthority(grant)).toMatchObject({
      deduped: true,
      pendingOnceGrants: 0,
    });
    expect(settleBudget({ ...linux, status: "paused" })).toMatchObject({
      opId: "op",
    });
    expect(reserveBudget({ ...linux, opId: "new" })).toMatchObject({
      reserved: false,
      existingOpId: "op",
      status: "paused",
    });
    expect(
      db.query("SELECT target,consumed_by_op FROM budget_grants").all(),
    ).toEqual([{ target: "linux", consumed_by_op: "op" }]);
  } finally {
    db.close();
  }
});

test("compiled CLI reserves once per target across concurrent processes sharing the last credit", async () => {
  using f = fixture();
  const bin = join(f.cwd, "dn");
  writeFileSync(bin, await bundleDnCli(join(import.meta.dir, "..")));
  for (const cap of [1, 2]) {
    const command = async (sub: string, ...args: string[]) => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-install",
          bin,
          "budget",
          sub,
          "--task",
          "T" + cap,
          "--state-dir",
          f.cwd,
          ...args,
        ],
        {
          cwd: f.cwd,
          env: { ...process.env, HOME: f.cwd, TMPDIR: f.cwd },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const out = await new Response(child.stdout).text();
      const result = JSON.parse(out);
      expect(await child.exited, await new Response(child.stderr).text()).toBe(
        result.ok ? 0 : 1,
      );
      return result;
    };
    expect(await command("init", "--cap", String(cap))).toMatchObject({
      ok: true,
    });
    const targets = ["macos", "linux"];
    for (const target of targets)
      expect(
        await command(
          "grant",
          "--id",
          "G" + cap + target,
          "--target",
          target,
          "--cause",
          "compile",
        ),
      ).toMatchObject({ cap, pendingOnceGrants: 1 });
    const reserve = (target: string, op: string) =>
      command("reserve", "--target", target, "--op", op, "--cause", "compile");
    const all = await Promise.all(
      targets.flatMap((target) =>
        [0, 1, 2].map((i) => reserve(target, target + i)),
      ),
    );
    const winners = all.filter((r) => r.reserved);
    expect(winners.length).toBe(cap);
    expect(new Set(winners.map((r) => r.target)).size).toBe(cap);
    expect(all.filter((r) => r.error === "budget-exhausted").length).toBe(
      3 * (2 - cap),
    );
    for (const winner of winners)
      expect(
        all.filter(
          (r) => r.existingOpId === winner.opId && r.reserved === false,
        ).length,
      ).toBe(2);
    expect(await command("check")).toMatchObject({
      spent: cap,
      left: 0,
      authorized: false,
    });
    if (cap === 1) {
      const pending = targets.find((target) => target !== winners[0].target)!;
      expect(await command("check", "--target", pending)).toMatchObject({
        pendingOnceGrants: 1,
        authorized: false,
      });
      expect(
        await command("topup", "--id", "top", "--amount", "1"),
      ).toMatchObject({ authorized: false });
      expect(await reserve("windows", "unexpected")).toMatchObject({
        error: "not-authorized",
      });
      expect(await reserve(pending, winners[0].opId)).toMatchObject({
        error: "budget-op-id-conflict",
      });
      expect(await reserve(pending, "retry")).toMatchObject({
        reserved: true,
        left: 0,
      });
    }
    const handoff = Bun.spawnSync(
      [
        process.execPath,
        bin,
        "handoff",
        "--format",
        "json",
        "--task",
        "T" + cap,
        "--state-dir",
        f.cwd,
      ],
      { cwd: f.cwd },
    );
    const snapshot = JSON.parse(handoff.stdout.toString());
    expect(
      snapshot.stateStore.openOps
        .map((o: { target: string }) => o.target)
        .sort(),
    ).toEqual(["linux", "macos"]);
    expect(snapshot.resume.action).toBe("query_operation");
    const close = ["--cause", "compile", "--status", "closed"];
    expect(await command("settle", ...close)).toMatchObject({
      error: "budget-target-mode-conflict",
    });
    expect(
      await command("settle", ...close, "--target", "windows"),
    ).toMatchObject({ error: "cause-not-found" });
    expect(
      await command("settle", ...close, "--target", "macos"),
    ).toMatchObject({ target: "macos", status: "closed" });
    expect(await reserve("linux", "ignored")).toMatchObject({
      reserved: false,
      status: "reserved",
    });
    expect(await reserve("macos", "ignored")).toMatchObject({
      reserved: false,
      status: "closed",
    });
    expect(
      await command(
        "grant",
        "--id",
        "task" + cap,
        "--scope",
        "task",
        "--target",
        "macos",
      ),
    ).toMatchObject({ cap: 2, authorized: true });
    expect(await command("check", "--target", "linux")).toMatchObject({
      authorized: false,
    });
    expect(await command("check", "--target", "macos")).toMatchObject({
      authorized: true,
    });
    expect(await command("check")).toMatchObject({
      authorized: false,
      spent: 2,
    });
  }
}, 20000);
