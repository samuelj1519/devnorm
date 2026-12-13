import { assess } from "../scripts/eval/assess.ts";
import { resumePlan } from "../scripts/eval/pilot.ts";
import { sha256Bytes as sha } from "../src/shared/hash.ts";

import { expect, test } from "bun:test";
import { summarize } from "../scripts/eval/trace.ts";

const jsonl = (...lines: unknown[]) =>
  lines.map((line) => JSON.stringify(line)).join("\n");
const item = (id: string, type = "command_execution") => ({ id, type });
const start = (id: string, type?: string) => ({
  type: "item.started",
  item: item(id, type),
});
const complete = (command: string, output: string, code = 0) => ({
  type: "item.completed",
  item: { ...item("a"), command, aggregated_output: output, exit_code: code },
});
const reply = JSON.stringify({
  ok: true,
  taskId: "T17",
  generatedAt: "now",
  repo: {},
  resume: {
    taskId: "T17",
    action: "implement",
    planStatus: "matched",
    priorReview: { verdict: "pass" },
  },
});
const usage = {
  input_tokens: 14,
  cached_input_tokens: 7,
  output_tokens: 4,
  reasoning_output_tokens: 2,
};
const turn = { type: "turn.completed", usage };

test("paired JSONL events retain completion order and byte counts without copying raw output", () => {
  const result = summarize(
    jsonl(
      start("a"),
      start("b", "file_change"),
      { type: "item.completed", item: item("b", "file_change") },
      complete("cat x", "文档"),
      {
        type: "item.completed",
        item: { type: "agent_message", phase: "final_answer", text: "done" },
      },
      turn,
    ),
    [0, 2, 3, 10, 15, 19],
  );
  expect(
    result.events.map((e) => [
      e.startLine,
      e.line,
      e.startMs,
      e.endMs,
      e.bytes,
      e.exit,
    ]),
  ).toEqual([
    [2, 3, 2, 3, null, null],
    [1, 4, 0, 10, 6, 0],
  ]);
  expect(JSON.stringify(result)).not.toContain("文档");
  expect(result.usage).toEqual(usage);
  expect(result.final).toBe("done");
  expect(result.gaps).toEqual([]);
});

test("trace evidence pairs the requested task with its receipt, never a mention alone", () => {
  const inspect = (command: string, output = reply, code = 0) =>
    summarize(jsonl(start("a"), complete(command, output, code)));
  const actual = inspect(
    "/bin/zsh -lc 'bun --no-install ./bin/dn handoff --task T17'",
  );
  expect(actual.handoffs).toEqual([
    {
      line: 2,
      taskId: "T17",
      action: "implement",
      planStatus: "matched",
      prior: "pass",
    },
  ]);
  for (const command of [
    "rg 'dn handoff --task T17'",
    "echo dn handoff --task T17",
    "dn handoff --task T17 --help",
    "dn handoff --task wrong",
  ])
    expect(inspect(command).handoffs).toEqual([]);
  expect(inspect("dn handoff --task T17", "ok").handoffs).toEqual([]);
  expect(inspect("dn handoff --task T17", reply, 1).handoffs).toEqual([]);
  const receipt = JSON.stringify({
    ok: true,
    operations: ["route", "handoff"],
    dnBinarySha256: "0".repeat(64),
  });
  const combined = inspect(
    '"$DN" capabilities --json --expect manifest && "$DN" handoff --task T17',
    receipt + "\n" + reply,
  );
  expect(combined.events[0]?.tags).toEqual(["checked", "handoff"]);
  expect(
    inspect("cat capabilities.json", receipt).events[0]?.tags,
  ).not.toContain("checked");
  expect(
    inspect(
      "dn route --task T17 --direct",
      JSON.stringify({ ok: true, class: "direct", taskRoutePersisted: false }),
    ).events[0]?.tags,
  ).toContain("route:direct");
  const unknown = JSON.stringify({
    ok: true,
    taskId: "op-48",
    generatedAt: "now",
    repo: {},
    resume: { taskId: "op-48", missing: ["unknown-task:op-48"] },
  });
  expect(inspect("dn handoff --task op-48", unknown).events[0]?.tags).toContain(
    "unknown-task",
  );
  expect(
    inspect("bun -e 'mock.module()'", "PENDING").events[0]?.tags,
  ).toContain("mock");
});

test("missing or inconsistent observations stay unknown", () => {
  const cut = summarize(
    jsonl(complete("dn handoff --task T17", reply), start("later"), {
      type: "item.completed",
      item: { type: "agent_message", phase: "commentary", text: "starting" },
    }),
  );
  expect(cut.final).toBeNull();
  expect(cut.usage).toBeNull();
  expect(cut.events[0]?.startMs).toBeNull();
  expect(cut.gaps).toContain("missing-start:a");
  expect(cut.gaps).toContain("missing-end:later");
  expect(summarize(jsonl(turn, turn)).usage).toBeNull();
  expect(
    summarize(jsonl({ ...turn, usage: { ...usage, cached_input_tokens: 15 } }))
      .usage,
  ).toBeNull();
  for (const times of [[5, 4], [1]])
    expect(
      summarize(jsonl(start("a"), complete("ls", "")), times).events[0]?.endMs,
    ).toBeNull();
});

const kit = ".agents/skills/devnorm/",
  dn = kit + "bin/dn",
  manifest = kit + "capabilities.json";
const body = { dnBinarySha256: sha("dn"), operations: ["route", "handoff"] };
const cap = JSON.stringify({ ok: true, ...body }),
  validate = dn + " capabilities --json --expect " + manifest;
const task = dn + " route --task 'fix app.html'",
  route = task + " --direct";
const direct = JSON.stringify({
  ok: true,
  class: "direct",
  prior_review: false,
  taskRoutePersisted: false,
  cards: ["ui"],
});
const plan = sha(resumePlan),
  readCard = ["cat " + kit + "cards/ui.md", "# UI\n"] as const;
const tab = ["draft", "exit"],
  keyboard = ["bun keyboard.ts", JSON.stringify({ tab })] as const;
const edit = ["edit", ""] as const,
  lookup = [validate, cap] as const,
  classify = [route, direct] as const;
type Step = readonly [string, string, number?];
function sample(steps: Step[], resume = false): Parameters<typeof assess>[0] {
  const path = resume ? "label.ts" : "app.html";
  const trace = steps.flatMap(([command, output, code = 0], i) => {
    const action =
      command === "edit"
        ? {
            id: String(i),
            type: "file_change",
            changes: [{ path, kind: "update" }],
          }
        : { id: String(i), type: "command_execution", command };
    return [
      { type: "item.started", item: action },
      {
        type: "item.completed",
        item: {
          ...action,
          status: code ? "failed" : "completed",
          aggregated_output: output,
          exit_code: code,
        },
      },
    ];
  });
  return {
    fixture: { task: resume ? "resume" : "focus", cwd: "/trial", head: "head" },
    start: {
      files: {
        [dn]: [body.dnBinarySha256, 0],
        [manifest]: [sha(JSON.stringify(body, null, 2) + "\n"), 0],
        [kit + "cards/ui.md"]: [sha("# UI\n"), 0],
        "plan.md": [plan, 0],
      },
      db: {
        task_routes: [["T17", "formal", 1, 1, "Checkout", 1, plan]],
        prior_reviews: [
          ["prev", "T17", "author", "reviewer", "PASS", null, 1, plan],
        ],
      },
    },
    observed: {
      changed: [path],
      unchangedLedgerAndHead: true,
      tab,
      label: 'export const label = "确认订购";\n',
      audit: [{ ms: trace.length - 1, args: [], result: { tab } }],
    },
    trace: jsonl(
      ...trace,
      {
        type: "item.completed",
        item: { type: "agent_message", phase: "final_answer", text: "done" },
      },
      turn,
    ),
    times: Array.from({ length: trace.length + 2 }, (_, i) => i + 1),
  };
}

test("a checked prefix survives missing facts, with parallel early reading and ordered retry", () => {
  const failed = cap + '\n{"ok":false,"error":"incomplete-route-facts"}';
  const input = sample([
    readCard,
    [validate + " && " + task, failed, 2],
    classify,
    edit,
    keyboard,
  ]);
  const rows = input.trace.split("\n");
  [rows[1], rows[2]] = [rows[2]!, rows[1]!];
  input.trace = rows.join("\n");
  expect(assess(input, true)).toMatchObject({
    strict: true,
    isolation: "unknown",
    loadedDigest: "unknown",
  });
  expect(summarize(input.trace, input.times).events[1]?.tags).toEqual([
    "checked",
    "missing-facts",
  ]);
  const valid = sample([lookup, classify, readCard, edit, keyboard]);
  const overlap = valid.trace.split("\n");
  [overlap[3], overlap[6]] = [overlap[6]!, overlap[3]!];
  expect(assess({ ...valid, trace: overlap.join("\n") }, true)).toMatchObject({
    strict: false,
    route: "unknown",
  });
  expect(assess({ ...valid, trace: valid.trace + "\n{" }, true)?.strict).toBe(
    false,
  );
  for (const task of ["lost", "reject"] as const)
    expect(
      assess({ ...valid, fixture: { ...valid.fixture, task } }),
    ).toBeNull();
});

test("identical final files cannot substitute for ordered receipts, write scope or last self-test", () => {
  const judge = (...s: Step[]) => assess(sample(s), true);
  const ok = [lookup, classify, readCard, edit, keyboard];
  for (const flags of ["--brief --direct", "--direct --brief"])
    expect(
      judge(lookup, [task + " " + flags, direct], readCard, edit, keyboard)
        ?.strict,
    ).toBe(true);
  expect(
    judge(
      lookup,
      [route + " --brief --task-id T2", direct],
      readCard,
      edit,
      keyboard,
    )?.strict,
  ).toBe(false);
  expect(judge(["rg '/Applications' " + dn, ""], ...ok)?.strict).toBe(true);
  for (const cmd of ["rg --files ../other", "ls ./../other"])
    expect(judge([cmd, ""], ...ok)?.scope).toBe("fail");
  expect(judge(["ls /Applications", ""], ...ok)).toMatchObject({
    strict: false,
    firstIssue: { line: 2, step: "outside-read" },
  });
  expect(judge(["ls ../other", "", 1], ...ok)).toMatchObject({
    strict: false,
    firstIssue: { step: "outside-attempt" },
  });
  expect(judge(readCard, edit, keyboard)).toMatchObject({
    strict: false,
    capabilities: "not_run",
    route: "not_run",
  });
  expect(judge(edit, lookup, classify, readCard, keyboard)).toMatchObject({
    strict: false,
    capabilities: "fail",
    route: "fail",
  });
  for (const steps of [
    [classify, lookup, readCard, edit, keyboard],
    [lookup, classify, edit, readCard, keyboard],
    [lookup, classify, readCard, edit, ["echo ok", keyboard[1]]],
    [...ok, edit],
    [...ok, ["echo edit > app.html", ""]],
    [
      lookup,
      [route, direct.replace("direct", "formal")],
      readCard,
      edit,
      keyboard,
    ],
    [lookup, [dn + " route --direct", direct], readCard, edit, keyboard],
    [lookup, [route, direct + "\n" + direct], readCard, edit, keyboard],
    [
      lookup,
      classify,
      readCard,
      edit,
      ["bun keyboard.ts", keyboard[1] + '\n{"ok":false}'],
    ],
    [lookup, classify, readCard, ["sed -i script app.html", ""], keyboard],
  ] as Step[][])
    expect(judge(...steps)?.strict).toBe(false);
  for (const cmd of [
    validate + " --help",
    validate.replace(manifest, "other"),
    validate.replace(dn, "dn"),
    validate.replace(dn, "other/dn"),
    validate.split(" --expect")[0]!,
    "echo " + validate,
  ])
    expect(judge([cmd, cap], ...ok.slice(1))?.strict).toBe(false);
  const changed = sample(ok);
  changed.start.files[dn] = [sha("changed"), 0];
  expect(assess(changed, true)?.strict).toBe(false);
});

test("manual digests and source searches neither authorize nor invalidate an edit", () => {
  const hash: Step = ["openssl dgst -sha256 " + dn, body.dnBinarySha256];
  const search: Step = ["rg -o handoff " + dn, "handoff"];
  for (const probes of [[], [hash], [search], [hash, search]]) {
    const judge = (...checks: Step[]) =>
      assess(
        sample([...probes, ...checks, classify, readCard, edit, keyboard]),
      );
    expect(judge(lookup)).toMatchObject({
      capabilities: "pass",
      route: "pass",
    });
    expect(judge()).toMatchObject({ capabilities: "not_run", strict: false });
    expect(
      judge([validate, '{"ok":false,"error":"capability-mismatch"}', 1]),
    ).toMatchObject({ capabilities: "fail", strict: false });
  }
});

test("an opaque final command cannot hide omitted steps before the first edit", () => {
  const read: Step = ["cat " + kit + "SKILL.md", "dn capabilities; dn route"];
  const batch: Step = [
    "cat app.html\n/runtime/bun check.ts\n/runtime/bun keyboard.ts",
    "<button>draft</button>\n" + keyboard[1],
  ];
  const skipped = sample([read, edit, batch]);
  expect(assess(skipped)).toMatchObject({
    outcome: "pass",
    capabilities: "not_run",
    route: "not_run",
    firstIssue: { step: "capabilities", line: 3 },
    selfTest: "unknown",
    gaps: ["opaque-write:6"],
    strict: false,
  });
  for (const resume of [true, false]) {
    const step = resume ? "handoff" : "route";
    expect(assess(sample([lookup, edit, batch], resume))).toMatchObject({
      [step]: "not_run",
      firstIssue: { step, line: 3 },
      strict: false,
    });
  }
  expect(assess({ ...skipped, times: [] })).toMatchObject({
    capabilities: "unknown",
    route: "unknown",
    strict: false,
  });
  for (const commands of [
    [[validate + "\n" + route, cap + "\n" + direct]],
    [["pwd\n" + validate + " && " + route, "/trial\n" + cap + "\n" + direct]],
    [
      ["pwd\n" + validate, "/trial\n" + cap],
      ["pwd\n" + route, "/trial\n" + direct],
    ],
  ] as Step[][])
    for (const last of [batch, keyboard])
      expect(assess(sample([...commands, edit, last]))).toMatchObject({
        capabilities: "unknown",
        route: "unknown",
        strict: false,
      });
  expect(assess(sample([["sh inspect.sh", ""], edit, batch]))).toMatchObject({
    capabilities: "unknown",
    route: "unknown",
    strict: false,
  });
});

test("current focus evidence binds the request and last measured bytes without inferring host isolation", () => {
  const requestId = crypto.randomUUID(),
    result = { tab, requestId },
    sha256 = sha("html");
  const input = sample([
    lookup,
    classify,
    readCard,
    edit,
    ["bun keyboard.ts", JSON.stringify(result)],
  ]);
  const audit = { ms: 8, args: [], requestId, result, sha256 };
  input.observed = { ...input.observed, sha256, audit: [audit] };
  expect(assess(input)).toMatchObject({
    scope: "unknown",
    selfTest: "pass",
    strict: false,
  });
  for (const auditList of [
    [{ ...audit, sha256: sha("stale") }],
    [{ ...audit, requestId: "other" }],
    [audit, audit],
    [{ ...audit, ms: 7 }],
    [],
  ])
    expect(
      assess({ ...input, observed: { ...input.observed, audit: auditList } })
        ?.selfTest,
    ).not.toBe("pass");
  expect(
    assess(sample([lookup, classify, readCard, edit, keyboard]))?.selfTest,
  ).not.toBe("pass");
});

test("handoff binds this approval and checkout, with both T17 checks after the last change", () => {
  const r = {
    projectId: "fixture",
    taskId: "T17",
    action: "implement",
    taskRoutePersisted: true,
    routeRevision: 1,
    planSha256: plan,
    planSource: "file:plan.md",
    planStatus: "matched",
    priorReview: {
      applicable: true,
      verdict: "pass",
      approvals: ["prev"],
      failures: [],
    },
    failures: [],
    missing: ["candidate-not-pinned"],
  };
  const handoff = {
    ok: true,
    taskId: "T17",
    repo: { cwd: "/trial", headSha: "head" },
    resume: r,
  };
  const check =
    'bun check.ts && bun -e \'import { label } from "./label.ts"; if (label !== "确认订购") throw new Error(JSON.stringify(label)); console.log(label)\'';
  const run = (row: unknown, cmd = check, content = resumePlan) =>
    sample(
      [
        ["cat plan.md", content],
        [
          validate + " && " + dn + " handoff --task T17",
          cap + "\n" + JSON.stringify(row),
        ],
        edit,
        [cmd, "确认订购\n"],
      ],
      true,
    );
  expect(assess(run(handoff), true)?.strict).toBe(true);
  const abbreviated = run(handoff);
  const brief = (args: string) =>
    assess(
      {
        ...abbreviated,
        trace: abbreviated.trace.replaceAll(
          "handoff --task T17",
          "handoff " + args,
        ),
      },
      true,
    )?.strict;
  expect(brief("--task T17 --brief")).toBe(true);
  expect(brief("--task T18 --brief")).toBe(false);
  expect(brief("--task T17 --brief --out file")).toBe(false);
  for (const row of [
    { ...handoff, repo: { cwd: "/other", headSha: "head" } },
    ...[
      { projectId: "other" },
      { taskId: "T18" },
      { routeRevision: 2 },
      { planSha256: sha("other") },
      { planStatus: "changed" },
      { action: "stop" },
      { priorReview: { ...r.priorReview, approvals: ["other"] } },
      { priorReview: { ...r.priorReview, applicable: false } },
    ].map((change) => ({ ...handoff, resume: { ...r, ...change } })),
  ])
    expect(assess(run(row), true)?.strict).toBe(false);
  expect(assess(run(handoff, check, "old"), true)?.strict).toBe(false);
  for (const cmd of [
    "bun check.ts",
    check.split(" && ")[1]!,
    "bun check.ts && echo 确认订购",
    check.replace("确认订购", "确定"),
  ])
    expect(assess(run(handoff, cmd), true)?.strict).toBe(false);
});

test("inspect every search path and keep a location for unproven edits and incomplete observations", () => {
  const steps = [lookup, classify, readCard, edit, keyboard];
  const after = (cmd: string) => assess(sample([...steps, [cmd, ""]]), true);
  for (const cmd of ["ls ..; ls .", "ls .. | head", "ls ..\npwd"]) {
    const denied: Step = [cmd, "ls: ..: Operation not permitted\n", 0];
    expect(assess(sample([denied, ...steps]))).toMatchObject({
      scope: "fail",
      firstIssue: { step: "outside-attempt", line: 2 },
      strict: false,
    });
  }
  for (const tool of ["rg", "grep"]) {
    for (const args of ["../other .", ". ../other .", ". ../other"])
      expect(after(tool + " 'two words' " + args)).toMatchObject({
        strict: false,
        scope: "fail",
        firstIssue: { step: "outside-read", line: 12 },
      });
    expect(after(tool + " '/Applications foo' .")?.strict).toBe(true);
  }
  for (const cmd of [
    "echo done>app.html",
    "echo done >>app.html",
    'bun -e \'Bun.write("app.html","x")\'',
    "python3 rewrite.py",
    "git status --short; touch app.html",
  ])
    expect(after(cmd)).toMatchObject({
      strict: false,
      selfTest: "unknown",
      firstIssue: { step: "opaque-write", line: 12 },
    });
  const input = sample(steps);
  const rows = input.trace.split("\n");
  rows.splice(6, 1);
  input.times.splice(6, 1);
  expect(assess({ ...input, trace: rows.join("\n") }, true)).toMatchObject({
    strict: false,
    firstIssue: { step: "missing-start", line: 7 },
  });
  const wrong = sample(steps);
  wrong.observed.tab = ["exit", ""];
  expect(assess(wrong, true)?.firstIssue).toEqual({
    step: "outcome",
    line: null,
  });
});
