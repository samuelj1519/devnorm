import { test, expect } from "bun:test";
import { evaluateTestGuard } from "../src/guard/test-guard.ts";

test("only a one-to-one same-suite unchanged test body permits a title edit", () => {
  const body = (name: string, suite = "checkout", call = "load()") =>
    'describe("' +
    suite +
    '",()=>test("' +
    name +
    '",()=>{' +
    call +
    ";expect(total).toBe(2)}))";
  const verdict = (before: string, after: string) =>
    evaluateTestGuard(
      [
        {
          file: "tax.test.ts",
          before,
          after,
          status: "M",
          diffSha256: "a".repeat(64),
        },
      ],
      new Map(),
    ).verdict;
  expect(verdict(body("a"), body("b"))).toBe("pass");
  expect(verdict(body("a"), body("b", "shipping"))).toBe("pending");
  expect(verdict(body("a"), body("b", "checkout", "destroy()"))).toBe(
    "pending",
  );
  expect(verdict(body("a"), body("b") + ";" + body("c"))).toBe("pending");
});
