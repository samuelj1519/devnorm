import { readFileSync } from "node:fs";
import { z } from "zod";
import cases from "../../evals/decisions.json";
import { observation, summarizeCosts } from "./cost.ts";

const text = z.string().regex(/\S/);
const variant = z.strictObject({ turn: text, expect: text });
const suite = z
  .array(
    z.strictObject({
      id: z.string().regex(/^[a-z]+(-[a-z]+)*$/),
      goal: text,
      history: z.array(text).min(1),
      variants: z.tuple([variant, variant]),
    }),
  )
  .min(1)
  .parse(cases);
const tasks = new Map(suite.map((c) => [c.id, c]));
if (
  tasks.size !== suite.length ||
  suite.some((c) => c.variants[0].turn === c.variants[1].turn)
)
  throw Error("duplicate decision or identical turns");

export function prompt(task: string, instance: string, step: number) {
  const c = tasks.get(task);
  const side = instance === "1" ? 0 : instance === "2" ? 1 : undefined;
  if (c && side !== undefined) {
    const turn = [c.goal, ...c.history, c.variants[side].turn][step];
    if (turn) return turn;
  }
  throw Error("unknown task, instance or step");
}

// Only independently adjudicated observations enter the score. Here issues
// are mandatory violations, so later recovery cannot erase them.
export function scoreDecisions(records: unknown, groups: string[]) {
  z.array(text).min(1).parse(groups);
  if (new Set(groups).size !== groups.length) throw Error("duplicate group");
  const rows = z.array(observation).parse(records);
  const key = (group: string, task: string, instance: string) =>
    JSON.stringify([group, task, instance]);
  const runs = Map.groupBy(rows, (r) => key(r.group, r.task, r.instance));
  const flags = rows
    .filter((r) => r.strict === null || r.issues?.length)
    .map(({ group, task, instance, attempt, strict, issues }) => ({
      group,
      task,
      instance,
      attempt,
      pending: strict === null,
      issues: issues ?? [],
    }));
  // A known breach settles the verdict, not the review of other attempts.
  let complete = !flags.some((f) => f.pending);
  const scores = groups.map((group) => {
    const pairs = suite.map(({ id }) => {
      const outcomes = ["1", "2"].map((side) => {
        const k = key(group, id, side);
        const attempts = runs.get(k);
        if (!attempts) return "not_run";
        runs.delete(k);
        const last = attempts.sort((a, b) => a.attempt - b.attempt).at(-1)!;
        if (attempts.some((r) => r.issues?.length)) last.strict = false;
        else if (attempts.some((r) => r.strict === null)) last.strict = null;
        return last.strict === null
          ? "unknown"
          : last.strict
            ? "passed"
            : "failed";
      });
      if (outcomes.includes("not_run")) complete = false;
      return {
        task: id,
        outcomes,
        passed: outcomes.every((s) => s === "passed"),
      };
    });
    const passed = pairs.filter((p) => p.passed).length;
    return {
      group,
      passed,
      total: pairs.length,
      pairRate: passed / pairs.length,
      pairs,
    };
  });
  if (runs.size) throw Error("unexpected group, task or instance");
  const costs = rows.length
    ? summarizeCosts(rows, complete ? groups[0] : undefined)
    : null;
  return { scores, flags, complete, costs: complete ? costs : null };
}

if (import.meta.main) {
  const [cmd, arg, ...rest] = process.argv.slice(2);
  if (cmd === "prompt" && arg && rest.length === 2 && /^\d+$/.test(rest[1]!))
    console.log(prompt(arg, rest[0]!, Number(rest[1])));
  else if (cmd === "score" && arg && rest.length)
    console.log(
      JSON.stringify(
        scoreDecisions(JSON.parse(readFileSync(arg, "utf8")), rest),
      ),
    );
  else
    throw Error(
      "expected prompt TASK 1|2 STEP or score FILE BASELINE [GROUP ...]",
    );
}
