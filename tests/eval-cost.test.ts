import { expect, test } from "bun:test";
import { summarizeCosts } from "../scripts/eval/cost.ts";

const run = {
  group: "A",
  task: "resume",
  instance: "1",
  attempt: 1,
  strict: true,
  uncached: 10,
  wallMs: 100,
};

test("bill every attempt but count only the final strict outcome of each task instance", () => {
  const report = summarizeCosts([
    { ...run, attempt: 2, uncached: 30 },
    { ...run, strict: false, issues: ["missed-check"] },
    { ...run, instance: "2", strict: false, issues: ["timeout"] },
    { ...run, task: "lost" },
  ]);
  expect(report.groups[0]).toMatchObject({
    instances: 3,
    attempts: 4,
    successes: 2,
    strictRate: 2 / 3,
    uncached: 60,
    wallMs: 400,
    uncachedPerSuccess: 30,
    wallMsPerSuccess: 200,
    issues: { "missed-check": 1, timeout: 1 },
  });
  expect(report.byTask.find((x) => x.task === "resume")).toMatchObject({
    successes: 1,
    uncachedPerSuccess: 50,
    wallMsPerSuccess: 300,
  });
  expect(
    summarizeCosts([run, { ...run, attempt: 2, strict: false }]).groups[0],
  ).toMatchObject({
    successes: 0,
    uncached: 20,
    uncachedPerSuccess: null,
    wallMsPerSuccess: null,
    status: "no-strict-success",
  });
});

test("missing metering poisons only the affected metric, including on failed attempts", () => {
  const scan = (inputIncludesCached?: boolean) =>
    summarizeCosts([
      run,
      {
        ...run,
        instance: "2",
        strict: null,
        uncached: null,
        input: 11,
        cached: 4,
        inputIncludesCached,
      },
    ]).groups[0];
  expect(scan()).toMatchObject({
    pending: 1,
    uncached: null,
    uncachedPerSuccess: null,
    wallMsPerSuccess: 200,
  });
  expect(scan(false)?.uncached).toBeNull();
  expect(scan(true)?.uncachedPerSuccess).toBe(17);
  expect(
    summarizeCosts([{ ...run, wallMs: null, uncached: 0 }]).groups[0],
  ).toMatchObject({
    wallMsPerSuccess: null,
    uncachedPerSuccess: 0,
    status: "missing-measurements",
  });
});

test("compare like instances, retaining failed pairs and recomputing denominators after exclusions", () => {
  const B = { ...run, group: "B" };
  const rows = [
    { ...B, uncached: 9 },
    run,
    { ...run, instance: "2", strict: false },
    { ...B, instance: "2", uncached: 30 },
    { ...run, task: "design" },
    { ...B, task: "design", uncached: 3 },
  ];
  const [comparison] = summarizeCosts(rows, "A").comparisons;
  expect(comparison?.delta).toMatchObject({
    successes: 1,
    uncachedPerSuccess: -1,
    wallMsPerSuccess: -50,
  });
  expect(comparison?.pairs).toContainEqual(
    expect.objectContaining({
      task: "resume",
      instance: "2",
      successes: 1,
      uncached: 20,
    }),
  );
  expect(comparison?.leaveOnePairOut).toContainEqual(
    expect.objectContaining({
      task: "resume",
      instance: "2",
      uncachedPerSuccess: -4,
    }),
  );
  expect(comparison?.leaveOneTaskOut).toContainEqual(
    expect.objectContaining({
      task: "design",
      uncachedPerSuccess: -0.5,
    }),
  );
  const [partial] = summarizeCosts(rows.slice(1), "A").comparisons;
  expect(partial?.unpaired).toEqual([
    { group: "A", task: "resume", instance: "1" },
  ]);
  expect(partial?.delta).toBeNull();
  expect(partial?.leaveOnePairOut).toEqual([]);
});

test("reject duplicate, gapped, contradictory or invalid observations", () => {
  for (const records of [
    [],
    [run, run],
    [{ ...run, attempt: 2 }],
    [{ ...run, strict: "true" }],
    [{ ...run, inputIncludesCached: true, input: 15, cached: 6 }],
    [
      {
        ...run,
        uncached: null,
        inputIncludesCached: true,
        input: 2,
        cached: 5,
      },
    ],
    [{ ...run, wallMs: -1 }],
    [{ ...run, firstReceiptMs: 101 }],
  ])
    expect(() => summarizeCosts(records)).toThrow();
  expect(() => summarizeCosts([run], "absent")).toThrow();
});

test("JSON and JSONL CLI preserve recorded observations without inferring model usage from bytes", () => {
  const observation = {
    ...run,
    uncached: null,
    commandEvents: 2,
    roundTrips: 1,
    output: 55,
    reasoning: 13,
    returnedBytes: 990,
    firstReceiptMs: 27,
    firstRouteCorrect: false,
    repeatExplorations: 1,
    rework: 1,
    peak: null,
  };
  const rows = [observation, { ...run, group: "B" }];
  for (const input of [
    JSON.stringify(rows, null, 2),
    rows.map((r) => JSON.stringify(r)).join("\n"),
  ]) {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        import.meta.dir + "/../scripts/eval/cost.ts",
        "-",
        "A",
      ],
      { stdin: Buffer.from(input) },
    );
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout.toString());
    expect(report.observations[0]).toMatchObject(observation);
    expect(report.groups[0].uncachedPerSuccess).toBeNull();
  }
});
