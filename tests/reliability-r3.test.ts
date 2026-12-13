import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  grantBudgetAuthority,
  initBudget,
  reserveBudget,
  topupBudget,
} from "../src/dn/budget.ts";
import { gateIntegrate, gatePush } from "../src/dn/gates.ts";
import { initProjectHarness } from "../src/dn/init.ts";
import {
  handoffReview,
  openReview,
  pinCandidate,
  signReview,
} from "../src/dn/review.ts";
import { openStateDb, resolveStateDir } from "../src/dn/state.ts";
import { evaluateTestGuard, runGitTestGuard } from "../src/guard/test-guard.ts";
import {
  buildKit,
  bundleDnCli,
  compareSemver,
  resolveProjectionFormat,
} from "../src/kit/build.ts";
import { releaseVersion, verifyKitProjection } from "../src/kit/release.ts";
import {
  computeBoundVerifyKey,
  computeToolchainLockHash,
  MANDATORY_FULL_VERIFY_STEPS,
} from "../src/kit/verify.ts";
import {
  getHeadCommit,
  getHeadTree,
  git,
  gitOrThrow,
} from "../src/shared/git.ts";
import { sha256Bytes } from "../src/shared/hash.ts";

const rootDir = path.resolve(import.meta.dir, "..");
const dnCliPath = path.resolve(rootDir, "src/dn/cli.ts");
const kitCliPath = path.resolve(rootDir, "scripts/kit/cli.ts");

function initTempGitRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  gitOrThrow(["init", "-b", "main", dir]);
  gitOrThrow(["config", "user.email", "dev@test.local"], { cwd: dir });
  gitOrThrow(["config", "user.name", "Dev"], { cwd: dir });
}

function copyMinimalSourceRepo(dst: string) {
  initTempGitRepo(dst);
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
      cpSync(path.join(rootDir, rel), path.join(dst, rel), {
        recursive: true,
        filter: (src) => !src.includes(`${path.sep}.lake`),
      });
    }
  }
  const cloneNm = spawnSync(
    "cp",
    ["-cR", path.join(rootDir, "node_modules"), path.join(dst, "node_modules")],
    { encoding: "utf8" },
  );
  if (cloneNm.status !== 0) {
    symlinkSync(
      path.join(rootDir, "node_modules"),
      path.join(dst, "node_modules"),
    );
  }
  writeFileSync(path.join(dst, ".gitignore"), "/node_modules/\n/.cache/\n");
}

async function plantBoundAttestation(
  srcRepo: string,
  version: string,
  guardBase?: string,
) {
  const commit = getHeadCommit(srcRepo);
  const tree = getHeadTree(srcRepo);
  let effectiveGuardBase = guardBase;
  if (effectiveGuardBase === undefined) {
    const parentProbe = git(["rev-parse", "--verify", `${commit}^`], {
      cwd: srcRepo,
    });
    if (parentProbe.code === 0 && parentProbe.stdout.trim()) {
      effectiveGuardBase = parentProbe.stdout.trim();
    }
  }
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
    modeSuffix: effectiveGuardBase ? `full:${effectiveGuardBase}` : "full",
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
      guardBase: effectiveGuardBase,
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

describe("Round-3 reliability, compatibility, and security regressions (R1–R11)", () => {
  test("R1, R2, R3, R4: versioned Kit projection, remote tag preflight, strict CLI flags, bound attestations, and non-Kit repo guard", async () => {
    // R1: SemVer comparison & projection format selection
    expect(compareSemver("1.4.0-rc.1", "1.4.0")).toBeLessThan(0);
    expect(compareSemver("1.4.0", "1.4.1-rc.1")).toBeLessThan(0);
    expect(compareSemver("1.4.1-rc.1", "1.4.1")).toBeLessThan(0);
    expect(resolveProjectionFormat("1.4.0")).toBe("v1");
    expect(resolveProjectionFormat("1.2.0")).toBe("v1");
    expect(resolveProjectionFormat("1.4.1-rc.1")).toBe("v2");
    expect(resolveProjectionFormat("1.4.1")).toBe("v2");

    // R3: Strict CLI rejection of empty/missing value flags across BOTH CLIs
    const emptyKitCli = spawnSync(
      process.execPath,
      [
        "--no-install",
        kitCliPath,
        "release",
        "v1.4.1",
        "--kit",
        "",
        "--dry-run",
      ],
      { cwd: rootDir, encoding: "utf8" },
    );
    expect(emptyKitCli.status).toBe(2);
    expect(emptyKitCli.stderr).toContain("missing-or-empty-flag-value");

    const missingGuardBase = spawnSync(
      process.execPath,
      ["--no-install", dnCliPath, "guard", "tests", "--base"],
      { cwd: rootDir, encoding: "utf8" },
    );
    expect(missingGuardBase.status).toBe(2);
    expect(missingGuardBase.stdout).toContain("missing-value:--base");

    const missingReviewBase = spawnSync(
      process.execPath,
      [
        "--no-install",
        dnCliPath,
        "review",
        "open",
        "--candidate",
        "c1",
        "--reviewer",
        "r1",
        "--base",
      ],
      { cwd: rootDir, encoding: "utf8" },
    );
    expect(missingReviewBase.status).toBe(2);
    expect(missingReviewBase.stdout).toContain("missing-value:--base");

    const missingCost = spawnSync(
      process.execPath,
      [
        "--no-install",
        dnCliPath,
        "budget",
        "reserve",
        "--task",
        "t1",
        "--cause",
        "c1",
        "--op",
        "o1",
        "--cost",
      ],
      { cwd: rootDir, encoding: "utf8" },
    );
    expect(missingCost.status).toBe(2);
    expect(missingCost.stdout).toContain("missing-value:--cost");

    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r3-rel-"));
    try {
      const srcRepo = path.join(tmp, "source");
      const kitRepo = path.join(tmp, "kit");
      const srcBare = path.join(tmp, "source.git");
      const kitBare = path.join(tmp, "kit.git");
      const unrelatedRepo = path.join(tmp, "unrelated");

      gitOrThrow(["init", "--bare", "-b", "main", srcBare]);
      gitOrThrow(["init", "--bare", "-b", "main", kitBare]);
      copyMinimalSourceRepo(srcRepo);
      gitOrThrow(["remote", "add", "origin", srcBare], { cwd: srcRepo });
      gitOrThrow(["add", "."], { cwd: srcRepo });
      gitOrThrow(["commit", "-m", "v1"], { cwd: srcRepo });
      gitOrThrow(["push", "-u", "origin", "main"], { cwd: srcRepo });

      // Seed kitRepo with valid Kit markers & push to kitBare
      initTempGitRepo(kitRepo);
      gitOrThrow(["remote", "add", "origin", kitBare], { cwd: kitRepo });
      writeFileSync(path.join(kitRepo, "release.json"), "{}\n");
      mkdirSync(path.join(kitRepo, "skills/devnorm"), { recursive: true });
      writeFileSync(path.join(kitRepo, "skills/devnorm/SKILL.md"), "# kit\n");
      gitOrThrow(["add", "."], { cwd: kitRepo });
      gitOrThrow(["commit", "-m", "init kit"], { cwd: kitRepo });
      gitOrThrow(["push", "-u", "origin", "main"], { cwd: kitRepo });

      // R4: Plant attestation for version 1.4.0 only -> releasing 1.4.1 MUST fail closed!
      await plantBoundAttestation(srcRepo, "1.4.0");
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "1.4.1",
          dryRun: true,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("Missing valid passing verify attestation");

      // R1: Releasing v1.4.0 uses v1 projection and verifies cleanly; v1.4.1 uses v2 projection
      const rel140 = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "1.4.0",
        allowLocalVerify: true,
      });
      expect(rel140.ok).toBe(true);
      const vk140 = await verifyKitProjection({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        tag: "v1.4.0",
      });
      expect(vk140.ok).toBe(true);
      const relJson140 = JSON.parse(
        gitOrThrow(["show", "refs/tags/v1.4.0:release.json"], { cwd: kitRepo }),
      ) as Record<string, unknown>;
      expect(relJson140.projectionVersion).toBeUndefined();

      // R4: Empty commit changes commit SHA while tree stays identical -> old 1.4.0 attestation rejected!
      gitOrThrow(["commit", "--allow-empty", "-m", "empty bump"], {
        cwd: srcRepo,
      });
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "1.4.0",
          dryRun: true,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("Missing valid passing verify attestation");

      // Plant bound attestation for 1.4.1 on the new commit
      await plantBoundAttestation(srcRepo, "1.4.1");

      // Conditional risk guard: non-Kit repo with arbitrary business files MUST be rejected by default
      initTempGitRepo(unrelatedRepo);
      writeFileSync(
        path.join(unrelatedRepo, "app.ts"),
        "export const x = 1;\n",
      );
      gitOrThrow(["add", "."], { cwd: unrelatedRepo });
      gitOrThrow(["commit", "-m", "business repo"], { cwd: unrelatedRepo });
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: unrelatedRepo,
          version: "1.4.1",
          localOnly: true,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("Refusing to overwrite non-Kit repository");

      // R2: Pre-existing conflicting tag on remote kitBare (never fetched locally!)
      const kitClone = path.join(tmp, "kit-other");
      gitOrThrow(["clone", kitBare, kitClone]);
      gitOrThrow(["config", "user.email", "o@test.local"], { cwd: kitClone });
      gitOrThrow(["config", "user.name", "Other"], { cwd: kitClone });
      gitOrThrow(["tag", "-a", "v1.4.1", "HEAD", "-m", "conflicting tag"], {
        cwd: kitClone,
      });
      gitOrThrow(["push", "origin", "refs/tags/v1.4.1"], { cwd: kitClone });

      const srcBareBefore = gitOrThrow(["rev-parse", "refs/heads/main"], {
        cwd: srcBare,
      }).trim();
      const dryConflict = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "1.4.1",
        dryRun: true,
        allowLocalVerify: true,
      });
      expect(dryConflict.ok).toBe(false);
      expect(dryConflict.stage).toBe("kit");
      expect(dryConflict.kitReadback?.outcome).toBe("conflict");
      expect(dryConflict.kitReadback?.detail).toBe("remote-tag-conflict");

      // Real push MUST also abort before pushing source (zero half-release!)
      const pushConflict = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "1.4.1",
        allowLocalVerify: true,
      });
      expect(pushConflict.ok).toBe(false);
      expect(pushConflict.stage).toBe("kit");
      expect(pushConflict.kitReadback?.detail).toBe("remote-tag-conflict");
      expect(
        gitOrThrow(["rev-parse", "refs/heads/main"], { cwd: srcBare }).trim(),
      ).toBe(srcBareBefore);

      // Remove conflicting remote tag -> v1.4.1 release succeeds (v2 projection) and verifies cleanly!
      gitOrThrow(["push", "origin", ":refs/tags/v1.4.1"], { cwd: kitClone });
      const rel141 = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "1.4.1",
        allowLocalVerify: true,
      });
      expect(rel141.ok).toBe(true);
      const vk141 = await verifyKitProjection({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        tag: "v1.4.1",
      });
      expect(vk141.ok).toBe(true);
      const relJson141 = JSON.parse(
        gitOrThrow(["show", "refs/tags/v1.4.1:release.json"], { cwd: kitRepo }),
      ) as Record<string, unknown>;
      expect(relJson141.projectionVersion).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 45_000);

  test("R5 & R9: reviewer handoff persists across successor & squashed commits (preserving unrelated eligibility), legacy base fails closed, signed FAIL is immutable", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r3-rev-"));
    try {
      const repo = path.join(tmp, "repo");
      const stateDir = path.join(tmp, "state");
      initTempGitRepo(repo);
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          quickCmd: ["true"],
          fullCmd: ["true"],
          targetBranches: ["main"],
        }),
      );
      writeFileSync(path.join(repo, "app.ts"), "export const a = 1;\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "main base"], { cwd: repo });
      const mainSha = getHeadCommit(repo);

      // Feature branch: Author A commits app.ts change and pins C1
      gitOrThrow(["checkout", "-b", "feat"], { cwd: repo });
      writeFileSync(path.join(repo, "app.ts"), "export const a = 2;\n");
      gitOrThrow(["add", "app.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "feat step 1"], { cwd: repo });

      const c1 = pinCandidate({
        cwd: repo,
        authorSession: "author-A",
        stateDir,
      });
      expect(c1.ok).toBe(true);
      const r1 = openReview({
        cwd: repo,
        candidateId: c1.candidateId!,
        reviewerSession: "reviewer-R",
        baseSha: "main",
        stateDir,
      });
      expect(r1.ok).toBe(true);

      // Reviewer R writes R.ts and triggers handoff_required
      writeFileSync(path.join(repo, "R.ts"), "export const r = 1;\n");
      const ho = signReview({
        cwd: repo,
        reviewId: r1.reviewId!,
        reviewerSession: "reviewer-R",
        verdict: "PASS",
        reviewerAuthoredCode: true,
        stateDir,
      });
      expect(ho.ok).toBe(true);
      expect("status" in ho ? ho.status : undefined).toBe("handoff_required");

      // Author A commits R.ts into successor commit C2 (new tree & new candidateId!)
      gitOrThrow(["add", "R.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "include R.ts"], { cwd: repo });
      const c2 = pinCandidate({
        cwd: repo,
        authorSession: "author-A",
        stateDir,
      });
      expect(c2.ok).toBe(true);

      // R5: Reviewer R MUST be rejected on C2 both WITH --base main AND omitting --base!
      const rReopenWithBase = openReview({
        cwd: repo,
        candidateId: c2.candidateId!,
        reviewerSession: "reviewer-R",
        baseSha: "main",
        stateDir,
      });
      expect(rReopenWithBase.ok).toBe(false);
      expect(rReopenWithBase.error).toBe("reviewer-disqualified-for-candidate");

      const rReopenNoBase = openReview({
        cwd: repo,
        candidateId: c2.candidateId!,
        reviewerSession: "reviewer-R",
        stateDir,
      });
      expect(rReopenNoBase.ok).toBe(false);
      expect(rReopenNoBase.error).toBe("reviewer-disqualified-for-candidate");

      // R5: Even if Author A squashes C1+C2 into a rewritten commit directly on top of main, R is STILL rejected!
      gitOrThrow(["checkout", "-b", "feat-squashed", mainSha], { cwd: repo });
      writeFileSync(path.join(repo, "app.ts"), "export const a = 2;\n");
      writeFileSync(path.join(repo, "R.ts"), "export const r = 1;\n");
      gitOrThrow(["add", "app.ts", "R.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "squashed with R.ts"], { cwd: repo });
      const cSq = pinCandidate({
        cwd: repo,
        authorSession: "author-A",
        stateDir,
      });
      const rSq = openReview({
        cwd: repo,
        candidateId: cSq.candidateId!,
        reviewerSession: "reviewer-R",
        baseSha: "main",
        stateDir,
      });
      expect(rSq.ok).toBe(false);
      expect(rSq.error).toBe("reviewer-disqualified-for-candidate");

      // Independent Reviewer R2 CAN open & sign PASS on feat -> gateIntegrate passes!
      gitOrThrow(["checkout", "feat"], { cwd: repo });
      const r2 = openReview({
        cwd: repo,
        candidateId: c2.candidateId!,
        reviewerSession: "reviewer-R2",
        baseSha: "main",
        stateDir,
      });
      expect(r2.ok).toBe(true);
      expect(
        signReview({
          cwd: repo,
          reviewId: r2.reviewId!,
          reviewerSession: "reviewer-R2",
          verdict: "PASS",
          stateDir,
        }).ok,
      ).toBe(true);
      expect(
        gateIntegrate({
          cwd: repo,
          base: "main",
          requireReview: true,
          stateDir,
        }).ok,
      ).toBe(true);

      // R5 preservation: Reviewer R retains eligibility on an unrelated branch touching disjoint files!
      gitOrThrow(["checkout", "-b", "feat-unrelated", mainSha], { cwd: repo });
      writeFileSync(path.join(repo, "docs-other.md"), "# unrelated\n");
      gitOrThrow(["add", "docs-other.md"], { cwd: repo });
      gitOrThrow(["commit", "-m", "unrelated doc"], { cwd: repo });
      const cUnrel = pinCandidate({
        cwd: repo,
        authorSession: "author-A",
        stateDir,
      });
      const rUnrel = openReview({
        cwd: repo,
        candidateId: cUnrel.candidateId!,
        reviewerSession: "reviewer-R",
        baseSha: "main",
        stateDir,
      });
      expect(rUnrel.ok).toBe(true);

      // R9: Signed FAIL cannot be overwritten by signReview(PASS) OR handoffReview!
      const sFail = signReview({
        cwd: repo,
        reviewId: rUnrel.reviewId!,
        reviewerSession: "reviewer-R",
        verdict: "FAIL",
        gaps: ["broken invariant"],
        stateDir,
      });
      expect(sFail.ok).toBe(true);
      const overwritePass = signReview({
        cwd: repo,
        reviewId: rUnrel.reviewId!,
        reviewerSession: "reviewer-R",
        verdict: "PASS",
        stateDir,
      });
      expect(overwritePass.ok).toBe(false);
      expect(overwritePass.error).toBe("cannot-overwrite-signed-fail");
      const overwriteHandoff = handoffReview({
        cwd: repo,
        reviewId: rUnrel.reviewId!,
        reason: "attempt to clear fail",
        stateDir,
      });
      expect(overwriteHandoff.ok).toBe(false);
      expect(overwriteHandoff.error).toBe("cannot-overwrite-signed-fail");
      expect(
        gateIntegrate({
          cwd: repo,
          base: "main",
          requireReview: false,
          stateDir,
        }).ok,
      ).toBe(false);

      // R9: Legacy review row without review_meta signed with base_sha = HEAD MUST be rejected for --base main!
      gitOrThrow(["checkout", "-b", "feat-legacy", mainSha], { cwd: repo });
      writeFileSync(path.join(repo, "legacy.ts"), "export const l = 1;\n");
      gitOrThrow(["add", "legacy.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "legacy"], { cwd: repo });
      const legHead = getHeadCommit(repo);
      const legTree = getHeadTree(repo);
      const db = openStateDb(repo, stateDir);
      try {
        db.query(
          `INSERT INTO reviews (id, candidate_id, base_sha, candidate_tree, author_session, reviewer_session, status, verdict, updated_at)
           VALUES ('rev-legacy', 'cand-legacy', ?1, ?2, 'author-A', 'reviewer-L', 'signed', 'PASS', ?3)`,
        ).run(legHead, legTree, new Date().toISOString());
      } finally {
        db.close();
      }
      const legGate = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: true,
        stateDir,
      });
      expect(legGate.ok).toBe(false);
      expect(legGate.fail.some((f) => f.includes("review-base-mismatch"))).toBe(
        true,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("R6: upgrading from pre-targetBranches config enforces fullCmd on very first push and dn init refuses silent flag drops", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r3-upg-"));
    try {
      const repo = path.join(tmp, "repo");
      initTempGitRepo(repo);
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      // Legacy v1.4.0 config: has fullCmd=["false"] and quickCmd=["true"], NO targetBranches!
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({ quickCmd: ["true"], fullCmd: ["false"] }, null, 2),
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "legacy v1.4.0 config"], { cwd: repo });
      const oldMainSha = getHeadCommit(repo);

      gitOrThrow(["checkout", "-b", "upgrade"], { cwd: repo });
      // Calling dn init with --target-branch without --force MUST fail closed without writing hooks!
      const noForce = initProjectHarness({
        cwd: repo,
        targetBranches: ["main"],
        force: false,
      });
      expect(noForce.ok).toBe(false);
      expect(noForce.error).toBe("config-exists-without-force");
      expect(existsSync(path.join(repo, ".git/hooks/pre-push"))).toBe(false);

      // Calling with --force updates config with targetBranches: ["main"] and installs working hooks
      const dnBundle = path.join(tmp, "dn");
      writeFileSync(dnBundle, await bundleDnCli(rootDir));
      chmodSync(dnBundle, 0o755);
      const forced = initProjectHarness({
        cwd: repo,
        quickCmd: "true",
        fullCmd: "false",
        targetBranches: ["main"],
        dnBin: dnBundle,
        force: true,
      });
      expect(forced.ok).toBe(true);
      gitOrThrow(["add", ".devnorm/config.json"], { cwd: repo });
      gitOrThrow(["commit", "-m", "upgrade config"], { cwd: repo });
      const newFeatSha = getHeadCommit(repo);

      // First push to refs/heads/main MUST enforce fullCmd immediately (not skip because old remoteCfg lacked targetBranches!)
      const firstPush = gatePush({
        cwd: repo,
        prePush: true,
        prePushStdin: `refs/heads/upgrade ${newFeatSha} refs/heads/main ${oldMainSha}\n`,
      });
      expect(firstPush.ok).toBe(false);
      expect(
        firstPush.fail?.some((f) => f.includes("target-push-fullCmd-failed")),
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("R7 & R8: snapshot-bound approvals ignore worktree drift, multiline matchers caught, and comment edits never false-trigger", () => {
    // R8 unit checks: multiline generic & plain matchers + comment resilience + literal preservation
    const genBefore = `export function t(tax: number) {\n  expect(tax).toEqual<number>\n    (2);\n}\n`;
    const genAfter = `export function t(tax: number) {\n  expect(tax).toEqual<number>\n    (3);\n}\n`;
    expect(
      evaluateTestGuard(
        [
          {
            file: "src/a.ts",
            status: "M",
            before: "2",
            after: "3",
            diffSha256: "a".repeat(64),
          },
          {
            file: "tests/a.test.ts",
            status: "M",
            before: genBefore,
            after: genAfter,
            diffSha256: "b".repeat(64),
          },
        ],
        new Map(),
      ).violations.some((v) => v.rule === "source-and-assertion"),
    ).toBe(true);

    const plainBefore = `export function t(tax: number) {\n  expect(tax).toEqual\n    (2);\n}\n`;
    const plainAfter = `export function t(tax: number) {\n  expect(tax).toEqual\n    (3);\n}\n`;
    expect(
      evaluateTestGuard(
        [
          {
            file: "src/a.ts",
            status: "M",
            before: "2",
            after: "3",
            diffSha256: "a".repeat(64),
          },
          {
            file: "tests/a.test.ts",
            status: "M",
            before: plainBefore,
            after: plainAfter,
            diffSha256: "b".repeat(64),
          },
        ],
        new Map(),
      ).violations.some((v) => v.rule === "source-and-assertion"),
    ).toBe(true);

    const cmtBefore = `/* short */ expect(tax).toBe(/* a */ 2);\nawait /* x */ expect(p).resolves.toBe("a  b");\n`;
    const cmtAfter = `/* much longer leading comment */ expect(tax).toBe(/* much longer inline comment */ 2);\nawait /* resized comment */ expect(p).resolves.toBe("a  b");\n`;
    expect(
      evaluateTestGuard(
        [
          {
            file: "src/a.ts",
            status: "M",
            before: "2",
            after: "3",
            diffSha256: "a".repeat(64),
          },
          {
            file: "tests/a.test.ts",
            status: "M",
            before: cmtBefore,
            after: cmtAfter,
            diffSha256: "b".repeat(64),
          },
        ],
        new Map(),
      ).violations,
    ).toEqual([]);

    // Changing whitespace INSIDE a string literal MUST still be caught!
    const strAfter = `/* short */ expect(tax).toBe(/* a */ 2);\nawait /* x */ expect(p).resolves.toBe("a b");\n`;
    expect(
      evaluateTestGuard(
        [
          {
            file: "src/a.ts",
            status: "M",
            before: "2",
            after: "3",
            diffSha256: "a".repeat(64),
          },
          {
            file: "tests/a.test.ts",
            status: "M",
            before: cmtBefore,
            after: strAfter,
            diffSha256: "b".repeat(64),
          },
        ],
        new Map(),
      ).violations.some((v) => v.rule === "source-and-assertion"),
    ).toBe(true);

    // R7: Staged check reads repo-internal approvals ONLY from Git index (never worktree)
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r3-appr-"));
    try {
      const repo = path.join(tmp, "repo");
      initTempGitRepo(repo);
      mkdirSync(path.join(repo, "tests"), { recursive: true });
      const before = "expect(1).toBe(1);\nexpect(2).toBe(2);\n";
      const after = "expect(1).toBe(1);\n";
      writeFileSync(path.join(repo, "tests/x.test.ts"), before);
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "base"], { cwd: repo });

      writeFileSync(path.join(repo, "tests/x.test.ts"), after);
      gitOrThrow(["add", "tests/x.test.ts"], { cwd: repo });

      // Put valid approval ONLY in worktree (NOT staged!) -> MUST FAIL both relative AND absolute inside repo!
      const revDoc = "approved reduction\n";
      const allowJson = JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            file: "tests/x.test.ts",
            rule: "assertion-decrease",
            status: "approved",
            approver: "owner",
            approvedAt: "2026-12-12T00:00:00Z",
            reason: "approved",
            diffSha256: sha256Bytes(`${before}\0${after}`),
            reviewRef: { path: "review.md", sha256: sha256Bytes(revDoc) },
          },
        ],
      });
      writeFileSync(path.join(repo, "review.md"), revDoc);
      writeFileSync(path.join(repo, "allow.json"), allowJson);
      expect(
        runGitTestGuard({ cwd: repo, mode: "staged", allowFile: "allow.json" })
          .ok,
      ).toBe(false);
      expect(
        runGitTestGuard({
          cwd: repo,
          mode: "staged",
          allowFile: path.join(repo, "allow.json"),
        }).ok,
      ).toBe(false);

      // Now stage allow.json + review.md, then mutate review.md in worktree -> staged tree MUST STILL PASS!
      gitOrThrow(["add", "allow.json", "review.md"], { cwd: repo });
      writeFileSync(path.join(repo, "review.md"), "mutated in worktree\n");
      expect(
        runGitTestGuard({ cwd: repo, mode: "staged", allowFile: "allow.json" })
          .ok,
      ).toBe(true);

      // External approval outside repo root works and explicitly records externalApprovalSources
      const extRev = path.join(tmp, "ext-review.md");
      const extAllow = path.join(tmp, "ext-allow.json");
      writeFileSync(extRev, revDoc);
      writeFileSync(
        extAllow,
        JSON.stringify({
          schemaVersion: 1,
          entries: [
            {
              file: "tests/x.test.ts",
              rule: "assertion-decrease",
              status: "approved",
              approver: "owner",
              approvedAt: "2026-12-12T00:00:00Z",
              reason: "external",
              diffSha256: sha256Bytes(`${before}\0${after}`),
              reviewRef: { path: extRev, sha256: sha256Bytes(revDoc) },
            },
          ],
        }),
      );
      const extRes = runGitTestGuard({
        cwd: repo,
        mode: "staged",
        allowFile: extAllow,
      });
      expect(extRes.ok).toBe(true);
      expect(extRes.externalApprovalSources?.length).toBe(2);

      // R7 anti-symlink bypass: an unstaged worktree symlink at a repo-internal path pointing
      // outside the repo MUST NOT bypass Git snapshot reading in either staged or range mode!
      const symRepo = path.join(tmp, "sym-repo");
      initTempGitRepo(symRepo);
      mkdirSync(path.join(symRepo, "tests"), { recursive: true });
      writeFileSync(path.join(symRepo, "tests/x.test.ts"), before);
      gitOrThrow(["add", "."], { cwd: symRepo });
      gitOrThrow(["commit", "-m", "base"], { cwd: symRepo });
      writeFileSync(path.join(symRepo, "tests/x.test.ts"), after);
      gitOrThrow(["add", "tests/x.test.ts"], { cwd: symRepo });
      symlinkSync(extAllow, path.join(symRepo, "allow.json"));
      expect(
        runGitTestGuard({
          cwd: symRepo,
          mode: "staged",
          allowFile: "allow.json",
        }).ok,
      ).toBe(false);
      expect(
        runGitTestGuard({
          cwd: symRepo,
          mode: "staged",
          allowFile: path.join(symRepo, "allow.json"),
        }).ok,
      ).toBe(false);
      // Commit tests/x.test.ts without committing allow.json -> range mode must also fail closed!
      gitOrThrow(["commit", "-m", "drop assertion"], { cwd: symRepo });
      expect(
        runGitTestGuard({
          cwd: symRepo,
          mode: "range",
          base: "HEAD^",
          head: "HEAD",
          allowFile: "allow.json",
        }).ok,
      ).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("R10: budget rejects non-finite / unsafe integer values and conflicting topup eventId replays", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r3-bud-"));
    try {
      const stateDir = path.join(tmp, "state");
      expect(
        initBudget({
          cwd: tmp,
          taskId: "t-inf",
          cap: Number("1e309"),
          authorized: true,
          stateDir,
        }).ok,
      ).toBe(false);
      expect(
        initBudget({
          cwd: tmp,
          taskId: "t-float",
          cap: 1.5,
          authorized: true,
          stateDir,
        }).ok,
      ).toBe(false);

      expect(
        initBudget({
          cwd: tmp,
          taskId: "t1",
          cap: 10,
          authorized: true,
          stateDir,
        }).ok,
      ).toBe(true);
      expect(
        initBudget({
          cwd: tmp,
          taskId: "t2",
          cap: 10,
          authorized: true,
          stateDir,
        }).ok,
      ).toBe(true);

      // Non-finite & overflow topup/reserve rejected
      expect(
        topupBudget({
          cwd: tmp,
          taskId: "t1",
          amount: Number.POSITIVE_INFINITY,
          eventId: "top-inf",
          stateDir,
        }).ok,
      ).toBe(false);
      expect(
        topupBudget({
          cwd: tmp,
          taskId: "t1",
          amount: Number.MAX_SAFE_INTEGER,
          eventId: "top-ovf",
          stateDir,
        }).error,
      ).toBe("budget-cap-overflow");
      expect(
        reserveBudget({
          cwd: tmp,
          taskId: "t1",
          cause: "c-inf",
          opId: "op-inf",
          cost: Number.POSITIVE_INFINITY,
          stateDir,
        }).ok,
      ).toBe(false);

      // Valid topup + exact idempotent replay
      const tOk = topupBudget({
        cwd: tmp,
        taskId: "t1",
        amount: 5,
        eventId: "top-1",
        stateDir,
      });
      expect(tOk.ok).toBe(true);
      const tReplay = topupBudget({
        cwd: tmp,
        taskId: "t1",
        amount: 5,
        eventId: "top-1",
        stateDir,
      });
      expect(tReplay.ok).toBe(true);
      expect(tReplay.deduped).toBe(true);

      // Conflicting duplicate eventId (different amount, different taskId, or cross-kind grant->topup) MUST fail!
      expect(
        topupBudget({
          cwd: tmp,
          taskId: "t1",
          amount: 99,
          eventId: "top-1",
          stateDir,
        }).error,
      ).toBe("topup-event-id-conflict");
      expect(
        topupBudget({
          cwd: tmp,
          taskId: "t2",
          amount: 5,
          eventId: "top-1",
          stateDir,
        }).error,
      ).toBe("topup-event-id-conflict");
      expect(
        grantBudgetAuthority({
          cwd: tmp,
          taskId: "t1",
          eventId: "g-cross",
          scope: "once",
          cause: "c1",
          stateDir,
        }).ok,
      ).toBe(true);
      expect(
        topupBudget({
          cwd: tmp,
          taskId: "t1",
          amount: 5,
          eventId: "g-cross",
          stateDir,
        }).error,
      ).toBe("topup-event-id-conflict");

      // Verify state DB stayed clean and valid
      const db = new Database(
        path.join(resolveStateDir(tmp, stateDir), "state.sqlite"),
        {
          readonly: true,
        },
      );
      try {
        const capRow = db
          .query(`SELECT cap FROM budgets WHERE task_id = 't1'`)
          .get() as { cap: number };
        expect(capRow.cap).toBe(15);
      } finally {
        db.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
