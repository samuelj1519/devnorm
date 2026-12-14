import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOrThrow } from "../src/shared/git.ts";
import { sha256Bytes } from "../src/shared/hash.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function project() {
  const root = mkdtempSync(join(tmpdir(), "dn-repair-"));
  roots.push(root);
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const env = {
    ...process.env,
    HOME: root,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    DEVNORM_STATE_DIR: join(root, "state"),
  };
  const git = (...args: string[]) => gitOrThrow(args, { cwd, env });
  git("init", "-qb", "main");
  git("config", "user.name", "Dev");
  git("config", "user.email", "a@example.invalid");
  git("commit", "--allow-empty", "-qm", "base");
  git("switch", "-qc", "topic");
  writeFileSync(join(cwd, "plan.md"), "restore totals");
  const dn = [
    process.execPath,
    "--no-install",
    join(import.meta.dir, "../src/dn/cli.ts"),
  ];
  function cli(command: string, ...args: string[]) {
    const p = Bun.spawnSync([...dn, ...command.split(" "), ...args], {
      cwd,
      env,
    });
    return { ...JSON.parse(p.stdout.toString()), exit: p.exitCode };
  }
  const route = (...args: string[]) =>
    cli("route --task 订单金额不对 --task-id T1 --direct", ...args);
  const resume = () => cli("handoff --task T1 --brief").resume;
  const parallel = (attempt: string) =>
    Bun.spawn(
      [
        ...dn,
        "route",
        "--task-id",
        "T1",
        "--direct",
        "--repair",
        fact(attempt),
      ],
      { cwd, env, stdout: "pipe" },
    );
  return { cli, route, resume, parallel };
}

function fact(attempt: string, overrides: Record<string, string> = {}) {
  return JSON.stringify({
    taskId: "T1",
    behavior: "total",
    hypothesis: "rounding",
    attempt,
    candidate: sha256Bytes(attempt),
    result: "failed",
    ...overrides,
  });
}

test("risk facts select debug independently of wording, without granting write access", () => {
  const { cli } = project();
  for (const task of ["订单金额不对", "Totals differ"]) {
    const classify = (...args: string[]) =>
      cli("route --direct --task", task, ...args);
    expect(classify("--area", "debug")).toMatchObject({
      currentCards: ["debug"],
      class: "direct",
      taskRoutePersisted: false,
    });
    expect(classify("--regression")).toMatchObject({
      class: "formal",
      prior_review: false,
      currentCards: ["design", "debug"],
    });
    expect(classify("--failed-attempts", "2")).toMatchObject({
      class: "formal",
      prior_review: true,
      currentCards: ["design", "debug"],
    });
  }
  const read = cli("route --direct --task 只读订单金额 --regression");
  expect(read.cards).not.toContain("implement");
  expect(read.cards).toContain("debug");
});

test("replay, reruns and unavailable evidence leave one failure until another real repair fails", () => {
  const { route, resume } = project();
  const first = route("--repair", fact("a"));
  expect(first).toMatchObject({
    exit: 0,
    class: "direct",
    repairRecorded: true,
    repair: {
      active: [
        { behavior: "total", hypothesis: "rounding", failedAttempts: 1 },
      ],
      escalations: 0,
    },
  });
  expect(route("--repair", fact("a")).repairRecorded).toBe(false);
  for (const row of [
    fact("rerun", { candidate: sha256Bytes("a") }),
    fact("env", { result: "environment" }),
    fact("unknown", { result: "inconclusive" }),
  ]) {
    expect(route("--repair", row)).toMatchObject({
      class: "direct",
      routeRevision: first.routeRevision,
      repair: { active: first.repair.active, escalations: 0 },
    });
  }
  const second = route("--repair", fact("b"));
  expect(second).toMatchObject({
    class: "formal",
    prior_review: true,
    planSource: "unbound",
    currentCards: ["design", "debug"],
    repair: { active: [{ failedAttempts: 2 }], escalations: 1 },
  });
  expect(resume()).toMatchObject({
    action: "revise_plan",
    repair: second.repair,
    routeRevision: second.routeRevision,
  });
  expect(route()).toMatchObject({
    class: "formal",
    prior_review: true,
    routeRevision: second.routeRevision,
  });
});

test("a bad fact, a stale risk downgrade or a failed target registration never writes the repair", () => {
  const { cli, route, resume } = project();
  expect(cli("route --direct --repair", fact("a"))).toMatchObject({
    exit: 2,
    error: "repair-requires-task-id",
  });
  expect(route("--repair", fact("a"), "--diff-base", "missing").error).toBe(
    "invalid-diff-base",
  );
  expect(cli("route --task-id T1 --repair", fact("a")).error).toBe(
    "incomplete-route-facts",
  );
  for (const raw of [
    "{",
    fact("a").replace("{", '{"attempt":"other",'),
    fact("a", { candidate: "HEAD" }),
    fact("a", { behavior: " " }),
    fact("a", { hypothesis: "bad\0name" }),
    fact("a", { result: "unknown" }),
    fact("a", { taskId: "T2" }),
    fact("a", { extra: "private" }),
  ])
    expect(route("--repair", raw)).toMatchObject({
      exit: 2,
      taskRoutePersisted: false,
    });
  expect(resume()).toMatchObject({
    taskRoutePersisted: null,
    missing: ["missing-ledger"],
  });
  const first = route("--repair", fact("a"));
  expect(route("--repair", fact("a", { result: "environment" }))).toMatchObject(
    {
      error: "repair-attempt-conflict",
      taskRoutePersisted: false,
    },
  );
  expect(
    route(
      "--repair",
      fact("other", { candidate: sha256Bytes("a"), result: "recovered" }),
    ),
  ).toMatchObject({
    error: "repair-candidate-conflict",
    taskRoutePersisted: false,
  });
  expect(route("--repair", fact("b"), "--target-ref", "wrong").error).toBe(
    "invalid-target-ref",
  );
  expect(resume()).toMatchObject({
    routeRevision: first.routeRevision,
    repair: first.repair,
  });
  expect(cli("route --task-id T1 --core-product").prior_review).toBe(true);
  expect(route("--repair", fact("c", { hypothesis: "tax" })).error).toBe(
    "cannot-downgrade-task-route",
  );
  expect(resume().repair).toEqual(first.repair);
});

test("a second failure invalidates prior approval even when the route already required one", () => {
  const { cli, resume } = project();
  const register = (raw: string) =>
    cli(
      "route --task Totals --core-product --task-id T1 --plan-file plan.md --repair",
      raw,
    );
  const approve = () =>
    cli(
      "review prior --task T1 --plan-file plan.md --author A --reviewer D --verdict PASS",
    );
  const first = register(fact("a"));
  const old = approve();
  expect(old.recorded).toBe(true);
  expect(resume().action).toBe("implement");
  const second = register(fact("b"));
  expect(second.routeRevision).toBeGreaterThan(first.routeRevision);
  expect(resume()).toMatchObject({
    action: "prior_review",
    priorReview: {
      history: [old.priorReviewId],
      verdict: "pending",
      approvals: [],
    },
  });
  expect(approve().recorded).toBe(true);
  expect(register(fact("a")).routeRevision).toBe(second.routeRevision);
  expect(resume().priorReview.verdict).toBe("pass");
  register(fact("ok", { result: "recovered" }));
  register(fact("c"));
  register(fact("d"));
  expect(resume()).toMatchObject({
    action: "prior_review",
    repair: { escalations: 2 },
    priorReview: { verdict: "pending", approvals: [] },
  });
});

test("recovery resets only that behavior, and neither renaming nor replay can remove an escalation", () => {
  const { route, resume } = project();
  const submit = (attempt: string, overrides?: Record<string, string>) =>
    route("--repair", fact(attempt, overrides));
  submit("a");
  submit("b", { hypothesis: "tax" });
  expect(submit("c", { behavior: "change" }).class).toBe("direct");
  expect(
    submit("ok", { result: "recovered", hypothesis: "tax" }).repair.active,
  ).toEqual([
    { behavior: "change", hypothesis: "rounding", failedAttempts: 1 },
  ]);
  expect(submit("d").class).toBe("direct");
  submit("rerun", {
    candidate: sha256Bytes("ok"),
    result: "recovered",
    hypothesis: "tax",
  });
  expect(submit("e").class).toBe("formal");
  expect(submit("f", { result: "recovered" })).toMatchObject({
    class: "formal",
    prior_review: true,
    signals: ["repair-escalation-retained"],
  });
  expect(submit("g", { behavior: "renamed" }).prior_review).toBe(true);
  expect(route("--failed-attempts", "0")).toMatchObject({
    class: "formal",
    prior_review: true,
  });
  expect(resume()).toMatchObject({
    action: "revise_plan",
    repair: {
      escalations: 1,
      active: [
        { behavior: "change", failedAttempts: 1 },
        { behavior: "renamed", failedAttempts: 1 },
      ],
    },
  });
});

test("concurrent CLI submissions serialize distinct failures and replay the same attempt once", async () => {
  const { cli, parallel, resume } = project();
  expect(cli("route --direct --task-id T1").exit).toBe(0);
  const batch = ["a", "a", "b"].map(parallel);
  const results = await Promise.all(
    batch.map(async (p) => {
      const row = await new Response(p.stdout).json();
      expect(await p.exited).toBe(0);
      return row;
    }),
  );
  expect(results.filter((row) => row.repairRecorded)).toHaveLength(2);
  expect(resume()).toMatchObject({
    action: "revise_plan",
    repair: { escalations: 1, active: [{ failedAttempts: 2 }] },
  });
});

test("a read-only task stays read-only across handoff and an omitted summary until the scope changes", () => {
  const { cli, resume } = project();
  const route = (...args: string[]) =>
    cli("route --task-id T1 --direct --regression", ...args);
  const first = route("--task", "只读订单金额");
  expect(first.cards).not.toContain("implement");
  expect(resume()).toMatchObject({
    action: "read_only",
    currentCards: ["design", "debug"],
  });
  const retry = route("--repair", fact("env", { result: "environment" }));
  expect(retry.cards).toEqual(first.cards);
  expect(retry.routeRevision).toBe(first.routeRevision);
  expect(resume()).toMatchObject({
    action: "read_only",
    summary: "只读订单金额",
  });
  expect(route("--task", "调整订单金额").routeRevision).toBeGreaterThan(
    first.routeRevision,
  );
  expect(resume().action).toBe("implement");
  expect(route("--task", "Inspect totals").cards).not.toContain("implement");
  expect(cli("budget init --task T1 --cap 2 --authorized").exit).toBe(0);
  expect(cli("budget reserve --task T1 --cause write --op op-1").reserved).toBe(
    true,
  );
  expect(resume()).toMatchObject({
    action: "query_operation",
    currentCards: ["incident"],
    instruction: expect.stringContaining("op-1"),
  });
}, 15000);

test("an unavailable check retains the approved scope and omitted specialists, explicit changes need review", () => {
  const { cli, resume } = project();
  const route = (...args: string[]) =>
    cli("route --core-product --task-id T1", ...args);
  const first = route(
    "--task",
    "恢复订单结算",
    "--area",
    "debug,ui",
    "--language",
    "zh",
    "--plan-file",
    "plan.md",
  );
  expect(first.currentCards).toEqual([
    "design",
    "debug",
    "ui",
    "incident",
    "writing-zh",
  ]);
  expect(
    cli(
      "review prior --task T1 --plan-file plan.md --author A --reviewer D --verdict PASS",
    ).recorded,
  ).toBe(true);
  const env = route("--repair", fact("env", { result: "environment" }));
  expect(env.cards).toEqual(first.cards);
  expect(env.routeRevision).toBe(first.routeRevision);
  expect(resume()).toMatchObject({
    action: "implement",
    priorReview: { verdict: "pass" },
    currentCards: ["implement", "debug", "ui", "incident", "writing-zh"],
  });
  const changed = route("--area", "tdd", "--language", "en");
  expect(changed.currentCards).toEqual(["design", "tdd", "incident"]);
  expect(changed.routeRevision).toBeGreaterThan(first.routeRevision);
  expect(resume()).toMatchObject({
    action: "prior_review",
    priorReview: { verdict: "pending" },
  });
}, 15000);

test("an inconclusive result alone does not change the registered cards or infer a language", () => {
  const { cli } = project();
  const route = (...args: string[]) =>
    cli("route --core-product --task-id T1", ...args);
  const first = route("--task", "中文文案", "--language", "en");
  const retry = route("--repair", fact("unknown", { result: "inconclusive" }));
  expect(retry.cards).toEqual(first.cards);
  expect(retry.routeRevision).toBe(first.routeRevision);
});

test("standalone read-only clauses survive reordering without matching a read-only field name", () => {
  const { cli, resume } = project();
  for (const summary of [
    "只读调查核心订单重复释放库存的故障",
    "请调查订单故障，表现为反复释放库存。只读。",
    "Investigate the order. Read-only.",
  ]) {
    const routed = cli(
      "route --core-product --task-id T1 --area debug --task",
      summary,
    );
    expect(routed.cards).not.toContain("implement");
    expect(resume().action).toBe("read_only");
  }
  expect(
    cli("route --core-product --task-id T1 --task", "修复订单只读字段").cards,
  ).toContain("implement");
});

test("read-only instructions apply to every clause position, while property names are data", () => {
  const { cli, resume } = project();
  const check = (summary: string, readOnly: boolean) => {
    const route = cli(
      "route --direct --regression --area debug --task-id T1 --task",
      summary,
    );
    expect(route.cards.includes("implement"), summary).toBe(!readOnly);
    expect(resume().action, summary).toBe(readOnly ? "read_only" : "implement");
  };
  for (const [intent, detail] of [
    ["只读调查", "核对订单金额"],
    ["Read-only investigation", "Order totals"],
    ["只解释", "订单金额"],
  ] as const) {
    check(intent + "，" + detail, true);
    check(detail + "，" + intent + "。", true);
  }
  check("调查范围：只读模式", true);
  check("只读字段在管理员页面需要改成可编辑", false);
  check("Read-only fields should be editable", false);
}, 15000);

test("a secondary request to explain, read or inspect does not revoke an explicit edit", () => {
  const { cli, resume } = project();
  const edit = "Fix totals";
  for (const request of [
    "Explain what changed",
    "Read the report",
    "Inspect the result",
  ]) {
    for (const joiner of [" and ", ". ", ", "]) {
      const summary = edit + joiner + request + ".";
      expect(
        cli(
          "route --direct --regression --area debug --task-id T1 --task",
          summary,
        ).cards,
        summary,
      ).toContain("implement");
      expect(resume().action, summary).toBe("implement");
    }
  }
  expect(
    cli(
      "route --direct --regression --area debug --task-id T1 --task",
      edit + ". Read-only.",
    ).cards,
  ).not.toContain("implement");
  expect(resume().action).toBe("read_only");
}, 15000);
