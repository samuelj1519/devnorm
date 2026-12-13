import { classify } from "../src/kit/release-git.ts";
import { buildKit } from "../src/kit/build.ts";
import { join } from "node:path";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  isValidBoundReleaseAttestation as valid,
  type VerifyAttestation,
} from "../src/kit/verify.ts";

const required = [
  "check:standard",
  "check:test-guard",
  "cards:freshness",
  "build:assertions",
  "typecheck",
  "format:check",
  "tests",
];
const steps = required.map((id) => ({ id, ok: true, exit: 0, elapsedMs: 1 }));
const sourceCommit = "a".repeat(40),
  tree = "b".repeat(40),
  version = "1.4.2",
  toolchainLockHash = "c".repeat(64),
  buildHash = "d".repeat(64),
  base = "e".repeat(40);
const expected = {
  expectedCommit: sourceCommit,
  expectedTree: tree,
  expectedVersion: version,
  expectedBuildHash: buildHash,
  expectedToolchainLockHash: toolchainLockHash,
};
function receipt(
  guardBase?: string,
  suffix = guardBase ? "full:" + guardBase : "full",
): VerifyAttestation {
  const key = createHash("sha256")
    .update([sourceCommit, tree, version, toolchainLockHash, suffix].join(":"))
    .digest("hex");
  return {
    schemaVersion: 2,
    sourceCommit,
    tree,
    version,
    toolchainLockHash,
    guardBase,
    buildHash,
    key,
    steps,
    ok: true,
    cached: false,
    cleanWorkingTree: true,
    elapsedMs: 1,
    createdAt: "2026-01-01T00:00:00Z",
  };
}
test("attestation rejects contradictory, repeated or missing required steps in either order", () => {
  for (const guard of [undefined, base]) {
    const att = receipt(guard);
    expect(valid({ ...att, steps: steps.toReversed() }, expected)).toBe(true);
    for (const step of steps) {
      const other = steps.filter((s) => s !== step);
      for (const extra of [step, { ...step, ok: false }, { ...step, exit: 1 }])
        for (const order of [
          [extra, ...steps],
          [...steps, extra],
          [extra, ...other],
        ]) {
          const shouldPass = order.length === steps.length && extra === step;
          expect(
            valid({ ...att, steps: order }, expected),
            JSON.stringify([guard, extra, order]),
          ).toBe(shouldPass);
        }
      expect(valid({ ...att, steps: other }, expected)).toBe(false);
    }
  }
});
test("attestation schema must match the supported version", () => {
  for (const schemaVersion of [2, 1, 0, 3, undefined, "2"])
    expect(
      valid({ ...receipt(), schemaVersion } as VerifyAttestation, expected),
    ).toBe(schemaVersion === 2);
});
test("attestation binds full key to declared and required base", () => {
  for (const guard of [undefined, base])
    for (const expectedGuardBase of [undefined, base, sourceCommit])
      for (const mode of [
        "full",
        "full:" + base,
        "full:" + sourceCommit,
        "affected",
        "full:no-format",
      ]) {
        const ok =
          mode === (guard ? "full:" + guard : "full") &&
          (!expectedGuardBase || expectedGuardBase === guard);
        expect(
          valid(receipt(guard, mode), { ...expected, expectedGuardBase }),
          JSON.stringify([guard, expectedGuardBase, mode]),
        ).toBe(ok);
      }
});

test("attestation binds all candidate fields even for a same-tree commit", () => {
  for (const [field, value] of Object.entries(expected)) {
    const altered = {
      ...expected,
      [field]: field === "expectedVersion" ? "1.4.3" : "9".repeat(value.length),
    };
    expect(valid(receipt(base), altered), field).toBe(false);
  }
  for (const change of [
    { treeOnly: true },
    { cleanWorkingTree: false },
    { ok: false },
    { buildHash: "" },
  ])
    expect(
      valid({ ...receipt(base), ...change }, expected),
      JSON.stringify(change),
    ).toBe(false);
});

test("readback confirms only a complete tuple and preserves unknown or conflict", () => {
  const old = "old",
    head = "head",
    object = "tag";
  for (const main of [old, null])
    for (const remoteMain of [null, old, head, "other"])
      for (const remoteTag of [null, object, "other"])
        for (const remoteTagPeeled of [null, head, "other"])
          for (const outcome of [
            "unknown",
            "conflict",
            "incomplete",
          ] as const) {
            const seen = {
              remote: "origin",
              remoteMain,
              remoteTag,
              remoteTagPeeled,
              outcome,
              observedState:
                remoteMain && remoteTag && remoteTagPeeled
                  ? ("complete" as const)
                  : ("missing" as const),
              expectedCommit: "",
              expectedTagObject: "",
            };
            const actual = classify(seen, head, object, {
              main,
              tag: null,
              peeled: null,
            });
            const tuple = JSON.stringify([
              remoteMain,
              remoteTag,
              remoteTagPeeled,
            ]);
            const wanted =
              outcome !== "incomplete"
                ? outcome
                : tuple === JSON.stringify([head, object, head])
                  ? "confirmed"
                  : tuple === JSON.stringify([main, null, null])
                    ? "incomplete"
                    : "conflict";
            expect(actual.outcome, JSON.stringify([main, tuple, outcome])).toBe(
              wanted,
            );
          }
});

const root = join(import.meta.dir, "..");
const projection = {
  dirty: false,
  sourceCommit,
  sourceTree: tree,
  prebundledDn: Buffer.from("fixture"),
};
test("projection binds source metadata only after the historical v1.4.0 boundary", async () => {
  for (const minor of [0, 1, 2, 4, 5])
    for (const patch of [0, 1]) {
      const version = `1.${minor}.${patch}`;
      const legacy = minor < 4 || (minor === 4 && patch === 0);
      const one = await buildKit(root, { ...projection, version });
      const two = await buildKit(root, {
        ...projection,
        version,
        sourceCommit: base,
      });
      expect(one.buildHash === two.buildHash, version).toBe(legacy);
      const manifest = JSON.parse(
        new TextDecoder().decode(one.files.get("release.json")!.bytes),
      );
      expect(manifest.projectionVersion ?? 1, version).toBe(legacy ? 1 : 2);
    }
});

test("preview replacement preserves unmanaged entries at every generated depth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dn-preview-"));
  try {
    const outDir = join(dir, "out");
    const build = () => buildKit(root, { ...projection, outDir });
    mkdirSync(outDir);
    const note = join(outDir, "notes");
    writeFileSync(note, "original");
    await expect(build()).rejects.toThrow("unmanaged");
    expect(readFileSync(note, "utf8")).toBe("original");
    rmSync(note);
    await build();
    for (const depth of [
      "",
      "skills",
      "skills/devnorm",
      "skills/devnorm/cards",
    ])
      for (const link of [true, false]) {
        const extra = join(outDir, depth, "笔记.txt");
        if (link) symlinkSync(join(outDir, "release.json"), extra);
        else writeFileSync(extra, "keep");
        const before = readFileSync(extra);
        await expect(build()).rejects.toThrow("extra file");
        expect(readFileSync(extra)).toEqual(before);
        rmSync(extra);
      }
    expect((await build()).files.size).toBeGreaterThan(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
