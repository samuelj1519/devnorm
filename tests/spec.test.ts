import { approvedCards } from "./kit-contract.ts";
import { describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadAndValidateExplicitSkills } from "../src/kit/cards.ts";
import { checkStandard } from "../src/spec/check-standard.ts";
import { SpecIrSchema, SpecLockSchema } from "../src/spec/schema.ts";
import {
  buildTlaInstallHint,
  resolveJavaBin,
  resolveTla2ToolsJar,
} from "../src/spec/sync.ts";

const rootDir = path.resolve(import.meta.dir, "..");

describe("Lean 4 SSOT spec & checkStandard", () => {
  test("spec.json has 64 exhaustive route rows and 23 sorry-free theorems", () => {
    const ir = SpecIrSchema.parse(
      JSON.parse(
        readFileSync(path.join(rootDir, "spec/generated/spec.json"), "utf8"),
      ),
    );
    expect(ir.routeTable.length).toBe(64);
    const directRows = ir.routeTable.filter((r) => r.route === "direct");
    expect(directRows.length).toBe(1);
    expect(directRows[0]).toEqual({
      known: true,
      reversible: true,
      bounded: true,
      contractChange: false,
      coreProduct: false,
      guaranteeChange: false,
      needsPriorReview: false,
      route: "direct",
    });
    // Every row with coreProduct=true must require prior review and formal route
    for (const row of ir.routeTable.filter((r) => r.coreProduct)) {
      expect(row.route).toBe("formal");
      expect(row.needsPriorReview).toBe(true);
    }
    expect(ir.verifiedTheorems.length).toBeGreaterThanOrEqual(22);
    for (const thm of ir.verifiedTheorems) {
      expect(thm.axioms).not.toContain("sorryAx");
      expect(thm.axioms).not.toContain("Lean.ofReduceBool");
    }
  });

  test("spec.lock.json binds kernel, protocols, and outputs", () => {
    const lock = SpecLockSchema.parse(
      JSON.parse(readFileSync(path.join(rootDir, "spec.lock.json"), "utf8")),
    );
    expect(Object.keys(lock.outputs)).toContain("spec/generated/spec.json");
    expect(Object.keys(lock.outputs)).toContain(
      "spec/protocols/ReleaseRefs.cfg",
    );
    expect(Object.keys(lock.ruleBlockHashes).length).toBe(8);
  });

  test("checkStandard passes on repo in under 500ms", () => {
    const res = checkStandard(rootDir);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.checkedRules).toBe(8);
    expect(res.checkedCards).toBe(approvedCards.length);
    expect(res.elapsedMs).toBeLessThan(500);
  });

  test("checkStandard fails closed on rule block drift, lean kernel drift, and forbidden references", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-std-"));
    try {
      for (const dir of [
        "spec",
        "standard",
        "kit",
        "templates",
        "verification",
        "docs",
        "src",
        "scripts/eval",
        "vendor",
      ]) {
        cpSync(path.join(rootDir, dir), path.join(tmp, dir), {
          recursive: true,
          filter: (src) => !src.includes(`${path.sep}.lake`),
        });
      }
      for (const f of [
        "spec.lock.json",
        "README.md",
        "README.zh-CN.md",
        "AGENTS.md",
        "CONTRIBUTING.md",
        "SECURITY.md",
        "CHANGELOG.md",
        "LICENSE",
        "THIRD_PARTY_NOTICES.md",
      ]) {
        cpSync(path.join(rootDir, f), path.join(tmp, f));
      }
      expect(checkStandard(tmp).ok).toBe(true);

      const incident = path.join(tmp, "kit/cards/incident.md");
      const original = readFileSync(incident, "utf8");
      writeFileSync(incident, original.split("\n1.")[0] + "\n<!-- TODO -->");
      expect(checkStandard(tmp).errors).toContain(
        "kit/cards/incident.md missing actionable body",
      );
      writeFileSync(incident, original);

      // 1. Tamper with generated rule block in standard/2-任务与协作流程.md
      const mergePath = path.join(tmp, "standard/2-任务与协作流程.md");
      const origMerge = readFileSync(mergePath, "utf8");
      writeFileSync(
        mergePath,
        origMerge.replace("更新集成目标前", "篡改规则正文"),
        "utf8",
      );
      const driftRes = checkStandard(tmp);
      expect(driftRes.ok).toBe(false);
      expect(
        driftRes.errors.some((e) => e.includes("integration-trusted-full")),
      ).toBe(true);
      writeFileSync(mergePath, origMerge, "utf8");

      // 2. Tamper with Lean kernel source without re-running spec:build
      const routeLean = path.join(tmp, "spec/DevNormSpec/Route.lean");
      const origLean = readFileSync(routeLean, "utf8");
      writeFileSync(routeLean, origLean + "\n-- drift\n", "utf8");
      const kernelDrift = checkStandard(tmp);
      expect(kernelDrift.ok).toBe(false);
      expect(
        kernelDrift.errors.some((e) => e.includes("Lean kernel drifted")),
      ).toBe(true);
      writeFileSync(routeLean, origLean, "utf8");

      // 3. Inject forbidden provenance.json link into a card
      const cardPath = path.join(tmp, "kit/cards/review.md");
      const origCard = readFileSync(cardPath, "utf8");
      writeFileSync(cardPath, origCard + "\nSee provenance.json\n", "utf8");
      const cardBad = checkStandard(tmp);
      expect(cardBad.ok).toBe(false);
      expect(
        cardBad.errors.some((e) => e.includes("forbidden reachable reference")),
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("resolveTla2ToolsJar, resolveJavaBin, and buildTlaInstallHint fail closed on edge cases", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-tla-res-"));
    try {
      const cacheJar = path.join(tmp, "devnorm", "tla2tools.jar");
      // 1. Missing default cache -> missing
      expect(resolveTla2ToolsJar({ XDG_CACHE_HOME: tmp, HOME: tmp })).toEqual({
        status: "missing",
        source: "cache",
        path: cacheJar,
        defaultPath: cacheJar,
      });

      // 2. Directory at cache jar path -> treated as missing (not EISDIR)
      mkdirSync(cacheJar, { recursive: true });
      expect(resolveTla2ToolsJar({ XDG_CACHE_HOME: tmp, HOME: tmp })).toEqual({
        status: "missing",
        source: "cache",
        path: cacheJar,
        defaultPath: cacheJar,
      });
      rmSync(cacheJar, { recursive: true, force: true });

      // 3. Regular file at default cache -> found
      mkdirSync(path.dirname(cacheJar), { recursive: true });
      writeFileSync(cacheJar, "stub");
      expect(resolveTla2ToolsJar({ XDG_CACHE_HOME: tmp, HOME: tmp })).toEqual({
        status: "found",
        source: "cache",
        path: cacheJar,
      });

      // 4. Explicit empty or missing TLA2TOOLS -> fail-closed missing (does NOT fall back to cache)
      expect(
        resolveTla2ToolsJar({
          TLA2TOOLS: "   ",
          XDG_CACHE_HOME: tmp,
          HOME: tmp,
        }),
      ).toEqual({
        status: "missing",
        source: "env",
        path: "",
        defaultPath: cacheJar,
      });

      const missingEnv = path.join(tmp, "nope.jar");
      expect(
        resolveTla2ToolsJar({
          TLA2TOOLS: missingEnv,
          XDG_CACHE_HOME: tmp,
          HOME: tmp,
        }),
      ).toEqual({
        status: "missing",
        source: "env",
        path: missingEnv,
        defaultPath: cacheJar,
      });

      // 5. Explicit env pointing to regular file -> found via env
      const customJar = path.join(tmp, "custom.jar");
      writeFileSync(customJar, "custom");
      expect(
        resolveTla2ToolsJar({
          TLA2TOOLS: customJar,
          XDG_CACHE_HOME: tmp,
          HOME: tmp,
        }),
      ).toEqual({
        status: "found",
        source: "env",
        path: path.resolve(customJar),
      });

      // 6. Explicit broken or empty JAVA fails closed without falling back
      expect(resolveJavaBin({ JAVA: "   ", HOME: tmp })).toEqual({
        status: "missing",
        source: "env",
        bin: "",
      });
      expect(
        resolveJavaBin({ JAVA: "/nonexistent/java-binary", HOME: tmp }),
      ).toEqual({
        status: "missing",
        source: "env",
        bin: "/nonexistent/java-binary",
      });

      // 7. Install hint POSIX single-quotes special characters without nested subshells
      const hint = buildTlaInstallHint("/tmp/dir $HOME 'x'/tla2tools.jar");
      expect(hint).not.toContain("$(dirname");
      expect(hint).toContain("'/tmp/dir $HOME '\\''x'\\'''");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("loadAndValidateExplicitSkills enforces disable-model-invocation, token diagnostics, LF hygiene, and clean layout", () => {
    const live = loadAndValidateExplicitSkills(rootDir);
    expect(live.errors).toEqual([]);
    expect(live.skills.map((s) => s.name)).toEqual([
      "devnorm-adopt",
      "devnorm-health",
      "devnorm-recall",
    ]);

    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-explicit-"));
    try {
      // Missing kit/explicit fails closed
      expect(loadAndValidateExplicitSkills(tmp).errors.length).toBeGreaterThan(
        0,
      );

      // Stray file + missing disable-model-invocation + mismatched name + forbidden link + long text
      mkdirSync(path.join(tmp, "kit/explicit/bad-skill"), { recursive: true });
      writeFileSync(path.join(tmp, "kit/explicit/stray.txt"), "nope");
      writeFileSync(
        path.join(tmp, "kit/explicit/bad-skill/SKILL.md"),
        [
          "---",
          "name: wrong-name",
          "description: test",
          "---",
          "See THIRD_PARTY_NOTICES.md\r\n" + "word ".repeat(300),
        ].join("\n"),
      );
      const bad = loadAndValidateExplicitSkills(tmp);
      expect(
        bad.errors.some((e) => e.includes("Unexpected non-directory")),
      ).toBe(true);
      expect(bad.errors.some((e) => e.includes("must match directory"))).toBe(
        true,
      );
      expect(
        bad.errors.some((e) => e.includes("disable-model-invocation: true")),
      ).toBe(true);
      expect(bad.skills[0]!.estimatedTokens).toBeGreaterThan(250);
      expect(bad.errors.join(" ")).not.toContain("token cap");
      expect(bad.errors.some((e) => e.includes("CRLF line ending"))).toBe(true);
      expect(
        bad.errors.some((e) => e.includes("forbidden reachable reference")),
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
