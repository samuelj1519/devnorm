// Offline only. One row per attempt, with the independent verdict for that
// revision and elapsed wall time (including waits, counting concurrent work once).
import { readFileSync } from "node:fs";
import { z } from "zod";

const id = z.string().regex(/\S/);
const count = z.int().nonnegative().nullish();
const ms = z.number().nonnegative().nullish();
export const observation = z.strictObject({
  group: id,
  task: id,
  instance: id,
  attempt: z.int().positive(),
  strict: z.boolean().nullable(),
  issues: z.array(id).optional(),
  wallMs: ms,
  uncached: count,
  input: count,
  cached: count,
  inputIncludesCached: z.boolean().optional(),
  output: count,
  reasoning: count,
  peak: count,
  firstReceiptMs: ms,
  firstRouteCorrect: z.boolean().nullish(),
  commandEvents: count,
  roundTrips: count,
  repeatExplorations: count,
  returnedBytes: count,
  rework: count,
});

function normalize(row: z.infer<typeof observation>, i: number) {
  const { input, cached, wallMs, firstReceiptMs } = row;
  let uncached = row.uncached ?? null;
  if (row.inputIncludesCached && input != null && cached != null) {
    const difference = input - cached;
    if (difference < 0 || (uncached !== null && uncached !== difference))
      throw Error(`row ${i + 1}: inconsistent input counts`);
    uncached = difference;
  }
  if (wallMs != null && firstReceiptMs != null && firstReceiptMs > wallMs)
    throw Error(`row ${i + 1}: first receipt after task end`);
  return { ...row, uncached, wallMs: wallMs ?? null };
}
type Row = ReturnType<typeof normalize>;

function total(rows: Row[], key: "uncached" | "wallMs") {
  let sum = 0;
  for (const row of rows) {
    const value = row[key];
    if (value === null) return null;
    sum += value;
    if (sum > Number.MAX_SAFE_INTEGER) throw Error(`${key} total out of range`);
  }
  return sum;
}

function instance(rows: Row[]) {
  rows.sort((a, b) => a.attempt - b.attempt);
  const { group, task, instance, strict } = rows.at(-1)!;
  if (rows.some((r, i) => r.attempt !== i + 1))
    throw Error(`${group}/${task}/${instance}: missing or duplicate attempt`);
  return { group, task, instance, strict, rows };
}
type Run = ReturnType<typeof instance>;

function measure(runs: Run[]) {
  const rows = runs.flatMap((r) => r.rows);
  const successes = runs.filter((r) => r.strict === true).length;
  const uncached = total(rows, "uncached"),
    wallMs = total(rows, "wallMs");
  return {
    successes,
    uncached,
    wallMs,
    uncachedPerSuccess:
      successes && uncached !== null ? uncached / successes : null,
    wallMsPerSuccess: successes && wallMs !== null ? wallMs / successes : null,
  };
}

function summary(runs: Run[]) {
  const costs = measure(runs);
  const issues = Map.groupBy(
    runs.flatMap((r) => r.rows.flatMap((row) => row.issues ?? [])),
    (k) => k,
  );
  return {
    group: runs[0]!.group,
    instances: runs.length,
    attempts: runs.reduce((sum, r) => sum + r.rows.length, 0),
    pending: runs.filter((r) => r.strict === null).length,
    issues: Object.fromEntries(
      [...issues].map(([key, list]) => [key, list.length]),
    ),
    strictRate: costs.successes / runs.length,
    status: !costs.successes
      ? "no-strict-success"
      : costs.uncached === null || costs.wallMs === null
        ? "missing-measurements"
        : "measured",
    ...costs,
  };
}

type Pair = { task: string; instance: string; before: Run; after: Run };
function delta(pairs: Pair[]) {
  const a = measure(pairs.map((p) => p.before));
  const b = measure(pairs.map((p) => p.after));
  const diff = (x: number | null, y: number | null) =>
    x === null || y === null ? null : y - x;
  return {
    successes: b.successes - a.successes,
    uncached: diff(a.uncached, b.uncached),
    wallMs: diff(a.wallMs, b.wallMs),
    uncachedPerSuccess: diff(a.uncachedPerSuccess, b.uncachedPerSuccess),
    wallMsPerSuccess: diff(a.wallMsPerSuccess, b.wallMsPerSuccess),
  };
}

function compare(base: Run[], candidate: Run[]) {
  const pairs: Pair[] = [],
    unpaired = [];
  const grouped = Map.groupBy([...base, ...candidate], (r) =>
    JSON.stringify([r.task, r.instance]),
  );
  for (const runs of grouped.values()) {
    const before = runs[0]!,
      after = runs[1];
    const { group, task, instance } = before;
    if (after) pairs.push({ task, instance, before, after });
    else unpaired.push({ group, task, instance });
  }
  const tasks = [...new Set(pairs.map((p) => p.task))];
  return {
    baseline: base[0]!.group,
    group: candidate[0]!.group,
    unpaired,
    pairs: pairs.map((p) => ({
      task: p.task,
      instance: p.instance,
      ...delta([p]),
    })),
    delta: unpaired.length ? null : delta(pairs),
    leaveOnePairOut:
      unpaired.length || pairs.length < 2
        ? []
        : pairs.map((p) => ({
            task: p.task,
            instance: p.instance,
            ...delta(pairs.filter((q) => q !== p)),
          })),
    leaveOneTaskOut:
      unpaired.length || tasks.length < 2
        ? []
        : tasks.map((task) => ({
            task,
            ...delta(pairs.filter((p) => p.task !== task)),
          })),
  };
}

// Deltas are candidate minus baseline. A missing arm blocks aggregate comparison.
export function summarizeCosts(records: unknown, baseline?: string) {
  const observations = z
    .array(observation)
    .min(1)
    .parse(records)
    .map(normalize);
  const runs = [
    ...Map.groupBy(observations, (r) =>
      JSON.stringify([r.group, r.task, r.instance]),
    ).values(),
  ].map(instance);
  const groups = Map.groupBy(runs, (r) => r.group);
  const base = groups.get(baseline ?? runs[0]!.group);
  if (!base) throw Error(`unknown baseline: ${baseline}`);
  const arms = [...groups.values()];
  return {
    groups: arms.map(summary),
    byTask: arms.flatMap((arm) =>
      [...Map.groupBy(arm, (r) => r.task)].map(([task, list]) => ({
        task,
        ...summary(list),
      })),
    ),
    comparisons: arms
      .filter((arm) => arm !== base)
      .map((arm) => compare(base, arm)),
    observations,
  };
}

if (import.meta.main) {
  try {
    const [file, baseline, ...rest] = process.argv.slice(2);
    if (!file || rest.length)
      throw Error(
        "usage: bun --no-install scripts/eval/cost.ts FILE|- [BASELINE]",
      );
    const text = readFileSync(file === "-" ? 0 : file, "utf8").trim();
    const rows = text.startsWith("[")
      ? JSON.parse(text)
      : text
          .split(/\r?\n/)
          .filter((s) => s.trim())
          .map((s) => JSON.parse(s));
    console.log(JSON.stringify(summarizeCosts(rows, baseline)));
  } catch (error) {
    console.error(
      error instanceof z.ZodError ? error.issues[0] : String(error),
    );
    process.exitCode = 1;
  }
}
