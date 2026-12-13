import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import {
  checkBudget,
  initBudget,
  reserveBudget,
  settleBudget,
} from "../src/dn/budget.ts";
import { gateIntegrate, gatePush } from "../src/dn/gates.ts";
import {
  handoffReview,
  openReview,
  pinCandidate,
  recordPriorReview,
  recordTaskRoute,
  signReview,
} from "../src/dn/review.ts";
import { openStateDb } from "../src/dn/state.ts";
import {
  evaluateTestGuard,
  runGitTestGuard,
  scanTestMetrics,
} from "../src/guard/test-guard.ts";
import { buildKit } from "../src/kit/build.ts";
import { releaseVersion } from "../src/kit/release.ts";
import {
  computeBoundVerifyKey,
  computeToolchainLockHash,
  MANDATORY_FULL_VERIFY_STEPS,
} from "../src/kit/verify.ts";
import { getHeadCommit, getHeadTree, gitOrThrow } from "../src/shared/git.ts";

const rootDir = path.resolve(import.meta.dir, "..");

function initTempGitRepo(dir: string, branch = "main") {
  mkdirSync(dir, { recursive: true });
  gitOrThrow(["init", "-b", branch], { cwd: dir });
  gitOrThrow(["config", "user.name", "R5 Tester"], { cwd: dir });
  gitOrThrow(["config", "user.email", "r5@example.com"], { cwd: dir });
  gitOrThrow(["config", "commit.gpgsign", "false"], { cwd: dir });
}

function copyNodeModules(dst: string) {
  const srcNm = path.join(rootDir, "node_modules");
  const dstNm = path.join(dst, "node_modules");
  const clone = spawnSync("cp", ["-cR", srcNm, dstNm], { encoding: "utf8" });
  if (clone.status !== 0) {
    rmSync(dstNm, { recursive: true, force: true });
    symlinkSync(srcNm, dstNm, "dir");
  }
}

function copyMinimalSourceRepo(dst: string, withGit = true) {
  mkdirSync(dst, { recursive: true });
  if (withGit) {
    initTempGitRepo(dst, "main");
  }
  for (const rel of [
    "package.json",
    "bun.lock",
    ".bun-version",
    "tsconfig.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    ".gitignore",
    "spec.lock.json",
    "spec",
    "standard",
    "kit",
    "src",
    "scripts",
    "delivery",
    "vendor",
    "evals",
    "verification",
  ]) {
    cpSync(path.join(rootDir, rel), path.join(dst, rel), { recursive: true });
  }
  copyNodeModules(dst);
}

function plantBoundAttestation(
  repoDir: string,
  version: string,
  guardBaseSha: string | null,
  buildHash: string,
) {
  const commit = getHeadCommit(repoDir);
  const tree = getHeadTree(repoDir);
  const toolchainLockHash = computeToolchainLockHash(repoDir);
  const key = computeBoundVerifyKey({
    sourceCommit: commit,
    tree,
    version,
    toolchainLockHash,
    modeSuffix: guardBaseSha ? `full:${guardBaseSha}` : "full",
  });
  const cacheDir = path.join(repoDir, ".cache", "verify");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    path.join(cacheDir, `${key}.json`),
    JSON.stringify({
      schemaVersion: 2,
      ok: true,
      key,
      tree,
      sourceCommit: commit,
      version,
      guardBase: guardBaseSha ?? undefined,
      toolchainLockHash,
      buildHash,
      cleanWorkingTree: true,
      steps: MANDATORY_FULL_VERIFY_STEPS.map((id) => ({
        id,
        ok: true,
        exit: 0,
        elapsedMs: 1,
      })),
      elapsedMs: 10,
      cached: false,
      createdAt: new Date().toISOString(),
    }),
  );
}

describe("Round-5 reliability, continuity, and test-guard regressions (01–10)", () => {
  test("P1-01, P1-02 & P1-03: .git-less buildKit, release --local/--source/intent drift lock, and remote-main deletion guard", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r5-rel-"));
    try {
      // P1-01: buildKit with dirty:false + explicit commit/tree succeeds in an archive directory without `.git`
      const noGitSrc = path.join(tmp, "no-git-src");
      copyMinimalSourceRepo(noGitSrc, false);
      expect(existsSync(path.join(noGitSrc, ".git"))).toBe(false);
      const noGitOut = path.join(tmp, "no-git-kit");
      const noGitBuilt = await buildKit(noGitSrc, {
        version: "1.4.1",
        dirty: false,
        sourceCommit: "a".repeat(40),
        sourceTree: "b".repeat(40),
        outDir: noGitOut,
      });
      expect(noGitBuilt.files.size).toBeGreaterThan(20);
      expect(existsSync(path.join(noGitOut, "skills/devnorm/bin/dn"))).toBe(
        true,
      );

      // Setup two-repo release fixture with bare remotes
      const srcRepo = path.join(tmp, "src-repo");
      const kitRepo = path.join(tmp, "kit-repo");
      const srcBare = path.join(tmp, "src.git");
      const kitBare = path.join(tmp, "kit.git");
      const rogueKitBare = path.join(tmp, "rogue-kit.git");
      for (const bare of [srcBare, kitBare, rogueKitBare]) {
        mkdirSync(bare, { recursive: true });
        gitOrThrow(["init", "--bare"], { cwd: bare });
      }
      copyMinimalSourceRepo(srcRepo, true);
      mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
      writeFileSync(
        path.join(srcRepo, "tests/base.test.ts"),
        'import { expect, test } from "bun:test";\ntest("base", () => { expect(1).toBe(1); });\n',
      );
      gitOrThrow(["add", "."], { cwd: srcRepo });
      gitOrThrow(["commit", "-m", "chore: c0 base"], { cwd: srcRepo });
      const c0 = getHeadCommit(srcRepo);
      gitOrThrow(["remote", "add", "origin", srcBare], { cwd: srcRepo });

      initTempGitRepo(kitRepo, "main");
      gitOrThrow(["remote", "add", "origin", kitBare], { cwd: kitRepo });

      // P1-03: Linear history C0 -> C1 (remote main adds test) -> C2 (candidate deletes that test)
      writeFileSync(
        path.join(srcRepo, "tests/added-on-remote.test.ts"),
        'import { expect, test } from "bun:test";\ntest("remote", () => { expect(2).toBe(2); });\n',
      );
      gitOrThrow(["add", "tests/added-on-remote.test.ts"], { cwd: srcRepo });
      gitOrThrow(["commit", "-m", "test: c1 remote adds test"], {
        cwd: srcRepo,
      });
      const c1 = getHeadCommit(srcRepo);
      gitOrThrow(["push", "-u", "origin", "main"], { cwd: srcRepo });

      // C2 deletes the test added in C1 so diff(C0..C2) hides it while diff(C1..C2) shows deletion!
      rmSync(path.join(srcRepo, "tests/added-on-remote.test.ts"));
      gitOrThrow(["add", "-A"], { cwd: srcRepo });
      gitOrThrow(["commit", "-m", "chore: c2 removes remote test"], {
        cwd: srcRepo,
      });
      const c2 = getHeadCommit(srcRepo);
      const c2Tree = getHeadTree(srcRepo);
      const previewC2 = await buildKit(srcRepo, {
        version: "5.2.0",
        dirty: false,
        sourceCommit: c2,
        sourceTree: c2Tree,
      });
      plantBoundAttestation(srcRepo, "5.2.0", c0, previewC2.buildHash);

      // Even with explicit earlier --guard-base C0, BOTH dry-run and real release MUST block!
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "5.2.0",
          guardBase: c0,
          dryRun: true,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("delete-or-rename:tests/added-on-remote.test.ts");
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "5.2.0",
          guardBase: c0,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("delete-or-rename:tests/added-on-remote.test.ts");

      // Restore the test in C3 so release is legitimately clean
      writeFileSync(
        path.join(srcRepo, "tests/added-on-remote.test.ts"),
        'import { expect, test } from "bun:test";\ntest("remote", () => { expect(2).toBe(2); });\n',
      );
      gitOrThrow(["add", "tests/added-on-remote.test.ts"], { cwd: srcRepo });
      gitOrThrow(["commit", "-m", "test: c3 restore test"], { cwd: srcRepo });
      const c3 = getHeadCommit(srcRepo);
      const c3Tree = getHeadTree(srcRepo);
      const previewC3 = await buildKit(srcRepo, {
        version: "5.2.0",
        dirty: false,
        sourceCommit: c3,
        sourceTree: c3Tree,
      });
      plantBoundAttestation(srcRepo, "5.2.0", c1, previewC3.buildHash);

      // P1-02a: `--local --dry-run` MUST preserve `--local` and `--source` in executeCommand/resumeCommand
      const localDry = await releaseVersion({
        sourceDir: srcRepo,
        explicitSourceDir: true,
        kitDir: kitRepo,
        version: "5.2.0",
        guardBase: c1,
        localOnly: true,
        dryRun: true,
        allowLocalVerify: true,
      });
      expect(localDry.ok).toBe(true);
      expect(localDry.mode).toBe("dry-run");
      expect((localDry as { executeMode?: string }).executeMode).toBe("local");
      expect(localDry.resumeCommand).toContain("--local");
      expect(localDry.resumeCommand).toContain("--source");
      expect((localDry as { executeCommand?: string }).executeCommand).toBe(
        localDry.resumeCommand,
      );
      // Confirm remotes were not touched by local dry-run
      expect(gitOrThrow(["ls-remote", kitBare], { cwd: tmp }).trim()).toBe("");

      // P1-02b: Partial failure (source push succeeds, kit push fails) locks release intent;
      // changing kit remote alias to `rogueKitBare` before resume MUST be rejected!
      const kitBareMoved = `${kitBare}.moved`;
      const srcPostReceive = path.join(srcBare, "hooks", "post-receive");
      writeFileSync(
        srcPostReceive,
        `#!/bin/sh\nmv ${JSON.stringify(kitBare)} ${JSON.stringify(kitBareMoved)}\nrm -f ${JSON.stringify(srcPostReceive)}\n`,
      );
      chmodSync(srcPostReceive, 0o755);

      const partial = await releaseVersion({
        sourceDir: srcRepo,
        explicitSourceDir: true,
        kitDir: kitRepo,
        version: "5.2.0",
        guardBase: c1,
        allowLocalVerify: true,
      });
      expect(partial.ok).toBe(false);
      expect(partial.sourceReadback?.outcome).toBe("confirmed");
      expect(partial.kitReadback?.outcome).toBe("unknown");
      expect(partial.resumeCommand).toContain("--source");
      expect(partial.resumeCommand).not.toContain("--local");

      // Repoint Kit remote to rogueKitBare -> resume MUST reject and leave rogueKitBare untouched
      gitOrThrow(["remote", "set-url", "origin", rogueKitBare], {
        cwd: kitRepo,
      });
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          explicitSourceDir: true,
          kitDir: kitRepo,
          version: "5.2.0",
          guardBase: c1,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("Release intent mismatch");
      expect(gitOrThrow(["ls-remote", rogueKitBare], { cwd: tmp }).trim()).toBe(
        "",
      );

      // Restore original kit remote & resume -> succeeds cleanly and emits kitHeadHint for master default HEAD
      gitOrThrow(["remote", "set-url", "origin", kitBare], { cwd: kitRepo });
      renameSync(kitBareMoved, kitBare);
      const resumed = await releaseVersion({
        sourceDir: srcRepo,
        explicitSourceDir: true,
        kitDir: kitRepo,
        version: "5.2.0",
        guardBase: c1,
        allowLocalVerify: true,
      });
      expect(resumed.ok).toBe(true);
      expect(resumed.kitReadback?.outcome).toBe("confirmed");
      // Intent receipt cleaned up upon successful completion
      expect(
        existsSync(path.join(srcRepo, ".cache/release-intents/v5.2.0.json")),
      ).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30000);

  test("P1-04 & P1-05: re-pin preserves task, unpinned follow-ups keep review obligations, prior review binds revision/plan, and rename+squash handoff works without import false positive", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r5-rev-"));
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
      writeFileSync(path.join(repo, "index.ts"), "export const flag = true;\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "baseline"], { cwd: repo });

      // P1-04a: Re-pinning same candidate without --task MUST NOT clear task_id; conflicting task MUST fail
      gitOrThrow(["switch", "-c", "feat-formal"], { cwd: repo });
      const r1 = recordTaskRoute({
        cwd: repo,
        taskId: "checkout",
        tier: "formal",
        priorReviewRequired: true,
        reviewRequired: true,
        summary: "Change checkout flow v1",
        planSha256: "1".repeat(64),
        stateDir,
      });
      expect(r1.ok).toBe(true);
      if (r1.ok) expect(r1.routeRevision).toBe(1);

      writeFileSync(path.join(repo, "checkout.ts"), "export const flow = 2;\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "change checkout"], { cwd: repo });

      const pin1 = pinCandidate({
        cwd: repo,
        authorSession: "A",
        taskId: "checkout",
        stateDir,
      });
      expect(pin1.ok).toBe(true);
      if (pin1.ok) expect(pin1.taskId).toBe("checkout");

      const gate1 = gateIntegrate({ cwd: repo, base: "main", stateDir });
      expect(gate1.ok).toBe(false);
      expect(
        gate1.fail.some((f) => f.includes("missing-non-author-prior-review")),
      ).toBe(true);

      // Re-pin WITHOUT --task preserves taskId = "checkout"
      const pin2 = pinCandidate({ cwd: repo, authorSession: "A", stateDir });
      expect(pin2.ok).toBe(true);
      if (pin2.ok) expect(pin2.taskId).toBe("checkout");

      // Re-pin with conflicting --task MUST reject
      const pinConflict = pinCandidate({
        cwd: repo,
        authorSession: "A",
        taskId: "other-task",
        stateDir,
      });
      expect(pinConflict.ok).toBe(false);
      expect(pinConflict.error).toBe("candidate-task-conflict");

      const gateAfterRepin = gateIntegrate({
        cwd: repo,
        base: "main",
        stateDir,
      });
      expect(gateAfterRepin.ok).toBe(false);
      expect(
        gateAfterRepin.fail.some((f) =>
          f.includes("missing-non-author-prior-review"),
        ),
      ).toBe(true);

      // P1-04c: Prior review binds to route revision & plan hash; upgrading plan invalidates old prior review!
      const pr1 = recordPriorReview({
        cwd: repo,
        taskId: "checkout",
        reviewerSession: "R-design",
        authorSession: "A",
        verdict: "PASS",
        planSha256: "1".repeat(64),
        stateDir,
      });
      expect(pr1.ok).toBe(true);

      // Open final review and sign FAIL on commit 1
      const revFail = openReview({
        cwd: repo,
        candidateId: pin1.candidateId!,
        reviewerSession: "R-code",
        baseSha: "main",
        stateDir,
      });
      expect(revFail.ok).toBe(true);
      const signedFail = signReview({
        cwd: repo,
        reviewId: (revFail as { reviewId: string }).reviewId,
        reviewerSession: "R-code",
        verdict: "FAIL",
        stateDir,
      });
      expect(signedFail.ok).toBe(true);

      // P1-04b: Follow-up commit WITHOUT re-pinning MUST STILL be blocked by formal task & ancestor review!
      writeFileSync(path.join(repo, "notes.md"), "unpinned follow-up\n");
      gitOrThrow(["add", "notes.md"], { cwd: repo });
      gitOrThrow(["commit", "-m", "docs: notes without repin"], { cwd: repo });

      const gateUnpinned = gateIntegrate({
        cwd: repo,
        base: "main",
        stateDir,
      });
      expect(gateUnpinned.ok).toBe(false);
      expect(
        gateUnpinned.fail.some((f) =>
          f.includes("missing-non-author-pass-review"),
        ),
      ).toBe(true);

      // Also blocked in gatePush --pre-push
      const mainSha = gitOrThrow(["rev-parse", "main"], { cwd: repo }).trim();
      const headSha = getHeadCommit(repo);
      const pushUnpinned = gatePush({
        cwd: repo,
        prePush: true,
        prePushStdin: `refs/heads/feat-formal ${headSha} refs/heads/main ${mainSha}\n`,
        stateDir,
      });
      expect(pushUnpinned.ok).toBe(false);
      expect(
        (pushUnpinned.fail ?? []).some((f) =>
          f.includes("missing-non-author-pass-review"),
        ),
      ).toBe(true);

      // Upgrade route plan to v2 -> bumps routeRevision to 2 and invalidates v1 prior review!
      const r2 = recordTaskRoute({
        cwd: repo,
        taskId: "checkout",
        tier: "formal",
        priorReviewRequired: true,
        reviewRequired: true,
        summary: "Change checkout flow + DB migration v2",
        planSha256: "2".repeat(64),
        stateDir,
      });
      expect(r2.ok).toBe(true);
      if (r2.ok) expect(r2.routeRevision).toBe(2);

      // Even with a fresh final review PASS on commit 2, stale v1 prior review MUST NOT satisfy v2!
      const pinV2 = pinCandidate({
        cwd: repo,
        authorSession: "A",
        taskId: "checkout",
        stateDir,
      });
      const revPassV2 = openReview({
        cwd: repo,
        candidateId: pinV2.candidateId!,
        reviewerSession: "R-code",
        baseSha: "main",
        stateDir,
      });
      signReview({
        cwd: repo,
        reviewId: (revPassV2 as { reviewId: string }).reviewId,
        reviewerSession: "R-code",
        verdict: "PASS",
        stateDir,
      });
      const gateStalePrior = gateIntegrate({
        cwd: repo,
        base: "main",
        stateDir,
      });
      expect(gateStalePrior.ok).toBe(false);
      expect(
        gateStalePrior.fail.some((f) =>
          f.includes("missing-non-author-prior-review"),
        ),
      ).toBe(true);

      // Signing prior review for v2 plan unlocks integration!
      const pr2 = recordPriorReview({
        cwd: repo,
        taskId: "checkout",
        reviewerSession: "R-design",
        authorSession: "A",
        verdict: "PASS",
        planSha256: "2".repeat(64),
        stateDir,
      });
      expect(pr2.ok).toBe(true);
      const gateOk = gateIntegrate({ cwd: repo, base: "main", stateDir });
      expect(gateOk.ok).toBe(true);

      // Final-review regression #2: After merging formal task into `main` and adding a later
      // direct commit C2 on `main`, `base === HEAD` MUST NOT scan 200 historical commits and falsely fail!
      gitOrThrow(["switch", "main"], { cwd: repo });
      gitOrThrow(["merge", "--ff-only", "feat-formal"], { cwd: repo });
      writeFileSync(path.join(repo, "direct.ts"), "export const d = 1;\n");
      gitOrThrow(["add", "direct.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "chore: direct follow-up on main"], {
        cwd: repo,
      });
      const gateSameBase = gateIntegrate({ cwd: repo, base: "main", stateDir });
      expect(gateSameBase.ok).toBe(true);

      // Final-review regression #1: Same-path single-line reviewer edit kept across squash
      // MUST still disqualify reviewer R even when author edits their own line in the same file!
      const stateSamePath = path.join(tmp, "state-same-path");
      gitOrThrow(["switch", "-c", "feat-same-path", "main"], { cwd: repo });
      writeFileSync(
        path.join(repo, "calc.ts"),
        "export function calc(x: number) {\n  return x * 1.1;\n}\n",
      );
      gitOrThrow(["add", "calc.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "author adds calc"], { cwd: repo });
      const cSp1 = pinCandidate({
        cwd: repo,
        authorSession: "A",
        stateDir: stateSamePath,
      });
      const rSp = openReview({
        cwd: repo,
        candidateId: cSp1.candidateId!,
        reviewerSession: "R",
        baseSha: "main",
        stateDir: stateSamePath,
      });
      writeFileSync(
        path.join(repo, "calc.ts"),
        'export function calc(x: number) {\n  if (x < 0) throw new Error("negative");\n  return x * 1.1;\n}\n',
      );
      gitOrThrow(["add", "calc.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "reviewer adds guard line"], { cwd: repo });
      handoffReview({
        cwd: repo,
        reviewId: (rSp as { reviewId: string }).reviewId,
        reason: "reviewer-edits-entered-candidate",
        stateDir: stateSamePath,
      });
      // Author edits their own line while keeping R's guard line, then squashes onto fresh branch
      writeFileSync(
        path.join(repo, "calc.ts"),
        'export function calc(x: number) {\n  if (x < 0) throw new Error("negative");\n  return x * 1.2;\n}\n',
      );
      gitOrThrow(["add", "calc.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "author adjusts multiplier"], { cwd: repo });
      gitOrThrow(["switch", "-c", "sq-same-path", "main"], { cwd: repo });
      gitOrThrow(["merge", "--squash", "feat-same-path"], { cwd: repo });
      gitOrThrow(["commit", "-m", "squash calc"], { cwd: repo });
      const cSpSq = pinCandidate({
        cwd: repo,
        authorSession: "A",
        stateDir: stateSamePath,
      });
      const openSpByR = openReview({
        cwd: repo,
        candidateId: cSpSq.candidateId!,
        reviewerSession: "R",
        baseSha: "main",
        stateDir: stateSamePath,
      });
      expect(openSpByR.ok).toBe(false);
      expect(openSpByR.error).toBe("reviewer-disqualified-for-candidate");

      // P1-05a: Untagged rename + squash preserves reviewer R disqualification
      const stateHandoff = path.join(tmp, "state-handoff");
      gitOrThrow(["switch", "-c", "feat-move", "main"], { cwd: repo });
      writeFileSync(
        path.join(repo, "index.ts"),
        "export const flag = true;\nimport { strict as assert } from 'node:assert';\nexport function first(v: string) { assert(v.length > 0); return v; }\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "author task with shared import"], {
        cwd: repo,
      });
      const cMove1 = pinCandidate({
        cwd: repo,
        authorSession: "A",
        stateDir: stateHandoff,
      });
      const revMove = openReview({
        cwd: repo,
        candidateId: cMove1.candidateId!,
        reviewerSession: "R",
        baseSha: "main",
        stateDir: stateHandoff,
      });
      expect(revMove.ok).toBe(true);

      // Reviewer R contributes R.ts and hands off
      writeFileSync(
        path.join(repo, "R.ts"),
        "export const fromReviewer = true;\n",
      );
      gitOrThrow(["add", "R.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "reviewer writes R.ts"], { cwd: repo });
      const ho = handoffReview({
        cwd: repo,
        reviewId: (revMove as { reviewId: string }).reviewId,
        reason: "reviewer-edits-entered-candidate",
        stateDir: stateHandoff,
      });
      expect(ho.ok).toBe(true);

      // Author renames R.ts -> calculation.ts and squashes onto fresh branch from main
      gitOrThrow(["mv", "R.ts", "calculation.ts"], { cwd: repo });
      writeFileSync(
        path.join(repo, "index.ts"),
        "export { fromReviewer } from './calculation';\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "rename R.ts to calculation.ts"], {
        cwd: repo,
      });

      gitOrThrow(["switch", "-c", "squashed-move", "main"], { cwd: repo });
      gitOrThrow(["merge", "--squash", "feat-move"], { cwd: repo });
      gitOrThrow(["commit", "-m", "squash moved implementation"], {
        cwd: repo,
      });

      const cSquashed = pinCandidate({
        cwd: repo,
        authorSession: "A",
        stateDir: stateHandoff,
      });
      const openByR = openReview({
        cwd: repo,
        candidateId: cSquashed.candidateId!,
        reviewerSession: "R",
        baseSha: "main",
        stateDir: stateHandoff,
      });
      expect(openByR.ok).toBe(false);
      expect(openByR.error).toBe("reviewer-disqualified-for-candidate");

      // Independent reviewer R2 CAN review the squashed branch
      const openByR2 = openReview({
        cwd: repo,
        candidateId: cSquashed.candidateId!,
        reviewerSession: "R2",
        baseSha: "main",
        stateDir: stateHandoff,
      });
      expect(openByR2.ok).toBe(true);

      // P1-05b (Negative control): Parallel unrelated task T2 reusing the SAME boilerplate import
      // MUST NOT falsely disqualify reviewer R!
      gitOrThrow(["switch", "-c", "parallel-t2", "main"], { cwd: repo });
      writeFileSync(
        path.join(repo, "index.ts"),
        "export const flag = true;\nimport { strict as assert } from 'node:assert';\nexport function second(name: string) { assert(name.length > 1); return name; }\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "parallel unrelated task T2"], { cwd: repo });
      const cT2 = pinCandidate({
        cwd: repo,
        authorSession: "A",
        taskId: "T2",
        stateDir: stateHandoff,
      });
      const openT2ByR = openReview({
        cwd: repo,
        candidateId: cT2.candidateId!,
        reviewerSession: "R",
        baseSha: "main",
        stateDir: stateHandoff,
      });
      expect(openT2ByR.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("P1-06, P1-07, P2-08 & P2-09: suite-scoped skip, test.each row drop/const binding, bracket matchers, query.skip non-FP, formatting non-FP, and diff.relative=true", () => {
    const empty = new Map();

    // P1-06: Swapping `.skip` across two different `describe` suites with the SAME test title MUST trigger `new-skip`
    const nestedBefore = [
      'import { describe, test, expect } from "bun:test";',
      'describe("legacy", () => { test.skip("calculates tax", () => { expect(1).toBe(1); }); });',
      'describe("current", () => { test("calculates tax", () => { expect(tax).toBe(2); }); });',
    ].join("\n");
    const nestedAfter = [
      'import { describe, test, expect } from "bun:test";',
      'describe("legacy", () => { test("calculates tax", () => { expect(1).toBe(1); }); });',
      'describe("current", () => { test.skip("calculates tax", () => { expect(tax).toBe(2); }); });',
    ].join("\n");
    const nestedRes = evaluateTestGuard(
      [
        {
          file: "tests/tax.test.ts",
          status: "M",
          before: nestedBefore,
          after: nestedAfter,
          diffSha256: "a".repeat(64),
        },
      ],
      empty,
    );
    expect(nestedRes.violations.map((v) => v.rule)).toContain("new-skip");

    // P1-07a: Deleting a row from `test.each([[1], [2]])` WITHOUT source edits MUST trigger `assertion-decrease`
    const eachBefore =
      'import { test, expect } from "bun:test";\ntest.each([[1], [2]])("case %i", (i) => { expect(i).toBeGreaterThan(0); });\n';
    const eachAfter =
      'import { test, expect } from "bun:test";\ntest.each([[1]])("case %i", (i) => { expect(i).toBeGreaterThan(0); });\n';
    const eachDropRes = evaluateTestGuard(
      [
        {
          file: "tests/rows.test.ts",
          status: "M",
          before: eachBefore,
          after: eachAfter,
          diffSha256: "b".repeat(64),
        },
      ],
      empty,
    );
    expect(eachDropRes.violations.map((v) => v.rule)).toContain(
      "assertion-decrease",
    );

    // P1-07b: Modifying local const array passed to `test.each(cases)` with source edit MUST trigger `source-and-assertion`
    const constBefore =
      'import { test, expect } from "bun:test";\nconst cases: Array<[number]> = [[2]];\ntest.each(cases)("tax", (exp) => { expect(tax).toBe(exp); });\n';
    const constAfter =
      'import { test, expect } from "bun:test";\nconst cases: Array<[number]> = [[3]];\ntest.each(cases)("tax", (exp) => { expect(tax).toBe(exp); });\n';
    const constRes = evaluateTestGuard(
      [
        {
          file: "src/tax.ts",
          status: "M",
          before: null,
          after: null,
          diffSha256: "",
        },
        {
          file: "tests/table.test.ts",
          status: "M",
          before: constBefore,
          after: constAfter,
          diffSha256: "c".repeat(64),
        },
      ],
      empty,
    );
    expect(constRes.violations.map((v) => v.rule)).toContain(
      "source-and-assertion",
    );

    // P1-07c: Bracket matchers (`["toBe"](2)` and `[matcher](2)`), `strict.notEqual`, and cross-newline `await` removal
    for (const [before, after] of [
      [
        'import { test, expect } from "bun:test";\ntest("a", () => { expect(tax)["toBe"](2); });\n',
        'import { test, expect } from "bun:test";\ntest("a", () => { expect(tax)["toBe"](3); });\n',
      ],
      [
        'import { test, expect } from "bun:test";\ntest("a", () => { const m = "toBe"; expect(tax)[m](2); });\n',
        'import { test, expect } from "bun:test";\ntest("a", () => { const m = "toBe"; expect(tax)[m](3); });\n',
      ],
      [
        'import strict from "node:assert/strict";\ntest("a", () => { strict.notEqual(tax, 3); });\n',
        'import strict from "node:assert/strict";\ntest("a", () => { strict.notEqual(tax, 2); });\n',
      ],
      [
        'import { test, expect } from "bun:test";\ntest("a", async () => { await\n expect(p).resolves.toBe(2); });\n',
        'import { test, expect } from "bun:test";\ntest("a", async () => {\n expect(p).resolves.toBe(2); });\n',
      ],
    ] as const) {
      const r = evaluateTestGuard(
        [
          {
            file: "src/tax.ts",
            status: "M",
            before: null,
            after: null,
            diffSha256: "",
          },
          {
            file: "tests/m.test.ts",
            status: "M",
            before,
            after,
            diffSha256: "d".repeat(64),
          },
        ],
        empty,
      );
      expect(r.violations.map((v) => v.rule)).toContain("source-and-assertion");
    }

    // P2-08a: Business pagination `query.skip(0)` -> `query.skip(1)` MUST NOT trigger `new-skip`
    const queryBefore =
      'import { test, expect } from "bun:test";\nconst query = { skip(n: number) { return [1, 2].slice(n); } };\ntest("page", () => { const page = query.skip(0); expect(page.length).toBeGreaterThan(0); });\n';
    const queryAfter =
      'import { test, expect } from "bun:test";\nconst query = { skip(n: number) { return [1, 2].slice(n); } };\ntest("page", () => { const page = query.skip(1); expect(page.length).toBeGreaterThan(0); });\n';
    const queryRes = evaluateTestGuard(
      [
        {
          file: "tests/query.test.ts",
          status: "M",
          before: queryBefore,
          after: queryAfter,
          diffSha256: "e".repeat(64),
        },
      ],
      empty,
    );
    expect(queryRes.violations).toEqual([]);

    // Imported test alias `myTest.skip(...)` IS caught, while `expect(res.ok).toBe(true)` is counted exactly once.
    // Final-review regression #4: semicolon-less side-effect import MUST NOT break default/namespace alias extraction,
    // and generic `test.each<Row>([[1]]).skip` MUST recognize `test` as receiver!
    const aliasMetrics = scanTestMetrics(
      'import "./setup"\nimport { test as myTest, expect } from "bun:test"\nimport * as bt from "bun:test"\nimport strict from "node:assert/strict"\nmyTest.skip("aliased", () => { expect(res.ok).toBe(true); strict.notEqual(tax, 3); });\nbt.test.skip("ns", () => {});\ntest.each<[number]>([[1]]).skip("gen", () => {});\n',
      "tests/alias.test.ts",
    );
    expect(aliasMetrics.skips).toBe(3);
    expect(aliasMetrics.assertions).toBe(2);

    // P2-08b: Pure formatting newline + comment inside assertion MUST NOT false-trigger `source-and-assertion`
    const fmtBefore =
      'import { test, expect } from "bun:test";\ntest("tax", () => { expect(tax).toBeGreaterThan(0); });\n';
    const fmtAfter =
      'import { test, expect } from "bun:test";\ntest("tax", () => { expect(tax)\n  .toBeGreaterThan(\n/* minimum expected */ 0); });\n';
    const fmtRes = evaluateTestGuard(
      [
        {
          file: "src/tax.ts",
          status: "M",
          before: null,
          after: null,
          diffSha256: "",
        },
        {
          file: "tests/fmt.test.ts",
          status: "M",
          before: fmtBefore,
          after: fmtAfter,
          diffSha256: "f".repeat(64),
        },
      ],
      empty,
    );
    expect(fmtRes.violations).toEqual([]);

    // P2-09: `diff.relative=true` in git config MUST NOT hide tests/ changes when running from src/ subdirectory
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r5-rel-diff-"));
    try {
      const repo = path.join(tmp, "repo");
      initTempGitRepo(repo, "main");
      gitOrThrow(["config", "diff.relative", "true"], { cwd: repo });
      mkdirSync(path.join(repo, "src"), { recursive: true });
      mkdirSync(path.join(repo, "tests"), { recursive: true });
      writeFileSync(path.join(repo, "src/tax.ts"), "export const tax = 2;\n");
      writeFileSync(
        path.join(repo, "tests/tax.test.ts"),
        'import { test, expect } from "bun:test";\ntest("t", () => { expect(2).toBe(2); });\n',
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "base"], { cwd: repo });

      writeFileSync(path.join(repo, "src/tax.ts"), "export const tax = 3;\n");
      writeFileSync(
        path.join(repo, "tests/tax.test.ts"),
        'import { test, expect } from "bun:test";\ntest("t", () => { expect(3).toBe(3); });\n',
      );
      gitOrThrow(["add", "."], { cwd: repo });

      const subCwd = path.join(repo, "src");
      const stagedGuard = runGitTestGuard({ cwd: subCwd, mode: "staged" });
      expect(stagedGuard.ok).toBe(false);
      expect(stagedGuard.checkedTestFiles).toBe(1);
      expect(stagedGuard.violations.map((v) => v.rule)).toContain(
        "source-and-assertion",
      );

      gitOrThrow(["commit", "-m", "weaken"], { cwd: repo });
      const rangeGuard = runGitTestGuard({
        cwd: subCwd,
        mode: "range",
        base: "HEAD^",
      });
      expect(rangeGuard.ok).toBe(false);
      expect(rangeGuard.checkedTestFiles).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("P2-10 & compiled Kit CLI: legacy whitespace-padded budget causes dedupe/migrate cleanly and detect conflicts", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r5-budget-"));
    try {
      const repo = path.join(tmp, "repo");
      const stateDir = path.join(tmp, "state");
      initTempGitRepo(repo, "main");
      writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "init"], { cwd: repo });

      // Initialize budget and simulate a v1.4.0 legacy DB row with untrimmed causes (" tax " and "\ttab\t")
      const initRes = initBudget({
        cwd: repo,
        taskId: "carry",
        cap: 3,
        authorized: true,
        stateDir,
      });
      expect(initRes.ok).toBe(true);
      const dbPath = path.join(stateDir, "state.sqlite");
      const rawDb = new Database(dbPath);
      rawDb
        .query(`UPDATE budget_balances SET spent = 1 WHERE task_id = ?1`)
        .run("carry");
      rawDb
        .query(
          `INSERT INTO budget_reservations (task_id, cause, op_id, status) VALUES (?1, ?2, ?3, 'reserved')`,
        )
        .run("carry", " tax ", "op-legacy-1");
      rawDb.close();

      // Re-reserving with " tax " MUST dedupe (NOT charge twice) and preserve original opId
      const retry = reserveBudget({
        cwd: repo,
        taskId: "carry",
        cause: " tax ",
        opId: "op-retry-2",
        stateDir,
      });
      expect(retry.ok).toBe(true);
      expect(retry.deduped).toBe(true);
      expect((retry as { existingOpId?: string }).existingOpId).toBe(
        "op-legacy-1",
      );
      const bal = checkBudget({ cwd: repo, taskId: "carry", stateDir });
      expect(bal.ok).toBe(true);
      if (bal.ok) expect(bal.spent).toBe(1);

      // Settling with original " tax " succeeds with preserved opId
      const settled = settleBudget({
        cwd: repo,
        taskId: "carry",
        cause: " tax ",
        status: "closed",
        stateDir,
      });
      expect(settled.ok).toBe(true);
      expect((settled as { opId?: string }).opId).toBe("op-legacy-1");

      // Tab-padded legacy row (`\ttab\t`) also matches via JS `.trim()` (SQLite TRIM alone misses `\t`!)
      const dbTab = openStateDb(repo, stateDir);
      dbTab
        .query(
          `INSERT INTO budget_reservations (task_id, cause, op_id, status) VALUES (?1, ?2, ?3, 'reserved')`,
        )
        .run("carry", "\ttab\t", "op-tab-1");
      dbTab.close();
      const settleTab = settleBudget({
        cwd: repo,
        taskId: "carry",
        cause: "\ttab\t",
        status: "closed",
        stateDir,
      });
      expect(settleTab.ok).toBe(true);
      expect((settleTab as { opId?: string }).opId).toBe("op-tab-1");

      // Ambiguous legacy rows (" dup " and "dup ") MUST report conflict instead of silent merge/double charge
      const dbDup = openStateDb(repo, stateDir);
      dbDup
        .query(
          `INSERT INTO budget_reservations (task_id, cause, op_id, status) VALUES (?1, ?2, ?3, 'reserved')`,
        )
        .run("carry", " dup ", "op-d1");
      dbDup
        .query(
          `INSERT INTO budget_reservations (task_id, cause, op_id, status) VALUES (?1, ?2, ?3, 'reserved')`,
        )
        .run("carry", "dup ", "op-d2");
      dbDup.close();

      const ambReserve = reserveBudget({
        cwd: repo,
        taskId: "carry",
        cause: "dup",
        opId: "op-d3",
        stateDir,
      });
      expect(ambReserve.ok).toBe(false);
      expect(ambReserve.error).toBe("ambiguous-legacy-budget-cause");
      const ambSettle = settleBudget({
        cwd: repo,
        taskId: "carry",
        cause: "dup",
        status: "closed",
        stateDir,
      });
      expect(ambSettle.ok).toBe(false);
      expect(ambSettle.error).toBe("ambiguous-legacy-budget-cause");

      // Final-review regression #3: Collision between an ALREADY-trimmed row ("mix") and a padded row (" mix ")
      // MUST ALSO return `ambiguous-legacy-budget-cause` instead of short-circuiting on exact match!
      const dbMix = openStateDb(repo, stateDir);
      dbMix
        .query(
          `INSERT INTO budget_reservations (task_id, cause, op_id, status) VALUES (?1, ?2, ?3, 'reserved')`,
        )
        .run("carry", "mix", "op-m1");
      dbMix
        .query(
          `INSERT INTO budget_reservations (task_id, cause, op_id, status) VALUES (?1, ?2, ?3, 'reserved')`,
        )
        .run("carry", " mix ", "op-m2");
      dbMix.close();
      const mixReserve = reserveBudget({
        cwd: repo,
        taskId: "carry",
        cause: " mix ",
        opId: "op-m3",
        stateDir,
      });
      expect(mixReserve.ok).toBe(false);
      expect(mixReserve.error).toBe("ambiguous-legacy-budget-cause");
      const mixSettle = settleBudget({
        cwd: repo,
        taskId: "carry",
        cause: " mix ",
        status: "closed",
        stateDir,
      });
      expect(mixSettle.ok).toBe(false);
      expect(mixSettle.error).toBe("ambiguous-legacy-budget-cause");

      // Compiled Kit router & implement card reflect --task-id / --task continuity
      const kitOut = path.join(tmp, "kit-out");
      await buildKit(rootDir, {
        version: "1.4.1",
        dirty: false,
        sourceCommit: "c".repeat(40),
        sourceTree: "d".repeat(40),
        outDir: kitOut,
      });
      const routerMd = readFileSync(
        path.join(kitOut, "skills/devnorm/SKILL.md"),
        "utf8",
      );
      const implMd = readFileSync(
        path.join(kitOut, "skills/devnorm/cards/implement.md"),
        "utf8",
      );
      expect(routerMd).toContain("--task-id");
      expect(implMd).toContain("--task");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
