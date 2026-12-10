import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

const FALLBACK_GIT_PATHS = [
  process.env.GIT_BIN,
  "/opt/homebrew/bin/git",
  "/usr/local/bin/git",
  "/usr/bin/git",
].filter((p): p is string => Boolean(p));

let cachedGitBin: string | null = null;

/**
 * Resolve git binary robustly without failing on Bun.which("git") sandbox cwd bugs.
 */
export function resolveGitBin(): string {
  if (cachedGitBin) return cachedGitBin;
  for (const candidate of FALLBACK_GIT_PATHS) {
    if (existsSync(candidate)) {
      cachedGitBin = candidate;
      return candidate;
    }
  }
  const probe = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (probe.status === 0) {
    cachedGitBin = "git";
    return "git";
  }
  throw new Error(
    "Existing Git is required; nothing is installed automatically.",
  );
}

export function git(
  args: string[],
  opts: {
    cwd?: string;
    input?: string | Uint8Array;
    env?: NodeJS.ProcessEnv;
  } = {},
): ExecResult {
  const res = spawnSync(resolveGitBin(), args, {
    cwd: opts.cwd,
    input: opts.input,
    env: opts.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? String(res.error) : ""),
  };
}

export function gitOrThrow(
  args: string[],
  opts: {
    cwd?: string;
    input?: string | Uint8Array;
    env?: NodeJS.ProcessEnv;
  } = {},
): string {
  const r = git(args, opts);
  if (r.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`,
    );
  }
  return r.stdout;
}

export function gitBuffer(
  args: string[],
  opts: { cwd?: string; input?: Buffer | Uint8Array } = {},
): Buffer {
  const res = spawnSync(resolveGitBin(), args, {
    cwd: opts.cwd,
    input: opts.input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if ((res.status ?? 1) !== 0) {
    const err = res.stderr
      ? res.stderr.toString("utf8").trim()
      : String(res.error ?? "unknown");
    throw new Error(
      `git ${args.join(" ")} failed (exit ${res.status}): ${err}`,
    );
  }
  return res.stdout ?? Buffer.alloc(0);
}

export function getHeadCommit(cwd: string): string {
  return gitOrThrow(["rev-parse", "HEAD"], { cwd }).trim();
}

export function getHeadTree(cwd: string): string {
  return gitOrThrow(["rev-parse", "HEAD^{tree}"], { cwd }).trim();
}

export function getStagedTree(cwd: string): string {
  const wt = git(["write-tree"], { cwd });
  if (wt.code === 0 && wt.stdout.trim()) {
    return wt.stdout.trim();
  }
  // Read-only sandbox fallback (no `.git/index.lock` write required):
  // when staged index is empty, equals HEAD^{tree}; otherwise deterministic hash of HEAD^{tree} + staged diff.
  const headTree = getHeadTree(cwd);
  const cachedDiff = git(["diff", "--cached", "--binary"], { cwd });
  if (cachedDiff.code === 0 && cachedDiff.stdout === "") {
    return headTree;
  }
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  return createHash("sha256")
    .update(headTree)
    .update("\0")
    .update(cachedDiff.stdout)
    .digest("hex");
}

export function isCleanWorkingTree(cwd: string): boolean {
  return gitOrThrow(["status", "--porcelain"], { cwd }).trim() === "";
}
