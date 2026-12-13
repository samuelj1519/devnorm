import { estimateTokens } from "../src/kit/cards.ts";
import { approvedCards } from "./kit-contract.ts";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildKit } from "../src/kit/build.ts";
import {
  extractChangelogSection,
  formatKitCommitMessage,
  releaseVersion,
  verifyKitProjection,
} from "../src/kit/release.ts";
import {
  computeBoundVerifyKey,
  computeToolchainLockHash,
  MANDATORY_FULL_VERIFY_STEPS,
} from "../src/kit/verify.ts";
import {
  getHeadCommit,
  getHeadTree,
  gitOrThrow,
  resolveGitRepoRoot,
} from "../src/shared/git.ts";

const rootDir = path.resolve(import.meta.dir, "..");

describe("Sub-second in-memory build, licenses, and two-repo release / verify-kit", () => {
  test("buildKit is deterministic, sub-second, ultra-lean, and license-compliant", async () => {
    const b1 = await buildKit(rootDir, {
      version: "5.0.0",
      dirty: false,
      sourceCommit: "a".repeat(40),
      sourceTree: "b".repeat(40),
    });
    const b2 = await buildKit(rootDir, {
      version: "5.0.0",
      dirty: false,
      sourceCommit: "a".repeat(40),
      sourceTree: "b".repeat(40),
    });

    expect(b1.buildHash).toBe(b2.buildHash);
    expect(b1.buildHash).not.toContain("-dirty");
    expect(b1.elapsedMs).toBeLessThan(1000);

    const cards = approvedCards.map(
      (id) => "skills/devnorm/cards/" + id + ".md",
    );
    const tokens = (name: string) =>
      estimateTokens(new TextDecoder().decode(b1.files.get(name)!.bytes));
    const router = "skills/devnorm/SKILL.md";
    const explicit = ["adopt", "health", "recall"].map(
      (id) => "skills/devnorm-" + id + "/SKILL.md",
    );
    const reachable = [router, ...cards, ...explicit];
    expect(
      [...b1.files.keys()]
        .filter(
          (k) =>
            k.startsWith("skills/") &&
            k.endsWith(".md") &&
            !k.endsWith("/THIRD_PARTY_NOTICES.md"),
        )
        .sort(),
    ).toEqual([...reachable].sort());
    expect(b1.stats.routerTokens).toBe(tokens(router));
    expect(b1.stats.cardCount).toBe(approvedCards.length);
    expect(b1.stats.maxCardTokens).toBe(Math.max(...cards.map(tokens)));
    expect(b1.stats.agentReachableTokens).toBe(
      reachable.reduce((n, file) => n + tokens(file), 0),
    );

    // Zero raw upstream or provenance.json shipped
    for (const rel of b1.files.keys()) {
      expect(rel).not.toContain("references/upstream/");
      expect(rel).not.toEndWith("provenance.json");
    }

    // Verbatim MIT + Apache-2.0 + impeccable NOTICE present in root and each standalone skill unit
    const dec = new TextDecoder();
    for (const noticePath of [
      "THIRD_PARTY_NOTICES.md",
      "skills/devnorm/THIRD_PARTY_NOTICES.md",
      "skills/devnorm-recall/THIRD_PARTY_NOTICES.md",
    ]) {
      const f = b1.files.get(noticePath);
      expect(f).toBeDefined();
      const text = dec.decode(f!.bytes);
      expect(text).toContain("Apache License");
      expect(text).toContain("ehmo/platform-design-skills");
      expect(text).toContain("Permission is hereby granted, free of charge");
    }
    expect(b1.files.get("skills/devnorm-sources/SKILL.md")).toBeUndefined();
    expect(
      b1.files.get("skills/devnorm-sources/THIRD_PARTY_NOTICES.md"),
    ).toBeUndefined();

    // Standard open-source repository files projected into Kit root (0 prompt tokens)
    const rootLicense = b1.files.get("LICENSE");
    expect(rootLicense).toBeDefined();
    expect(dec.decode(rootLicense!.bytes)).toContain("MIT License");
    for (const ossFile of [
      "SECURITY.md",
      "CONTRIBUTING.md",
      "CHANGELOG.md",
      ".gitattributes",
    ]) {
      expect(b1.files.get(ossFile)).toBeDefined();
    }
  });

  test("bundled skills/devnorm/bin/dn executes cleanly standalone", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-dnbin-"));
    try {
      await buildKit(rootDir, { version: "5.0.0", dirty: true, outDir: tmp });
      const dnBin = path.join(tmp, "skills/devnorm/bin/dn");
      const r = spawnSync(
        dnBin,
        ["route", "--task", "update checkout flow", "--core-product"],
        {
          cwd: tmp,
          encoding: "utf8",
        },
      );
      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout.trim()) as {
        ok: boolean;
        class: string;
        prior_review: boolean;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.class).toBe("formal");
      expect(parsed.prior_review).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("two-repo release, partial failure resume, OtherWriter conflict, and <1s verify-kit", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-rel-"));
    const srcRepo = path.join(tmp, "source");
    const kitRepo = path.join(tmp, "kit");
    const srcBare = path.join(tmp, "source-remote.git");
    const kitBare = path.join(tmp, "kit-remote.git");

    try {
      gitOrThrow(["init", "--bare", "-b", "main", srcBare]);
      gitOrThrow(["init", "--bare", "-b", "main", kitBare]);

      // Build a minimal clean source clone containing only files needed by buildKit
      gitOrThrow(["init", "-b", "main", srcRepo]);
      gitOrThrow(["config", "user.email", "rel@test.local"], { cwd: srcRepo });
      gitOrThrow(["config", "user.name", "Releaser"], { cwd: srcRepo });
      gitOrThrow(["remote", "add", "origin", srcBare], { cwd: srcRepo });

      // Copy minimal build inputs from current repo into srcRepo
      const { cpSync } = await import("node:fs");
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
      // Clone node_modules via APFS zero-copy (fallback symlink) so Bun.build resolves cleanly
      const { symlinkSync } = await import("node:fs");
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
      gitOrThrow(["commit", "-m", "chore: initial source"], { cwd: srcRepo });
      gitOrThrow(["push", "-u", "origin", "main"], { cwd: srcRepo });

      // Init kitRepo with an initial Kit base commit (includes Kit identity markers)
      gitOrThrow(["init", "-b", "main", kitRepo]);
      gitOrThrow(["config", "user.email", "rel@test.local"], { cwd: kitRepo });
      gitOrThrow(["config", "user.name", "Releaser"], { cwd: kitRepo });
      gitOrThrow(["remote", "add", "origin", kitBare], { cwd: kitRepo });
      writeFileSync(path.join(kitRepo, "README.md"), "base\n");
      writeFileSync(path.join(kitRepo, "release.json"), "{}\n");
      mkdirSync(path.join(kitRepo, "skills/devnorm"), { recursive: true });
      writeFileSync(path.join(kitRepo, "skills/devnorm/SKILL.md"), "# base\n");
      gitOrThrow(["add", "."], { cwd: kitRepo });
      gitOrThrow(["commit", "-m", "init kit"], { cwd: kitRepo });
      gitOrThrow(["push", "-u", "origin", "main"], { cwd: kitRepo });

      // Plant valid bound verify attestations for srcRepo HEAD across tested release versions
      const commit = getHeadCommit(srcRepo);
      const tree = getHeadTree(srcRepo);
      const tcHash = computeToolchainLockHash(srcRepo);
      mkdirSync(path.join(srcRepo, ".cache/verify"), { recursive: true });
      for (const ver of ["5.0.0", "5.0.1", "5.0.2"]) {
        const builtForVer = await buildKit(srcRepo, {
          version: ver,
          dirty: false,
          sourceCommit: commit,
          sourceTree: tree,
        });
        const key = computeBoundVerifyKey({
          sourceCommit: commit,
          tree,
          version: ver,
          toolchainLockHash: tcHash,
          modeSuffix: "full",
        });
        writeFileSync(
          path.join(srcRepo, ".cache/verify", `${key}.json`),
          JSON.stringify({
            schemaVersion: 2,
            key,
            sourceCommit: commit,
            version: ver,
            tree,
            toolchainLockHash: tcHash,
            buildHash: builtForVer.buildHash,
            ok: true,
            cached: false,
            cleanWorkingTree: true,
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

      // 1. Without --allow-local-verify outside CI, release MUST fail closed (C-Clean-Gates)
      const prevCi = process.env.CI;
      delete process.env.CI;
      await expect(
        releaseVersion({
          sourceDir: srcRepo,
          kitDir: kitRepo,
          version: "5.0.0",
          dryRun: true,
        }),
      ).rejects.toThrow("--allow-local-verify");
      if (prevCi !== undefined) process.env.CI = prevCi;

      // 1b. Source unreachable -> returns stage=source, outcome=unknown, kit is NEVER touched
      gitOrThrow(
        ["remote", "set-url", "origin", "file:///nonexistent/src-down.git"],
        { cwd: srcRepo },
      );
      const srcDown = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "5.0.0",
        allowLocalVerify: true,
      });
      expect(srcDown.ok).toBe(false);
      expect(srcDown.stage).toBe("source");
      expect(srcDown.sourceReadback?.outcome).toBe("unknown");
      expect(srcDown.kitReadback).toBeNull();
      gitOrThrow(["remote", "set-url", "origin", srcBare], { cwd: srcRepo });

      // 2. Simulate mid-release partial failure: move kitBare aside inside srcBare's post-receive
      // hook right AFTER source push succeeds, so preflight passes, source confirms, and kit fails!
      const kitBareMoved = `${kitBare}.moved`;
      const srcPostReceive = path.join(srcBare, "hooks", "post-receive");
      writeFileSync(
        srcPostReceive,
        `#!/bin/sh\nmv ${JSON.stringify(kitBare)} ${JSON.stringify(kitBareMoved)}\nrm -f ${JSON.stringify(srcPostReceive)}\n`,
      );
      chmodSync(srcPostReceive, 0o755);
      const partial = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "5.0.0",
        allowLocalVerify: true,
      });
      expect(partial.ok).toBe(false);
      expect(partial.sourceReadback?.outcome).toBe("confirmed");
      expect(partial.kitReadback?.outcome).toBe("unknown");

      // 3. Restore kit remote & re-run SAME release command -> idempotent resume confirms both!
      renameSync(kitBareMoved, kitBare);
      const resumed = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "5.0.0",
        allowLocalVerify: true,
      });
      expect(resumed.ok).toBe(true);
      expect(resumed.sourceReadback?.outcome).toBe("confirmed");
      expect(resumed.kitReadback?.outcome).toBe("confirmed");

      // 3b. Kit commit message follows Conventional Commits + human-readable body + Git trailers
      const kitMsg = gitOrThrow(
        ["log", "-1", "--format=%B", "refs/heads/main"],
        {
          cwd: kitRepo,
        },
      ).trim();
      expect(kitMsg.split("\n")[0]).toBe(
        "chore(release): release devnorm-kit v5.0.0",
      );
      expect(kitMsg).toContain("chore: initial source");
      expect(kitMsg).toContain("Source-Commit: ");
      expect(kitMsg).toContain("Source-Tree: ");
      expect(kitMsg).toContain("Build-Hash: ");
      expect(kitMsg).toContain("Verify-Key: ");

      // 4. Advance source worktree AFTER tagging v5.0.0 -> verify-kit v5.0.0 MUST still match exact tag!
      writeFileSync(
        path.join(srcRepo, "kit/cards/debug.md"),
        "# mutated after v5.0.0\n",
      );
      const vk = await verifyKitProjection({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        tag: "v5.0.0",
      });
      expect(vk.ok).toBe(true);
      expect(vk.mismatches).toEqual([]);
      expect(vk.elapsedMs).toBeLessThan(1500);
      gitOrThrow(["checkout", "--", "kit/cards/debug.md"], { cwd: srcRepo });

      // 5. OtherWriter conflict: advance remote kitBare main independently -> next release detects conflict
      const otherClone = path.join(tmp, "other-writer");
      gitOrThrow(["clone", kitBare, otherClone]);
      gitOrThrow(["config", "user.email", "other@test.local"], {
        cwd: otherClone,
      });
      gitOrThrow(["config", "user.name", "Other"], { cwd: otherClone });
      writeFileSync(path.join(otherClone, "FOREIGN.txt"), "do not overwrite\n");
      gitOrThrow(["add", "."], { cwd: otherClone });
      gitOrThrow(["commit", "-m", "foreign commit"], { cwd: otherClone });
      gitOrThrow(["push", "origin", "main"], { cwd: otherClone });

      const conflictRes = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "5.0.1",
        allowLocalVerify: true,
      });
      expect(conflictRes.ok).toBe(false);
      expect(conflictRes.kitReadback?.outcome).toBe("conflict");

      // 6. Source remote diverged/rejected -> kit is NEVER pushed
      const otherSrc = path.join(tmp, "other-src");
      gitOrThrow(["clone", srcBare, otherSrc]);
      gitOrThrow(["config", "user.email", "other@test.local"], {
        cwd: otherSrc,
      });
      gitOrThrow(["config", "user.name", "Other"], { cwd: otherSrc });
      writeFileSync(path.join(otherSrc, "SRC_FOREIGN.txt"), "foreign\n");
      gitOrThrow(["add", "."], { cwd: otherSrc });
      gitOrThrow(["commit", "-m", "foreign src"], { cwd: otherSrc });
      gitOrThrow(["push", "origin", "main"], { cwd: otherSrc });

      const srcConflict = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "5.0.2",
        allowLocalVerify: true,
      });
      expect(srcConflict.ok).toBe(false);
      expect(srcConflict.stage).toBe("source");
      expect(srcConflict.kitReadback).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("extractChangelogSection and formatKitCommitMessage follow Conventional Commits + Git trailers", () => {
    const sample = [
      "# Changelog",
      "",
      "## 1.2.0 (2026-12-12)",
      "",
      "Summary line.",
      "- Change A",
      "",
      "## [1.1.1] - 2026-12-11",
      "",
      "- Patch B",
      "",
    ].join("\n");

    expect(extractChangelogSection(sample, "1.2.0")).toBe(
      "Summary line.\n- Change A",
    );
    expect(extractChangelogSection(sample, "v1.1.1")).toBe("- Patch B");
    expect(extractChangelogSection(sample, "1.1.0")).toBeNull();

    const msg = formatKitCommitMessage({
      version: "1.2.0",
      summaryBody: "Summary line.\n- Change A",
      sourceCommit: "a".repeat(40),
      sourceTree: "b".repeat(40),
      buildHash: "c".repeat(64),
      verifyKey: "d".repeat(64),
    });
    expect(msg).toBe(
      [
        "chore(release): release devnorm-kit v1.2.0",
        "",
        "Summary line.",
        "- Change A",
        "",
        `Source-Commit: ${"a".repeat(40)}`,
        `Source-Tree: ${"b".repeat(40)}`,
        `Build-Hash: ${"c".repeat(64)}`,
        `Verify-Key: ${"d".repeat(64)}`,
      ].join("\n"),
    );

    const fallbackMsg = formatKitCommitMessage({
      version: "1.2.0",
      summaryBody: "   ",
      sourceCommit: "a".repeat(40),
      sourceTree: "b".repeat(40),
      buildHash: "c".repeat(64),
      verifyKey: "d".repeat(64),
    });
    expect(fallbackMsg).toContain("Compiled projection of DevNorm v1.2.0.");

    // Prerelease non-collision, partial prefix non-collision, empty version, CRLF, and empty sections
    const edgeSample = [
      "# Changelog",
      "",
      "## 1.2.0-rc.10 (2026-12-13)",
      "",
      "- RC 10",
      "",
      "## [1.2.0-rc.1] - 2026-12-12",
      "",
      "- RC 1 bracket",
      "",
      "## 1.2.0-rc.1 (2026-12-12)",
      "",
      "- RC 1 bare",
      "",
      "## 1.2.0 (2026-12-14)",
      "",
      "- Stable release",
      "",
      "## 1.10.0 (2026-12-10)",
      "",
      "- Minor 10",
      "",
      "## 1.1.1 (2026-12-09)",
      "",
      "## 1.0.0 (2026-12-08)",
      "",
      "- Initial",
    ].join("\r\n");

    expect(extractChangelogSection(edgeSample, "1.2.0")).toBe(
      "- Stable release",
    );
    expect(extractChangelogSection(edgeSample, "1.2.0-rc.1")).toBe(
      "- RC 1 bracket",
    );
    expect(extractChangelogSection(edgeSample, "1.2.0-rc.10")).toBe("- RC 10");
    expect(extractChangelogSection(edgeSample, "1.1")).toBeNull();
    expect(extractChangelogSection(edgeSample, "1.1.1")).toBeNull();
    expect(extractChangelogSection(edgeSample, "")).toBeNull();
    expect(extractChangelogSection(edgeSample, "v")).toBeNull();

    const crlfMsg = formatKitCommitMessage({
      version: "1.2.0",
      summaryBody: "Line 1\r\nLine 2\r\n",
      sourceCommit: "a".repeat(40),
      sourceTree: "b".repeat(40),
      buildHash: "c".repeat(64),
      verifyKey: "d".repeat(64),
    });
    expect(crlfMsg).not.toContain("\r\n");
    expect(crlfMsg).toContain("Line 1\nLine 2");
  });

  test("releaseVersion embeds matching CHANGELOG.md section and valid Git trailers end-to-end", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-rel-cl-"));
    const srcRepo = path.join(tmp, "source");
    const kitRepo = path.join(tmp, "kit");
    try {
      gitOrThrow(["init", "-b", "main", srcRepo]);
      gitOrThrow(["config", "user.email", "rel@test.local"], { cwd: srcRepo });
      gitOrThrow(["config", "user.name", "Releaser"], { cwd: srcRepo });
      const { cpSync, symlinkSync } = await import("node:fs");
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
        "CONTRIBUTING.md",
        "src",
      ]) {
        cpSync(path.join(rootDir, rel), path.join(srcRepo, rel), {
          recursive: true,
        });
      }
      writeFileSync(
        path.join(srcRepo, "CHANGELOG.md"),
        [
          "# Changelog",
          "",
          "## 5.1.0-rc.1 (2026-12-11)",
          "",
          "- Prerelease only",
          "",
          "## 5.1.0 (2026-12-12)",
          "",
          "Highlights for v5.1.0:",
          "- Real changelog summary line",
          "",
        ].join("\n"),
      );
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
      gitOrThrow(["commit", "-m", "chore: prepare v5.1.0"], { cwd: srcRepo });

      gitOrThrow(["init", "-b", "main", kitRepo]);
      gitOrThrow(["config", "user.email", "rel@test.local"], { cwd: kitRepo });
      gitOrThrow(["config", "user.name", "Releaser"], { cwd: kitRepo });

      const commit = getHeadCommit(srcRepo);
      const tree = getHeadTree(srcRepo);
      const tcHash = computeToolchainLockHash(srcRepo);
      const built510 = await buildKit(srcRepo, {
        version: "5.1.0",
        dirty: false,
        sourceCommit: commit,
        sourceTree: tree,
      });
      const key = computeBoundVerifyKey({
        sourceCommit: commit,
        tree,
        version: "5.1.0",
        toolchainLockHash: tcHash,
        modeSuffix: "full",
      });
      mkdirSync(path.join(srcRepo, ".cache/verify"), { recursive: true });
      writeFileSync(
        path.join(srcRepo, ".cache/verify", `${key}.json`),
        JSON.stringify({
          schemaVersion: 2,
          key,
          sourceCommit: commit,
          version: "5.1.0",
          tree,
          toolchainLockHash: tcHash,
          buildHash: built510.buildHash,
          ok: true,
          cached: false,
          cleanWorkingTree: true,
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

      const res = await releaseVersion({
        sourceDir: srcRepo,
        kitDir: kitRepo,
        version: "5.1.0",
        localOnly: true,
        allowLocalVerify: true,
      });
      expect(res.ok).toBe(true);

      const kitMsg = gitOrThrow(
        ["log", "-1", "--format=%B", "refs/heads/main"],
        {
          cwd: kitRepo,
        },
      );
      expect(kitMsg.split("\n")[0]).toBe(
        "chore(release): release devnorm-kit v5.1.0",
      );
      expect(kitMsg).toContain("- Real changelog summary line");
      expect(kitMsg).not.toContain("- Prerelease only");

      const trailers = spawnSync("git", ["interpret-trailers", "--parse"], {
        input: kitMsg,
        encoding: "utf8",
      });
      expect(trailers.status).toBe(0);
      expect(trailers.stdout).toContain("Source-Commit: ");
      expect(trailers.stdout).toContain("Source-Tree: ");
      expect(trailers.stdout).toContain("Build-Hash: ");
      expect(trailers.stdout).toContain("Verify-Key: ");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  test("buildKit projects explicit devnorm-adopt skill with notices and standalone bin/dn audit", async () => {
    const built = await buildKit(rootDir, {
      version: "5.2.0",
      dirty: false,
      sourceCommit: "c".repeat(40),
      sourceTree: "d".repeat(40),
    });
    const dec = new TextDecoder();

    expect(built.stats.explicitSkillCount).toBe(3);
    const adoptSkill = built.files.get("skills/devnorm-adopt/SKILL.md");
    expect(adoptSkill).toBeDefined();
    const adoptText = dec.decode(adoptSkill!.bytes);
    expect(adoptText).toContain("name: devnorm-adopt");
    expect(adoptText).toContain("disable-model-invocation: true");
    expect(adoptText).toContain("dn audit");

    const adoptNotice = built.files.get(
      "skills/devnorm-adopt/THIRD_PARTY_NOTICES.md",
    );
    expect(adoptNotice).toBeDefined();
    expect(dec.decode(adoptNotice!.bytes)).toContain("Apache License");

    const kitReadme = dec.decode(built.files.get("README.md")!.bytes);
    expect(kitReadme).toContain("devnorm-adopt");
    expect(kitReadme).toContain("dn audit");

    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-adopt-bin-"));
    let auditTmp: string | null = null;
    try {
      await buildKit(rootDir, { version: "5.2.0", dirty: true, outDir: tmp });
      const dnBin = path.join(tmp, "skills/devnorm/bin/dn");
      let auditTarget = rootDir;
      if (resolveGitRepoRoot(rootDir) === null) {
        auditTmp = mkdtempSync(path.join(tmpdir(), "devnorm-adopt-git-"));
        gitOrThrow(["init", "-b", "main", auditTmp]);
        mkdirSync(path.join(auditTmp, ".github/workflows"), {
          recursive: true,
        });
        writeFileSync(
          path.join(auditTmp, ".github/workflows/verify.yml"),
          "name: Verify\njobs:\n  v:\n    steps:\n      - run: dn guard tests --base HEAD^\n",
        );
        auditTarget = auditTmp;
      }
      const r = spawnSync(dnBin, ["audit", "--cwd", auditTarget], {
        cwd: tmp,
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout.trim()) as {
        ok: boolean;
        repo: { isGit: boolean };
        ci: { hasTestGuard: boolean };
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.repo.isGit).toBe(true);
      expect(parsed.ci.hasTestGuard).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      if (auditTmp) rmSync(auditTmp, { recursive: true, force: true });
    }
  });

  test("buildKit projects explicit devnorm-health skill with notices and standalone bin/dn health run", async () => {
    const built = await buildKit(rootDir, {
      version: "5.3.0",
      dirty: false,
      sourceCommit: "e".repeat(40),
      sourceTree: "f".repeat(40),
    });
    const dec = new TextDecoder();

    expect(built.stats.explicitSkillCount).toBe(3);
    const healthSkill = built.files.get("skills/devnorm-health/SKILL.md");
    expect(healthSkill).toBeDefined();
    const healthText = dec.decode(healthSkill!.bytes);
    expect(healthText).toContain("name: devnorm-health");
    expect(healthText).toContain("disable-model-invocation: true");
    expect(healthText).toContain("dn health");

    const healthNotice = built.files.get(
      "skills/devnorm-health/THIRD_PARTY_NOTICES.md",
    );
    expect(healthNotice).toBeDefined();
    expect(dec.decode(healthNotice!.bytes)).toContain("Apache License");

    const kitReadme = dec.decode(built.files.get("README.md")!.bytes);
    expect(kitReadme).toContain("devnorm-health");
    expect(kitReadme).toContain("dn health");

    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-health-bin-"));
    try {
      await buildKit(rootDir, { version: "5.3.0", dirty: true, outDir: tmp });
      const dnBin = path.join(tmp, "skills/devnorm/bin/dn");
      const r = spawnSync(dnBin, ["health", "run", "--cwd", tmp], {
        cwd: tmp,
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout.trim()) as {
        ok: boolean;
        status: string;
        uncovered: string[];
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.status).toBe("not_run");
      expect(parsed.uncovered.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
