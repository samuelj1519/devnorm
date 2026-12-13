import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildKit } from "../src/kit/build.ts";

const root = join(import.meta.dir, "..");
const source = {
  version: "1.5.0",
  dirty: false,
  sourceCommit: "a".repeat(40),
  sourceTree: "b".repeat(40),
};
const read = (file: string) => readFileSync(file, "utf8");
function sandbox() {
  const cwd = mkdtempSync(join(tmpdir(), "dn-capabilities-"));
  const state = join(cwd, "ledger");
  const env = {
    ...process.env,
    HOME: cwd,
    PATH: cwd + ":" + process.env.PATH,
    DEVNORM_STATE_DIR: state,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const run = (command: string, ...args: string[]) =>
    spawnSync(command, args, { cwd, env, encoding: "utf8" });
  return {
    cwd,
    state,
    run,
    [Symbol.dispose]: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

test("default preview and release identify the copied skill without PATH, Git, root files or ledger writes", async () => {
  using box = sandbox();
  writeFileSync(join(box.cwd, "dn"), "#!/bin/sh\ntouch old-dn\nexit 2\n", {
    mode: 0o755,
  });
  for (const buildKind of ["preview", "release"]) {
    const out = join(box.cwd, buildKind);
    if (buildKind === "preview") {
      const result = box.run(
        process.execPath,
        "--no-install",
        join(root, "scripts/kit/cli.ts"),
        "build",
        "--dirty",
        "--out",
        out,
      );
      expect(result.status, result.stderr).toBe(0);
    } else {
      await buildKit(root, { ...source, outDir: out });
    }
    const meta = JSON.parse(read(join(out, "release.json")));
    expect(meta.buildKind).toBe(buildKind);
    expect(meta.tag).toBe(buildKind === "preview" ? null : "v1.5.0");
    for (const file of ["README.md", "CONTRIBUTING.md"]) {
      const doc = read(join(out, file));
      expect(doc).not.toContain("{{");
      if (buildKind === "preview") {
        expect(doc).toMatch(/preview/i);
        expect(doc).not.toContain("v" + meta.version);
      }
    }
    const skill = join(box.cwd, buildKind + " only");
    cpSync(join(out, "skills/devnorm"), skill, { recursive: true });
    const dn = join(skill, "bin/dn");
    const file = join(skill, "capabilities.json");
    const manifest = JSON.parse(read(file));
    expect(manifest).toMatchObject({
      version: meta.version,
      protocolVersion: 1,
      buildKind,
      sourceCommit: meta.sourceCommit,
      sourceTree: meta.sourceTree,
      dirty: meta.dirty,
      dnBinarySha256: createHash("sha256")
        .update(readFileSync(dn))
        .digest("hex"),
    });
    expect(manifest.operations).toEqual(
      expect.arrayContaining([
        "route",
        "route --task-id --plan-file",
        "handoff",
        "report check",
      ]),
    );
    expect(JSON.parse(box.run(dn, "--version").stdout)).toEqual({
      ok: true,
      version: meta.version,
    });
    for (const extra of [[], ["--expect", file]]) {
      const result = box.run(dn, "capabilities", "--json", ...extra);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ ok: true, ...manifest });
    }
    expect(read(join(skill, "SKILL.md"))).toContain(
      "capabilities --json --expect",
    );
  }
  expect(existsSync(join(box.cwd, "old-dn"))).toBe(false);
  expect(existsSync(box.state)).toBe(false);
}, 20000);

test("the same version string cannot authorize a different build, incomplete manifest or modified CLI", async () => {
  using box = sandbox();
  const outDir = join(box.cwd, "out");
  const skill = join(outDir, "skills/devnorm");
  const file = join(skill, "capabilities.json");
  const dn = join(skill, "bin/dn");
  const external = join(box.cwd, "dn");
  const check = () =>
    box.run(external, "capabilities", "--json", "--expect", file);
  const built = await buildKit(root, { ...source, outDir });
  const again = await buildKit(root, source);
  expect(again.manifest).toEqual(built.manifest);
  renameSync(dn, external);
  expect(check().status).toBe(0);
  const original = read(file);
  for (const change of [
    { protocolVersion: 2 },
    { operations: ["route"] },
    { sourceCommit: "c".repeat(40) },
    { dnBinarySha256: "0".repeat(64) },
  ]) {
    writeFileSync(file, JSON.stringify({ ...JSON.parse(original), ...change }));
    const result = check();
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: "capability-mismatch",
    });
  }
  writeFileSync(file, "{");
  expect(check().status).toBe(2);
  rmSync(file);
  expect(check().status).toBe(2);
  writeFileSync(file, original);
  writeFileSync(external, read(external) + "\n");
  expect(check().status).toBe(1);
  await buildKit(root, {
    ...source,
    sourceCommit: "c".repeat(40),
    outDir: join(box.cwd, "other"),
  });
  copyFileSync(join(box.cwd, "other/skills/devnorm/bin/dn"), external);
  expect(JSON.parse(box.run(external, "--version").stdout).version).toBe(
    source.version,
  );
  expect(check().status).toBe(1);
  expect(existsSync(box.state)).toBe(false);
}, 20000);

test("host templates express invocation policy and stop without asserting runtime support", async () => {
  const kit = await buildKit(root, source);
  const text = (rel: string) =>
    new TextDecoder().decode(kit.files.get(rel)?.bytes);
  for (const name of ["adopt", "recall", "health"]) {
    const rel = "skills/devnorm-" + name;
    expect(text(rel + "/SKILL.md")).toContain("disable-model-invocation: true");
    expect(Bun.YAML.parse(text(rel + "/agents/openai.yaml"))).toEqual({
      policy: { allow_implicit_invocation: false },
    });
  }
  expect(kit.files.has("skills/devnorm/agents/openai.yaml")).toBe(false);
  expect(kit.files.has("hooks/cursor-hooks.json")).toBe(false);
  expect(JSON.parse(text("hooks/cursor/hooks.json"))).toEqual({
    version: 1,
    hooks: { stop: [{ command: "dn hook stop" }] },
  });
  expect(
    JSON.parse(text("hooks/claude-settings.json")).hooks.Stop[0].hooks[0],
  ).toEqual({ type: "command", command: "dn hook stop" });
  expect(text("README.md")).toContain("not_run");
  const legacy = await buildKit(root, { ...source, version: "1.4.0" });
  expect(legacy.files.has("skills/devnorm/capabilities.json")).toBe(false);
  expect(legacy.files.has("hooks/cursor/hooks.json")).toBe(false);
  expect(legacy.files.has("skills/devnorm-adopt/agents/openai.yaml")).toBe(
    false,
  );
});
