import { test, expect } from "bun:test";
import { readFileSync, statSync, rmSync } from "node:fs";
import path from "node:path";
import { runCheckedStep } from "../src/shared/diagnostic.ts";

test("nested checks retain the failure and both streams beyond a long preamble", () => {
  const { exit, detail } = runCheckedStep(
    "release-suite",
    [
      process.execPath,
      "-e",
      'console.log("X".repeat(9000)); console.log("(fail) restore missing receipt"); console.log("Y".repeat(9000)); console.error("other stream"); process.exit(17)',
    ],
    process.cwd(),
  );
  const log = detail.split("\n")[0]!;
  expect(exit).toBe(17);
  expect(detail).toContain("release-suite exit=17");
  expect(detail).toContain("(fail) restore missing receipt");
  expect(detail).toContain("other stream");
  expect(detail.length).toBeLessThan(5000);
  expect(path.basename(log)).toBe("diagnostic.log");
  try {
    expect(statSync(log).mode & 0o077).toBe(0);
    expect(readFileSync(log, "utf8")).toContain("Y".repeat(9000));
  } finally {
    rmSync(path.dirname(log), { recursive: true });
  }
  expect(
    runCheckedStep(
      "retry",
      [process.execPath, "-e", "process.exit(0)"],
      process.cwd(),
    ),
  ).toEqual({ exit: 0, detail: "" });
});

test("hook summaries surface the nested step and case even in a long one-line verify report", () => {
  const nested = JSON.stringify({
    build: "x".repeat(1000),
    steps: [
      {
        id: "tests:tree",
        ok: false,
        detail:
          "/tmp/example/diagnostic.log\ntests:tree exit=1\n" +
          "Y".repeat(4000) +
          "\n(fail) exact receipt\n" +
          "Z".repeat(4000),
      },
    ],
  });
  const result = runCheckedStep(
    "isolated",
    [
      process.execPath,
      "-e",
      "console.log(" + JSON.stringify(nested) + ");process.exit(1)",
    ],
    process.cwd(),
  );
  const log = result.detail.split("\n")[0]!;
  try {
    expect(result.exit).toBe(1);
    expect(result.detail).toContain("tests:tree exit=1");
    expect(result.detail).toContain("(fail) exact receipt");
    expect(result.detail).toContain("/tmp/example/diagnostic.log");
    expect(readFileSync(log, "utf8")).toContain(nested);
  } finally {
    if (path.basename(log) === "diagnostic.log")
      rmSync(path.dirname(log), { recursive: true, force: true });
  }
});
