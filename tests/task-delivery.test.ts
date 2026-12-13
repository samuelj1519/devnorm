import { gateIntegrate } from "../src/dn/gates.ts";
import { registerLedger } from "../src/dn/state.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  realpathSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { git as runGit, gitOrThrow } from "../src/shared/git.ts";

const dn = join(import.meta.dir, "../src/dn/cli.ts");
const owned: string[] = [];
afterEach(() => {
  for (const dir of owned.splice(0))
    rmSync(dir, { force: true, recursive: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dn-task-"));
  owned.push(root);
  const cwd = join(root, "repo");
  const stateDir = join(root, "ledger");
  mkdirSync(cwd);
  const git = (...args: string[]) => gitOrThrow(args, { cwd }).trim();
  const put = (name: string, value: string) =>
    writeFileSync(join(cwd, name), value);
  const save = (msg: string) => {
    git("add", ".");
    git("commit", "-qm", msg);
    return git("rev-parse", "HEAD");
  };
  const config = (full: string, targets = ["main"]) =>
    put(
      ".devnorm/config.json",
      JSON.stringify({
        fullCmd: [full],
        quickCmd: ["true"],
        targetBranches: targets,
      }),
    );
  git("init", "-qb", "main");
  git("config", "user.name", "Dev");
  git("config", "user.email", "a@example.invalid");
  mkdirSync(join(cwd, ".devnorm"));
  config("true");
  const base = save("init");
  function cli(...args: string[]) {
    const p = Bun.spawnSync([process.execPath, "--no-install", dn, ...args], {
      cwd,
      env: {
        ...process.env,
        DEVNORM_STATE_DIR: stateDir,
        GIT_ALLOW_PROTOCOL: "file",
      },
    });
    const out = p.stdout.toString();
    if (!out.trim()) throw new Error(p.stderr.toString());
    return JSON.parse(out);
  }
  const route = (task = "T1", ...args: string[]) =>
    cli(
      "route",
      "--task-id",
      task,
      "--core-product",
      "--task",
      "Checkout",
      "--plan-file",
      "plan.md",
      ...args,
    );
  const prior = (task = "T1") =>
    cli(
      "review",
      "prior",
      "--task",
      task,
      "--author",
      "A",
      "--reviewer",
      "D",
      "--verdict",
      "PASS",
      "--plan-file",
      "plan.md",
    );
  const pin = (a = "A", ...args: string[]) =>
    cli("candidate", "pin", "--author", a, ...args);
  const open = (id: string, r: string) =>
    cli("review", "open", "--candidate", id, "--reviewer", r, "--base", base);
  function sign(id: string, r: string, v: string, ...args: string[]) {
    const opened = open(id, r);
    expect(opened.ok).toBe(true);
    return cli(
      "review",
      "sign",
      "--review",
      opened.reviewId,
      "--reviewer",
      r,
      "--verdict",
      v,
      ...args,
    );
  }
  const gate = () => cli("gate", "integrate", "--base", base);
  const start = () => {
    git("switch", "-qc", "feat");
    put("plan.md", "审批价\r\n");
    expect(route().prior_review).toBe(true);
    expect(prior().ok).toBe(true);
    put("tax.ts", "export const tax=2;");
    save("implement");
  };
  return {
    cwd,
    stateDir,
    root,
    base,
    git,
    put,
    save,
    cli,
    route,
    prior,
    pin,
    open,
    sign,
    gate,
    start,
    config,
  };
}

test("readback requires a pair and compares the exact annotated and peeled objects", () => {
  const f = fixture();
  const bare = join(f.root, "push.git");
  f.git("init", "--bare", bare);
  f.git("remote", "add", "origin", bare);
  const gate = (...a: string[]) => f.cli("gate", "push", ...a);
  expect(gate().readback).toBe("not_requested");
  expect(gate("--expected-sha", f.base).ok).toBe(false);
  expect(gate("--readback-ref", "refs/heads/main").ok).toBe(false);
  f.git("tag", "-am", "release", "v1");
  const tag = f.git("rev-parse", "v1");
  f.git("push", "origin", "main", "v1");
  const read = (ref: string, sha: string) =>
    gate("--readback-ref", ref, "--expected-sha", sha);
  expect(read("refs/tags/v1", tag).ok).toBe(true);
  expect(read("refs/tags/v1", f.base).ok).toBe(false);
  expect(read("refs/tags/v1^{}", f.base).ok).toBe(true);
  expect(read("main", f.base).ok).toBe(false);
});
test("formal obligations bind plan bytes from Git, participants, route and exact review", () => {
  const f = fixture();
  f.start();
  const a = f.pin();
  expect(a.taskId).toBe("T1");
  f.put("more.ts", "export const extra=1");
  f.save("B adds");
  const b = f.pin("B");
  expect(f.open(b.candidateId, "A").error).toContain("author");
  expect(f.sign(b.candidateId, "R", "PASS").ok).toBe(true);
  f.put("plan.md", "changed");
  expect(f.gate().ok).toBe(true);
  f.save("change plan");
  const c = f.pin("B");
  expect(f.sign(c.candidateId, "R", "PASS").ok).toBe(true);
  expect(f.gate().fail.join()).toContain("plan");
  expect(f.route().routeRevision).toBe(2);
  expect(f.prior().ok).toBe(true);
  expect(f.gate().ok).toBe(false);
  expect(f.sign(c.candidateId, "R", "PASS").ok).toBe(true);
  expect(f.gate().ok).toBe(true);
  expect(f.route("T2").ok).toBe(true);
  f.put("other.ts", "export const x=1");
  f.save("other");
  expect(f.pin().error).toContain("ambiguous");
  expect(f.gate().fail.join()).toContain("T2");
}, 20000);
test("a failed review survives amend and report omission until an independent successor supplies evidence", () => {
  const f = fixture();
  f.start();
  const a = f.pin();
  const fail = f.sign(a.candidateId, "R", "FAIL", "--gaps", "payment");
  const report = () => {
    const file = join(f.root, "report.json");
    writeFileSync(
      file,
      JSON.stringify({
        headSha: f.git("rev-parse", "HEAD"),
        verified: [{ check: "review sign", exit: 0 }],
        uncovered: ["hooks"],
        unrun: [],
        gaps: ["payment"],
      }),
    );
    return f.cli("report", "check", "--file", file, "--base", f.base);
  };
  expect(fail.ok).toBe(true);
  expect(report().deliveryVerdict).toBe("fail");
  f.put("tax.ts", "export const tax=3;");
  f.git("add", ".");
  f.git("commit", "--amend", "--no-edit", "-q");
  expect(f.gate().fail.join()).toContain(fail.reviewId);
  const b = f.pin();
  expect(f.sign(b.candidateId, "S", "PASS").ok).toBe(true);
  expect(f.gate().ok).toBe(false);
  const evidence = JSON.stringify({
    [fail.reviewId]: ["checkout/payment passed"],
  });
  expect(f.sign(b.candidateId, "S", "PASS", "--resolutions", evidence).ok).toBe(
    true,
  );
  expect(f.gate().ok).toBe(true);
  expect(report().deliveryVerdict).toBe("pending");
}, 20000);
test("the target commit gate retains the trusted command, explicit review failure and staged tree", () => {
  const f = fixture();
  f.config("false");
  f.save("enforce target");
  f.put("plan.md", "plan");
  f.route();
  f.prior();
  f.config("true", ["next"]);
  f.git("add", ".");
  const c = f.pin();
  expect(f.sign(c.candidateId, "R", "FAIL").ok).toBe(true);
  const check = f.cli("gate", "commit");
  expect(check.isTargetBranch).toBe(true);
  expect(check.quickExit).toBe(1);
  expect(check.fail.join()).toContain("candidate-has-failed-review");
});
test("handoff selects a task before limiting history and retains older blockers", () => {
  const f = fixture();
  f.start();
  const a = f.pin();
  const fail = f.sign(a.candidateId, "R", "FAIL", "--gaps", "old");
  for (let i = 0; i < 6; i++)
    expect(f.sign(a.candidateId, "R" + i, "PASS").ok).toBe(true);
  f.git("switch", "-qc", "other", "main");
  f.put("plan.md", "other");
  f.route("T2");
  f.save("other");
  const b = f.pin();
  expect(b.taskId).toBe("T2");
  expect(f.sign(b.candidateId, "X", "PASS").ok).toBe(true);
  const summary = f.cli("handoff", "--task", "T1").stateStore;
  expect(summary.latestCandidate.id).toBe(a.candidateId);
  expect(
    summary.reviews.some((r: { id: string }) => r.id === fail.reviewId),
  ).toBe(true);
  expect(
    summary.reviews.every((r: { taskId: string }) => r.taskId === "T1"),
  ).toBe(true);
}, 20000);
test("a durable project ledger cannot silently switch to an empty directory", () => {
  const f = fixture();
  const init = f.cli(
    "init",
    "--project-id",
    "demo",
    "--state-dir",
    f.stateDir,
    "--no-hooks",
  );
  expect(init.ok).toBe(true);
  f.start();
  const dbPath = join(f.stateDir, "state.sqlite");
  const db = new Database(dbPath);
  db.exec("PRAGMA user_version=5");
  db.close();
  expect(f.pin().taskId).toBe("T1");
  expect(existsSync(dbPath + ".v5.bak")).toBe(true);
  renameSync(f.stateDir, f.stateDir + "-lost");
  expect(f.gate().ok).toBe(false);
  expect(existsSync(dbPath)).toBe(false);
});

test("target receipts require observed landing, survive retries and keep the remote obligation", () => {
  const f = fixture();
  const bare = join(f.root, "remote.git");
  f.git("init", "--bare", bare);
  f.git("remote", "add", "origin", bare);
  f.git("push", "origin", "main");
  f.start();
  expect(f.route("T1", "--remote", "origin").ok).toBe(true);
  const c = f.pin();
  expect(f.sign(c.candidateId, "C", "PASS").ok).toBe(true);
  const receipt = (...args: string[]) =>
    f.cli(
      "review",
      "reconcile",
      "--task",
      "T1",
      "--candidate",
      c.candidateId,
      "--landed",
      c.headSha,
      ...args,
    );
  expect(f.gate().ok).toBe(true);
  expect(receipt().error).toBe("target-readback-mismatch");
  f.git("switch", "main");
  f.git("merge", "--ff-only", "feat");
  expect(receipt().remaining).toHaveLength(1);
  expect(receipt().repeated).toBe(true);
  expect(receipt("--remote", "origin").ok).toBe(false);
  f.git("push", "origin", "main");
  expect(receipt("--remote", "origin").remaining).toHaveLength(0);
  f.git("switch", "feat");
  f.put("typo.md", "typo");
  f.save("unrelated");
  expect(f.pin().taskId).toBeNull();
  expect(f.cli("gate", "integrate", "--base", "main").ok).toBe(true);
}, 20000);

test("new signer eligibility is checked again after open and before delivery", () => {
  const f = fixture();
  f.start();
  const a = f.pin();
  const opened = f.open(a.candidateId, "C");
  expect(opened.ok).toBe(true);
  expect(f.pin("C").ok).toBe(true);
  expect(
    f.cli(
      "review",
      "sign",
      "--review",
      opened.reviewId,
      "--reviewer",
      "C",
      "--verdict",
      "PASS",
    ).error,
  ).toContain("author");
  expect(f.sign(a.candidateId, "R", "PASS").ok).toBe(true);
  expect(f.gate().ok).toBe(true);
  expect(f.pin("R").ok).toBe(true);
  expect(f.gate().ok).toBe(false);
}, 15000);

test("a rename requires reattachment and separate approvals are possible for both tasks on one object", () => {
  const f = fixture();
  f.start();
  const first = f.pin();
  const bad = f.sign(first.candidateId, "R", "FAIL", "--gaps", "price");
  f.git("branch", "-m", "renamed");
  f.put("price.ts", "export const price=0;");
  f.git("add", ".");
  f.git("commit", "--amend", "--no-edit");
  expect(f.pin().error).toContain("reattachment");
  expect(f.gate().fail.join()).toContain(bad.reviewId);
  const b = f.pin("B", "--task", "T1");
  expect(b.ok).toBe(true);
  expect(f.route("T2").ok).toBe(true);
  expect(f.prior("T2").ok).toBe(true);
  const c = f.pin("B", "--task", "T2");
  expect(c.ok).toBe(true);
  expect(c.candidateId).not.toBe(b.candidateId);
  expect(f.open(c.candidateId, "A").ok).toBe(false);
  expect(
    f.sign(
      b.candidateId,
      "R",
      "PASS",
      "--resolutions",
      JSON.stringify({ [bad.reviewId]: ["checked the price"] }),
    ).ok,
  ).toBe(true);
  expect(f.gate().fail.join()).toContain("T2");
  expect(f.sign(c.candidateId, "S", "PASS").ok).toBe(true);
  expect(f.gate().ok).toBe(true);
  f.put("notes", "v2");
  f.save("retain fix");
  for (const task of ["T1", "T2"])
    expect(f.sign(f.pin("B", "--task", task).candidateId, "S", "PASS").ok).toBe(
      true,
    );
  expect(f.gate().ok).toBe(true);
}, 25000);

test("a combined plan differing from the signed source blocks the gate and report equally", () => {
  const f = fixture();
  f.put("plan.md", "v1");
  f.save("base plan");
  f.git("switch", "-qc", "feat");
  f.route();
  f.prior();
  f.put("x", "checkout");
  f.save("feature");
  const c = f.pin();
  f.git("switch", "main");
  f.put("plan.md", "v2");
  const base = f.save("different plan");
  f.git("switch", "feat");
  const r = f.cli(
    "review",
    "open",
    "--candidate",
    c.candidateId,
    "--reviewer",
    "R",
    "--base",
    base,
  );
  expect(
    f.cli(
      "review",
      "sign",
      "--review",
      r.reviewId,
      "--reviewer",
      "R",
      "--verdict",
      "PASS",
    ).ok,
  ).toBe(true);
  const file = join(f.root, "report.json");
  writeFileSync(
    file,
    JSON.stringify({
      headSha: c.headSha,
      verified: [{ check: "run", exit: 0 }],
      gaps: [],
      unrun: [],
      uncovered: ["hooks"],
    }),
  );
  const report = f.cli("report", "check", "--file", file, "--base", base);
  const gate = f.cli("gate", "integrate", "--base", base);
  expect(gate.fail.join()).toContain("plan-mismatch");
  expect(report.evidence.missing).toEqual(gate.delivery.missing);
}, 15000);

test("receipt rechecks the landed object even after checkout moves to another branch", () => {
  const f = fixture();
  f.start();
  const c = f.pin();
  expect(f.sign(c.candidateId, "C", "PASS").ok).toBe(true);
  f.git("switch", "main");
  f.git("merge", "--ff-only", "feat");
  f.git("switch", "-c", "other", f.base);
  f.put("plan.md", "different project plan");
  expect(f.route("T2").ok).toBe(true);
  f.put("other.md", "unrelated");
  f.save("unrelated");
  const receipt = f.cli(
    "review",
    "reconcile",
    "--task",
    "T1",
    "--candidate",
    c.candidateId,
    "--landed",
    c.headSha,
  );
  expect(receipt).toMatchObject({
    ok: true,
    receipt: { landed: c.headSha, tree: f.git("rev-parse", "main^{tree}") },
    remaining: [],
  });
}, 15000);

test("real push hooks keep the amended task when Git supplies HEAD, a SHA or an alias", () => {
  const f = fixture();
  const bare = join(f.root, "remote.git");
  f.git("init", "--bare", bare);
  f.git("remote", "add", "origin", bare);
  f.git("push", "origin", "main");
  const launcher = join(f.root, "dn.ts");
  writeFileSync(launcher, "import " + JSON.stringify(dn) + ";\n", {
    mode: 0o755,
  });
  expect(
    f.cli(
      "init",
      "--project-id",
      "push-rewrite",
      "--state-dir",
      f.stateDir,
      "--dn-bin",
      launcher,
    ).hooksInstalled,
  ).toBe(true);
  f.start();
  const fail = f.sign(f.pin().candidateId, "R", "FAIL", "--gaps", "tax");
  f.put("notes.md", "note");
  f.git("add", ".");
  f.git("commit", "--amend", "--no-edit");
  const amended = f.git("rev-parse", "HEAD");
  f.git("branch", "alias", amended);
  const push = (ref: string) =>
    runGit(["push", "origin", ref + ":refs/heads/main"], { cwd: f.cwd });
  const remote = () => f.git("--git-dir=" + bare, "rev-parse", "main");
  for (const ref of ["HEAD", amended, "alias"]) {
    const rejected = push(ref);
    expect(rejected.code).toBe(1);
    expect(rejected.stdout + rejected.stderr).toContain(fail.reviewId);
    expect(remote()).toBe(f.base);
  }
  f.put("tax.ts", "export const tax=3;");
  const fixed = f.save("correct tax");
  expect(
    f.sign(
      f.pin().candidateId,
      "S",
      "PASS",
      "--resolutions",
      JSON.stringify({ [fail.reviewId]: ["correct tax"] }),
    ).ok,
  ).toBe(true);
  expect(push(fixed).code).toBe(0);
  expect(remote()).toBe(fixed);
}, 30000);

test("an unbound CLI plan can be recorded but cannot grant formal delivery", () => {
  const f = fixture();
  f.git("switch", "-c", "checkout");
  const route = f.cli(
    "route",
    "--task-id",
    "T1",
    "--task",
    "Checkout",
    "--core-product",
  );
  expect(route.ok).toBe(true);
  const prior = f.cli(
    "review",
    "prior",
    "--task",
    "T1",
    "--author",
    "A",
    "--reviewer",
    "D",
    "--verdict",
    "PASS",
  );
  expect(prior.ok).toBe(true);
  f.put("tax.ts", "export const tax=2;");
  f.save("implementation");
  const c = f.pin();
  expect(f.sign(c.candidateId, "C", "PASS").ok).toBe(true);
  expect(f.gate().delivery.verdict).toBe("pending");
  expect(f.gate().fail.join()).toContain("plan-mismatch:T1");
  expect(prior.verdict).toBe("PENDING");
  expect(prior.recorded).toBe(false);
  expect(route.planSource).toBe("unbound");
  f.put("plan.md", "reviewed plan");
  expect(f.route().routeRevision).toBeGreaterThan(route.routeRevision);
  expect(f.prior().ok).toBe(true);
  f.save("register reviewed plan");
  expect(f.gate().ok).toBe(false);
  expect(f.sign(f.pin().candidateId, "C", "PASS").ok).toBe(true);
  expect(f.gate().ok).toBe(true);
}, 20000);

test("integration compares the merged tree including parallel tests for every branch", () => {
  const f = fixture();
  f.put("kept.test.ts", "expect(1).toBe(1)");
  f.save("existing");
  f.git("branch", "branch");
  for (const name of ["tax_test.ts", "费率.test.ts", "test-pay.js"]) {
    f.put(name, 'test("pricing",()=>expect(3).toBe(3))');
    f.save("parallel");
  }
  f.git("switch", "branch");
  for (const name of ["README.md", "index.ts"]) {
    f.put(name, "2");
    f.save("feature");
    expect(f.cli("gate", "integrate", "--base", "main").ok).toBe(true);
  }
  f.git("rm", "kept.test.ts");
  f.save("remove");
  expect(f.cli("gate", "integrate", "--base", "main").fail).toContain(
    "test-guard(delete-or-rename): kept.test.ts",
  );
}, 15000);

test("a workspace alias preserves the plan identity without accepting links inside the repository", () => {
  const f = fixture();
  const alias = join(f.root, "checkout");
  symlinkSync(f.cwd, alias, "dir");
  f.put("plan.md", "plan");
  mkdirSync(join(f.cwd, "sub"));
  symlinkSync("plan.md", join(f.cwd, "redirect.md"));
  f.put("../outside.md", "other");
  const route = (cwd: string, plan: string) =>
    f.cli(
      "route",
      "--task-id",
      "T1",
      "--task",
      "Checkout",
      "--core-product",
      "--cwd",
      cwd,
      "--plan-file",
      plan,
    );
  const baseline = route(f.cwd, "plan.md");
  expect(baseline.ok).toBe(true);
  for (const dir of [alias, f.cwd]) {
    for (const file of [
      "../plan.md",
      join(dir, "plan.md"),
      join(realpathSync(f.cwd), "plan.md"),
    ]) {
      const result = route(join(dir, "sub"), file);
      expect(result.planSource).toBe("file:plan.md");
      expect(result.planSha256).toBe(baseline.planSha256);
      expect(result.routeRevision).toBe(baseline.routeRevision);
    }
    for (const bad of ["redirect.md", "sub", "../outside.md", ".."])
      expect(route(dir, bad).error).toContain("plan-file-must-be-in-repo");
  }
}, 15000);

test("review handoff retains the same stable patch IDs as individual commits", () => {
  const f = fixture();
  f.git("switch", "-qc", "feature");
  f.put("order.txt", "value\n");
  f.save("text");
  f.git("commit", "--allow-empty", "-qm", "empty");
  f.git("switch", "-qc", "other");
  f.put("other.md", "parallel");
  f.save("side");
  f.git("switch", "feature");
  f.git("mv", "order.txt", "中文名");
  f.save("move");
  writeFileSync(join(f.cwd, "binary.bin"), Buffer.from([0, 33, 128, 255]));
  f.save("binary");
  f.git("merge", "-q", "--no-ff", "other", "-m", "merge");
  const expected = new Set<string>();
  for (const sha of f.git("rev-list", f.base + "..HEAD").split("\n")) {
    const patch = gitOrThrow(["show", "--format=", "--no-color", sha], {
      cwd: f.cwd,
    });
    const id = gitOrThrow(["patch-id", "--stable"], {
      cwd: f.cwd,
      input: patch,
    })
      .trim()
      .split(" ")[0];
    if (id) expected.add(id);
  }
  expect(expected.size).toBeGreaterThanOrEqual(4);
  const rid = f.open(f.pin().candidateId, "reviewer").reviewId;
  expect(f.cli("review", "handoff", "--review", rid).ok).toBe(true);
  const db = new Database(join(f.stateDir, "state.sqlite"), { readonly: true });
  try {
    const row = db
      .query(
        "SELECT patch_ids_json FROM review_disqualifications WHERE review_id=?",
      )
      .get(rid) as { patch_ids_json: string };
    expect(JSON.parse(row.patch_ids_json)).toEqual([...expected].sort());
  } finally {
    db.close();
  }
}, 15000);

test("handoff preserves staged and working copies for literal paths across batch boundaries", () => {
  const f = fixture();
  f.git("switch", "-qc", "branch");
  f.put("base.ts", "export const base=1");
  f.save("candidate");
  const rid = f.open(f.pin().candidateId, "B").reviewId;
  const files = [
    "税\n率.ts",
    "tab\tfile.ts",
    "*.ts",
    "[a].ts",
    ":special.ts",
    ...Array.from({ length: 130 }, (_, i) => i + ".ts"),
  ];
  for (const file of files) f.put(file, "staged");
  f.git("add", ".");
  for (const file of files) f.put(file, "unstaged");
  f.put("new.ts", "only in working copy");
  expect(f.cli("review", "handoff", "--review", rid).ok).toBe(true);
  const db = new Database(join(f.stateDir, "state.sqlite"), { readonly: true });
  try {
    const row = db
      .query(
        "SELECT file_blobs_json FROM review_disqualifications WHERE review_id=?",
      )
      .get(rid) as { file_blobs_json: string };
    const actual = JSON.parse(row.file_blobs_json);
    const hash = (input: string) =>
      gitOrThrow(["hash-object", "--stdin"], { cwd: f.cwd, input }).trim();
    const both = ["staged", "unstaged"].map(hash).sort();
    for (const file of files) expect(actual[file]).toEqual(both);
    expect(actual["new.ts"]).toEqual([hash("only in working copy")]);
  } finally {
    db.close();
  }
}, 15000);

test("handoff from subdirectories attributes only the new untracked work at the root", () => {
  for (const dir of [".", "sub"]) {
    const f = fixture();
    f.git("switch", "-qc", "branch");
    f.put("candidate.ts", "export const authorCode = 22");
    f.save("author");
    const rid = f.open(f.pin().candidateId, "B").reviewId;
    mkdirSync(join(f.cwd, "sub"));
    f.put("new.ts", "export const reviewChange = 42");
    expect(
      f.cli("review", "handoff", "--cwd", join(f.cwd, dir), "--review", rid).ok,
    ).toBe(true);
    const db = new Database(join(f.stateDir, "state.sqlite"), {
      readonly: true,
    });
    try {
      const row = db
        .query(
          "SELECT changed_paths_json,patch_ids_json FROM review_disqualifications WHERE review_id=?",
        )
        .get(rid) as { changed_paths_json: string; patch_ids_json: string };
      expect(JSON.parse(row.changed_paths_json)).toEqual(["new.ts"]);
      expect(JSON.parse(row.patch_ids_json)).toEqual([]);
    } finally {
      db.close();
    }
  }
}, 15000);

test("only the approved fast-forward command reuses an executor's matching receipt", () => {
  const f = fixture();
  const id = "DEVNORM_SEALED_RUNTIME_SHA256",
    trusted = "DEVNORM_TRUSTED_FULL_SHA256";
  const bin = realpathSync(process.execPath);
  f.put(
    ".devnorm/config.json",
    JSON.stringify({ fullCmd: [bin, "check.ts"], reuseFull: true }),
  );
  f.put(
    "check.ts",
    "if (process.env.DEVNORM_TRUSTED_FULL_SHA256 || !require('fs').existsSync('feature')) process.exit(1);",
  );
  const base = f.save("trusted policy");
  f.git("switch", "-c", "feature");
  f.put("feature", "ok");
  const head = f.save("candidate");
  const opts = { cwd: f.cwd, stateDir: f.stateDir, base };
  registerLedger(f.cwd, "fastforward", f.stateDir);
  const run = (reconcile = true) =>
    gateIntegrate({ ...opts, candidateSha: reconcile ? head : undefined });
  const old = [process.env[id], process.env[trusted]];
  try {
    delete process.env[id];
    expect(run().fullCheck.status).toBe("executed");
    process.env[id] = "a".repeat(64);
    const proof = run(false).fullCheck;
    expect(proof.status).toBe("executed");
    expect(proof.digest).toMatch(/^[a-f0-9]{64}$/);
    process.env[trusted] = proof.digest;
    expect(run().fullCheck.status).toBe("reused");
    process.env[id] = "b".repeat(64);
    expect(run().fullCheck.status).toBe("executed");
    process.env[id] = "a".repeat(64);
    process.env[trusted] = "0".repeat(64);
    const miss = run();
    expect(miss.fullCheck.status).toBe("executed");
    expect(miss.ok).toBe(true);
    process.env[trusted] = proof.digest;
    f.git("commit", "--allow-empty", "-qm", "same tree new head");
    expect(
      gateIntegrate({ ...opts, candidateSha: f.git("rev-parse", "HEAD") })
        .fullCheck.status,
    ).toBe("executed");
    mkdirSync(join(f.cwd, "node_modules"));
    expect(run().fullCheck.status).toBe("executed");
    rmSync(join(f.cwd, "node_modules"), { recursive: true });
    writeFileSync(join(f.stateDir, "full-check.json"), "invalid");
    expect(run().fullCheck.status).toBe("executed");
    f.git("rm", "feature");
    f.save("failed command");
    const failure = run(false);
    expect(failure.ok).toBe(false);
    expect(failure.fullCheck.digest).toBeUndefined();
  } finally {
    for (const [i, k] of [id, trusted].entries()) {
      if (old[i] === undefined) delete process.env[k];
      else process.env[k] = old[i];
    }
  }
}, 15000);

test("reconcile batch checks each task and shares only the exact landed combination within this call", () => {
  const f = fixture();
  f.start();
  for (const t of ["T2", "T3"]) {
    expect(f.route(t).ok).toBe(true);
    expect(f.prior(t).recorded).toBe(true);
  }
  const pairs = ["T1", "T2", "T3"].map((taskId) => {
    const candidateId = f.pin("A", "--task", taskId).candidateId;
    expect(f.sign(candidateId, "R", "PASS").ok).toBe(true);
    return { taskId, candidateId };
  });
  const head = f.git("rev-parse", "HEAD");
  const file = join(f.root, "pairs.json");
  const batch = (rows: unknown[], ...args: string[]) => {
    writeFileSync(file, JSON.stringify(rows));
    return f.cli(
      "review",
      "reconcile",
      "--landed",
      head,
      "--batch",
      file,
      ...args,
    );
  };
  expect(batch(pairs).results[0].error).toBe("target-readback-mismatch");
  f.git("switch", "main");
  f.git("merge", "--ff-only", head);
  expect(batch(pairs, "--cancel").error).toBe("conflicting-batch-options");
  expect(batch([pairs[0], pairs[0]]).error).toBe("invalid-task-batch");
  const partial = batch([
    pairs[0],
    { ...pairs[1], candidateId: pairs[0]!.candidateId },
  ]);
  expect(partial.ok).toBe(false);
  expect(partial.results[0].fullCheck.status).toBe("executed");
  expect(partial.results[1].error).toBe("candidate-task-mismatch");
  const done = batch(pairs);
  expect(done.ok).toBe(true);
  expect(done.results.map((r: any) => r.fullCheck.status)).toEqual([
    "not_run",
    "executed",
    "shared",
  ]);
  expect(batch(pairs).results.every((r: any) => r.repeated)).toBe(true);
}, 20000);
