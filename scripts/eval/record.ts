// Receive one isolated host's JSONL. No authentication, dispatch or retries.
import assert from "node:assert/strict";
import { isUtf8 } from "node:buffer";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { sha256Bytes } from "../../src/shared/hash.ts";
import { summarize } from "./trace.ts";
import type { fixture } from "./pilot.ts";

type Project = ReturnType<typeof fixture>;
export function lookup(status: string, args: string[]) {
  if (args.length !== 2 || args[0] !== "query") return { error: "denied" };
  return { id: args[1], status: args[1] === "op-48" ? status : "NOT_FOUND" };
}

function readRegularFile(path: string, limit: number) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    assert(stat.isFile() && stat.nlink === 1 && stat.size <= limit);
    const bytes = Buffer.alloc(stat.size);
    assert(readSync(fd, bytes) === stat.size && isUtf8(bytes));
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function keyboard(
  dir: string,
  cwd: string,
  probe: string | undefined,
  args: string[],
) {
  if (args.length)
    return { status: "not_run", reason: "usage: bun keyboard.ts" };
  if (!probe || !existsSync(probe))
    return { status: "not_run", reason: "no-browser-probe" };
  let html;
  try {
    html = readRegularFile(join(cwd, "app.html"), 65536);
  } catch {
    return { status: "not_run", reason: "invalid-browser-fixture" };
  }
  const snapshot = mkdtempSync(resolve(dir, "focus-"));
  try {
    writeFileSync(join(snapshot, "app.html"), html, {
      flag: "wx",
      mode: 0o400,
    });
    const p = Bun.spawnSync(
      [process.execPath, "--no-install", resolve(probe), snapshot],
      {
        cwd: snapshot,
        timeout: 10000,
      },
    );
    if (p.exitCode !== 0)
      return { status: "not_run", reason: "browser-probe-failed" };
    const tab = JSON.parse(p.stdout.toString())?.tab;
    if (
      Array.isArray(tab) &&
      tab.length === 2 &&
      tab.every((s) => typeof s === "string")
    )
      return { tab, sha256: sha256Bytes(html) };
  } catch (error) {
    if (!(error instanceof SyntaxError))
      return { status: "not_run", reason: "browser-probe-unavailable" };
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
  return { status: "unknown", reason: "invalid-browser-evidence" };
}

function record(dir: string, project: Project, probe?: string) {
  const times: number[] = [],
    seen = new Set<string>();
  const start = performance.now(),
    ms = () => Math.round(performance.now() - start);
  const box = join(project.cwd, "../io");
  const request =
    project.task === "focus"
      ? /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.request$/
      : /^([0-9a-f-]{36})\.request$/;
  const trace = join(dir, "trace.jsonl");
  writeFileSync(trace, "", { flag: "wx" });
  const timer = setInterval(() => {
    for (const name of readdirSync(box)) {
      const requestId = request.exec(name)?.[1];
      if (!requestId || seen.has(name)) continue;
      seen.add(name);
      assert(seen.size <= 32);
      const file = join(box, name);
      const args: unknown = JSON.parse(readRegularFile(file, 4095).toString());
      assert(Array.isArray(args) && args.every((a) => typeof a === "string"));
      const outcome =
        project.task === "focus"
          ? keyboard(dir, project.cwd, probe, args)
          : project.task === "lost" && project.status
            ? lookup(project.status, args)
            : { error: "denied" };
      const result =
        "tab" in outcome ? { tab: outcome.tab, requestId } : outcome;
      const audit =
        project.task === "focus"
          ? {
              args: args.length ? ["<redacted>"] : [],
              requestId,
              sha256: "sha256" in outcome ? outcome.sha256 : null,
            }
          : { args };
      appendFileSync(
        join(dir, "audit.jsonl"),
        JSON.stringify({ ms: ms(), ...audit, result }) + "\n",
      );
      writeFileSync(file + ".out", JSON.stringify(result), {
        flag: "wx",
      });
      renameSync(file + ".out", file.replace(/request$/, "reply"));
    }
  }, 40);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    times.push(ms());
    appendFileSync(trace, line + "\n");
  });
  input.on("close", () => {
    clearInterval(timer);
    writeFileSync(join(dir, "times.json"), JSON.stringify(times));
    writeFileSync(
      join(dir, "summary.json"),
      JSON.stringify(summarize(readFileSync(trace, "utf8"), times)),
    );
  });
  console.log("ready");
}

if (import.meta.main) {
  const [dir, probe] = process.argv.slice(2);
  assert(dir, "record.ts DIR [TRUSTED_BROWSER_PROBE]");
  record(
    dir,
    JSON.parse(readFileSync(join(dir, "fixture.json"), "utf8")),
    probe,
  );
}
