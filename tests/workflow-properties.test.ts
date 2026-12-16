import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  readdirSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditProject } from "../src/dn/audit.ts";
import { runVerify, selectAffectedTests } from "../src/kit/verify.ts";
import { initBudget, reserveBudget } from "../src/dn/budget.ts";
import { gateCommit, gateIntegrate, gatePush } from "../src/dn/gates.ts";
import { createHandoff } from "../src/dn/handoff.ts";
import { runHealthChecks } from "../src/dn/health.ts";
import { reconcile } from "../src/dn/reconcile.ts";
import { checkDeliveryReport } from "../src/dn/report.ts";
import {
  handoffReview,
  openReview,
  pinCandidate,
  recordTaskRoute,
  signReview,
} from "../src/dn/review.ts";
import { evaluateRoute, evaluateRouteStrict } from "../src/dn/route.ts";
import { runGitTestGuard } from "../src/guard/test-guard.ts";
import { gitOrThrow } from "../src/shared/git.ts";
import { sha256Bytes } from "../src/shared/hash.ts";
import cursor from "../kit/hooks/cursor-hooks.json";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const flags = [false, true];
const config = ".devnorm/config.json";
function repo(full = "true") {
  const root = mkdtempSync(join(tmpdir(), "dn-flow-"));
  roots.push(root);
  const cwd = join(root, "工作 区"),
    stateDir = join(root, "state");
  const ctx = { cwd, stateDir };
  const env = {
    ...process.env,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    DEVNORM_STATE_DIR: stateDir,
    TMPDIR: root,
  };
  const git = (...args: string[]) => gitOrThrow(args, { cwd, env }).trim();
  const put = (name: string, value: string, mode?: number) =>
    writeFileSync(join(cwd, name), value, { mode });
  function save(message: string) {
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  const policy = (cmd: string, targets = ["main"]) =>
    put(
      config,
      JSON.stringify({
        fullCmd: [cmd],
        quickCmd: ["true"],
        targetBranches: targets,
        hooksInstalled: false,
      }),
    );
  mkdirSync(join(cwd, ".devnorm"), { recursive: true });
  git("init", "-qb", "main");
  git("config", "user.name", "Dev");
  git("config", "user.email", "a@example.invalid");
  policy(full);
  const base = save("base");
  git("tag", "-am", "base", "start");
  function cli(args: string[], input = "") {
    const p = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../src/dn/cli.ts"),
        ...args,
      ],
      { cwd, env, stdin: Buffer.from(input) },
    );
    if (p.exitCode) throw new Error(p.stderr.toString() + p.stdout.toString());
    return JSON.parse(p.stdout.toString());
  }
  function route(taskId: string) {
    expect(
      recordTaskRoute({
        ...ctx,
        taskId,
        tier: "formal",
        priorReviewRequired: false,
        reviewRequired: true,
      }).ok,
    ).toBe(true);
  }
  function pin(authorSession = "A", taskId?: string) {
    const c = pinCandidate({ ...ctx, authorSession, taskId });
    if (!c.ok) throw new Error(JSON.stringify(c));
    return c;
  }
  function review(
    candidateId: string,
    reviewerSession: string,
    verdict: "FAIL" | "PASS" | "PENDING" = "PASS",
  ) {
    const r = openReview({
      ...ctx,
      candidateId,
      reviewerSession,
      baseSha: "start",
    });
    expect(r.baseSha).toBe(base);
    const reviewId = r.reviewId!;
    expect(signReview({ ...ctx, reviewId, reviewerSession, verdict }).ok).toBe(
      true,
    );
    return reviewId;
  }
  const push = (sha: string, ref = "HEAD", old = base) =>
    gatePush({
      ...ctx,
      prePush: true,
      prePushStdin: `${ref} ${sha} refs/heads/main ${old}\n`,
    });
  const integrate = (target = base) => gateIntegrate({ ...ctx, base: target });
  const report = (headSha: string, exit = 0, unrun: string[] = []) =>
    checkDeliveryReport({
      ...ctx,
      base,
      rawJson: JSON.stringify({
        headSha,
        verified: [{ check: "review sign", exit }],
        gaps: ["note"],
        unrun,
      }),
    });
  const hooks = ["pre-commit", "pre-push"].map((k) => ".git/hooks/" + k);
  for (const name of hooks)
    put(name, "#!/bin/sh\n# devnorm-managed-hook\nexit 0\n", 0o755);
  return {
    root,
    env,
    ctx,
    git,
    put,
    save,
    policy,
    base,
    cli,
    route,
    pin,
    review,
    push,
    integrate,
    report,
    hooks,
  };
}

test("route is invariant under Git display settings and requires explicit facts", () => {
  const { ctx, git, put } = repo();
  const sub = join(ctx.cwd, ".devnorm");
  const safe = {
    known: true,
    reversible: true,
    bounded: true,
    contractChange: false,
    coreProduct: false,
    guaranteeChange: false,
  };
  for (const key of Object.keys(safe)) {
    const input = { ...safe, [key]: undefined, cwd: ctx.cwd, task: "checkout" };
    expect(evaluateRouteStrict(input)).toMatchObject({
      ok: false,
      error: "incomplete-route-facts",
    });
  }
  mkdirSync(join(ctx.cwd, "spec"));
  for (const sensitive of flags) {
    const task = sensitive ? "改规则" : "改说明";
    expect(evaluateRouteStrict({ cwd: ctx.cwd, task })).toMatchObject({
      ok: false,
      error: "incomplete-route-facts",
    });
    put(sensitive ? "spec/规则.lean" : "说明.md", task);
    git("add", ".");
    for (const quote of flags)
      for (const relative of flags) {
        git("config", "core.quotePath", String(quote));
        git("config", "diff.relative", String(relative));
        for (const cwd of [ctx.cwd, sub]) {
          const input = { cwd, task, diffBase: "HEAD", direct: true };
          for (const v of [evaluateRouteStrict(input), evaluateRoute(input)])
            expect(v).toMatchObject({
              class: sensitive ? "formal" : "direct",
              prior_review: sensitive,
            });
        }
      }
  }
});

test("staged approvals depend only on the two indexed documents and the exact diff", () => {
  const { ctx, put, save, git } = repo();
  const file = "税.test.ts",
    before = "expect(1).toBe(1);\nexpect(2).toBe(2);\n",
    after = "expect(1).toBe(1);\n";
  put(file, before);
  save("test");
  put(file, after);
  const approval = JSON.stringify({
    schemaVersion: 1,
    entries: [
      {
        file,
        rule: "assertion-decrease",
        status: "approved",
        approver: "owner",
        approvedAt: "2026-12-12T00:00:00Z",
        reason: "redundant",
        diffSha256: sha256Bytes(before + "\0" + after),
        reviewRef: { path: "review.md", sha256: sha256Bytes("ok") },
      },
    ],
  });
  for (const allow of flags)
    for (const proof of flags) {
      put("allow.json", allow ? approval : '{"schemaVersion":1,"entries":[]}');
      put("review.md", proof ? "ok" : "other");
      git("add", ".");
      put("allow.json", allow ? "{}" : approval);
      put("review.md", proof ? "other" : "ok");
      for (const cwd of [ctx.cwd, join(ctx.cwd, ".devnorm")])
        for (const allowFile of ["allow.json", join(ctx.cwd, "allow.json")]) {
          const result = runGitTestGuard({ cwd, mode: "staged", allowFile });
          expect(result.ok).toBe(allow && proof);
          if (!result.ok)
            expect(result.violations.map((v) => v.rule)).toContain(
              "assertion-decrease",
            );
        }
    }
});

test("guard and commit select the same approval policy when HEAD and the index disagree", () => {
  const { ctx, put, git, save } = repo();
  const file = "pay.test.ts",
    before = 'test("pay",()=>expect(price).toBe(2))',
    after = before.replace("test(", "test.skip(");
  const cfg = (allowFile?: string) =>
    JSON.stringify({ quickCmd: ["true"], fullCmd: ["true"], allowFile });
  put(file, before);
  put(config, cfg("old.json"));
  save("head policy");
  const approved = JSON.stringify({
    schemaVersion: 1,
    entries: [
      {
        file,
        rule: "new-skip",
        status: "approved",
        approver: "owner",
        approvedAt: "2026-12-12T00:00:00Z",
        reason: "duplicate",
        diffSha256: sha256Bytes(before + "\0" + after),
        reviewRef: { path: "review.md", sha256: sha256Bytes("ok") },
      },
    ],
  });
  const guard = (...args: string[]) => {
    const p = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../src/dn/cli.ts"),
        "guard",
        "tests",
        ...args,
      ],
      { cwd: ctx.cwd },
    );
    const result = JSON.parse(p.stdout.toString());
    if (!result.ok) expect(result.violations[0].rule).toBe("new-skip");
    return result.ok;
  };
  for (const head of [true, false]) {
    if (!head) {
      git("restore", "--staged", "--worktree", file, config);
      put(config, cfg());
      git("commit", "-qm", "no approved list", "--", config);
    }
    for (const old of flags) {
      put(config, cfg("new.json"));
      put(file, after);
      put("review.md", "ok");
      put("old.json", old ? approved : '{"schemaVersion":1,"entries":[]}');
      put("new.json", old ? '{"schemaVersion":1,"entries":[]}' : approved);
      git("add", ".");
      put(config, cfg(old ? "new.json" : "old.json"));
      expect(guard()).toBe(head && old);
      expect(gateCommit(ctx).ok).toBe(head && old);
      expect(guard("--allow", old ? "old.json" : "new.json")).toBe(true);
    }
  }
}, 15000);

test("target policy survives staged and unstaged overrides and missing old objects", () => {
  for (const full of ["true", "false"]) {
    const { ctx, policy, git, base, push } = repo(full);
    const ok = full === "true";
    policy(ok ? "false" : "true", ["next"]);
    git("add", ".");
    const tree = git("write-tree");
    for (const drift of ["true", "false"]) {
      policy(drift);
      expect(gateCommit(ctx)).toMatchObject({
        ok,
        stagedTree: tree,
        checkKind: "fullCmd",
        quickExit: ok ? 0 : 1,
        policy: { source: "HEAD", base },
      });
    }
    git("commit", "-qm", "config");
    const sha = git("rev-parse", "HEAD");
    expect(push(sha).ok).toBe(ok);
    for (const ch of ["5", "a"]) {
      const old = ch.repeat(40);
      expect(push(sha, "HEAD", old).fail?.join()).toContain(
        "missing-remote-base-object:" + old,
      );
    }
    expect(push(sha, "HEAD", "0".repeat(40)).ok).toBe(true);
  }
}, 15000);

test("direct target commit enforces the verdict of the pinned index", () => {
  for (const verdict of ["PASS", "PENDING", "FAIL"] as const) {
    const { ctx, git, put, route, pin, review } = repo();
    route("T");
    put("amount.ts", "export const price=1");
    git("add", ".");
    const c = pin();
    const id = review(c.candidateId, "S", verdict);
    put("amount.ts", "export const price=2");
    const g = gateCommit(ctx);
    expect(g.stagedTree).toBe(c.stagedTree);
    expect(g.ok).toBe(verdict === "PASS");
    if (!g.ok) expect(g.fail.join()).toContain(id);
  }
}, 15000);

test("default gates, handoff and report preserve failures independently of review order", () => {
  const {
    ctx,
    git,
    put,
    save,
    pin,
    route,
    review,
    push,
    integrate,
    report,
    base,
  } = repo();
  const tasks = new Map<string, string>();
  for (const verdict of ["PASS", "PENDING", "FAIL"] as const)
    for (const first of flags) {
      const taskId = verdict + Number(first),
        expected = verdict.toLowerCase() as Lowercase<typeof verdict>;
      git("switch", "-qc", taskId, base);
      route(taskId);
      put("price.ts", taskId);
      const head = save(taskId);
      const c = pin("A", first ? undefined : taskId);
      expect(c.taskId).toBe(taskId);
      expect(pin("A", first ? taskId : undefined).candidateId).toBe(
        c.candidateId,
      );
      if (!first) review(c.candidateId, "R");
      const id = review(c.candidateId, "S", verdict);
      if (first) review(c.candidateId, "R");
      if (verdict === "FAIL")
        expect(
          signReview({
            ...ctx,
            reviewId: id,
            reviewerSession: "S",
            verdict: "PASS",
          }).error,
        ).toContain("signed-fail");
      tasks.set(taskId, id);
      const gate = integrate("start"),
        pushed = push(head);
      expect(gate.ok).toBe(verdict === "PASS");
      expect(gate.delivery?.verdict).toBe(expected);
      expect(pushed.ok).toBe(verdict === "PASS");
      if (!pushed.ok) expect(pushed.fail?.join()).toContain(id);
      expect(report(head)).toMatchObject({
        schemaValid: true,
        deliveryVerdict: expected,
      });
      expect(initBudget({ ...ctx, taskId, cap: 2, authorized: true }).ok).toBe(
        true,
      );
      expect(
        reserveBudget({ ...ctx, taskId, opId: "op-" + taskId, cause: "work" })
          .ok,
      ).toBe(true);
    }
  for (const [taskId, id] of tasks) {
    const h = createHandoff({ ...ctx, taskId });
    if (!h.ok) throw new Error(h.error);
    const s = h.snapshot.stateStore;
    expect(s.latestCandidate?.taskId).toBe(taskId);
    for (const rows of [s.reviews, s.openOps, s.budgets]) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.taskId === taskId)).toBe(true);
    }
    for (const other of tasks.values())
      expect(h.markdown.includes(other)).toBe(other === id);
  }
}, 30000);

test("real CLI plan binding follows Git bytes across deletion, rename and revision", () => {
  const { cli, put, git, save, pin, review, integrate, base } = repo();
  git("switch", "-qc", "work");
  const taskId = "T";
  const plan = ["--plan-file", "plan.md"];
  const record = (args: string[]) =>
    cli([
      "route",
      "--task-id",
      taskId,
      "--core-product",
      "--task",
      "Price",
      ...args,
    ]);
  const prior = (args: string[]) =>
    cli([
      "review",
      "prior",
      "--task",
      taskId,
      "--author",
      "A",
      "--reviewer",
      "D",
      "--verdict",
      "PASS",
      ...args,
    ]);
  expect(record([]).planSource).toBe("unbound");
  expect(prior([])).toMatchObject({ recorded: false, verdict: "PENDING" });
  put("plan.md", "核验\n");
  save("plan");
  const c = pin();
  review(c.candidateId, "R");
  expect(integrate().fail.join()).toContain("plan-mismatch:");
  const revision = record(plan).routeRevision;
  expect(prior(plan).recorded).toBe(true);
  expect(integrate().ok).toBe(false);
  review(c.candidateId, "R");
  put("plan.md", "unstaged");
  expect(integrate("start").ok).toBe(true);
  expect(integrate(c.headSha).fail.join()).toContain("review-base-mismatch");
  for (const op of ["change", "rename", "delete", "restore"]) {
    if (op === "change") put("plan.md", "核验 \n");
    if (op === "rename") git("mv", "plan.md", "new.md");
    if (op === "delete") git("rm", "new.md");
    if (op === "restore") put("plan.md", "核验\n");
    save(op);
    review(pin().candidateId, "S");
    const gate = integrate(base);
    expect(gate.ok).toBe(op === "restore");
    if (!gate.ok) expect(gate.fail.join()).toContain("plan-mismatch:T");
  }
  expect(record(plan).routeRevision).toBe(revision);
}, 20000);

test("explicit HEAD and legacy reviews cannot authorize another base or amended commit", () => {
  for (const legacy of flags) {
    const { ctx, git, save, put, pin, base, integrate } = repo();
    git("switch", "-qc", "work");
    put("x", "x");
    const head = save("one"),
      reviewerSession = "R",
      candidateId = pin().candidateId;
    const r = openReview({
      ...ctx,
      candidateId,
      reviewerSession,
      baseSha: "HEAD",
    });
    const reviewId = r.reviewId!;
    expect(
      signReview({ ...ctx, reviewId, reviewerSession, verdict: "PASS" }).ok,
    ).toBe(true);
    if (legacy) {
      const db = new Database(join(ctx.stateDir, "state.sqlite"));
      try {
        db.query("DELETE FROM review_meta WHERE review_id=?").run(reviewId);
      } finally {
        db.close();
      }
    }
    expect(integrate(head).ok).toBe(true);
    expect(integrate(base).fail.join()).toContain("review-base-mismatch");
    git("commit", "--amend", "-qm", "two");
    expect(integrate(head).fail.join()).toContain("review-head-mismatch");
  }
}, 15000);

test("handoff follows retained contributions through rewrites but not independent reuse", () => {
  for (const bound of flags) {
    const { ctx, git, base, save, put, pin, review, route, integrate, push } =
      repo();
    git("switch", "-qc", "work");
    if (bound) route("T");
    const common =
      'import {money} from "./money";\nfunction price(input,total){\nif (!input) return null;\nif (!total) return null;\n';
    put("price.ts", common + "return money(total);}");
    save("author A");
    const a = pin();
    const reviewId = review(a.candidateId, "R", "FAIL");
    put("tax.ts", "export const tax=amount=>amount*0.3;");
    expect(
      handoffReview({ ...ctx, reviewId, reason: "tax", preserveFail: true }),
    ).toMatchObject({ disqualified: true, preservedVerdict: "FAIL" });
    const open = (candidateId: string, reviewerSession: string) =>
      openReview({ ...ctx, candidateId, reviewerSession, baseSha: base });
    for (const id of [a.candidateId, pin("B").candidateId])
      expect(open(id, "R").error).toContain("disqualified");
    const second = save("B adds tax");
    for (const change of ["successor", "amend", "squash", "rebase"]) {
      if (change === "amend") git("commit", "--amend", "-qm", "message only");
      if (change === "squash") {
        git("switch", "-qc", "combined", base);
        git("merge", "--squash", "work");
        git("mv", "tax.ts", "cost.ts");
        save("combined");
        git("branch", "-m", "work", "original");
        git("branch", "-m", "work");
      }
      if (change === "rebase") {
        git("switch", "main");
        put("parallel.test.ts", "expect(1).toBe(1);");
        save("parallel");
        git("switch", "work");
        git("rebase", "main");
      }
      const b = pin("B");
      expect(
        git(
          "show",
          "HEAD:" +
            (change === "squash" || change === "rebase" ? "cost.ts" : "tax.ts"),
        ),
      ).toContain("amount*0.3");
      for (const who of bound ? ["A", "B"] : ["B"])
        expect(open(b.candidateId, who).error).toContain("author");
      expect(open(b.candidateId, "R").error).toContain("disqualified");
      expect(open(b.candidateId, "C").ok).toBe(true);
      if (bound) expect(integrate("main").fail.join()).toContain(reviewId);
      if (change === "amend") {
        expect(b.headSha).not.toBe(second);
        if (!bound) continue;
        git("branch", "alias");
        for (const ref of ["HEAD", b.headSha, "refs/heads/alias"])
          expect(push(b.headSha, ref).fail?.join()).toContain(reviewId);
      }
    }
    if (!bound) continue;
    for (const name of ["price.ts", "other.ts"]) {
      git("switch", "-qc", "other-" + name, base);
      route(name);
      put(name, common + "return money(total+1);}");
      save(name);
      review(pin("Z").candidateId, "R");
      expect(integrate().ok).toBe(true);
    }
  }
}, 30000);

test("receipts follow the landed object across worktrees and repeated observations", () => {
  const { ctx, root, git, put, base, save, pin, review, route } = repo();
  const taskId = "landed",
    other = join(root, "other");
  git("switch", "-qc", "feature");
  route(taskId);
  put("tax.ts", "export const rate=0.3;");
  const landed = save("rate");
  const { candidateId } = pin();
  review(candidateId, "R");
  git("worktree", "add", "-qb", "other", other, base);
  git("-C", other, "commit", "-qm", "unrelated", "--allow-empty");
  const receipt = (cwd: string, sha: string) =>
    reconcile({ ...ctx, cwd, taskId, candidateId, landed: sha });
  for (const cwd of [ctx.cwd, other])
    expect(receipt(cwd, landed).error).toBe("target-readback-mismatch");
  git("switch", "main");
  git("merge", "--ff-only", "feature");
  const first = receipt(other, landed);
  expect(first).toMatchObject({
    ok: true,
    remaining: [],
    receipt: { landed, tree: git("rev-parse", "main^{tree}") },
  });
  for (const cwd of [ctx.cwd, other]) {
    expect(receipt(cwd, base).error).toBe("target-readback-mismatch");
    expect(receipt(cwd, landed)).toMatchObject({
      repeated: true,
      receipt: JSON.parse(JSON.stringify(first.receipt)),
    });
  }
}, 15000);

test("health and closure distinguish missing checks, disabled hooks, stale inputs and reminders", () => {
  const { ctx, env, put, hooks, cli, report, base } = repo();
  env.DEVNORM_STATE_DIR = "";
  cli(["health", "open", "--cycle", "c"]);
  const sub = join(ctx.cwd, ".devnorm", "nested");
  mkdirSync(sub);
  for (const [i, cwd] of [ctx.cwd, sub, join(ctx.cwd, ".devnorm")].entries()) {
    const finding = cli([
      "health",
      "finding",
      "--cwd",
      cwd,
      "--cycle",
      "c",
      "--class",
      "drift",
      "--summary",
      "repeat",
    ]);
    expect(finding).toMatchObject({
      classOccurrences: i + 1,
      requiresPrevention: i > 0,
    });
  }
  for (const failed of flags)
    for (const missing of flags) {
      const cmds = [
        failed ? "false" : "true",
        missing ? join(ctx.cwd, "absent") : "true",
      ];
      put(
        config,
        JSON.stringify({
          hooksInstalled: missing,
          healthCmds: cmds.map((program, i) => ({
            name: "cmd" + i,
            cmd: [program],
          })),
        }),
      );
      const status = failed ? "failed" : missing ? "partial" : "passed";
      expect(runHealthChecks({ cwd: join(ctx.cwd, ".devnorm") })).toMatchObject(
        {
          ok: true,
          report: {
            status,
            notRunCount: Number(missing),
            failedCount: Number(failed),
          },
        },
      );
      for (const hook of hooks) {
        chmodSync(join(ctx.cwd, hook), missing ? 0o644 : 0o755);
        const audit = auditProject(ctx);
        if (!audit.ok) throw new Error(audit.error);
        expect(
          audit.report.uncovered.some((g) =>
            g.startsWith("config-hooksInstalled-mismatch"),
          ),
        ).toBe(missing);
        expect(report(base, Number(failed))).toMatchObject({
          hooksActuallyInstalled: !missing,
          deliveryVerdict: failed || missing ? "fail" : "pass",
        });
        expect(report(base, Number(failed), ["host"])).toMatchObject({
          deliveryVerdict: failed ? "fail" : "pending",
        });
        chmodSync(join(ctx.cwd, hook), 0o755);
      }
    }
  expect(report("a".repeat(40))).toMatchObject({
    headMatches: false,
    deliveryVerdict: "fail",
  });
  const [bin, ...args] = cursor.hooks.onStop.split(" ");
  expect(bin).toBe("dn");
  for (const payload of ["", "{}", '{"exit":1}']) {
    const reminder = cli(args, payload);
    expect(reminder).toMatchObject({ hook: "stop", ok: true });
    expect(reminder).not.toHaveProperty("deliveryVerdict");
  }
}, 15000);

test("verification cache binds clean Git state and resolved target on each invocation", async () => {
  const {
    ctx: { cwd },
    put,
    git,
    save,
  } = repo();
  const source = join(import.meta.dir, "..");
  for (const file of [
    "package.json",
    "tsconfig.json",
    ".bun-version",
    "bun.lock",
    "spec.lock.json",
    "spec",
    "kit",
    "vendor",
    "delivery/licenses",
    "standard",
    "templates",
    "docs",
    "verification",
    "evals",
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
    "AGENTS.md",
    "SECURITY.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "THIRD_PARTY_NOTICES.md",
    "scripts",
    "src",
  ])
    cpSync(join(source, file), join(cwd, file), {
      recursive: true,
      filter: (p) => !p.endsWith("/.lake"),
    });
  symlinkSync(join(source, "node_modules"), join(cwd, "node_modules"));
  put(".gitignore", "/node_modules/\n/.cache/\n");
  mkdirSync(join(cwd, "tests"));
  const smoke =
    'import { expect, test } from "bun:test";\n\ntest("ok", () => {\n  expect(1).toBe(1);\n});\n';
  put("tests/smoke.test.ts", smoke);
  const probe = "src/probe.ts",
    original = "export const n: number = 1;\n";
  put(probe, original);
  const head = save("source");
  const guardBase = "target";
  git("branch", guardBase);
  const verify = () => runVerify(cwd, { guardBase });
  const initial = await verify();
  expect(initial.steps.filter((s) => !s.ok)).toEqual([]);
  expect(initial).toMatchObject({
    cached: false,
    cleanWorkingTree: true,
    guardBase: head,
  });
  expect((await verify()).cached).toBe(true);
  const cache = () => readdirSync(join(cwd, ".cache", "verify")).sort();
  for (const staged of flags) {
    if (staged) {
      put(probe, 'export const n: number = "broken";\n');
      git("add", probe);
    }
    put(probe, "export const n: number = 2;\n");
    expect(await verify()).toMatchObject({
      cached: false,
      ok: true,
      cleanWorkingTree: false,
      tree: git("write-tree"),
    });
    expect(cache()).toEqual([initial.key + ".json"]);
  }
  put(probe, original);
  git("add", probe);
  for (const addsTest of flags) {
    git("switch", guardBase);
    put(
      addsTest ? "tests/extra.test.ts" : "notes.md",
      addsTest ? smoke : "note",
    );
    const moved = save("advance");
    git("switch", "main");
    const check = await verify();
    expect(check).toMatchObject({
      guardBase: moved,
      sourceCommit: head,
      cached: false,
      ok: !addsTest,
    });
    expect(check.key).not.toBe(initial.key);
    expect(cache().includes(check.key + ".json")).toBe(!addsTest);
    if (addsTest)
      expect(
        check.steps.find((s) => s.id === "check:test-guard")?.detail,
      ).toContain("delete-or-rename:tests/extra.test.ts");
  }
}, 60000);

test("renaming a path retains source and destination policy without double counting files", () => {
  for (const [from, to, sensitive] of [
    ["spec", "docs", true],
    ["docs", "standard", true],
    ["docs", "other", false],
  ] as const) {
    const { ctx, git, put, save } = repo();
    for (const dir of [from, to]) mkdirSync(join(ctx.cwd, dir));
    const name = "价\n格.lean";
    put(from + "/" + name, "definition");
    save("source");
    git("mv", from + "/" + name, to + "/" + name);
    for (const detect of ["true", "false", "copies"]) {
      git("config", "diff.renames", detect);
      git("config", "diff.relative", "true");
      const input = {
        cwd: join(ctx.cwd, ".devnorm"),
        task: "Move definition",
        diffBase: "HEAD",
        direct: true,
      };
      for (const route of [evaluateRoute(input), evaluateRouteStrict(input)])
        expect(route).toMatchObject({
          class: sensitive ? "formal" : "direct",
          prior_review: sensitive,
        });
    }
  }
  const { ctx, git, put, save } = repo();
  for (let i = 0; i < 13; i++) put("old-" + i + ".md", String(i));
  save("docs");
  for (let i = 0; i < 13; i++) {
    git("mv", "old-" + i + ".md", "new-" + i + ".md");
    if (i < 11) continue;
    for (const detect of flags) {
      git("config", "diff.renames", String(detect));
      expect(
        evaluateRouteStrict({
          ...ctx,
          task: "rename",
          direct: true,
          diffBase: "HEAD",
        }),
      ).toMatchObject({
        class: i === 11 ? "direct" : "formal",
        signals: i === 11 ? [] : ["large-diff:13-files"],
      });
    }
  }
}, 15000);

test("affected checks include the origin of moved code and never target vanished tests", () => {
  const { ctx, git, put, save } = repo();
  for (const dir of ["tests", "docs", "src/guard"])
    mkdirSync(join(ctx.cwd, dir), { recursive: true });
  put("tests/moved.test.ts", "test('a',()=>{})");
  put("tests/kept.test.ts", "test('b',()=>{})");
  put("src/guard/check.ts", "export const testFile=1");
  save("original");
  git("mv", "src/guard/check.ts", "docs/check.ts");
  put("tests/moved.test.ts", "test('a',()=>{});\n");
  for (const detect of ["true", "false", "copies"]) {
    git("config", "diff.renames", detect);
    expect(selectAffectedTests(ctx.cwd, "HEAD")).toContain(
      "./tests/guard-semantic.test.ts",
    );
  }
  git("mv", "tests/moved.test.ts", "docs/example.txt");
  for (const detect of ["true", "false", "copies"]) {
    git("config", "diff.renames", detect);
    expect(selectAffectedTests(ctx.cwd, "HEAD")).toEqual([
      "./tests/kept.test.ts",
    ]);
  }
});

test("mixed edits keep the pilot and trace regressions in affected checks", () => {
  const { ctx, put, save } = repo();
  mkdirSync(join(ctx.cwd, "scripts/eval"), { recursive: true });
  mkdirSync(join(ctx.cwd, "tests"));
  put("scripts/eval/trace.ts", "before");
  put("tests/other.test.ts", "before");
  save("before");
  put("scripts/eval/trace.ts", "after");
  put("tests/other.test.ts", "after");
  const tests = selectAffectedTests(ctx.cwd, "HEAD");
  expect(tests).toContain("./tests/context-pilot.test.ts");
  expect(tests).toContain("./tests/eval-trace.test.ts");
  expect(tests).toContain("./tests/eval-sandbox.test.ts");
  expect(tests).toContain("./tests/other.test.ts");
});

test("an entry-only edit selects the compiled Kit task continuity regression", () => {
  const { ctx, put, save } = repo();
  mkdirSync(join(ctx.cwd, "kit/router"), { recursive: true });
  put("kit/router/SKILL.md", "Register --task-id");
  save("registered");
  put("kit/router/SKILL.md", "Register");
  expect(selectAffectedTests(ctx.cwd, "HEAD")).toContain(
    "./tests/reliability-r5.test.ts",
  );
});

test("commit checks expose discovery and never run the project on pending or failed guard", () => {
  const { ctx, root, git, put, save } = repo();
  const marker = join(root, "launched");
  const original = 'test("tax",()=>expect(tax).toBe(2))';
  put(config, JSON.stringify({ commitCmd: ["touch", marker] }));
  put("tax.test.ts", original);
  save("project check");
  put("tax.e2e.ts", original);
  put("vitest.config.ts", "");
  for (const [change, verdict] of [
    [original + "; {", "pending"],
    [original.replace("test(", "test.skip(") + "; {", "fail"],
    [original, "pass"],
  ] as const) {
    put("tax.test.ts", change);
    git("add", ".");
    const result = gateCommit(ctx);
    const passed = verdict === "pass";
    expect(result).toMatchObject({
      ok: passed,
      checkStatus: passed ? "passed" : "not_run",
      quickExit: passed ? 0 : null,
      guard: {
        verdict,
        mode: "staged",
        base: "HEAD",
        discovery: {
          unguarded: ["tax.e2e.ts"],
          runnerConfigs: ["vitest.config.ts"],
        },
      },
    });
    expect(readdirSync(root).includes("launched")).toBe(passed);
    if (!passed) expect(result.fail.join()).toContain("pending");
    if (verdict === "fail") expect(result.fail.join()).toContain("new-skip");
  }
}, 15000);

test("commit distinguishes missing, unstarted, interrupted and failed checks", () => {
  const {
    ctx: { cwd },
    env,
    put,
    save,
    git,
    root,
  } = repo();
  const gate = (path = process.env.PATH) => {
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../src/dn/cli.ts"),
        "gate",
        "commit",
      ],
      { cwd, env: { ...env, PATH: path } },
    );
    const receipt = JSON.parse(run.stdout.toString());
    expect(run.exitCode).toBe(receipt.ok ? 0 : 1);
    return receipt;
  };
  put(config, "{}");
  save("no check");
  expect(gate()).toMatchObject({
    ok: true,
    checkStatus: "not_run",
    quickExit: null,
    guard: { verdict: "pass" },
  });
  put(config, "{");
  expect(gate()).toMatchObject({
    ok: false,
    checkStatus: "not_run",
    guard: { verdict: "not_run" },
  });
  const secret = "privateApprovalMarker";
  put(config, secret);
  expect(gate().error).toBe("commit-input: invalid JSON");
  const allowFile = join(root, secret);
  put(
    config,
    JSON.stringify({ allowFile, commitCmd: ["touch", join(root, "ran")] }),
  );
  save("external approval");
  for (const [raw, error] of [
    [secret, "invalid JSON"],
    ["{}", "invalid schema"],
  ] as const) {
    writeFileSync(allowFile, raw);
    const result = gate();
    expect(result).toMatchObject({
      ok: false,
      guard: { verdict: "error" },
      checkStatus: "not_run",
      quickExit: null,
      fail: ["test-guard: " + error],
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  mkdirSync(allowFile + "-dir");
  put(config, JSON.stringify({ allowFile: allowFile + "-dir" }));
  save("unreadable approval");
  expect(gate().fail).toEqual(["test-guard: file unavailable"]);
  expect(readdirSync(root)).not.toContain("ran");
  put(config, JSON.stringify({ commitCmd: ["false"] }));
  save("failing check");
  put("tax.e2e.ts", "");
  git("add", ".");
  writeFileSync(join(root, "tar"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const isolated = gate(root + ":" + process.env.PATH);
  expect(isolated).toMatchObject({
    ok: false,
    checkStatus: "not_run",
    quickExit: null,
    guard: { verdict: "pass", discovery: { unguarded: ["tax.e2e.ts"] } },
  });
  expect(isolated.fail.join()).toContain("tar extract failed");
  expect(gate()).toMatchObject({
    ok: false,
    checkStatus: "failed",
    quickExit: 1,
  });
  put(config, JSON.stringify({ commitCmd: ["./no-such-check"] }));
  save("missing executable");
  expect(gate()).toMatchObject({
    ok: false,
    checkStatus: "not_run",
    quickExit: null,
  });
  put(config, JSON.stringify({ commitCmd: ["sh", "-c", "kill -TERM $$"] }));
  save("interrupted check");
  expect(gate()).toMatchObject({ ok: false, checkStatus: "interrupted" });
}, 15000);
