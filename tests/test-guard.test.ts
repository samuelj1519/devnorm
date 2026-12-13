import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  evaluateTestGuard,
  runGitTestGuard,
  scanTestMetrics,
} from "../src/guard/test-guard.ts";
import { gitOrThrow } from "../src/shared/git.ts";
import { sha256Bytes } from "../src/shared/hash.ts";

describe("comment/string-stripped token test-guard (4 rules + anti-bypass)", () => {
  test("comments and string literals cannot fake assertions or hide skips", () => {
    const code = `
      // expect(1).toBe(1); test.skip("commented", () => {});
      const s = "expect(2).toBe(2); it.only('fake')";
      test("real", () => {
        expect(1 + 1).toBe(2);
      });
    `;
    const m = scanTestMetrics(code);
    expect(m.assertions).toBe(1);
    expect(m.skips).toBe(0);
  });

  test("regex literals, template expressions, Rust/Python/Go markers cannot bypass scanner", () => {
    // Regression: regex containing single quote `/'/` MUST NOT swallow subsequent `.skip` or assertions
    const regexTrick = `
      const re = /'/;
      test.skip("sneaky", () => {
        const msg = \`val=\${expect(1).toBe(1)}\`;
      });
    `;
    const mJs = scanTestMetrics(regexTrick, "a.test.ts");
    expect(mJs.skips).toBe(1);
    expect(mJs.assertions).toBe(1);

    const rustCode = `
      fn helper<'a>(s: &'a str) -> &'a str { s }
      #[ignore]
      #[test]
      fn skipped_rust() { assert_eq!(1, 1); }
    `;
    const mRs = scanTestMetrics(rustCode, "foo_test.rs");
    expect(mRs.skips).toBe(1);
    expect(mRs.assertions).toBe(1);

    const pyCode = `
      # assert False
      """assert False"""
      @pytest.mark.skip
      def test_py():
        assert True
    `;
    const mPy = scanTestMetrics(pyCode, "test_foo.py");
    expect(mPy.skips).toBe(1);
    expect(mPy.assertions).toBe(1);

    const goCode = `func TestX(t *testing.T) { t.Skip("later") }`;
    expect(scanTestMetrics(goCode, "x_test.go").skips).toBe(1);
  });

  test("catches all 4 violations: delete-or-rename, assertion-decrease, new-skip, source-and-assertion", () => {
    const beforeTest = `test("a", () => {\n  expect(x).toBe(5);\n  expect(y).toBe(10);\n});`;
    const empty = new Map();

    // 1. delete-or-rename
    const delRes = evaluateTestGuard(
      [
        {
          file: "tests/a.test.ts",
          status: "D",
          before: beforeTest,
          after: null,
          diffSha256: "0".repeat(64),
        },
      ],
      empty,
    );
    expect(delRes.violations.map((v) => v.rule)).toContain("delete-or-rename");

    // 2. assertion-decrease
    const decAfter = `test("a", () => {\n  expect(x).toBe(5);\n});`;
    const decRes = evaluateTestGuard(
      [
        {
          file: "tests/a.test.ts",
          status: "M",
          before: beforeTest,
          after: decAfter,
          diffSha256: "1".repeat(64),
        },
      ],
      empty,
    );
    expect(decRes.violations.map((v) => v.rule)).toContain(
      "assertion-decrease",
    );

    // 3. new-skip (even when assertion count stays identical!)
    const skipAfter = `test.skip("a", () => {\n  expect(x).toBe(5);\n  expect(y).toBe(10);\n});`;
    const skipRes = evaluateTestGuard(
      [
        {
          file: "tests/a.test.ts",
          status: "M",
          before: beforeTest,
          after: skipAfter,
          diffSha256: "2".repeat(64),
        },
      ],
      empty,
    );
    expect(skipRes.violations.map((v) => v.rule)).toContain("new-skip");

    // 4. source-and-assertion (weakening toBe(5) -> toBeDefined() alongside source edit, count unchanged!)
    const weakAfter = `test("a", () => {\n  expect(x).toBeDefined();\n  expect(y).toBe(10);\n});`;
    const srcAssertRes = evaluateTestGuard(
      [
        {
          file: "src/app.ts",
          status: "M",
          before: "export const x = 5;",
          after: "export const x = 9;",
          diffSha256: "a".repeat(64),
        },
        {
          file: "tests/a.test.ts",
          status: "M",
          before: beforeTest,
          after: weakAfter,
          diffSha256: "b".repeat(64),
        },
      ],
      empty,
    );
    expect(srcAssertRes.violations.map((v) => v.rule)).toContain(
      "source-and-assertion",
    );
  });

  test("allows purely additive assertions even alongside source edits", () => {
    const beforeTest = `test("a", () => {\n  expect(x).toBe(5);\n});`;
    const afterTest = `test("a", () => {\n  expect(x).toBe(5);\n  expect(y).toBe(10);\n});`;
    const res = evaluateTestGuard(
      [
        {
          file: "src/app.ts",
          status: "M",
          before: "a",
          after: "b",
          diffSha256: "a".repeat(64),
        },
        {
          file: "tests/a.test.ts",
          status: "M",
          before: beforeTest,
          after: afterTest,
          diffSha256: "b".repeat(64),
        },
      ],
      new Map(),
    );
    expect(res.violations).toEqual([]);
  });

  test("staged index check catches weakened test and requires verified reviewRef for exception", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-tg-"));
    try {
      gitOrThrow(["init", "-b", "main"], { cwd: tmp });
      gitOrThrow(["config", "user.email", "a@test.local"], { cwd: tmp });
      gitOrThrow(["config", "user.name", "Author"], { cwd: tmp });
      writeFileSync(
        path.join(tmp, "foo.test.ts"),
        `test("x", () => { expect(1).toBe(1); expect(2).toBe(2); });\n`,
      );
      gitOrThrow(["add", "."], { cwd: tmp });
      gitOrThrow(["commit", "-m", "init"], { cwd: tmp });

      const after = `test("x", () => { expect(1).toBe(1); });\n`;
      writeFileSync(path.join(tmp, "foo.test.ts"), after);
      gitOrThrow(["add", "foo.test.ts"], { cwd: tmp });

      const blocked = runGitTestGuard({ cwd: tmp, mode: "staged" });
      expect(blocked.ok).toBe(false);
      expect(blocked.violations[0]?.rule).toBe("assertion-decrease");

      // Create verified reviewRef + matching diffSha256 exception
      const reviewContent =
        "Non-author approval for removing redundant assertion.\n";
      const reviewPath = path.join(tmp, "review.md");
      writeFileSync(reviewPath, reviewContent);
      const before = `test("x", () => { expect(1).toBe(1); expect(2).toBe(2); });\n`;
      const allowPath = path.join(tmp, "allow.json");
      writeFileSync(
        allowPath,
        JSON.stringify({
          schemaVersion: 1,
          entries: [
            {
              file: "foo.test.ts",
              rule: "assertion-decrease",
              status: "approved",
              approver: "owner-1",
              approvedAt: "2026-12-10T12:00:00Z",
              reason: "Spec simplified",
              diffSha256: sha256Bytes(`${before}\0${after}`),
              reviewRef: {
                path: "review.md",
                sha256: sha256Bytes(reviewContent),
              },
            },
          ],
        }),
      );
      gitOrThrow(["add", "allow.json", "review.md"], { cwd: tmp });
      const allowed = runGitTestGuard({
        cwd: tmp,
        mode: "staged",
        allowFile: "allow.json",
      });
      expect(allowed.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
