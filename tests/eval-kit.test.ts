import { describe, expect, test } from "bun:test";
import path from "node:path";
import { runKitEval } from "../src/eval/kit-eval.ts";

const rootDir = path.resolve(import.meta.dir, "..");

describe("devnorm-kit micro-card eval suite", () => {
  test("all 10 high-risk scenarios pass routing, rule reachability, 12/12 card coverage, and token caps", () => {
    const report = runKitEval(rootDir);
    expect(report.errors).toEqual([]);
    for (const sc of report.scenarios) {
      expect(sc.failures).toEqual([]);
      expect(sc.ok).toBe(true);
    }
    expect(report.ok).toBe(true);
    expect(report.passedScenarios).toBe(10);
    expect(report.cardCoverage.covered).toBe(12);
    expect(report.cardCoverage.uncovered).toEqual([]);
    expect(report.ruleCoverage.covered).toBe(8);
    expect(report.ruleCoverage.uncovered).toEqual([]);
    expect(report.tokenStats.maxTaskTokens).toBeLessThanOrEqual(1650);
    expect(report.liveModelAB.status).toBe("not_run");
  });
});
