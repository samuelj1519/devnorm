import { mergeTreeResult } from "../src/dn/gates.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOrThrow } from "../src/shared/git.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dn-resume-"));
  roots.push(root);
  const cwd = join(root, "repo");
  const ledger = join(root, "state");
  const env = {
    ...process.env,
    HOME: root,
    DEVNORM_STATE_DIR: ledger,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  mkdirSync(cwd);
  const put = (name: string, data: string) =>
    writeFileSync(join(cwd, name), data);
  const git = (...args: string[]) => gitOrThrow(args, { cwd, env }).trim();
  function cli(command: string, ...args: string[]) {
    const p = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../src/dn/cli.ts"),
        ...command.split(" "),
        ...args,
      ],
      { cwd, env },
    );
    return { ...JSON.parse(p.stdout.toString()), exit: p.exitCode };
  }
  const save = (message: string) => {
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Dev");
  git("config", "user.email", "a@example.invalid");
  expect(
    cli("init --project-id demo --quick true --full true --state-dir", ledger)
      .exit,
  ).toBe(0);
  const base = save("base");
  git("switch", "-qc", "feat");
  put("plan.md", "frozen");
  const route = (id = "T1", ...args: string[]) =>
    cli(
      "route --task Checkout --core-product --plan-file plan.md --task-id",
      id,
      ...args,
    );
  const prior = (id = "T1", verdict = "PASS") =>
    cli(
      "review prior --author A --reviewer D --plan-file plan.md --task",
      id,
      "--verdict",
      verdict,
    );
  const handoff = (...args: string[]) =>
    cli("handoff --task T1 --format json", ...args);
  const report = (strict = false, unrun: string[] = [], exit = 0) => {
    const file = join(root, "report.json");
    writeFileSync(
      file,
      JSON.stringify({
        headSha: git("rev-parse", "HEAD"),
        verified: [{ check: "checkout", exit }],
        unrun,
        gaps: ["note"],
      }),
    );
    return cli(
      "report check --task T1 --base",
      base,
      "--file",
      file,
      ...(strict ? ["--require-pass"] : []),
    );
  };
  const sign = (verdict = "PASS", id = "T1") => {
    const { candidateId } = cli("candidate pin --author A --task", id);
    const { reviewId } = cli(
      "review open --reviewer R --candidate",
      candidateId,
      "--base",
      base,
    );
    expect(
      cli(
        "review sign --reviewer R --gaps payment --review",
        reviewId,
        "--verdict",
        verdict,
      ).exit,
    ).toBe(0);
    return { candidateId, reviewId };
  };
  return {
    cwd,
    root,
    ledger,
    put,
    git,
    cli,
    save,
    base,
    route,
    prior,
    handoff,
    report,
    sign,
  };
}

test("handoff matches the working plan before a candidate exists, then binds reviews to its revision, index and base", () => {
  const f = fixture();
  const route = f.route();
  expect(f.handoff().resume).toMatchObject({
    action: "prior_review",
    taskId: "T1",
    routeRevision: 1,
    planSha256: route.planSha256,
  });
  expect(f.prior("T1", "FAIL").ok).toBe(true);
  expect(f.handoff().resume).toMatchObject({
    action: "repair",
    priorReview: { verdict: "fail" },
  });
  expect(f.prior().ok).toBe(true);
  f.put("results.md", "test log");
  expect(f.handoff().resume).toMatchObject({
    action: "implement",
    priorReview: { verdict: "pass" },
  });
  f.save("candidate");
  f.sign();
  expect(f.handoff().resume).toMatchObject({
    action: "verify_combination",
    evidence: { verdict: "pass" },
  });
  f.put("plan.md", "new");
  expect(f.handoff().resume.action).toBe("revise_plan");
  expect(f.route().routeRevision).toBe(2);
  expect(f.handoff().resume.action).toBe("prior_review");
  expect(f.prior().ok).toBe(true);
  f.save("new version");
  expect(f.handoff().resume).toMatchObject({
    action: "pin_candidate",
    priorReview: { verdict: "pass" },
  });
  f.sign();
  renameSync(join(f.cwd, "plan.md"), join(f.cwd, "renamed.md"));
  expect(f.handoff().resume.action).toBe("revise_plan");
  renameSync(join(f.cwd, "renamed.md"), join(f.cwd, "plan.md"));
  f.put("result.txt", "change");
  f.git("add", ".");
  expect(f.handoff().resume.action).toBe("pin_candidate");
  f.git("restore", "--staged", "result.txt");
  f.git("branch", "-f", "main", "HEAD~1");
  expect(f.handoff().resume).toMatchObject({
    action: "review",
    priorReview: { verdict: "pass" },
    missing: expect.arrayContaining(["review-base-mismatch:T1"]),
  });
}, 20000);

test("report strict mode distinguishes pending from invalid and never asserts adoption", () => {
  const f = fixture();
  expect(f.route().ok).toBe(true);
  f.prior();
  f.save("candidate");
  expect(f.report()).toMatchObject({
    exit: 0,
    deliveryVerdict: "pending",
    schemaValid: true,
  });
  expect(f.report(true)).toMatchObject({
    exit: 1,
    deliveryVerdict: "pending",
    schemaValid: true,
  });
  f.sign();
  expect(f.report(true)).toMatchObject({
    exit: 0,
    deliveryVerdict: "pass",
    layers: {
      candidate: "pass",
      combination: "unknown",
      remote: "not_applicable",
      activation: "unknown",
      userTask: "unknown",
      benefit: "unknown",
    },
  });
  expect(f.report(true, ["host"], 1)).toMatchObject({
    exit: 1,
    deliveryVerdict: "fail",
    missing: ["host"],
    resume: { action: "repair" },
  });
  expect(f.cli("report check --help").pending.unrun).toHaveLength(1);
  expect(f.route("T2").ok).toBe(true);
  expect(f.handoff().resume.evidence.required.sort()).toEqual(["T1", "T2"]);
  expect(f.report(true).deliveryVerdict).toBe("pending");
  f.prior("T2");
  f.sign("PASS", "T2");
  expect(f.report(true).deliveryVerdict).toBe("pass");
}, 20000);

for (const cancel of [true, false])
  test(
    "handoff retains original receipts, cancel=" + cancel,
    () => {
      const f = fixture();
      const bare = join(f.root, "target.git");
      f.git("init", "--bare", bare);
      f.git("remote", "add", "origin", bare);
      f.git("push", "origin", "main");
      expect(f.route("T1", "--remote", "origin").ok).toBe(true);
      f.prior();
      const head = f.save("candidate");
      const { candidateId } = f.sign();
      f.git("branch", "-f", "main", head);
      const reconcile = (landed: string, ...args: string[]) =>
        f.cli(
          "review reconcile --task T1 --candidate",
          candidateId,
          "--landed",
          landed,
          ...args,
        );
      expect(reconcile(head).ok).toBe(true);
      expect(f.handoff().resume).toMatchObject({
        action: "confirm_target",
        targets: [
          { status: "landed", receipt: { landed: head } },
          { status: "unknown" },
        ],
      });
      if (!cancel) f.git("push", "origin", "main");
      expect(
        reconcile(
          cancel ? f.base : head,
          "--remote",
          "origin",
          ...(cancel
            ? ["--cancel", "--reviewer", "S", "--evidence", "waived"]
            : []),
        ).remaining,
      ).toEqual([]);
      renameSync(bare, bare + ".offline");
      const db = new Database(join(f.ledger, "state.sqlite"), {
        readonly: true,
      });
      try {
        const version = () => db.query("PRAGMA data_version").get();
        const before = version();
        const status = cancel ? "cancelled" : "landed";
        expect(f.handoff().resume.targets[1]).toMatchObject({
          status,
          receipt: { cancel, at: expect.any(String) },
        });
        expect(f.report(true).layers.remote).toBe(status);
        expect(
          f.cli(
            "report check --task T1 --require-pass --file",
            join(f.root, "report.json"),
          ).deliveryVerdict,
        ).toBe("pass");
        expect(version()).toEqual(before);
      } finally {
        db.close();
      }
      f.put("plan.md", "changed");
      expect(f.handoff().resume.action).toBe("new_task");
    },
    20000,
  );

test("open operation beats a resend note and ledger loss never creates replacement state", () => {
  const f = fixture();
  f.route();
  expect(f.cli("budget init --task T1 --cap 2 --authorized").exit).toBe(0);
  expect(
    f.cli("budget reserve --task T1 --cause push --op op-1").reserved,
  ).toBe(true);
  expect(f.handoff("--next", "resend")).toMatchObject({
    next: "resend",
    resume: {
      action: "query_operation",
      instruction: expect.stringContaining("op-1"),
    },
  });
  renameSync(f.ledger, f.ledger + ".lost");
  expect(f.handoff().resume.action).toBe("restore_ledger");
  expect(f.report(true).deliveryVerdict).toBe("pending");
  expect(existsSync(f.ledger)).toBe(false);
}, 10000);

test("unresolved failures on multiple candidates remain linked to the task across revisions", () => {
  const f = fixture();
  f.route();
  f.prior();
  f.save("v1");
  const first = f.sign("FAIL");
  f.put("plan.md", "new");
  f.route();
  f.prior();
  f.save("v2");
  const second = f.sign("FAIL");
  const { resume, stateStore } = f.handoff();
  expect(resume).toMatchObject({
    action: "repair",
    routeRevision: 2,
    rework: [second.reviewId, first.reviewId],
  });
  expect(stateStore.reviews).toMatchObject([
    { historical: false, routeRevision: 2 },
    { historical: true, routeRevision: 1 },
  ]);
  expect(resume.observations.join(" ")).toContain("跨候选");
  expect(f.report(true, ["host"])).toMatchObject({
    exit: 1,
    deliveryVerdict: "fail",
    missing: expect.arrayContaining(["host"]),
  });
}, 15000);

test("external plans require proof and opening a different branch does not import its task", () => {
  const f = fixture();
  const sha = "a".repeat(64);
  expect(
    f.cli("route --task Checkout --task-id T1 --core-product --plan-sha", sha)
      .ok,
  ).toBe(true);
  expect(
    f.cli(
      "review prior --task T1 --author A --reviewer D --verdict PASS --plan-sha",
      sha,
    ).ok,
  ).toBe(true);
  expect(f.handoff().resume).toMatchObject({
    action: "verify_plan",
    planStatus: "external",
    priorReview: { applicable: false },
  });
  f.git("switch", "-qc", "other");
  expect(f.handoff().resume.action).toBe("verify_registration");
}, 10000);

test("single-pair merge failures keep the actual repair path", () => {
  const merge = (code: number, stdout = "", stderr = "") =>
    mergeTreeResult({ code, stdout, stderr });
  const tree = "a".repeat(40);
  expect(merge(0, tree + "\n")).toEqual({ tree });
  expect(merge(1, tree)).toEqual({ error: "merge-conflict: " + tree });
  expect(merge(128, "", "Operation not permitted").error).toContain(
    "exit=128: Operation not permitted",
  );
  expect(merge(0, "").tree).toBeUndefined();
});

test("resume finds a re-pinned index and strict reports follow the registered non-main target", () => {
  const f = fixture();
  f.git("branch", "-m", "main", "trunk");
  expect(f.route("T1", "--target-ref", "refs/heads/trunk").ok).toBe(true);
  f.prior();
  f.save("first");
  const first = f.sign();
  expect(f.report(true).exit).toBe(0);
  const check = () =>
    f.cli(
      "report check --task T1 --require-pass --file",
      join(f.root, "report.json"),
    );
  expect(check().exit).toBe(0);
  f.git("branch", "-f", "trunk", "HEAD");
  expect(check()).toMatchObject({
    exit: 1,
    missing: expect.arrayContaining(["review-base-mismatch:T1"]),
  });
  f.git("branch", "-D", "trunk");
  expect(check()).toMatchObject({ exit: 1, deliveryVerdict: "pending" });
  f.git("branch", "trunk", f.base);
  f.put("other", "new");
  f.git("add", "other");
  const pin = () => f.cli("candidate pin --author A --task T1").candidateId;
  expect(pin()).not.toBe(first.candidateId);
  f.git("restore", "--staged", "other");
  expect(pin()).toBe(first.candidateId);
  expect(f.handoff()).toMatchObject({
    stateStore: { latestCandidate: { id: first.candidateId } },
    resume: { action: "verify_combination" },
  });
}, 15000);

test("handoff recovers the original pending operation from a pre-task ledger without migration", () => {
  const root = mkdtempSync(join(tmpdir(), "dn-before-tasks-"));
  roots.push(root);
  const db = new Database(join(root, "state.sqlite"));
  try {
    db.exec(`
      CREATE TABLE candidates(id TEXT PRIMARY KEY,head_sha TEXT,head_tree TEXT,staged_tree TEXT,author_session TEXT,created_at TEXT);
      CREATE TABLE reviews(id TEXT PRIMARY KEY, candidate_id TEXT);
      CREATE TABLE budgets(task_id TEXT PRIMARY KEY,cap INTEGER,spent INTEGER,authorized INTEGER,updated_at TEXT);
      CREATE TABLE budget_causes(task_id TEXT,cause TEXT,op_id TEXT,status TEXT,PRIMARY KEY(task_id,cause));
      INSERT INTO budgets VALUES ('T1',2,1,1,'old');
      INSERT INTO budget_causes VALUES ('T1','push','op1','reserved');
    `);
    const before = db.query("PRAGMA data_version").get();
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../src/dn/cli.ts"),
        "handoff",
        "--task",
        "T1",
        "--format",
        "json",
        "--state-dir",
        root,
      ],
      { cwd: root },
    );
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      stateStore: {
        openOps: [{ opId: "op1", cause: "push" }],
        budgets: [{ remaining: 1 }],
      },
      resume: {
        action: "query_operation",
        missing: expect.arrayContaining(["ledger-migration-required"]),
      },
    });
    expect(db.query("PRAGMA data_version").get()).toEqual(before);
  } finally {
    db.close();
  }
});

test("subdirectory reports and handoff verify the root plan on both the candidate and merged tree", () => {
  const f = fixture();
  f.put("plan.md", "before");
  const base = f.save("original plan");
  f.git("branch", "-f", "main", base);
  expect(f.route().ok).toBe(true);
  f.prior();
  f.put("feature", "one");
  const head = f.save("candidate");
  const { candidateId } = f.cli("candidate pin --task T1 --author A");
  const review = (against: string) => {
    const { reviewId } = f.cli(
      "review open --reviewer C --candidate",
      candidateId,
      "--base",
      against,
    );
    expect(
      f.cli("review sign --reviewer C --verdict PASS --review", reviewId).ok,
    ).toBe(true);
  };
  review(base);
  const dir = join(f.cwd, "app");
  mkdirSync(dir);
  const report = join(f.root, "report.json");
  writeFileSync(
    report,
    JSON.stringify({
      headSha: head,
      verified: [{ check: "feature", exit: 0 }],
      unrun: [],
      gaps: [],
    }),
  );
  const check = (cwd: string) =>
    f.cli("report check --task T1 --require-pass --file", report, "--cwd", cwd);
  expect(check(f.cwd).exit).toBe(0);
  expect(check(dir).exit).toBe(0);
  const gate = () => f.cli("gate integrate --task T1 --base main --cwd", dir);
  expect(gate().ok).toBe(true);
  f.git("switch", "main");
  f.put("plan.md", "unexpected change");
  const changed = f.save("other plan");
  f.git("switch", "feat");
  review(changed);
  const merged = check(dir);
  expect(merged.deliveryVerdict).toBe("pending");
  expect(gate().fail).toContainEqual(
    expect.stringContaining("plan-mismatch:T1"),
  );
  expect(merged.resume.action).toBe("verify_plan");
  expect(f.handoff("--cwd", dir)).toMatchObject({
    resume: {
      action: "verify_plan",
      evidence: {
        subject: { combinedTree: merged.evidence.subject.combinedTree },
      },
    },
    layers: { candidate: "pending" },
  });
}, 20000);
