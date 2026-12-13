import { test, expect } from "bun:test";
import { evaluateTestGuard } from "../src/guard/test-guard.ts";
import { sha256Bytes } from "../src/shared/hash.ts";

test("the receipt binds a retirement decision to its rule, file and exact change without authorizing a skip", () => {
  const file = "checkout.test.ts",
    rule = "assertion-decrease";
  const before =
    'test("total",()=>{expect(total).toBe(12);expect(total).toBe(12)})';
  const after = before.replace("expect(total).toBe(12);", "");
  const diffSha256 = sha256Bytes(before + "\0" + after);
  const reviewRef = { path: "review.md", sha256: "a".repeat(64) };
  const approval = {
    file,
    rule,
    status: "approved",
    reviewRef,
    diffSha256,
    approver: "D",
    approvedAt: "2026-12-13T01:00:00Z",
    reason: "replayed",
  } as const;
  const evaluate = (text: string, approved = true) =>
    evaluateTestGuard(
      [
        {
          file,
          status: "M",
          before,
          after: text,
          diffSha256: sha256Bytes(before + "\0" + text),
        },
      ],
      new Map(approved ? [[rule + ":" + file, approval]] : []),
    );
  expect(evaluate(after, false)).toMatchObject({
    verdict: "fail",
    exceptionChecks: [{ file, rule, diffSha256, status: "unverified" }],
  });
  expect(evaluate(after)).toMatchObject({
    verdict: "pass",
    exceptionChecks: [{ file, rule, reviewRef, diffSha256, status: "matched" }],
  });
  const drift = evaluate(after.replace("test(", "test.skip("));
  expect(drift.verdict).toBe("fail");
  expect(drift.exceptionChecks).toContainEqual(
    expect.objectContaining({ rule, status: "diff-mismatch" }),
  );
  expect(drift.violations.map((v) => v.rule)).toContain("new-skip");
});
