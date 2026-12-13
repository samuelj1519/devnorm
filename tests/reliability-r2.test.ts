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
import { auditProject } from "../src/dn/audit.ts";
import { grantBudgetAuthority, initBudget } from "../src/dn/budget.ts";
import { gateCommit, gateIntegrate, gatePush } from "../src/dn/gates.ts";
import { createHandoff } from "../src/dn/handoff.ts";
import { initProjectHarness } from "../src/dn/init.ts";
import { checkDeliveryReport } from "../src/dn/report.ts";
import {
  handoffReview,
  openReview,
  pinCandidate,
  signReview,
} from "../src/dn/review.ts";
import { evaluateRouteStrict } from "../src/dn/route.ts";
import { evaluateTestGuard, runGitTestGuard } from "../src/guard/test-guard.ts";
import { buildKit } from "../src/kit/build.ts";
import { releaseVersion, verifyKitProjection } from "../src/kit/release.ts";
import {
  computeBoundVerifyKey,
  computeToolchainLockHash,
  MANDATORY_FULL_VERIFY_STEPS,
  runVerify,
} from "../src/kit/verify.ts";
import { getHeadCommit, getHeadTree, gitOrThrow } from "../src/shared/git.ts";
import { sha256Bytes } from "../src/shared/hash.ts";

const rootDir = path.resolve(import.meta.dir, "..");
const dnCliPath = path.resolve(rootDir, "src/dn/cli.ts");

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

async function plantAttestation(
  srcRepo: string,
  opts: {
    version?: string | undefined;
    guardBase?: string | undefined;
    buildHash?: string | undefined;
  } = {},
) {
  const version = opts.version ?? "1.4.1";
  const commit = getHeadCommit(srcRepo);
  const tree = getHeadTree(srcRepo);
  const tc = computeToolchainLockHash(srcRepo);
  const buildHash =
    opts.buildHash ??
    (
      await buildKit(srcRepo, {
        version,
        dirty: false,
        sourceCommit: commit,
        sourceTree: tree,
      })
    ).buildHash;
  const key = computeBoundVerifyKey({
    sourceCommit: commit,
    tree,
    version,
    toolchainLockHash: tc,
    modeSuffix: opts.guardBase ? `full:${opts.guardBase}` : "full",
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
      buildHash,
      ok: true,
      cached: false,
      cleanWorkingTree: true,
      guardBase: opts.guardBase,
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
}

describe("Round-2 reliability, security, and supplement P1 regressions", () => {
  test("#10 & #16a: test-guard catches Python paren assert, TS generic matcher, removed await, and resolves subdir allowFile from repo root", () => {
    // 1. Python `assert (order.tax * 2) == 4` -> `== 6`
    const pyBefore = `def test_tax():\n    assert (order.tax * 2) == 4\n`;
    const pyAfter = `def test_tax():\n    assert (order.tax * 2) == 6\n`;
    const pyRes = evaluateTestGuard(
      [
        {
          file: "src/tax.py",
          status: "M",
          before: "tax = 2",
          after: "tax = 3",
          diffSha256: "a".repeat(64),
        },
        {
          file: "tests/test_tax.py",
          status: "M",
          before: pyBefore,
          after: pyAfter,
          diffSha256: "b".repeat(64),
        },
      ],
      new Map(),
    );
    expect(pyRes.violations.map((v) => v.rule)).toContain(
      "source-and-assertion",
    );

    // 2. TypeScript generic matcher `.toEqual<number>(2)` -> `3` and arrow generic
    const tsGenBefore = `test("g", () => {\n  expect(x).toEqual<number>(2);\n  expect(fn).toEqual<(a: number) => void>(cb1);\n});\n`;
    const tsGenAfter = `test("g", () => {\n  expect(x).toEqual<number>(3);\n  expect(fn).toEqual<(a: number) => void>(cb1);\n});\n`;
    const tsGenRes = evaluateTestGuard(
      [
        {
          file: "src/g.ts",
          status: "M",
          before: "export const x = 2;",
          after: "export const x = 3;",
          diffSha256: "a".repeat(64),
        },
        {
          file: "tests/g.test.ts",
          status: "M",
          before: tsGenBefore,
          after: tsGenAfter,
          diffSha256: "b".repeat(64),
        },
      ],
      new Map(),
    );
    expect(tsGenRes.violations.map((v) => v.rule)).toContain(
      "source-and-assertion",
    );

    // 3. Removing `await` before `expect(taxPromise).resolves.toBe(2)`
    const awaitBefore = `test("a", async () => {\n  await expect(taxPromise).resolves.toBe(2);\n});\n`;
    const awaitAfter = `test("a", async () => {\n  expect(taxPromise).resolves.toBe(2);\n});\n`;
    const awaitRes = evaluateTestGuard(
      [
        {
          file: "src/a.ts",
          status: "M",
          before: "a",
          after: "b",
          diffSha256: "a".repeat(64),
        },
        {
          file: "tests/a.test.ts",
          status: "M",
          before: awaitBefore,
          after: awaitAfter,
          diffSha256: "b".repeat(64),
        },
      ],
      new Map(),
    );
    expect(awaitRes.violations.map((v) => v.rule)).toContain(
      "source-and-assertion",
    );

    // 4. #16a: allowFile & reviewRef resolve relative to Git root even from src/ subdir
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-allow-sub-"));
    try {
      const repo = path.join(tmp, "repo");
      initTempGitRepo(repo);
      mkdirSync(path.join(repo, "src"), { recursive: true });
      mkdirSync(path.join(repo, "tests"), { recursive: true });
      const before = "expect(1).toBe(1);\nexpect(2).toBe(2);\n";
      const after = "expect(1).toBe(1);\n";
      writeFileSync(path.join(repo, "tests/x.test.ts"), before);
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "init"], { cwd: repo });

      const revDoc = "approved reduction\n";
      writeFileSync(path.join(repo, "rev.md"), revDoc);
      writeFileSync(
        path.join(repo, "allow.json"),
        JSON.stringify({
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
              reviewRef: { path: "rev.md", sha256: sha256Bytes(revDoc) },
            },
          ],
        }),
      );
      writeFileSync(path.join(repo, "tests/x.test.ts"), after);
      gitOrThrow(["add", "tests/x.test.ts", "allow.json", "rev.md"], {
        cwd: repo,
      });

      const fromSub = runGitTestGuard({
        cwd: path.join(repo, "src"),
        mode: "staged",
        allowFile: "allow.json",
      });
      expect(fromSub.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("#05, #06, #07, #11, #16b & Supplement P1-2: staged/base config integrity, handoff disqualification, per-reviewer PENDING, amend & explicit --base HEAD", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r2-gates-"));
    try {
      const repo = path.join(tmp, "repo");
      const stateDir = path.join(tmp, "state");
      initTempGitRepo(repo);

      // #05: staged config has fullCmd=false; editing worktree to fullCmd=true MUST NOT allow gateCommit!
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          quickCmd: ["true"],
          fullCmd: ["false"],
          targetBranches: ["main"],
        }),
      );
      writeFileSync(path.join(repo, "app.txt"), "v1\n");
      gitOrThrow(["add", "."], { cwd: repo });
      // Modify ONLY worktree config without staging
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          quickCmd: ["true"],
          fullCmd: ["true"],
          targetBranches: ["main"],
        }),
      );
      const gcBlocked = gateCommit({ cwd: repo });
      expect(gcBlocked.ok).toBe(false);
      expect(gcBlocked.checkKind).toBe("fullCmd");

      // Commit clean base with fullCmd=true and annotated tag v1.0.0 (#16b)
      gitOrThrow(["add", ".devnorm/config.json"], { cwd: repo });
      gitOrThrow(["commit", "-m", "base"], { cwd: repo });
      gitOrThrow(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], { cwd: repo });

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

      // Supplement P1-2: explicit `--base HEAD` MUST NOT satisfy `--base main`!
      const selfBaseRev = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "rev-headbase",
        baseSha: "HEAD",
        stateDir,
      });
      expect(selfBaseRev.ok).toBe(true);
      signReview({
        cwd: repo,
        reviewId: (selfBaseRev as { reviewId: string }).reviewId,
        reviewerSession: "rev-headbase",
        verdict: "PASS",
        stateDir,
      });
      const wrongBaseInt = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: true,
        stateDir,
      });
      expect(wrongBaseInt.ok).toBe(false);
      expect(
        wrongBaseInt.fail.some((f) => f.includes("review-base-mismatch")),
      ).toBe(true);

      // #16b: annotated tag v1.0.0 as base matches identically between openReview and gateIntegrate!
      const tagRev = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "rev-tag",
        baseSha: "v1.0.0",
        stateDir,
      });
      expect(tagRev.ok).toBe(true);
      signReview({
        cwd: repo,
        reviewId: (tagRev as { reviewId: string }).reviewId,
        reviewerSession: "rev-tag",
        verdict: "PASS",
        stateDir,
      });
      expect(
        gateIntegrate({
          cwd: repo,
          base: "v1.0.0",
          requireReview: true,
          stateDir,
        }).ok,
      ).toBe(true);

      // #06: Reviewer A signs PENDING -> Reviewer B's PASS cannot silently hide Reviewer A's unresolved PENDING!
      const pendRev = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "rev-pend",
        baseSha: "main",
        stateDir,
      });
      signReview({
        cwd: repo,
        reviewId: (pendRev as { reviewId: string }).reviewId,
        reviewerSession: "rev-pend",
        verdict: "PENDING",
        gaps: ["missing load test"],
        stateDir,
      });
      const blockedByPend = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: true,
        stateDir,
      });
      expect(blockedByPend.ok).toBe(false);
      expect(
        blockedByPend.fail.some((f) =>
          f.includes("review-pending-for-candidate"),
        ),
      ).toBe(true);

      // #07: Disqualified reviewer (`handoff_required`) CANNOT re-open or re-sign same candidate,
      // AND their prior PENDING does not deadlock a fresh reviewer!
      handoffReview({
        cwd: repo,
        reviewId: (pendRev as { reviewId: string }).reviewId,
        reason: "reviewer edited candidate",
        stateDir,
      });
      const reopenBlocked = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "rev-pend",
        baseSha: "main",
        stateDir,
      });
      expect(reopenBlocked.ok).toBe(false);
      expect(reopenBlocked.error).toBe("reviewer-disqualified-for-candidate");
      // Fresh rev-tag PASS now succeeds (no deadlock!)
      expect(
        gateIntegrate({
          cwd: repo,
          base: "main",
          requireReview: true,
          stateDir,
        }).ok,
      ).toBe(true);

      // Supplement P1-2: `git commit --amend` changes HEAD SHA (same tree) -> invalidates prior review!
      gitOrThrow(["commit", "--amend", "-m", "feat amended message"], {
        cwd: repo,
      });
      const amendInt = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: true,
        stateDir,
      });
      expect(amendInt.ok).toBe(false);
      expect(
        amendInt.fail.some((f) => f.includes("review-head-mismatch")),
      ).toBe(true);

      // #06: Signed FAIL blocks BOTH default gateIntegrate (without --require-review) AND gatePush --pre-push!
      const pinAmended = pinCandidate({
        cwd: repo,
        authorSession: "author",
        stateDir,
      });
      const failRev = openReview({
        cwd: repo,
        candidateId: (pinAmended as { candidateId: string }).candidateId,
        reviewerSession: "rev-fail",
        baseSha: "main",
        stateDir,
      });
      signReview({
        cwd: repo,
        reviewId: (failRev as { reviewId: string }).reviewId,
        reviewerSession: "rev-fail",
        verdict: "FAIL",
        stateDir,
      });
      const defaultIntBlocked = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: false,
        stateDir,
      });
      expect(defaultIntBlocked.ok).toBe(false);
      expect(
        defaultIntBlocked.fail.some((f) =>
          f.includes("candidate-has-failed-review"),
        ),
      ).toBe(true);

      const featSha = getHeadCommit(repo);
      const mainSha = gitOrThrow(["rev-parse", "main"], { cwd: repo }).trim();
      const prePushFailBlocked = gatePush({
        cwd: repo,
        prePush: true,
        prePushStdin: `refs/heads/feat ${featSha} refs/heads/main ${mainSha}\n`,
        stateDir,
      });
      expect(prePushFailBlocked.ok).toBe(false);
      expect(
        prePushFailBlocked.fail?.some((f) =>
          f.includes("candidate-has-failed-review"),
        ),
      ).toBe(true);

      // #11: Shallow clone missing non-zero remoteSha fails closed in pre-push
      const shallowBlocked = gatePush({
        cwd: repo,
        prePush: true,
        prePushStdin: `refs/heads/feat ${featSha} refs/heads/main ${"a".repeat(40)}\n`,
        stateDir,
      });
      expect(shallowBlocked.ok).toBe(false);
      expect(
        shallowBlocked.fail?.some((f) =>
          f.includes("missing-remote-base-object"),
        ),
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("#02, #03, #12, #13, #18 & Supplement P1-1: release same-repo rejection, preflight, version parity, extra preview file guard, and verify-kit symlink/gitlink detection", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r2-rel-"));
    try {
      const srcRepo = path.join(tmp, "source");
      const kitRepo = path.join(tmp, "kit");
      copyMinimalSourceRepo(srcRepo);
      gitOrThrow(["add", "."], { cwd: srcRepo });
      gitOrThrow(["commit", "-m", "v1"], { cwd: srcRepo });
      await plantAttestation(srcRepo, { version: "1.4.1" });

      // #02: passing sourceDir or ./kit subdir as kitDir MUST fail closed with zero mutations!
      const trackedBefore = gitOrThrow(["ls-files"], { cwd: srcRepo });
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: path.join(srcRepo, "kit"),
          version: "1.4.1",
          localOnly: true,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("same Git repository");
      expect(gitOrThrow(["ls-files"], { cwd: srcRepo })).toBe(trackedBefore);

      // #12: --dry-run catches missing kitRemote (`origin` when only `samuelj1519` exists) before touching source
      initTempGitRepo(kitRepo);
      gitOrThrow(
        ["remote", "add", "samuelj1519", "https://example.invalid/kit.git"],
        {
          cwd: kitRepo,
        },
      );
      gitOrThrow(
        ["remote", "add", "origin", "https://example.invalid/src.git"],
        {
          cwd: srcRepo,
        },
      );
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "1.4.1",
          dryRun: true,
          allowLocalVerify: true,
        }),
      ).rejects.toThrow("Kit remote 'origin' preflight failed");

      // #13: bundled bin/dn reports exact release version (1.4.1), not hardcoded 1.4.0!
      const relOk = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "1.4.1",
        localOnly: true,
        allowLocalVerify: true,
      });
      expect(relOk.ok).toBe(true);
      const dnVer = spawnSync(
        path.join(kitRepo, "skills/devnorm/bin/dn"),
        ["--version"],
        { encoding: "utf8" },
      );
      expect(dnVer.status).toBe(0);
      expect(JSON.parse(dnVer.stdout.trim()).version).toBe("1.4.1");

      // Supplement P1-1: verifyKitProjection passes cleanly on untouched v1.4.1, then rejects symlink & gitlink!
      const vkClean = await verifyKitProjection({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        tag: "v1.4.1",
      });
      expect(vkClean.ok).toBe(true);
      expect(vkClean.expectedKitTree).toBe(vkClean.actualKitTree);

      // Replace skills/devnorm/SKILL.md mode from 100644 -> 120000 (symlink) preserving same blob bytes!
      const kitHead = getHeadCommit(kitRepo);
      const skillBlob = gitOrThrow(
        ["rev-parse", `${kitHead}:skills/devnorm/SKILL.md`],
        { cwd: kitRepo },
      ).trim();
      gitOrThrow(
        [
          "update-index",
          "--cacheinfo",
          `120000,${skillBlob},skills/devnorm/SKILL.md`,
        ],
        { cwd: kitRepo },
      );
      const symTree = gitOrThrow(["write-tree"], { cwd: kitRepo }).trim();
      const symCommit = gitOrThrow(
        ["commit-tree", symTree, "-p", kitHead, "-m", "symlink tamper"],
        { cwd: kitRepo },
      ).trim();
      gitOrThrow(["tag", "-f", "-a", "v1.4.1", symCommit, "-m", "tampered"], {
        cwd: kitRepo,
      });
      const vkSym = await verifyKitProjection({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        tag: "v1.4.1",
      });
      expect(vkSym.ok).toBe(false);
      expect(vkSym.mismatches.some((m) => m.includes("unsupported-mode"))).toBe(
        true,
      );

      // Restore clean index, inject a 160000 gitlink submodule entry -> rejected!
      gitOrThrow(["read-tree", kitHead], { cwd: kitRepo });
      gitOrThrow(
        [
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${kitHead},evil-submod`,
        ],
        { cwd: kitRepo },
      );
      const gitlinkTree = gitOrThrow(["write-tree"], { cwd: kitRepo }).trim();
      const gitlinkCommit = gitOrThrow(
        ["commit-tree", gitlinkTree, "-p", kitHead, "-m", "gitlink tamper"],
        { cwd: kitRepo },
      ).trim();
      gitOrThrow(
        ["tag", "-f", "-a", "v1.4.1", gitlinkCommit, "-m", "tampered"],
        {
          cwd: kitRepo,
        },
      );
      const vkSub = await verifyKitProjection({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        tag: "v1.4.1",
      });
      expect(vkSub.ok).toBe(false);
      expect(
        vkSub.mismatches.some((m) => m.includes("unexpected-entry-type")),
      ).toBe(true);

      // #18: preview outDir containing user's extra `my-notes.txt` MUST NOT be wiped!
      const previewDir = path.join(tmp, "preview");
      await buildKit(rootDir, {
        version: "1.4.1",
        dirty: true,
        sourceCommit: "a".repeat(40),
        sourceTree: "b".repeat(40),
        outDir: previewDir,
      });
      writeFileSync(path.join(previewDir, "my-notes.txt"), "precious");
      await expect(
        buildKit(rootDir, {
          version: "1.4.1",
          dirty: true,
          sourceCommit: "a".repeat(40),
          sourceTree: "b".repeat(40),
          outDir: previewDir,
        }),
      ).rejects.toThrow("untracked extra file");
      expect(readFileSync(path.join(previewDir, "my-notes.txt"), "utf8")).toBe(
        "precious",
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("#08, #14, #15, #17: feature-branch init targets main, CJK route diff, non-exec hook detection, verdict alignment, and budget grant conflict", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r2-misc-"));
    try {
      const repo = path.join(tmp, "repo");
      const stateDir = path.join(tmp, "state");
      initTempGitRepo(repo);
      writeFileSync(path.join(repo, "a.txt"), "v1\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "init"], { cwd: repo });

      // #08: dn init on feature branch still defaults targetBranches to ["main"] and pins absolute DN_BIN first!
      gitOrThrow(["checkout", "-b", "feature/x"], { cwd: repo });
      const initRes = initProjectHarness({
        cwd: repo,
        quickCmd: "true",
        fullCmd: "true",
        dnBin: dnCliPath,
        installHooks: true,
        force: true,
      });
      expect(initRes.ok).toBe(true);
      const writtenCfg = JSON.parse(
        readFileSync(path.join(repo, ".devnorm/config.json"), "utf8"),
      ) as { targetBranches?: string[] };
      expect(writtenCfg.targetBranches).toEqual(["main"]);
      const hookText = readFileSync(
        path.join(repo, ".git/hooks/pre-commit"),
        "utf8",
      );
      expect(hookText.indexOf(dnCliPath)).toBeLessThan(
        hookText.indexOf("command -v dn"),
      );

      // #15: report check honors executable hooks even if config has hooksInstalled=false,
      // rejects non-executable hooks (chmod -x), and sets deliveryVerdict=fail on stale HEAD!
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          quickCmd: ["true"],
          fullCmd: ["true"],
          targetBranches: ["main"],
          hooksInstalled: false,
        }),
      );
      const head = getHeadCommit(repo);
      const okWithExecHooks = checkDeliveryReport({
        cwd: repo,
        rawJson: JSON.stringify({
          headSha: head,
          verified: [{ check: "full", exit: 0 }],
          gaps: [],
          unrun: [],
        }),
      });
      expect(okWithExecHooks.ok).toBe(true);
      expect(okWithExecHooks.deliveryVerdict).toBe("pass");

      // Stale HEAD must report ok=false AND deliveryVerdict=fail (never pass!)
      const staleHead = checkDeliveryReport({
        cwd: repo,
        rawJson: JSON.stringify({
          headSha: "deadbee",
          verified: [{ check: "full", exit: 0 }],
          gaps: [],
          unrun: [],
        }),
      });
      expect(staleHead.ok).toBe(false);
      expect(staleHead.deliveryVerdict).toBe("fail");

      // Removing +x from pre-commit -> audit reports non-executable and report check rejects silent pass!
      chmodSync(path.join(repo, ".git/hooks/pre-commit"), 0o644);
      const audNonExec = auditProject({ cwd: repo });
      expect(audNonExec.ok).toBe(true);
      if (audNonExec.ok) {
        expect(audNonExec.report.hooks.preCommit).toBe("non-executable");
      }
      const repNonExec = checkDeliveryReport({
        cwd: repo,
        rawJson: JSON.stringify({
          headSha: head,
          verified: [{ check: "full", exit: 0 }],
          gaps: [],
          unrun: [],
        }),
      });
      expect(repNonExec.ok).toBe(false);
      expect(repNonExec.deliveryVerdict).toBe("fail");

      // #14: CJK path `spec/规则.lean` escalates --direct --diff-base HEAD even with core.quotepath=true!
      gitOrThrow(["config", "core.quotepath", "true"], { cwd: repo });
      mkdirSync(path.join(repo, "spec"), { recursive: true });
      writeFileSync(path.join(repo, "spec/规则.lean"), "-- rule\n");
      gitOrThrow(["add", "spec/规则.lean"], { cwd: repo });
      const cjkRoute = evaluateRouteStrict({
        cwd: repo,
        task: "update rule",
        direct: true,
        diffBase: "HEAD",
      });
      expect(cjkRoute.ok).toBe(true);
      if (cjkRoute.ok) {
        expect(cjkRoute.class).toBe("formal");
        expect(cjkRoute.prior_review).toBe(true);
      }

      // #17: budget grant rejects empty cause, detects mismatched duplicate eventId, and handoff shows pendingOnceGrants!
      initBudget({
        cwd: repo,
        taskId: "t-r2",
        cap: 3,
        authorized: false,
        stateDir,
      });
      expect(
        grantBudgetAuthority({
          cwd: repo,
          taskId: "t-r2",
          eventId: "g-empty",
          scope: "once",
          cause: "   ",
          stateDir,
        }).error,
      ).toBe("empty-cause-forbidden");

      const gA = grantBudgetAuthority({
        cwd: repo,
        taskId: "t-r2",
        eventId: "g-1",
        scope: "once",
        cause: "A",
        stateDir,
      });
      expect(gA.ok).toBe(true);

      const gConflict = grantBudgetAuthority({
        cwd: repo,
        taskId: "t-r2",
        eventId: "g-1",
        scope: "once",
        cause: "B",
        stateDir,
      });
      expect(gConflict.ok).toBe(false);
      expect(gConflict.error).toBe("grant-event-id-conflict");

      const ho = createHandoff({ cwd: repo, taskId: "t-r2", stateDir });
      expect(ho.ok).toBe(true);
      if (ho.ok) {
        expect(ho.snapshot.stateStore.budgets[0]?.pendingOnceGrants).toBe(1);
        expect(ho.markdown).toContain("pendingOnceGrants=1");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("#04: runVerify resolves moving --guard-base branch names to commit SHA so cache never aliases moved targets", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-r2-vbase-"));
    try {
      const repo = path.join(tmp, "repo");
      copyMinimalSourceRepo(repo);
      mkdirSync(path.join(repo, "tests"), { recursive: true });
      writeFileSync(
        path.join(repo, "tests/smoke.test.ts"),
        'import { expect, test } from "bun:test";\n\ntest("ok", () => {\n  expect(1).toBe(1);\n});\n',
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "base"], { cwd: repo });
      gitOrThrow(["branch", "verification-target"], { cwd: repo });

      const v1 = await runVerify(repo, {
        guardBase: "verification-target",
        noCache: true,
      });
      expect(v1.ok).toBe(true);
      expect(v1.guardBase).toMatch(/^[0-9a-f]{40}$/);

      // Move verification-target forward with a new test file while HEAD stays unchanged!
      const candHead = getHeadCommit(repo);
      gitOrThrow(["checkout", "verification-target"], { cwd: repo });
      writeFileSync(
        path.join(repo, "tests/new-on-target.test.ts"),
        'import { expect, test } from "bun:test";\ntest("t", () => { expect(2).toBe(2); });\n',
      );
      gitOrThrow(["add", "tests/new-on-target.test.ts"], { cwd: repo });
      gitOrThrow(["commit", "-m", "target adds test"], { cwd: repo });
      gitOrThrow(["checkout", "main"], { cwd: repo });
      expect(getHeadCommit(repo)).toBe(candHead);

      // With cache ENABLED, moving verification-target MUST NOT hit stale cache -> detects delete-or-rename!
      const v2 = await runVerify(repo, {
        guardBase: "verification-target",
        noCache: false,
      });
      expect(v2.cached).toBe(false);
      expect(v2.ok).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
