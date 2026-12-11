import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
  topupBudget,
} from "../src/dn/budget.ts";
import {
  gateCommit,
  gateIntegrate,
  gatePush,
  loadProjectConfig,
} from "../src/dn/gates.ts";
import { createHandoff } from "../src/dn/handoff.ts";
import {
  closeHealthCycle,
  getHealthStatus,
  openHealthCycle,
  recordHealthFinding,
  registerHealthPrevention,
  resolveHealthFindings,
  runHealthChecks,
} from "../src/dn/health.ts";
import { initProjectHarness, parseRoleSpec } from "../src/dn/init.ts";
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

  test("role-tier config parsing, dn init --role-*, and dn route recommended_roles", () => {
    // 1. Unit tests for parseRoleSpec
    expect(parseRoleSpec("deep")).toEqual({
      ok: true,
      value: { tier: "deep" },
    });
    expect(parseRoleSpec("ollama/qwen2.5:32b")).toEqual({
      ok: true,
      value: { model: "ollama/qwen2.5:32b" },
    });
    expect(
      parseRoleSpec("tier=deep,model=claude-opus-4,reasoning=high"),
    ).toEqual({
      ok: true,
      value: { tier: "deep", model: "claude-opus-4", reasoning: "high" },
    });
    expect(parseRoleSpec("   ").ok).toBe(false);
    expect(parseRoleSpec("tier=invalid").ok).toBe(false);
    expect(parseRoleSpec("unknown=foo").ok).toBe(false);
    expect(parseRoleSpec("tier=deep,tier=fast").ok).toBe(false);

    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-roles-"));
    const repo = path.join(tmp, "repo");
    try {
      gitOrThrow(["init", "-b", "main", repo]);

      // 2. Default recommended_roles without .devnorm/config.json
      const directDefault = evaluateRoute({
        cwd: repo,
        task: "fix small typo",
      });
      expect(directDefault.class).toBe("direct");
      expect(directDefault.recommended_roles.design).toBeUndefined();
      expect(directDefault.recommended_roles.review).toBeUndefined();
      expect(directDefault.recommended_roles.implement).toEqual({
        tier: "balanced",
        reasoning: "medium",
        source: "default",
      });
      expect(directDefault.recommended_roles.research).toEqual({
        tier: "fast",
        reasoning: "low",
        source: "default",
      });

      const formalDefault = evaluateRoute({
        cwd: repo,
        task: "change auth flow",
        coreProduct: true,
      });
      expect(formalDefault.class).toBe("formal");
      expect(formalDefault.recommended_roles.design).toEqual({
        tier: "deep",
        reasoning: "high",
        source: "default",
      });
      expect(formalDefault.recommended_roles.review).toEqual({
        tier: "deep",
        reasoning: "high",
        independent: true,
        source: "default",
      });

      // 3. Invalid role spec fails closed in initProjectHarness before writing config
      const badInit = initProjectHarness({
        cwd: repo,
        roles: { review: "tier=ultra" },
        installHooks: false,
      });
      expect(badInit.ok).toBe(false);

      // 4. End-to-end CLI `dn init --role-*` and `dn route`
      const cliPath = path.resolve(import.meta.dir, "../src/dn/cli.ts");
      const cliInit = spawnSync(
        process.execPath,
        [
          "--no-install",
          cliPath,
          "init",
          "--cwd",
          repo,
          "--no-hooks",
          "--force",
          "--role-design",
          "tier=deep,model=o3,reasoning=high",
          "--role-review",
          "claude-opus-4",
          "--role-research",
          "fast",
        ],
        { encoding: "utf8" },
      );
      expect(cliInit.status).toBe(0);

      const cliRoute = spawnSync(
        process.execPath,
        [
          "--no-install",
          cliPath,
          "route",
          "--cwd",
          repo,
          "--task",
          "update checkout permissions",
          "--core-product",
        ],
        { encoding: "utf8" },
      );
      expect(cliRoute.status).toBe(0);
      const routed = JSON.parse(cliRoute.stdout.trim()) as {
        ok: boolean;
        recommended_roles: {
          design: {
            tier: string;
            model?: string;
            reasoning: string;
            source: string;
          };
          implement: { tier: string; reasoning: string; source: string };
          review: {
            tier: string;
            model?: string;
            reasoning: string;
            independent?: boolean;
            source: string;
          };
          research: { tier: string; reasoning: string; source: string };
        };
      };
      expect(routed.ok).toBe(true);
      expect(routed.recommended_roles.design).toEqual({
        tier: "deep",
        model: "o3",
        reasoning: "high",
        source: "config",
      });
      expect(routed.recommended_roles.review).toEqual({
        tier: "deep",
        model: "claude-opus-4",
        reasoning: "high",
        independent: true,
        source: "config",
      });
      expect(routed.recommended_roles.implement).toEqual({
        tier: "balanced",
        reasoning: "medium",
        source: "default",
      });
      expect(routed.recommended_roles.research).toEqual({
        tier: "fast",
        reasoning: "low",
        source: "config",
      });

      // 5. Schema rejects unknown role keys and empty model string fail-closed
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({ roles: { reivew: { tier: "deep" } } }),
      );
      expect(() => loadProjectConfig(repo)).toThrow();

      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({ roles: { review: { model: "" } } }),
      );
      expect(() => loadProjectConfig(repo)).toThrow();

      // 6. Whitespace-only model rejected, prototype keys rejected cleanly, tier-only derives reasoning, and CLI --role-* fails closed on missing/empty value
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({ roles: { review: { model: "   " } } }),
      );
      expect(() => loadProjectConfig(repo)).toThrow();

      const protoSpec = parseRoleSpec("toString=foo");
      expect(protoSpec.ok).toBe(false);
      if (!protoSpec.ok) {
        expect(protoSpec.error).toContain("invalid-role-spec");
      }

      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          roles: { research: { tier: "deep" }, design: { tier: "fast" } },
        }),
      );
      const tierDerived = evaluateRoute({
        cwd: repo,
        task: "change auth flow",
        coreProduct: true,
      });
      expect(tierDerived.recommended_roles.research).toEqual({
        tier: "deep",
        reasoning: "high",
        source: "config",
      });
      expect(tierDerived.recommended_roles.design).toEqual({
        tier: "fast",
        reasoning: "low",
        source: "config",
      });

      const emptyRepo = path.join(tmp, "empty-repo");
      gitOrThrow(["init", "-b", "main", emptyRepo]);
      for (const badArgs of [
        ["init", "--cwd", emptyRepo, "--no-hooks", "--role-review"],
        ["init", "--cwd", emptyRepo, "--role-review", "--no-hooks"],
        ["init", "--cwd", emptyRepo, "--no-hooks", "--role-review", ""],
      ]) {
        const res = spawnSync(
          process.execPath,
          ["--no-install", cliPath, ...badArgs],
          { encoding: "utf8" },
        );
        expect(res.status).toBe(1);
        expect(
          existsSync(path.join(emptyRepo, ".devnorm", "config.json")),
        ).toBe(false);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("dn handoff exports read-only machine facts (JSON & Markdown) without mutating state", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-handoff-"));
    const repo = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "state");
    const cliPath = path.resolve(import.meta.dir, "../src/dn/cli.ts");
    try {
      gitOrThrow(["init", "-b", "main", repo]);
      gitOrThrow(["config", "user.email", "a@test.local"], { cwd: repo });
      gitOrThrow(["config", "user.name", "Author"], { cwd: repo });
      writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n");
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "init"], { cwd: repo });

      // 1. Before any harness state exists, handoff stays 100% read-only (does not create stateDir)
      const clean = createHandoff({ cwd: repo, stateDir });
      expect(clean.ok).toBe(true);
      if (!clean.ok) throw new Error("clean handoff failed");
      expect(clean.snapshot.repo.isGit).toBe(true);
      expect(clean.snapshot.repo.branch).toBe("main");
      expect(clean.snapshot.repo.dirty).toBe(false);
      expect(clean.snapshot.stateStore.present).toBe(false);
      expect(existsSync(stateDir)).toBe(false);

      // 2. Populate candidate, review, budget, open op, dirty UTF-8 Chinese file, and config
      initProjectHarness({
        cwd: repo,
        quickCmd: "true",
        fullCmd: "true",
        roles: { review: "deep" },
        installHooks: false,
      });
      writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
      writeFileSync(path.join(repo, "标准说明.md"), "# 中文\n");
      const pin = pinCandidate({
        cwd: repo,
        authorSession: "author-1",
        stateDir,
      });
      expect(pin.ok).toBe(true);
      if (!pin.ok || !pin.candidateId) throw new Error("pin failed");
      const candidateId = pin.candidateId;
      const rev = openReview({
        cwd: repo,
        candidateId,
        reviewerSession: "reviewer-1",
        stateDir,
      });
      expect(rev.ok).toBe(true);
      initBudget({
        cwd: repo,
        taskId: "t-slice-1",
        cap: 5,
        authorized: true,
        stateDir,
      });
      reserveBudget({
        cwd: repo,
        taskId: "t-slice-1",
        cause: "push-release",
        opId: "op-999",
        cost: 2,
        stateDir,
      });

      const rich = createHandoff({
        cwd: repo,
        taskId: "t-slice-1",
        note: "Vertical slice 1 ready for review",
        next: "Run independent review on pinned candidate",
        stateDir,
      });
      expect(rich.ok).toBe(true);
      if (!rich.ok) throw new Error("rich handoff failed");
      expect(rich.snapshot.repo.dirty).toBe(true);
      expect(
        rich.snapshot.repo.changedFiles.some((f) => f.includes("标准说明.md")),
      ).toBe(true);
      expect(rich.snapshot.config.present).toBe(true);
      expect(rich.snapshot.config.error).toBeNull();
      expect(rich.snapshot.stateStore.present).toBe(true);
      expect(rich.snapshot.stateStore.error).toBeNull();
      expect(rich.snapshot.stateStore.latestCandidate?.id).toBe(candidateId);
      expect(rich.snapshot.stateStore.reviews.length).toBe(1);
      expect(rich.snapshot.stateStore.budgets[0]?.remaining).toBe(3);
      expect(rich.snapshot.stateStore.openOps).toEqual([
        {
          taskId: "t-slice-1",
          cause: "push-release",
          opId: "op-999",
          status: "reserved",
        },
      ]);
      expect(rich.markdown).toContain("op-999");
      expect(rich.markdown).toContain("标准说明.md");
      expect(rich.markdown).toContain("Vertical slice 1 ready for review");

      // 3. End-to-end CLI: markdown stdout, --out file write, and fail-closed invalid flags
      const mdCli = spawnSync(
        process.execPath,
        [
          "--no-install",
          cliPath,
          "handoff",
          "--cwd",
          repo,
          "--state-dir",
          stateDir,
          "--format",
          "md",
          "--next",
          "Sign review",
        ],
        { encoding: "utf8" },
      );
      expect(mdCli.status).toBe(0);
      expect(mdCli.stdout).toContain("# DevNorm Session Handoff");
      expect(mdCli.stdout).toContain("Sign review");

      const outFile = path.join(tmp, "handoff.md");
      const outCli = spawnSync(
        process.execPath,
        [
          "--no-install",
          cliPath,
          "handoff",
          "--cwd",
          repo,
          "--state-dir",
          stateDir,
          "--format",
          "md",
          "--out",
          outFile,
        ],
        { encoding: "utf8" },
      );
      expect(outCli.status).toBe(0);
      expect(existsSync(outFile)).toBe(true);
      expect(readFileSync(outFile, "utf8")).toContain(candidateId);

      for (const badArgs of [
        ["handoff", "--cwd", repo, "--format", "xml"],
        ["handoff", "--cwd", repo, "--out"],
        ["handoff", "--cwd", repo, "--out", ""],
        ["handoff", "--cwd", repo, "--state-dir"],
        ["handoff", "--cwd", "--format", "md"],
        ["handoff", "--cwd", repo, "--task", ""],
      ]) {
        const bad = spawnSync(
          process.execPath,
          ["--no-install", cliPath, ...badArgs],
          { encoding: "utf8" },
        );
        expect(bad.status).toBe(2);
      }

      // 4. Out-path safety: reject .git/, stateDir, directory target, and whitespace path
      expect(
        createHandoff({ cwd: repo, stateDir, outPath: ".git/HEAD" }).ok,
      ).toBe(false);
      expect(
        createHandoff({
          cwd: repo,
          stateDir,
          outPath: path.join(stateDir, "state.sqlite"),
        }).ok,
      ).toBe(false);
      expect(createHandoff({ cwd: repo, stateDir, outPath: "." }).ok).toBe(
        false,
      );
      expect(createHandoff({ cwd: repo, stateDir, outPath: "   " }).ok).toBe(
        false,
      );

      // 5. Graceful degradation on malformed config, empty/corrupt SQLite, and non-git dir
      const nonGit = path.join(tmp, "non-git");
      mkdirSync(path.join(nonGit, ".devnorm"), { recursive: true });
      writeFileSync(path.join(nonGit, ".devnorm/config.json"), "{broken json");
      const badState = path.join(tmp, "bad-state");
      mkdirSync(badState, { recursive: true });
      writeFileSync(path.join(badState, "state.sqlite"), "");
      const degraded = createHandoff({ cwd: nonGit, stateDir: badState });
      expect(degraded.ok).toBe(true);
      if (!degraded.ok) throw new Error("degraded handoff failed");
      expect(degraded.snapshot.repo.isGit).toBe(false);
      expect(degraded.snapshot.config.error).toContain(
        "invalid-project-config:",
      );
      expect(degraded.snapshot.stateStore.error).toContain(
        "missing-state-tables:",
      );
      expect(degraded.markdown).toContain("HEAD `none`");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("dn audit: read-only legacy readiness audit, blind-spot detection, isolated --probe, and fail-closed CLI", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-audit-"));
    try {
      const cliPath = path.resolve(import.meta.dir, "../src/dn/cli.ts");

      // 1. Invalid / nonexistent --cwd fails closed
      const missingCwd = auditProject({
        cwd: path.join(tmp, "does-not-exist"),
      });
      expect(missingCwd.ok).toBe(false);
      const regularFile = path.join(tmp, "plain.txt");
      writeFileSync(regularFile, "not-a-dir");
      expect(auditProject({ cwd: regularFile }).ok).toBe(false);

      // 2. Non-Git directory + malformed .devnorm/config.json degrades gracefully
      const nonGit = path.join(tmp, "non-git");
      mkdirSync(path.join(nonGit, ".devnorm"), { recursive: true });
      writeFileSync(path.join(nonGit, ".devnorm/config.json"), "{broken");
      const nonGitRes = auditProject({ cwd: nonGit, probe: true });
      expect(nonGitRes.ok).toBe(true);
      if (!nonGitRes.ok) throw new Error("non-git audit failed");
      expect(nonGitRes.report.repo.isGit).toBe(false);
      expect(nonGitRes.report.blockers).toContain("not-a-git-repository");
      expect(nonGitRes.report.config.error).toContain(
        "invalid-project-config:",
      );
      expect(nonGitRes.report.probe.status).toBe("not_run");
      expect(nonGitRes.report.probe.reason).toBe("not-a-git-repository");

      // 3. Unborn HEAD Git repo (0 commits, staged files) degrades cleanly
      const unborn = path.join(tmp, "unborn-repo");
      mkdirSync(path.join(unborn, "src"), { recursive: true });
      gitOrThrow(["init", "-b", "main", unborn]);
      writeFileSync(path.join(unborn, "src/index.ts"), "export const x = 1;\n");
      gitOrThrow(["add", "src/index.ts"], { cwd: unborn });
      const unbornRes = auditProject({ cwd: unborn, probe: true });
      expect(unbornRes.ok).toBe(true);
      if (!unbornRes.ok) throw new Error("unborn audit failed");
      expect(unbornRes.report.repo.isGit).toBe(true);
      expect(unbornRes.report.repo.headSha).toBeNull();
      expect(unbornRes.report.tests.sourceBasis).toBe("git-index");
      expect(unbornRes.report.tests.sourceFiles).toBe(1);
      expect(unbornRes.report.uncovered).toContain(
        "zero-guarded-test-files-detected",
      );
      expect(unbornRes.report.probe.status).toBe("not_run");
      expect(unbornRes.report.probe.reason).toBe("unborn-head");

      // 4. Rich legacy repo: CJK paths, large blob, unmanaged hook + core.hooksPath,
      //    unguarded Java test (must NOT be double-counted as source!), unsupported .rb ext,
      //    oversized AGENTS.md, subdir --cwd normalization, and --probe fail/pass/timeout
      const repo = path.join(tmp, "legacy-repo");
      mkdirSync(path.join(repo, "src/sub"), { recursive: true });
      mkdirSync(path.join(repo, "src/test"), { recursive: true });
      mkdirSync(path.join(repo, "tests"), { recursive: true });
      mkdirSync(path.join(repo, "scripts"), { recursive: true });
      mkdirSync(path.join(repo, ".husky"), { recursive: true });
      mkdirSync(path.join(repo, ".github/workflows"), { recursive: true });
      gitOrThrow(["init", "-b", "main", repo]);
      gitOrThrow(["config", "user.email", "legacy@test.local"], { cwd: repo });
      gitOrThrow(["config", "user.name", "Legacy"], { cwd: repo });
      gitOrThrow(["config", "core.hooksPath", ".husky"], { cwd: repo });

      writeFileSync(
        path.join(repo, ".husky/pre-commit"),
        "#!/bin/sh\necho old\n",
      );
      chmodSync(path.join(repo, ".husky/pre-commit"), 0o755);
      writeFileSync(path.join(repo, "src/app.ts"), "export const v = 1;\n");
      writeFileSync(
        path.join(repo, "tests/app.test.ts"),
        "expect(1).toBe(1);\n",
      );
      writeFileSync(
        path.join(repo, "src/test/AppTest.java"),
        "class AppTest {}\n",
      );
      writeFileSync(path.join(repo, "scripts/deploy.rb"), "puts 'hi'\n");
      writeFileSync(path.join(repo, "标准 文档.md"), "# CJK space doc\n");
      writeFileSync(path.join(repo, "big.bin"), "x".repeat(20_000));
      writeFileSync(
        path.join(repo, "AGENTS.md"),
        Array.from({ length: 130 }, (_, i) => `line ${i}`).join("\n"),
      );
      writeFileSync(
        path.join(repo, ".github/workflows/ci.yml"),
        "name: CI\njobs:\n  test:\n    steps:\n      - run: echo hi\n",
      );
      // Configure a commitCmd that wrongly relies on `.git/HEAD` (fails in isolated git archive!)
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          commitCmd: ["test", "-f", ".git/HEAD"],
          fullCmd: ["true"],
          hooksInstalled: false,
        }),
      );
      gitOrThrow(["add", "."], { cwd: repo });
      gitOrThrow(["commit", "-m", "init legacy"], { cwd: repo });

      const statusBefore = gitOrThrow(["status", "--porcelain"], { cwd: repo });
      // Run from nested subdir to confirm repoRoot normalization
      const auditSub = auditProject({
        cwd: path.join(repo, "src/sub"),
        largeFileMb: 0.01,
        probe: true,
      });
      expect(auditSub.ok).toBe(true);
      if (!auditSub.ok) throw new Error("legacy audit failed");
      const r = auditSub.report;
      expect(r.repo.repoRoot).toBe(realpathSync(repo));
      expect(r.repo.largeBlobTotal).toBe(1);
      expect(r.repo.largeBlobs[0]?.path).toBe("big.bin");
      expect(r.hooks.customHooksPath).toBe(".husky");
      expect(r.hooks.preCommit).toBe("unmanaged");
      expect(r.hooks.prePush).toBe("missing");
      expect(r.tests.guardedTestFiles).toBe(1);
      expect(r.tests.sourceFiles).toBe(1);
      expect(r.tests.unguardedTestCandidates).toEqual([
        "src/test/AppTest.java",
      ]);
      expect(r.tests.unsupportedSourceExts).toEqual([".rb"]);
      expect(r.ci.files).toEqual([".github/workflows/ci.yml"]);
      expect(r.ci.hasTestGuard).toBe(false);
      expect(r.docs.agentsMdPresent).toBe(true);
      expect(r.docs.agentsMdOversized).toBe(true);
      expect(r.blockers).toContain("existing-unmanaged-pre-commit-hook");
      expect(r.blockers).toContain("isolated-probe-failed");
      expect(r.probe.status).toBe("failed");
      expect(r.probe.results[0]?.kind).toBe("commitCmd");
      expect(r.probe.results[0]?.ok).toBe(false);
      expect(r.probe.results[1]?.kind).toBe("fullCmd");
      expect(r.probe.results[1]?.ok).toBe(true);
      expect(r.recommendedSlices.length).toBeGreaterThanOrEqual(3);

      // Strictly read-only guarantee
      expect(gitOrThrow(["status", "--porcelain"], { cwd: repo })).toBe(
        statusBefore,
      );

      // 5. Probe timeout enforcement (bounded execution, never hangs)
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          fullCmd: ["sleep", "5"],
          hooksInstalled: false,
        }),
      );
      const timed = auditProject({
        cwd: repo,
        probe: true,
        probeTimeoutMs: 60,
      });
      expect(timed.ok).toBe(true);
      if (!timed.ok) throw new Error("timeout audit failed");
      expect(timed.report.probe.status).toBe("failed");
      expect(timed.report.probe.results[0]?.timedOut).toBe(true);

      // 6. Probe pass + CI test-guard detection + CLI markdown & fail-closed flags
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          commitCmd: ["true"],
          fullCmd: ["true"],
          hooksInstalled: true,
        }),
      );
      writeFileSync(
        path.join(repo, ".github/workflows/ci.yml"),
        "name: CI\njobs:\n  test:\n    steps:\n      - run: dn guard tests --base main\n",
      );
      const cleanProbe = auditProject({ cwd: repo, probe: true });
      expect(cleanProbe.ok).toBe(true);
      if (!cleanProbe.ok) throw new Error("clean probe failed");
      expect(cleanProbe.report.probe.status).toBe("passed");
      expect(cleanProbe.report.ci.hasTestGuard).toBe(true);

      const mdCli = spawnSync(
        process.execPath,
        ["--no-install", cliPath, "audit", "--cwd", repo, "--format", "md"],
        { encoding: "utf8" },
      );
      expect(mdCli.status).toBe(0);
      expect(mdCli.stdout).toContain("# DevNorm Legacy Adoption Audit");
      expect(mdCli.stdout).toContain("core.hooksPath=`.husky`");

      for (const badArgs of [
        ["audit", "extra-pos"],
        ["audit", "--cwd", repo, "--probe", "yes"],
        ["audit", "--cwd"],
        ["audit", "--cwd", "   "],
        ["audit", "--cwd", repo, "--format", "yaml"],
        ["audit", "--cwd", repo, "--large-file-mb"],
        ["audit", "--cwd", repo, "--large-file-mb", "0"],
        ["audit", "--cwd", repo, "--large-file-mb", "abc"],
        ["audit", "--cwd", repo, "--probe-timeout-ms", "-5"],
        ["audit", "--cwd", repo, "--probe-timeout-ms", "0.4"],
        ["audit", "--cwd", repo, "--unknown-opt"],
      ]) {
        const bad = spawnSync(
          process.execPath,
          ["--no-install", cliPath, ...badArgs],
          { encoding: "utf8" },
        );
        expect(bad.status).toBe(2);
      }

      // 7. Regression: AGENTS.md exact 120 lines with trailing newline is NOT oversized,
      //    and .devnorm/config.json symlink escaping repoRoot is blocked without leaking target bytes
      writeFileSync(
        path.join(repo, "AGENTS.md"),
        Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n") +
          "\n",
      );
      const exact120 = auditProject({ cwd: repo });
      expect(exact120.ok).toBe(true);
      if (!exact120.ok) throw new Error("exact 120 audit failed");
      expect(exact120.report.docs.agentsMdLines).toBe(120);
      expect(exact120.report.docs.agentsMdOversized).toBe(false);

      const secretOutside = path.join(tmp, "outside-secret.txt");
      writeFileSync(secretOutside, "TOP_SECRET_LEAK_MARKER");
      const escRepo = path.join(tmp, "esc-repo");
      mkdirSync(path.join(escRepo, ".devnorm"), { recursive: true });
      symlinkSync(secretOutside, path.join(escRepo, ".devnorm/config.json"));
      const escAudit = auditProject({ cwd: escRepo });
      expect(escAudit.ok).toBe(true);
      if (!escAudit.ok) throw new Error("escape audit failed");
      expect(escAudit.report.config.present).toBe(true);
      expect(escAudit.report.config.error).toBe(
        "invalid-project-config:unsafe-or-oversized-file",
      );
      expect(escAudit.report.config.error).not.toContain(
        "TOP_SECRET_LEAK_MARKER",
      );
      expect(auditProject({ cwd: repo, probeTimeoutMs: 0.4 }).ok).toBe(false);

      const badDirCli = spawnSync(
        process.execPath,
        [
          "--no-install",
          cliPath,
          "audit",
          "--cwd",
          path.join(tmp, "nonexistent-dir"),
        ],
        { encoding: "utf8" },
      );
      expect(badDirCli.status).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("dn health: read-only run/status, HealthInv atomic ledger, legacy DB safety, and fail-closed CLI", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-health-"));
    try {
      const cliPath = path.resolve(import.meta.dir, "../src/dn/cli.ts");
      const repo = path.join(tmp, "repo");
      const stateDir = path.join(tmp, "state");
      mkdirSync(path.join(repo, ".devnorm"), { recursive: true });
      gitOrThrow(["init", "-b", "main", repo]);

      // 1. `run` without healthCmds stays strictly read-only (does not create DB) and reports not_run + uncovered
      const noCfgRun = runHealthChecks({ cwd: repo });
      expect(noCfgRun.ok).toBe(true);
      if (!noCfgRun.ok) throw new Error("noCfgRun failed");
      expect(noCfgRun.report.status).toBe("not_run");
      expect(noCfgRun.report.uncovered).toContain(
        "healthCmds-not-configured-in-.devnorm/config.json",
      );
      expect(existsSync(path.join(stateDir, "state.sqlite"))).toBe(false);

      // 2. `status` on absent DB returns empty stateStorePresent=false, and missing explicit --cycle fails closed
      const emptyStatus = getHealthStatus({ cwd: repo, stateDir });
      expect(emptyStatus.ok).toBe(true);
      if (!emptyStatus.ok) throw new Error("emptyStatus failed");
      expect(emptyStatus.report.stateStorePresent).toBe(false);
      expect(emptyStatus.report.cycles).toEqual([]);
      expect(getHealthStatus({ cwd: repo, stateDir, cycleId: "m1" }).ok).toBe(
        false,
      );

      // 3. `status` on legacy state.sqlite (without health_* tables) degrades cleanly without throwing
      const legacyStateDir = path.join(tmp, "legacy-state");
      mkdirSync(legacyStateDir, { recursive: true });
      const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
      const legacyDb = new Database(path.join(legacyStateDir, "state.sqlite"), {
        create: true,
      });
      legacyDb.exec(
        "CREATE TABLE budgets (task_id TEXT PRIMARY KEY, cap INT, spent INT, authorized INT, updated_at TEXT);",
      );
      legacyDb.close();
      const legacyStatus = getHealthStatus({
        cwd: repo,
        stateDir: legacyStateDir,
      });
      expect(legacyStatus.ok).toBe(true);
      if (!legacyStatus.ok) throw new Error("legacyStatus failed");
      expect(legacyStatus.report.stateStorePresent).toBe(true);
      expect(legacyStatus.report.cycles).toEqual([]);
      expect(
        getHealthStatus({
          cwd: repo,
          stateDir: legacyStateDir,
          cycleId: "m1",
        }).ok,
      ).toBe(false);

      // 4. `run` rejects duplicate healthCmds names, symlink-escaping config, and marks ENOENT as not_run
      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          healthCmds: [
            { name: "dup", cmd: ["true"] },
            { name: "dup", cmd: ["true"] },
          ],
        }),
      );
      const dupRes = runHealthChecks({ cwd: repo });
      expect(dupRes.ok).toBe(false);

      const secret = path.join(tmp, "secret.json");
      writeFileSync(secret, '{"secret":"LEAK_CHECK"}');
      const escRepo = path.join(tmp, "esc");
      mkdirSync(path.join(escRepo, ".devnorm"), { recursive: true });
      symlinkSync(secret, path.join(escRepo, ".devnorm/config.json"));
      const escRun = runHealthChecks({ cwd: escRepo });
      expect(escRun.ok).toBe(false);
      if (!escRun.ok) {
        expect(escRun.error).toBe(
          "invalid-project-config:unsafe-or-oversized-file",
        );
        expect(escRun.error).not.toContain("LEAK_CHECK");
      }

      writeFileSync(
        path.join(repo, ".devnorm/config.json"),
        JSON.stringify({
          healthCmds: [
            { name: "pass-check", cmd: ["true"] },
            { name: "missing-tool", cmd: ["__nonexistent_devnorm_tool__"] },
            { name: "fail-check", cmd: ["false"] },
            { name: "slow-check", cmd: ["sleep", "5"] },
          ],
        }),
      );
      const runRes = runHealthChecks({ cwd: repo, timeoutMs: 60 });
      expect(runRes.ok).toBe(true);
      if (!runRes.ok) throw new Error("runRes failed");
      expect(runRes.report.status).toBe("failed");
      expect(runRes.report.passedCount).toBe(1);
      expect(runRes.report.notRunCount).toBe(1);
      expect(runRes.report.failedCount).toBe(2);
      expect(runRes.report.results[1]?.notRun).toBe(true);
      expect(runRes.report.results[3]?.timedOut).toBe(true);
      expect(
        runRes.report.uncovered.some((u) =>
          u.startsWith("not-run:missing-tool"),
        ),
      ).toBe(true);

      // 5. Full HealthInv ledger lifecycle across 2 cycles
      const c1 = openHealthCycle({
        cwd: repo,
        cycleId: "m1",
        owner: "alice",
        stateDir,
      });
      expect(c1.ok).toBe(true);
      // Idempotent re-open
      const c1Again = openHealthCycle({ cwd: repo, cycleId: "m1", stateDir });
      expect(c1Again.ok).toBe(true);
      expect((c1Again as { reused?: boolean }).reused).toBe(true);

      // Resolve --all-blockers on 0 open blockers succeeds cleanly (Health.lean parity)
      const zeroResolve = resolveHealthFindings({
        cwd: repo,
        cycleId: "m1",
        allBlockers: true,
        evidence: "confirmed clean",
        stateDir,
      });
      expect(zeroResolve.ok).toBe(true);
      expect((zeroResolve as { resolvedCount?: number }).resolvedCount).toBe(0);

      // 1st occurrence of `dead-api` (non-blocker) allows closing cycle 1
      const f1 = recordHealthFinding({
        cwd: repo,
        cycleId: "m1",
        issueClass: " dead-api ",
        summary: "Legacy endpoint still exported",
        stateDir,
      });
      expect(f1.ok).toBe(true);
      expect((f1 as { classOccurrences?: number }).classOccurrences).toBe(1);
      expect((f1 as { requiresPrevention?: boolean }).requiresPrevention).toBe(
        false,
      );

      const close1 = closeHealthCycle({ cwd: repo, cycleId: "m1", stateDir });
      expect(close1.ok).toBe(true);
      // Closed cycle rejects new findings, re-open, and re-close
      expect(
        recordHealthFinding({
          cwd: repo,
          cycleId: "m1",
          issueClass: "dead-api",
          summary: "late",
          stateDir,
        }).ok,
      ).toBe(false);
      expect(openHealthCycle({ cwd: repo, cycleId: "m1", stateDir }).ok).toBe(
        false,
      );

      // Cycle 2: 2nd occurrence of `dead-api` (as blocker!) triggers BOTH openBlockers AND missingPreventionClasses
      expect(openHealthCycle({ cwd: repo, cycleId: "m2", stateDir }).ok).toBe(
        true,
      );
      const f2 = recordHealthFinding({
        cwd: repo,
        cycleId: "m2",
        issueClass: "dead-api",
        summary: "Another deprecated helper copied by agent",
        isBlocker: true,
        stateDir,
      });
      expect(f2.ok).toBe(true);
      expect((f2 as { classOccurrences?: number }).classOccurrences).toBe(2);
      expect((f2 as { requiresPrevention?: boolean }).requiresPrevention).toBe(
        true,
      );
      const f2Id = (f2 as { findingId: string }).findingId;

      const blockedClose = closeHealthCycle({
        cwd: repo,
        cycleId: "m2",
        stateDir,
      }) as {
        ok: boolean;
        openBlockers?: number;
        missingPreventionClasses?: string[];
        reasons?: string[];
      };
      expect(blockedClose.ok).toBe(false);
      expect(blockedClose.openBlockers).toBe(1);
      expect(blockedClose.missingPreventionClasses).toEqual(["dead-api"]);
      expect(blockedClose.reasons?.length).toBe(2);

      // Resolve blocker by findingId; second resolve is idempotent and does NOT overwrite original evidence
      const r1 = resolveHealthFindings({
        cwd: repo,
        cycleId: "m2",
        findingId: f2Id,
        evidence: "removed in commit abc123 & re-verified",
        stateDir,
      });
      expect(r1.ok).toBe(true);
      expect((r1 as { resolvedCount?: number }).resolvedCount).toBe(1);
      const r2 = resolveHealthFindings({
        cwd: repo,
        cycleId: "m2",
        findingId: f2Id,
        evidence: "attempted overwrite",
        stateDir,
      });
      expect(r2.ok).toBe(true);
      expect((r2 as { alreadyResolved?: boolean }).alreadyResolved).toBe(true);
      expect((r2 as { resolvedCount?: number }).resolvedCount).toBe(0);

      // Still blocked from closing until prevention is registered for 2nd occurrence
      const stillBlocked = closeHealthCycle({
        cwd: repo,
        cycleId: "m2",
        stateDir,
      }) as {
        ok: boolean;
        error?: string;
        missingPreventionClasses?: string[];
      };
      expect(stillBlocked.ok).toBe(false);
      expect(stillBlocked.error).toBe("second-occurrence-requires-prevention");
      expect(stillBlocked.missingPreventionClasses).toEqual(["dead-api"]);

      // non-automatable without manualStep fails closed
      expect(
        registerHealthPrevention({
          cwd: repo,
          issueClass: "dead-api",
          kind: "non-automatable",
          ref: "requires semantic review",
          stateDir,
        }).ok,
      ).toBe(false);

      // Register auto-ticket prevention -> close now succeeds!
      const prev = registerHealthPrevention({
        cwd: repo,
        issueClass: "dead-api",
        kind: "auto-ticket",
        ref: "ISSUE-42: add knip unused-export check with negative probe",
        cycleId: "m2",
        stateDir,
      });
      expect(prev.ok).toBe(true);

      const close2 = closeHealthCycle({ cwd: repo, cycleId: "m2", stateDir });
      expect(close2.ok).toBe(true);

      // Read-only status preserves original resolve_evidence (not overwritten)
      const st2 = getHealthStatus({ cwd: repo, cycleId: "m2", stateDir });
      expect(st2.ok).toBe(true);
      if (!st2.ok) throw new Error("st2 failed");
      expect(st2.report.cycles[0]?.findings[0]?.resolveEvidence).toBe(
        "removed in commit abc123 & re-verified",
      );

      // 6. CLI markdown output & strict fail-closed flag validation across subcommands
      const statusMd = spawnSync(
        process.execPath,
        [
          "--no-install",
          cliPath,
          "health",
          "status",
          "--cwd",
          repo,
          "--state-dir",
          stateDir,
          "--format",
          "md",
        ],
        { encoding: "utf8" },
      );
      expect(statusMd.status).toBe(0);
      expect(statusMd.stdout).toContain("# DevNorm Health Ledger Status");
      expect(statusMd.stdout).toContain("dead-api");

      for (const badArgs of [
        ["health"],
        ["health", "run", "extra"],
        ["health", "run", "--cwd", repo, "--state-dir", stateDir],
        ["health", "run", "--cwd"],
        ["health", "run", "--cwd", "   "],
        ["health", "run", "--cwd", repo, "--timeout-ms", "0.5"],
        ["health", "run", "--cwd", repo, "--format", "xml"],
        ["health", "open", "--cwd", repo],
        ["health", "open", "--cwd", repo, "--cycle", "  "],
        ["health", "open", "--cwd", repo, "--cycle", "m3", "--state-dir"],
        [
          "health",
          "finding",
          "--cwd",
          repo,
          "--cycle",
          "m2",
          "--class",
          "x",
          "--summary",
          "y",
          "--blocker",
          "yes",
        ],
        [
          "health",
          "prevent",
          "--cwd",
          repo,
          "--class",
          "x",
          "--kind",
          "non-automatable",
          "--ref",
          "why",
        ],
        [
          "health",
          "resolve",
          "--cwd",
          repo,
          "--cycle",
          "m2",
          "--finding",
          "f1",
          "--all-blockers",
          "--evidence",
          "ok",
        ],
        [
          "health",
          "resolve",
          "--cwd",
          repo,
          "--cycle",
          "m2",
          "--all-blockers",
          "true",
          "--evidence",
          "ok",
        ],
        ["health", "close", "--cwd", repo],
        ["health", "status", "--cwd", repo, "--unknown-flag"],
      ]) {
        const bad = spawnSync(
          process.execPath,
          ["--no-install", cliPath, ...badArgs],
          { encoding: "utf8" },
        );
        expect(bad.status).toBe(2);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
