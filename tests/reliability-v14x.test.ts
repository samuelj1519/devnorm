import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditProject } from "../src/dn/audit.ts";
import {
  checkBudget,
  grantBudgetAuthority,
  initBudget,
  reserveBudget,
  settleBudget,
} from "../src/dn/budget.ts";
import { gateCommit, gateIntegrate, gatePush } from "../src/dn/gates.ts";
import {
  closeHealthCycle,
  openHealthCycle,
  recordHealthFinding,
  runHealthChecks,
} from "../src/dn/health.ts";
import { initProjectHarness } from "../src/dn/init.ts";
import { checkDeliveryReport } from "../src/dn/report.ts";
import { openReview, pinCandidate, signReview } from "../src/dn/review.ts";
import { resolveStateDir } from "../src/dn/state.ts";
import { evaluateTestGuard, runGitTestGuard } from "../src/guard/test-guard.ts";
import { buildKit } from "../src/kit/build.ts";
import { readbackRemote, releaseVersion } from "../src/kit/release.ts";
import {
  computeBoundVerifyKey,
  computeToolchainLockHash,
  isValidReleaseAttestation,
  MANDATORY_FULL_VERIFY_STEPS,
  runVerify,
} from "../src/kit/verify.ts";
import {
  getHeadCommit,
  getHeadTree,
  git,
  gitOrThrow,
} from "../src/shared/git.ts";
import { sha256Bytes } from "../src/shared/hash.ts";
import { classifyTlcResult } from "../src/spec/sync.ts";

const rootDir = path.resolve(import.meta.dir, "..");
const dnCliPath = path.resolve(rootDir, "src/dn/cli.ts");

function runDn(args: string[], cwd?: string) {
  return spawnSync(process.execPath, ["--no-install", dnCliPath, ...args], {
    cwd: cwd ?? rootDir,
    encoding: "utf8",
  });
}

function initTempGitRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  gitOrThrow(["init", "-b", "main", dir]);
  gitOrThrow(["config", "user.email", "dev@test.local"], { cwd: dir });
  gitOrThrow(["config", "user.name", "Dev"], { cwd: dir });
}

describe("v1.4.x reliability & evidence-integrity regressions", () => {
  test("TLC result classifier rejects ConfigFileException/255, deadlocks, timeouts, and accepts real exit 12/13 violations", () => {
    expect(
      classifyTlcResult({
        status: 255,
        signal: null,
        stdout: "Error: TLC threw an unexpected exception.",
        stderr: "ConfigFileException: File not found",
        mode: "mutation",
        invariants: ["NoSendWithoutLock"],
        properties: ["EventuallyTerminal"],
      }).ok,
    ).toBe(false);

    expect(
      classifyTlcResult({
        status: 0,
        signal: null,
        stdout: "Model checking completed. No error has been found.",
        stderr: "",
        mode: "mutation",
        invariants: ["NoSendWithoutLock"],
        properties: [],
      }).kind,
    ).toBe("unexpected_pass");

    expect(
      classifyTlcResult({
        status: 11,
        signal: null,
        stdout: "Error: Deadlock reached.",
        stderr: "",
        mode: "mutation",
        invariants: ["NoSendWithoutLock"],
        properties: [],
      }).ok,
    ).toBe(false);

    const invCaught = classifyTlcResult({
      status: 12,
      signal: null,
      stdout: "Error: Invariant NoSendWithoutLock is violated.",
      stderr: "",
      mode: "mutation",
      invariants: ["NoSendWithoutLock"],
      properties: [],
    });
    expect(invCaught.ok).toBe(true);
    expect(invCaught.violated).toBe("NoSendWithoutLock");

    const undeclared = classifyTlcResult({
      status: 12,
      signal: null,
      stdout: "Error: Invariant OtherInvariant is violated.",
      stderr: "",
      mode: "mutation",
      invariants: ["NoSendWithoutLock"],
      properties: [],
    });
    expect(undeclared.ok).toBe(false);

    const livenessCaught = classifyTlcResult({
      status: 13,
      signal: null,
      stdout: "Error: Temporal properties were violated.",
      stderr: "",
      mode: "mutation",
      invariants: [],
      properties: ["EventuallyTerminal"],
    });
    expect(livenessCaught.ok).toBe(true);
    expect(livenessCaught.kind).toBe("property_violated");

    const normalOk = classifyTlcResult({
      status: 0,
      signal: null,
      stdout: "Model checking completed. No error has been found.",
      stderr: "",
      mode: "normal",
      invariants: ["TypeOK"],
      properties: [],
    });
    expect(normalOk.ok).toBe(true);
  });

  test("dn route CLI fails closed on missing facts, honors --direct, escalates regression/failed-attempts, and rejects invalid diff-base", () => {
    const bare = runDn([
      "route",
      "--task",
      "Change OAuth login session boundary and permission middleware",
    ]);
    expect(bare.status).toBe(2);
    const bareJson = JSON.parse(bare.stdout.trim()) as {
      ok: boolean;
      error: string;
      missingFacts: string[];
    };
    expect(bareJson.ok).toBe(false);
    expect(bareJson.error).toBe("incomplete-route-facts");
    expect(bareJson.missingFacts.length).toBeGreaterThanOrEqual(4);

    // Explicit --direct confirms benign facts
    const direct = runDn([
      "route",
      "--task",
      "Fix off-by-one bug in date formatting helper",
      "--direct",
    ]);
    expect(direct.status).toBe(0);
    const directJson = JSON.parse(direct.stdout.trim()) as {
      ok: boolean;
      class: string;
      prior_review: boolean;
    };
    expect(directJson.ok).toBe(true);
    expect(directJson.class).toBe("direct");
    expect(directJson.prior_review).toBe(false);

    // --failed-attempts 2 forces unknown -> formal + prior_review
    const repeated = runDn([
      "route",
      "--task",
      "Fix recurring checkout bug",
      "--failed-attempts",
      "2",
    ]);
    expect(repeated.status).toBe(0);
    const repJson = JSON.parse(repeated.stdout.trim()) as {
      ok: boolean;
      class: string;
      prior_review: boolean;
      signals: string[];
    };
    expect(repJson.ok).toBe(true);
    expect(repJson.class).toBe("formal");
    expect(repJson.prior_review).toBe(true);
    expect(repJson.signals).toContain("repeated-failed-repairs:2");

    // --regression alone still requires prior-review facts; with benign prior-review facts -> formal, prior_review=false
    const regIncomplete = runDn([
      "route",
      "--task",
      "Fix regression",
      "--regression",
    ]);
    expect(regIncomplete.status).toBe(2);

    const regComplete = runDn([
      "route",
      "--task",
      "Fix regression",
      "--regression",
      "--known",
      "--reversible",
      "--no-core-product",
      "--no-guarantee",
    ]);
    expect(regComplete.status).toBe(0);
    const regJson = JSON.parse(regComplete.stdout.trim()) as {
      class: string;
      prior_review: boolean;
    };
    expect(regJson.class).toBe("formal");
    expect(regJson.prior_review).toBe(false);

    // Contradictory flags & invalid diff-base fail closed (exit 2)
    expect(
      runDn(["route", "--task", "x", "--direct", "--core-product"]).status,
    ).toBe(2);
    expect(runDn(["route", "--task", "x", "--known", "--unknown"]).status).toBe(
      2,
    );
    expect(
      runDn(["route", "--task", "x", "--direct", "--diff-base", "no-such-ref"])
        .status,
    ).toBe(2);
  });

  test("test-guard catches CJK path deletion, multi-line assertion value edits, and avoids parallel-merge false positives", () => {
    // 1. Multi-line expect().toEqual({ ... }) value mutation caught alongside source change
    const beforeMulti = `test("tax", () => {\n  expect(order).toEqual({\n    tax: 2,\n    total: 102,\n  });\n});\n`;
    const afterMulti = `test("tax", () => {\n  expect(order).toEqual({\n    tax: 3,\n    total: 102,\n  });\n});\n`;
    const multiRes = evaluateTestGuard(
      [
        {
          file: "src/tax.ts",
          status: "M",
          before: "export const tax = 2;",
          after: "export const tax = 3;",
          diffSha256: "a".repeat(64),
        },
        {
          file: "tests/tax.test.ts",
          status: "M",
          before: beforeMulti,
          after: afterMulti,
          diffSha256: "b".repeat(64),
        },
      ],
      new Map(),
    );
    expect(multiRes.violations.map((v) => v.rule)).toContain(
      "source-and-assertion",
    );

    // Purely additive multi-line assertion still passes
    const addedMulti =
      beforeMulti +
      `test("extra", () => {\n  expect(extra).toEqual({\n    ok: true,\n  });\n});\n`;
    const addRes = evaluateTestGuard(
      [
        {
          file: "src/tax.ts",
          status: "M",
          before: "a",
          after: "b",
          diffSha256: "a".repeat(64),
        },
        {
          file: "tests/tax.test.ts",
          status: "M",
          before: beforeMulti,
          after: addedMulti,
          diffSha256: "c".repeat(64),
        },
      ],
      new Map(),
    );
    expect(addRes.violations).toEqual([]);

    // 2. CJK test file deletion caught even with default core.quotepath=true
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-tg-v14x-"));
    try {
      const repo = path.join(tmp, "repo");
      initTempGitRepo(repo);
      gitOrThrow(["config", "core.quotepath", "true"], { cwd: repo });
      mkdirSync(path.join(repo, "tests"), { recursive: true });
      writeFileSync(
        path.join(repo, "tests/支付.test.ts"),
        "expect(1).toBe(1);\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "init"], { cwd: repo });

      gitOrThrow(["rm", "tests/支付.test.ts"], { cwd: repo });
      const cjkDel = runGitTestGuard({ cwd: repo, mode: "staged" });
      expect(cjkDel.ok).toBe(false);
      expect(cjkDel.checkedTestFiles).toBe(1);
      expect(cjkDel.violations[0]?.rule).toBe("delete-or-rename");
      expect(cjkDel.violations[0]?.file).toBe("tests/支付.test.ts");

      // 3. Parallel development: main adds a new test while feature branch edits README -> gateIntegrate passes!
      gitOrThrow(["reset", "--hard", "HEAD"], { cwd: repo });
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({ fullCmd: ["true"], targetBranches: ["main"] }),
      );
      writeFileSync(path.join(repo, "README.md"), "v1\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "add config"], { cwd: repo });

      gitOrThrow(["checkout", "-b", "feat-docs"], { cwd: repo });
      writeFileSync(path.join(repo, "README.md"), "v2\n");
      gitOrThrow(["add", "README.md"], { cwd: repo });
      gitOrThrow(["commit", "-m", "docs update"], { cwd: repo });

      gitOrThrow(["checkout", "main"], { cwd: repo });
      writeFileSync(
        path.join(repo, "tests/parallel.test.ts"),
        "expect(2).toBe(2);\n",
      );
      gitOrThrow(["add", "tests/parallel.test.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "main adds test"], { cwd: repo });

      gitOrThrow(["checkout", "feat-docs"], { cwd: repo });
      const intRes = gateIntegrate({ cwd: repo, base: "main" });
      expect(intRes.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("gateIntegrate enforces FAIL > PENDING > PASS precedence and target base alignment; gateCommit/gatePush protect targetBranches", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-gates-v14x-"));
    try {
      const repo = path.join(tmp, "repo");
      const stateDir = path.join(tmp, "state");
      initTempGitRepo(repo);

      // dn init writes targetBranches: ["main"] so committing on main enforces fullCmd
      const init = initProjectHarness({
        cwd: repo,
        quickCmd: "true",
        fullCmd: "false",
        installHooks: false,
        force: true,
      });
      expect(init.ok).toBe(true);
      writeFileSync(path.join(repo, "a.txt"), "v1\n");
      gitOrThrow(["add", "a.txt"], { cwd: repo });
      const onMainFail = gateCommit({ cwd: repo });
      expect(onMainFail.ok).toBe(false);
      expect(onMainFail.isTargetBranch).toBe(true);
      expect(onMainFail.checkKind).toBe("fullCmd");

      // Fix fullCmd -> commit base on main, then test feature branch review precedence & moved base
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          quickCmd: ["true"],
          fullCmd: ["true"],
          targetBranches: ["main"],
        }),
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "base"], { cwd: repo });

      gitOrThrow(["checkout", "-b", "feat"], { cwd: repo });
      writeFileSync(path.join(repo, "feat.txt"), "f1\n");
      gitOrThrow(["add", "feat.txt"], { cwd: repo });
      gitOrThrow(["commit", "-m", "feat"], { cwd: repo });

      const pin = pinCandidate({
        cwd: repo,
        authorSession: "author",
        stateDir,
      });
      const cid = (pin as { candidateId: string }).candidateId;
      const r1 = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "rev-1",
        baseSha: "main",
        stateDir,
      });
      expect(r1.ok).toBe(true);
      signReview({
        cwd: repo,
        reviewId: (r1 as { reviewId: string }).reviewId,
        reviewerSession: "rev-1",
        verdict: "PASS",
        stateDir,
      });
      expect(
        gateIntegrate({
          cwd: repo,
          base: "main",
          requireReview: true,
          stateDir,
        }).ok,
      ).toBe(true);

      // A second non-author reviewer signs FAIL on the SAME candidate tree -> MUST block despite earlier PASS!
      const r2 = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "rev-2",
        baseSha: "main",
        stateDir,
      });
      signReview({
        cwd: repo,
        reviewId: (r2 as { reviewId: string }).reviewId,
        reviewerSession: "rev-2",
        verdict: "FAIL",
        gaps: ["race condition"],
        stateDir,
      });
      const blockedByFail = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: true,
        stateDir,
      });
      expect(blockedByFail.ok).toBe(false);
      expect(
        blockedByFail.fail.some((f) =>
          f.includes("candidate-has-failed-review"),
        ),
      ).toBe(true);

      // New commit with PASS against old main, then main advances -> base mismatch blocks!
      writeFileSync(path.join(repo, "feat.txt"), "f2\n");
      gitOrThrow(["add", "feat.txt"], { cwd: repo });
      gitOrThrow(["commit", "-m", "feat v2"], { cwd: repo });
      const pin2 = pinCandidate({
        cwd: repo,
        authorSession: "author",
        stateDir,
      });
      const r3 = openReview({
        cwd: repo,
        candidateId: (pin2 as { candidateId: string }).candidateId,
        reviewerSession: "rev-3",
        baseSha: "main",
        stateDir,
      });
      signReview({
        cwd: repo,
        reviewId: (r3 as { reviewId: string }).reviewId,
        reviewerSession: "rev-3",
        verdict: "PASS",
        stateDir,
      });

      gitOrThrow(["checkout", "main"], { cwd: repo });
      writeFileSync(path.join(repo, "main-only.txt"), "m2\n");
      gitOrThrow(["add", "main-only.txt"], { cwd: repo });
      gitOrThrow(["commit", "-m", "main moved"], { cwd: repo });
      gitOrThrow(["checkout", "feat"], { cwd: repo });

      const staleBase = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: true,
        stateDir,
      });
      expect(staleBase.ok).toBe(false);
      expect(
        staleBase.fail.some((f) => f.includes("review-base-mismatch")),
      ).toBe(true);

      // Also verify --base-less default `openReview` is invalidated when target base advances!
      const rNoBase = openReview({
        cwd: repo,
        candidateId: (pin2 as { candidateId: string }).candidateId,
        reviewerSession: "rev-nobase",
        stateDir,
      });
      signReview({
        cwd: repo,
        reviewId: (rNoBase as { reviewId: string }).reviewId,
        reviewerSession: "rev-nobase",
        verdict: "PASS",
        stateDir,
      });
      const stillStaleBase = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: true,
        stateDir,
      });
      expect(stillStaleBase.ok).toBe(false);
      expect(
        stillStaleBase.fail.some((f) => f.includes("review-base-mismatch")),
      ).toBe(true);

      // pre-push target protection: reject target branch deletion (zero SHA) and weakened test push
      const delTarget = gatePush({
        cwd: repo,
        prePush: true,
        prePushStdin: `refs/heads/main ${"0".repeat(40)} refs/heads/main ${getHeadCommit(repo)}\n`,
        stateDir,
      });
      expect(delTarget.ok).toBe(false);
      expect(
        delTarget.fail?.some((f) => f.includes("cannot-delete-target-branch")),
      ).toBe(true);

      // pre-push runs test-guard on pushed target commit range
      gitOrThrow(["checkout", "main"], { cwd: repo });
      mkdirSync(path.join(repo, "tests"), { recursive: true });
      writeFileSync(
        path.join(repo, "tests/keep.test.ts"),
        "expect(1).toBe(1);\nexpect(2).toBe(2);\n",
      );
      gitOrThrow(["add", "tests/keep.test.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "add test"], { cwd: repo });
      const prevMain = getHeadCommit(repo);
      writeFileSync(
        path.join(repo, "tests/keep.test.ts"),
        "expect(1).toBe(1);\n",
      );
      gitOrThrow(["add", "tests/keep.test.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "weaken test"], { cwd: repo });
      const badMain = getHeadCommit(repo);
      const pushWeakened = gatePush({
        cwd: repo,
        prePush: true,
        prePushStdin: `refs/heads/main ${badMain} refs/heads/main ${prevMain}\n`,
        stateDir,
      });
      expect(pushWeakened.ok).toBe(false);
      expect(
        pushWeakened.fail?.some((f) => f.includes("assertion-decrease")),
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("release & gatePush use actual push URL on fetch/push split, refuse remote rewind after fetch, and keep non-bare kit clean", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-rel-v14x-"));
    try {
      const srcRepo = path.join(tmp, "source");
      const kitRepo = path.join(tmp, "kit");
      const fetchBare = path.join(tmp, "fetch-remote.git");
      const emptyPushBare = path.join(tmp, "empty-push-remote.git");

      gitOrThrow(["init", "--bare", "-b", "main", fetchBare]);
      gitOrThrow(["init", "--bare", "-b", "main", emptyPushBare]);
      initTempGitRepo(srcRepo);
      gitOrThrow(["remote", "add", "origin", fetchBare], { cwd: srcRepo });

      for (const rel of [
        "package.json",
        ".bun-version",
        "bun.lock",
        "spec.lock.json",
        "spec/generated",
        "kit",
        "vendor",
        "delivery/licenses",
        "standard",
        "LICENSE",
        "SECURITY.md",
        "CHANGELOG.md",
        "CONTRIBUTING.md",
        "src",
      ]) {
        cpSync(path.join(rootDir, rel), path.join(srcRepo, rel), {
          recursive: true,
        });
      }
      if (
        spawnSync("cp", [
          "-cR",
          path.join(rootDir, "node_modules"),
          path.join(srcRepo, "node_modules"),
        ]).status !== 0
      ) {
        symlinkSync(
          path.join(rootDir, "node_modules"),
          path.join(srcRepo, "node_modules"),
        );
      }
      writeFileSync(
        path.join(srcRepo, ".gitignore"),
        "/node_modules/\n/.cache/\n",
      );
      gitOrThrow(["add", "."], { cwd: srcRepo });
      gitOrThrow(["commit", "-m", "v1"], { cwd: srcRepo });
      gitOrThrow(["push", "-u", "origin", "main"], { cwd: srcRepo });

      const v1Commit = getHeadCommit(srcRepo);
      gitOrThrow(["tag", "-a", "v6.0.0", v1Commit, "-m", "v6.0.0"], {
        cwd: srcRepo,
      });
      const v1TagObj = gitOrThrow(["rev-parse", "refs/tags/v6.0.0"], {
        cwd: srcRepo,
      }).trim();
      gitOrThrow(["push", "origin", "refs/tags/v6.0.0"], { cwd: srcRepo });

      // Split fetch vs push URL: fetchBare HAS v6.0.0, emptyPushBare is EMPTY!
      gitOrThrow(["remote", "set-url", "--push", "origin", emptyPushBare], {
        cwd: srcRepo,
      });

      // Neither readbackRemote nor gatePush may falsely confirm against the fetch URL!
      const rb = readbackRemote({
        repoDir: srcRepo,
        remote: "origin",
        tag: "v6.0.0",
        expectedCommit: v1Commit,
        expectedTagObject: v1TagObj,
        expectedOldMain: null,
      });
      expect(rb.outcome).toBe("incomplete");
      expect(rb.remoteMain).toBeNull();

      const gp = gatePush({
        cwd: srcRepo,
        remote: "origin",
        readbackRef: "refs/heads/main",
        expectedSha: v1Commit,
      });
      expect(gp.ok).toBe(false);
      expect(gp.status).toBe("mismatch");

      // Remote moves ahead + background fetch -> readbackRemote returns conflict (never rewinds main!)
      gitOrThrow(["remote", "set-url", "--push", "origin", fetchBare], {
        cwd: srcRepo,
      });
      const aheadClone = path.join(tmp, "ahead");
      gitOrThrow(["clone", fetchBare, aheadClone]);
      gitOrThrow(["config", "user.email", "o@test.local"], { cwd: aheadClone });
      gitOrThrow(["config", "user.name", "Other"], { cwd: aheadClone });
      writeFileSync(path.join(aheadClone, "AHEAD.txt"), "newer\n");
      gitOrThrow(["add", "."], { cwd: aheadClone });
      gitOrThrow(["commit", "-m", "ahead commit"], { cwd: aheadClone });
      gitOrThrow(["push", "origin", "main"], { cwd: aheadClone });
      const aheadSha = getHeadCommit(aheadClone);

      // Background fetch updates refs/remotes/origin/main to aheadSha
      gitOrThrow(["fetch", "origin"], { cwd: srcRepo });
      const rbAhead = readbackRemote({
        repoDir: srcRepo,
        remote: "origin",
        tag: "v6.0.1",
        expectedCommit: v1Commit,
        expectedTagObject: v1TagObj,
        expectedOldMain: aheadSha,
      });
      expect(rbAhead.outcome).toBe("conflict");
      expect(rbAhead.detail).toBe("remote-main-diverged");

      // Non-bare kitDir stays clean (0 staged reverse diffs) after local release, and dirty kitDir is rejected
      initTempGitRepo(kitRepo);
      writeFileSync(path.join(kitRepo, "README.md"), "old\n");
      writeFileSync(path.join(kitRepo, "release.json"), "{}\n");
      mkdirSync(path.join(kitRepo, "skills/devnorm"), { recursive: true });
      writeFileSync(path.join(kitRepo, "skills/devnorm/SKILL.md"), "# old\n");
      gitOrThrow(["add", "."], { cwd: kitRepo });
      gitOrThrow(["commit", "-m", "old kit"], { cwd: kitRepo });

      // Plant CI-style `full:<resolvedParentSha>` attestation and verify releaseVersion accepts it
      writeFileSync(
        path.join(srcRepo, "CHANGELOG.md"),
        "# Changelog\n\n## 6.0.2\n\n- Test\n",
      );
      gitOrThrow(["add", "CHANGELOG.md"], { cwd: srcRepo });
      gitOrThrow(["commit", "-m", "v2"], { cwd: srcRepo });
      const srcCommit = getHeadCommit(srcRepo);
      const srcTree = getHeadTree(srcRepo);
      const tcHash = computeToolchainLockHash(srcRepo);
      const guardBase = gitOrThrow(["rev-parse", "HEAD^"], {
        cwd: srcRepo,
      }).trim();
      const built602 = await buildKit(srcRepo, {
        version: "6.0.2",
        dirty: false,
        sourceCommit: srcCommit,
        sourceTree: srcTree,
      });
      const ciKey = computeBoundVerifyKey({
        sourceCommit: srcCommit,
        tree: srcTree,
        version: "6.0.2",
        toolchainLockHash: tcHash,
        modeSuffix: `full:${guardBase}`,
      });
      mkdirSync(path.join(srcRepo, ".cache/verify"), { recursive: true });
      writeFileSync(
        path.join(srcRepo, ".cache/verify", `${ciKey}.json`),
        JSON.stringify({
          schemaVersion: 2,
          key: ciKey,
          sourceCommit: srcCommit,
          version: "6.0.2",
          tree: srcTree,
          toolchainLockHash: tcHash,
          buildHash: built602.buildHash,
          ok: true,
          cached: false,
          cleanWorkingTree: true,
          guardBase,
          elapsedMs: 10,
          steps: MANDATORY_FULL_VERIFY_STEPS.map((id) => ({
            id,
            ok: true,
            exit: 0,
            elapsedMs: 1,
          })),
          createdAt: new Date().toISOString(),
        }),
      );

      // Dirty kitDir rejected BEFORE tagging srcRepo with v6.0.2
      writeFileSync(path.join(kitRepo, "README.md"), "dirty\n");
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "6.0.2",
          localOnly: true,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("Kit working tree is dirty");
      expect(
        git(["rev-parse", "--verify", "refs/tags/v6.0.2"], { cwd: srcRepo })
          .code,
      ).not.toBe(0);

      // Clean kitDir succeeds AND leaves kit working tree/index 100% clean!
      gitOrThrow(["checkout", "--", "README.md"], { cwd: kitRepo });
      const relOk = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "6.0.2",
        localOnly: true,
        allowLocalVerify: true,
      });
      expect(relOk.ok).toBe(true);
      expect(
        gitOrThrow(["status", "--porcelain"], { cwd: kitRepo }).trim(),
      ).toBe("");
      expect(existsSync(path.join(kitRepo, "skills/devnorm/SKILL.md"))).toBe(
        true,
      );

      // Detached HEAD or non-main branch is rejected
      gitOrThrow(["checkout", "-b", "not-main"], { cwd: srcRepo });
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "6.0.3",
          localOnly: true,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("refs/heads/main");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("buildKit outDir refuses unmanaged non-empty dirs and Git repos, while allowing managed preview overwrites", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-outdir-"));
    try {
      const unmanaged = path.join(tmp, "unmanaged");
      mkdirSync(unmanaged, { recursive: true });
      writeFileSync(path.join(unmanaged, "important.txt"), "keep me");
      await expect(
        buildKit(rootDir, {
          version: "6.0.0",
          dirty: true,
          sourceCommit: "a".repeat(40),
          sourceTree: "b".repeat(40),
          outDir: unmanaged,
        }),
      ).rejects.toThrow("unmanaged");
      expect(readFileSync(path.join(unmanaged, "important.txt"), "utf8")).toBe(
        "keep me",
      );

      // Fresh preview succeeds, and re-running into the same managed preview dir succeeds
      const managed = path.join(tmp, "managed-preview");
      await buildKit(rootDir, {
        version: "6.0.0",
        dirty: true,
        sourceCommit: "a".repeat(40),
        sourceTree: "b".repeat(40),
        outDir: managed,
      });
      expect(existsSync(path.join(managed, "release.json"))).toBe(true);
      await buildKit(rootDir, {
        version: "6.0.1",
        dirty: true,
        sourceCommit: "a".repeat(40),
        sourceTree: "b".repeat(40),
        outDir: managed,
      });

      // Adding .git inside managed dir (like ../devnorm-kit!) MUST block overwrite!
      mkdirSync(path.join(managed, ".git"), { recursive: true });
      await expect(
        buildKit(rootDir, {
          version: "6.0.2",
          dirty: true,
          sourceCommit: "a".repeat(40),
          sourceTree: "b".repeat(40),
          outDir: managed,
        }),
      ).rejects.toThrow("Git repository");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("state dir normalizes to Git root, health run reports partial on mixed pass/not_run, audit detects hook mismatch, and report check verifies HEAD & failures", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-honesty-"));
    const origDevnormState = process.env.DEVNORM_STATE_DIR;
    const origTmpdir = process.env.TMPDIR;
    try {
      const repo = path.join(tmp, "repo");
      initTempGitRepo(repo);
      const sub = path.join(repo, "src/nested");
      mkdirSync(sub, { recursive: true });
      writeFileSync(path.join(sub, "a.ts"), "export const a = 1;\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "init"], { cwd: repo });

      // 1. State dir from repo root and nested subdir MUST be identical (isolated from caller env!)
      const isoTmp = path.join(tmp, "iso-state-tmp");
      mkdirSync(isoTmp, { recursive: true });
      const prevDevnormState = process.env.DEVNORM_STATE_DIR;
      const prevTmpdir = process.env.TMPDIR;
      delete process.env.DEVNORM_STATE_DIR;
      process.env.TMPDIR = isoTmp;

      expect(resolveStateDir(repo)).toBe(resolveStateDir(sub));

      // Verify 2nd occurrence across repo root and nested subdir triggers prevention!
      expect(openHealthCycle({ cwd: repo, cycleId: "c1" }).ok).toBe(true);
      const f1 = recordHealthFinding({
        cwd: repo,
        cycleId: "c1",
        issueClass: "drift",
        summary: "from root",
      });
      expect((f1 as { classOccurrences?: number }).classOccurrences).toBe(1);
      expect(closeHealthCycle({ cwd: repo, cycleId: "c1" }).ok).toBe(true);

      expect(openHealthCycle({ cwd: sub, cycleId: "c2" }).ok).toBe(true);
      const f2 = recordHealthFinding({
        cwd: sub,
        cycleId: "c2",
        issueClass: "drift",
        summary: "from subdir",
      });
      expect((f2 as { classOccurrences?: number }).classOccurrences).toBe(2);
      expect((f2 as { requiresPrevention?: boolean }).requiresPrevention).toBe(
        true,
      );
      expect(closeHealthCycle({ cwd: sub, cycleId: "c2" }).ok).toBe(false);

      if (prevDevnormState === undefined) {
        delete process.env.DEVNORM_STATE_DIR;
      } else {
        process.env.DEVNORM_STATE_DIR = prevDevnormState;
      }
      if (prevTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = prevTmpdir;
      }

      // 2. health run with 1 pass + 1 missing tool -> status "partial" (NOT "passed")
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          hooksInstalled: true,
          fullCmd: ["true"],
          healthCmds: [
            { name: "ok-one", cmd: ["true"] },
            { name: "missing-one", cmd: ["__missing_binary_v14x__"] },
          ],
        }),
      );
      const hRes = runHealthChecks({ cwd: repo });
      expect(hRes.ok).toBe(true);
      if (hRes.ok) {
        expect(hRes.report.status).toBe("partial");
        expect(hRes.report.passedCount).toBe(1);
        expect(hRes.report.notRunCount).toBe(1);
      }

      // 3. audit catches config.hooksInstalled=true mismatch when physical git hooks are missing
      const aud = auditProject({ cwd: repo });
      expect(aud.ok).toBe(true);
      if (aud.ok) {
        expect(
          aud.report.uncovered.some((u) =>
            u.includes("config-hooksInstalled-mismatch-with-git-hooks"),
          ),
        ).toBe(true);
      }

      // 4. report check catches stale HEAD, missing physical hooks despite hooksInstalled=true, empty verified, and exit!=0
      const head = getHeadCommit(repo);
      const staleHeadRep = checkDeliveryReport({
        cwd: repo,
        rawJson: JSON.stringify({
          headSha: "deadbee",
          verified: [{ check: "full", exit: 0 }],
          gaps: [],
          unrun: [],
          uncovered: ["hooks missing"],
        }),
      });
      expect(staleHeadRep.ok).toBe(false);
      expect(staleHeadRep.fail.some((f) => f.includes("stale-head-sha"))).toBe(
        true,
      );

      const emptyVerRep = checkDeliveryReport({
        cwd: repo,
        rawJson: JSON.stringify({
          headSha: head,
          verified: [],
          gaps: [],
          unrun: [],
        }),
      });
      expect(emptyVerRep.ok).toBe(false);
      expect(
        emptyVerRep.fail.some((f) => f.includes("empty-verified-list")),
      ).toBe(true);

      const failedCheckRep = checkDeliveryReport({
        cwd: repo,
        rawJson: JSON.stringify({
          headSha: head,
          verified: [{ check: "full", exit: 1 }],
          gaps: ["full failed"],
          unrun: [],
          uncovered: ["hooks missing"],
        }),
      });
      expect(failedCheckRep.ok).toBe(false);
      expect(failedCheckRep.schemaValid).toBe(true);
      expect(failedCheckRep.deliveryVerdict).toBe("fail");
    } finally {
      if (origDevnormState === undefined) {
        delete process.env.DEVNORM_STATE_DIR;
      } else {
        process.env.DEVNORM_STATE_DIR = origDevnormState;
      }
      if (origTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = origTmpdir;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("budget one-shot grant (CLI default) blocks Dispatch.tla stickyGrant counterexample without burning grant on exhaustion", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-bud-v14x-"));
    try {
      const stateDir = path.join(tmp, "state");
      initBudget({
        cwd: tmp,
        taskId: "t-once",
        cap: 2,
        authorized: false,
        stateDir,
      });

      // CLI `dn budget grant` defaults to `--scope once`
      const gCli = runDn([
        "budget",
        "grant",
        "--cwd",
        tmp,
        "--state-dir",
        stateDir,
        "--task",
        "t-once",
        "--id",
        "gr-once-1",
      ]);
      expect(gCli.status).toBe(0);
      const gOut = JSON.parse(gCli.stdout.trim()) as {
        ok: boolean;
        scope: string;
        authorized: boolean;
        pendingOnceGrants: number;
      };
      expect(gOut.ok).toBe(true);
      expect(gOut.scope).toBe("once");
      expect(gOut.authorized).toBe(false);
      expect(gOut.pendingOnceGrants).toBe(1);

      // Cause A consumes the one-shot grant
      const rA = reserveBudget({
        cwd: tmp,
        taskId: "t-once",
        cause: "cause-A",
        opId: "op-A",
        stateDir,
      });
      expect(rA.ok).toBe(true);
      settleBudget({
        cwd: tmp,
        taskId: "t-once",
        cause: "cause-A",
        status: "closed",
        stateDir,
      });

      // Cause B MUST be rejected (`not-authorized`) even though cap still has 1 unit left (blocks stickyGrant!)
      const rB = reserveBudget({
        cwd: tmp,
        taskId: "t-once",
        cause: "cause-B",
        opId: "op-B",
        stateDir,
      });
      expect(rB.ok).toBe(false);
      expect(rB.error).toBe("not-authorized");

      // Cause-bound one-shot grant: wrong cause rejected; budget-exhausted does NOT burn the grant!
      const gBound = grantBudgetAuthority({
        cwd: tmp,
        taskId: "t-once",
        eventId: "gr-bound-B",
        scope: "once",
        cause: "cause-B",
        stateDir,
      });
      expect(gBound.ok).toBe(true);
      expect(
        reserveBudget({
          cwd: tmp,
          taskId: "t-once",
          cause: "cause-C",
          opId: "op-C",
          stateDir,
        }).error,
      ).toBe("not-authorized");
      // Requesting cost=5 (> left=1) fails budget-exhausted and preserves the one-shot grant
      expect(
        reserveBudget({
          cwd: tmp,
          taskId: "t-once",
          cause: "cause-B",
          opId: "op-B-big",
          cost: 5,
          stateDir,
        }).error,
      ).toBe("budget-exhausted");
      expect(
        (
          checkBudget({ cwd: tmp, taskId: "t-once", stateDir }) as {
            pendingOnceGrants: number;
          }
        ).pendingOnceGrants,
      ).toBe(1);
      // Now cost=1 succeeds using the preserved grant
      expect(
        reserveBudget({
          cwd: tmp,
          taskId: "t-once",
          cause: "cause-B",
          opId: "op-B-ok",
          cost: 1,
          stateDir,
        }).ok,
      ).toBe(true);

      // CLI rejects `--scope task --cause x`
      expect(
        runDn([
          "budget",
          "grant",
          "--cwd",
          tmp,
          "--state-dir",
          stateDir,
          "--task",
          "t-once",
          "--id",
          "gr-bad",
          "--scope",
          "task",
          "--cause",
          "cause-X",
        ]).status,
      ).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("isValidReleaseAttestation rejects dirty/skipFormat/partial attestations and accepts clean CI guardBase attestations", () => {
    const tree = "a".repeat(40);
    const tc = "b".repeat(64);
    const fullKey = sha256Bytes(`${tree}:${tc}:full`);
    const ciKey = sha256Bytes(`${tree}:${tc}:full:HEAD~1`);
    const noFmtKey = sha256Bytes(`${tree}:${tc}:full:no-format`);

    const allPassSteps = MANDATORY_FULL_VERIFY_STEPS.map((id) => ({
      id,
      ok: true,
      exit: 0,
      elapsedMs: 1,
    }));

    expect(
      isValidReleaseAttestation(
        {
          schemaVersion: 2,
          key: fullKey,
          tree,
          toolchainLockHash: tc,
          buildHash: "h",
          ok: true,
          cached: false,
          cleanWorkingTree: false,
          elapsedMs: 1,
          steps: allPassSteps,
          createdAt: "2026-12-12T00:00:00Z",
        },
        tree,
        tc,
      ),
    ).toBe(false);

    expect(
      isValidReleaseAttestation(
        {
          schemaVersion: 2,
          key: noFmtKey,
          tree,
          toolchainLockHash: tc,
          buildHash: "h",
          ok: true,
          cached: false,
          cleanWorkingTree: true,
          elapsedMs: 1,
          steps: allPassSteps.filter((s) => s.id !== "format:check"),
          createdAt: "2026-12-12T00:00:00Z",
        },
        tree,
        tc,
      ),
    ).toBe(false);

    // Reject legacy attestation missing `cleanWorkingTree: true` or with empty `steps: []`
    expect(
      isValidReleaseAttestation(
        {
          schemaVersion: 2,
          key: fullKey,
          tree,
          toolchainLockHash: tc,
          buildHash: "h",
          ok: true,
          cached: false,
          elapsedMs: 1,
          steps: allPassSteps,
          createdAt: "2026-12-12T00:00:00Z",
        },
        tree,
        tc,
      ),
    ).toBe(false);

    expect(
      isValidReleaseAttestation(
        {
          schemaVersion: 2,
          key: fullKey,
          tree,
          toolchainLockHash: tc,
          buildHash: "h",
          ok: true,
          cached: false,
          cleanWorkingTree: true,
          elapsedMs: 1,
          steps: [],
          createdAt: "2026-12-12T00:00:00Z",
        },
        tree,
        tc,
      ),
    ).toBe(false);

    expect(
      isValidReleaseAttestation(
        {
          schemaVersion: 2,
          key: ciKey,
          tree,
          toolchainLockHash: tc,
          buildHash: "h",
          ok: true,
          cached: false,
          cleanWorkingTree: true,
          guardBase: "HEAD~1",
          elapsedMs: 1,
          steps: allPassSteps,
          createdAt: "2026-12-12T00:00:00Z",
        },
        tree,
        tc,
      ),
    ).toBe(true);
  });

  test("runVerify on dirty repo never writes a reusable cache attestation", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-verify-dirty-"));
    try {
      const repo = path.join(tmp, "repo");
      initTempGitRepo(repo);
      // Copy minimal subset to check dirty attestation guard via treeOnly=false
      for (const rel of [
        "package.json",
        "tsconfig.json",
        ".bun-version",
        "bun.lock",
        "spec.lock.json",
        "spec",
        "kit",
        "vendor",
        "delivery/licenses",
        "standard",
        "templates",
        "docs",
        "verification",
        "evals",
        "LICENSE",
        "README.md",
        "README.zh-CN.md",
        "AGENTS.md",
        "SECURITY.md",
        "CHANGELOG.md",
        "CONTRIBUTING.md",
        "THIRD_PARTY_NOTICES.md",
        "scripts",
        "src",
      ]) {
        if (existsSync(path.join(rootDir, rel))) {
          cpSync(path.join(rootDir, rel), path.join(repo, rel), {
            recursive: true,
            filter: (src) => !src.includes(`${path.sep}.lake`),
          });
        }
      }
      mkdirSync(path.join(repo, "tests"), { recursive: true });
      writeFileSync(
        path.join(repo, "tests/smoke.test.ts"),
        'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n',
      );
      symlinkSync(
        path.join(rootDir, "node_modules"),
        path.join(repo, "node_modules"),
      );
      writeFileSync(
        path.join(repo, ".gitignore"),
        "/node_modules/\n/.cache/\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "init"], { cwd: repo });

      // Stage a type error, then fix it ONLY in the working tree (staged != working tree!)
      writeFileSync(
        path.join(repo, "src/bad-staged.ts"),
        "export const n: number = 'broken';\n",
      );
      gitOrThrow(["add", "src/bad-staged.ts"], { cwd: repo });
      writeFileSync(
        path.join(repo, "src/bad-staged.ts"),
        "export const n: number = 1;\n",
      );

      const res = await runVerify(repo, { noCache: true, skipFormat: true });
      expect(res.ok).toBe(true);
      expect(res.cleanWorkingTree).toBe(false);
      // MUST NOT have written any cache file for the broken staged tree!
      const cacheDir = path.join(repo, ".cache/verify");
      expect(existsSync(cacheDir)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
