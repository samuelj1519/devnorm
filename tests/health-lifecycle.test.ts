import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getHealthStatus,
  healthTaskSummary,
  openHealthCycle,
  closeHealthCycle,
} from "../src/dn/health.ts";
import { openStateDb } from "../src/dn/state.ts";

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "dn-health-"));
  return {
    cwd,
    stateDir: cwd,
    dbPath: join(cwd, "state.sqlite"),
    [Symbol.dispose]: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

function legacy(file: string) {
  const db = new Database(file);
  db.exec(`
    PRAGMA user_version=7;
    CREATE TABLE health_cycles(id TEXT PRIMARY KEY,owner,status,created_at,closed_at);
    CREATE TABLE health_findings(id TEXT PRIMARY KEY,cycle_id,issue_class,summary,is_blocker,resolved,resolve_evidence,owner,created_at,resolved_at);
    CREATE TABLE health_preventions(issue_class TEXT PRIMARY KEY,kind,ref,manual_step,cycle_id,updated_at);
    INSERT INTO health_cycles VALUES('A','owner','closed','start','end');
    INSERT INTO health_findings VALUES('old','A','unique','report',0,0,NULL,'owner','start',NULL);
    INSERT INTO health_preventions VALUES('unique','auto-ticket','TODO-1',NULL,'A','end');
  `);
  return db;
}

test("read-only v7 inspection, migration with backup, and old health writers fail closed", () => {
  using f = fixture();
  const old = legacy(f.dbPath);
  try {
    const writes = [
      "health_cycles",
      "health_findings",
      "health_preventions",
    ].map((table) => old.query("DELETE FROM " + table));
    expect(getHealthStatus(f)).toMatchObject({
      ok: true,
      report: { cycles: [{ id: "A" }] },
    });
    expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 7 });
    const upgraded = openStateDb(f.cwd, f.cwd);
    upgraded.close();
    expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 8 });
    for (const w of writes) expect(() => w.run()).toThrow(/view/);
    expect(old.query("SELECT id FROM health_findings").get()).toEqual({
      id: "old",
    });
    const backup = new Database(f.dbPath + ".v7.bak", { readonly: true });
    try {
      expect(backup.query("PRAGMA integrity_check").get()).toEqual({
        integrity_check: "ok",
      });
      expect(backup.query("SELECT ref FROM health_preventions").get()).toEqual({
        ref: "TODO-1",
      });
    } finally {
      backup.close();
    }
    expect(getHealthStatus(f)).toMatchObject({
      ok: true,
      report: {
        cycles: [{ snapshot: "unknown" }],
        preventions: [{ ref: "TODO-1", state: "planned" }],
      },
    });
  } finally {
    old.close();
  }
});

const cliPath = join(import.meta.dir, "../src/dn/cli.ts");
function command(cwd: string, ...args: string[]) {
  return [
    process.execPath,
    "--no-install",
    cliPath,
    "health",
    ...args,
    "--state-dir",
    cwd,
  ];
}
function cli(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(command(cwd, ...args), { cwd });
  const output = JSON.parse(result.stdout.toString());
  expect(result.exitCode === 0).toBe(output.ok);
  return output;
}
function finding(
  cycle: string,
  event: string,
  coverage = "applicable",
  target = "api",
) {
  return [
    "finding",
    "--cycle",
    cycle,
    "--event",
    event,
    "--summary",
    "entry " + event,
    "--class",
    "unique",
    "--target",
    target,
    "--affected-version",
    "1.0",
    "--sample",
    "cases/" + event,
    "--coverage",
    coverage,
  ];
}
function prevent(
  cycle: string,
  revision: number,
  state = "planned",
  proof?: unknown,
) {
  return [
    "prevent",
    "--cycle",
    cycle,
    "--class",
    "unique",
    "--target",
    "api",
    "--kind",
    "auto-ticket",
    "--ref",
    "T-1",
    "--measure",
    "guard",
    "--expect-revision",
    String(revision),
    "--owner",
    "owner",
    "--review-at",
    "2030-01-01",
    "--state",
    state,
    ...(proof ? ["--proof", JSON.stringify(proof)] : []),
  ];
}
function proof(revision: number, ...events: string[]) {
  return {
    class: "unique",
    target: "api",
    measure: "guard",
    revision,
    version: "1.0",
    implementation: "commit",
    check: "duplicate-request",
    runner: "native",
    events,
    bad: {
      sample: "duplicate",
      result: "rejected",
      reason: "unique",
      evidence: "bad-" + revision,
    },
    good: {
      sample: "distinct",
      result: "passed",
      evidence: "good-" + revision,
    },
    deployment: {
      target: "api",
      version: "1.0",
      evidence: "rollout-" + revision,
    },
  };
}

test("the same incident counts once, later counterexamples invalidate only the relevant revision and preserve the old close receipt", () => {
  using f = fixture();
  const run = (...args: string[]) => cli(f.cwd, ...args);
  expect(run("open", "--cycle", "A").ok).toBe(true);
  const a = run(...finding("A", "1", "before"));
  expect(a).toMatchObject({ ok: true, classOccurrences: 1 });
  expect(run("close", "--cycle", "A").ok).toBe(true);
  const frozen = run("status", "--cycle", "A").cycles[0];
  expect(run("open", "--cycle", "B").ok).toBe(true);
  expect(run(...finding("B", "1", "before"))).toMatchObject({
    findingId: a.findingId,
    reused: true,
    classOccurrences: 1,
  });
  expect(run(...finding("B", "1", "outside"))).toMatchObject({
    error: "event-id-conflict",
  });
  expect(run(...finding("B", "2", "before"))).toMatchObject({
    classOccurrences: 2,
    requiresPrevention: true,
  });
  expect(run("close", "--cycle", "B").error).toBe(
    "second-occurrence-requires-prevention",
  );
  expect(run(...prevent("B", 0))).toMatchObject({
    ok: true,
    state: "planned",
    revision: 1,
  });
  const b = run("close", "--cycle", "B");
  expect(b).toMatchObject({
    ok: true,
    pending: [{ measureId: "guard", owner: "owner", reviewAt: "2030-01-01" }],
  });
  expect(run(...prevent("B", 0))).toMatchObject({
    ok: true,
    reused: true,
    revision: 1,
  });
  expect(run("open", "--cycle", "C").ok).toBe(true);
  const activate = prevent("C", 1, "active", proof(2, "1", "2"));
  expect(run(...activate)).toMatchObject({
    ok: true,
    state: "active",
    revision: 2,
  });
  expect(run(...activate)).toMatchObject({ reused: true, revision: 2 });
  expect(run(...finding("C", "late", "before")).ok).toBe(true);
  expect(run(...finding("C", "unknown", "unknown")).ok).toBe(true);
  expect(run("status").preventions).toMatchObject([
    { state: "active", revision: 2 },
  ]);
  expect(run(...finding("C", "3")).ok).toBe(true);
  expect(run(...activate)).toMatchObject({ error: "stale-measure-revision" });
  expect(run("status").preventions).toMatchObject([
    { state: "recheck", revision: 3, counterexamples: ["3"] },
  ]);
  expect(run(...prevent("C", 3, "active", proof(4, "1", "2"))).ok).toBe(false);
  expect(run(...prevent("C", 3, "active", proof(2, "1", "2", "3"))).ok).toBe(
    false,
  );
  expect(run(...prevent("C", 3, "active", proof(4, "3")))).toMatchObject({
    error: "missing-prior-case",
  });
  expect(run("close", "--cycle", "C")).toMatchObject({
    ok: true,
    pending: [{ state: "recheck", owner: "owner", counterexamples: ["3"] }],
  });
  expect(run("open", "--cycle", "D").ok).toBe(true);
  expect(
    run(...prevent("D", 3, "active", proof(4, "1", "2", "3"))),
  ).toMatchObject({ state: "active", revision: 4 });
  expect(run("status", "--cycle", "A").cycles[0]).toEqual(frozen);
  expect(run("status", "--cycle", "B").cycles[0].pending).toEqual(b.pending);
  expect(run("status").pending).toEqual([]);
}, 15000);

test("verified and deployed require independent, fresh and matching controls; retirement cannot pay a new obligation", () => {
  using f = fixture();
  const run = (...args: string[]) => cli(f.cwd, ...args);
  expect(run("open", "--cycle", "A").ok).toBe(true);
  expect(run(...finding("A", "1", "before")).ok).toBe(true);
  const p = proof(1, "1");
  const { deployment, ...verified } = p;
  for (const wrong of [
    "passed",
    verified,
    { ...p, target: "another" },
    { ...p, deployment: { ...deployment, version: "2" } },
    { ...p, bad: { ...p.bad, result: "passed" } },
    { ...p, bad: { ...p.bad, reason: "bad-environment" } },
    { ...p, good: { ...p.good, result: "rejected" } },
    { ...p, runner: "" },
    { ...p, events: ["foreign"] },
    { ...p, events: ["1", "1"] },
  ])
    expect(run(...prevent("A", 0, "active", wrong)).ok).toBe(false);
  expect(run(...prevent("A", 0, "verified", verified))).toMatchObject({
    ok: true,
    state: "verified",
  });
  const incident = run(...finding("A", "2"), "--blocker");
  expect(run("close", "--cycle", "A").error).toBe("open-blockers-remain");
  expect(
    run(
      "resolve",
      "--cycle",
      "A",
      "--finding",
      incident.findingId,
      "--evidence",
      "work completed",
    ).ok,
  ).toBe(true);
  expect(run("status").preventions).toMatchObject([
    { state: "recheck", counterexamples: ["2"] },
  ]);
  expect(
    run(
      ...prevent("A", 2, "active", { ...p, revision: 3, events: ["1", "2"] }),
    ),
  ).toMatchObject({ error: "stale-control-evidence" });
  expect(run(...prevent("A", 2, "active", proof(3, "1", "2"))).ok).toBe(true);
  expect(run(...finding("A", "3", "outside", "web")).ok).toBe(true);
  expect(run("status").preventions).toMatchObject([
    { state: "active", revision: 3 },
  ]);
  expect(run("close", "--cycle", "A").error).toBe(
    "second-occurrence-requires-prevention",
  );
  const retire = {
    class: "unique",
    target: "api",
    measure: "guard",
    revision: 4,
    approval: "owner approval",
    replacement: "native guard",
    recovery: "restore",
  };
  expect(
    run(...prevent("A", 3, "retired", { ...retire, approval: "" })).ok,
  ).toBe(false);
  expect(run(...prevent("A", 3, "retired", retire))).toMatchObject({
    state: "retired",
  });
  expect(run(...finding("A", "4")).requiresPrevention).toBe(true);
  expect(run("close", "--cycle", "A").error).toBe(
    "second-occurrence-requires-prevention",
  );
}, 15000);

test("manual evidence never implies deployment; pending work survives the 20-cycle window and stays in its own ledger and task", () => {
  using f = fixture();
  using other = fixture();
  const run = (...args: string[]) => cli(f.cwd, ...args);
  const db = openStateDb(f.cwd, f.cwd);
  const isolated = openStateDb(other.cwd, other.cwd);
  try {
    db.exec(
      "INSERT INTO task_routes(task_id,tier,prior_review_required,review_required,updated_at) VALUES ('T','direct',0,0,'then')",
    );
    expect(run("open", "--cycle", "A").ok).toBe(true);
    expect(run(...finding("A", "1", "before"), "--task", "missing").ok).toBe(
      false,
    );
    expect(run(...finding("A", "1", "before"), "--task", "T").ok).toBe(true);
    const manual = {
      class: "unique",
      target: "api",
      measure: "guard",
      revision: 1,
      execution: "observed",
      exit: "adopt native guard",
    };
    const args = prevent("A", 0, "manual", manual).map((v) =>
      v === "auto-ticket"
        ? "non-automatable"
        : v === "2030-01-01"
          ? "2000-01-01"
          : v,
    );
    expect(run(...args).ok).toBe(false);
    expect(run(...args, "--manual-step", "private-body").state).toBe("manual");
    expect(run("close", "--cycle", "A")).toMatchObject({
      pending: [{ overdue: true }],
    });
    for (let n = 1; n <= 21; n++) {
      const o = { ...f, cycleId: "C" + n };
      expect(openHealthCycle(o).ok).toBe(true);
      expect(closeHealthCycle(o).ok).toBe(true);
    }
    const report = run("status");
    expect(report.cycles).toHaveLength(20);
    expect(report.cycles.some((c: { id: string }) => c.id === "A")).toBe(false);
    expect(report.pending).toMatchObject([{ state: "manual", overdue: true }]);
    const t = healthTaskSummary(db, "T");
    expect(t).toMatchObject({
      history: "known",
      pending: [{ measureId: "guard", overdue: true }],
      findings: [{ issueClass: "unique" }],
    });
    expect(JSON.stringify(t)).not.toContain("private-body");
    expect(healthTaskSummary(db, "unrelated")).toMatchObject({
      pending: [],
      findings: [],
    });
    expect(healthTaskSummary(isolated, "T")).toMatchObject({
      pending: [],
      findings: [],
    });
  } finally {
    db.close();
    isolated.close();
  }
}, 15000);

test("a failed migration rolls back all health DDL and leaves v7 readable", () => {
  using f = fixture();
  const old = legacy(f.dbPath);
  try {
    old.exec("UPDATE health_preventions SET kind='unsupported'");
    expect(() => openStateDb(f.cwd, f.cwd)).toThrow(/CHECK/);
    expect(healthTaskSummary(old, "T")).toMatchObject({ history: "unknown" });
    expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 7 });
    expect(old.query("SELECT id FROM health_findings").get()).toEqual({
      id: "old",
    });
    expect(
      old
        .query("SELECT name FROM sqlite_schema WHERE name='health_periods'")
        .get(),
    ).toBeNull();
    old.exec("UPDATE health_preventions SET kind='auto-ticket'");
    openStateDb(f.cwd, f.cwd).close();
    expect(old.query("SELECT id FROM health_events").get()).toEqual({
      id: "old",
    });
  } finally {
    old.close();
  }
});

test("simultaneous delivery, re-verification and close have one serial outcome", async () => {
  using f = fixture();
  const run = (...args: string[]) => cli(f.cwd, ...args);
  const parallel = (...args: string[]) => {
    const proc = Bun.spawn(command(f.cwd, ...args), {
      cwd: f.cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    return new Response(proc.stdout).json();
  };
  expect(run("open", "--cycle", "A").ok).toBe(true);
  expect(run(...prevent("A", 0, "active", proof(1))).ok).toBe(true);
  const deliveries = await Promise.all([
    parallel(...finding("A", "1")),
    parallel(...finding("A", "1")),
  ]);
  expect(deliveries.map((d) => d.reused).sort()).toEqual([false, true]);
  expect(run("status").preventions).toMatchObject([
    { revision: 2, counterexamples: ["1"] },
  ]);
  const [event, recheck, close] = await Promise.all([
    parallel(...finding("A", "2")),
    parallel(...prevent("A", 2, "active", proof(3, "1"))),
    parallel("close", "--cycle", "A"),
  ]);
  expect(close.ok).toBe(true);
  const report = run("status");
  const revision = 2 + Number(event.ok) + Number(recheck.ok);
  expect(report.cycles[0].findingsCount).toBe(1 + Number(event.ok));
  expect(report.preventions[0].revision).toBe(revision);
  expect(report.preventions[0].state).toBe(
    recheck.ok && !event.ok ? "active" : "recheck",
  );
  expect(report.pending).toEqual(close.pending);
  expect(report.cycles[0].pending).toEqual(close.pending);
}, 15000);

test("abrupt process exit during migration leaves only the original health tables", () => {
  using f = fixture();
  legacy(f.dbPath).close();
  const module = join(import.meta.dir, "../src/dn/health-schema.ts");
  const crash = Bun.spawnSync(
    [
      process.execPath,
      "--no-install",
      "-e",
      `
    import {Database} from "bun:sqlite";
    import {migrateHealth} from ${JSON.stringify(module)};
    const db=new Database("state.sqlite");
    db.exec("BEGIN IMMEDIATE");
    migrateHealth(db);
    if(db.query("SELECT id FROM health_events").get().id==="old") process.kill(process.pid,"SIGKILL");
  `,
    ],
    { cwd: f.cwd },
  );
  expect(crash.signalCode).toBe("SIGKILL");
  const db = new Database(f.dbPath);
  try {
    expect(db.query("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 7 });
    expect(db.query("SELECT id FROM health_findings").get()).toEqual({
      id: "old",
    });
    expect(
      db.query("SELECT 1 FROM sqlite_schema WHERE name='health_events'").get(),
    ).toBeNull();
  } finally {
    db.close();
  }
});

test("clarifying an unknown event checks fixed facts and invalidates the applicable measure exactly once", () => {
  using f = fixture();
  const run = (...args: string[]) => cli(f.cwd, ...args);
  expect(run("open", "--cycle", "A").ok).toBe(true);
  expect(run(...prevent("A", 0, "active", proof(1))).ok).toBe(true);
  const report = run(...finding("A", "one", "unknown"));
  expect(report).toMatchObject({ ok: true, missingFacts: ["coverage"] });
  const confirmed = finding("A", "one");
  for (const changed of ["api", "1.0", "cases/one", "entry one", "unique"]) {
    expect(
      run(...confirmed.map((v) => (v === changed ? "different" : v))),
    ).toMatchObject({ error: "event-id-conflict" });
  }
  expect(run(...confirmed, "--blocker").error).toBe("event-id-conflict");
  expect(run("status").preventions).toMatchObject([
    { state: "active", revision: 1 },
  ]);
  expect(run(...confirmed)).toMatchObject({
    ok: true,
    reused: true,
    clarified: true,
    classOccurrences: 1,
    findingId: report.findingId,
  });
  expect(run(...confirmed)).toMatchObject({
    ok: true,
    reused: true,
    clarified: false,
    classOccurrences: 1,
  });
  expect(run(...finding("A", "one", "before")).error).toBe("event-id-conflict");
  expect(run("status").preventions).toMatchObject([
    { state: "recheck", revision: 2, counterexamples: ["one"] },
  ]);
}, 15000);

test("a later period accepts missing facts without changing a closed snapshot or losing a recheck", () => {
  using f = fixture();
  const run = (...args: string[]) => cli(f.cwd, ...args);
  const sparse = (cycle: string) => [
    "finding",
    "--cycle",
    cycle,
    "--class",
    "unique",
    "--event",
    "late",
    "--summary",
    "entry late",
  ];
  expect(run("open", "--cycle", "A").ok).toBe(true);
  expect(run(...prevent("A", 0, "active", proof(1))).ok).toBe(true);
  const original = run(...sparse("A"));
  expect(run("close", "--cycle", "A").ok).toBe(true);
  const frozen = run("status", "--cycle", "A").cycles[0];
  expect(run(...finding("A", "late")).error).toBe("cycle-already-closed");
  expect(run("open", "--cycle", "B").ok).toBe(true);
  expect(run(...sparse("B"), "--target", "api")).toMatchObject({
    clarified: true,
    missingFacts: ["affected-version", "sample", "coverage"],
  });
  expect(run(...finding("B", "late", "applicable", "web")).error).toBe(
    "event-id-conflict",
  );
  expect(
    run(
      ...sparse("B"),
      "--affected-version",
      "1.0",
      "--sample",
      "cases/late",
      "--coverage",
      "applicable",
    ),
  ).toMatchObject({
    ok: true,
    cycleId: "A",
    findingId: original.findingId,
    classOccurrences: 1,
    coverage: "applicable",
  });
  expect(run(...finding("B", "late"))).toMatchObject({
    reused: true,
    clarified: false,
  });
  expect(run("status", "--cycle", "A").cycles[0]).toEqual(frozen);
  const b = run("close", "--cycle", "B");
  expect(b).toMatchObject({
    ok: true,
    clarifications: ["late"],
    pending: [
      {
        state: "recheck",
        revision: 2,
        owner: "owner",
        counterexamples: ["late"],
      },
    ],
  });
  expect(run("status", "--cycle", "B").cycles[0]).toMatchObject({
    findingsCount: 0,
    pending: b.pending,
    clarifications: ["late"],
  });
}, 15000);

test("newly confirmed scope participates in recurrence checks even without a matching measure", () => {
  using f = fixture();
  const run = (...args: string[]) => cli(f.cwd, ...args);
  expect(run("open", "--cycle", "A").ok).toBe(true);
  expect(
    run(
      "finding",
      "--cycle",
      "A",
      "--class",
      "unique",
      "--event",
      "one",
      "--summary",
      "entry one",
    ).ok,
  ).toBe(true);
  expect(run("close", "--cycle", "A").ok).toBe(true);
  expect(run("open", "--cycle", "B").ok).toBe(true);
  expect(run(...finding("B", "two", "outside", "web")).ok).toBe(true);
  expect(run(...prevent("B", 0).map((v) => (v === "api" ? "web" : v))).ok).toBe(
    true,
  );
  expect(run("close", "--cycle", "B").ok).toBe(true);
  expect(run("open", "--cycle", "C").ok).toBe(true);
  expect(run(...finding("C", "one", "before"))).toMatchObject({
    ok: true,
    classOccurrences: 2,
    requiresPrevention: true,
  });
  expect(run("close", "--cycle", "C").error).toBe(
    "second-occurrence-requires-prevention",
  );
  expect(run(...prevent("C", 0)).ok).toBe(true);
  expect(run("close", "--cycle", "C")).toMatchObject({
    ok: true,
    clarifications: ["one"],
    pending: [{ target: "api" }],
  });
}, 15000);
