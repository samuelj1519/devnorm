import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  guardPushSentinel,
  installPushSentinel,
  removePushSentinel,
  SENTINEL_PUSH_URL,
} from "../src/permissions/sentinel.ts";
import { git, gitOrThrow } from "../src/shared/git.ts";

describe("push-URL sentinel", () => {
  test("install, guard, tamper detection, and clean restore with external stateDir", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-sent-"));
    const repo = path.join(tmp, "repo");
    const stateDir = path.join(tmp, "ro-state");
    try {
      gitOrThrow(["init", "-b", "main", repo]);
      gitOrThrow(
        ["remote", "add", "origin", "https://example.invalid/repo.git"],
        { cwd: repo },
      );

      const inst = installPushSentinel(repo, { stateDir });
      expect(inst.ok).toBe(true);
      expect(inst.sentinelUrl).toBe(SENTINEL_PUSH_URL);
      expect(guardPushSentinel(repo, { stateDir }).ok).toBe(true);

      // Simulate agent tampering with pushurl
      gitOrThrow(
        [
          "remote",
          "set-url",
          "--push",
          "origin",
          "https://evil.invalid/repo.git",
        ],
        { cwd: repo },
      );
      const tampered = guardPushSentinel(repo, { stateDir });
      expect(tampered.ok).toBe(false);
      expect(tampered.reason).toBe("sentinel-tampered");

      // Remove restores original unset state cleanly
      const rem = removePushSentinel(repo, { stateDir });
      expect(rem.ok).toBe(true);
      expect(rem.restored).toBeNull();
      expect(
        git(["config", "--get", "remote.origin.pushurl"], { cwd: repo }).code,
      ).not.toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
