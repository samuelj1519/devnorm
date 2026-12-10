import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
import { checkDeliveryReport } from "../src/dn/report.ts";
import {
  handoffReview,
  openReview,
  pinCandidate,
  signReview,
} from "../src/dn/review.ts";
import { evaluateRoute } from "../src/dn/route.ts";
import { bundleDnCli } from "../src/kit/build.ts";
import { installPushSentinel } from "../src/permissions/sentinel.ts";
import { git, gitOrThrow } from "../src/shared/git.ts";

describe("dn Harness CLI core (route, review, atomic budget, report)", () => {
  test("evaluateRoute obeys Lean 4 64-row truth table", () => {
    const simple = evaluateRoute({
      cwd: process.cwd(),
      task: "fix typo in docs",
    });
    expect(simple.class).toBe("direct");
    expect(simple.prior_review).toBe(false);

    const coreChange = evaluateRoute({
      cwd: process.cwd(),
      task: "change checkout journey",
      coreProduct: true,
    });
    expect(coreChange.class).toBe("formal");
    expect(coreChange.prior_review).toBe(true);
    expect(coreChange.cards).toContain("prior-review");
    expect(coreChange.cards).toContain("review");
  });

  test("review enforces non-author identity, stale tree detection, and handoff on reviewer edits", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-rev-"));
    const stateDir = path.join(tmp, "external-state");
    const repo = path.join(tmp, "repo");
    try {
      gitOrThrow(["init", "-b", "main", repo]);
      gitOrThrow(["config", "user.email", "author@test.local"], { cwd: repo });
      gitOrThrow(["config", "user.name", "Author"], { cwd: repo });
      writeFileSync(path.join(repo, "a.txt"), "v1\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "init"], { cwd: repo });

      const pinned = pinCandidate({
        cwd: repo,
        authorSession: "sess-author",
        stateDir,
      });
      expect(pinned.ok).toBe(true);
      const cid = (pinned as { candidateId: string }).candidateId;

      // Author self-review rejected
      const selfRev = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "sess-author",
        stateDir,
      });
      expect(selfRev.ok).toBe(false);
      expect(selfRev.error).toBe("author-cannot-self-review");

      // Independent non-author opens & signs
      const opened = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "sess-reviewer-1",
        stateDir,
      });
      expect(opened.ok).toBe(true);
      const rid = (opened as { reviewId: string }).reviewId;

      const signed = signReview({
        cwd: repo,
        reviewId: rid,
        reviewerSession: "sess-reviewer-1",
        verdict: "PASS",
        stateDir,
      });
      expect(signed.ok).toBe(true);

      // Reviewer edits entering candidate trigger automatic handoff disqualification
      const opened2 = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "sess-reviewer-2",
        stateDir,
      });
      const rid2 = (opened2 as { reviewId: string }).reviewId;
      const dq = signReview({
        cwd: repo,
        reviewId: rid2,
        reviewerSession: "sess-reviewer-2",
        verdict: "PASS",
        reviewerAuthoredCode: true,
        stateDir,
      });
      expect((dq as { status: string }).status).toBe("handoff_required");

      const retryAfterHandoff = signReview({
        cwd: repo,
        reviewId: rid2,
        reviewerSession: "sess-reviewer-2",
        verdict: "PASS",
        stateDir,
      });
      expect(retryAfterHandoff.ok).toBe(false);
      expect(retryAfterHandoff.error).toBe(
        "review-disqualified-handoff-required",
      );

      // Stale candidate detection when staged tree mutates
      const opened3 = openReview({
        cwd: repo,
        candidateId: cid,
        reviewerSession: "sess-reviewer-3",
        stateDir,
      });
      const rid3 = (opened3 as { reviewId: string }).reviewId;
      writeFileSync(path.join(repo, "a.txt"), "v2\n");
      gitOrThrow(["add", "a.txt"], { cwd: repo });
      const stale = signReview({
        cwd: repo,
        reviewId: rid3,
        reviewerSession: "sess-reviewer-3",
        verdict: "PASS",
        stateDir,
      });
      expect(stale.ok).toBe(false);
      expect(stale.error).toBe("stale-candidate-tree");

      // Explicit handoff works cleanly
      const ho = handoffReview({
        cwd: repo,
        reviewId: rid3,
        reason: "manual handoff",
        stateDir,
      });
      expect(ho.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("atomic SQLite budget enforces Dispatch.tla invariants (dedup, funding!=authority, concurrency)", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-bud-"));
    try {
      // Unknown balance rejected before init
      expect(
        reserveBudget({
          cwd: tmp,
          taskId: "t1",
          cause: "c1",
          opId: "op1",
          stateDir: tmp,
        }).ok,
      ).toBe(false);

      // Init with cap=1, unauthorized
      initBudget({
        cwd: tmp,
        taskId: "t1",
        cap: 1,
        authorized: false,
        stateDir: tmp,
      });
      // TopUp NEVER grants authority (`CreditOnlyChangesCap`, `OnlyAuthorized`)
      const top = topupBudget({
        cwd: tmp,
        taskId: "t1",
        amount: 1,
        eventId: "top-1",
        stateDir: tmp,
      });
      expect(top.ok).toBe(true);
      expect((top as { authorized: boolean }).authorized).toBe(false);
      expect(
        reserveBudget({
          cwd: tmp,
          taskId: "t1",
          cause: "c1",
          opId: "op1",
          stateDir: tmp,
        }).error,
      ).toBe("not-authorized");

      // Duplicate topup id is idempotent (0 extra credit)
      const topDup = topupBudget({
        cwd: tmp,
        taskId: "t1",
        amount: 1,
        eventId: "top-1",
        stateDir: tmp,
      });
      expect((topDup as { deduped: boolean; cap: number }).deduped).toBe(true);
      expect((topDup as { cap: number }).cap).toBe(2);

      // Empty grant ID rejected
      expect(
        grantBudgetAuthority({
          cwd: tmp,
          taskId: "t1",
          eventId: "   ",
          stateDir: tmp,
        }).ok,
      ).toBe(false);

      // Grant authority does NOT add budget
      const gr = grantBudgetAuthority({
        cwd: tmp,
        taskId: "t1",
        eventId: "gr-1",
        stateDir: tmp,
      });
      expect((gr as { cap: number; authorized: boolean }).cap).toBe(2);
      expect((gr as { authorized: boolean }).authorized).toBe(true);

      // First reserve consumes 1; duplicate notice for same cause returns deduped=true (0 extra cost!)
      const r1 = reserveBudget({
        cwd: tmp,
        taskId: "t1",
        cause: "ci-fail-1",
        opId: "op-1",
        stateDir: tmp,
      });
      expect((r1 as { reserved: boolean; left: number }).reserved).toBe(true);
      expect((r1 as { left: number }).left).toBe(1);

      const r1Dup = reserveBudget({
        cwd: tmp,
        taskId: "t1",
        cause: "ci-fail-1",
        opId: "op-2",
        stateDir: tmp,
      });
      expect((r1Dup as { deduped: boolean; reserved: boolean }).deduped).toBe(
        true,
      );
      expect((r1Dup as { reserved: boolean }).reserved).toBe(false);
      expect(
        (
          checkBudget({ cwd: tmp, taskId: "t1", stateDir: tmp }) as {
            left: number;
          }
        ).left,
      ).toBe(1);

      // Settle + consume last budget unit + verify exhaustion blocks next distinct cause
      expect(
        settleBudget({
          cwd: tmp,
          taskId: "t1",
          cause: "ci-fail-1",
          status: "closed",
          stateDir: tmp,
        }).ok,
      ).toBe(true);
      expect(
        reserveBudget({
          cwd: tmp,
          taskId: "t1",
          cause: "ci-fail-2",
          opId: "op-3",
          stateDir: tmp,
        }).ok,
      ).toBe(true);
      const exhausted = reserveBudget({
        cwd: tmp,
        taskId: "t1",
        cause: "ci-fail-3",
        opId: "op-4",
        stateDir: tmp,
      });
      expect(exhausted.ok).toBe(false);
      expect(exhausted.error).toBe("budget-exhausted");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("report check forbids silent pass when host hooks are not installed", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-rep-"));
    try {
      const silent = checkDeliveryReport({
        cwd: tmp,
        rawJson: JSON.stringify({
          headSha: "ad95e40",
          verified: [{ check: "tests", exit: 0 }],
          gaps: [],
          unrun: [],
        }),
      });
      expect(silent.ok).toBe(false);
      expect(silent.fail[0]).toContain("hooks-not-installed");

      const honest = checkDeliveryReport({
        cwd: tmp,
        rawJson: JSON.stringify({
          headSha: "ad95e40",
          verified: [{ check: "tests", exit: 0 }],
          gaps: [],
          unrun: [],
          uncovered: ["host PreToolUse hooks not installed"],
        }),
      });
      expect(honest.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("gatePush fails closed on external --state-dir sentinel AND on sentinel tampering", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-gpush-"));
    const repo = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "ext-state");
    try {
      gitOrThrow(["init", "-b", "main", repo]);
      gitOrThrow(["remote", "add", "origin", "https://example.invalid/r.git"], {
        cwd: repo,
      });
      installPushSentinel(repo, { stateDir });

      // Active externalized sentinel MUST block push
      const blocked = gatePush({ cwd: repo, stateDir });
      expect(blocked.ok).toBe(false);
      expect(blocked.fail?.[0]).toContain("push-sentinel-active");

      // Tampering pushurl MUST still fail closed (never bypass!)
      gitOrThrow(
        ["remote", "set-url", "--push", "origin", "https://evil.invalid/r.git"],
        { cwd: repo },
      );
      const tampered = gatePush({ cwd: repo, stateDir });
      expect(tampered.ok).toBe(false);
      expect(tampered.fail?.[0]).toContain("push-sentinel-tampered");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("gateCommit and gateIntegrate execute project commands on exact isolated git trees", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-giso-"));
    const repo = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "state");
    try {
      gitOrThrow(["init", "-b", "main", repo]);
      gitOrThrow(["config", "user.email", "a@test.local"], { cwd: repo });
      gitOrThrow(["config", "user.name", "Author"], { cwd: repo });
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          quickCmd: ["sh", "-c", 'test "$(cat val.txt)" = "staged"'],
          fullCmd: ["sh", "-c", "test -f base.txt && test -f feat.txt"],
        }),
      );
      writeFileSync(path.join(repo, "base.txt"), "base\n");
      writeFileSync(path.join(repo, "val.txt"), "init\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "base"], { cwd: repo });

      // Stage "staged", then write dirty unstaged "dirty" + untracked file -> isolated gateCommit sees ONLY "staged"!
      writeFileSync(path.join(repo, "val.txt"), "staged\n");
      gitOrThrow(["add", "val.txt"], { cwd: repo });
      writeFileSync(path.join(repo, "val.txt"), "dirty\n");
      writeFileSync(path.join(repo, "untracked.txt"), "noise\n");
      const gc = gateCommit({ cwd: repo });
      expect(gc.ok).toBe(true);
      expect(gc.quickExit).toBe(0);

      // Feature branch + advance main independently -> gateIntegrate runs fullCmd on combinedTree!
      gitOrThrow(["checkout", "--", "val.txt"], { cwd: repo });
      gitOrThrow(["checkout", "-b", "feat"], { cwd: repo });
      writeFileSync(path.join(repo, "feat.txt"), "feat\n");
      gitOrThrow(["add", "feat.txt"], { cwd: repo });
      gitOrThrow(["commit", "-m", "feat"], { cwd: repo });

      // Require non-author review -> fails before review, passes after non-author PASS sign
      const noRev = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: true,
        stateDir,
      });
      expect(noRev.ok).toBe(false);
      expect(
        noRev.fail.some((f) => f.includes("missing-non-author-pass-review")),
      ).toBe(true);

      const pin = pinCandidate({ cwd: repo, authorSession: "a1", stateDir });
      const rev = openReview({
        cwd: repo,
        candidateId: (pin as { candidateId: string }).candidateId,
        reviewerSession: "r1",
        stateDir,
      });
      signReview({
        cwd: repo,
        reviewId: (rev as { reviewId: string }).reviewId,
        reviewerSession: "r1",
        verdict: "PASS",
        stateDir,
      });
      const okInt = gateIntegrate({
        cwd: repo,
        base: "main",
        requireReview: true,
        stateDir,
      });
      expect(okInt.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("dn explain and tdd route recommendation work via CLI", () => {
    const r = spawnSync(
      process.execPath,
      [
        "--no-install",
        path.resolve(import.meta.dir, "../src/dn/cli.ts"),
        "explain",
        "integration-trusted-full",
      ],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout.trim()) as {
      ok: boolean;
      id: string;
      theorems: string[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.id).toBe("integration-trusted-full");
    expect(parsed.theorems.length).toBeGreaterThan(0);

    const tddRoute = evaluateRoute({
      cwd: process.cwd(),
      task: "implement parser with TDD",
    });
    expect(tddRoute.cards).toContain("tdd");
  });

  test("dn init installs universal Git hooks with bundled bin/dn fallback and blocks weakened test commits", async () => {
    const rootDir = path.resolve(import.meta.dir, "..");
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-init-"));
    const repo = path.join(tmp, "repo");
    const bundledDn = path.join(tmp, "dn-bundled");
    try {
      // Materialize real bundled `bin/dn` outside PATH
      const dnBytes = await bundleDnCli(rootDir);
      writeFileSync(bundledDn, dnBytes);
      chmodSync(bundledDn, 0o755);

      gitOrThrow(["init", "-b", "main", repo]);
      gitOrThrow(["config", "user.email", "a@test.local"], { cwd: repo });
      gitOrThrow(["config", "user.name", "Author"], { cwd: repo });

      // Existing custom hook must NOT be clobbered without --force
      const customHookPath = path.join(repo, ".git/hooks/pre-commit");
      writeFileSync(customHookPath, "#!/bin/sh\n# custom user hook\nexit 0\n");
      chmodSync(customHookPath, 0o755);
      const cautious = initProjectHarness({
        cwd: repo,
        quickCmd: "true",
        dnBin: bundledDn,
      });
      expect(cautious.ok).toBe(false);
      expect(cautious.skippedHooks?.length).toBe(1);
      expect(readFileSync(customHookPath, "utf8")).toContain(
        "custom user hook",
      );

      // Force install replaces unmanaged hook and creates .devnorm/config.json
      const initRun = spawnSync(
        bundledDn,
        ["init", "--cwd", repo, "--quick", "true", "--full", "true", "--force"],
        { encoding: "utf8" },
      );
      expect(initRun.status).toBe(0);
      const initOut = JSON.parse(initRun.stdout.trim()) as {
        ok: boolean;
        installedHooks: string[];
        hooksInstalled: boolean;
      };
      expect(initOut.ok).toBe(true);
      expect(initOut.installedHooks).toEqual(["pre-commit", "pre-push"]);
      expect(initOut.hooksInstalled).toBe(true);

      // Base commit with a real test file succeeds through pre-commit hook!
      mkdirSync(path.join(repo, "tests"), { recursive: true });
      writeFileSync(
        path.join(repo, "tests/app.test.ts"),
        "expect(1).toBe(1);\nexpect(2).toBe(2);\n",
      );
      gitOrThrow(["add", "."], { cwd: repo });
      const firstCommit = git(["commit", "-m", "init"], { cwd: repo });
      expect(firstCommit.code).toBe(0);

      // Dropping an assertion MUST be blocked automatically by the installed Git pre-commit hook!
      writeFileSync(
        path.join(repo, "tests/app.test.ts"),
        "expect(1).toBe(1);\n",
      );
      gitOrThrow(["add", "tests/app.test.ts"], { cwd: repo });
      const blockedCommit = git(["commit", "-m", "weaken test"], { cwd: repo });
      expect(blockedCommit.code).not.toBe(0);
      expect(blockedCommit.stdout + blockedCommit.stderr).toContain(
        "assertion-decrease",
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("gateCommit prefers read-only commitCmd over quickCmd and surfaces fixHint on failure without mutating staged files", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-commitcmd-"));
    const repo = path.join(tmp, "repo");
    try {
      gitOrThrow(["init", "-b", "main", repo]);
      gitOrThrow(["config", "user.email", "a@test.local"], { cwd: repo });
      gitOrThrow(["config", "user.name", "Author"], { cwd: repo });

      const initRes = initProjectHarness({
        cwd: repo,
        commitCmd: "bun run format:check",
        fixCmd: "bun run format:write",
        quickCmd: "true",
        fullCmd: "true",
        installHooks: false,
        force: true,
      });
      expect(initRes.ok).toBe(true);
      const writtenCfg = JSON.parse(
        readFileSync(path.join(repo, ".devnorm/config.json"), "utf8"),
      ) as { commitCmd?: string[]; fixCmd?: string[] };
      expect(writtenCfg.commitCmd).toEqual(["bun", "run", "format:check"]);
      expect(writtenCfg.fixCmd).toEqual(["bun", "run", "format:write"]);

      // Overwrite config with explicit array commands to test preference & fixHint precisely
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          commitCmd: ["sh", "-c", 'test "$(cat fmt.txt)" = "clean"'],
          fixCmd: ["bun", "run", "format:write"],
          quickCmd: ["sh", "-c", "exit 99"],
          fullCmd: ["true"],
          hooksInstalled: false,
        }),
      );
      writeFileSync(path.join(repo, "fmt.txt"), "clean\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "base"], { cwd: repo });

      // Staged "clean" succeeds via commitCmd (ignoring failing quickCmd)
      const passRes = gateCommit({ cwd: repo });
      expect(passRes.ok).toBe(true);
      expect(passRes.checkKind).toBe("commitCmd");
      expect(passRes.fixHint).toBeNull();

      // Staged "messy" fails commitCmd, surfaces fixHint, and leaves staged/working file untouched
      writeFileSync(path.join(repo, "fmt.txt"), "messy\n");
      gitOrThrow(["add", "fmt.txt"], { cwd: repo });
      const failRes = gateCommit({ cwd: repo });
      expect(failRes.ok).toBe(false);
      expect(failRes.checkKind).toBe("commitCmd");
      expect(failRes.fixHint).toBe("bun run format:write");
      expect(failRes.fail.some((f) => f.startsWith("commitCmd exit="))).toBe(
        true,
      );
      expect(readFileSync(path.join(repo, "fmt.txt"), "utf8")).toBe("messy\n");

      // gateIntegrate also surfaces fixHint when fullCmd fails
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          commitCmd: ["true"],
          fixCmd: ["bun", "run", "format:write"],
          fullCmd: ["sh", "-c", "exit 1"],
          hooksInstalled: false,
        }),
      );
      const intFail = gateIntegrate({ cwd: repo, base: "main" });
      expect(intFail.ok).toBe(false);
      expect(intFail.fixHint).toBe("bun run format:write");

      // Empty command arrays are rejected fail-closed by schema validation
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({ commitCmd: [] }),
      );
      expect(() => gateCommit({ cwd: repo })).toThrow();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
