import { fullCheck } from "./full-check.ts";
import { runCheckedStep } from "../shared/diagnostic.ts";
import { evaluateDelivery } from "./delivery.ts";
export { evaluateDelivery } from "./delivery.ts";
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
  resolveGitRepoRoot,
  resolvePushRemoteUrl,
} from "../shared/git.ts";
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
  releaseReview: z
    .object({
      version: z.string().min(1),
      tasks: z
        .array(z.string().trim().min(1))
        .min(1)
        .refine(
          (tasks) => new Set(tasks).size === tasks.length,
          "duplicate release task",
        ),
    })
    .strict()
    .optional(),
  commitCmd: z.array(z.string().min(1)).min(1).optional(),
  fixCmd: z.array(z.string().min(1)).min(1).optional(),
  quickCmd: z.array(z.string().min(1)).min(1).optional(),
  reuseFull: z.boolean().optional(),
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
  targetBranches: z.array(z.string().trim().min(1)).min(1).optional(),
  roles: RolesMapSchema.optional(),
});

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export function loadProjectConfig(cwd: string): ProjectConfig | null {
  const repoRoot = resolveGitRepoRoot(cwd);
  const candidates =
    repoRoot && path.resolve(repoRoot) !== path.resolve(cwd)
      ? [
          path.join(repoRoot, ".devnorm", "config.json"),
          path.join(cwd, ".devnorm", "config.json"),
        ]
      : [path.join(cwd, ".devnorm", "config.json")];
  for (const cfgPath of candidates) {
    if (existsSync(cfgPath)) {
      return ProjectConfigSchema.parse(
        JSON.parse(readFileSync(cfgPath, "utf8")),
      );
    }
  }
  return null;
}

function readGitObjectText(cwd: string, spec: string): string | null {
  const res = git(["show", spec], { cwd });
  return res.code === 0 ? res.stdout : null;
}

export function loadProjectConfigFromGitObject(
  cwd: string,
  spec: string,
): ProjectConfig | null {
  const raw = readGitObjectText(cwd, spec);
  if (raw === null) return null;
  return ProjectConfigSchema.parse(JSON.parse(raw));
}

/** The base selects the policy. Read approval contents from the candidate. */
export function commitPolicy(root: string, head = "HEAD") {
  const headCfg = head
    ? loadProjectConfigFromGitObject(root, head + ":.devnorm/config.json")
    : null;
  const indexCfg = loadProjectConfigFromGitObject(
    root,
    ":.devnorm/config.json",
  );
  return { headCfg, indexCfg, policy: headCfg ?? indexCfg };
}

export function rangePolicy(root: string, base: string, head: string) {
  return (
    loadProjectConfigFromGitObject(root, base + ":.devnorm/config.json") ??
    loadProjectConfigFromGitObject(root, head + ":.devnorm/config.json")
  );
}

function guardFailures(
  guard: ReturnType<typeof runGitTestGuard>,
  details = false,
) {
  return [
    ...guard.pending.map(
      (p) => "test-guard(pending): " + p.file + " " + p.site + " " + p.detail,
    ),
    ...guard.violations.map(
      (v) =>
        `test-guard(${v.rule}): ${v.file}` + (details ? " - " + v.detail : ""),
    ),
  ];
}

function runCmdInDir(cmd: string[], cwd: string) {
  const { DEVNORM_TRUSTED_FULL_SHA256: _, ...env } = process.env;
  const { detail, ...result } = runCheckedStep(
    "isolated " + cmd[0],
    cmd,
    cwd,
    env,
  );
  return { ...result, stderr: detail };
}

/**
 * Materialize an exact Git tree SHA into an isolated temp directory via `git archive | tar -x`
 * (linking `node_modules` read-only if present so project checks run against exact tree bytes).
 */
export function materializeTreeIsolated(
  repoDir: string,
  treeSha: string,
): string {
  const repoRoot = resolveGitRepoRoot(repoDir) ?? repoDir;
  const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-iso-"));
  try {
    const tarBuf = gitBuffer(["archive", "--format=tar", treeSha], {
      cwd: repoRoot,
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
    const srcNm = path.join(repoRoot, "node_modules");
    const dstNm = path.join(tmp, "node_modules");
    if (existsSync(srcNm) && !existsSync(dstNm)) {
      // Prefer zero-copy APFS clone (`cp -cR`) on macOS so bundlers like `Bun.build`
      // do not hit cross-symlink resolution failures inside isolated trees.
      const cloned =
        process.platform === "darwin" &&
        spawnSync("cp", ["-cR", srcNm, dstNm]).status === 0;
      if (!cloned) {
        if (existsSync(dstNm)) {
          rmSync(dstNm, { recursive: true, force: true });
        }
        symlinkSync(srcNm, dstNm);
      }
    }
    return tmp;
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

// Parser and filesystem errors can include approval contents or external paths.
export function commitInputError(error: unknown) {
  if (error instanceof SyntaxError) return "invalid JSON";
  if (error instanceof z.ZodError) return "invalid schema";
  if (error instanceof Error && "code" in error) {
    const code = error.code;
    if (code === "EACCES" || code === "EPERM") return "access denied";
    if (code === "ENOENT" || code === "EISDIR") return "file unavailable";
  }
  return "cannot read or verify input";
}

function commitGuardReceipt(report: ReturnType<typeof runGitTestGuard>) {
  const {
    discovery,
    pending,
    violations,
    exceptionChecks,
    externalApprovalSources,
    ...summary
  } = report;
  const { unguarded, runnerConfigs } = discovery;
  // Keep evidence identities without publishing the locations of external files.
  return {
    ...summary,
    ...(pending.length && { pending }),
    ...(violations.length && { violations }),
    ...(unguarded.length || runnerConfigs.length
      ? { discovery: { unguarded, runnerConfigs } }
      : {}),
    exceptionChecks: exceptionChecks?.map(({ reviewRef, ...check }) => ({
      ...check,
      ...(reviewRef && { reviewRef: { sha256: reviewRef.sha256 } }),
    })),
    externalApprovalSources: externalApprovalSources?.map(
      ({ kind, sha256 }) => ({ kind, sha256 }),
    ),
  };
}

/**
 * `dn gate commit`: checks exact staged tree (`git write-tree`) using test-guard + project
 * read-only `commitCmd` (falling back to `quickCmd`) in an isolated directory materialized
 * from `stagedTree` (never mutating staged/working files; suggests `fixCmd` on failure).
 */
export function gateCommit(opts: {
  cwd: string;
  target?: boolean | undefined;
  stateDir?: string | undefined;
}) {
  const repoRoot = resolveGitRepoRoot(opts.cwd) ?? opts.cwd;
  const head = git(["rev-parse", "--verify", "HEAD"], {
    cwd: repoRoot,
  }).stdout.trim();
  const { headCfg, indexCfg, policy } = commitPolicy(repoRoot, head);
  const worktreeCfg = loadProjectConfig(repoRoot);
  const cfg = policy ?? worktreeCfg;
  const targets = new Set([
    ...(headCfg?.targetBranches ?? []),
    ...(indexCfg?.targetBranches ?? []),
    ...(!policy ? (cfg?.targetBranches ?? []) : []),
  ]);
  const stagedTree = getStagedTree(opts.cwd);
  const fail: string[] = [];
  let guard: ReturnType<typeof commitGuardReceipt> | { verdict: "error" };
  try {
    const report = runGitTestGuard({
      cwd: opts.cwd,
      mode: "staged",
      allowFile: policy?.allowFile,
    });
    guard = commitGuardReceipt(report);
    fail.push(...guardFailures(report, true));
  } catch (e) {
    guard = { verdict: "error" };
    fail.push("test-guard: " + commitInputError(e));
  }
  const uncovered: string[] = [];

  const branchRes = git(["symbolic-ref", "--short", "HEAD"], { cwd: opts.cwd });
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() : null;
  const isTargetBranch =
    Boolean(opts.target) || Boolean(branch && targets.has(branch));

  let activeCmd: string[] | undefined;
  let activeLabel: "fullCmd" | "commitCmd" | "quickCmd" | null = null;
  if (isTargetBranch) {
    activeCmd = headCfg?.fullCmd ?? indexCfg?.fullCmd ?? cfg?.fullCmd;
    if (!headCfg && !indexCfg)
      fail.push(
        "target-policy-not-staged: git add .devnorm/config.json before committing",
      );
    activeLabel = activeCmd ? "fullCmd" : null;
    if (!activeCmd) {
      fail.push(
        "missing-fullCmd: direct commit on integration target requires registered fullCmd in .devnorm/config.json",
      );
    }
  } else {
    activeCmd = cfg?.commitCmd ?? cfg?.quickCmd;
    activeLabel = cfg?.commitCmd
      ? "commitCmd"
      : cfg?.quickCmd
        ? "quickCmd"
        : null;
    if (
      branch &&
      (branch === "main" || branch === "master") &&
      !cfg?.targetBranches
    ) {
      uncovered.push(
        "target-branch-commit-fullCmd-not-configured: set targetBranches in .devnorm/config.json or pass --target",
      );
    }
  }

  let quickExit: number | null = null;
  let fixHint: string | null = null;
  let checkStatus: "not_run" | "passed" | "failed" | "interrupted" = "not_run";
  if (!activeCmd && !isTargetBranch) {
    uncovered.push(
      cfg
        ? "commitCmd/quickCmd (not configured in .devnorm/config.json)"
        : "commitCmd/quickCmd (missing .devnorm/config.json)",
    );
  }
  let stage = "delivery";
  try {
    if (isTargetBranch && head) {
      const evidence = evaluateDelivery({
        cwd: repoRoot,
        candidateHeadSha: head,
        candidateTree: stagedTree,
        baseSha: head,
        stateDir: opts.stateDir,
      });
      fail.push(...evidence.failures, ...evidence.missing);
    }
    // Review gaps do not suppress independent checks. Guard blocks must stop before launch.
    if (activeCmd && guard.verdict === "pass") {
      stage = "materialize";
      const isoDir = materializeTreeIsolated(opts.cwd, stagedTree);
      try {
        stage = "check";
        const r = runCmdInDir(activeCmd, isoDir);
        checkStatus = r.status ?? (r.exit === 0 ? "passed" : "failed");
        quickExit = r.status ? r.processExit : r.exit;
        if (r.exit !== 0) {
          fail.push(
            `${activeLabel} ${r.status ?? "exit=" + r.exit}: ${r.stderr}`,
          );
          if (cfg?.fixCmd) fixHint = cfg.fixCmd.join(" ");
        }
        stage = "cleanup";
      } finally {
        rmSync(isoDir, { recursive: true, force: true });
      }
    }
  } catch (e) {
    fail.push(`${stage}: ${String(e)}`);
  }

  return {
    ok: fail.length === 0,
    gate: "commit",
    guard,
    branch,
    isTargetBranch,
    policy: {
      source: headCfg ? "HEAD" : "index",
      base: head || null,
      targets: [...targets],
    },
    stagedTree,
    checkKind: activeLabel,
    checkStatus,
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
  candidateSha?: string | undefined;
  sourceRef?: string | undefined;
  requireReview?: boolean | undefined;
  taskId?: string | undefined;
  stateDir?: string | undefined;
}) {
  const repoRoot = resolveGitRepoRoot(opts.cwd) ?? opts.cwd;
  const baseSha = gitOrThrow(
    ["rev-parse", "--verify", `${opts.base}^{commit}`],
    { cwd: opts.cwd },
  ).trim();
  const headSha = opts.candidateSha ?? getHeadCommit(opts.cwd);
  const mergeTree = mergeTreeFor(repoRoot, baseSha, headSha);
  if ("error" in mergeTree) {
    return {
      ok: false,
      gate: "integrate",
      baseSha,
      headSha,
      fail: [mergeTree.error],
      fullCheck: { status: "not_run" },
      uncovered: [],
    };
  }
  const combinedTree = mergeTree.tree;

  // Load trusted policy strictly from target base (fallback combinedTree for initial adoption PRs),
  // and fail closed if working-tree `.devnorm/config.json` has uncommitted drift relative to HEAD.

  const cfg = rangePolicy(repoRoot, baseSha, combinedTree);

  // Run test-guard against exact `base -> combinedTree` so parallel tests added on `base`
  // are preserved instead of falsely flagged as deleted by a diverged branch.
  const guard = runGitTestGuard({
    cwd: opts.cwd,
    mode: "range",
    base: baseSha,
    head: combinedTree,
    allowFile: cfg?.allowFile,
  });

  const fail: string[] = [];
  const uncovered: string[] = [];
  let fixHint: string | null = null;

  const headCfgRaw = readGitObjectText(repoRoot, "HEAD:.devnorm/config.json");
  const wtCfgPath = path.join(repoRoot, ".devnorm", "config.json");
  const wtCfgRaw = existsSync(wtCfgPath)
    ? readFileSync(wtCfgPath, "utf8")
    : null;
  if (!opts.candidateSha && headCfgRaw !== null && wtCfgRaw !== headCfgRaw) {
    fail.push(
      "unstaged-devnorm-config-drift: working-tree .devnorm/config.json differs from HEAD",
    );
    if (cfg?.fixCmd) fixHint = cfg.fixCmd.join(" ");
  }

  fail.push(...guardFailures(guard));

  // Enforce unified review & formal-task obligations (read-only): always blocks signed FAIL,
  // and enforces full non-author PASS / zero PENDING / prior-review whenever --require-review,
  // a registered formal task, or any active review exists on `headTree`.
  const headTree = gitOrThrow(["rev-parse", headSha + "^{tree}"], {
    cwd: opts.cwd,
  }).trim();
  const delivery = evaluateDelivery({
    combinedTree,
    cwd: opts.cwd,
    candidateTree: headTree,
    sourceRef: opts.sourceRef,
    candidateHeadSha: headSha,
    baseSha,
    requireReview: Boolean(opts.requireReview),
    explicitTaskId: opts.taskId,
    stateDir: opts.stateDir,
  });
  fail.push(...delivery.failures, ...delivery.missing);

  let verification;
  if (!cfg?.fullCmd) {
    fail.push(
      "missing-fullCmd: target integration requires registered fullCmd in .devnorm/config.json",
    );
  } else {
    const isoDir = materializeTreeIsolated(opts.cwd, combinedTree);
    try {
      const cmd = cfg.fullCmd;
      const eligible =
        !fail.length &&
        headTree === combinedTree &&
        cfg.reuseFull &&
        loadProjectConfigFromGitObject(
          repoRoot,
          baseSha + ":.devnorm/config.json",
        )?.reuseFull;
      const r = fullCheck(
        eligible
          ? {
              cwd: repoRoot,
              dir: isoDir,
              base: baseSha,
              head: headSha,
              tree: combinedTree,
              cmd,
              stateDir: opts.stateDir,
              reconcile: !!opts.candidateSha,
            }
          : null,
        () => runCmdInDir(cmd, isoDir),
      );
      verification = {
        status: r.status,
        elapsedMs: r.elapsedMs,
        reason: r.reason,
        digest: r.digest,
      };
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
    fullCheck: verification ?? { status: "not_run" },
    delivery,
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
  prePush?: boolean | undefined;
  prePushStdin?: string | undefined;
  stateDir?: string | undefined;
}) {
  const remote = opts.remote ?? "origin";
  if (
    Boolean(opts.readbackRef) !== Boolean(opts.expectedSha) ||
    (opts.prePush && (opts.expectedSha || opts.readbackRef))
  )
    return {
      ok: false,
      gate: "push",
      fail: ["pair --readback-ref with --expected-sha after push"],
    };
  const fullChecks: {
    ref: string;
    status: string;
    elapsedMs: number;
    exit: number;
  }[] = [];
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

  if (opts.prePush) {
    let rawLines = opts.prePushStdin;
    if (rawLines === undefined) {
      if (process.stdin.isTTY) {
        return {
          ok: false,
          gate: "push",
          fail: ["pre-push-requires-stdin-refs"],
        };
      }
      rawLines = readFileSync(0, "utf8");
    }
    const repoRoot = resolveGitRepoRoot(opts.cwd) ?? opts.cwd;
    const headCfgFallback = loadProjectConfigFromGitObject(
      repoRoot,
      "HEAD:.devnorm/config.json",
    );
    const targetFail: string[] = [];
    const targetUncovered: string[] = [];
    for (const line of rawLines.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4) {
        targetFail.push(`invalid-pre-push-line:${trimmed}`);
        continue;
      }
      const localSha = parts[1]!;
      const localRef = parts[0]!;
      const remoteRef = parts[2]!;
      const remoteSha = parts[3]!;
      if (!remoteRef.startsWith("refs/heads/")) continue;
      const remoteBranch = remoteRef.slice("refs/heads/".length);

      const remoteShaIsZero = /^0+$/.test(remoteSha);
      const localShaIsZero = /^0+$/.test(localSha);
      const remoteExistsLocally =
        !remoteShaIsZero &&
        git(["cat-file", "-e", `${remoteSha}^{commit}`], { cwd: repoRoot })
          .code === 0;

      // Load trusted policy strictly from committed git objects (prefer remoteSha > localSha > HEAD; never mutable worktree)
      const remoteCfg = remoteExistsLocally
        ? loadProjectConfigFromGitObject(
            repoRoot,
            `${remoteSha}:.devnorm/config.json`,
          )
        : null;
      const localCfg = !localShaIsZero
        ? loadProjectConfigFromGitObject(
            repoRoot,
            `${localSha}:.devnorm/config.json`,
          )
        : null;
      // Target branch protection takes the union of remote and local committed targetBranches
      // so upgrading from a pre-targetBranches config enforces fullCmd on the very first push,
      // while removing a target branch locally cannot weaken an existing remote policy.
      // Execution commands remain anchored to trusted remoteCfg first (fallback localCfg only if remote lacks fullCmd).
      const targetBranches = Array.from(
        new Set([
          ...(remoteCfg?.targetBranches ?? []),
          ...(localCfg?.targetBranches ?? []),
          ...(!remoteCfg && !localCfg
            ? (headCfgFallback?.targetBranches ?? [])
            : []),
        ]),
      );
      if (!remoteShaIsZero && !remoteExistsLocally) {
        targetFail.push(
          "missing-remote-base-object:" + remoteSha + " (fetch remote history)",
        );
        continue;
      }
      if (!targetBranches.includes(remoteBranch)) continue;
      const effectiveFullCmd =
        remoteCfg?.fullCmd ??
        localCfg?.fullCmd ??
        (!remoteCfg && !localCfg ? headCfgFallback?.fullCmd : undefined);
      const effectiveAllowFile =
        remoteCfg?.allowFile ??
        localCfg?.allowFile ??
        (!remoteCfg && !localCfg ? headCfgFallback?.allowFile : undefined);

      if (localShaIsZero) {
        targetFail.push(`cannot-delete-target-branch:${remoteRef}`);
        continue;
      }

      // Enforce unified review & formal-task obligations on pushed target commit (read-only)
      const pushedTreeRes = git(["rev-parse", `${localSha}^{tree}`], {
        cwd: repoRoot,
      });
      if (pushedTreeRes.code === 0 && pushedTreeRes.stdout.trim()) {
        const pushedTree = pushedTreeRes.stdout.trim();
        // Git can report HEAD, a revision expression or a raw SHA instead of the branch.
        const branchRefs = gitOrThrow(
          [
            "for-each-ref",
            "--points-at",
            localSha,
            "--format=%(refname)",
            "refs/heads/",
          ],
          { cwd: repoRoot },
        )
          .trim()
          .split("\n")
          .filter(Boolean);
        const current = git(["rev-parse", "--verify", "HEAD"], {
          cwd: repoRoot,
        });
        if (!current.code && current.stdout.trim() === localSha)
          branchRefs.push("HEAD");
        const evidence = evaluateDelivery({
          sourceRef: [...new Set([localRef, ...branchRefs])],
          cwd: repoRoot,
          candidateTree: pushedTree,
          candidateHeadSha: localSha,
          baseSha: !remoteShaIsZero && remoteExistsLocally ? remoteSha : null,
          requireReview: false,
          stateDir: opts.stateDir,
        });
        targetFail.push(...evidence.failures, ...evidence.missing);
      } else targetFail.push("invalid-pushed-tree:" + localSha);

      // Enforce test-guard on pushed target range (fail closed if remoteSha is non-zero yet missing locally, e.g. shallow clone)
      if (!remoteShaIsZero) {
        if (!remoteExistsLocally) {
          targetFail.push(
            `missing-remote-base-object:${remoteSha} (fetch remote history before pushing to target ${remoteRef})`,
          );
        } else {
          const guard = runGitTestGuard({
            cwd: repoRoot,
            mode: "range",
            base: remoteSha,
            head: localSha,
            allowFile: effectiveAllowFile,
          });
          targetFail.push(...guardFailures(guard));
        }
      } else {
        targetUncovered.push(
          `new-target-branch-without-remote-base:${remoteRef}`,
        );
      }

      if (!effectiveFullCmd) {
        targetFail.push(
          `missing-fullCmd-for-target-push:${remoteRef} (configure fullCmd in .devnorm/config.json)`,
        );
        continue;
      }
      const isoDir = materializeTreeIsolated(repoRoot, localSha);
      try {
        const started = performance.now();
        const r = runCmdInDir(effectiveFullCmd, isoDir);
        fullChecks.push({
          ref: remoteRef,
          status: "executed",
          elapsedMs: Math.round(performance.now() - started),
          exit: r.exit,
        });
        if (r.exit !== 0) {
          targetFail.push(
            `target-push-fullCmd-failed(${remoteRef}) exit=${r.exit}: ${r.stderr}`,
          );
        }
      } finally {
        rmSync(isoDir, { recursive: true, force: true });
      }
    }
    if (targetFail.length > 0) {
      return {
        ok: false,
        gate: "push",
        remote,
        fullChecks,
        fail: targetFail,
        uncovered: targetUncovered,
      };
    }
    if (targetUncovered.length > 0 && !opts.readbackRef) {
      return {
        ok: true,
        gate: "push",
        remote,
        sentinelActive: false,
        fullChecks,
        readback: "not_requested",
        uncovered: targetUncovered,
      };
    }
  }

  if (opts.readbackRef) {
    const plain = opts.readbackRef.replace(/\^\{\}$/, "");
    if (
      !/^[a-f0-9]{40}$/.test(opts.expectedSha ?? "") ||
      !/^refs\/(heads|tags)\//.test(plain) ||
      (opts.readbackRef !== plain && !plain.startsWith("refs/tags/")) ||
      git(["check-ref-format", plain], { cwd: opts.cwd }).code !== 0
    )
      return { ok: false, gate: "push", fail: ["invalid-readback-ref-or-sha"] };
    const pushTarget = resolvePushRemoteUrl(opts.cwd, remote);
    if (!pushTarget.ok) {
      return {
        ok: false,
        gate: "push",
        status:
          pushTarget.error === "multiple-push-urls-unsupported"
            ? "rejected"
            : "unknown",
        remote,
        fail: [pushTarget.error],
      };
    }
    const ls = git(["ls-remote", pushTarget.url, opts.readbackRef], {
      cwd: opts.cwd,
    });
    if (ls.code !== 0) {
      return {
        ok: false,
        gate: "push",
        status: "unknown",
        fail: ["ls-remote failed: inspect the configured push destination"],
      };
    }
    const lines = ls.stdout
      .trim()
      .split("\n")
      .map((l) => l.split("\t"))
      .filter(([, name]) => name === opts.readbackRef);
    const actualSha = lines.length === 1 ? lines[0]![0] : "";
    const matched = actualSha === opts.expectedSha;
    return {
      ok: matched,
      gate: "push",
      status: matched ? "confirmed" : "mismatch",
      remote,
      readback: matched ? "confirmed" : "mismatch",
      ref: opts.readbackRef,
      actualSha,
      expectedSha: opts.expectedSha ?? null,
    };
  }
  return {
    ok: true,
    gate: "push",
    remote,
    sentinelActive: false,
    ...(fullChecks.length && { fullChecks }),
    readback: "not_requested",
  };
}

// Only the single-pair (non-stdin) invocation reports a content conflict as exit 1.
export function mergeTreeFor(cwd: string, base: string, head: string) {
  return mergeTreeResult(
    git(["merge-tree", "--write-tree", base, head], { cwd }),
  );
}

export function mergeTreeResult(result: ReturnType<typeof git>) {
  const { code, stdout, stderr } = result;
  const tree = stdout.trim().split("\n")[0]!;
  if (code === 0 && /^[a-f0-9]{40}$/.test(tree)) return { tree };
  const detail = (stderr.trim() || stdout.trim() || "missing tree").slice(
    0,
    512,
  );
  return {
    error:
      code === 1
        ? "merge-conflict: " + detail
        : `git merge-tree --write-tree exit=${code}: ${detail}`,
  };
}
