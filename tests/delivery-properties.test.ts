import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import spec from "../spec/generated/spec.json";
import {
  checkBudget,
  grantBudgetAuthority,
  initBudget,
  reserveBudget,
  settleBudget,
  topupBudget,
} from "../src/dn/budget.ts";
import { initProjectHarness } from "../src/dn/init.ts";
import { openStateDb } from "../src/dn/state.ts";
import { runKitEval } from "../src/eval/kit-eval.ts";
import { buildKit } from "../src/kit/build.ts";
import { estimateTokens } from "../src/kit/cards.ts";
import { git, gitOrThrow } from "../src/shared/git.ts";
import { classifyTlcResult } from "../src/spec/sync.ts";

const root = join(import.meta.dir, "..");
function sandbox() {
  const cwd = mkdtempSync(join(tmpdir(), "dn-delivery-"));
  const stateDir = join(cwd, "state");
  const env = {
    ...process.env,
    HOME: cwd,
    TMPDIR: cwd,
    DEVNORM_STATE_DIR: stateDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--no-install", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
  return {
    cwd,
    stateDir,
    env,
    run,
    [Symbol.dispose]: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

test("TLC exceptions and timeouts dominate even a matching violation", () => {
  for (const protocol of spec.protocols)
    for (const expectedInvariant of protocol.invariants) {
      for (const status of [0, 12, 13, 255])
        for (const fault of ["", "ConfigFileException", "timeout"]) {
          const out = classifyTlcResult({
            mode: "mutation",
            expectedInvariant,
            status,
            signal: null,
            invariants: protocol.invariants,
            properties: protocol.properties,
            stderr: fault,
            stdout: "Invariant " + expectedInvariant + " is violated.",
            error:
              fault === "timeout"
                ? Object.assign(new Error(), { code: "ETIMEDOUT" })
                : undefined,
          });
          expect(out.ok).toBe(status === 12 && !fault);
          if (fault)
            expect(out.kind).toBe(
              fault === "timeout" ? "timeout" : "config_or_runtime_error",
            );
        }
    }
});

test("tree verification runs both ordinary and release tests and reports the failing case", () => {
  using box = sandbox();
  const { cwd, run } = box;
  for (const item of [
    "package.json",
    "node_modules",
    "spec",
    "spec.lock.json",
    "src",
    "kit",
    "delivery",
    "docs",
    "standard",
    "verification",
    "vendor",
    "templates",
    "LICENSE",
    "SECURITY.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "AGENTS.md",
  ])
    symlinkSync(join(root, item), join(cwd, item));
  mkdirSync(join(cwd, "scripts/kit"), { recursive: true });
  symlinkSync(join(root, "scripts/eval"), join(cwd, "scripts/eval"));
  copyFileSync(
    join(root, "scripts/kit/cli.ts"),
    join(cwd, "scripts/kit/cli.ts"),
  );
  writeFileSync(
    join(cwd, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { types: ["bun"], skipLibCheck: true },
      include: ["tests"],
    }),
  );
  mkdirSync(join(cwd, "tests"));
  const consumer = "tests/reliability-r4.test.ts";
  copyFileSync(join(root, consumer), join(cwd, consumer));
  const archived = run("test", "./" + consumer, "-t", "P1-06, P2-10");
  expect(archived.status, archived.stderr).toBe(0);
  expect(archived.stderr).toContain("1 pass");
  rmSync(join(cwd, consumer));
  const names = ["kit-build-release", "ordinary"];
  for (const failing of [...names, null]) {
    for (const name of names)
      writeFileSync(
        join(cwd, "tests", name + ".test.ts"),
        'import {expect,test} from "bun:test";test("' +
          name +
          '",()=>{console.error("X".repeat(6000));expect(1).toBe(' +
          (name === failing ? 2 : 1) +
          ")});",
      );
    const child = run(
      "-e",
      'import {runCheckedStep} from "./src/shared/diagnostic.ts";console.log(JSON.stringify(runCheckedStep("isolated",[process.execPath,"--no-install","scripts/kit/cli.ts","verify","--tree-only","--skip-format"],process.cwd())))',
    );
    expect(child.status, child.stderr).toBe(0);
    const { exit, detail }: { exit: number; detail: string } = JSON.parse(
      child.stdout,
    );
    expect(exit, detail).toBe(failing ? 1 : 0);
    if (failing) {
      expect(detail).toContain("tests:tree exit=1");
      expect(detail).toContain("(fail) " + failing);
      expect(readFileSync(detail.split("\n")[0]!, "utf8")).toContain(
        "X".repeat(100),
      );
    }
  }
}, 30000);

test("caller state survives the original cleanup regression", () => {
  using box = sandbox();
  const { env, run } = box;
  for (const name of ["sentinel", "外部 文件"]) {
    const stateDir = join(box.cwd, name);
    env.DEVNORM_STATE_DIR = stateDir;
    mkdirSync(stateDir);
    const file = join(stateDir, "keep");
    writeFileSync(file, name);
    const r = run(
      "test",
      join(import.meta.dir, "reliability-v14x.test.ts"),
      "-t",
      "state dir normalizes",
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("1 pass");
    expect(readFileSync(file, "utf8")).toBe(name);
  }
}, 30000);

test("budget replays preserve the grant scope, cause and exact credit", () => {
  using box = sandbox();
  const { cwd, stateDir } = box;
  for (const [command, flag] of [
    ["init", "--cap"],
    ["reserve", "--cost"],
    ["topup", "--amount"],
  ] as const) {
    const r = box.run(
      join(root, "src/dn/cli.ts"),
      "budget",
      command,
      "--task",
      "demo",
      flag,
    );
    expect(r.status, r.stderr).toBe(2);
    expect(JSON.parse(r.stdout).error).toBe("missing-value:" + flag);
  }
  for (const [i, scope] of (["task", "once", "once"] as const).entries()) {
    const task = { cwd, stateDir, taskId: String(i) };
    const eventId = "grant" + i;
    const grant = {
      ...task,
      eventId,
      scope,
      cause: i === 2 ? "\t税 " : undefined,
    };
    expect(initBudget({ ...task, cap: 0, authorized: false }).ok).toBe(true);
    expect(grantBudgetAuthority(grant)).toMatchObject({
      ok: true,
      deduped: false,
    });
    for (const change of [
      { taskId: "0" },
      { scope: "task" as const, cause: undefined },
      { scope: "once" as const, cause: "税" },
      { cause: "  " },
    ]) {
      const next = { ...grant, ...change };
      const same =
        next.taskId === task.taskId &&
        next.scope === scope &&
        next.cause?.trim() === grant.cause?.trim();
      expect(grantBudgetAuthority(next).ok).toBe(same);
    }
    const reserve = (cause: string) =>
      reserveBudget({ ...task, cause, opId: cause });
    expect(reserve(" 税 ")).toMatchObject({ error: "budget-exhausted" });
    const credit = { ...task, eventId: "credit" + i, amount: 3 };
    for (const amount of [Infinity, Number.MAX_SAFE_INTEGER + 1, -1, 0, 0.5]) {
      expect(topupBudget({ ...credit, amount }).ok).toBe(false);
      expect(initBudget({ ...task, cap: amount, authorized: true }).ok).toBe(
        amount === 0,
      );
      expect(
        reserveBudget({ ...task, cause: "税", opId: "bad", cost: amount }),
      ).toMatchObject({ error: "invalid-reserve-args" });
    }
    expect(topupBudget(credit)).toMatchObject({ ok: true, deduped: false });
    for (const change of [{}, { amount: 4 }, { eventId }, { taskId: "0" }]) {
      const next = { ...credit, ...change };
      const same =
        next.taskId === task.taskId &&
        next.amount === 3 &&
        next.eventId === credit.eventId;
      expect(topupBudget(next)).toMatchObject(
        same
          ? { ok: true, deduped: true }
          : { error: "topup-event-id-conflict" },
      );
    }
    if (grant.cause)
      expect(reserve("other")).toMatchObject({ error: "not-authorized" });
    expect(reserve("税")).toMatchObject({ spent: 1, reserved: true });
    expect(settleBudget({ ...task, cause: "　税", status: "closed" }).ok).toBe(
      true,
    );
    expect(grantBudgetAuthority(grant)).toMatchObject({
      ok: true,
      deduped: true,
    });
    expect(reserve(" 税 ")).toMatchObject({
      existingOpId: "税",
      deduped: true,
    });
    expect(reserve("other").ok).toBe(scope === "task");
    expect(checkBudget(task)).toMatchObject({
      cap: 3,
      spent: scope === "task" ? 2 : 1,
      pendingOnceGrants: 0,
    });
  }
});

test("legacy causes either identify one original operation or leave the ledger untouched", () => {
  using box = sandbox();
  const { cwd, stateDir } = box;
  const db = openStateDb(cwd, stateDir);
  try {
    for (const raw of [" tax ", "\ttax\n", "　tax"])
      for (const collision of [false, true])
        for (const first of ["reserve", "settle"]) {
          const taskId = raw + collision + first,
            task = { cwd, stateDir, taskId, cause: "tax" };
          const keys = collision ? [raw, "tax"] : [raw];
          db.query("INSERT INTO budget_balances VALUES (?,5,?,1,'old')").run(
            taskId,
            keys.length,
          );
          for (const cause of keys)
            db.query(
              "INSERT INTO budget_reservations (task_id, cause, op_id, status) VALUES (?,?,?,'reserved')",
            ).run(taskId, cause, "old" + cause);
          const rows = () =>
            db
              .query(
                "SELECT * FROM budget_causes WHERE task_id=? ORDER BY cause",
              )
              .all(taskId);
          const before = rows();
          const reserve = () => reserveBudget({ ...task, opId: "new" });
          const settle = () => settleBudget({ ...task, status: "closed" });
          for (const action of first === "reserve"
            ? [reserve, settle, reserve]
            : [settle, reserve, settle]) {
            expect(action()).toMatchObject(
              collision
                ? { error: "ambiguous-legacy-budget-cause" }
                : action === reserve
                  ? { deduped: true, existingOpId: "old" + raw }
                  : { ok: true, opId: "old" + raw },
            );
          }
          expect(checkBudget(task)).toMatchObject({ spent: keys.length });
          if (collision) expect(rows()).toEqual(before);
        }
    for (const [cap, spent] of [
      [Infinity, 0],
      [2, Infinity],
      [1, 2],
      [2, -1],
      [2, 1.5],
    ] as const) {
      const taskId = String([cap, spent]),
        task = {
          cwd,
          stateDir,
          taskId,
          cause: "tax",
          opId: "op",
          eventId: taskId,
        };
      db.query("INSERT INTO budget_balances VALUES (?,?,?,1,'old')").run(
        taskId,
        cap,
        spent,
      );
      for (const attempt of [
        initBudget({ ...task, cap: 2, authorized: true }),
        checkBudget(task),
        grantBudgetAuthority({ ...task, scope: "once" }),
        reserveBudget(task),
        settleBudget({ ...task, status: "closed" }),
        topupBudget({ ...task, amount: 1 }),
      ])
        expect(attempt).toMatchObject({ error: "corrupted-budget-row" });
      expect(
        db.query("SELECT cap,spent FROM budgets WHERE task_id=?").get(taskId),
      ).toEqual({ cap, spent });
    }
  } finally {
    db.close();
  }
});

test("upgrades keep unrelated settings and the pinned hook checks first and subsequent pushes", async () => {
  using box = sandbox();
  const cwd = join(box.cwd, "repo"),
    remote = join(box.cwd, "bare");
  const env = { ...box.env, PATH: box.cwd + ":" + process.env.PATH };
  mkdirSync(join(cwd, ".devnorm"), { recursive: true });
  const g = (...args: string[]) => gitOrThrow(args, { cwd, env }).trim();
  g("init", "-b", "main");
  g("config", "user.name", "Test");
  g("config", "user.email", "test@example.invalid");
  const policy = join(cwd, ".devnorm/config.json");
  const old = {
    quickCmd: ["true"],
    fullCmd: ["test", "-f", "verified"],
    roles: { design: { tier: "deep" } },
  };
  writeFileSync(policy, JSON.stringify(old));
  g("add", ".");
  g("commit", "-m", "old");
  g("clone", "--bare", ".", remote);
  g("switch", "-c", "feature");
  const dnBin = join(box.cwd, "kit/skills/devnorm/bin/dn");
  await buildKit(root, {
    version: "1.4.1",
    dirty: true,
    outDir: join(box.cwd, "kit"),
  });
  writeFileSync(join(box.cwd, "dn"), "process.exit(0)", { mode: 0o755 });
  const hook = join(cwd, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const patch of [
    { fixCmd: "echo fix" },
    { quickCmd: "echo quick" },
    { targetBranches: ["main", "stable"] },
  ]) {
    writeFileSync(policy, JSON.stringify(old));
    const result = initProjectHarness({
      cwd,
      dnBin,
      updateConfig: true,
      ...patch,
    });
    expect(result.skippedHooks?.map((h) => h.hook)).toEqual(["pre-commit"]);
    expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nexit 0\n");
    expect(JSON.parse(readFileSync(policy, "utf8"))).toMatchObject({
      ...old,
      targetBranches: ["main"],
      ...Object.fromEntries(
        Object.entries(patch).map(([k, v]) => [
          k,
          typeof v === "string" ? v.split(" ") : v,
        ]),
      ),
    });
  }
  const push = () =>
    git(["push", "--atomic", remote, "HEAD:main"], { cwd, env });
  const observed = () => g("--git-dir=" + remote, "rev-parse", "main");
  for (const valid of [false, true, false, true]) {
    if (valid) writeFileSync(join(cwd, "verified"), "yes");
    else rmSync(join(cwd, "verified"), { force: true });
    g("add", ".");
    g("commit", "-m", "change");
    const before = observed();
    const result = push();
    if (!valid)
      expect(result.stderr + result.stdout).toContain(
        "target-push-fullCmd-failed",
      );
    expect(result.code, result.stderr).toBe(valid ? 0 : 1);
    expect(observed()).toBe(valid ? g("rev-parse", "HEAD") : before);
  }
}, 30000);

test("compiled Kit matches documented route examples, proofs and per-scenario text budgets", async () => {
  using box = sandbox();
  const { env } = box;
  const cwd = join(box.cwd, "project");
  mkdirSync(cwd);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--no-install", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
  const outDir = join(box.cwd, "kit");
  const kit = await buildKit(root, {
    outDir,
    version: "1.4.1",
    dirty: false,
    sourceCommit: "1".repeat(40),
    sourceTree: "2".repeat(40),
  });
  const read = (f: string) => readFileSync(join(outDir, f), "utf8");
  const readme = read("README.md");
  expect(readme).toContain(
    spec.verifiedTheorems.length + " audited Lean 4 theorems",
  );
  const dn = join(outDir, "skills/devnorm/bin/dn");
  const g = (...args: string[]) => gitOrThrow(args, { cwd, env }).trim();
  g("init", "-b", "main");
  g("config", "user.email", "docs@example.invalid");
  g("config", "user.name", "Reader");
  const init = run(
    dn,
    "init",
    "--project-id",
    "demo",
    "--state-dir",
    box.stateDir,
    "--target-branch",
    "main",
    "--quick",
    "bun test",
    "--full",
    "bun test",
  );
  expect(init.status, init.stdout + init.stderr).toBe(0);
  writeFileSync(
    join(cwd, "smoke.test.ts"),
    'import {test,expect} from "bun:test"; test("ok",()=>expect(2).toBe(2));',
  );
  g("add", ".devnorm", "smoke.test.ts");
  g("commit", "-m", "base");
  const base = g("rev-parse", "main");
  g("switch", "-c", "feature");
  writeFileSync(join(cwd, "plan.md"), "demo");
  const router = "skills/devnorm/SKILL.md";
  for (const file of [router, "skills/devnorm/cards/close.md"]) {
    const doc = read(file);
    expect(doc).not.toContain("dn gate release");
    expect(doc.match(/dn report check[^`]+/g)).toEqual([
      expect.stringContaining("--file report.json"),
    ]);
  }
  for (const doc of [
    readme,
    ...["README.md", "README.zh-CN.md", "templates/项目接入.md"].map((f) =>
      readFileSync(join(root, f), "utf8"),
    ),
  ]) {
    const examples = [
      ...doc
        .replace(/\\\n\s*/g, " ")
        .matchAll(
          /dn route --task "([^"]+)" (--(?:direct|core-product|task-id)[^`\n]*)/g,
        ),
    ];
    expect(examples).toHaveLength(2);
    for (const [i, example] of examples.entries()) {
      const cli = run(
        dn,
        "route",
        "--task",
        example[1]!,
        ...example[2]!.trim().split(/\s+/),
      );
      expect(cli.status, cli.stdout + cli.stderr).toBe(0);
      expect(JSON.parse(cli.stdout)).toMatchObject({
        class: i ? "formal" : "direct",
        prior_review: !!i,
        taskRoutePersisted: !!i,
      });
    }
  }
  const values: Record<string, string> = { BASE_SHA: base };
  const example = (command: string, status = 0) => {
    const line = readme
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.startsWith("dn " + command + " "));
    expect(line, command).toBeDefined();
    const args = line!
      .slice(3)
      .replace(/"\$(\w+)"/g, (_, key) => values[key]!)
      .split(/\s+/);
    const response = run(dn, ...args);
    expect(response.status, response.stdout + response.stderr).toBe(status);
    return JSON.parse(response.stdout);
  };
  example("review prior");
  writeFileSync(join(cwd, "app.ts"), "export const result = 2;");
  g("add", "plan.md", "app.ts");
  g("commit", "-m", "implementation");
  values.CID = example("candidate pin").candidateId;
  values.RID = example("review open").reviewId;
  const headSha = g("rev-parse", "HEAD");
  const reportFile = join(cwd, "report.json");
  for (const signed of [false, true]) {
    if (signed) example("review sign");
    const gate = example("gate integrate", signed ? 0 : 1);
    if (!signed) expect(gate.fail.join(" ")).toMatch(/review/i);
    for (const uncovered of signed ? [["host hook"], []] : [[]]) {
      writeFileSync(
        reportFile,
        JSON.stringify({
          headSha,
          verified: [{ check: "smoke", exit: 0 }],
          unrun: [],
          uncovered,
          gaps: [],
        }),
      );
      expect(example("report check")).toMatchObject({
        hooksActuallyInstalled: true,
        deliveryVerdict: signed && !uncovered.length ? "pass" : "pending",
      });
    }
  }
  const incomplete = run(dn, "route", "--task", "summary");
  expect(incomplete.status).toBe(2);
  expect(JSON.parse(incomplete.stdout).error).toBe("incomplete-route-facts");
  const tokens = (files: string[]) =>
    files.reduce((total, file) => total + estimateTokens(read(file)), 0);
  const card = (c: string) => "skills/devnorm/cards/" + c + ".md";
  const report = runKitEval(root);
  for (const sc of report.scenarios)
    expect(sc.taskTokens, sc.id).toBe(
      tokens([router, ...sc.loadedCards.map(card)]),
    );
  const cards = readdirSync(join(outDir, "skills/devnorm/cards")).map(
    (f) => "skills/devnorm/cards/" + f,
  );
  expect(report.tokenStats.fullKitTokens).toBe(tokens([router, ...cards]));
  expect(kit.stats.agentReachableTokens).toBe(
    tokens([
      ...cards,
      ...readdirSync(join(outDir, "skills")).map(
        (f) => "skills/" + f + "/SKILL.md",
      ),
    ]),
  );
}, 30000);

test("standalone skill registers the exact plan only after missing facts and file are supplied", async () => {
  using box = sandbox();
  const cwd = join(box.cwd, "project");
  mkdirSync(cwd);
  const outDir = join(box.cwd, "kit");
  await buildKit(root, { outDir, version: "1.4.1", dirty: true });
  const bin = join(box.cwd, "devnorm/bin/dn");
  renameSync(join(outDir, "skills/devnorm"), join(box.cwd, "devnorm"));
  rmSync(outDir, { recursive: true });
  const env = { ...box.env, PATH: "/usr/bin:/bin" };
  const git = (...args: string[]) => gitOrThrow(args, { cwd, env });
  git("init", "-b", "task");
  const route = (task: string, ...args: string[]) => {
    const p = spawnSync(
      process.execPath,
      ["--no-install", bin, "route", "--task", task, ...args],
      { cwd, env, encoding: "utf8" },
    );
    return { ...JSON.parse(p.stdout), exit: p.status };
  };
  const task = "Change checkout";
  const register = () =>
    route(task, "--core-product", "--task-id", "T1", "--plan-file", "plan.md");
  expect(route(task)).toMatchObject({
    exit: 2,
    error: "incomplete-route-facts",
  });
  expect(register()).toMatchObject({
    exit: 2,
    error: "plan-file-not-found:plan.md",
  });
  expect(register()).toMatchObject({
    taskRoutePersisted: false,
    nextAction: expect.stringContaining("dn handoff"),
  });
  const db = openStateDb(cwd, box.stateDir);
  const rows = () =>
    db
      .query("SELECT task_id, route_revision, plan_sha256 FROM task_routes")
      .all();
  try {
    expect(rows()).toEqual([]);
    writeFileSync(join(cwd, "plan.md"), "checkout");
    const sha = new Bun.CryptoHasher("sha256").update("checkout").digest("hex");
    expect(register()).toMatchObject({
      exit: 0,
      taskRoutePersisted: true,
      taskId: "T1",
      routeRevision: 1,
      planSha256: sha,
      prior_review: true,
    });
    expect(rows()).toEqual([
      { task_id: "T1", route_revision: 1, plan_sha256: sha },
    ]);
  } finally {
    db.close();
  }
  for (const [en, zh, card, flag] of [
    ["Increase button contrast", "提高按钮对比度", "ui", "--direct"],
    ["Fix button focus", "修复按钮焦点", "debug,ui", "--direct"],
    [
      "Add unit tests for a state machine",
      "给状态机增加单元测试",
      "tdd",
      "--direct",
    ],
    [
      "Production deployment timed out with lost ack",
      "生产部署超时，没收到回执",
      "incident",
      "--core-product",
    ],
    ["Staged rollout", "分批发布", "verify", "--core-product"],
    ["Update the English README", "更新英文 README", "", "--direct"],
  ] as const) {
    const a = route(en, flag),
      b = route(zh, flag);
    expect(b).toMatchObject({
      exit: 0,
      class: a.class,
      prior_review: a.prior_review,
      cards: a.cards,
    });
    if (card) expect(b.cards).toEqual(expect.arrayContaining(card.split(",")));
    else expect(b.cards).not.toContain("writing-zh");
  }
  expect(
    route("Docs", "--direct", "--language", "zh", "--area", "ui,tdd").cards,
  ).toEqual(expect.arrayContaining(["writing-zh", "ui", "tdd"]));
  for (const summary of [
    "只解释对比度",
    "Read existing unit tests",
    "只读单元测试",
  ]) {
    const advice = route(summary, "--direct");
    expect(advice.cards).not.toContain("implement");
    expect(advice.cards).not.toContain("tdd");
  }
  expect(route("Update Chinese README", "--direct").cards).toContain(
    "writing-zh",
  );
  expect(route("UI", "--direct", "--production").exit).toBe(2);
  expect(route("Ship", "--core-product", "--production").cards).toContain(
    "verify",
  );
  expect(route("test", "--direct", "--area", "made-up").exit).toBe(2);
}, 15000);
