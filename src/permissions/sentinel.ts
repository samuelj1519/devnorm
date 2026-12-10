import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { git, gitOrThrow } from "../shared/git.ts";

export const SENTINEL_PUSH_URL =
  "file:///nonexistent/push-disabled-during-agent-run";

interface SentinelState {
  remote: string;
  previousPushUrl: string | null;
  installedAt: string;
}

function stateFilePath(stateDir: string): string {
  return path.join(stateDir, "push-sentinel.json");
}

function defaultStateDir(repoDir: string): string {
  if (process.env.DEVNORM_STATE_DIR) {
    return path.resolve(process.env.DEVNORM_STATE_DIR);
  }
  const gitDir = gitOrThrow(["rev-parse", "--git-dir"], {
    cwd: repoDir,
  }).trim();
  const absGitDir = path.isAbsolute(gitDir)
    ? gitDir
    : path.join(repoDir, gitDir);
  return path.join(absGitDir, "devnorm-sentinel");
}

export function installPushSentinel(
  repoDir: string,
  opts: { remote?: string | undefined; stateDir?: string | undefined } = {},
): { ok: true; remote: string; sentinelUrl: string; stateFile: string } {
  const remote = opts.remote ?? "origin";
  const stateDir = opts.stateDir ?? defaultStateDir(repoDir);
  const sFile = stateFilePath(stateDir);
  if (existsSync(sFile)) {
    throw new Error(
      `Push sentinel already installed at ${sFile}. Run remove before reinstalling.`,
    );
  }
  const current = git(["config", "--get", `remote.${remote}.pushurl`], {
    cwd: repoDir,
  });
  const previousPushUrl = current.code === 0 ? current.stdout.trim() : null;

  mkdirSync(stateDir, { recursive: true });
  const state: SentinelState = {
    remote,
    previousPushUrl,
    installedAt: new Date().toISOString(),
  };
  writeFileSync(sFile, JSON.stringify(state, null, 2) + "\n", "utf8");
  gitOrThrow(["remote", "set-url", "--push", remote, SENTINEL_PUSH_URL], {
    cwd: repoDir,
  });
  return { ok: true, remote, sentinelUrl: SENTINEL_PUSH_URL, stateFile: sFile };
}

export function guardPushSentinel(
  repoDir: string,
  opts: { stateDir?: string | undefined } = {},
): { ok: boolean; reason?: string; actualPushUrl?: string } {
  const stateDir = opts.stateDir ?? defaultStateDir(repoDir);
  const sFile = stateFilePath(stateDir);
  if (!existsSync(sFile)) {
    return { ok: false, reason: "sentinel-not-installed" };
  }
  const state = JSON.parse(readFileSync(sFile, "utf8")) as SentinelState;
  const current = git(["config", "--get", `remote.${state.remote}.pushurl`], {
    cwd: repoDir,
  });
  const actual = current.code === 0 ? current.stdout.trim() : "";
  if (actual !== SENTINEL_PUSH_URL) {
    return { ok: false, reason: "sentinel-tampered", actualPushUrl: actual };
  }
  return { ok: true, actualPushUrl: actual };
}

export function removePushSentinel(
  repoDir: string,
  opts: { stateDir?: string | undefined } = {},
): { ok: true; restored: string | null } {
  const stateDir = opts.stateDir ?? defaultStateDir(repoDir);
  const sFile = stateFilePath(stateDir);
  if (!existsSync(sFile)) {
    return { ok: true, restored: null };
  }
  const state = JSON.parse(readFileSync(sFile, "utf8")) as SentinelState;
  if (state.previousPushUrl) {
    gitOrThrow(
      ["remote", "set-url", "--push", state.remote, state.previousPushUrl],
      { cwd: repoDir },
    );
  } else {
    git(["config", "--unset", `remote.${state.remote}.pushurl`], {
      cwd: repoDir,
    });
  }
  rmSync(sFile, { force: true });
  return { ok: true, restored: state.previousPushUrl };
}
