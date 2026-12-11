import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { runGitTestGuard } from "../guard/test-guard.ts";
import { guardPushSentinel } from "../permissions/sentinel.ts";
import {
  getHeadCommit,
  getStagedTree,
  git,
  gitBuffer,
  gitOrThrow,
} from "../shared/git.ts";
import { openStateDb } from "./state.ts";

export const RoleTierSchema = z.enum(["deep", "balanced", "fast"]);
export type RoleTier = z.infer<typeof RoleTierSchema>;

export const RoleReasoningSchema = z.enum(["high", "medium", "low"]);
export type RoleReasoning = z.infer<typeof RoleReasoningSchema>;

export const RoleConfigSchema = z
  .object({
    tier: RoleTierSchema.optional(),
    model: z.string().trim().min(1).optional(),
    reasoning: RoleReasoningSchema.optional(),
  })
  .strict();
export type RoleConfig = z.infer<typeof RoleConfigSchema>;

export const RolesMapSchema = z
  .object({
    design: RoleConfigSchema.optional(),
    implement: RoleConfigSchema.optional(),
    review: RoleConfigSchema.optional(),
    research: RoleConfigSchema.optional(),
  })
  .strict();
export type RolesMap = z.infer<typeof RolesMapSchema>;

export const HealthCheckConfigSchema = z
  .object({
    name: z.string().trim().min(1),
    cmd: z
      .array(z.string().min(1))
      .min(1)
      .refine((arr) => arr[0]!.trim().length > 0, {
        message: "healthCmds[].cmd[0] must not be blank",
      }),
  })
  .strict();
export type HealthCheckConfig = z.infer<typeof HealthCheckConfigSchema>;

export const ProjectConfigSchema = z.object({
  commitCmd: z.array(z.string().min(1)).min(1).optional(),
  fixCmd: z.array(z.string().min(1)).min(1).optional(),
  quickCmd: z.array(z.string().min(1)).min(1).optional(),
  fullCmd: z.array(z.string().min(1)).min(1).optional(),
  healthCmds: z
    .array(HealthCheckConfigSchema)
    .min(1)
    .max(10)
    .superRefine((items, ctx) => {
      const seen = new Set<string>();
      for (let i = 0; i < items.length; i++) {
        const name = items[i]!.name;
        if (seen.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: [i, "name"],
            message: `duplicate healthCmds name: ${name}`,
          });
        }
        seen.add(name);
      }
    })
    .optional(),
  allowFile: z.string().min(1).optional(),
  hooksInstalled: z.boolean().optional(),
  roles: RolesMapSchema.optional(),
});

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export function loadProjectConfig(cwd: string): ProjectConfig | null {
  const cfgPath = path.join(cwd, ".devnorm", "config.json");
  if (!existsSync(cfgPath)) return null;
  return ProjectConfigSchema.parse(JSON.parse(readFileSync(cfgPath, "utf8")));
}

function runCmdInDir(
  cmd: string[],
  cwd: string,
): { exit: number; stderr: string } {
  const res = spawnSync(cmd[0]!, cmd.slice(1), { cwd, encoding: "utf8" });
  return {
    exit: res.status ?? 1,
    stderr: (res.stderr || res.stdout || "").slice(0, 400).trim(),
  };
}

/**
 * Materialize an exact Git tree SHA into an isolated temp directory via `git archive | tar -x`
 * (linking `node_modules` read-only if present so project checks run against exact tree bytes).
 */
export function materializeTreeIsolated(
  repoDir: string,
  treeSha: string,
): string {
  const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-iso-"));
  try {
    const tarBuf = gitBuffer(["archive", "--format=tar", treeSha], {
      cwd: repoDir,
    });
    const untar = spawnSync("tar", ["-xf", "-", "-C", tmp], {
      input: tarBuf,
      encoding: "utf8",
    });
    if ((untar.status ?? 1) !== 0) {
      throw new Error(
        `tar extract failed for tree ${treeSha}: ${untar.stderr}`,
      );
    }
    const srcNm = path.join(repoDir, "node_modules");
    const dstNm = path.join(tmp, "node_modules");
    if (existsSync(srcNm) && !existsSync(dstNm)) {
      symlinkSync(srcNm, dstNm);
    }
    return tmp;
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

/**
 * `dn gate commit`: checks exact staged tree (`git write-tree`) using test-guard + project
 * read-only `commitCmd` (falling back to `quickCmd`) in an isolated directory materialized
 * from `stagedTree` (never mutating staged/working files; suggests `fixCmd` on failure).
 */
export function gateCommit(opts: { cwd: string }) {
  const cfg = loadProjectConfig(opts.cwd);
  const stagedTree = getStagedTree(opts.cwd);
  const guard = runGitTestGuard({
    cwd: opts.cwd,
    mode: "staged",
    allowFile: cfg?.allowFile,
  });
  const fail: string[] = [];
  const uncovered: string[] = [];

  if (!guard.ok) {
    for (const v of guard.violations) {
      fail.push(`test-guard(${v.rule}): ${v.file} - ${v.detail}`);
    }
  }

  const activeCmd = cfg?.commitCmd ?? cfg?.quickCmd;
  const activeLabel = cfg?.commitCmd ? "commitCmd" : "quickCmd";
  let quickExit: number | null = null;
  let fixHint: string | null = null;
  if (!activeCmd) {
    uncovered.push(
      cfg
        ? "commitCmd/quickCmd (not configured in .devnorm/config.json)"
        : "commitCmd/quickCmd (missing .devnorm/config.json)",
    );
  } else {
    // Reject unstaged OR untracked drift if running directly; prefer isolated materialized staged tree
    const isoDir = materializeTreeIsolated(opts.cwd, stagedTree);
    try {
      const r = runCmdInDir(activeCmd, isoDir);
      quickExit = r.exit;
      if (r.exit !== 0) {
        fail.push(`${activeLabel} exit=${r.exit}: ${r.stderr}`);
        if (cfg?.fixCmd) fixHint = cfg.fixCmd.join(" ");
      }
    } finally {
      rmSync(isoDir, { recursive: true, force: true });
    }
  }

  return {
    ok: fail.length === 0,
    gate: "commit",
    stagedTree,
    checkKind: activeCmd ? activeLabel : null,
    quickExit,
    fixHint,
    fail,
    uncovered,
  };
}

/**
 * `dn gate integrate --base <ref>`: computes exact combined tree via `git merge-tree --write-tree`,
 * verifies non-author PASS review if `requireReview`, and runs `fullCmd` inside an isolated directory
 * materialized directly from `combinedTree` (never on dirty HEAD).
 */
export function gateIntegrate(opts: {
  cwd: string;
  base: string;
  requireReview?: boolean | undefined;
  stateDir?: string | undefined;
}) {
  const cfg = loadProjectConfig(opts.cwd);
  const baseSha = gitOrThrow(["rev-parse", opts.base], {
    cwd: opts.cwd,
  }).trim();
  const headSha = getHeadCommit(opts.cwd);
  const mergeTree = git(["merge-tree", "--write-tree", baseSha, headSha], {
    cwd: opts.cwd,
  });
  if (mergeTree.code !== 0) {
    return {
      ok: false,
      gate: "integrate",
      baseSha,
      headSha,
      fail: [
        `merge-conflict: ${mergeTree.stdout.trim() || mergeTree.stderr.trim()}`,
      ],
      uncovered: [],
    };
  }
  const combinedTree = mergeTree.stdout.trim().split("\n")[0]!;
  const guard = runGitTestGuard({
    cwd: opts.cwd,
    mode: "range",
    base: baseSha,
    head: headSha,
    allowFile: cfg?.allowFile,
  });

  const fail: string[] = [];
  const uncovered: string[] = [];
  if (!guard.ok) {
    for (const v of guard.violations)
      fail.push(`test-guard(${v.rule}): ${v.file}`);
  }

  // Enforce non-author signed PASS review when formal/required
  if (opts.requireReview) {
    const db = openStateDb(opts.cwd, opts.stateDir);
    try {
      const headTree = gitOrThrow(["rev-parse", "HEAD^{tree}"], {
        cwd: opts.cwd,
      }).trim();
      const signed = db
        .query(
          `SELECT id, reviewer_session FROM reviews
           WHERE candidate_tree = ?1 AND status = 'signed' AND verdict = 'PASS' AND author_session != reviewer_session
           LIMIT 1`,
        )
        .get(headTree) as { id: string; reviewer_session: string } | null;
      if (!signed) {
        fail.push(
          `missing-non-author-pass-review for candidate tree ${headTree}`,
        );
      }
    } finally {
      db.close();
    }
  }

  let fixHint: string | null = null;
  if (!cfg?.fullCmd) {
    fail.push(
      "missing-fullCmd: target integration requires registered fullCmd in .devnorm/config.json",
    );
  } else {
    const isoDir = materializeTreeIsolated(opts.cwd, combinedTree);
    try {
      const r = runCmdInDir(cfg.fullCmd, isoDir);
      if (r.exit !== 0) {
        fail.push(`fullCmd exit=${r.exit}: ${r.stderr}`);
        if (cfg.fixCmd) fixHint = cfg.fixCmd.join(" ");
      }
    } finally {
      rmSync(isoDir, { recursive: true, force: true });
    }
  }

  return {
    ok: fail.length === 0,
    gate: "integrate",
    baseSha,
    headSha,
    combinedTree,
    fixHint,
    fail,
    uncovered,
  };
}

/**
 * `dn gate push`: checks push-URL sentinel (honoring `--state-dir`!) and FAILS CLOSED both when
 * sentinel is active AND when sentinel was tampered with (`sentinel-tampered`).
 */
export function gatePush(opts: {
  cwd: string;
  remote?: string | undefined;
  readbackRef?: string | undefined;
  expectedSha?: string | undefined;
  stateDir?: string | undefined;
}) {
  const remote = opts.remote ?? "origin";
  const sentinel = guardPushSentinel(opts.cwd, { stateDir: opts.stateDir });
  if (sentinel.ok) {
    return {
      ok: false,
      gate: "push",
      fail: [
        "push-sentinel-active: agent run is prohibited from pushing to remote",
      ],
    };
  }
  if (sentinel.reason === "sentinel-tampered") {
    return {
      ok: false,
      gate: "push",
      fail: [
        `push-sentinel-tampered: remote pushurl altered to ${sentinel.actualPushUrl ?? "(empty)"}`,
      ],
    };
  }
  if (opts.readbackRef) {
    const ls = git(["ls-remote", remote, opts.readbackRef], { cwd: opts.cwd });
    if (ls.code !== 0) {
      return {
        ok: false,
        gate: "push",
        status: "unknown",
        fail: [`ls-remote failed: ${ls.stderr.trim()}`],
      };
    }
    const line = ls.stdout.trim().split("\n")[0] ?? "";
    const actualSha = line.split(/\s+/)[0] ?? "";
    const matched = opts.expectedSha
      ? actualSha === opts.expectedSha
      : Boolean(actualSha);
    return {
      ok: matched,
      gate: "push",
      status: matched ? "confirmed" : "mismatch",
      remote,
      ref: opts.readbackRef,
      actualSha,
      expectedSha: opts.expectedSha ?? null,
    };
  }
  return { ok: true, gate: "push", remote, sentinelActive: false };
}
