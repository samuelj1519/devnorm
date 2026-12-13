import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import spec from "../spec/generated/spec.json";
import { gitOrThrow } from "../src/shared/git.ts";
import { classifyTlcResult } from "../src/spec/sync.ts";

test("formal target writes share obligations while task commits keep the staged quick check", () => {
  for (const op of ["commitTarget", "pushTarget", "merge", "publish"]) {
    const gate = spec.gates.find((g) => g.op === op);
    expect(gate?.needsTrustedFull).toBe(true);
    expect(gate?.requires).toEqual(
      expect.arrayContaining([
        "authorized",
        "priorReviewIfRequired",
        "independentReviewIfFormal",
        "trustedFull(base,candidate)",
        "testGuard",
      ]),
    );
  }
  expect(spec.gates.find((g) => g.op === "commitTask")?.requires).toEqual([
    "authorized",
    "stagedQuickCheck",
    "testGuard",
  ]);
});

test("each ReleaseRefs mutation must violate its own declared invariant", () => {
  const protocol = spec.protocols.find((p) => p.id === "ReleaseRefs")!;
  const mappings = protocol.mutationInvariants!;
  expect(Object.keys(mappings).sort()).toEqual(
    [...protocol.mutatedGuards].sort(),
  );
  for (const expectedInvariant of Object.values(mappings)) {
    expect(protocol.invariants).toContain(expectedInvariant);
    const classify = (status: number, stdout: string) =>
      classifyTlcResult({
        status,
        signal: null,
        stdout,
        stderr: "",
        mode: "mutation",
        expectedInvariant,
        invariants: protocol.invariants,
        properties: protocol.properties,
      });
    const wrong = protocol.invariants.find(
      (name) => name !== expectedInvariant,
    )!;
    expect(classify(12, `Invariant ${expectedInvariant} is violated.`).ok).toBe(
      true,
    );
    expect(classify(12, `Invariant ${wrong} is violated.`).ok).toBe(false);
    expect(classify(13, "Temporal properties were violated.").ok).toBe(false);
  }
});

test("real dn decisions on a persistent SQLite ledger and changing Git objects match the Lean traces", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dn-task-trace-"));
  const cwd = path.join(dir, "repo");
  const env = {
    ...process.env,
    HOME: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    DEVNORM_STATE_DIR: path.join(dir, "state"),
  };
  const git = (...args: string[]) => gitOrThrow(args, { cwd, env }).trim();
  const commit = (message: string) => {
    git("add", ".");
    git("commit", "-m", message);
  };
  const cli = path.resolve(import.meta.dir, "../src/dn/cli.ts");
  const dn = (...args: string[]) => {
    const res = spawnSync(process.execPath, ["--no-install", cli, ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    const out = JSON.parse(res.stdout) as {
      ok: boolean;
      gate?: string;
      error?: string;
      fail?: string[];
      candidateId?: string;
      reviewId?: string;
      taskId?: string;
    };
    expect(res.status, `${args.join(" ")}\n${res.stdout}\n${res.stderr}`).toBe(
      out.ok ? 0 : 1,
    );
    return out;
  };
  const plan = path.join(cwd, "plan.md");
  const approvePlan = () => {
    const route = dn(
      "route",
      "--known",
      "--reversible",
      "--bounded",
      "--core-product",
      "--no-contract",
      "--no-guarantee",
      "--task-id",
      "T1",
      "--plan-file",
      "plan.md",
    );
    expect(route.taskId).toBe("T1");
    expect(
      dn(
        "review",
        "prior",
        "--task",
        "T1",
        "--author",
        "A",
        "--reviewer",
        "D",
        "--verdict",
        "PASS",
        "--plan-file",
        "plan.md",
      ).ok,
    ).toBe(true);
  };
  const pin = (author: string) => {
    const result = dn("candidate", "pin", "--author", author, "--task", "T1");
    expect(result.ok).toBe(true);
    expect(result.taskId).toBe("T1");
    return result.candidateId!;
  };
  const open = (candidate: string, reviewer: string) =>
    dn(
      "review",
      "open",
      "--candidate",
      candidate,
      "--base",
      "main",
      "--reviewer",
      reviewer,
    );
  const sign = (candidate: string) => {
    const review = open(candidate, "C");
    expect(review.ok).toBe(true);
    expect(
      dn(
        "review",
        "sign",
        "--review",
        review.reviewId!,
        "--reviewer",
        "C",
        "--verdict",
        "PASS",
      ).ok,
    ).toBe(true);
  };
  const gate = () => {
    const result = dn("gate", "integrate", "--base", "main");
    expect(result.gate).toBe("integrate");
    if (!result.ok)
      expect(result.fail?.join(" ")).toMatch(/review|plan|prior/i);
    return result.ok;
  };
  try {
    mkdirSync(path.join(cwd, ".devnorm"), { recursive: true });
    git("init", "-b", "main");
    git("config", "user.name", "Trace");
    git("config", "user.email", "trace@example.invalid");
    writeFileSync(
      path.join(cwd, ".devnorm", "config.json"),
      JSON.stringify({
        quickCmd: ["true"],
        fullCmd: ["true"],
        targetBranches: ["main"],
      }),
    );
    commit("register main");
    git("switch", "-c", "feature");
    writeFileSync(plan, "v1\n");
    approvePlan();
    writeFileSync(path.join(cwd, "a.ts"), "export const a = 10;\n");
    commit("A implements v1");
    const first = pin("A");
    const unsigned = gate();
    sign(first);
    const signed = gate();
    writeFileSync(path.join(cwd, "b.ts"), "export const b = 20;\n");
    commit("B retains A and adds a second feature");
    const second = pin("B");
    const revised = gate();
    const authorA = open(second, "A");
    const authorB = open(second, "B");
    for (const author of [authorA, authorB]) {
      if (!author.ok)
        expect(author.error).toMatch(/author|contribut|disqualif/);
    }
    sign(second);
    const independent = gate();

    git("switch", "main");
    writeFileSync(path.join(cwd, "base.md"), "parallel update\n");
    commit("advance main");
    git("switch", "feature");
    const newBase = gate();
    sign(second);
    expect(gate()).toBe(true);

    writeFileSync(plan, "v2\n");
    commit("unregistered plan change");
    sign(pin("B"));
    const newPlan = gate();
    approvePlan();
    writeFileSync(path.join(cwd, "b.ts"), "export const b = 30;\n");
    commit("implement approved plan v2");
    sign(pin("B"));
    const reapproved = gate();

    expect({
      unsigned,
      signed,
      revised,
      authorA: authorA.ok,
      authorB: authorB.ok,
      independent,
      newBase,
      newPlan,
      reapproved,
    }).toEqual(spec.taskSamples);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
