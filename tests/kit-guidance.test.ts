import { test, expect } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildKit } from "../src/kit/build.ts";
import { runKitEval } from "../src/eval/kit-eval.ts";

test("a longer actionable skill ships with measured growth, a shorter one missing its first check cannot ship", async () => {
  const root = join(import.meta.dir, "..");
  const dir = mkdtempSync(join(root, ".cache-guidance-"));
  try {
    for (const f of [
      "kit",
      "src",
      "spec/generated",
      "standard",
      "delivery",
      "evals",
      "vendor",
      "package.json",
      "spec.lock.json",
      "LICENSE",
      "SECURITY.md",
      "CHANGELOG.md",
      ".gitattributes",
      "THIRD_PARTY_NOTICES.md",
    ])
      cpSync(join(root, f), join(dir, f), { recursive: true });
    const options = {
      sourceCommit: "a".repeat(40),
      sourceTree: "b".repeat(40),
      version: "2.1.0",
      dirty: false,
    };
    const base = await buildKit(dir, options);
    const file = join(dir, "kit/router/SKILL.md"),
      router = readFileSync(file, "utf8");
    const extra = "\nVerify the effect at the original entrypoint.".repeat(380);
    writeFileSync(file, router + extra);
    const longer = await buildKit(dir, options);
    expect(longer.stats.tokenDelta.router).toBeGreaterThan(
      base.stats.tokenDelta.router,
    );
    expect(longer.stats.tokenDelta.reachable).toBeGreaterThan(0);
    expect(
      new TextDecoder().decode(
        longer.files.get("skills/devnorm/SKILL.md")!.bytes,
      ),
    ).toBe(router + extra);
    const report = runKitEval(dir);
    expect(report.ok).toBe(true);
    expect(report.scenarios.every((s) => s.tokenDelta > 0)).toBe(true);
    writeFileSync(file, router.replace("capabilities --json --expect", "help"));
    expect(runKitEval(dir).ok).toBe(false);
    await expect(buildKit(dir, options)).rejects.toThrow(
      "Missing guidance in router: capabilities --json --expect",
    );
    for (const condition of [
      "ok=true",
      "guard.verdict=pass",
      "checkStatus=passed",
    ]) {
      writeFileSync(file, router.replace(condition, ""));
      await expect(buildKit(dir, options)).rejects.toThrow(
        "Missing guidance in router: " + condition,
      );
    }
    writeFileSync(file, router);
    const prior = join(dir, "kit/cards/prior-review.md");
    writeFileSync(
      prior,
      readFileSync(prior, "utf8").replace(
        "dn review prior",
        "<!--dn review prior-->",
      ),
    );
    await expect(buildKit(dir, options)).rejects.toThrow(
      "Missing guidance in prior-review: dn review prior",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
