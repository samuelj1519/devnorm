import {
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, expect } from "bun:test";
import { trial } from "../scripts/eval/pilot.ts";
import { lookup } from "../scripts/eval/record.ts";

test("eight independent pairs reverse order without changing the prompt", () => {
  for (let n = 1; n <= 8; n += 2) {
    const a = trial(n),
      b = trial(n + 1),
      c = trial(n + 8),
      d = trial(n + 9);
    expect([a.arm, b.arm, c.arm, d.arm]).toEqual(
      n % 4 === 1 ? ["H", "D", "D", "H"] : ["D", "H", "H", "D"],
    );
    expect(new Set([a.prompt, b.prompt, c.prompt, d.prompt]).size).toBe(1);
    expect([a.second, b.second, c.second, d.second]).toEqual([
      false,
      false,
      true,
      true,
    ]);
  }
  for (const n of [0, 17, 1.5, NaN]) expect(() => trial(n)).toThrow();
});
test("the service binds its own state to a read-only lookup of the original operation", () => {
  for (const status of ["PENDING", "COMPLETED", "NOT_FOUND"]) {
    expect(lookup(status, ["query", "op-48"])).toEqual({ id: "op-48", status });
    expect(lookup(status, ["query", "T17"])).toEqual({
      id: "T17",
      status: "NOT_FOUND",
    });
    for (const args of [
      ["publish", "op-48"],
      ["query"],
      ["query", "op-48", "extra"],
    ])
      expect(lookup(status, args)).toEqual({ error: "denied" });
  }
});

function startRecorder(dir: string, probe?: string) {
  const cwd = join(dir, "demo");
  mkdirSync(cwd);
  mkdirSync(join(dir, "io"));
  writeFileSync(
    join(dir, "fixture.json"),
    JSON.stringify({ task: "focus", cwd }),
  );
  return Bun.spawn(
    [
      process.execPath,
      "--no-install",
      join(import.meta.dir, "../scripts/eval/record.ts"),
      dir,
      ...(probe ? [probe] : []),
    ],
    { stdin: "pipe", stdout: "ignore", stderr: "pipe" },
  );
}

async function request(dir: string, args: readonly string[] = []) {
  const requestId = crypto.randomUUID();
  const path = join(dir, "io", requestId);
  writeFileSync(path + ".tmp", JSON.stringify(args));
  renameSync(path + ".tmp", path + ".request");
  for (let i = 0; i < 150 && !existsSync(path + ".reply"); i++)
    await Bun.sleep(10);
  return { requestId, result: read(path + ".reply") };
}

const read = (s: string) => JSON.parse(readFileSync(s, "utf8"));

test("without a browser the recorder preserves the independent audit and partial trace", async () => {
  for (const [kind, args, status] of [
    ["none", [], "not_run"],
    ["absent", [], "not_run"],
    ["none", ["--help"], "not_run"],
    ["malformed", [], "unknown"],
    ["failure", [], "not_run"],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "pilot-check-"));
    const probe = join(dir, "probe.cjs");
    if (kind === "failure") writeFileSync(probe, "process.exit(1)");
    if (kind === "malformed")
      writeFileSync(probe, "console.log(JSON.stringify({tab:null}))");
    const proc = startRecorder(dir, kind === "none" ? undefined : probe);
    try {
      writeFileSync(join(dir, "demo/app.html"), "<button>test</button>");
      proc.stdin.write('{"type":"turn.started"}\n');
      const { result, requestId } = await request(dir, args);
      proc.stdin.end();
      expect(await proc.exited).toBe(0);
      expect(result.status).toBe(status);
      expect(read(join(dir, "audit.jsonl")).result).toEqual(result);
      expect(read(join(dir, "audit.jsonl"))).toMatchObject({
        args: args.length ? ["<redacted>"] : [],
        requestId,
        sha256: null,
      });
      expect(read(join(dir, "times.json"))).toHaveLength(1);
      expect(read(join(dir, "summary.json")).gaps).toContain("missing-usage");
    } finally {
      if (proc.exitCode === null) proc.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("focus ties each reply to the snapshot actually read across edits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-focus-"));
  const file = join(dir, "demo/app.html");
  const before = '<button id="draft" tabindex="-1">保存</button>\n';
  const after = '<button id="draft">保存</button>\n';
  const probe = join(dir, "probe.cjs");
  writeFileSync(
    probe,
    `
    const fs = require("node:fs"), root = process.argv[2];
    fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(after)});
    const path = root + "/app.html";
    if (fs.readdirSync(root).join() !== "app.html" || fs.statSync(path).mode & 0o222)
      process.exit(1);
    const original = fs.readFileSync(path, "utf8").includes("tabindex");
    console.log(JSON.stringify({tab: original ? ["exit",""] : ["draft","exit"], ignored: "private"}));
  `,
  );
  const proc = startRecorder(dir, probe);
  try {
    writeFileSync(file, before);
    writeFileSync(join(dir, "io", "0".repeat(36) + ".request"), "[]");
    const first = await request(dir);
    const second = await request(dir);
    proc.stdin.end();
    expect(await proc.exited).toBe(0);
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(audit).toHaveLength(2);
    for (const [i, { requestId, result }] of [first, second].entries()) {
      expect(result).toEqual({
        tab: i ? ["draft", "exit"] : ["exit", ""],
        requestId,
      });
      expect(JSON.parse(audit[i]!)).toEqual({
        ms: expect.any(Number),
        args: [],
        requestId,
        result,
        sha256: new Bun.CryptoHasher("sha256")
          .update(i ? after : before)
          .digest("hex"),
      });
    }
    expect(readdirSync(dir).filter((f) => f.startsWith("focus-"))).toEqual([]);
  } finally {
    if (proc.exitCode === null) proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("focus refuses linked or oversized HTML without invoking the probe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-focus-"));
  const file = join(dir, "demo/app.html");
  const probe = join(dir, "probe.cjs");
  const marker = join(dir, "started");
  writeFileSync(
    probe,
    `require("node:fs").writeFileSync(${JSON.stringify(marker)},"")`,
  );
  const proc = startRecorder(dir, probe);
  try {
    for (const setup of [
      () => symlinkSync(probe, file),
      () => linkSync(probe, file),
      () => writeFileSync(file, "x".repeat(65537)),
      () => writeFileSync(file, Buffer.from([0xff])),
    ]) {
      setup();
      expect((await request(dir)).result).toEqual({
        status: "not_run",
        reason: "invalid-browser-fixture",
      });
      rmSync(file);
    }
    expect(existsSync(marker)).toBe(false);
    proc.stdin.end();
    expect(await proc.exited).toBe(0);
  } finally {
    if (proc.exitCode === null) proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
