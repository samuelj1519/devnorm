import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageSamples } from "../spec/generated/spec.json";
import { readPlanSet } from "../src/dn/plan.ts";
import { gitOrThrow } from "../src/shared/git.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function project() {
  const root = mkdtempSync(join(tmpdir(), "dn-behavior-"));
  roots.push(root);
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const env = {
    ...process.env,
    HOME: root,
    DEVNORM_STATE_DIR: join(root, "state"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  const git = (...args: string[]) => gitOrThrow(args, { cwd, env }).trim();
  const cli = (command: string, report?: unknown) => {
    const p = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../src/dn/cli.ts"),
        ...command.split(" "),
      ],
      {
        cwd,
        env,
        stdin: report ? Buffer.from(JSON.stringify(report)) : "ignore",
      },
    );
    return { ...JSON.parse(p.stdout.toString()), exit: p.exitCode };
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Dev");
  git("config", "user.email", "dev@example.invalid");
  writeFileSync(
    join(cwd, "plan.md"),
    "B2: reject closed orders without writing",
  );
  const write = (manifest: unknown) =>
    writeFileSync(join(cwd, "set.json"), JSON.stringify(manifest));
  return { cwd, git, write, cli };
}

const scope = { stage: "candidate", target: "checkout" };
const behavior = { ...scope, id: "B2", checks: ["deny", "unchanged"] };
const deny = { id: "deny", assertion: "reject closed order" };
const unchanged = { id: "unchanged", assertion: "no writes" };
const checks = [
  { ...scope, ...deny, expected: "closed", artifact: "a".repeat(64) },
  { ...scope, ...unchanged },
  { ...scope, id: "time", assertion: "fast", optional: true },
];
const plan = { files: ["plan.md"], checks, behaviors: [behavior] };

test("behavior references are nonempty, unique and mandatory in the same stage and target", () => {
  const { cwd, write } = project();
  const read = () => readPlanSet(cwd, "set.json");
  write({ files: plan.files, checks });
  expect(read()).not.toHaveProperty("behaviors");
  const shared = { ...behavior, id: "B3", checks: ["unchanged"] };
  const behaviors = [behavior, shared];
  write({ ...plan, behaviors });
  expect(read()).toMatchObject({ checks, behaviors });
  for (const invalid of [
    [],
    [behavior, behavior],
    ...[
      { checks: [] },
      { checks: ["deny", "deny"] },
      { checks: ["missing"] },
      { checks: ["deny", "time"] },
      { checks: ["time"] },
      { stage: "activation" },
      { target: "other" },
      { id: " " },
      { optional: true },
    ].map((patch) => [{ ...behavior, ...patch }]),
  ]) {
    write({ ...plan, behaviors: invalid });
    expect(read, JSON.stringify(invalid)).toThrow();
  }
});

test("dn binds mapped obligations to the revision and reports each stage without dropping failures or gaps", () => {
  const { git, cli, write } = project();
  expect(cli("init --quick true --full true").exit).toBe(0);
  const activation = { ...behavior, stage: "activation", checks: ["deny"] };
  const other = { ...behavior, target: "api", checks: ["deny"] };
  const extra = { id: "other", assertion: "unrelated invariant" };
  const manifest = {
    ...plan,
    behaviors: [behavior, other, activation],
    checks: [
      ...checks,
      { ...scope, ...extra },
      { ...scope, ...deny, target: "api" },
      { ...scope, ...deny, stage: "activation" },
    ],
  };
  write(manifest);
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "feat");
  const route = () =>
    cli("route --task Denial --task-id T1 --core-product --plan-set set.json");
  write({ ...plan, behaviors: [other] });
  expect(route()).toMatchObject({
    exit: 2,
    error: expect.stringContaining("unknown-behavior-check"),
    taskRoutePersisted: false,
  });
  write(manifest);
  const { planSha256, routeRevision } = route();
  expect(routeRevision).toBe(1);
  expect(
    cli(
      "review prior --author A --reviewer D --task T1 --plan-set set.json --verdict PASS",
    ).recorded,
  ).toBe(true);
  write({ ...manifest, behaviors: [behavior, other] });
  expect(cli("handoff --task T1").resume).toMatchObject({
    action: "revise_plan",
    planStatus: "changed",
  });
  write(manifest);
  git("commit", "-q", "--allow-empty", "-m", "candidate");
  const headSha = git("rev-parse", "HEAD");
  const { candidateId } = cli("candidate pin --task T1 --author A");
  const { reviewId } = cli(
    "review open --reviewer R --base main --candidate " + candidateId,
  );
  expect(
    cli("review sign --reviewer R --verdict PASS --review " + reviewId).exit,
  ).toBe(0);
  const run = {
    task: "T1",
    planSha256,
    routeRevision,
    headSha,
    tree: git("rev-parse", "HEAD^{tree}"),
    artifact: "a".repeat(64),
    environment: "mac",
    fixture: "closed",
    actor: "R",
    entry: "deny",
    evidence: "log.txt",
    source: "direct",
    ...scope,
  };
  const report = (runs: unknown[], stage = "candidate") =>
    cli("report check --task T1 --require-pass --file - --stage " + stage, {
      headSha,
      verified: [],
      gaps: [],
      unrun: [],
      runs,
    });
  const denied = { ...deny, status: "passed", observed: "closed" };
  const safe = { ...unchanged, status: "passed" };
  const original = { ...extra, status: "passed" };
  const optional = { id: "time", assertion: "fast", status: "failed" };
  const api = { ...run, target: "api", results: [denied] };
  const live = { ...run, stage: "activation", results: [denied] };
  const candidate = { ...run, results: [denied, safe, original, optional] };
  const pass = report([api, candidate]);
  expect(pass).toMatchObject({
    exit: 0,
    deliveryVerdict: "pass",
    acceptance: {
      behaviors: [
        { target: "checkout", id: "B2", status: "pass" },
        { target: "api", id: "B2", status: "pass" },
      ],
      optional: [{ status: "fail" }],
    },
  });
  const wrongStage = report([api, candidate], "activation");
  expect(wrongStage).toMatchObject({
    exit: 1,
    deliveryVerdict: "pending",
    acceptance: { behaviors: [{ id: "B2", status: "pending" }] },
  });
  const activated = report([live], "activation");
  expect(activated.exit).toBe(0);
  const unmapped = report([api, { ...run, results: [denied, safe] }]);
  expect(unmapped).toMatchObject({
    exit: 1,
    deliveryVerdict: "pending",
    missing: expect.arrayContaining(["candidate:checkout:other:missing"]),
  });
  const wrong = { ...run, results: [{ ...denied, observed: "not-owner" }] };
  const duplicate = { ...run, results: [denied, original] };
  const failed = report([api, wrong, duplicate]);
  expect(failed).toMatchObject({ exit: 1, deliveryVerdict: "fail" });
  expect(failed.acceptance.behaviors[0]).toEqual({
    target: "checkout",
    id: "B2",
    status: "fail",
    checks: [
      {
        id: "deny",
        status: "fail",
        reasons: ["duplicate", "wrong-rejection-reason"],
      },
      { id: "unchanged", status: "pending", reasons: ["missing"] },
    ],
  });
  const reversed = report([
    { ...duplicate, results: [original, denied] },
    wrong,
    api,
  ]);
  expect(reversed.acceptance).toEqual(failed.acceptance);
  const withDenial = (patch: object) =>
    report([
      api,
      { ...run, results: [denied], ...patch },
      { ...run, results: [safe, original] },
    ]);
  const stale = withDenial({ routeRevision: routeRevision + 1 });
  const indirect = withDenial({ source: "indirect" });
  expect(stale.acceptance.behaviors[0].checks[0].reasons).toEqual([
    "stale-plan",
  ]);
  expect(indirect.acceptance.behaviors[0].checks[0].reasons).toEqual([
    "not-direct",
  ]);
  expect(
    withDenial({ artifact: "b".repeat(64) }).acceptance.behaviors[0].checks[0]
      .reasons,
  ).toEqual(["wrong-artifact"]);
  expect({
    optionalFailure: pass.deliveryVerdict,
    wrongStage: wrongStage.deliveryVerdict,
    activated: activated.deliveryVerdict,
    unmappedMissing: unmapped.deliveryVerdict,
    stale: stale.deliveryVerdict,
    indirect: indirect.deliveryVerdict,
    duplicate: report([{ ...run, results: [denied] }, api, candidate])
      .deliveryVerdict,
    failureWithGap: failed.deliveryVerdict,
    failureLast: reversed.deliveryVerdict,
  }).toEqual(stageSamples);

  const outcomes = ["passed", "not_run", "error"];
  const verdicts = [
    ["pass", "pending", "fail"],
    ["pending", "pending", "fail"],
    ["fail", "fail", "fail"],
  ];
  for (const [i, left] of outcomes.entries()) {
    for (const [j, right] of outcomes.entries()) {
      const observed = report([
        api,
        {
          ...run,
          results: [
            { ...denied, status: left },
            { ...safe, status: right },
            original,
          ],
        },
      ]);
      const expected = verdicts[i]![j];
      expect(observed.deliveryVerdict).toBe(expected);
      expect(observed.acceptance.behaviors[0].status).toBe(expected);
      expect(observed.acceptance.behaviors[1].status).toBe("pass");
    }
  }

  git("switch", "-q", "main");
  write({ ...manifest, behaviors: [other, activation] });
  git("commit", "-qam", "target removes checkout obligation");
  git("switch", "-q", "feat");
  const drifted = report([api, candidate]);
  expect(drifted.exit).toBe(1);
  expect(drifted.missing.join()).toContain("plan-mismatch:T1");
}, 20000);
