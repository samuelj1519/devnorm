// Low-frequency check of the shipped command, independent of the generated decision table.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const cli = resolve(process.argv[2] ?? "dist/skills/devnorm/bin/dn");
const flags = [
  ["unknown", "known"],
  ["irreversible", "reversible"],
  ["unbounded", "bounded"],
  ["no-contract", "contract"],
  ["no-core-product", "core-product"],
  ["no-guarantee", "guarantee"],
];
const vectors = (radix: number) =>
  Array.from({ length: radix ** flags.length }, (_, i) =>
    flags.map((_, k) => Math.floor(i / radix ** k) % radix),
  );
const complete = vectors(2);
const counts = { direct: 0, formal: 0, prior: 0, incomplete: 0 };
const cwd = mkdtempSync(join(tmpdir(), "dn-matrix-"));
try {
  for (const values of vectors(3)) {
    const args = values.flatMap((v, k) =>
      v === 2 ? [] : ["--" + flags[k]![v]],
    );
    const expected = new Set(
      complete
        .filter((row) =>
          row.every((x, k) => values[k] === 2 || values[k] === x),
        )
        .map(([known, reversible, bounded, contract, core, guarantee]) =>
          !known || !reversible || core || guarantee
            ? "prior"
            : !bounded || contract
              ? "formal"
              : "direct",
        ),
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        cli,
        "route",
        "--task",
        "Task",
        ...args,
      ],
      { cwd, env: { HOME: cwd, PATH: process.env.PATH } },
    );
    const actual = JSON.parse(result.stdout.toString());
    const label = expected.size === 1 ? [...expected][0]! : "incomplete";
    const message = args.join(" ");
    assert.equal(result.exitCode, label === "incomplete" ? 2 : 0, message);
    if (label === "incomplete")
      assert.equal(actual.error, "incomplete-route-facts", message);
    else {
      assert.equal(
        actual.class,
        label === "direct" ? "direct" : "formal",
        message,
      );
      assert.equal(actual.prior_review, label === "prior", message);
    }
    counts[label]++;
  }
  console.log(JSON.stringify(counts));
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
