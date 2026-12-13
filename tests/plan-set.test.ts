import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateDelivery } from "../src/dn/delivery.ts";
import { readPlanSet } from "../src/dn/plan.ts";
import { gitOrThrow } from "../src/shared/git.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const check = {
  id: "V03",
  stage: "candidate" as const,
  target: "kit",
  assertion: 'reject "a:b"',
  expected: "bad-version",
};
const files = ["docs/方案 [1].md", "design.md"];
const manifest = "docs/plan.json";
const plan = JSON.stringify({ files, checks: [check] });
function project() {
  const root = mkdtempSync(join(tmpdir(), "dn-set-"));
  roots.push(root);
  const cwd = join(root, "project");
  const stateDir = join(root, "ledger");
  const env = {
    ...process.env,
    HOME: root,
    DEVNORM_STATE_DIR: stateDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  mkdirSync(join(cwd, "docs"), { recursive: true });
  const git = (...args: string[]) => gitOrThrow(args, { cwd, env }).trim();
  const put = (name: string, value: string) =>
    writeFileSync(join(cwd, name), value);
  const cli = (command: string, ...args: string[]) => {
    const p = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../src/dn/cli.ts"),
        ...command.split(" "),
        ...args,
      ],
      { cwd, env },
    );
    return { ...JSON.parse(p.stdout.toString()), exit: p.exitCode };
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Dev");
  git("config", "user.email", "dev@example.invalid");
  put(manifest, plan);
  put("design.md", "fixed");
  put(files[0]!, "spec");
  git("add", ".");
  git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  git("switch", "-qc", "feature");
  const route = (...args: string[]) =>
    cli(
      "route --task Design --core-product --task-id T1 --plan-set",
      manifest,
      ...args,
    );
  const prior = (...args: string[]) =>
    cli(
      "review prior --task T1 --author A --reviewer D --verdict PASS",
      ...args,
    );
  const resume = () => cli("handoff --task T1").resume;
  const delivery = (candidateTree: string, combinedTree?: string) =>
    evaluateDelivery({
      cwd,
      stateDir,
      candidateHeadSha: git("rev-parse", "HEAD"),
      candidateTree,
      baseSha,
      combinedTree,
    });
  return { cwd, git, put, cli, route, prior, resume, delivery };
}

test("route and prior bind the manifest and every listed file to the same revision", () => {
  const f = project();
  expect(f.prior("--plan-set", manifest).ok).toBe(false);
  const registered = f.route("--cwd", "docs");
  expect(registered).toMatchObject({
    exit: 0,
    planSource: "set:" + manifest,
    routeRevision: 1,
  });
  expect(f.route().planSha256).toBe(registered.planSha256);
  for (const arg of [
    ["--plan-file", "design.md"],
    ["--plan-sha", registered.planSha256],
    ["--plan-set", manifest],
  ]) {
    expect(f.route(...arg).exit).toBe(2);
    expect(f.prior("--plan-set", manifest, ...arg).exit).toBe(2);
  }
  expect(f.prior("--plan-sha", registered.planSha256).ok).toBe(false);
  expect(f.prior("--plan-file", manifest).ok).toBe(false);
  f.put("alias.json", plan);
  expect(f.prior("--plan-set", "alias.json").ok).toBe(false);
  expect(f.resume().action).toBe("prior_review");
  expect(f.prior("--plan-set", manifest).recorded).toBe(true);
  f.put("results.md", "append-only results");
  expect(f.resume()).toMatchObject({
    planStatus: "matched",
    action: "implement",
  });
  f.put("design.md", "changed");
  expect(f.resume()).toMatchObject({
    planStatus: "changed",
    action: "revise_plan",
  });
  expect(f.prior("--plan-set", manifest).ok).toBe(false);
  const updated = f.route();
  expect(updated.routeRevision).toBe(2);
  expect(updated.planSha256).not.toBe(registered.planSha256);
  expect(f.resume().action).toBe("prior_review");
  expect(f.prior("--plan-set", manifest, "--revision", "1").ok).toBe(false);
  expect(f.prior("--plan-set", manifest, "--revision", "2").recorded).toBe(
    true,
  );
  f.put(manifest, JSON.stringify({ files }));
  expect(f.resume().action).toBe("revise_plan");
  expect(f.route().routeRevision).toBe(3);
  expect(f.resume().action).toBe("prior_review");
}, 15000);

test("legacy pre-registration digest approval cannot apply to a newly registered set", () => {
  const f = project();
  const { digest } = readPlanSet(f.cwd, manifest);
  expect(f.prior("--plan-sha", digest).recorded).toBe(true);
  expect(f.route().routeRevision).toBe(2);
  expect(f.resume().action).toBe("prior_review");
  expect(f.prior("--plan-set", manifest).recorded).toBe(true);
  expect(f.route().routeRevision).toBe(2);
  expect(f.resume().action).toBe("implement");
});

test("formal without prior checks the plan against both Git trees, including target-only drift", () => {
  const f = project();
  expect(
    f.cli("route --task Simple --direct --task-id T1 --plan-set", manifest).ok,
  ).toBe(false);
  expect(
    f.cli("route --task Repair --core-product --plan-set", manifest).ok,
  ).toBe(false);
  expect(
    f.cli(
      "route --task Repair --direct --regression --task-id T1 --plan-set",
      manifest,
    ),
  ).toMatchObject({ exit: 0, class: "formal", prior_review: false });
  f.put("result.log", "observed");
  f.git("add", ".");
  f.git("commit", "-qm", "candidate");
  const tree = f.git("rev-parse", "HEAD^{tree}");
  const clean = f.delivery(tree);
  expect(clean.planSets).toEqual(["T1"]);
  expect(clean.missing.join()).not.toContain("plan-mismatch");
  f.git("switch", "-q", "main");
  f.put("design.md", "target");
  f.git("commit", "-qam", "target-side plan drift");
  f.git("switch", "-q", "feature");
  const merged = f.git("merge-tree", "--write-tree", "main", "HEAD");
  expect(f.delivery(tree, merged).missing.join()).toContain("plan-mismatch:T1");
  expect(f.delivery(merged, tree).missing.join()).toContain("plan-mismatch:T1");
  f.git("rm", "-q", "design.md");
  f.put("fixed", "fixed");
  symlinkSync("fixed", join(f.cwd, "design.md"));
  f.git("add", ".");
  expect(f.delivery(f.git("write-tree")).missing.join()).toContain(
    "plan-mismatch:T1",
  );
});

test("plan set rejects ambiguous JSON, invalid checks, duplicate or unsafe paths and links", () => {
  const f = project();
  expect(f.route("--plan-set=" + manifest)).toMatchObject({
    exit: 2,
    error: "duplicate-flag:--plan-set",
  });
  const read = () => readPlanSet(f.cwd, manifest);
  const original = read();
  expect(original.checks).toEqual([check]);
  expect(
    readPlanSet(
      join(f.cwd, "docs"),
      manifest,
      f.git("rev-parse", "HEAD^{tree}"),
    ),
  ).toEqual(original);
  f.put(manifest, plan + "\n");
  expect(read().digest).not.toBe(original.digest);
  const alternate = {
    ...check,
    target: "host",
    artifact: "b".repeat(64),
    optional: true,
  };
  f.put(manifest, JSON.stringify({ files, checks: [check, alternate] }));
  expect(read().checks).toEqual([check, alternate]);
  f.put(manifest, '{"files":[],"\\u0066iles":["design.md"]}');
  expect(read).toThrow("duplicate-json-key");
  expect(f.route()).toMatchObject({ exit: 2, taskRoutePersisted: false });
  f.put("../outside", "outside");
  symlinkSync("docs", join(f.cwd, "alias"));
  symlinkSync("design.md", join(f.cwd, "copy"));
  symlinkSync(manifest, join(f.cwd, "alias.json"));
  f.put(manifest, plan);
  expect(() => readPlanSet(f.cwd, "alias.json")).toThrow(
    "invalid-plan-set-file",
  );
  for (const value of [
    { files: [] },
    { files, extra: 1 },
    { files: ["design.md", "design.md"] },
    { files, checks: [check, { ...check, assertion: "different" }] },
    ...[
      { stage: "other" },
      { id: " " },
      { artifact: "abc" },
      { expected: 42 },
      { extra: 1 },
      { optional: "false" },
    ].map((patch) => ({ files, checks: [{ ...check, ...patch }] })),
    ...[
      manifest,
      "../outside",
      join(f.cwd, "design.md"),
      ".git/HEAD",
      "missing",
      "./design.md",
      "docs/../design.md",
      "docs",
      "copy",
      "alias/方案 [1].md",
    ].map((file) => ({ files: [file] })),
  ]) {
    f.put(manifest, JSON.stringify(value));
    expect(read, JSON.stringify(value)).toThrow();
  }
});
