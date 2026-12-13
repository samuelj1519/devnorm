import { evaluateDelivery } from "../dn/delivery.ts";
import { ProjectConfigSchema } from "../dn/gates.ts";
import { parseUniqueJson } from "../dn/plan.ts";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runGitTestGuard } from "../guard/test-guard.ts";
import { git, gitBuffer, gitOrThrow, readGitBlobs } from "../shared/git.ts";
import { hashFileMap, sha256Bytes, hashObject } from "../shared/hash.ts";
import { buildKit, type KitFile } from "./build.ts";
import {
  computeBoundVerifyKey,
  computeToolchainLockHash,
  isValidBoundReleaseAttestation,
  type VerifyAttestation,
} from "./verify.ts";

import {
  isGitCommitAncestor,
  resolveCanonicalGitCommonDir,
  getPushEndpoint,
  observe,
  classify,
  localRefs,
  ensureClean,
  prepareTag,
  updateLocal,
  pushAtomic,
  type ReadbackResult,
  type Endpoint,
} from "./release-git.ts";
import {
  newIntent,
  ReleaseJournal,
  type ReleaseTarget,
  type ReleasePlan,
  type ReleaseObjects,
  type RefPair,
  type Side,
} from "./release-intent.ts";

export {
  canonicalizeGitRemoteEndpoint,
  readbackRemote,
  type ReadbackResult,
  type RemoteOutcome,
} from "./release-git.ts";
/** Git computes the tree in a private index, without touching the checkout or its index. */
export function writeFileMapToGitTree(
  kitRepoDir: string,
  files: Map<string, KitFile>,
): string {
  // Batch-hash all blobs in a single `git hash-object -w --stdin-paths` invocation
  // instead of spawning N separate git subprocesses.
  const entries = [...files.entries()];
  const blobStage = mkdtempSync(path.join(tmpdir(), "devnorm-blobs-"));
  let blobHashes: string[] = [];
  try {
    const tempPaths: string[] = [];
    for (let idx = 0; idx < entries.length; idx++) {
      const p = path.join(blobStage, `b${idx}`);
      writeFileSync(p, entries[idx]![1].bytes);
      tempPaths.push(p);
    }
    if (tempPaths.length > 0) {
      blobHashes = gitOrThrow(["hash-object", "-w", "--stdin-paths"], {
        cwd: kitRepoDir,
        input: tempPaths.join("\n") + "\n",
      })
        .trim()
        .split("\n");
      if (blobHashes.length !== entries.length) {
        throw new Error(
          `git hash-object returned ${blobHashes.length} hashes for ${entries.length} files`,
        );
      }
    }
    const options = {
      cwd: kitRepoDir,
      env: { ...process.env, GIT_INDEX_FILE: path.join(blobStage, "index") },
    };
    const records = entries.map(
      ([name, file], i) =>
        (file.mode === "0755" ? "100755" : "100644") +
        " " +
        blobHashes[i] +
        "\t" +
        name +
        "\0",
    );
    gitOrThrow(["update-index", "-z", "--index-info"], {
      ...options,
      input: records.join(""),
    });
    return gitOrThrow(["write-tree"], options).trim();
  } finally {
    rmSync(blobStage, { recursive: true, force: true });
  }
}

function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extracts the markdown body under `## <version>` (also matching `## v<version>` or `## [<version>]`)
 * from `CHANGELOG.md`, stopping at the next `## ` heading. Returns `null` if not found or empty.
 */
export function extractChangelogSection(
  changelog: string,
  version: string,
): string | null {
  const cleanVer = version.startsWith("v") ? version.slice(1) : version;
  if (!cleanVer) return null;
  const escaped = escapeRegExp(cleanVer);
  const headingRe = new RegExp(
    `^##\\s+(?:\\[v?${escaped}\\](?:\\s|\\(|-|$)|v?${escaped}(?:\\s|\\(|$))`,
  );
  const lines = changelog.replace(/\r\n/g, "\n").split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headingRe.test(lines[i]!)) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) return null;

  const collected: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^##\s+/.test(line)) break;
    collected.push(line);
  }
  const body = collected.join("\n").trim();
  return body.length > 0 ? body : null;
}

/**
 * Formats a Conventional Commits message for `devnorm-kit` with a human-readable summary body
 * and standard Git provenance trailers separated by blank lines.
 */
export function formatKitCommitMessage(opts: {
  version: string;
  summaryBody?: string | null | undefined;
  sourceCommit: string;
  sourceTree: string;
  buildHash: string;
  verifyKey: string;
}): string {
  const cleanVer = opts.version.startsWith("v")
    ? opts.version.slice(1)
    : opts.version;
  const body =
    opts.summaryBody?.replace(/\r\n/g, "\n").trim() ||
    `Compiled projection of DevNorm v${cleanVer}.`;
  return [
    `chore(release): release devnorm-kit v${cleanVer}`,
    "",
    body,
    "",
    `Source-Commit: ${opts.sourceCommit}`,
    `Source-Tree: ${opts.sourceTree}`,
    `Build-Hash: ${opts.buildHash}`,
    `Verify-Key: ${opts.verifyKey}`,
  ].join("\n");
}

function resolveReleaseSummaryBody(
  changelogDir: string,
  gitSourceDir: string,
  version: string,
  sourceCommit: string,
): string | null {
  const changelogPath = path.join(changelogDir, "CHANGELOG.md");
  if (existsSync(changelogPath)) {
    const extracted = extractChangelogSection(
      readFileSync(changelogPath, "utf8"),
      version,
    );
    if (extracted) return extracted;
  }
  const subj = git(["log", "-1", "--format=%s", sourceCommit], {
    cwd: gitSourceDir,
  });
  if (subj.code === 0 && subj.stdout.trim().length > 0) {
    return subj.stdout.trim();
  }
  return null;
}

function attachNodeModules(sourceDir: string, targetDir: string): void {
  const srcNm = path.join(sourceDir, "node_modules");
  const dstNm = path.join(targetDir, "node_modules");
  if (existsSync(srcNm) && !existsSync(dstNm)) {
    symlinkSync(realpathSync(srcNm), dstNm, "dir");
  }
}

function extractCommitArchive(
  sourceDir: string,
  commitSha: string,
  prefix: string,
): string {
  const isoDir = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    const tarBuf = gitBuffer(["archive", "--format=tar", commitSha], {
      cwd: sourceDir,
    });
    const untar = spawnSync("tar", ["-xf", "-", "-C", isoDir], {
      input: tarBuf,
      encoding: "utf8",
    });
    if ((untar.status ?? 1) !== 0) {
      throw new Error(`tar extract failed for ${commitSha}: ${untar.stderr}`);
    }
    attachNodeModules(sourceDir, isoDir);
    return isoDir;
  } catch (err) {
    rmSync(isoDir, { recursive: true, force: true });
    throw err;
  }
}

function preflightExistingTag(
  repoDir: string,
  tag: string,
  sign: boolean,
  expectedCommitOrMatcher: string | ((peeledCommit: string) => boolean),
): void {
  const existing = git(["rev-parse", "--verify", `refs/tags/${tag}`], {
    cwd: repoDir,
  });
  if (existing.code !== 0) return;
  const objType = gitOrThrow(["cat-file", "-t", `refs/tags/${tag}`], {
    cwd: repoDir,
  }).trim();
  if (objType !== "tag") {
    throw new Error(
      `Tag ${tag} is a lightweight tag (${objType}); annotated or signed tag object required.`,
    );
  }
  const peeled = gitOrThrow(["rev-parse", `refs/tags/${tag}^{commit}`], {
    cwd: repoDir,
  }).trim();
  const matches =
    typeof expectedCommitOrMatcher === "string"
      ? peeled === expectedCommitOrMatcher
      : expectedCommitOrMatcher(peeled);
  if (!matches) {
    throw new Error(
      `Tag ${tag} already exists in ${repoDir} pointing to conflicting commit ${peeled}.`,
    );
  }
  if (sign) {
    const verified = git(["verify-tag", `refs/tags/${tag}`], {
      cwd: repoDir,
    });
    if (verified.code !== 0) {
      throw new Error(
        `Existing tag ${tag} failed signature verification required by --sign: ${verified.stderr.trim() || verified.stdout.trim()}`,
      );
    }
  }
}

function findValidReleaseAttestation(
  sourceDir: string,
  sourceCommit: string,
  sourceTree: string,
  version: string,
  toolchainLockHash: string,
  opts: {
    explicitGuardBaseSha?: string | undefined;
    requiredBaseSha?: string | null | undefined;
    sourceParentSha?: string | null | undefined;
    isResumeAtHead?: boolean | undefined;
  } = {},
): VerifyAttestation | null {
  const cacheDir = path.join(sourceDir, ".cache", "verify");
  if (!existsSync(cacheDir)) return null;

  const preferredGuardBase =
    opts.explicitGuardBaseSha ?? opts.requiredBaseSha ?? opts.sourceParentSha;
  const exactKey = computeBoundVerifyKey({
    sourceCommit,
    tree: sourceTree,
    version,
    toolchainLockHash,
    modeSuffix: preferredGuardBase ? `full:${preferredGuardBase}` : "full",
  });
  const exactPath = path.join(cacheDir, `${exactKey}.json`);
  const candidates: string[] = [];
  if (existsSync(exactPath)) {
    candidates.push(exactPath);
  }
  for (const name of readdirSync(cacheDir).sort()) {
    if (!name.endsWith(".json")) continue;
    const abs = path.join(cacheDir, name);
    if (abs !== exactPath) candidates.push(abs);
  }

  for (const file of candidates) {
    try {
      const att = JSON.parse(readFileSync(file, "utf8")) as VerifyAttestation;
      if (opts.explicitGuardBaseSha) {
        if (
          isValidBoundReleaseAttestation(att, {
            expectedCommit: sourceCommit,
            expectedTree: sourceTree,
            expectedVersion: version,
            expectedToolchainLockHash: toolchainLockHash,
            expectedGuardBase: opts.explicitGuardBaseSha,
          })
        ) {
          return att;
        }
        continue;
      }

      // Root commit with no parent: plain `full` without guardBase is valid
      if (!opts.sourceParentSha) {
        if (
          !att.guardBase &&
          isValidBoundReleaseAttestation(att, {
            expectedCommit: sourceCommit,
            expectedTree: sourceTree,
            expectedVersion: version,
            expectedToolchainLockHash: toolchainLockHash,
          })
        ) {
          return att;
        }
        continue;
      }

      // Multi-commit repository: NEVER accept a guardBase-less (empty staged) attestation!
      if (!att.guardBase || att.guardBase === sourceCommit) continue;
      if (
        !isValidBoundReleaseAttestation(att, {
          expectedCommit: sourceCommit,
          expectedTree: sourceTree,
          expectedVersion: version,
          expectedToolchainLockHash: toolchainLockHash,
          expectedGuardBase: att.guardBase,
        })
      ) {
        continue;
      }
      if (!isGitCommitAncestor(sourceDir, att.guardBase, sourceCommit)) {
        continue;
      }

      if (opts.requiredBaseSha && opts.requiredBaseSha !== sourceCommit) {
        // Must cover the entire release delta `requiredBaseSha..sourceCommit`
        if (
          att.guardBase === opts.requiredBaseSha ||
          isGitCommitAncestor(sourceDir, att.guardBase, opts.requiredBaseSha)
        ) {
          return att;
        }
        continue;
      }

      if (opts.isResumeAtHead) {
        // Resuming after source already pushed: any verified strict ancestor guardBase is valid
        return att;
      }

      if (
        att.guardBase === opts.sourceParentSha ||
        isGitCommitAncestor(sourceDir, att.guardBase, opts.sourceParentSha)
      ) {
        return att;
      }
    } catch {
      // Ignore malformed cache entries; fail closed if no valid attestation matches
    }
  }
  return null;
}

function computeFileMapGitTreeInTempBare(files: Map<string, KitFile>): string {
  const bareTmp = mkdtempSync(path.join(tmpdir(), "devnorm-kit-tree-"));
  try {
    gitOrThrow(["init", "--bare", bareTmp]);
    return writeFileMapToGitTree(bareTmp, files);
  } finally {
    rmSync(bareTmp, { recursive: true, force: true });
  }
}

interface ReleaseOptions {
  sourceDir: string;
  explicitSourceDir?: boolean | undefined;
  kitDir?: string | undefined;
  version: string;
  dryRun?: boolean | undefined;
  localOnly?: boolean | undefined;
  allowLocalVerify?: boolean | undefined;
  allowNonKitTarget?: boolean | undefined;
  sign?: boolean | undefined;
  guardBase?: string | undefined;
  sourceRemote?: string | undefined;
  kitRemote?: string | undefined;
  resume?: string | undefined;
  expectPlan?: string | undefined;
}

interface ReleaseResult extends Partial<ReleaseObjects> {
  ok: boolean;
  mode: "local" | "push" | "dry-run";
  stage?: string;
  sourceReadback: ReadbackResult | null;
  kitReadback: ReadbackResult | null;
  guardBaseSha: string | null;
  version: string;
  tag: string;
  sourceCommit: string;
  sourceTree: string;
  buildHash?: string;
  kitTree?: string | null;
  opId?: string;
  planHash?: string;
  nextAction?: string;
  error?: string;
  executeMode?: "push" | "local";
  retryArgs?: string[];
  executeArgs?: string[];
  resumeArgs?: string[];
  retryCommand?: string;
  executeCommand?: string;
  resumeCommand?: string;
  resumeAlias?: string;
  changes?: unknown;
  elapsedMs?: number;
  kitRemovedPathsCount?: number;
  kitFiles?: number;
  kitOldMain?: string | null;
  kitHeadHint?: string;
}

function releaseArgs(
  target: ReleaseTarget,
  base: string | null,
  ...action: string[]
) {
  const args = [
    "bun",
    "run",
    "release",
    target.tag,
    "--source",
    target.sourceDir,
  ];
  if (target.kitDir) args.push("--kit", target.kitDir);
  if (target.mode === "local") args.push("--local");
  if (target.sourceRemote !== "origin")
    args.push("--source-remote", target.sourceRemote);
  if (target.kitRemote !== "origin")
    args.push("--kit-remote", target.kitRemote);
  if (base) args.push("--guard-base", base);
  if (target.allowLocalVerify) args.push("--allow-local-verify");
  if (target.allowNonKitTarget) args.push("--allow-non-kit-target");
  if (target.sign) args.push("--sign");
  return args.concat(action);
}

function command(args: string[]) {
  return args.map(shellQuoteArg).join(" ");
}

function retries(target: ReleaseTarget, base: string | null) {
  const retryArgs = releaseArgs(target, base, "--dry-run");
  return { retryArgs, retryCommand: command(retryArgs) };
}

function resume(target: ReleaseTarget, base: string | null, opId: string) {
  const resumeArgs = releaseArgs(target, base, "--resume", opId);
  return { opId, resumeArgs, resumeCommand: command(resumeArgs) };
}

function changes(plan: ReleasePlan, kitMatched: boolean) {
  const main = "refs/heads/main";
  const tag = "refs/tags/" + plan.tag;
  const changed: Record<string, unknown>[] = [];
  function add(
    repo: string,
    endpoint: string | null,
    old: RefPair | null,
    sameMain: boolean,
  ) {
    if (!old) return;
    const refs = [...(sameMain ? [] : [main]), ...(old.tag ? [] : [tag])];
    if (refs.length) changed.push({ repo, endpoint, refs, old });
  }
  add(plan.sourceDir, null, plan.sourceLocal, true);
  add(
    plan.sourceDir,
    plan.sourcePushEndpoint,
    plan.sourceBefore,
    plan.sourceBefore?.main === plan.sourceCommit,
  );
  if (plan.kitDir) {
    add(plan.kitDir, null, plan.kitLocal, kitMatched);
    add(
      plan.kitDir,
      plan.kitPushEndpoint,
      plan.kitBefore,
      kitMatched && plan.kitLocal?.main === plan.kitBefore?.main,
    );
  }
  return changed;
}

function getHead(cwd: string) {
  const result = git(["symbolic-ref", "-q", "HEAD"], { cwd });
  return result.code === 0 ? result.stdout.trim() : "detached";
}

function asRefs(seen: ReadbackResult): RefPair {
  return {
    main: seen.remoteMain,
    observedState: seen.observedState,
    tag: seen.remoteTag,
    peeled: seen.remoteTagPeeled,
  };
}

function preflightRemote(
  endpoint: Endpoint,
  tag: string,
  main: string | null,
  tagObject: string | null,
  parent: string | null,
  side: Side,
  inspectAll = false,
) {
  const seen = observe(endpoint, tag, inspectAll);
  seen.expectedCommit = main ?? "";
  seen.expectedTagObject = tagObject ?? "";
  if (seen.outcome !== "incomplete") return seen;
  if (seen.remoteTag || seen.remoteTagPeeled) {
    if (
      tagObject &&
      main &&
      seen.remoteTag === tagObject &&
      seen.remoteTagPeeled === main &&
      seen.remoteMain === main
    ) {
      seen.outcome = "confirmed";
    } else {
      seen.outcome = "conflict";
      seen.detail = "remote-tag-conflict";
    }
  } else if (
    seen.remoteMain &&
    !(side === "source"
      ? main && isGitCommitAncestor(endpoint.repoDir, seen.remoteMain, main)
      : seen.remoteMain === parent || seen.remoteMain === main)
  ) {
    seen.outcome = "conflict";
    seen.detail = "remote-main-diverged";
  }
  return seen;
}

function releasePolicy(cwd: string, ref: string) {
  const file = ".devnorm/config.json";
  const entry = gitOrThrow(["ls-tree", ref, "--", file], { cwd });
  if (!entry) return;
  if (!/^100(644|755) blob /.test(entry))
    throw new Error("Invalid release policy file");
  return ProjectConfigSchema.parse(
    parseUniqueJson(
      gitOrThrow(["cat-file", "blob", ref + ":" + file], { cwd }),
    ),
  ).releaseReview;
}

function checkDelivery(
  cwd: string,
  candidateHeadSha: string,
  candidateTree: string,
  baseSha: string | null,
  version: string,
) {
  const policy = releasePolicy(cwd, candidateTree);
  const previous = baseSha ? releasePolicy(cwd, baseSha) : undefined;
  if ((policy || previous) && policy?.version !== version)
    throw new Error("Missing or stale releaseReview for " + version);
  if (policy && !baseSha) throw new Error("Missing release review baseline");
  const tasks = new Set(policy?.tasks);
  if (previous?.version === version)
    for (const id of previous.tasks) tasks.add(id);
  const delivery = evaluateDelivery({
    cwd,
    candidateHeadSha,
    candidateTree,
    baseSha,
    sourceRef: "refs/heads/main",
    requireReview: tasks.size > 0,
    requiredTasks: [...tasks],
  });
  if (delivery.verdict !== "pass")
    throw new Error(
      "Release review " +
        delivery.verdict +
        ": " +
        [...delivery.failures, ...delivery.missing].join(", "),
    );
}

function verifyRange(cwd: string, head: string, base: string | null) {
  if (!base || base === head) return;
  const guard = runGitTestGuard({
    cwd,
    mode: "range",
    base,
    head,
    allowFile: "verification/test-guard-allow.json",
  });
  if (!guard.ok || guard.verdict !== "pass") {
    const reasons = guard.violations.map((v) => `${v.rule}:${v.file}`);
    for (const p of guard.pending)
      reasons.push(`pending:${p.file}:${p.site}:${p.detail}`);
    throw new Error(
      `Release blocked by committed-range test-guard (${base}..${head}): ${reasons.join(", ")}`,
    );
  }
}

function makeObjects(
  plan: ReleasePlan,
  files: Map<string, KitFile>,
  matchedKit: string | null,
  summaryBody: string | null,
): ReleaseObjects {
  const {
    kitDir,
    sourceDir,
    tag,
    sign,
    version,
    sourceCommit,
    sourceTree,
    buildHash,
    verifyKey,
  } = plan;
  let kitCommit = matchedKit,
    kitTagObj: string | null = null;
  if (kitDir) {
    const tree = writeFileMapToGitTree(kitDir, files);
    if (tree !== plan.kitTree)
      throw new Error("Prepared Kit tree differs from the release plan.");
    if (!kitCommit) {
      const parent = plan.kitLocal?.main;
      const message = formatKitCommitMessage({
        version,
        summaryBody,
        sourceCommit,
        sourceTree,
        buildHash,
        verifyKey,
      });
      kitCommit = gitOrThrow(
        ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message],
        { cwd: kitDir },
      ).trim();
    }
    kitTagObj =
      plan.kitLocal?.tag ??
      prepareTag(
        kitDir,
        tag,
        kitCommit,
        `DevNorm Kit ${version}\n\nSource-Commit: ${sourceCommit}\nBuild-Hash: ${buildHash}`,
        sign,
      );
  }
  const sourceTagObj =
    plan.sourceLocal.tag ??
    prepareTag(
      sourceDir,
      tag,
      sourceCommit,
      `DevNorm ${version}\n\nBuild-Hash: ${buildHash}\nSource-Tree: ${sourceTree}`,
      sign,
    );
  return { kitCommit, kitTagObj, sourceTagObj };
}

function assertTagObject(
  dir: string,
  object: string,
  commit: string,
  sign: boolean,
) {
  if (
    gitOrThrow(["cat-file", "-t", object], { cwd: dir }).trim() !== "tag" ||
    gitOrThrow(["rev-parse", object + "^{commit}"], { cwd: dir }).trim() !==
      commit
  )
    throw new Error("Release tag object mismatch.");
  if (sign) gitOrThrow(["verify-tag", object], { cwd: dir });
}

function assertLocal(
  plan: ReleasePlan,
  objects: ReleaseObjects | null,
  requireReady: boolean,
) {
  const { sourceDir, kitDir, tag } = plan;
  function check(
    dir: string,
    side: Side,
    old: RefPair,
    commit: string | null,
    object: string | null,
  ) {
    if (
      resolveCanonicalGitCommonDir(dir) !==
      (side === "source" ? plan.sourceCommonDir : plan.kitCommonDir)
    )
      throw new Error("Release intent mismatch: repository changed.");
    const refs = localRefs(dir, tag);
    const ready = Boolean(
      commit &&
      object &&
      refs.main === commit &&
      refs.tag === object &&
      refs.peeled === commit,
    );
    if (!ready && (requireReady || hashObject(refs) !== hashObject(old)))
      throw new Error("Release intent mismatch: " + side + " refs changed.");
    const head = side === "source" ? "refs/heads/main" : plan.kitHead;
    if (head) {
      if (getHead(dir) !== head)
        throw new Error("Release checkout changed: " + side);
      const awaitingSync =
        !requireReady &&
        ready &&
        side === "kit" &&
        head === "refs/heads/main" &&
        commit !== old.main;
      if (!awaitingSync) ensureClean(dir, side);
    }
  }
  check(
    sourceDir,
    "source",
    plan.sourceLocal,
    plan.sourceCommit,
    objects?.sourceTagObj ?? null,
  );
  if (kitDir)
    check(
      kitDir,
      "kit",
      plan.kitLocal!,
      objects?.kitCommit ?? null,
      objects?.kitTagObj ?? null,
    );
}

export async function releaseVersion(
  opts: ReleaseOptions,
): Promise<ReleaseResult> {
  if ([opts.dryRun, opts.expectPlan, opts.resume].filter(Boolean).length > 1)
    throw new Error("Conflicting release actions.");
  if (opts.expectPlan !== undefined && !/^[a-f0-9]{64}$/.test(opts.expectPlan))
    throw new Error("Invalid --expect-plan digest.");
  if (opts.resume !== undefined && !opts.resume)
    throw new Error("Release operation ID required.");
  if (opts.kitDir === undefined && (opts.kitRemote || opts.allowNonKitTarget))
    throw new Error("--kit is required for Kit options.");
  const tag = opts.version.startsWith("v") ? opts.version : "v" + opts.version;
  const version = tag.slice(1);
  if (
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ||
    git(["check-ref-format", "refs/tags/" + tag]).code
  )
    throw new Error("Invalid SemVer release version: " + opts.version);
  const sign = Boolean(opts.sign);
  const sourceRemote = opts.sourceRemote ?? "origin",
    kitRemote = opts.kitRemote ?? "origin";
  for (const remote of [sourceRemote, kitRemote]) {
    if (
      !remote ||
      remote.startsWith("-") ||
      /[:@\s]/.test(remote) ||
      path.isAbsolute(remote) ||
      remote.startsWith(".")
    )
      throw new Error("Use a configured Git remote name.");
  }
  if (opts.kitDir !== undefined && !opts.kitDir.trim())
    throw new Error("Empty --kit path is not allowed.");
  const sourceDir = realpathSync(opts.sourceDir);
  const kitDir = opts.kitDir ? realpathSync(opts.kitDir) : null;
  if (
    realpathSync(
      gitOrThrow(["rev-parse", "--show-toplevel"], { cwd: sourceDir }).trim(),
    ) !== sourceDir
  )
    throw new Error("Pass the source repository root.");
  const sourceCommonDir = resolveCanonicalGitCommonDir(sourceDir);
  let kitCommonDir: string | null = null,
    kitHead: string | null = null;
  if (kitDir) {
    const bare = git(["rev-parse", "--is-bare-repository"], { cwd: kitDir });
    if (bare.code)
      throw new Error("Kit path is not a Git repository: " + kitDir);
    kitCommonDir = resolveCanonicalGitCommonDir(kitDir);
    if (kitCommonDir === sourceCommonDir)
      throw new Error("Kit and source resolve to the same Git repository.");
    if (
      kitDir.startsWith(sourceDir + path.sep) ||
      sourceDir.startsWith(kitDir + path.sep)
    )
      throw new Error("Source and Kit repository roots must not overlap.");
    if (bare.stdout.trim() !== "true") {
      if (
        realpathSync(
          gitOrThrow(["rev-parse", "--show-toplevel"], { cwd: kitDir }).trim(),
        ) !== kitDir
      )
        throw new Error(
          "Kit path is a subdirectory; pass the Kit repository root.",
        );
      kitHead = getHead(kitDir);
    } else if (kitCommonDir !== kitDir)
      throw new Error("Pass the bare Kit repository root.");
  }
  const src = opts.localOnly
    ? null
    : getPushEndpoint(sourceDir, sourceRemote, "source");
  const kit =
    opts.localOnly || !kitDir
      ? null
      : getPushEndpoint(kitDir, kitRemote, "kit");
  if (src && kit && src.canonical === kit.canonical)
    throw new Error("Source and Kit remotes resolve to the same repository.");
  for (const dest of [src, kit]) {
    if (
      dest &&
      (dest.canonical === "local:" + sourceCommonDir ||
        dest.canonical === "local:" + kitCommonDir)
    )
      throw new Error(
        "Push destination resolves to the same repository as a local release checkout.",
      );
  }
  const target: ReleaseTarget = {
    tag,
    version,
    sourceDir,
    kitDir,
    sourceCommonDir,
    kitCommonDir,
    sourceRemote,
    kitRemote,
    sourcePushEndpoint: src?.id ?? null,
    kitPushEndpoint: kit?.id ?? null,
    sign,
    mode: opts.localOnly ? "local" : "push",
    allowLocalVerify: Boolean(opts.allowLocalVerify),
    allowNonKitTarget: Boolean(opts.allowNonKitTarget),
  };
  const journal = new ReleaseJournal(target);
  const loaded = journal.load(opts.resume);
  const previous = loaded?.record;
  const prior = previous?.plan;
  if (prior) {
    const diffs = (Object.keys(target) as (keyof ReleaseTarget)[]).filter(
      (key) => prior[key] !== target[key],
    );
    if (
      diffs.length ||
      (opts.expectPlan && opts.expectPlan !== previous?.planHash)
    )
      throw new Error(
        "Release intent mismatch: " +
          (diffs.join(", ") || "another plan already started"),
      );
  }
  const mode = opts.dryRun ? "dry-run" : target.mode;
  const sourceLocal = localRefs(sourceDir, tag);
  const kitLocal = kitDir ? localRefs(kitDir, tag) : null;
  const sourceCommit = prior?.sourceCommit ?? sourceLocal.main;
  if (
    getHead(sourceDir) !== "refs/heads/main" ||
    !sourceCommit ||
    sourceLocal.main !== sourceCommit
  )
    throw new Error("Release must run from the original refs/heads/main.");
  const sourceTree = gitOrThrow(["rev-parse", sourceCommit + "^{tree}"], {
    cwd: sourceDir,
  }).trim();
  if (prior && prior.sourceTree !== sourceTree)
    throw new Error("Release intent mismatch: source tree changed.");
  const parent = git(["rev-parse", "--verify", sourceCommit + "^"], {
    cwd: sourceDir,
  });
  const sourceParentSha = parent.code ? null : parent.stdout.trim();
  let explicitGuardBaseSha = prior?.guardBaseSha ?? undefined;
  if (opts.guardBase !== undefined) {
    const base = git(
      [
        "rev-parse",
        "--verify",
        "--end-of-options",
        opts.guardBase + "^{commit}",
      ],
      { cwd: sourceDir },
    );
    if (base.code || !base.stdout.trim())
      throw new Error("Invalid --guard-base ref.");
    explicitGuardBaseSha = base.stdout.trim();
    if (prior && prior.guardBaseSha !== explicitGuardBaseSha)
      throw new Error("Release intent mismatch: guard base changed.");
    if (
      sourceParentSha &&
      (explicitGuardBaseSha === sourceCommit ||
        !isGitCommitAncestor(sourceDir, explicitGuardBaseSha, sourceCommit))
    )
      throw new Error(
        "Invalid --guard-base: must be a strict ancestor of " + sourceCommit,
      );
  }
  const state: ReleaseResult = {
    ok: false,
    mode,
    tag,
    version,
    sourceCommit,
    sourceTree,
    guardBaseSha: explicitGuardBaseSha ?? null,
    sourceReadback: null,
    kitReadback: null,
  };
  function fail(stage: Side, issue: ReadbackResult): ReleaseResult {
    const pending =
      issue.outcome === "unknown" ||
      (issue.outcome === "rejected" &&
        issue.detail !== "atomic-push-unsupported");
    const result = {
      ...state,
      stage,
      nextAction: pending ? "resume" : "inspect",
      error: issue.detail ?? issue.outcome,
    };
    if (opts.dryRun) {
      const retry = retries(target, state.guardBaseSha);
      return {
        ...result,
        ...retry,
        nextAction: "retry",
        resumeCommand: retry.retryCommand,
        resumeArgs: retry.retryArgs,
      };
    }
    if (!state.opId || !pending) return { ...result, nextAction: "inspect" };
    return { ...result, ...resume(target, state.guardBaseSha, state.opId) };
  }
  function inspect(
    side: Side,
    plan: ReleasePlan,
    objects: ReleaseObjects,
    resuming = false,
  ) {
    const isSource = side === "source";
    const dest = isSource ? src! : kit!;
    const endpoint = getPushEndpoint(dest.repoDir, dest.remote, side);
    if (endpoint.id !== dest.id)
      throw new Error(
        "Release intent mismatch: " + side + " push destination changed.",
      );
    const observed = observe(
      endpoint,
      tag,
      !isSource && !plan.allowNonKitTarget,
    );
    const seen = classify(
      observed,
      isSource ? sourceCommit! : objects.kitCommit!,
      isSource ? objects.sourceTagObj : objects.kitTagObj!,
      isSource ? plan.sourceBefore! : plan.kitBefore!,
    );
    if (seen.outcome === "incomplete" && resuming && previous) {
      if (previous.completed || previous[side].state === "confirmed") {
        seen.outcome = "conflict";
        seen.detail = "confirmed-refs-changed";
      } else if (previous[side].state === "sending") {
        seen.outcome = "unknown";
        seen.detail = "previous-outcome-unknown";
      }
    }
    return seen;
  }
  if (previous) {
    state.opId = previous.opId;
    state.planHash = previous.planHash;
    if (opts.dryRun)
      return {
        ...state,
        stage: "intent",
        nextAction: "inspect",
        error: "Inspect the existing operation before planning another.",
      };
    if (journal.inProgress())
      return {
        ...state,
        stage: "intent",
        nextAction: "wait",
        error: "Release operation already in progress.",
      };
    if (opts.expectPlan)
      return {
        ...state,
        ...resume(target, previous.plan.guardBaseSha, previous.opId),
        stage: "intent",
        nextAction: "resume",
        error: "Plan already started. Resume the recorded operation.",
      };
    if (previous.objects) {
      if (src) {
        state.sourceReadback = inspect(
          "source",
          previous.plan,
          previous.objects,
          true,
        );
        if (!["confirmed", "incomplete"].includes(state.sourceReadback.outcome))
          return fail("source", state.sourceReadback);
      }
      if (kit) {
        state.kitReadback = inspect(
          "kit",
          previous.plan,
          previous.objects,
          true,
        );
        if (!["confirmed", "incomplete"].includes(state.kitReadback.outcome))
          return fail("kit", state.kitReadback);
      }
      if (previous.completed) {
        assertLocal(previous.plan, previous.objects, true);
        journal.recoverTerminal(previous);
        return {
          ...state,
          ...previous.objects,
          kitTree: previous.plan.kitTree,
          buildHash: previous.plan.buildHash,
          ok: true,
          nextAction: "done",
        };
      }
    }
    assertLocal(
      previous.plan,
      previous.objects,
      previous.source.state !== "ready" || previous.kit.state !== "ready",
    );
  } else {
    ensureClean(sourceDir, "source");
    if (kitDir && kitHead) ensureClean(kitDir, "kit");
  }
  if (!opts.allowLocalVerify && !process.env.CI)
    throw new Error(
      "Local verify attestation requires --allow-local-verify outside CI.",
    );
  const expectedOldKitMain = prior
    ? (prior.kitLocal?.main ?? null)
    : (kitLocal?.main ?? null);
  let existingKitPaths = new Set<string>();
  if (kitDir && expectedOldKitMain) {
    existingKitPaths = new Set(
      gitOrThrow(["ls-tree", "-r", "--name-only", "-z", expectedOldKitMain], {
        cwd: kitDir,
      })
        .split("\0")
        .filter(Boolean),
    );
    if (
      !opts.allowNonKitTarget &&
      (!existingKitPaths.has("release.json") ||
        !existingKitPaths.has("skills/devnorm/SKILL.md"))
    )
      throw new Error(
        "Refusing to overwrite non-Kit repository; inspect the target or explicitly pass --allow-non-kit-target.",
      );
  } else if (kitDir && !prior && !opts.allowNonKitTarget) {
    if (
      gitOrThrow(["for-each-ref", "--format=%(refname)"], {
        cwd: kitDir,
      }).trim() ||
      git(["rev-parse", "--verify", "HEAD^{commit}"], { cwd: kitDir }).code ===
        0
    )
      throw new Error(
        "Refusing to write Kit into non-empty non-Kit repository; inspect the target or explicitly pass --allow-non-kit-target.",
      );
  }

  function attestation(base: string | undefined, required: string | null) {
    const att = findValidReleaseAttestation(
      sourceDir,
      sourceCommit!,
      sourceTree,
      version,
      computeToolchainLockHash(sourceDir),
      {
        explicitGuardBaseSha: base,
        requiredBaseSha: required,
        sourceParentSha,
        isResumeAtHead: required === sourceCommit,
      },
    );
    if (!att)
      throw new Error(
        `Missing valid passing verify attestation for commit ${sourceCommit}, version ${version}. Run bun run verify${base || required ? " --guard-base " + (base ?? required) : ""} --version ${version} on a clean tree first.`,
      );
    return att;
  }
  const initialAtt = attestation(explicitGuardBaseSha, sourceParentSha);
  state.guardBaseSha = initialAtt.guardBase ?? null;
  if (src && !state.sourceReadback) {
    const source = preflightRemote(
      src,
      tag,
      sourceCommit,
      sourceLocal.tag,
      null,
      "source",
    );
    state.sourceReadback = source;
    if (source.outcome === "unknown" || source.outcome === "conflict")
      return fail("source", source);
  }
  const remoteOldSrcMain = prior
    ? (prior.sourceBefore?.main ?? null)
    : (state.sourceReadback?.remoteMain ?? null);
  const requiredBase =
    remoteOldSrcMain && remoteOldSrcMain !== sourceCommit
      ? remoteOldSrcMain
      : sourceParentSha;
  if (
    explicitGuardBaseSha &&
    requiredBase &&
    remoteOldSrcMain &&
    remoteOldSrcMain !== sourceCommit &&
    !isGitCommitAncestor(sourceDir, explicitGuardBaseSha, remoteOldSrcMain)
  )
    throw new Error(
      `--guard-base (${explicitGuardBaseSha}) does not cover full release delta from remote main (${remoteOldSrcMain}).`,
    );
  const att = attestation(explicitGuardBaseSha, requiredBase);
  const base = att.guardBase ?? explicitGuardBaseSha ?? null;
  state.guardBaseSha = base;
  for (const guard of new Set([base, remoteOldSrcMain]))
    verifyRange(sourceDir, sourceCommit, guard);
  const deliveryBase = src ? remoteOldSrcMain : base;
  checkDelivery(sourceDir, sourceCommit, sourceTree, deliveryBase, version);

  // Build from an immutable `git archive` of `sourceCommit` (never reads mutable working tree)
  const isoSource = extractCommitArchive(
    opts.sourceDir,
    sourceCommit,
    "devnorm-release-src-",
  );
  let built: Awaited<ReturnType<typeof buildKit>>;
  let summaryBody: string | null = null;
  try {
    built = await buildKit(isoSource, {
      version,
      dirty: false,
      sourceCommit,
      sourceTree,
    });
    summaryBody = resolveReleaseSummaryBody(
      isoSource,
      opts.sourceDir,
      version,
      sourceCommit,
    );
  } finally {
    rmSync(isoSource, { recursive: true, force: true });
  }

  // Unconditionally enforce exact 64-hex buildHash match against the bound release attestation
  if (att.buildHash !== built.buildHash) {
    throw new Error(
      `Verify attestation buildHash (${att.buildHash}) does not match archived buildHash (${built.buildHash}).`,
    );
  }

  // Determine read-only Kit tree & idempotent-resume status before any write (including --dry-run)
  const previewKitTree = opts.kitDir
    ? computeFileMapGitTreeInTempBare(built.files)
    : null;
  let idempotentKitCommit: string | null = null;
  if (opts.kitDir && expectedOldKitMain && previewKitTree) {
    const existingTree = gitOrThrow(
      ["rev-parse", `${expectedOldKitMain}^{tree}`],
      { cwd: opts.kitDir },
    ).trim();
    const existingMsg = gitOrThrow(
      ["log", "-1", "--format=%B", expectedOldKitMain],
      { cwd: opts.kitDir },
    );
    if (
      existingTree === previewKitTree &&
      existingMsg.includes(`Source-Commit: ${sourceCommit}`) &&
      existingMsg.includes(`Build-Hash: ${built.buildHash}`)
    ) {
      idempotentKitCommit = expectedOldKitMain;
    }
  }
  const kitRemovedPathsCount = opts.kitDir
    ? [...existingKitPaths].filter((p) => !built.files.has(p)).length
    : 0;

  preflightExistingTag(sourceDir, tag, sign, sourceCommit);
  if (kitDir)
    preflightExistingTag(
      kitDir,
      tag,
      sign,
      (peeled) =>
        peeled === (previous?.objects?.kitCommit ?? idempotentKitCommit),
    );
  if (kit && !state.kitReadback) {
    let parent = expectedOldKitMain;
    if (idempotentKitCommit) {
      const p = git(["rev-parse", "--verify", idempotentKitCommit + "^"], {
        cwd: kit.repoDir,
      });
      parent = p.code === 0 ? p.stdout.trim() : null;
    }
    const seen = preflightRemote(
      kit,
      tag,
      idempotentKitCommit,
      kitLocal?.tag ?? null,
      parent,
      "kit",
      !target.allowNonKitTarget,
    );
    state.kitReadback = seen;
    if (seen.outcome === "unknown" || seen.outcome === "conflict")
      return fail("kit", seen);
  }
  const plan: ReleasePlan = {
    ...target,
    schemaVersion: 2,
    sourceCommit,
    sourceTree,
    guardBaseSha: base,
    verifyKey: att.key,
    buildHash: built.buildHash,
    kitTree: previewKitTree,
    kitHead,
    sourceLocal: prior?.sourceLocal ?? sourceLocal,
    kitLocal: prior ? prior.kitLocal : kitLocal,
    sourceBefore: prior
      ? prior.sourceBefore
      : state.sourceReadback
        ? asRefs(state.sourceReadback)
        : null,
    kitBefore: prior
      ? prior.kitBefore
      : state.kitReadback
        ? asRefs(state.kitReadback)
        : null,
  };
  const planHash = hashObject(plan);
  if (
    (opts.expectPlan && planHash !== opts.expectPlan) ||
    (previous && previous.planHash !== planHash)
  )
    throw new Error(
      "Release plan changed. Inspect targets and repeat --dry-run.",
    );
  Object.assign(state, {
    planHash,
    kitTree: previewKitTree,
    buildHash: built.buildHash,
  });
  const legacy = loaded?.legacy;
  if (legacy) {
    const keys = {
      tag,
      version,
      sourceCommit,
      sourceTree,
      mode: target.mode,
      sourceDir,
      kitDir,
      sourceRemote,
      kitRemote,
      guardBaseSha: base,
      sourcePushEndpoint: src?.canonical ?? null,
      kitPushEndpoint: kit?.canonical ?? null,
    };
    const proven =
      Object.entries(keys).every(([key, val]) => legacy[key] === val) &&
      typeof legacy.createdAt === "string" &&
      sourceLocal.tag &&
      gitOrThrow(["cat-file", "-p", sourceLocal.tag], {
        cwd: sourceDir,
      }).includes("Build-Hash: " + att.buildHash) &&
      (!kitDir ||
        (idempotentKitCommit &&
          kitLocal?.tag &&
          gitOrThrow(["cat-file", "-p", kitLocal.tag], {
            cwd: kitDir,
          }).includes("Build-Hash: " + att.buildHash) &&
          gitOrThrow(["log", "-1", "--format=%B", idempotentKitCommit], {
            cwd: kitDir,
          }).includes("Verify-Key: " + att.key))) &&
      (!src || state.sourceReadback?.outcome === "confirmed") &&
      (!kit || state.kitReadback?.outcome === "confirmed");
    if (!proven || opts.dryRun)
      return {
        ...state,
        stage: "intent",
        nextAction: "inspect",
        error:
          "Legacy release intent: inspect the original receipt and refs; no writes authorized.",
      };
  }
  if (opts.dryRun) {
    const executeArgs = releaseArgs(target, base, "--expect-plan", planHash);
    const executeCommand = command(executeArgs);
    return {
      ...state,
      ok: true,
      executeMode: target.mode,
      ...retries(target, base),
      executeArgs,
      executeCommand,
      ...(opts.localOnly
        ? {
            resumeCommand: executeCommand,
            resumeArgs: executeArgs,
            resumeAlias: "execute-local-writes",
          }
        : {}),
      changes: changes(plan, Boolean(idempotentKitCommit)),
      kitFiles: built.files.size,
      kitOldMain: expectedOldKitMain,
      kitRemovedPathsCount,
      elapsedMs: built.elapsedMs,
      nextAction: "authorize-execution",
    };
  }

  if (!journal.acquire()) {
    const active = journal.load()?.record;
    return {
      ...state,
      ...(active ? { opId: active.opId } : {}),
      stage: "intent",
      error: "Release operation already in progress or changed.",
      nextAction: "wait",
    };
  }
  const record = previous ?? newIntent(plan);
  try {
    const check = (ready: boolean) => {
      assertLocal(
        plan,
        record.objects,
        ready ||
          record.source.state !== "ready" ||
          record.kit.state !== "ready",
      );
      const current = attestation(base ?? undefined, requiredBase);
      if (current.key !== att.key || current.buildHash !== att.buildHash)
        throw new Error("Release attestation changed.");
      checkDelivery(
        sourceDir,
        plan.sourceCommit,
        sourceTree,
        deliveryBase,
        version,
      );
      for (const [side, dest] of [
        ["source", src],
        ["kit", kit],
      ] as const) {
        if (
          dest &&
          getPushEndpoint(dest.repoDir, dest.remote, side).id !== dest.id
        )
          throw new Error(
            "Release intent mismatch: " + side + " endpoint changed.",
          );
      }
    };
    check(false);
    if (!previous) {
      if (legacy) {
        record.legacyHash = hashObject(legacy);
        record.objects = {
          sourceTagObj: sourceLocal.tag!,
          kitCommit: idempotentKitCommit,
          kitTagObj: kitLocal?.tag ?? null,
        };
      }
      journal.save(record);
      state.opId = record.opId;
    }
    if (!record.objects) {
      record.objects = makeObjects(
        plan,
        built.files,
        idempotentKitCommit,
        summaryBody,
      );
      journal.save(record);
    }
    const objects = record.objects;
    Object.assign(state, objects);
    assertTagObject(sourceDir, objects.sourceTagObj, sourceCommit, sign);
    if (kitDir) {
      const tree = gitOrThrow(["rev-parse", objects.kitCommit + "^{tree}"], {
        cwd: kitDir,
      }).trim();
      if (tree !== plan.kitTree)
        throw new Error("Release Kit object differs from the approved tree.");
      assertTagObject(kitDir, objects.kitTagObj!, objects.kitCommit!, sign);
    }
    function read(side: Side) {
      return inspect(side, plan, objects!);
    }
    for (const [side, dest] of [
      ["source", src],
      ["kit", kit],
    ] as const) {
      if (!dest) continue;
      const result = read(side);
      if (side === "source") state.sourceReadback = result;
      else state.kitReadback = result;
      if (result.outcome !== "confirmed" && result.outcome !== "incomplete")
        return fail(side, result);
    }
    if (kitDir) {
      check(false);
      updateLocal(record, "kit");
    }
    check(false);
    updateLocal(record, "source");
    check(true);
    if (src) {
      state.sourceReadback = pushAtomic(record, journal, "source", src, () =>
        read("source"),
      );
      if (state.sourceReadback.outcome !== "confirmed")
        return fail("source", state.sourceReadback);
    }
    if (kit) {
      check(true);
      state.sourceReadback = read("source");
      if (state.sourceReadback.outcome !== "confirmed")
        return fail("source", state.sourceReadback);
      state.kitReadback = pushAtomic(record, journal, "kit", kit, () =>
        read("kit"),
      );
      if (state.kitReadback.outcome !== "confirmed")
        return fail("kit", state.kitReadback);
      if (!plan.kitBefore?.main) {
        const head = git(["ls-remote", "--symref", kit.url, "HEAD"], {
          cwd: kit.repoDir,
        });
        if (!/^ref:\s+refs\/heads\/main\s+HEAD$/m.test(head.stdout))
          state.kitHeadHint =
            "Kit default branch not confirmed as main. Check remote HEAD or clone with git clone -b main.";
      }
    }
    if (src && kit) {
      state.sourceReadback = read("source");
      if (state.sourceReadback.outcome !== "confirmed")
        return fail("source", state.sourceReadback);
    }
    check(true);
    journal.finish(record);
    return { ...state, ok: true, nextAction: "done" };
  } catch (e) {
    if (!state.opId) throw e;
    return {
      ...state,
      stage: "execution",
      error: e instanceof Error ? e.message : String(e),
      ...resume(target, base, state.opId),
      nextAction: "inspect",
    };
  } finally {
    journal.close();
  }
}

/**
 * Independent <1 s mathematical verification: recomputes `buildKit` from the source repo tag
 * and compares every path, mode, entry type, byte, AND exact Git tree SHA against the Kit tag tree.
 */
export async function verifyKitProjection(opts: {
  sourceDir: string;
  kitDir: string;
  tag: string;
}): Promise<{
  ok: boolean;
  elapsedMs: number;
  tag: string;
  expectedBuildHash: string;
  actualBuildHash: string;
  expectedKitTree: string;
  actualKitTree: string;
  mismatches: string[];
}> {
  const t0 = performance.now();
  const version = opts.tag.startsWith("v") ? opts.tag.slice(1) : opts.tag;
  const sourceCommit = gitOrThrow(
    ["rev-parse", `refs/tags/${opts.tag}^{commit}`],
    { cwd: opts.sourceDir },
  ).trim();
  const sourceTree = gitOrThrow(["rev-parse", `${sourceCommit}^{tree}`], {
    cwd: opts.sourceDir,
  }).trim();

  // Extract the exact tagged source tree via `git archive` so verification works
  // accurately for ANY historical tag even after `HEAD` moves forward!
  const isoSource = extractCommitArchive(
    opts.sourceDir,
    sourceCommit,
    "devnorm-verify-kit-",
  );
  let expected: Awaited<ReturnType<typeof buildKit>>;
  try {
    expected = await buildKit(isoSource, {
      version,
      dirty: false,
      sourceCommit,
      sourceTree,
    });
  } finally {
    rmSync(isoSource, { recursive: true, force: true });
  }

  const expectedKitTree = computeFileMapGitTreeInTempBare(expected.files);
  // Read every entry directly from Kit's tag tree via git plumbing
  const kitCommit = gitOrThrow(
    ["rev-parse", `refs/tags/${opts.tag}^{commit}`],
    { cwd: opts.kitDir },
  ).trim();
  const actualKitTree = gitOrThrow(["rev-parse", `${kitCommit}^{tree}`], {
    cwd: opts.kitDir,
  }).trim();
  const lsTree = gitOrThrow(["ls-tree", "-r", "-z", kitCommit], {
    cwd: opts.kitDir,
  });

  const mismatches: string[] = [];
  const actualFiles = new Map<string, KitFile>();
  const blobs: { rel: string; sha: string; mode: KitFile["mode"] }[] = [];
  for (const entry of lsTree.split("\0").filter(Boolean)) {
    const tabIdx = entry.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx);
    const rel = entry.slice(tabIdx + 1);
    if (!meta || !rel) continue;
    const [modeRaw, type, objSha] = meta.split(" ");
    if (type !== "blob" || !objSha) {
      mismatches.push(
        `unexpected-entry-type:${rel} (${modeRaw ?? "?"} ${type ?? "?"})`,
      );
      continue;
    }
    if (modeRaw !== "100644" && modeRaw !== "100755") {
      mismatches.push(`unsupported-mode:${rel} (${modeRaw ?? "?"})`);
      continue;
    }
    blobs.push({
      rel,
      sha: objSha,
      mode: modeRaw === "100755" ? "0755" : "0644",
    });
  }
  const bytes = readGitBlobs(
    opts.kitDir,
    blobs.map((blob) => blob.sha),
  );
  for (const { rel, sha, mode } of blobs)
    actualFiles.set(rel, { bytes: bytes.get(sha)!, mode });

  for (const [rel, exp] of expected.files) {
    const act = actualFiles.get(rel);
    if (!act) {
      mismatches.push(`missing-in-kit:${rel}`);
      continue;
    }
    if (act.mode !== exp.mode) {
      mismatches.push(
        `mode-mismatch:${rel} (expected ${exp.mode}, got ${act.mode})`,
      );
    }
    if (sha256Bytes(act.bytes) !== sha256Bytes(exp.bytes)) {
      mismatches.push(`content-mismatch:${rel}`);
    }
  }
  for (const rel of actualFiles.keys()) {
    if (!expected.files.has(rel)) {
      mismatches.push(`unexpected-extra-in-kit:${rel}`);
    }
  }
  if (expectedKitTree !== actualKitTree) {
    mismatches.push(
      `tree-sha-mismatch (expected ${expectedKitTree}, got ${actualKitTree})`,
    );
  }

  const expectedFullHash = hashFileMap(expected.files).buildHash;
  const actualFullHash = hashFileMap(actualFiles).buildHash;

  return {
    ok:
      mismatches.length === 0 &&
      expectedFullHash === actualFullHash &&
      expectedKitTree === actualKitTree,
    elapsedMs: Math.round(performance.now() - t0),
    tag: opts.tag,
    expectedBuildHash: expectedFullHash,
    actualBuildHash: actualFullHash,
    expectedKitTree,
    actualKitTree,
    mismatches,
  };
}
