import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import specIrRaw from "../spec/generated/spec.json";
import { SpecIrSchema } from "../src/spec/schema.ts";
import {
  checkBudget,
  grantBudgetAuthority,
  initBudget,
  reserveBudget,
  settleBudget,
  topupBudget,
} from "../src/dn/budget.ts";
import {
  closeHealthCycle,
  getHealthStatus,
  openHealthCycle,
  recordHealthFinding,
  registerHealthPrevention,
  resolveHealthFindings,
} from "../src/dn/health.ts";
import { evaluateRoute } from "../src/dn/route.ts";
import {
  evaluateTestGuard,
  scanTestMetrics,
  stripCommentsAndStrings,
} from "../src/guard/test-guard.ts";

/** Deterministic mulberry32 PRNG for reproducible property-based & differential tests. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

const rootDir = path.resolve(import.meta.dir, "..");
const specIr = SpecIrSchema.parse(specIrRaw);

describe("Differential Testing: Lean 4 SSOT ↔ TS runtime", () => {
  test("64/64 exhaustive differential parity between Lean 4 routeTable, theorem oracle, and evaluateRoute", () => {
    const bools = [false, true] as const;
    let checked = 0;

    for (const known of bools) {
      for (const reversible of bools) {
        for (const bounded of bools) {
          for (const contractChange of bools) {
            for (const coreProduct of bools) {
              for (const guaranteeChange of bools) {
                checked++;
                // Independent boolean oracle derived from Lean `route_direct_iff` & `Facts.needsPriorReview`
                const oracleDirect =
                  known &&
                  reversible &&
                  bounded &&
                  !contractChange &&
                  !coreProduct &&
                  !guaranteeChange;
                const oracleRoute = oracleDirect ? "direct" : "formal";
                const oraclePrior =
                  !known || !reversible || coreProduct || guaranteeChange;

                // Lean-exported kernel table row
                const leanRow = specIr.routeTable.find(
                  (r) =>
                    r.known === known &&
                    r.reversible === reversible &&
                    r.bounded === bounded &&
                    r.contractChange === contractChange &&
                    r.coreProduct === coreProduct &&
                    r.guaranteeChange === guaranteeChange,
                );
                expect(leanRow).toBeDefined();
                expect(leanRow!.route).toBe(oracleRoute);
                expect(leanRow!.needsPriorReview).toBe(oraclePrior);

                // Runtime TypeScript evaluator
                const verdict = evaluateRoute({
                  task: "differential-route-check",
                  cwd: rootDir,
                  known,
                  reversible,
                  bounded,
                  contractChange,
                  coreProduct,
                  guaranteeChange,
                });

                expect(verdict.class).toBe(leanRow!.route);
                expect(verdict.prior_review).toBe(leanRow!.needsPriorReview);

                // Card routing invariants
                if (verdict.prior_review) {
                  expect(verdict.cards).toContain("prior-review");
                } else {
                  expect(verdict.cards).not.toContain("prior-review");
                }
                if (verdict.class === "formal") {
                  for (const required of [
                    "design",
                    "implement",
                    "review",
                    "verify",
                    "close",
                  ]) {
                    expect(verdict.cards).toContain(required);
                  }
                } else {
                  expect(verdict.cards).not.toContain("review");
                  expect(verdict.cards).not.toContain("prior-review");
                }
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(64);
  });
});

describe("Differential Testing: Dispatch.tla reference model ↔ SQLite dn budget", () => {
  interface RefBudgetState {
    cap: number;
    spent: number;
    authorized: boolean;
    events: Set<string>;
    causes: Map<string, { opId: string; status: string }>;
  }

  test("40 randomized traces (600 ops) maintain 100% parity and Dispatch.tla invariants", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-diff-budget-"));
    const stateDir = path.join(tmp, "state");
    const rng = makeRng(20261210);
    const causesPool = ["c1", "c2", "c3", "c4", "c5"];

    try {
      // KnownBeforeSpend: reserving on an uninitialized task must fail closed
      const unknownRes = reserveBudget({
        cwd: tmp,
        taskId: "uninitialized-task",
        cause: "c1",
        opId: "op-unknown",
        cost: 1,
        stateDir,
      });
      expect(unknownRes.ok).toBe(false);
      if (!unknownRes.ok)
        expect(unknownRes.error).toBe("unknown-budget-balance");

      for (let trace = 0; trace < 40; trace++) {
        const taskId = `diff-task-${trace}`;
        const initCap = Math.floor(rng() * 5);
        const initAuth = rng() < 0.4;

        const ref: RefBudgetState = {
          cap: initCap,
          spent: 0,
          authorized: initAuth,
          events: new Set(),
          causes: new Map(),
        };

        const initRes = initBudget({
          cwd: tmp,
          taskId,
          cap: initCap,
          authorized: initAuth,
          stateDir,
        });
        expect(initRes.ok).toBe(true);

        const eventAmounts = new Map<string, number>();
        for (let step = 0; step < 15; step++) {
          const action = pick(rng, [
            "topup",
            "grant",
            "reserve",
            "reserve",
            "settle",
            "check",
          ] as const);

          if (action === "topup") {
            // Intentionally reuse some eventIds (with identical payload) to test idempotency
            const eventId = `top-${trace}-${Math.floor(rng() * 5)}`;
            const amount =
              eventAmounts.get(eventId) ?? 1 + Math.floor(rng() * 3);
            eventAmounts.set(eventId, amount);
            const authBefore = ref.authorized;
            const res = topupBudget({
              cwd: tmp,
              taskId,
              amount,
              eventId,
              stateDir,
            });
            const isDup = ref.events.has(eventId);
            if (!isDup) {
              ref.cap += amount;
              ref.events.add(eventId);
            }
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect(res.deduped).toBe(isDup);
              expect(res.cap).toBe(ref.cap);
              expect(res.left).toBe(ref.cap - ref.spent);
              // CreditOnlyChangesCap: topup NEVER grants authority
              expect(res.authorized).toBe(authBefore);
            }
          } else if (action === "grant") {
            const eventId = `gr-${trace}-${Math.floor(rng() * 3)}`;
            const capBefore = ref.cap;
            const res = grantBudgetAuthority({
              cwd: tmp,
              taskId,
              eventId,
              stateDir,
            });
            const isDup = ref.events.has(eventId);
            if (!isDup) {
              ref.authorized = true;
              ref.events.add(eventId);
            }
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect(res.deduped).toBe(isDup);
              // Grant NEVER adds budget
              expect(res.cap).toBe(capBefore);
              expect(res.authorized).toBe(ref.authorized);
            }
          } else if (action === "reserve") {
            const cause = pick(rng, causesPool);
            const opId = `op-${trace}-${step}`;
            const cost = 1 + Math.floor(rng() * 2);
            const spentBefore = ref.spent;
            const res = reserveBudget({
              cwd: tmp,
              taskId,
              cause,
              opId,
              cost,
              stateDir,
            });

            const existing = ref.causes.get(cause);
            if (existing) {
              expect(res.ok).toBe(true);
              if (res.ok) {
                expect(res.deduped).toBe(true);
                expect(res.reserved).toBe(false);
                expect(res.existingOpId).toBe(existing.opId);
              }
              // Duplicate cause allocates 0 extra calls in SQLite
              const afterDup = checkBudget({ cwd: tmp, taskId, stateDir });
              expect(afterDup.ok).toBe(true);
              if (afterDup.ok) expect(afterDup.spent).toBe(spentBefore);
            } else if (!ref.authorized) {
              expect(res.ok).toBe(false);
              if (!res.ok) expect(res.error).toBe("not-authorized");
            } else if (ref.cap - ref.spent < cost) {
              expect(res.ok).toBe(false);
              if (!res.ok) expect(res.error).toBe("budget-exhausted");
            } else {
              ref.spent += cost;
              ref.causes.set(cause, { opId, status: "reserved" });
              expect(res.ok).toBe(true);
              if (res.ok) {
                expect(res.deduped).toBe(false);
                expect(res.reserved).toBe(true);
                expect(res.spent).toBe(ref.spent);
                expect(res.left).toBe(ref.cap - ref.spent);
              }
            }
          } else if (action === "settle") {
            const cause = pick(rng, causesPool);
            const status = pick(rng, ["closed", "paused"] as const);
            const res = settleBudget({
              cwd: tmp,
              taskId,
              cause,
              status,
              stateDir,
            });
            const existing = ref.causes.get(cause);
            if (!existing) {
              expect(res.ok).toBe(false);
            } else {
              existing.status = status;
              expect(res.ok).toBe(true);
              if (res.ok) expect(res.status).toBe(status);
            }
          } else {
            const res = checkBudget({ cwd: tmp, taskId, stateDir });
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect(res.cap).toBe(ref.cap);
              expect(res.spent).toBe(ref.spent);
              expect(res.left).toBe(ref.cap - ref.spent);
              expect(res.authorized).toBe(ref.authorized);
            }
          }

          // Universal Dispatch.tla safety invariant after every step
          expect(ref.spent).toBeLessThanOrEqual(ref.cap);
          expect(ref.spent).toBeGreaterThanOrEqual(0);
        }

        // End-of-trace SQLite state audit against reference model & invariants
        const finalState = checkBudget({ cwd: tmp, taskId, stateDir });
        expect(finalState.ok).toBe(true);
        if (finalState.ok) {
          expect(finalState.cap).toBe(ref.cap);
          expect(finalState.spent).toBe(ref.spent);
          expect(finalState.left).toBe(ref.cap - ref.spent);
          expect(finalState.authorized).toBe(ref.authorized);
          expect(finalState.spent).toBeLessThanOrEqual(ref.cap);
          expect(finalState.spent).toBeGreaterThanOrEqual(0);
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Property-Based Testing: test-guard lexical stripper & scanner", () => {
  test("200 randomized TS/JS programs preserve line count, ignore decoys, and catch template/regex-adjacent assertions", () => {
    const rng = makeRng(987654321);

    const decoys = [
      "// expect(fake).toBe(1); test.skip('nope')",
      "/* expect(block1)\n   it.only('block2') */",
      'const s1 = "expect(inDouble) test.skip()";',
      "const s2 = 'expect(inSingle) xit()';",
      "const re1 = /'/g;",
      "const re2 = /expect\\(\\)\\/[a']+/i;",
      "const tpl = `expect(inTplText)\n test.skip()`;",
    ];
    const realAssertions = [
      "expect(a).toBe(1);",
      "assert(ok);",
      "assertEquals(x, y);",
      "const msg = `val=${expect(nested({ k: 1 })).toBeTruthy()}`;",
    ];
    const realSkips = [
      "test.skip('s', () => {});",
      "it.only('o', () => {});",
      "xit('x', () => {});",
    ];

    for (let i = 0; i < 200; i++) {
      const lines: string[] = [];
      let expectedAssertions = 0;
      let expectedSkips = 0;
      const realAssertionIndices: number[] = [];

      const count = 4 + Math.floor(rng() * 12);
      for (let j = 0; j < count; j++) {
        const kind = rng();
        if (kind < 0.5) {
          lines.push(pick(rng, decoys));
        } else if (kind < 0.85) {
          realAssertionIndices.push(lines.length);
          lines.push(pick(rng, realAssertions));
          expectedAssertions++;
        } else {
          lines.push(pick(rng, realSkips));
          expectedSkips++;
        }
      }

      const src = lines.join("\n");
      const stripped = stripCommentsAndStrings(src, ".ts");

      // Property 1: exact line-count preservation
      expect(stripped.split("\n").length).toBe(src.split("\n").length);

      // Property 2 & 3: zero decoy inflation, 100% real detection (even after `/'/` or inside `${...}`)
      const metrics = scanTestMetrics(src, "tests/generated.test.ts");
      expect(metrics.assertions).toBe(expectedAssertions);
      expect(metrics.skips).toBe(expectedSkips);

      // Property 4: deleting any single real assertion line always triggers `assertion-decrease`
      if (realAssertionIndices.length > 0) {
        const dropIdx = pick(rng, realAssertionIndices);
        const mutated = lines.filter((_, idx) => idx !== dropIdx).join("\n");
        const res = evaluateTestGuard(
          [
            {
              file: "tests/generated.test.ts",
              status: "M",
              before: src,
              after: mutated,
              diffSha256: "0".repeat(64),
            },
          ],
          new Map(),
        );
        expect(
          res.violations.some((v) => v.rule === "assertion-decrease"),
        ).toBe(true);
      }
    }
  });

  test("60 randomized Python & Rust programs preserve line count and detect skips accurately", () => {
    const rng = makeRng(135792468);

    for (let i = 0; i < 30; i++) {
      const pyLines = [
        "# assert False  pytest.mark.skip",
        'doc = """\nassert fake\n@pytest.mark.skip\n"""',
      ];
      let expAssertions = 0;
      let expSkips = 0;
      for (let j = 0; j < 6; j++) {
        if (rng() < 0.5) {
          pyLines.push("assert x == 1");
          expAssertions++;
        } else {
          pyLines.push("@pytest.mark.skip");
          expSkips++;
        }
      }
      const pySrc = pyLines.join("\n");
      expect(stripCommentsAndStrings(pySrc, ".py").split("\n").length).toBe(
        pySrc.split("\n").length,
      );
      const m = scanTestMetrics(pySrc, "tests/test_sample.py");
      expect(m.assertions).toBe(expAssertions);
      expect(m.skips).toBe(expSkips);
    }

    for (let i = 0; i < 30; i++) {
      const rsLines = [
        "fn borrow<'a>(s: &'a str) -> &'a str { s }",
        "// #[ignore] assert_eq!(1, 2);",
      ];
      let expAssertions = 0;
      let expSkips = 0;
      for (let j = 0; j < 6; j++) {
        if (rng() < 0.5) {
          rsLines.push("assert_eq!(a, b);");
          expAssertions++;
        } else {
          rsLines.push("#[ignore]");
          expSkips++;
        }
      }
      const rsSrc = rsLines.join("\n");
      expect(stripCommentsAndStrings(rsSrc, ".rs").split("\n").length).toBe(
        rsSrc.split("\n").length,
      );
      const m = scanTestMetrics(rsSrc, "src/lib_test.rs");
      expect(m.assertions).toBe(expAssertions);
      expect(m.skips).toBe(expSkips);
    }
  });
});

/**
 * Reference model of `spec/DevNormSpec/Health.lean` (`HealthState`, `healthStep true`, `HealthInv`).
 */
interface LeanHealthState {
  findings: number;
  hasPreventionRecord: boolean;
  blockersOpen: boolean;
  closed: boolean;
}

type LeanHealthAct =
  "recordFinding" | "registerPrevention" | "resolveBlockers" | "closeCycle";

function leanHealthStep(
  s: LeanHealthState,
  a: LeanHealthAct,
): LeanHealthState | null {
  if (s.closed) return null;
  switch (a) {
    case "recordFinding":
      return { ...s, findings: s.findings + 1, blockersOpen: true };
    case "registerPrevention":
      return { ...s, hasPreventionRecord: true };
    case "resolveBlockers":
      return { ...s, blockersOpen: false };
    case "closeCycle": {
      const canClose =
        !s.blockersOpen && (s.findings < 2 || s.hasPreventionRecord);
      return canClose ? { ...s, closed: true } : null;
    }
  }
}

function checkLeanHealthInv(s: LeanHealthState): boolean {
  if (!s.closed) return true;
  return !s.blockersOpen && (s.findings < 2 || s.hasPreventionRecord);
}

describe("Differential Testing: Lean 4 Health.lean ↔ SQLite dn health", () => {
  test("60 randomized single-cycle traces maintain 100% parity with Health.lean and HealthInv", () => {
    const rng = makeRng(20261211);
    const acts: LeanHealthAct[] = [
      "recordFinding",
      "registerPrevention",
      "resolveBlockers",
      "closeCycle",
    ];

    for (let trace = 0; trace < 60; trace++) {
      const tmp = mkdtempSync(path.join(tmpdir(), `devnorm-hdiff-${trace}-`));
      try {
        const cycleId = `c-${trace}`;
        expect(openHealthCycle({ cwd: tmp, cycleId, stateDir: tmp }).ok).toBe(
          true,
        );
        let model: LeanHealthState = {
          findings: 0,
          hasPreventionRecord: false,
          blockersOpen: false,
          closed: false,
        };

        for (let step = 0; step < 12; step++) {
          const act = pick(rng, acts);
          const nextModel = leanHealthStep(model, act);
          let actualOk = false;

          if (act === "recordFinding") {
            actualOk = recordHealthFinding({
              cwd: tmp,
              cycleId,
              issueClass: "shared-class",
              summary: `finding ${step}`,
              isBlocker: true,
              stateDir: tmp,
            }).ok;
          } else if (act === "registerPrevention") {
            actualOk = registerHealthPrevention({
              cwd: tmp,
              issueClass: "shared-class",
              kind: "auto-ticket",
              ref: `TICKET-${trace}-${step}`,
              cycleId,
              stateDir: tmp,
            }).ok;
          } else if (act === "resolveBlockers") {
            actualOk = resolveHealthFindings({
              cwd: tmp,
              cycleId,
              allBlockers: true,
              evidence: `verified-${step}`,
              stateDir: tmp,
            }).ok;
          } else {
            actualOk = closeHealthCycle({
              cwd: tmp,
              cycleId,
              stateDir: tmp,
            }).ok;
          }

          expect(actualOk).toBe(nextModel !== null);
          if (nextModel !== null) {
            model = nextModel;
          }
          expect(checkLeanHealthInv(model)).toBe(true);

          const st = getHealthStatus({ cwd: tmp, cycleId, stateDir: tmp });
          expect(st.ok).toBe(true);
          if (st.ok) {
            const c = st.report.cycles[0]!;
            expect(c.status === "closed").toBe(model.closed);
            expect(c.openBlockers > 0).toBe(model.blockersOpen);
            expect(c.findingsCount).toBe(model.findings);
            if (c.status === "closed") {
              expect(c.openBlockers).toBe(0);
              expect(c.missingPreventionClasses).toEqual([]);
            }
          }
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  test("multi-cycle & multi-class traces block only recurring unprevented classes without false-blocking unrelated classes", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-hmulti-"));
    try {
      expect(
        openHealthCycle({ cwd: tmp, cycleId: "m1", stateDir: tmp }).ok,
      ).toBe(true);
      expect(
        recordHealthFinding({
          cwd: tmp,
          cycleId: "m1",
          issueClass: "class-a",
          summary: "first A",
          stateDir: tmp,
        }).ok,
      ).toBe(true);
      expect(
        closeHealthCycle({ cwd: tmp, cycleId: "m1", stateDir: tmp }).ok,
      ).toBe(true);

      // Cycle 2 sees only unrelated class-b (1st time) -> closes freely
      expect(
        openHealthCycle({ cwd: tmp, cycleId: "m2", stateDir: tmp }).ok,
      ).toBe(true);
      expect(
        recordHealthFinding({
          cwd: tmp,
          cycleId: "m2",
          issueClass: "class-b",
          summary: "first B",
          stateDir: tmp,
        }).ok,
      ).toBe(true);
      expect(
        closeHealthCycle({ cwd: tmp, cycleId: "m2", stateDir: tmp }).ok,
      ).toBe(true);

      // Cycle 3 sees class-a a 2nd time (cross-cycle!) -> blocked until class-a has prevention
      expect(
        openHealthCycle({ cwd: tmp, cycleId: "m3", stateDir: tmp }).ok,
      ).toBe(true);
      expect(
        recordHealthFinding({
          cwd: tmp,
          cycleId: "m3",
          issueClass: "class-a",
          summary: "second A",
          stateDir: tmp,
        }).ok,
      ).toBe(true);
      const blocked = closeHealthCycle({
        cwd: tmp,
        cycleId: "m3",
        stateDir: tmp,
      }) as { ok: boolean; missingPreventionClasses?: string[] };
      expect(blocked.ok).toBe(false);
      expect(blocked.missingPreventionClasses).toEqual(["class-a"]);

      // Registering prevention for class-b does NOT unblock class-a
      expect(
        registerHealthPrevention({
          cwd: tmp,
          issueClass: "class-b",
          kind: "non-automatable",
          ref: "manual only",
          manualStep: "check quarterly",
          cycleId: "m3",
          stateDir: tmp,
        }).ok,
      ).toBe(true);
      expect(
        closeHealthCycle({ cwd: tmp, cycleId: "m3", stateDir: tmp }).ok,
      ).toBe(false);

      // Registering prevention for class-a unblocks cycle 3
      expect(
        registerHealthPrevention({
          cwd: tmp,
          issueClass: "class-a",
          kind: "auto-ticket",
          ref: "AUTO-101",
          cycleId: "m3",
          stateDir: tmp,
        }).ok,
      ).toBe(true);
      expect(
        closeHealthCycle({ cwd: tmp, cycleId: "m3", stateDir: tmp }).ok,
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
