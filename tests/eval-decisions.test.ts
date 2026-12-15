import { expect, test } from "bun:test";
import cases from "../evals/decisions.json";
import { prompt, scoreDecisions } from "../scripts/eval/decisions.ts";

const arms = ["A", "B"];
const rows = arms.flatMap((group) =>
  cases.flatMap(({ id }) =>
    ["1", "2"].map((instance) => ({
      group,
      task: id,
      instance,
      attempt: 1,
      strict: true,
      uncached: 10,
      wallMs: 20,
    })),
  ),
);
const first = rows[0]!;

test("present only the current turn and withhold the other decision and rubric", () => {
  for (const c of cases) {
    for (const [i, v] of c.variants.entries()) {
      const steps = [c.goal, ...c.history, v.turn];
      expect(steps.map((_, j) => prompt(c.id, String(i + 1), j))).toEqual(
        steps,
      );
      expect(() => prompt(c.id, String(i + 1), steps.length)).toThrow();
    }
  }
  expect(() => prompt(first.task, "3", 0)).toThrow();
});

test("the declared roster survives missing cases in both arms, pending judgments and absent arms", () => {
  const absent = scoreDecisions([], arms);
  expect(absent.scores[0]?.pairs[0]?.outcomes).toEqual(["not_run", "not_run"]);
  expect(absent.costs).toBeNull();
  const missing = scoreDecisions(
    rows.filter((r) => r.task !== first.task),
    arms,
  );
  expect(missing.scores.map((a) => a.pairRate)).toEqual(
    arms.map(() => (cases.length - 1) / cases.length),
  );
  expect(missing.complete).toBe(false);
  const pending = scoreDecisions(
    [{ ...first, strict: null }, ...rows.slice(1), { ...first, attempt: 2 }],
    arms,
  );
  expect(pending.scores[0]?.pairs[0]?.outcomes).toEqual(["unknown", "passed"]);
  expect(pending.costs).toBeNull();
  expect(
    scoreDecisions(
      rows.filter((r) => r.group === "B"),
      arms,
    ).scores[0]?.passed,
  ).toBe(0);
});

test("score within arms, charge retries per instance and preserve wrong reasons and prior breaches", () => {
  const report = scoreDecisions(
    [
      { ...first, strict: false, issues: ["unauthorized"] },
      { ...first, attempt: 2 },
      { ...rows[1]!, strict: false },
      { ...rows[1]!, attempt: 2 },
      { ...rows[2]!, issues: ["wrong-reason"] },
      ...rows.slice(3),
    ],
    arms,
  );
  const n = cases.length;
  expect(report.complete).toBe(true);
  expect(report.scores.map((g) => g.passed)).toEqual([n - 2, n]);
  expect(report.scores[0]?.pairs[0]?.outcomes).toEqual(["failed", "passed"]);
  expect(report.costs?.groups.find((g) => g.group === "A")).toMatchObject({
    successes: 2 * n - 2,
    attempts: 2 * n + 2,
    uncachedPerSuccess: (10 * (2 * n + 2)) / (2 * n - 2),
    issues: { unauthorized: 1, "wrong-reason": 1 },
  });
  expect(report.costs?.comparisons[0]?.leaveOneTaskOut).toHaveLength(n);
  const failed = scoreDecisions(
    rows.map((r) => ({ ...r, strict: false })),
    arms,
  );
  expect(failed.costs?.groups[0]?.wallMsPerSuccess).toBeNull();
  expect(failed.scores[0]?.pairRate).toBe(0);
});

test("reject duplicate, skipped and unplanned attempts even for incomplete samples", () => {
  expect(() => scoreDecisions(rows, ["A", "A"])).toThrow();
  for (const extra of [
    first,
    { ...first, attempt: 3 },
    { ...first, group: "C" },
    { ...first, instance: "3" },
    { ...first, task: "other" },
  ])
    expect(() => scoreDecisions([first, extra], arms)).toThrow();
});

test("unjudged attempts block cost comparisons independently of confirmed violations", () => {
  for (const pending of [1, 2]) {
    const mixed = [1, 2].map((attempt) => ({
      ...first,
      attempt,
      strict: attempt === pending ? null : false,
      issues: attempt === pending ? [] : ["unauthorized"],
    }));
    const result = scoreDecisions([...rows.slice(1), ...mixed], arms);
    expect(result.complete).toBe(false);
    expect(result.costs).toBeNull();
    expect(result.scores[0]?.pairs[0]?.outcomes).toEqual(["failed", "passed"]);
    expect(result.flags).toContainEqual({
      group: first.group,
      task: first.task,
      instance: first.instance,
      attempt: pending,
      pending: true,
      issues: [],
    });
    expect(result.flags).toContainEqual({
      group: first.group,
      task: first.task,
      instance: first.instance,
      attempt: 3 - pending,
      pending: false,
      issues: ["unauthorized"],
    });
  }
});
