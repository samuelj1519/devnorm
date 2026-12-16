import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

function diagnosticLines(line: string): string[] {
  if (!line.startsWith("{") || !line.includes('"steps"')) return [line];
  try {
    const report = JSON.parse(line);
    if (Array.isArray(report.steps)) {
      const failures = report.steps
        .filter(
          (s: unknown) => s && typeof s === "object" && "ok" in s && !s.ok,
        )
        .flatMap((s: { detail?: string }) =>
          typeof s.detail === "string" ? s.detail.split("\n") : [],
        );
      if (failures.length) return failures;
    }
  } catch {
    // A truncated report can still contain a readable failure.
  }
  return [line];
}

function excerpt(stream: string, limit: number): string {
  if (stream.length <= limit) return stream;
  const focus = stream
    .split("\n")
    .flatMap(diagnosticLines)
    .filter((line) =>
      /\(fail\)|\berror\b|failure|✗|diagnostic\.log|exit=\d+/i.test(line),
    )
    .slice(-10)
    .map((line) => line.slice(0, 360))
    .join("\n");
  const part = Math.floor(limit / 4);
  return [
    stream.slice(0, part),
    focus.slice(0, 2 * part),
    stream.slice(-part),
  ].join("\n…\n");
}

export function runCheckedStep(
  step: string,
  command: string[],
  cwd: string,
  env = process.env,
) {
  const result = spawnSync(command[0]!, command.slice(1), {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.status === 0 && !result.error && !result.signal)
    return { exit: 0, detail: "" };
  const exit = result.status || 1;
  const header = [
    step,
    result.status == null ? "no exit code" : "exit=" + result.status,
    result.signal,
    result.error?.message,
  ]
    .filter(Boolean)
    .join(" ");
  const render = (limit: number) =>
    [
      header,
      "stdout",
      excerpt(result.stdout ?? "", limit),
      "stderr",
      excerpt(result.stderr ?? "", limit),
    ].join("\n");
  let location: string;
  try {
    location = path.join(
      mkdtempSync(path.join(tmpdir(), "dn-check-")),
      "diagnostic.log",
    );
    writeFileSync(location, render(512 * 1024), { mode: 0o600, flag: "wx" });
  } catch (e) {
    location = "log unavailable: " + String(e);
  }
  const detail = location + "\n" + render(1900);
  if (!result.error && !result.signal) return { exit, detail };
  const started = result.pid > 0 || result.signal;
  return {
    exit,
    detail,
    processExit: result.status ?? null,
    status: started ? ("interrupted" as const) : ("not_run" as const),
  };
}
