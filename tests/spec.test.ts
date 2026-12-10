import { describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkStandard } from "../src/spec/check-standard.ts";
import { SpecIrSchema, SpecLockSchema } from "../src/spec/schema.ts";

const rootDir = path.resolve(import.meta.dir, "..");

describe("Lean 4 SSOT spec & checkStandard", () => {
  test("spec.json has 64 exhaustive route rows and 22 sorry-free theorems", () => {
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
    expect(res.checkedCards).toBe(12);
    expect(res.elapsedMs).toBeLessThan(500);
  });

  test("checkStandard fails closed on rule block drift, lean kernel drift, and card bloat", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-std-"));
    try {
      for (const dir of [
        "spec",
        "standard",
        "kit",
        "templates",
        "verification",
        "docs",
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
});
