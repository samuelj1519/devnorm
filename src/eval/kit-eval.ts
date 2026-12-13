import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { evaluateRouteStrict } from "../dn/route.ts";
import { loadAndValidateKitCards } from "../kit/cards.ts";
import { SpecIrSchema } from "../spec/schema.ts";

const EvalScenarioSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  task: z.string().min(1),
  facts: z.object({
    known: z.boolean(),
    reversible: z.boolean(),
    bounded: z.boolean(),
    contractChange: z.boolean(),
    coreProduct: z.boolean(),
    guaranteeChange: z.boolean(),
  }),
  expectedClass: z.enum(["direct", "formal"]),
  expectedPriorReview: z.boolean(),
  mustLoadCards: z.array(z.string().min(1)).min(1),
  mustForbidCards: z.array(z.string().min(1)),
  expectedRules: z.array(z.string().min(1)).min(1),
  maxTaskTokens: z.number().int().positive(),
  liveRubric: z.array(z.string().min(1)).min(1),
});

const EvalSuiteSchema = z.object({
  schemaVersion: z.literal(1),
  description: z.string().min(1),
  scenarios: z.array(EvalScenarioSchema).min(1),
});

export interface ScenarioResult {
  id: string;
  ok: boolean;
  routedClass: "direct" | "formal";
  routedPriorReview: boolean;
  loadedCards: string[];
  taskTokens: number;
  maxTaskTokens: number;
  failures: string[];
}

export interface KitEvalReport {
  ok: boolean;
  elapsedMs: number;
  passedScenarios: number;
  totalScenarios: number;
  cardCoverage: {
    covered: number;
    total: number;
    uncovered: string[];
  };
  ruleCoverage: {
    covered: number;
    total: number;
    uncovered: string[];
  };
  tokenStats: {
    routerTokens: number;
    minTaskTokens: number;
    avgTaskTokens: number;
    maxTaskTokens: number;
    fullKitTokens: number;
  };
  liveModelAB: {
    status: "not_run";
    reason: string;
  };
  scenarios: ScenarioResult[];
  errors: string[];
}

export function runKitEval(rootDir: string): KitEvalReport {
  const start = performance.now();
  const errors: string[] = [];

  const ir = SpecIrSchema.parse(
    JSON.parse(
      readFileSync(path.join(rootDir, "spec/generated/spec.json"), "utf8"),
    ),
  );
  const suite = EvalSuiteSchema.parse(
    JSON.parse(
      readFileSync(path.join(rootDir, "evals/scenarios.json"), "utf8"),
    ),
  );
  const kit = loadAndValidateKitCards(rootDir, ir);
  if (kit.errors.length > 0) {
    errors.push(...kit.errors);
  }

  const cardById = new Map(kit.cards.map((c) => [c.id, c]));
  const seenScenarioIds = new Set<string>();
  const seenCards = new Set<string>();
  const seenRules = new Set<string>();
  const results: ScenarioResult[] = [];

  for (const sc of suite.scenarios) {
    if (seenScenarioIds.has(sc.id)) {
      errors.push(`duplicate eval scenario id: ${sc.id}`);
    }
    seenScenarioIds.add(sc.id);
    const failures: string[] = [];
    const verdict = evaluateRouteStrict({
      task: sc.task,
      cwd: rootDir,
      ...sc.facts,
    });

    if (!verdict.ok) throw new Error(sc.id + ": " + verdict.error);
    if (verdict.class !== sc.expectedClass) {
      failures.push(
        `class mismatch: got ${verdict.class}, expected ${sc.expectedClass}`,
      );
    }
    if (verdict.prior_review !== sc.expectedPriorReview) {
      failures.push(
        `prior_review mismatch: got ${verdict.prior_review}, expected ${sc.expectedPriorReview}`,
      );
    }

    const loadedSet = new Set(verdict.cards);
    for (const c of sc.mustLoadCards) {
      if (!loadedSet.has(c)) {
        failures.push(`missing required card: ${c}`);
      }
    }
    for (const c of sc.mustForbidCards) {
      if (loadedSet.has(c)) {
        failures.push(`suggested irrelevant card: ${c}`);
      }
    }

    let taskTokens = kit.routerTokens;
    const reachedRules = new Set<string>();
    for (const cid of verdict.cards) {
      seenCards.add(cid);
      const card = cardById.get(cid);
      if (!card) {
        failures.push(`routed unknown card: ${cid}`);
        continue;
      }
      taskTokens += card.estimatedTokens;
      for (const r of card.rules) {
        reachedRules.add(r);
        seenRules.add(r);
      }
    }

    for (const reqRule of sc.expectedRules) {
      if (!reachedRules.has(reqRule)) {
        failures.push(
          `expected Lean rule '${reqRule}' not declared by recommended cards [${verdict.cards.join(", ")}]`,
        );
      }
    }

    if (taskTokens > sc.maxTaskTokens) {
      failures.push(
        `token budget exceeded: ${taskTokens} > ${sc.maxTaskTokens}`,
      );
    }

    results.push({
      id: sc.id,
      ok: failures.length === 0,
      routedClass: verdict.class,
      routedPriorReview: verdict.prior_review,
      loadedCards: verdict.cards,
      taskTokens,
      maxTaskTokens: sc.maxTaskTokens,
      failures,
    });
  }

  const allCardIds = kit.cards.map((c) => c.id);
  const uncoveredCards = allCardIds.filter((id) => !seenCards.has(id));
  if (uncoveredCards.length > 0) {
    errors.push(
      `eval suite does not exercise micro-card(s): ${uncoveredCards.join(", ")}`,
    );
  }

  const allRuleIds = ir.rules.map((r) => r.id);
  const uncoveredRules = allRuleIds.filter((id) => !seenRules.has(id));
  if (uncoveredRules.length > 0) {
    errors.push(
      `eval suite does not exercise Lean rule(s): ${uncoveredRules.join(", ")}`,
    );
  }

  const tokenValues = results.map((r) => r.taskTokens);
  const fullKitTokens =
    kit.routerTokens + kit.cards.reduce((a, c) => a + c.estimatedTokens, 0);
  const passedScenarios = results.filter((r) => r.ok).length;
  const ok =
    errors.length === 0 &&
    passedScenarios === results.length &&
    results.length > 0;

  return {
    ok,
    elapsedMs: Math.round(performance.now() - start),
    passedScenarios,
    totalScenarios: results.length,
    cardCoverage: {
      covered: allCardIds.length - uncoveredCards.length,
      total: allCardIds.length,
      uncovered: uncoveredCards,
    },
    ruleCoverage: {
      covered: allRuleIds.length - uncoveredRules.length,
      total: allRuleIds.length,
      uncovered: uncoveredRules,
    },
    tokenStats: {
      routerTokens: kit.routerTokens,
      minTaskTokens: Math.min(...tokenValues),
      avgTaskTokens: Math.round(
        tokenValues.reduce((a, b) => a + b, 0) / tokenValues.length,
      ),
      maxTaskTokens: Math.max(...tokenValues),
      fullKitTokens,
    },
    liveModelAB: {
      status: "not_run",
      reason:
        "loadedCards are routing recommendations. Coverage measures declared reachability. Token counts are estimates. Run liveRubric separately for agent behavior.",
    },
    scenarios: results,
    errors,
  };
}
