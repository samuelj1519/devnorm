import path from "node:path";

export const JS_FILE = /\.[cm]?[jt]sx?$/i;

function basisOf(relPath: string): string | undefined {
  const file = relPath.replace(/\\/g, "/");
  if (/[._](test|spec)\.[cm]?[jt]sx?$/i.test(file)) return "bun:test/spec";
  if (/\.[cm]?[jt]s$/.test(file)) {
    if (/(^|\/)test\//.test(file)) return "node:test directory";
    if (/(^|\/)(test|test-[^/]+|[^/]+-test)\.[cm]?[jt]s$/.test(file))
      return "node:test filename";
  }
  if (/(^|\/)(__tests__|tests)\//.test(file)) return "test directory";
  if (
    /_test\.(go|py|rs)$/.test(file) ||
    /test_.*\.py$/.test(path.basename(file))
  )
    return "language convention";
}

export function isTestFile(file: string) {
  return basisOf(file) !== undefined;
}

export function isUnguardedTestCandidate(relPath: string) {
  const file = relPath.replace(/\\/g, "/");
  if (isTestFile(file)) return false;
  return (
    /(^|\/)src\/test\//.test(file) ||
    /_spec\.rb$/i.test(file) ||
    /(Test|Tests|Spec)\.(java|kt|scala|swift|cs|php)$/i.test(file) ||
    /_test\.(php|rb|c|cpp|cc|cxx|swift|kt|java|dart|exs?)$/i.test(file) ||
    /\.(e2e|integration|int)\.[cm]?[jt]sx?$/i.test(file)
  );
}

export function discoverTests(files: Iterable<string>) {
  const guarded: { file: string; basis: string }[] = [];
  const unguarded: string[] = [];
  const runnerConfigs: string[] = [];
  for (const file of new Set(files)) {
    const basis = basisOf(file);
    if (basis) guarded.push({ file, basis });
    else if (isUnguardedTestCandidate(file)) unguarded.push(file);
    if (
      /(^|\/)(bunfig\.toml|(?:jest|vitest|playwright|node)\.config\.[^/]+)$/.test(
        file,
      )
    )
      runnerConfigs.push(file);
  }
  return { guarded, unguarded: unguarded.sort(), runnerConfigs };
}

export function runnerConfig(file: string) {
  return /(^|\/)(bunfig\.toml|package\.json)$/.test(file);
}

export function changedDiscovery(
  file: string,
  before: string | null,
  after: string | null,
) {
  if (!runnerConfig(file) || before === after) return false;
  try {
    if (path.basename(file) === "package.json") {
      const previous = JSON.parse(before ?? "{}")?.scripts?.test;
      return (
        previous !== undefined &&
        previous !== JSON.parse(after ?? "{}")?.scripts?.test
      );
    }
    const settings = (raw: string | null) => {
      const { test } = Bun.TOML.parse(raw ?? "") as {
        test?: Record<string, unknown>;
      };
      return JSON.stringify([
        test?.root,
        test?.preload,
        test?.pathIgnorePatterns,
      ]);
    };
    return settings(before) !== settings(after);
  } catch {
    return true;
  }
}
