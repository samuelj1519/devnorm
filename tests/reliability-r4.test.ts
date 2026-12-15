import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
import {
  checkBudget,
  grantBudgetAuthority,
  initBudget,
  reserveBudget,
  settleBudget,
  topupBudget,
} from "../src/dn/budget.ts";
import { gateCommit, gateIntegrate, gatePush } from "../src/dn/gates.ts";
import { initProjectHarness } from "../src/dn/init.ts";
import {
  handoffReview,
  openReview,
  pinCandidate,
  recordPriorReview,
  recordTaskRoute,
  signReview,
} from "../src/dn/review.ts";
import { openStateDb } from "../src/dn/state.ts";
import { evaluateTestGuard } from "../src/guard/test-guard.ts";
import { buildKit } from "../src/kit/build.ts";
import {
  canonicalizeGitRemoteEndpoint,
  releaseVersion,
} from "../src/kit/release.ts";
import {
  computeBoundVerifyKey,
  computeToolchainLockHash,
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

const rootDir = path.resolve(import.meta.dir, "..");
const kitCliPath = path.join(rootDir, "scripts", "kit", "cli.ts");

function initTempGitRepo(dir: string, branch = "main") {
  mkdirSync(dir, { recursive: true });
  gitOrThrow(["init", "-b", branch, dir]);
  gitOrThrow(["config", "user.email", "dev@test.local"], { cwd: dir });
  gitOrThrow(["config", "user.name", "Dev"], { cwd: dir });
}

function attachNodeModules(dstDir: string) {
  const srcNm = path.join(rootDir, "node_modules");
  const dstNm = path.join(dstDir, "node_modules");
  if (!existsSync(srcNm) || existsSync(dstNm)) return;
  const cloned =
    process.platform === "darwin" &&
    spawnSync("cp", ["-cR", srcNm, dstNm]).status === 0;
  if (!cloned) {
    if (existsSync(dstNm)) rmSync(dstNm, { recursive: true, force: true });
    symlinkSync(srcNm, dstNm);
  }
}

function createReleaseSourceFixture(srcRepo: string) {
  initTempGitRepo(srcRepo, "main");
  for (const rel of [
    "package.json",
    "bun.lock",
    ".bun-version",
    ".gitignore",
    "tsconfig.json",
    "LICENSE",
    "SECURITY.md",
    "CHANGELOG.md",
    "README.md",
    "README.zh-CN.md",
    "CONTRIBUTING.md",
    "AGENTS.md",
    "spec.lock.json",
    "spec/generated",
    "spec/DevNormSpec",
    "spec/protocols",
    "standard",
    "kit",
    "templates",
    "delivery",
    "vendor",
    "evals",
    "src",
    "scripts",
  ]) {
    const src = path.join(rootDir, rel);
    if (existsSync(src)) {
      cpSync(src, path.join(srcRepo, rel), { recursive: true });
    }
  }
  mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
  writeFileSync(
    path.join(srcRepo, "tests", "smoke.test.ts"),
    'import { expect, test } from "bun:test";\ntest("smoke", () => {\n  expect(1 + 1).toBe(2);\n});\n',
  );
  writeFileSync(
    path.join(srcRepo, "tests", "demo.test.ts"),
    'import { expect, test } from "bun:test";\ntest("demo", () => {\n  expect(2 + 2).toBe(4);\n});\n',
  );
  gitOrThrow(["add", "."], { cwd: srcRepo });
  gitOrThrow(["commit", "-m", "v1 baseline"], { cwd: srcRepo });
  attachNodeModules(srcRepo);
}

async function plantAttestation(
  srcRepo: string,
  version: string,
  guardBase?: string,
) {
  const commit = getHeadCommit(srcRepo);
  const tree = getHeadTree(srcRepo);
  const tc = computeToolchainLockHash(srcRepo);
  const built = await buildKit(srcRepo, {
    version,
    dirty: false,
    sourceCommit: commit,
    sourceTree: tree,
  });
  const key = computeBoundVerifyKey({
    sourceCommit: commit,
    tree,
    version,
    toolchainLockHash: tc,
    modeSuffix: guardBase ? `full:${guardBase}` : "full",
  });
  mkdirSync(path.join(srcRepo, ".cache/verify"), { recursive: true });
  writeFileSync(
    path.join(srcRepo, ".cache/verify", `${key}.json`),
    JSON.stringify({
      schemaVersion: 2,
      key,
      sourceCommit: commit,
      version,
      tree,
      toolchainLockHash: tc,
      buildHash: built.buildHash,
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
  return { commit, tree, buildHash: built.buildHash };
}

describe("Round-4 reliability, safety, and consumer regressions (01–11)", () => {
  test("P1-01, P1-02, P1-03 & P2-07: strict release CLI flags, 3-state target repo, same-remote guard, committed-range test-guard, and pinned resume receipt", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r4-rel-"));
    try {
      const srcRepo = path.join(tmp, "src");
      const kitRepo = path.join(tmp, "kit");
      const masterBizRepo = path.join(tmp, "biz-master");
      const srcBare = path.join(tmp, "src.git");
      const kitBare = path.join(tmp, "kit.git");
      const bizBare = path.join(tmp, "biz.git");

      createReleaseSourceFixture(srcRepo);
      gitOrThrow(["init", "--bare", srcBare]);
      gitOrThrow(["init", "--bare", kitBare]);
      gitOrThrow(["init", "--bare", bizBare]);
      gitOrThrow(["remote", "add", "origin", srcBare], { cwd: srcRepo });
      gitOrThrow(["push", "origin", "main"], { cwd: srcRepo });
      const v1Sha = getHeadCommit(srcRepo);

      initTempGitRepo(kitRepo, "main");
      gitOrThrow(["remote", "add", "samuelj1519", kitBare], { cwd: kitRepo });

      // Advance source by one clean commit
      gitOrThrow(["commit", "--allow-empty", "-m", "v1.4.1 prep"], {
        cwd: srcRepo,
      });
      await plantAttestation(srcRepo, "1.4.1", v1Sha);

      // P1-01: --help, --dryrun, --kiit, --allow-non-kit-target false MUST NOT push anything!
      const commonArgs = [
        "--no-install",
        kitCliPath,
        "release",
        "v1.4.1",
        "--source",
        srcRepo,
        "--kit",
        kitRepo,
        "--kit-remote",
        "samuelj1519",
        "--allow-local-verify",
        "--guard-base",
        v1Sha,
      ];
      const helpRes = spawnSync(process.execPath, [...commonArgs, "--help"], {
        encoding: "utf8",
      });
      expect(helpRes.status).toBe(0);
      expect(helpRes.stdout).toContain("Usage: cli.ts release");
      expect(
        git(["rev-parse", "--verify", "refs/tags/v1.4.1"], { cwd: srcBare })
          .code,
      ).not.toBe(0);
      expect(
        git(["rev-parse", "--verify", "refs/heads/main"], { cwd: kitBare })
          .code,
      ).not.toBe(0);

      for (const badExtra of [
        ["--dryrun"],
        ["--kiit", kitRepo],
        ["--allow-non-kit-target", "false"],
        ["-x"],
        ["extra-positional"],
      ]) {
        const res = spawnSync(process.execPath, [...commonArgs, ...badExtra], {
          encoding: "utf8",
        });
        expect(res.status).toBe(2);
      }
      expect(
        git(["rev-parse", "--verify", "refs/tags/v1.4.1"], { cwd: srcBare })
          .code,
      ).not.toBe(0);
      expect(
        git(["rev-parse", "--verify", "refs/heads/main"], { cwd: kitBare })
          .code,
      ).not.toBe(0);

      // P1-02a: Non-empty business repo with ONLY `master` (no `main`) MUST be refused by default
      initTempGitRepo(masterBizRepo, "master");
      writeFileSync(path.join(masterBizRepo, "app.txt"), "prod\n");
      gitOrThrow(["add", "app.txt"], { cwd: masterBizRepo });
      gitOrThrow(["commit", "-m", "biz master"], { cwd: masterBizRepo });
      gitOrThrow(["remote", "add", "origin", bizBare], { cwd: masterBizRepo });
      gitOrThrow(["push", "origin", "master"], { cwd: masterBizRepo });

      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: masterBizRepo,
          version: "1.4.1",
          dryRun: true,
          allowLocalVerify: true,
          guardBase: v1Sha,
        }),
      ).rejects.toThrow("non-empty non-Kit repository");
      expect(
        git(["rev-parse", "--verify", "refs/heads/main"], { cwd: bizBare })
          .code,
      ).not.toBe(0);

      // P1-02b: Empty local Kit repo pointing to a non-empty remote with `refs/heads/master` MUST be refused
      const emptyLocalWithBizRemote = path.join(tmp, "empty-biz-remote");
      initTempGitRepo(emptyLocalWithBizRemote, "main");
      gitOrThrow(["remote", "add", "origin", bizBare], {
        cwd: emptyLocalWithBizRemote,
      });
      const bizRemoteRes = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: emptyLocalWithBizRemote,
        version: "1.4.1",
        dryRun: true,
        allowLocalVerify: true,
        guardBase: v1Sha,
      });
      expect(bizRemoteRes.ok).toBe(false);
      expect(bizRemoteRes.stage).toBe("kit");
      expect(bizRemoteRes.kitReadback?.detail).toContain(
        "remote-non-kit-refs-present",
      );

      // P1-02b2: Local Kit checkout WITH `refs/heads/main` pushing to a non-Kit remote containing `refs/heads/master` MUST also be refused!
      const localKitWithBizRemote = path.join(tmp, "kit-with-biz-remote");
      initTempGitRepo(localKitWithBizRemote, "main");
      await releaseVersion({
        sourceDir: srcRepo,
        kitDir: localKitWithBizRemote,
        version: "1.4.1",
        localOnly: true,
        allowLocalVerify: true,
        guardBase: v1Sha,
      });
      gitOrThrow(["remote", "add", "origin", bizBare], {
        cwd: localKitWithBizRemote,
      });
      const localKitBizRes = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: localKitWithBizRemote,
        version: "1.4.1",
        dryRun: true,
        allowLocalVerify: true,
        guardBase: v1Sha,
      });
      expect(localKitBizRes.ok).toBe(false);
      expect(localKitBizRes.stage).toBe("kit");
      expect(localKitBizRes.kitReadback?.detail).toContain(
        "remote-non-kit-refs-present",
      );

      // P1-02c: Same-remote canonicalization catches local path, file://, SCP, SSH, HTTPS equivalence
      expect(
        canonicalizeGitRemoteEndpoint("git@GitHub.com:Org/Repo.git", tmp),
      ).toBe(
        canonicalizeGitRemoteEndpoint("https://github.com:443/Org/Repo/", tmp),
      );
      const sameRemoteKit = path.join(tmp, "same-remote-kit");
      initTempGitRepo(sameRemoteKit, "main");
      gitOrThrow(["remote", "add", "origin", `file://${srcBare}`], {
        cwd: sameRemoteKit,
      });
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: sameRemoteKit,
          version: "1.4.1",
          dryRun: true,
          allowLocalVerify: true,
          guardBase: v1Sha,
        }),
      ).rejects.toThrow("same repository");

      // P2-07: Partial failure (Kit fails after Source push) returns pinned guardBaseSha + resumeCommand
      const kitMoved = `${kitBare}.moved`;
      const hookPath = path.join(srcBare, "hooks", "post-receive");
      writeFileSync(
        hookPath,
        `#!/bin/sh\nmv ${JSON.stringify(kitBare)} ${JSON.stringify(kitMoved)}\nrm -f ${JSON.stringify(hookPath)}\n`,
      );
      chmodSync(hookPath, 0o755);

      const partial = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "1.4.1",
        kitRemote: "samuelj1519",
        allowLocalVerify: true,
        guardBase: v1Sha,
      });
      expect(partial.ok).toBe(false);
      expect(partial.sourceReadback?.outcome).toBe("confirmed");
      expect(partial.guardBaseSha).toBe(v1Sha);
      expect(partial.resumeCommand).toContain(`--guard-base ${v1Sha}`);
      expect(partial.resumeCommand).toContain("--kit-remote samuelj1519");

      // Restore kitBare and resume with pinned SHA (even though origin/main has now moved to HEAD!)
      spawnSync("mv", [kitMoved, kitBare]);
      const resumed = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "1.4.1",
        kitRemote: "samuelj1519",
        allowLocalVerify: true,
        guardBase: partial.guardBaseSha!,
      });
      expect(resumed.ok).toBe(true);
      expect(resumed.kitReadback?.outcome).toBe("confirmed");

      // P1-03: Deleting a passing test in a committed commit MUST fail default clean-tree verify AND release!
      const v2Sha = getHeadCommit(srcRepo);
      rmSync(path.join(srcRepo, "tests", "demo.test.ts"));
      gitOrThrow(["add", "-A"], { cwd: srcRepo });
      gitOrThrow(["commit", "-m", "drop demo test"], { cwd: srcRepo });

      const vFail = await runVerify(srcRepo, {
        noCache: true,
        version: "1.4.2",
        skipFormat: true,
      });
      expect(vFail.ok).toBe(false);
      const tgStep = vFail.steps.find((s) => s.id === "check:test-guard");
      expect(tgStep?.ok).toBe(false);
      expect(tgStep?.detail).toContain("delete-or-rename");

      // Even if a caller hand-plants a guardBase-less attestation OR passes --guard-base HEAD,
      // releaseVersion MUST refuse to publish!
      await plantAttestation(srcRepo, "1.4.2", undefined);
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "1.4.2",
          kitRemote: "samuelj1519",
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("Missing valid passing verify attestation");

      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "1.4.2",
          kitRemote: "samuelj1519",
          allowLocalVerify: true,
          guardBase: "HEAD",
        }),
      ).rejects.toThrow("strict ancestor");

      // Even with a hand-planted attestation claiming guardBase=v2Sha, defense-in-depth test-guard blocks release!
      await plantAttestation(srcRepo, "1.4.2", v2Sha);
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "1.4.2",
          kitRemote: "samuelj1519",
          allowLocalVerify: true,
          guardBase: v2Sha,
        }),
      ).rejects.toThrow("delete-or-rename");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test("P1-04 & P2-08: signed FAIL + handoff blocks self-sign repair, rebase preserves disqualification without same-file false positives, and formal tasks/active reviews enforce automatically", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r4-rev-"));
    try {
      const repo = path.join(tmp, "repo");
      const stateDir = path.join(tmp, "state");
      initTempGitRepo(repo, "main");
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          quickCmd: ["true"],
          fullCmd: ["true"],
          targetBranches: ["main"],
        }),
      );
      writeFileSync(
        path.join(repo, "shared.ts"),
        "export const lineA = 'initial-alpha-value';\nexport const lineB = 'initial-beta-value';\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "base"], { cwd: repo });
      const baseMain = getHeadCommit(repo);

      // 1. GPT consumer #3: R signs FAIL on v1, contributes R.ts, runs handoff -> FAIL preserved AND R blocked on v2!
      gitOrThrow(["checkout", "-b", "feat-fail-handoff", baseMain], {
        cwd: repo,
      });
      writeFileSync(path.join(repo, "feature.ts"), "export const f = 1;\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "impl v1"], { cwd: repo });

      const c1 = pinCandidate({
        cwd: repo,
        authorSession: "A",
        taskId: "T-fail",
        stateDir,
      });
      const r1 = openReview({
        cwd: repo,
        candidateId: c1.candidateId!,
        reviewerSession: "R",
        baseSha: "main",
        stateDir,
      });
      expect(r1.ok).toBe(true);
      expect(
        signReview({
          cwd: repo,
          reviewId: r1.reviewId!,
          reviewerSession: "R",
          verdict: "FAIL",
          gaps: ["missing check"],
          stateDir,
        }).ok,
      ).toBe(true);

      // R adds repair code and runs handoff
      writeFileSync(
        path.join(repo, "R.ts"),
        "export const reviewerRepairHelper = 'implemented-by-R';\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "include R repair"], { cwd: repo });

      const ho = handoffReview({
        cwd: repo,
        reviewId: r1.reviewId!,
        reason: "R wrote repair",
        stateDir,
      });
      // Original FAIL stays preserved (cannot overwrite signed FAIL), yet disqualification IS recorded!
      expect(ho.ok).toBe(false);
      expect(ho.error).toBe("cannot-overwrite-signed-fail");
      expect((ho as { disqualified?: boolean }).disqualified).toBe(true);

      // Explicit --preserve-fail returns ok: true while preserving FAIL
      const hoPreserve = handoffReview({
        cwd: repo,
        reviewId: r1.reviewId!,
        reason: "R wrote repair",
        preserveFail: true,
        stateDir,
      });
      expect(hoPreserve.ok).toBe(true);

      // R MUST NOT be allowed to open review on v2!
      const c2 = pinCandidate({
        cwd: repo,
        authorSession: "A",
        taskId: "T-fail",
        stateDir,
      });
      const r2Attempt = openReview({
        cwd: repo,
        candidateId: c2.candidateId!,
        reviewerSession: "R",
        baseSha: "main",
        stateDir,
      });
      expect(r2Attempt.ok).toBe(false);
      expect(r2Attempt.error).toBe("reviewer-disqualified-for-candidate");

      // Independent R2 CAN review and pass!
      const r2Indep = openReview({
        cwd: repo,
        candidateId: c2.candidateId!,
        reviewerSession: "R2",
        baseSha: "main",
        stateDir,
      });
      expect(r2Indep.ok).toBe(true);

      // 2. Rebase bypass closed (even WITHOUT --task!) + zero false positive on unrelated task editing same file
      gitOrThrow(["checkout", "-b", "feat-rebase", baseMain], { cwd: repo });
      writeFileSync(
        path.join(repo, "shared.ts"),
        "export const lineA = 'task-one-reviewer-contribution-line';\nexport const lineB = 'initial-beta-value';\n",
      );
      writeFileSync(
        path.join(repo, "rebase_r.ts"),
        "export const rebasedWork = 'reviewer-contributed-module';\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "feat rebase v1"], { cwd: repo });

      const cReb1 = pinCandidate({
        cwd: repo,
        authorSession: "A",
        stateDir,
      });
      const rReb1 = openReview({
        cwd: repo,
        candidateId: cReb1.candidateId!,
        reviewerSession: "R-rebase",
        baseSha: "main",
        stateDir,
      });
      expect(rReb1.ok).toBe(true);
      expect(
        handoffReview({
          cwd: repo,
          reviewId: rReb1.reviewId!,
          reason: "R-rebase wrote rebase_r.ts",
          stateDir,
        }).ok,
      ).toBe(true);

      // Advance main with an unrelated file and rebase feat-rebase onto new main!
      gitOrThrow(["checkout", "main"], { cwd: repo });
      writeFileSync(
        path.join(repo, "unrelated_main.ts"),
        "export const m = 1;\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "advance main"], { cwd: repo });

      gitOrThrow(["checkout", "feat-rebase"], { cwd: repo });
      gitOrThrow(["rebase", "main"], { cwd: repo });

      // Even without --task, R-rebase MUST still be blocked after rebase!
      const cReb2 = pinCandidate({ cwd: repo, authorSession: "A", stateDir });
      const rReb2 = openReview({
        cwd: repo,
        candidateId: cReb2.candidateId!,
        reviewerSession: "R-rebase",
        baseSha: "main",
        stateDir,
      });
      expect(rReb2.ok).toBe(false);
      expect(rReb2.error).toBe("reviewer-disqualified-for-candidate");

      // Also verify rebase after prior review opened WITHOUT --base (implicit base_sha === head_sha) still blocks!
      gitOrThrow(["checkout", "-b", "feat-implicit-base-rebase", baseMain], {
        cwd: repo,
      });
      writeFileSync(
        path.join(repo, "implicit_r.ts"),
        "export const implicitBaseRebaseWork = 'reviewer-implicit-base-code';\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "implicit base v1"], { cwd: repo });
      const cImp1 = pinCandidate({ cwd: repo, authorSession: "A", stateDir });
      const rImp1 = openReview({
        cwd: repo,
        candidateId: cImp1.candidateId!,
        reviewerSession: "R-implicit",
        stateDir,
      });
      expect(rImp1.ok).toBe(true);
      expect(
        handoffReview({
          cwd: repo,
          reviewId: rImp1.reviewId!,
          reason: "R-implicit wrote implicit_r.ts",
          stateDir,
        }).ok,
      ).toBe(true);
      gitOrThrow(["rebase", "main"], { cwd: repo });
      const cImp2 = pinCandidate({ cwd: repo, authorSession: "A", stateDir });
      const rImp2 = openReview({
        cwd: repo,
        candidateId: cImp2.candidateId!,
        reviewerSession: "R-implicit",
        baseSha: "main",
        stateDir,
      });
      expect(rImp2.ok).toBe(false);
      expect(rImp2.error).toBe("reviewer-disqualified-for-candidate");

      // Unrelated task T2 on the SAME base modifying DIFFERENT lines of `shared.ts` -> R-rebase MUST remain eligible!
      gitOrThrow(["checkout", "-b", "feat-unrelated-same-file", baseMain], {
        cwd: repo,
      });
      writeFileSync(
        path.join(repo, "shared.ts"),
        "export const lineA = 'initial-alpha-value';\nexport const lineB = 'completely-unrelated-task-two-edit';\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "unrelated task editing shared.ts"], {
        cwd: repo,
      });
      const cUnrel = pinCandidate({
        cwd: repo,
        authorSession: "A",
        taskId: "T-unrelated-2",
        stateDir,
      });
      const rUnrel = openReview({
        cwd: repo,
        candidateId: cUnrel.candidateId!,
        reviewerSession: "R-rebase",
        baseSha: baseMain,
        stateDir,
      });
      expect(rUnrel.ok).toBe(true);

      // 3. P2-08: Formal task monotonic route + non-author prior review + auto-enforcement without --require-review
      const rt = recordTaskRoute({
        cwd: repo,
        taskId: "T-formal-oauth",
        tier: "formal",
        priorReviewRequired: true,
        reviewRequired: true,
        stateDir,
      });
      expect(rt.ok).toBe(true);
      // Downgrade attempt MUST be rejected!
      const downgrade = recordTaskRoute({
        cwd: repo,
        taskId: "T-formal-oauth",
        tier: "direct",
        priorReviewRequired: false,
        reviewRequired: false,
        stateDir,
      });
      expect(downgrade.ok).toBe(false);
      expect(downgrade.error).toBe("cannot-downgrade-task-route");

      gitOrThrow(["checkout", "-b", "feat-formal", "main"], { cwd: repo });
      writeFileSync(path.join(repo, "oauth.ts"), "export const auth = true;\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "oauth change"], { cwd: repo });
      const formalHead = getHeadCommit(repo);
      const mainHead = gitOrThrow(["rev-parse", "main"], { cwd: repo }).trim();

      const cFormal = pinCandidate({
        cwd: repo,
        authorSession: "author-A",
        taskId: "T-formal-oauth",
        stateDir,
      });

      // Author CANNOT self-sign prior review!
      const selfPrior = recordPriorReview({
        cwd: repo,
        taskId: "T-formal-oauth",
        reviewerSession: "author-A",
        verdict: "PASS",
        stateDir,
      });
      expect(selfPrior.ok).toBe(false);
      expect(selfPrior.error).toBe("author-cannot-self-sign-prior-review");

      // Reviewer 1 leaves PENDING, Reviewer 2 signs PASS -> even WITHOUT --require-review, BOTH gateIntegrate AND gatePush block!
      const rf1 = openReview({
        cwd: repo,
        candidateId: cFormal.candidateId!,
        reviewerSession: "rev-1",
        baseSha: "main",
        stateDir,
      });
      const rf2 = openReview({
        cwd: repo,
        candidateId: cFormal.candidateId!,
        reviewerSession: "rev-2",
        baseSha: "main",
        stateDir,
      });
      signReview({
        cwd: repo,
        reviewId: rf1.reviewId!,
        reviewerSession: "rev-1",
        verdict: "PENDING",
        stateDir,
      });
      signReview({
        cwd: repo,
        reviewId: rf2.reviewId!,
        reviewerSession: "rev-2",
        verdict: "PASS",
        stateDir,
      });

      const intBlocked = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: false,
        stateDir,
      });
      expect(intBlocked.ok).toBe(false);
      expect(
        intBlocked.fail.some((f) =>
          f.includes("missing-non-author-prior-review"),
        ),
      ).toBe(true);
      expect(
        intBlocked.fail.some((f) => f.includes("review-pending-for-candidate")),
      ).toBe(true);

      const pushBlocked = gatePush({
        cwd: repo,
        prePush: true,
        prePushStdin: `refs/heads/feat-formal ${formalHead} refs/heads/main ${mainHead}\n`,
        stateDir,
      });
      expect(pushBlocked.ok).toBe(false);
      expect(
        pushBlocked.fail?.some((f) =>
          f.includes("review-pending-for-candidate"),
        ),
      ).toBe(true);

      // Once independent prior review PASS + rev-1 resolves PENDING -> PASS, both gateIntegrate & gatePush pass!
      expect(
        recordPriorReview({
          cwd: repo,
          taskId: "T-formal-oauth",
          reviewerSession: "architect-B",
          verdict: "PASS",
          stateDir,
        }).ok,
      ).toBe(true);
      expect(
        signReview({
          cwd: repo,
          reviewId: rf1.reviewId!,
          reviewerSession: "rev-1",
          verdict: "PASS",
          stateDir,
        }).ok,
      ).toBe(true);

      expect(
        gateIntegrate({
          cwd: repo,
          base: "main",
          requireReview: false,
          stateDir,
        }).ok,
      ).toBe(true);
      expect(
        gatePush({
          cwd: repo,
          prePush: true,
          prePushStdin: `refs/heads/feat-formal ${formalHead} refs/heads/main ${mainHead}\n`,
          stateDir,
        }).ok,
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("P1-05 & P2-09: skipIf(false)->skipIf(true), moved .skip/.only, snapshot-bound dn guard tests, multiline generic matcher, block comment, and test.each", () => {
    // 1. Unit assertions on evaluateTestGuard
    const mkPair = (file: string, before: string, after: string) => ({
      file,
      status: "M",
      before,
      after,
      diffSha256: sha256Bytes(`${before}=>${after}`),
    });

    // skipIf(false) -> skipIf(true) MUST trigger new-skip
    const skipIfFlip = evaluateTestGuard(
      [
        mkPair(
          "tax.test.ts",
          'test.skipIf(false)("tax", () => { expect(tax).toBe(2); });',
          'test.skipIf(true)("tax", () => { expect(tax).toBe(2); });',
        ),
      ],
      new Map(),
    );
    expect(skipIfFlip.violations.map((v) => v.rule)).toContain("new-skip");

    // Enabling a previously skipped test (skipIf(true) -> skipIf(false)) MUST be allowed
    const skipIfEnable = evaluateTestGuard(
      [
        mkPair(
          "tax.test.ts",
          'test.skipIf(true)("tax", () => { expect(tax).toBe(2); });',
          'test.skipIf(false)("tax", () => { expect(tax).toBe(2); });',
        ),
      ],
      new Map(),
    );
    expect(skipIfEnable.violations).toEqual([]);

    // Moving .skip from test A to test B (same total count 1 -> 1) MUST trigger new-skip
    const movedSkip = evaluateTestGuard(
      [
        mkPair(
          "tax.test.ts",
          'test.skip("wip", () => { expect(1).toBe(1); });\ntest("tax", () => { expect(tax).toBe(2); });',
          'test("wip", () => { expect(1).toBe(1); });\ntest.skip("tax", () => { expect(tax).toBe(2); });',
        ),
      ],
      new Map(),
    );
    expect(movedSkip.violations.map((v) => v.rule)).toContain("new-skip");

    // Moving .skip.concurrent from test A to test B MUST NOT collapse to <anonymous>
    const movedConcurrentSkip = evaluateTestGuard(
      [
        mkPair(
          "tax.test.ts",
          'test.skip.concurrent("test A", () => { expect(1).toBe(1); });\ntest.concurrent("test B", () => { expect(2).toBe(2); });',
          'test.concurrent("test A", () => { expect(1).toBe(1); });\ntest.skip.concurrent("test B", () => { expect(2).toBe(2); });',
        ),
      ],
      new Map(),
    );
    expect(movedConcurrentSkip.violations.map((v) => v.rule)).toContain(
      "new-skip",
    );

    // Moving { skip: true } option from test A to test B MUST trigger new-skip
    const movedOptSkip = evaluateTestGuard(
      [
        mkPair(
          "tax.test.ts",
          'test("wip", { skip: true }, () => { expect(1).toBe(1); });\ntest("tax", () => { expect(tax).toBe(2); });',
          'test("wip", () => { expect(1).toBe(1); });\ntest("tax", { skip: true }, () => { expect(tax).toBe(2); });',
        ),
      ],
      new Map(),
    );
    expect(movedOptSkip.violations.map((v) => v.rule)).toContain("new-skip");

    // Python @pytest.mark.skipif(False, reason="...") -> skipif(True, ...) MUST trigger new-skip
    const pySkipIf = evaluateTestGuard(
      [
        mkPair(
          "test_tax.py",
          '@pytest.mark.skipif(False, reason="temp")\ndef test_tax():\n    assert tax == 2\n',
          '@pytest.mark.skipif(True, reason="temp")\ndef test_tax():\n    assert tax == 2\n',
        ),
      ],
      new Map(),
    );
    expect(pySkipIf.violations.map((v) => v.rule)).toContain("new-skip");

    // P2-09: Multiline generic matcher `.toEqual\n<number>(2)` caught
    const multiGen = evaluateTestGuard(
      [
        mkPair("src/app.ts", "export const x = 2;", "export const x = 3;"),
        mkPair(
          "tests/app.test.ts",
          "expect(x)\n  .toEqual\n  <number>(2);",
          "expect(x)\n  .toEqual\n  <number>(3);",
        ),
      ],
      new Map(),
    );
    expect(multiGen.violations.map((v) => v.rule)).toContain(
      "source-and-assertion",
    );

    // P2-09: Adding block comment between matcher and `(` MUST NOT false-trigger
    const commentBetween = evaluateTestGuard(
      [
        mkPair("src/app.ts", "export const x = 2;", "export const x = 2; // c"),
        mkPair(
          "tests/app.test.ts",
          "expect(x).toEqual(2);",
          "expect(x).toEqual /* note */ (2);",
        ),
      ],
      new Map(),
    );
    expect(commentBetween.violations).toEqual([]);

    // P2-09: test.each additive row passes; mutating an existing row alongside source edit is caught!
    const eachAdd = evaluateTestGuard(
      [
        mkPair(
          "src/app.ts",
          "export const f = (n: number) => n;",
          "export const f = (n: number) => n; // ok",
        ),
        mkPair(
          "tests/app.test.ts",
          'test.each([[1, 1], [2, 2]])("id", (a, b) => { expect(f(a)).toBe(b); });',
          'test.each([[1, 1], [2, 2], [3, 3]])("id", (a, b) => { expect(f(a)).toBe(b); });',
        ),
      ],
      new Map(),
    );
    expect(eachAdd.violations).toEqual([]);

    const eachMutate = evaluateTestGuard(
      [
        mkPair(
          "src/app.ts",
          "export const f = (n: number) => n;",
          "export const f = (n: number) => n + 1;",
        ),
        mkPair(
          "tests/app.test.ts",
          'test.each([[1, 1], [2, 2]])("id", (a, b) => { expect(f(a)).toBe(b); });',
          'test.each([[1, 2], [2, 2]])("id", (a, b) => { expect(f(a)).toBe(b); });',
        ),
      ],
      new Map(),
    );
    expect(eachMutate.violations.map((v) => v.rule)).toContain(
      "source-and-assertion",
    );

    // P2-09: `dn guard tests` ignores unstaged worktree `.devnorm/config.json` drift (uses Git snapshot!)
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r4-guard-"));
    try {
      const repo = path.join(tmp, "repo");
      initTempGitRepo(repo, "main");
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      mkdirSync(path.join(repo, "verification"), { recursive: true });
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          quickCmd: ["true"],
          fullCmd: ["true"],
          allowFile: "verification/allow.json",
        }),
      );
      writeFileSync(
        path.join(repo, "tests.test.ts"),
        "expect(1).toBe(1);\nexpect(2).toBe(2);\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "base"], { cwd: repo });

      // Stage an assertion decrease + valid staged approval + reviewRef
      const beforeTest = "expect(1).toBe(1);\nexpect(2).toBe(2);\n";
      const afterTest = "expect(1).toBe(1);\n";
      writeFileSync(path.join(repo, "tests.test.ts"), afterTest);
      gitOrThrow(["add", "tests.test.ts"], { cwd: repo });
      const reviewContent = "approved by non-author\n";
      writeFileSync(path.join(repo, "verification/rev.md"), reviewContent);
      writeFileSync(
        path.join(repo, "verification/allow.json"),
        JSON.stringify({
          schemaVersion: 1,
          entries: [
            {
              file: "tests.test.ts",
              rule: "assertion-decrease",
              status: "approved",
              approver: "reviewer-B",
              approvedAt: "2026-12-12T00:00:00Z",
              reason: "dedup",
              diffSha256: sha256Bytes(`${beforeTest}\0${afterTest}`),
              reviewRef: {
                path: "verification/rev.md",
                sha256: sha256Bytes(reviewContent),
              },
            },
          ],
        }),
      );
      gitOrThrow(["add", "verification/rev.md", "verification/allow.json"], {
        cwd: repo,
      });

      // Mutate UNSTAGED worktree `.devnorm/config.json` to drop allowFile -> `dn guard tests` MUST still pass from staged snapshot!
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({ quickCmd: ["true"], fullCmd: ["true"] }),
      );
      const cliRes = spawnSync(
        process.execPath,
        [
          "--no-install",
          path.join(rootDir, "src/dn/cli.ts"),
          "guard",
          "tests",
          "--cwd",
          repo,
        ],
        { encoding: "utf8" },
      );
      expect(cliRes.status).toBe(0);
      expect(JSON.parse(cliRes.stdout.trim()).ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("P1-06, P2-10, P2-11 & all 4 Kit consumer regressions end-to-end against compiled Kit", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r4-consumer-"));
    try {
      // Build real compiled Kit into isolated outDir (explicit commit/tree so verify:tree archive without .git passes)
      const kitDir = path.join(tmp, "kit-out");
      const built = await buildKit(rootDir, {
        version: "1.4.1",
        dirty: false,
        sourceCommit: "a".repeat(40),
        sourceTree: "b".repeat(40),
        outDir: kitDir,
      });
      const dn = path.join(kitDir, "skills/devnorm/bin/dn");
      const readme = readFileSync(path.join(kitDir, "README.md"), "utf8");
      const expectedKb = Math.round(
        built.files.get("skills/devnorm/bin/dn")!.bytes.byteLength / 1024,
      );
      expect(readme).toContain(`(~${expectedKb} KB)`);
      expect(readme).not.toContain("{{dnSizeKb}}");

      // P2-11 / GPT consumer #4: cursor-hooks.json onStop uses `dn hook stop` and exits 0
      const cursorHooks = JSON.parse(
        readFileSync(path.join(kitDir, "hooks/cursor-hooks.json"), "utf8"),
      ) as { hooks: { onStop: string } };
      expect(cursorHooks.hooks.onStop).toBe("dn hook stop");
      const [stopBin, ...stopArgs] = cursorHooks.hooks.onStop.split(/\s+/);
      expect(stopBin).toBe("dn");
      const stopRun = spawnSync(dn, stopArgs, { encoding: "utf8" });
      expect(stopRun.status).toBe(0);
      expect(JSON.parse(stopRun.stdout.trim()).ok).toBe(true);

      // P1-06 / GPT consumer #1: partial update with --force AND --update-config preserves existing fields,
      // idempotent matching rerun succeeds without --force, and --update-config does not clobber unmanaged hooks!
      const repo = path.join(tmp, "proj");
      const stateDir = path.join(tmp, "state");
      initTempGitRepo(repo, "main");
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          quickCmd: ["true"],
          fullCmd: ["true"],
          healthCmds: [{ name: "lint", cmd: ["true"] }],
          roles: { design: { tier: "deep" } },
          targetBranches: ["main"],
        }),
      );
      writeFileSync(path.join(repo, "index.ts"), "export const tax = 2;\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "baseline"], { cwd: repo });

      // Idempotent matching rerun succeeds WITHOUT --force
      const idem = initProjectHarness({
        cwd: repo,
        quickCmd: "true",
        fullCmd: "true",
        targetBranches: ["main"],
        dnBin: dn,
      });
      expect(idem.ok).toBe(true);
      expect(idem.configAction).toBe("kept");

      // Unmanaged hook is NOT overwritten by --update-config, while targetBranches & roles merge cleanly!
      const preCommitHook = path.join(repo, ".git/hooks/pre-commit");
      writeFileSync(preCommitHook, "#!/bin/sh\n# user custom hook\nexit 0\n");
      chmodSync(preCommitHook, 0o755);
      const mergedNoClobber = initProjectHarness({
        cwd: repo,
        targetBranches: ["main", "stable"],
        roles: { review: "deep" },
        updateConfig: true,
        dnBin: dn,
      });
      expect(mergedNoClobber.ok).toBe(false);
      expect(mergedNoClobber.skippedHooks?.length).toBe(1);
      expect(readFileSync(preCommitHook, "utf8")).toContain("user custom hook");
      const cfgAfterMerge = JSON.parse(
        readFileSync(path.join(repo, ".devnorm/config.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(cfgAfterMerge.quickCmd).toEqual(["true"]);
      expect(cfgAfterMerge.fullCmd).toEqual(["true"]);
      expect(cfgAfterMerge.healthCmds).toEqual([
        { name: "lint", cmd: ["true"] },
      ]);
      expect(cfgAfterMerge.roles).toEqual({
        design: { tier: "deep" },
        review: { tier: "deep" },
      });
      expect(cfgAfterMerge.targetBranches).toEqual(["main", "stable"]);

      // Calling `dn init --force --target-branch main,stable` via compiled Kit CLI retains quickCmd & fullCmd!
      const cliForce = spawnSync(
        dn,
        ["init", "--cwd", repo, "--force", "--target-branch", "main,stable"],
        { encoding: "utf8" },
      );
      expect(cliForce.status).toBe(0);
      const cfgAfterForce = JSON.parse(
        readFileSync(path.join(repo, ".devnorm/config.json"), "utf8"),
      ) as Record<string, unknown>;
      expect([cfgAfterForce.quickCmd, cfgAfterForce.fullCmd]).toEqual([
        ["true"],
        ["true"],
      ]);

      // GPT consumer #2 via compiled Kit CLI: real Bun test `skipIf(false) -> skipIf(true)` blocked!
      const testBody = (skip: boolean) =>
        `import { test, expect } from "bun:test";\nimport { tax } from "./index";\ntest.skipIf(${skip})("tax", () => { expect(tax).toBe(2); });\n`;
      writeFileSync(path.join(repo, "tax.test.ts"), testBody(false));
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "passing test"], { cwd: repo });
      writeFileSync(path.join(repo, "index.ts"), "export const tax = 3;\n");
      writeFileSync(path.join(repo, "tax.test.ts"), testBody(true));
      gitOrThrow(["add", "."], { cwd: repo });
      const guardCli = spawnSync(dn, ["guard", "tests", "--cwd", repo], {
        encoding: "utf8",
      });
      expect(guardCli.status).toBe(1);
      const guardJson = JSON.parse(guardCli.stdout.trim()) as {
        violations: Array<{ rule: string }>;
      };
      expect(guardJson.violations.map((v) => v.rule)).toContain("new-skip");
      expect(gateCommit({ cwd: repo }).ok).toBe(false);

      // P2-10: Legacy SQLite Infinity cap rejected across all budget ops without mutating row; cause trimming unified
      const db = openStateDb(repo, stateDir);
      try {
        db.query(
          `INSERT INTO budget_balances (task_id, cap, spent, authorized, updated_at)
           VALUES ('legacy-inf', 9e999, 0, 1, '2026-01-01T00:00:00Z')`,
        ).run();
      } finally {
        db.close();
      }
      const initCorrupt = initBudget({
        cwd: repo,
        taskId: "legacy-inf",
        cap: 10,
        authorized: true,
        stateDir,
      });
      expect(initCorrupt.ok).toBe(false);
      expect("error" in initCorrupt ? initCorrupt.error : undefined).toBe(
        "corrupted-budget-row",
      );
      const checkCorrupt = checkBudget({
        cwd: repo,
        taskId: "legacy-inf",
        stateDir,
      });
      expect("error" in checkCorrupt ? checkCorrupt.error : undefined).toBe(
        "corrupted-budget-row",
      );
      const reserveCorrupt = reserveBudget({
        cwd: repo,
        taskId: "legacy-inf",
        cause: "c1",
        opId: "op1",
        cost: 10_000_000,
        stateDir,
      });
      expect("error" in reserveCorrupt ? reserveCorrupt.error : undefined).toBe(
        "corrupted-budget-row",
      );
      const topupCorrupt = topupBudget({
        cwd: repo,
        taskId: "legacy-inf",
        amount: 5,
        eventId: "t1",
        stateDir,
      });
      expect("error" in topupCorrupt ? topupCorrupt.error : undefined).toBe(
        "corrupted-budget-row",
      );
      // Verify raw row was preserved untouched for manual recovery
      const dbCheck = openStateDb(repo, stateDir);
      try {
        const raw = dbCheck
          .query(`SELECT cap FROM budgets WHERE task_id = 'legacy-inf'`)
          .get() as { cap: number };
        expect(raw.cap).toBe(Infinity);
      } finally {
        dbCheck.close();
      }

      // Unified cause trimming across grant, reserve, settle
      expect(
        initBudget({
          cwd: repo,
          taskId: "trim-task",
          cap: 5,
          authorized: false,
          stateDir,
        }).ok,
      ).toBe(true);
      expect(
        grantBudgetAuthority({
          cwd: repo,
          taskId: "trim-task",
          eventId: "g-trim",
          scope: "once",
          cause: " a ",
          stateDir,
        }).ok,
      ).toBe(true);
      expect(
        reserveBudget({
          cwd: repo,
          taskId: "trim-task",
          cause: " a ",
          opId: "op-trim",
          cost: 1,
          stateDir,
        }).ok,
      ).toBe(true);
      expect(
        settleBudget({
          cwd: repo,
          taskId: "trim-task",
          cause: " a ",
          status: "closed",
          stateDir,
        }).ok,
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

test("default verification guards the committed delta from upstream, origin or the parent", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dn-default-range-"));
  try {
    const cwd = path.join(dir, "source");
    createReleaseSourceFixture(cwd);
    const repo = (...args: string[]) => gitOrThrow(args, { cwd }).trim();
    for (const rel of [
      "spec/lean-toolchain",
      "spec/lakefile.lean",
      "spec/DevNormSpec.lean",
      "verification/参考来源.json",
      "verification/reviews",
      "THIRD_PARTY_NOTICES.md",
      "docs",
    ]) {
      cpSync(path.join(rootDir, rel), path.join(cwd, rel), { recursive: true });
    }
    repo("add", ".");
    repo("commit", "-m", "complete standard inputs");
    const initial = getHeadCommit(cwd);
    const file = "tests/demo.test.ts";
    repo("rm", file);
    repo("commit", "-m", "remove test");
    const removed = getHeadCommit(cwd);
    repo("commit", "--allow-empty", "-m", "same tree");
    repo("remote", "add", "origin", path.join(dir, "unused.git"));
    const origin = "refs/remotes/origin/main";
    repo("update-ref", origin, removed);
    repo("update-ref", "refs/remotes/origin/reviewed", initial);
    repo("branch", "--set-upstream-to=origin/reviewed");
    for (const from of ["upstream", "origin", "parent", "restored"]) {
      if (from === "origin") {
        repo("branch", "--unset-upstream");
        repo("update-ref", origin, initial);
      }
      if (from === "parent") {
        repo("update-ref", "-d", origin);
        repo("switch", "-c", "parent-case", removed);
      }
      if (from === "restored") {
        repo("restore", "--source", initial, "--staged", "--worktree", file);
        repo("commit", "-m", "restore test");
      }
      const result = await runVerify(cwd, { noCache: true });
      const guard = result.steps.find((s) => s.id === "check:test-guard")!;
      const restored = from === "restored";
      expect(result.guardBase, from).toBe(restored ? removed : initial);
      expect(guard.ok, from).toBe(restored);
      expect(
        result.steps.filter((step) => !step.ok).map((step) => step.id),
        from,
      ).toEqual(restored ? [] : ["check:test-guard"]);
      if (!restored)
        expect(guard.detail, from).toContain("delete-or-rename:" + file);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);

test("root dependency links leave the release tree clean without hiding neighboring edits", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dn-linked-deps-"));
  try {
    const cwd = path.join(dir, "source");
    initTempGitRepo(cwd);
    const repo = (...args: string[]) => gitOrThrow(args, { cwd }).trim();
    repo("config", "core.excludesFile", "/dev/null");
    cpSync(path.join(rootDir, ".gitignore"), path.join(cwd, ".gitignore"));
    repo("add", ".gitignore");
    repo("commit", "-qm", "ignore project dependencies");
    symlinkSync(
      path.join(rootDir, "node_modules"),
      path.join(cwd, "node_modules"),
      "dir",
    );
    expect(repo("status", "--porcelain")).toBe("");
    writeFileSync(path.join(cwd, "pending.ts"), "export {};");
    expect(repo("status", "--porcelain")).toBe("?? pending.ts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release guards every actual main delta even when the pinned base and candidate trees match", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dn-moving-main-"));
  try {
    const cwd = path.join(dir, "source"),
      remote = path.join(dir, "remote.git");
    createReleaseSourceFixture(cwd);
    const repo = (...args: string[]) => gitOrThrow(args, { cwd }).trim();
    repo("init", "--bare", "-b", "main", remote);
    repo("remote", "add", "origin", remote);
    repo("config", "protocol.allow", "never");
    repo("config", "protocol.file.allow", "always");
    const guardBase = getHeadCommit(cwd);
    const paths = ["tests/first.test.ts", "tests/中文.test.ts"];
    const history = paths.map((file, i) => {
      writeFileSync(
        path.join(cwd, file),
        `import {expect,test} from "bun:test";test("case${i}",()=>expect(${i}).toBe(${i}));\n`,
      );
      repo("add", file);
      repo("commit", "-m", "protect " + file);
      return getHeadCommit(cwd);
    });
    repo("rm", ...paths);
    repo("commit", "-m", "remove remote tests");
    const version = "8.2.0";
    const { commit, tree } = await plantAttestation(cwd, version, guardBase);
    expect(tree).toBe(repo("rev-parse", guardBase + "^{tree}"));
    const opts = { sourceDir: cwd, version, guardBase, allowLocalVerify: true };
    const refs = () => repo("ls-remote", remote);
    repo("push", "origin", guardBase + ":refs/heads/main");
    const plan = await releaseVersion({ ...opts, dryRun: true });
    expect(plan.ok).toBe(true);
    for (const [i, head] of history.entries()) {
      repo("push", remote, head + ":refs/heads/main");
      repo("fetch", "origin", "main");
      const before = refs();
      for (const dryRun of [true, false]) {
        await expect(releaseVersion({ ...opts, dryRun })).rejects.toThrow(
          "delete-or-rename:" + paths[i],
        );
        expect(refs()).toBe(before);
        expect(repo("tag", "-l")).toBe("");
      }
    }
    const ahead = repo(
      "commit-tree",
      tree,
      "-p",
      commit,
      "-m",
      "another writer",
    );
    repo("push", remote, ahead + ":refs/heads/main");
    repo("fetch", "origin", "main");
    expect(repo("rev-parse", "origin/main")).toBe(ahead);
    const before = refs();
    const blocked = await releaseVersion({
      ...opts,
      expectPlan: plan.planHash,
    });
    expect(blocked.sourceReadback?.detail).toBe("remote-main-diverged");
    expect(refs()).toBe(before);
    expect(repo("tag", "-l")).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
