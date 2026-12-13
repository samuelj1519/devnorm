import { approvedCards } from "./kit-contract.ts";
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { runKitEval } from "../src/eval/kit-eval.ts";

const rootDir = path.resolve(import.meta.dir, "..");

describe("devnorm-kit micro-card eval suite", () => {
  test("all approved scenarios pass routing, rule and card coverage with size diagnostics", () => {
    const report = runKitEval(rootDir);
    expect(report.errors).toEqual([]);
    for (const sc of report.scenarios) {
      expect(sc.failures).toEqual([]);
      expect(sc.ok).toBe(true);
    }
    expect(report.ok).toBe(true);
    expect(report.scenarios.map((s) => s.id).sort()).toEqual([
      "core-auth-prior-review",
      "formal-spec-differential-binding",
      "lost-receipt-unknown-retry",
      "multi-agent-budget-dispatch",
      "parser-tdd-and-pbt",
      "repeated-regression-escalation",
      "repo-wide-ast-refactor",
      "simple-localized-bugfix",
      "ui-a11y-modal-change",
      "zh-tech-doc-update",
    ]);
    expect(report.passedScenarios).toBe(report.scenarios.length);
    expect(
      [...new Set(report.scenarios.flatMap((s) => s.loadedCards))].sort(),
    ).toEqual(approvedCards);
    expect(report.cardCoverage.covered).toBe(approvedCards.length);
    expect(report.cardCoverage.uncovered).toEqual([]);
    expect(report.ruleCoverage.covered).toBe(8);
    expect(report.ruleCoverage.uncovered).toEqual([]);
    expect(report.tokenStats.maxTaskTokens).toBe(
      Math.max(...report.scenarios.map((s) => s.taskTokens)),
    );
    for (const sc of report.scenarios)
      expect(sc.tokenDelta).toBe(sc.taskTokens - sc.maxTaskTokens);
    expect(report.liveModelAB.status).toBe("not_run");
  });
});
