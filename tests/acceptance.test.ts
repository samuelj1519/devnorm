import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOrThrow } from "../src/shared/git.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const artifact = "a".repeat(64);
const selfTest = { id: "V03", assertion: "browser ready" };
const reject = { id: "V15", assertion: "reject changed package" };
const ready = { ...selfTest, status: "passed" };
const rejected = { ...reject, status: "passed", observed: "wrong-package" };
const optional = { id: "latency", assertion: "under 2s", optional: true };
const candidate = { stage: "candidate", target: "browser", artifact };
const checks = [
  { ...candidate, ...selfTest },
  { ...candidate, ...reject, expected: rejected.observed },
  { ...candidate, ...optional },
  { ...candidate, ...selfTest, stage: "combination" },
  { ...candidate, ...selfTest, stage: "activation" },
  { ...candidate, ...optional, stage: "benefit" },
];

function project() {
  const root = mkdtempSync(join(tmpdir(), "dn-acceptance-"));
  roots.push(root);
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const env = {
    ...process.env,
    HOME: root,
    PATH: "/usr/bin:/bin",
    DEVNORM_STATE_DIR: join(root, "state"),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) => gitOrThrow(args, { cwd, env }).trim();
  function cli(command: string, input?: string) {
    const p = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../src/dn/cli.ts"),
        ...command.split(" "),
      ],
      { cwd, env, stdin: input === undefined ? "ignore" : Buffer.from(input) },
    );
    const output = JSON.parse(p.stdout.toString());
    if (!input) expect(output).toMatchObject({ ok: true });
    return { ...output, exit: p.exitCode };
  }
  const save = () => {
    git("add", ".");
    git("commit", "-qm", "snapshot");
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Dev");
  git("config", "user.email", "a@example.invalid");
  cli("init --quick true --full true");
  save();
  return { cwd, git, cli, save };
}

function reviewed(planChecks = checks) {
  const { cwd, git, cli, save } = project();
  git("branch", "feat");
  writeFileSync(join(cwd, "target"), "main only");
  const baseSha = save();
  git("switch", "feat");
  writeFileSync(join(cwd, "plan.md"), "frozen");
  writeFileSync(
    join(cwd, "set.json"),
    JSON.stringify({ files: ["plan.md"], checks: planChecks }),
  );
  const { planSha256, routeRevision } = cli(
    "route --task Checkout --task-id T1 --core-product --plan-set set.json",
  );
  cli(
    "review prior --author A --reviewer D --task T1 --plan-set set.json --verdict PASS",
  );
  const headSha = save();
  const tree = git("rev-parse", "HEAD^{tree}");
  const { candidateId } = cli("candidate pin --task T1 --author A");
  const { reviewId } = cli(
    "review open --reviewer R --base main --candidate " + candidateId,
  );
  cli("review sign --reviewer R --verdict PASS --review " + reviewId);
  const run = {
    ...candidate,
    task: "T1",
    planSha256,
    routeRevision,
    headSha,
    tree,
    environment: "mac",
    fixture: "checkout",
    actor: "R",
    entry: "self-test",
    evidence: "log.txt",
    source: "direct",
    results: [ready, rejected],
  };
  const report = (
    runs?: unknown[],
    flags = "--task T1 --require-pass",
    verified = [{ check: "unit", exit: 0 }],
    gaps: string[] = [],
  ) =>
    cli(
      "report check --file - " + flags,
      JSON.stringify({ headSha, verified, gaps, unrun: [], runs }),
    );
  return { cwd, git, run, report, baseSha };
}

test("structured results without a plan cannot be silently ignored", () => {
  const { git, cli } = project();
  const raw = JSON.stringify({
    headSha: git("rev-parse", "HEAD"),
    verified: [{ check: "unit", exit: 0 }],
    gaps: [],
    unrun: [],
    runs: [],
  });
  expect(cli("report check --require-pass --file -", raw).exit).toBe(1);
  expect(
    cli(
      "report check --file -",
      raw.replace('"runs":[]', '"runs":[],"runs":[]'),
    ).schemaValid,
  ).toBe(false);
});

test("a plan set without checks preserves the legacy path only without a stage or runs", () => {
  const { report } = reviewed([]);
  expect(report()).toMatchObject({ exit: 0, deliveryVerdict: "pass" });
  expect(report(undefined, "--require-pass").missing.join(" ")).toContain(
    "--task",
  );
  expect(report([], "--task T1 --stage candidate --require-pass").exit).toBe(1);
}, 15000);

test("report compares exact task, stage, target, assertion, artifact and candidate, never host adoption", () => {
  const { run, report, git, baseSha, cwd } = reviewed();
  expect(report([run], undefined, [])).toMatchObject({
    exit: 0,
    deliveryVerdict: "pass",
    layers: { activation: "unknown" },
  });
  expect(report([run], undefined, [], ["V15 unavailable"])).toMatchObject({
    exit: 1,
    deliveryVerdict: "pending",
    missing: expect.arrayContaining(["unclassified-gap:V15 unavailable"]),
  });
  expect(report(undefined, "--require-pass")).toMatchObject({
    exit: 1,
    deliveryVerdict: "pending",
    missing: expect.arrayContaining([
      expect.stringContaining("plan-set tasks T1"),
    ]),
  });
  expect(report([], undefined, [])).toMatchObject({
    exit: 1,
    deliveryVerdict: "pending",
  });
  expect(report(undefined, "--task T1")).toMatchObject({
    exit: 0,
    deliveryVerdict: "pending",
  });
  for (const change of [
    { task: "T2" },
    { planSha256: "b".repeat(64) },
    { routeRevision: run.routeRevision + 1 },
    { headSha: baseSha },
    { baseSha: run.headSha },
    { tree: git("rev-parse", "main^{tree}") },
    { stage: "activation" },
    { target: "mobile" },
    { artifact: "c".repeat(64) },
    { source: "reused" },
    { source: "indirect" },
    { results: [ready, { ...rejected, assertion: "exit != 0" }] },
    { results: [ready, { ...rejected, status: "not_run" }] },
  ])
    expect(report([{ ...run, ...change }])).toMatchObject({
      exit: 1,
      deliveryVerdict: "pending",
    });
  const stage = (name: string) => "--task T1 --require-pass --stage " + name;
  for (const change of [
    { actor: " " },
    { artifact: "local" },
    { evidence: undefined },
    { source: "unverified" },
  ])
    expect(report([{ ...run, ...change }])).toMatchObject({
      exit: 1,
      schemaValid: false,
    });
  expect(report([run], stage("unknown")).exit).toBe(1);
  expect(report([run], stage("benefit")).deliveryVerdict).toBe("pending");
  expect(report([run], stage("userTask")).deliveryVerdict).toBe("pending");
  const activation = { ...run, stage: "activation", results: [ready] };
  expect(
    report([run, { ...activation, results: [{ ...ready, status: "error" }] }])
      .deliveryVerdict,
  ).toBe("pass");
  expect(report([activation], stage("activation"))).toMatchObject({
    exit: 0,
    deliveryVerdict: "pass",
    layers: { candidate: "unknown", activation: "unknown" },
  });
  const combined = {
    ...activation,
    stage: "combination",
    baseSha,
    tree: git("merge-tree", "--write-tree", "main", "HEAD"),
  };
  expect(combined.tree).not.toBe(run.tree);
  expect(report([combined], stage("combination")).exit).toBe(0);
  for (const change of [
    { baseSha: run.headSha },
    { tree: run.tree },
    { baseSha: undefined },
  ])
    expect(
      report([{ ...combined, ...change }], stage("combination")).exit,
    ).toBe(1);
  writeFileSync(join(cwd, "plan.md"), "unapproved");
  expect(report([run]).deliveryVerdict).toBe("pending");
}, 30000);

test("mandatory failures dominate missing checks in either order and a failed optional check stays separate", () => {
  const { run, report, cwd } = reviewed();
  const valid = [
    ready,
    rejected,
    { id: optional.id, assertion: optional.assertion, status: "failed" },
  ];
  const passing = report([{ ...run, results: valid }]);
  expect(passing).toMatchObject({
    exit: 0,
    deliveryVerdict: "pass",
    acceptance: { optional: [{ status: "fail" }] },
  });
  expect(report([{ ...run, results: valid.reverse() }]).acceptance).toEqual(
    passing.acceptance,
  );
  for (const status of ["failed", "error"]) {
    const failure = {
      ...run,
      results: [{ ...selfTest, status, observed: "timeout" }],
    };
    const duplicate = { ...run, results: [ready] };
    const result = report([failure, duplicate]);
    expect(result).toMatchObject({
      exit: 1,
      deliveryVerdict: "fail",
      resume: { action: "repair" },
    });
    expect(result.missing.join(" ")).toContain("V15");
    expect(result.fail.join(" ")).toContain("V03");
    expect(report([duplicate, failure]).acceptance).toEqual(result.acceptance);
    if (status === "error")
      expect(result.acceptance.required[0].reasons).toContain(
        "verifier-error-business-unknown",
      );
  }
  expect(report([run, run]).exit).toBe(1);
  expect(
    report([{ ...run, results: [ready, { ...rejected, status: "error" }] }])
      .deliveryVerdict,
  ).toBe("fail");
  expect(
    report([run], undefined, [{ check: "unit", exit: 1 }]).deliveryVerdict,
  ).toBe("fail");
  for (const observed of [undefined, "wrong-package ", "1", "timeout"])
    expect(
      report([{ ...run, results: [ready, { ...rejected, observed }] }])
        .deliveryVerdict,
    ).toBe("fail");
  chmodSync(join(cwd, ".git/hooks/pre-push"), 0o644);
  expect(report([run])).toMatchObject({
    exit: 1,
    deliveryVerdict: "fail",
    hooksActuallyInstalled: false,
  });
}, 20000);
