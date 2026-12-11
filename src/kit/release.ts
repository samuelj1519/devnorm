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
import {
  getHeadCommit,
  getHeadTree,
  git,
  gitBuffer,
  gitOrThrow,
  isCleanWorkingTree,
} from "../shared/git.ts";
import { hashFileMap, sha256Bytes } from "../shared/hash.ts";
import { buildKit, type KitFile } from "./build.ts";
import { computeToolchainLockHash, type VerifyAttestation } from "./verify.ts";

export type RemoteOutcome =
  "confirmed" | "incomplete" | "rejected" | "conflict" | "unknown";

export interface ReadbackResult {
  remote: string;
  outcome: RemoteOutcome;
  remoteMain: string | null;
  remoteTag: string | null;
  remoteTagPeeled: string | null;
  expectedCommit: string;
  expectedTagObject: string;
  detail?: string;
}

/**
 * Write an in-memory file map directly into a Git repository's object database via
 * `git hash-object -w` + recursive `git mktree` (ZERO working-tree mutation, ZERO sync locks).
 */
export function writeFileMapToGitTree(
  kitRepoDir: string,
  files: Map<string, KitFile>,
): string {
  interface TreeNode {
    files: Map<string, { mode: string; blob: string }>;
    dirs: Map<string, TreeNode>;
  }
  const makeNode = (): TreeNode => ({ files: new Map(), dirs: new Map() });
  const root = makeNode();

  for (const [rel, f] of files) {
    const blob = gitBuffer(["hash-object", "-w", "--stdin"], {
      cwd: kitRepoDir,
      input: Buffer.from(f.bytes),
    })
      .toString("utf8")
      .trim();
    const parts = rel.split("/");
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = makeNode();
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    const name = parts[parts.length - 1]!;
    cur.files.set(name, {
      mode: f.mode === "0755" ? "100755" : "100644",
      blob,
    });
  }

  function buildTree(node: TreeNode): string {
    const lines: string[] = [];
    for (const [name, info] of [...node.files.entries()].sort(([a], [b]) =>
      a < b ? -1 : 1,
    )) {
      lines.push(`${info.mode} blob ${info.blob}\t${name}`);
    }
    for (const [name, sub] of [...node.dirs.entries()].sort(([a], [b]) =>
      a < b ? -1 : 1,
    )) {
      const subHash = buildTree(sub);
      lines.push(`040000 tree ${subHash}\t${name}`);
    }
    return gitOrThrow(["mktree"], {
      cwd: kitRepoDir,
      input: lines.join("\n") + "\n",
    }).trim();
  }

  return buildTree(root);
}

/**
 * Read back remote `main`, annotated tag object, and peeled commit SHA via `git ls-remote`.
 * Distinguishes `confirmed`, `incomplete`, `conflict`, and `unknown` (isomorphic to `ReleaseRefs.tla`).
 */
export function readbackRemote(opts: {
  repoDir: string;
  remote: string;
  tag: string;
  expectedCommit: string;
  expectedTagObject: string;
  expectedOldMain: string | null;
}): ReadbackResult {
  const ls = git(
    [
      "ls-remote",
      opts.remote,
      "refs/heads/main",
      `refs/tags/${opts.tag}`,
      `refs/tags/${opts.tag}^{}`,
    ],
    {
      cwd: opts.repoDir,
    },
  );
  if (ls.code !== 0) {
    return {
      remote: opts.remote,
      outcome: "unknown",
      remoteMain: null,
      remoteTag: null,
      remoteTagPeeled: null,
      expectedCommit: opts.expectedCommit,
      expectedTagObject: opts.expectedTagObject,
      detail: ls.stderr.trim(),
    };
  }

  let remoteMain: string | null = null;
  let remoteTag: string | null = null;
  let remoteTagPeeled: string | null = null;
  for (const line of ls.stdout.trim().split("\n").filter(Boolean)) {
    const [sha, ref] = line.split(/\s+/);
    if (!sha || !ref) continue;
    if (ref === "refs/heads/main") remoteMain = sha;
    else if (ref === `refs/tags/${opts.tag}`) remoteTag = sha;
    else if (ref === `refs/tags/${opts.tag}^{}`) remoteTagPeeled = sha;
  }

  const tagMatches =
    remoteTag === opts.expectedTagObject &&
    remoteTagPeeled === opts.expectedCommit;
  const mainMatches = remoteMain === opts.expectedCommit;

  if (mainMatches && tagMatches) {
    return {
      remote: opts.remote,
      outcome: "confirmed",
      remoteMain,
      remoteTag,
      remoteTagPeeled,
      expectedCommit: opts.expectedCommit,
      expectedTagObject: opts.expectedTagObject,
    };
  }

  // Conflict if remote tag exists with a different object, or remote main moved away from both expectedOldMain and expectedCommit
  if (remoteTag && !tagMatches) {
    return {
      remote: opts.remote,
      outcome: "conflict",
      remoteMain,
      remoteTag,
      remoteTagPeeled,
      expectedCommit: opts.expectedCommit,
      expectedTagObject: opts.expectedTagObject,
      detail: "remote-tag-conflict",
    };
  }
  if (
    remoteMain &&
    remoteMain !== opts.expectedCommit &&
    opts.expectedOldMain &&
    remoteMain !== opts.expectedOldMain
  ) {
    return {
      remote: opts.remote,
      outcome: "conflict",
      remoteMain,
      remoteTag,
      remoteTagPeeled,
      expectedCommit: opts.expectedCommit,
      expectedTagObject: opts.expectedTagObject,
      detail: "remote-main-diverged",
    };
  }

  return {
    remote: opts.remote,
    outcome: "incomplete",
    remoteMain,
    remoteTag,
    remoteTagPeeled,
    expectedCommit: opts.expectedCommit,
    expectedTagObject: opts.expectedTagObject,
  };
}

function pushAtomicWithReadback(opts: {
  repoDir: string;
  remote: string;
  tag: string;
  expectedCommit: string;
  expectedTagObject: string;
  expectedOldMain: string | null;
}): ReadbackResult {
  // Check current remote first for idempotent resume (e.g. source already pushed, resuming kit)
  const before = readbackRemote(opts);
  if (
    before.outcome === "confirmed" ||
    before.outcome === "conflict" ||
    before.outcome === "unknown"
  ) {
    return before;
  }
  const leaseArgs = opts.expectedOldMain
    ? [`--force-with-lease=refs/heads/main:${opts.expectedOldMain}`]
    : [];
  const push = git(
    [
      "push",
      "--atomic",
      ...leaseArgs,
      opts.remote,
      "refs/heads/main",
      `refs/tags/${opts.tag}`,
    ],
    { cwd: opts.repoDir },
  );
  const after = readbackRemote(opts);
  if (push.code !== 0 && after.outcome === "incomplete") {
    return {
      ...after,
      outcome: "rejected",
      detail: push.stderr.trim() || push.stdout.trim(),
    };
  }
  return after;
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
  sourceDir: string,
  version: string,
  sourceCommit: string,
): string | null {
  const changelogPath = path.join(sourceDir, "CHANGELOG.md");
  if (existsSync(changelogPath)) {
    const extracted = extractChangelogSection(
      readFileSync(changelogPath, "utf8"),
      version,
    );
    if (extracted) return extracted;
  }
  const subj = git(["log", "-1", "--format=%s", sourceCommit], {
    cwd: sourceDir,
  });
  if (subj.code === 0 && subj.stdout.trim().length > 0) {
    return subj.stdout.trim();
  }
  return null;
}

function ensureTag(
  repoDir: string,
  tag: string,
  commit: string,
  message: string,
  sign: boolean,
): string {
  const existing = git(["rev-parse", "--verify", `refs/tags/${tag}`], {
    cwd: repoDir,
  });
  if (existing.code === 0) {
    const peeled = gitOrThrow(["rev-parse", `refs/tags/${tag}^{commit}`], {
      cwd: repoDir,
    }).trim();
    if (peeled !== commit) {
      throw new Error(
        `Tag ${tag} already exists pointing to ${peeled}, expected ${commit}`,
      );
    }
    return existing.stdout.trim();
  }
  const args = sign
    ? ["tag", "-s", tag, commit, "-m", message]
    : ["tag", "-a", tag, commit, "-m", message];
  gitOrThrow(args, { cwd: repoDir });
  return gitOrThrow(["rev-parse", `refs/tags/${tag}`], { cwd: repoDir }).trim();
}

/**
 * One-command atomic, idempotent two-repo release (`devnorm` source -> `devnorm-kit` projection).
 * - Uses Git plumbing + CAS `update-ref` (zero Kit working-tree mutations, zero sync locks).
 * - Enforces source push confirmation BEFORE kit push (`KitFollowsSource`).
 * - Idempotently resumes if source succeeded and kit failed on a previous attempt.
 */
export async function releaseVersion(opts: {
  sourceDir: string;
  kitDir?: string | undefined;
  version: string;
  dryRun?: boolean | undefined;
  localOnly?: boolean | undefined;
  allowLocalVerify?: boolean | undefined;
  sign?: boolean | undefined;
  sourceRemote?: string | undefined;
  kitRemote?: string | undefined;
}) {
  const tag = opts.version.startsWith("v") ? opts.version : `v${opts.version}`;
  const version = tag.slice(1);
  if (!isCleanWorkingTree(opts.sourceDir)) {
    throw new Error(
      "Source working tree is dirty; commit all changes before releasing.",
    );
  }

  const sourceCommit = getHeadCommit(opts.sourceDir);
  const sourceTree = getHeadTree(opts.sourceDir);
  const toolchainLockHash = computeToolchainLockHash(opts.sourceDir);

  // Verify tree attestation exists (reject unverified releases)
  const key = sha256Bytes(`${sourceTree}:${toolchainLockHash}:full`);
  const attPath = path.join(opts.sourceDir, ".cache", "verify", `${key}.json`);
  if (!existsSync(attPath)) {
    throw new Error(
      `Missing passing verify attestation for tree ${sourceTree}. Run \`bun run verify\` first.`,
    );
  }
  const att = JSON.parse(readFileSync(attPath, "utf8")) as VerifyAttestation;
  if (
    !att.ok ||
    att.tree !== sourceTree ||
    att.toolchainLockHash !== toolchainLockHash
  ) {
    throw new Error(
      "Stored verify attestation is invalid or stale for current HEAD tree.",
    );
  }
  if (!opts.allowLocalVerify && !process.env.CI) {
    throw new Error(
      "Local `.cache/verify` attestation requires `--allow-local-verify` outside CI (C-Clean-Gates).",
    );
  }

  const built = await buildKit(opts.sourceDir, {
    version,
    dirty: false,
    sourceCommit,
    sourceTree,
  });

  if (opts.dryRun) {
    return {
      ok: true,
      mode: "dry-run",
      version,
      tag,
      sourceCommit,
      sourceTree,
      buildHash: built.buildHash,
      kitFiles: built.files.size,
      elapsedMs: built.elapsedMs,
    };
  }

  const sign = opts.sign ?? false;
  const sourceTagObj = ensureTag(
    opts.sourceDir,
    tag,
    sourceCommit,
    `DevNorm ${version}\n\nBuild-Hash: ${built.buildHash}\nSource-Tree: ${sourceTree}`,
    sign,
  );

  let kitCommit: string | null = null;
  let kitTree: string | null = null;
  let kitTagObj: string | null = null;
  let expectedOldKitMain: string | null = null;

  if (opts.kitDir) {
    const kitMainProbe = git(["rev-parse", "--verify", "refs/heads/main"], {
      cwd: opts.kitDir,
    });
    expectedOldKitMain =
      kitMainProbe.code === 0 ? kitMainProbe.stdout.trim() : null;

    kitTree = writeFileMapToGitTree(opts.kitDir, built.files);
    // Idempotency: if Kit main already has this exact tree and Source-Commit trailer, reuse commit
    if (expectedOldKitMain) {
      const existingTree = gitOrThrow(
        ["rev-parse", `${expectedOldKitMain}^{tree}`],
        { cwd: opts.kitDir },
      ).trim();
      const existingMsg = gitOrThrow(
        ["log", "-1", "--format=%B", expectedOldKitMain],
        { cwd: opts.kitDir },
      );
      if (
        existingTree === kitTree &&
        existingMsg.includes(`Source-Commit: ${sourceCommit}`)
      ) {
        kitCommit = expectedOldKitMain;
      }
    }

    if (!kitCommit) {
      const summaryBody = resolveReleaseSummaryBody(
        opts.sourceDir,
        version,
        sourceCommit,
      );
      const msg = formatKitCommitMessage({
        version,
        summaryBody,
        sourceCommit,
        sourceTree,
        buildHash: built.buildHash,
        verifyKey: att.key,
      });
      const commitArgs = expectedOldKitMain
        ? ["commit-tree", kitTree, "-p", expectedOldKitMain, "-m", msg]
        : ["commit-tree", kitTree, "-m", msg];
      kitCommit = gitOrThrow(commitArgs, { cwd: opts.kitDir }).trim();

      // Atomic compare-and-swap on Kit refs/heads/main (replaces sync lock/journal/backups)
      const casArgs = expectedOldKitMain
        ? ["update-ref", "refs/heads/main", kitCommit, expectedOldKitMain]
        : [
            "update-ref",
            "refs/heads/main",
            kitCommit,
            "0000000000000000000000000000000000000000",
          ];
      gitOrThrow(casArgs, { cwd: opts.kitDir });
    }

    kitTagObj = ensureTag(
      opts.kitDir,
      tag,
      kitCommit,
      `DevNorm Kit ${version}\n\nSource-Commit: ${sourceCommit}\nBuild-Hash: ${built.buildHash}`,
      sign,
    );
  }

  if (opts.localOnly) {
    return {
      ok: true,
      mode: "local",
      version,
      tag,
      sourceCommit,
      sourceTagObj,
      kitCommit,
      kitTree,
      kitTagObj,
      buildHash: built.buildHash,
    };
  }

  // Push source FIRST, confirm via readback, THEN push kit (`KitFollowsSource`)
  // Lease against local tracking ref `refs/remotes/<remote>/main` (or parent commit), NEVER blind `ls-remote`,
  // so a concurrent foreign writer on the remote always triggers `conflict` (`PreserveForeign`)!
  const sourceRemote = opts.sourceRemote ?? "origin";
  const srcTrack = git(
    ["rev-parse", "--verify", `refs/remotes/${sourceRemote}/main`],
    { cwd: opts.sourceDir },
  );
  let expectedOldSrcMain = srcTrack.code === 0 ? srcTrack.stdout.trim() : null;
  if (!expectedOldSrcMain) {
    const parentProbe = git(["rev-parse", "--verify", `${sourceCommit}^`], {
      cwd: opts.sourceDir,
    });
    expectedOldSrcMain =
      parentProbe.code === 0 ? parentProbe.stdout.trim() : null;
  }
  const srcReadback = pushAtomicWithReadback({
    repoDir: opts.sourceDir,
    remote: sourceRemote,
    tag,
    expectedCommit: sourceCommit,
    expectedTagObject: sourceTagObj,
    expectedOldMain:
      expectedOldSrcMain === sourceCommit ? sourceCommit : expectedOldSrcMain,
  });

  if (srcReadback.outcome !== "confirmed") {
    return {
      ok: false,
      mode: "push",
      stage: "source",
      sourceReadback: srcReadback,
      kitReadback: null,
    };
  }

  let kitReadback: ReadbackResult | null = null;
  if (opts.kitDir && kitCommit && kitTagObj) {
    const kitRemote = opts.kitRemote ?? "origin";
    // On resume when local kit main already equals kitCommit, still query remote main (or parent)
    // so `--force-with-lease` and `remote-main-diverged` conflict checks stay active!
    let expectedRemoteOldKitMain = expectedOldKitMain;
    if (expectedRemoteOldKitMain === kitCommit) {
      const parentProbe = git(["rev-parse", "--verify", `${kitCommit}^`], {
        cwd: opts.kitDir,
      });
      expectedRemoteOldKitMain =
        parentProbe.code === 0 ? parentProbe.stdout.trim() : null;
    }
    kitReadback = pushAtomicWithReadback({
      repoDir: opts.kitDir,
      remote: kitRemote,
      tag,
      expectedCommit: kitCommit,
      expectedTagObject: kitTagObj,
      expectedOldMain: expectedRemoteOldKitMain,
    });
  }

  return {
    ok: !kitReadback || kitReadback.outcome === "confirmed",
    mode: "push",
    version,
    tag,
    buildHash: built.buildHash,
    sourceReadback: srcReadback,
    kitReadback,
  };
}

/**
 * Independent <1 s mathematical verification: recomputes `buildKit` from the source repo tag
 * and compares every path, mode, and byte against the Kit repo commit/tag tree.
 * Replaces Kit-side `make check`, second human review, and `role: kit` handoff JSON.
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
  const isoSource = mkdtempSync(path.join(tmpdir(), "devnorm-verify-kit-"));
  let expected: Awaited<ReturnType<typeof buildKit>>;
  try {
    const tarBuf = gitBuffer(["archive", "--format=tar", sourceCommit], {
      cwd: opts.sourceDir,
    });
    const untar = spawnSync("tar", ["-xf", "-", "-C", isoSource], {
      input: tarBuf,
      encoding: "utf8",
    });
    if ((untar.status ?? 1) !== 0) {
      throw new Error(`tar extract failed for ${opts.tag}: ${untar.stderr}`);
    }
    const srcNm = path.join(opts.sourceDir, "node_modules");
    const dstNm = path.join(isoSource, "node_modules");
    if (existsSync(srcNm) && !existsSync(dstNm)) {
      symlinkSync(srcNm, dstNm);
    }
    expected = await buildKit(isoSource, {
      version,
      dirty: false,
      sourceCommit,
      sourceTree,
    });
  } finally {
    rmSync(isoSource, { recursive: true, force: true });
  }

  // Read every file directly from Kit's tag tree via git plumbing
  const kitCommit = gitOrThrow(
    ["rev-parse", `refs/tags/${opts.tag}^{commit}`],
    { cwd: opts.kitDir },
  ).trim();
  const lsTree = gitOrThrow(["ls-tree", "-r", "-z", kitCommit], {
    cwd: opts.kitDir,
  });
  const actualFiles = new Map<string, KitFile>();
  for (const entry of lsTree.split("\0").filter(Boolean)) {
    const [meta, rel] = entry.split("\t");
    if (!meta || !rel) continue;
    const [modeRaw, type, blobSha] = meta.split(" ");
    if (type !== "blob" || !blobSha) continue;
    const bytes = new Uint8Array(
      gitBuffer(["cat-file", "blob", blobSha], { cwd: opts.kitDir }),
    );
    actualFiles.set(rel, {
      bytes,
      mode: modeRaw === "100755" ? "0755" : "0644",
    });
  }

  const mismatches: string[] = [];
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

  const expectedFullHash = hashFileMap(expected.files).buildHash;
  const actualFullHash = hashFileMap(actualFiles).buildHash;

  return {
    ok: mismatches.length === 0 && expectedFullHash === actualFullHash,
    elapsedMs: Math.round(performance.now() - t0),
    tag: opts.tag,
    expectedBuildHash: expectedFullHash,
    actualBuildHash: actualFullHash,
    mismatches,
  };
}
