import {
  activeTasks,
  unresolvedScopes,
  removedContribution,
  attachScope,
  isContributor,
  linkFindings,
  registerTargets,
  routeRevision,
} from "./tasks.ts";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import {
  getHeadCommit,
  getHeadTree,
  getStagedTree,
  git,
  resolveGitRepoRoot,
} from "../shared/git.ts";
import { sha256Bytes } from "../shared/hash.ts";
import { healthTaskSummary } from "./health-measures.ts";
import { readPlanSet } from "./plan.ts";
import {
  checkRepair,
  recordRepair,
  repairHistory,
  summarizeRepairs,
  type Repair,
} from "./repair.ts";
import {
  evaluateRouteStrict,
  registeredCards,
  specialistCards,
  type StrictRouteInput,
  type RouteVerdict,
} from "./route.ts";
import { openStateDb, withImmediateTx } from "./state.ts";

export interface DisqualificationRecord {
  review_id: string;
  reviewer_session: string;
  candidate_id: string;
  candidate_tree: string;
  candidate_head_sha: string;
  base_sha: string;
  task_id: string | null;
  changed_paths_json: string;
  patch_ids_json: string;
  file_blobs_json: string;
  added_lines_json: string;
}

const ZERO_OID = "0000000000000000000000000000000000000000";
const EMPTY_BLOB_OID = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

function isBoilerplateAddedLine(trimmed: string): boolean {
  if (trimmed.length < 12) return true;
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("--")
  ) {
    return true;
  }
  if (
    /^import\b/.test(trimmed) ||
    /^export\s+\*\s+from\b/.test(trimmed) ||
    /^export\s+(?:type\s+)?\{[^=]*\}\s+from\b/.test(trimmed) ||
    /^from\s+\S+\s+import\b/.test(trimmed) ||
    /^use\s+\S+;/.test(trimmed) ||
    /^package\s+\S+/.test(trimmed) ||
    trimmed === '"use strict";' ||
    trimmed === "'use strict';" ||
    trimmed === '"use strict"' ||
    trimmed === "'use strict'"
  ) {
    return true;
  }
  return false;
}

function getGitBlobSize(cwd: string, oid: string): number {
  if (!oid || oid === ZERO_OID || oid === EMPTY_BLOB_OID) return 0;
  const r = git(["cat-file", "-s", oid], { cwd });
  if (r.code !== 0) return 0;
  const n = Number(r.stdout.trim());
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function splitNulPaths(raw: string): string[] {
  return raw.split("\0").filter(Boolean);
}

function isGitAncestor(cwd: string, ancestor: string, desc: string): boolean {
  if (!ancestor || !desc) return false;
  return (
    git(["merge-base", "--is-ancestor", ancestor, desc], { cwd }).code === 0
  );
}

function resolveDefaultBranchCommit(cwd: string): string | null {
  for (const ref of ["refs/heads/main", "refs/heads/master"]) {
    const r = git(["rev-parse", "--verify", `${ref}^{commit}`], { cwd });
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

function diffTreePaths(
  cwd: string,
  baseRef: string,
  treeRef: string,
): string[] {
  const r = git(
    [
      "-c",
      "core.quotepath=false",
      "-c",
      "diff.relative=false",
      "diff-tree",
      "-r",
      "--name-only",
      "-z",
      baseRef,
      treeRef,
    ],
    { cwd },
  );
  if (r.code !== 0) return [];
  return splitNulPaths(r.stdout);
}

function diffTreeFileBlobs(
  cwd: string,
  baseRef: string,
  treeRef: string,
): Map<string, string> {
  const out = new Map<string, string>();
  const r = git(
    [
      "-c",
      "core.quotepath=false",
      "-c",
      "diff.relative=false",
      "diff-tree",
      "-r",
      "--raw",
      "--no-renames",
      "-z",
      baseRef,
      treeRef,
    ],
    { cwd },
  );
  if (r.code !== 0) return out;
  const parts = r.stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]!;
    const filePath = parts[i + 1]!;
    if (!meta || !filePath) continue;
    const fields = meta.replace(/^:/, "").split(/\s+/);
    const dstOid = fields[3];
    const status = fields[4] ?? "";
    if (dstOid && dstOid !== ZERO_OID && !status.startsWith("D")) {
      out.set(filePath, dstOid);
    }
  }
  return out;
}

function collectPatchIdsInRange(
  cwd: string,
  baseRef: string,
  headRef: string,
): string[] {
  if (!baseRef || !headRef || baseRef === headRef) return [];
  const revs = git(["rev-list", `${baseRef}..${headRef}`], { cwd });
  if (revs.code !== 0) return [];
  const ids = new Set<string>();
  // Keep one patch boundary per commit, including combined merge diffs. Split
  // failed batches down to single commits so a large patch cannot hide siblings.
  function collect(commits: string[]) {
    if (!commits.length) return;
    const patch = git(
      [
        "show",
        "--no-color",
        ...(commits.length === 1
          ? ["--format=", commits[0]!]
          : ["--no-walk=unsorted", "--stdin", "--format=commit %H"]),
      ],
      { cwd, input: commits.length === 1 ? "" : commits.join("\n") + "\n" },
    );
    const result =
      patch.code === 0 &&
      git(["patch-id", "--stable"], { cwd, input: patch.stdout });
    if (result && result.code === 0) {
      for (const row of result.stdout.split("\n")) {
        const id = row.split(" ", 1)[0];
        if (id && id !== ZERO_OID) ids.add(id);
      }
    } else if (commits.length > 1) {
      const mid = Math.floor(commits.length / 2);
      collect(commits.slice(0, mid));
      collect(commits.slice(mid));
    }
  }
  const commits = revs.stdout.split("\n").filter(Boolean);
  for (let i = 0; i < commits.length; i += 128)
    collect(commits.slice(i, i + 128));
  return [...ids].sort();
}

function extractAddedLineHashesFromUnifiedDiff(
  unifiedDiff: string,
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  let currentFile: string | null = null;
  for (const rawLine of unifiedDiff.split("\n")) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice("+++ b/".length);
      continue;
    }
    if (rawLine.startsWith("+++ /dev/null")) {
      currentFile = null;
      continue;
    }
    if (!currentFile || !rawLine.startsWith("+") || rawLine.startsWith("+++")) {
      continue;
    }
    const trimmed = rawLine.slice(1).trim();
    if (isBoilerplateAddedLine(trimmed)) continue;
    let set = result.get(currentFile);
    if (!set) {
      set = new Set();
      result.set(currentFile, set);
    }
    set.add(sha256Bytes(trimmed).slice(0, 16));
  }
  return result;
}

function collectAddedLineHashesForDiff(
  cwd: string,
  args: string[],
): Map<string, Set<string>> {
  const r = git(
    [
      "-c",
      "core.quotepath=false",
      "-c",
      "diff.relative=false",
      ...args,
      "-U0",
      "--no-color",
    ],
    {
      cwd,
    },
  );
  if (r.code !== 0 || !r.stdout) return new Map();
  return extractAddedLineHashesFromUnifiedDiff(r.stdout);
}

/**
 * Capture paths, stable patch-ids, non-base file blob SHAs, and non-trivial added-line
 * fingerprints associated with a review at handoff time so rebase/amend/squash cannot
 * re-admit the disqualified reviewer while avoiding false positives on unrelated tasks.
 */
function collectHandoffFingerprints(
  cwd: string,
  baseSha: string,
  candidateTree: string,
  candidateHeadSha: string,
): {
  changedPaths: string[];
  patchIds: string[];
  fileBlobs: Record<string, string[]>;
  addedLines: Record<string, string[]>;
} {
  cwd = resolveGitRepoRoot(cwd) ?? cwd;
  const paths = new Set<string>();
  const patchIdSet = new Set<string>();
  const blobMap = new Map<string, Set<string>>();
  const lineMap = new Map<string, Set<string>>();

  function add(map: Map<string, Set<string>>, file: string, item: string) {
    if (!map.has(file)) map.set(file, new Set());
    map.get(file)!.add(item);
  }
  function addBlob(file: string, oid: string) {
    if (oid && oid !== ZERO_OID) add(blobMap, file, oid);
  }
  function mergeLines(args: string[]) {
    for (const [file, hashes] of collectAddedLineHashesForDiff(cwd, args))
      for (const h of hashes) add(lineMap, file, h);
  }
  function addDelta(base: string, tree: string) {
    for (const p of diffTreePaths(cwd, base, tree)) paths.add(p);
    for (const [p, oid] of diffTreeFileBlobs(cwd, base, tree)) addBlob(p, oid);
    mergeLines(["diff-tree", "-p", base, tree]);
  }
  function addPatches(base: string, head: string) {
    for (const id of collectPatchIdsInRange(cwd, base, head))
      patchIdSet.add(id);
  }

  let diffBase = baseSha;
  if (diffBase === candidateHeadSha) {
    const parent = git(["rev-parse", "--verify", `${candidateHeadSha}^`], {
      cwd,
    });
    if (parent.code === 0 && parent.stdout.trim()) {
      diffBase = parent.stdout.trim();
    }
  }
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd,
  });
  const hasDelta =
    git(["diff", "--quiet", candidateTree, "--"], { cwd }).code === 1 ||
    untracked.stdout.length > 0;
  if (diffBase && !hasDelta) {
    addDelta(diffBase, candidateTree);
    addPatches(diffBase, candidateHeadSha);
  }
  const headCommitRes = git(["rev-parse", "--verify", "HEAD^{commit}"], {
    cwd,
  });
  const headCommit =
    headCommitRes.code === 0 ? headCommitRes.stdout.trim() : "";
  const headTreeRes = git(["rev-parse", "--verify", "HEAD^{tree}"], { cwd });
  if (headTreeRes.code === 0 && headTreeRes.stdout.trim()) {
    const headTree = headTreeRes.stdout.trim();
    if (headTree !== candidateTree) addDelta(candidateTree, headTree);
  }
  if (
    candidateHeadSha &&
    headCommit &&
    headCommit !== candidateHeadSha &&
    isGitAncestor(cwd, candidateHeadSha, headCommit)
  ) {
    addPatches(candidateHeadSha, headCommit);
  }

  const edited = new Set(splitNulPaths(untracked.stdout));
  for (const args of [
    ["diff", "--no-relative", "--cached", candidateTree, "--name-only", "-z"],
    ["diff", "--no-relative", "--name-only", "-z"],
  ]) {
    const r = git(args, { cwd });
    if (r.code === 0) for (const p of splitNulPaths(r.stdout)) edited.add(p);
  }
  // Keep Git filters and mode handling. Path arguments are literal, even with
  // tabs, newlines or pathspec metacharacters. Split on errors to isolate files.
  function record(files: string[]) {
    const read = (...args: string[]) =>
      git(["--literal-pathspecs", ...args, "--", ...files], { cwd });
    const base = read("ls-tree", "-z", candidateTree);
    const index = read("ls-files", "--stage", "-z");
    const regular = files.filter((f) => {
      try {
        return statSync(path.join(cwd, f)).isFile();
      } catch {
        return false;
      }
    });
    const work = regular.length
      ? git(["hash-object", "--", ...regular.map((f) => path.join(cwd, f))], {
          cwd,
        })
      : null;
    if (files.length > 1 && (base.code || index.code || work?.code)) {
      const mid = Math.floor(files.length / 2);
      record(files.slice(0, mid));
      record(files.slice(mid));
      return;
    }
    const originals = new Map<string, string>();
    for (const line of splitNulPaths(base.stdout)) {
      const tab = line.indexOf("\t");
      originals.set(line.slice(tab + 1), line.slice(0, tab).split(" ")[2]!);
    }
    for (const line of splitNulPaths(index.stdout)) {
      const tab = line.indexOf("\t"),
        file = line.slice(tab + 1);
      const [, oid, stage] = line.slice(0, tab).split(" ");
      if (
        stage === "0" &&
        edited.has(file) &&
        oid &&
        oid !== originals.get(file)
      )
        addBlob(file, oid);
    }
    if (work?.code === 0) {
      const hashes = work.stdout.trim().split("\n");
      regular.forEach((file, i) => {
        const oid = hashes[i];
        if (oid && oid !== originals.get(file)) addBlob(file, oid);
      });
    }
  }
  const files = [...edited];
  for (const file of files) paths.add(file);
  for (let i = 0; i < files.length; i += 128) record(files.slice(i, i + 128));
  mergeLines(["diff", "--cached", candidateTree]);
  mergeLines(["diff"]);
  const sorted = (map: Map<string, Set<string>>) =>
    Object.fromEntries(
      [...map].map(([file, values]) => [file, [...values].sort()]),
    );
  return {
    changedPaths: [...paths].sort(),
    patchIds: [...patchIdSet].sort(),
    fileBlobs: sorted(blobMap),
    addedLines: sorted(lineMap),
  };
}

/**
 * Evaluate whether `reviewerSession` is disqualified for the candidate (including successor
 * commits, rebased/amended/squashed rewrites, or same-task re-opens after reviewer code entered
 * the candidate), while preserving eligibility for unrelated tasks even on overlapping filenames
 * and tasks started after the handed-off work merged.
 */
export function findDisqualifyingHandoff(opts: {
  cwd: string;
  reviewerSession: string;
  candidateId: string;
  candidateTree: string;
  candidateHeadSha: string;
  baseSha: string;
  baseExplicit: boolean;
  taskId?: string | null | undefined;
  disqualifications: DisqualificationRecord[];
}): DisqualificationRecord | null {
  const reviewer = opts.reviewerSession.trim();
  const defaultBranch = resolveDefaultBranchCommit(opts.cwd);
  function byBase<T>(load: (base: string) => T) {
    const cache = new Map<string, T>();
    return (base: string) => {
      if (!cache.has(base)) cache.set(base, load(base));
      return cache.get(base)!;
    };
  }
  const getNewPaths = byBase(
    (base) => new Set(diffTreePaths(opts.cwd, base, opts.candidateTree)),
  );
  const getNewBlobs = byBase((base) =>
    diffTreeFileBlobs(opts.cwd, base, opts.candidateTree),
  );
  const getNewPatchIds = byBase(
    (base) =>
      new Set(collectPatchIdsInRange(opts.cwd, base, opts.candidateHeadSha)),
  );
  const getNewAddedLines = byBase((base) =>
    collectAddedLineHashesForDiff(opts.cwd, [
      "diff-tree",
      "-p",
      base,
      opts.candidateTree,
    ]),
  );

  function decode(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  function list(raw: string): string[] {
    const parsed = decode(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : [];
  }
  function index(raw: string): Record<string, string[]> {
    const parsed = decode(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string[]>)
      : {};
  }

  for (const d of opts.disqualifications) {
    if (d.reviewer_session !== reviewer) continue;

    // Rule 1: exact same candidate ID or candidate tree
    if (
      d.candidate_id === opts.candidateId ||
      d.candidate_tree === opts.candidateTree
    ) {
      return d;
    }

    // Rule 2: explicit same task ID
    if (opts.taskId && d.task_id && d.task_id === opts.taskId) {
      return d;
    }

    // Determine real exclusion base (never let implicit `baseSha === candidateHeadSha` mask lineage)
    let exclBase: string | null = null;
    if (opts.baseExplicit) {
      exclBase = opts.baseSha;
    } else if (
      d.base_sha &&
      d.base_sha !== d.candidate_head_sha &&
      isGitAncestor(opts.cwd, d.base_sha, opts.candidateHeadSha)
    ) {
      exclBase = d.base_sha;
    } else if (
      defaultBranch &&
      defaultBranch !== opts.candidateHeadSha &&
      isGitAncestor(opts.cwd, defaultBranch, opts.candidateHeadSha)
    ) {
      exclBase = defaultBranch;
    }

    // Rule 3: Git lineage — disqualified commit lies strictly in the unmerged candidate range
    if (
      d.candidate_head_sha &&
      isGitAncestor(opts.cwd, d.candidate_head_sha, opts.candidateHeadSha)
    ) {
      const alreadyMergedIntoBase =
        exclBase !== null &&
        isGitAncestor(opts.cwd, d.candidate_head_sha, exclBase);
      if (!alreadyMergedIntoBase) {
        return d;
      }
    }

    // Rule 4: Rebase/amend/squash content fingerprint matching (patch-id, non-base file blobs,
    // and non-trivial added-line hashes). Works across rebase onto advanced main AND avoids
    // false positives when two unrelated tasks modify different parts of the same filename.
    let diffBase = exclBase;
    if (!diffBase) {
      const parent = git(
        ["rev-parse", "--verify", `${opts.candidateHeadSha}^`],
        { cwd: opts.cwd },
      );
      if (parent.code === 0 && parent.stdout.trim()) {
        diffBase = parent.stdout.trim();
      }
    }
    if (!diffBase) continue;

    const alreadyMergedIntoBase =
      Boolean(d.candidate_head_sha) &&
      isGitAncestor(opts.cwd, d.candidate_head_sha, diffBase);
    if (alreadyMergedIntoBase) continue;

    const oldPatchIds = list(d.patch_ids_json);
    const oldFileBlobs = index(d.file_blobs_json);
    const oldAddedLines = index(d.added_lines_json);
    const oldPaths = list(d.changed_paths_json);

    const hasContentFingerprints =
      oldPatchIds.length > 0 ||
      Object.keys(oldFileBlobs).length > 0 ||
      Object.keys(oldAddedLines).length > 0;

    if (hasContentFingerprints) {
      if (opts.taskId && d.task_id && opts.taskId !== d.task_id) {
        // A shared file, utility fragment or import in an unrelated task is not evidence of authorship.
        continue;
      }
      if (oldPatchIds.length > 0) {
        const newPatchIds = getNewPatchIds(diffBase);
        if (oldPatchIds.some((id) => newPatchIds.has(id))) {
          return d;
        }
      }
      if (Object.keys(oldFileBlobs).length > 0) {
        const newBlobs = getNewBlobs(diffBase);
        const oldAllBlobs = new Set<string>();
        for (const [p, oldOids] of Object.entries(oldFileBlobs)) {
          if (!Array.isArray(oldOids)) continue;
          const newOid = newBlobs.get(p);
          if (newOid && newOid !== EMPTY_BLOB_OID && oldOids.includes(newOid)) {
            return d;
          }
          for (const oid of oldOids) {
            if (oid && oid !== ZERO_OID && oid !== EMPTY_BLOB_OID) {
              oldAllBlobs.add(oid);
            }
          }
        }
        // Cross-path blob match: catches renamed + squashed reviewer modules (`R.ts -> calculation.ts`)
        if (oldAllBlobs.size > 0) {
          for (const newOid of newBlobs.values()) {
            if (
              oldAllBlobs.has(newOid) &&
              getGitBlobSize(opts.cwd, newOid) >= 24
            ) {
              return d;
            }
          }
        }
      }
      if (Object.keys(oldAddedLines).length > 0) {
        const newLines = getNewAddedLines(diffBase);
        // Same-path match first: catches single-line reviewer edits preserved in the same file
        // across squashes (boilerplate imports/comments are already excluded by isBoilerplateAddedLine).
        for (const [p, oldHashes] of Object.entries(oldAddedLines)) {
          const newSet = newLines.get(p);
          if (
            newSet &&
            Array.isArray(oldHashes) &&
            oldHashes.some((h) => newSet.has(h))
          ) {
            return d;
          }
        }
        // Cross-path match: catches reviewer code moved/renamed into another file + squashed.
        const oldUniqueLines = new Set<string>();
        for (const hashes of Object.values(oldAddedLines)) {
          if (Array.isArray(hashes)) {
            for (const h of hashes) oldUniqueLines.add(h);
          }
        }
        const newUniqueLines = new Set<string>();
        for (const set of newLines.values()) {
          for (const h of set) newUniqueLines.add(h);
        }
        let crossPathHits = 0;
        for (const h of oldUniqueLines) {
          if (newUniqueLines.has(h)) crossPathHits++;
        }
        const requiredHits = oldUniqueLines.size >= 2 ? 2 : 1;
        if (oldUniqueLines.size > 0 && crossPathHits >= requiredHits) {
          return d;
        }
      }
    } else if (
      oldPaths.length > 0 &&
      (d.base_sha === diffBase ||
        (Boolean(d.base_sha) &&
          d.base_sha === d.candidate_head_sha &&
          isGitAncestor(opts.cwd, diffBase, d.candidate_head_sha))) &&
      !(opts.taskId && d.task_id && opts.taskId !== d.task_id)
    ) {
      // Legacy pre-R4 disqualification rows without content fingerprints
      const newPaths = getNewPaths(diffBase);
      if (oldPaths.some((p) => newPaths.has(p))) {
        return d;
      }
    }
  }
  return null;
}

export function loadDisqualificationsForReviewer(
  db: Database,
  reviewer: string,
): DisqualificationRecord[] {
  const rows = db
    .query(
      `SELECT review_id, reviewer_session, candidate_id, candidate_tree,
              candidate_head_sha, base_sha, task_id, changed_paths_json,
              patch_ids_json, file_blobs_json, added_lines_json
       FROM review_disqualifications
       WHERE reviewer_session = ?1`,
    )
    .all(reviewer) as DisqualificationRecord[];
  const seen = new Set(rows.map((r) => r.review_id));
  // Legacy handoff_required rows written before review_disqualifications existed
  const legacy = db
    .query(
      `SELECT r.id AS review_id, r.reviewer_session, r.candidate_id, r.candidate_tree,
              COALESCE(m.candidate_head_sha, c.head_sha, '') AS candidate_head_sha,
              r.base_sha,
              m.task_id AS task_id
       FROM reviews r
       LEFT JOIN review_meta m ON m.review_id = r.id
       LEFT JOIN candidates c ON c.id = r.candidate_id
       WHERE r.status = 'handoff_required' AND r.reviewer_session = ?1`,
    )
    .all(reviewer) as Array<
    Omit<
      DisqualificationRecord,
      | "changed_paths_json"
      | "patch_ids_json"
      | "file_blobs_json"
      | "added_lines_json"
    >
  >;
  for (const l of legacy) {
    if (!seen.has(l.review_id)) {
      rows.push({
        ...l,
        changed_paths_json: "[]",
        patch_ids_json: "[]",
        file_blobs_json: "{}",
        added_lines_json: "{}",
      });
    }
  }
  return rows;
}

export function pinCandidate(opts: {
  cwd: string;
  authorSession: string;
  taskId?: string | undefined;
  stateDir?: string | undefined;
}) {
  if (!opts.authorSession.trim()) {
    return {
      ok: false as const,
      error: "author-session-required",
      candidateId: undefined,
    };
  }
  const headSha = getHeadCommit(opts.cwd);
  const headTree = getHeadTree(opts.cwd);
  const stagedTree = getStagedTree(opts.cwd);
  const taskId = opts.taskId?.trim() || null;
  let id = sha256Bytes(
    `${headSha}:${stagedTree}:${opts.authorSession.trim()}`,
  ).slice(0, 16);
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    const txRes = withImmediateTx(db, () => {
      const lookup = () =>
        db
          .query("SELECT task_id, created_at FROM candidates WHERE id=?")
          .get(id) as { task_id: string | null; created_at: string } | null;
      const active = activeTasks(db, opts.cwd);
      const detached = unresolvedScopes(db, opts.cwd);
      let existing = lookup();
      if (!taskId && detached.length)
        return {
          ok: false as const,
          error: "task-reattachment-required: pin --task with original ID",
          tasks: detached,
          candidateId: undefined,
        };
      if (
        taskId &&
        existing?.task_id &&
        taskId !== existing.task_id &&
        active.includes(taskId) &&
        active.includes(existing.task_id)
      ) {
        id = sha256Bytes(id + ":" + taskId).slice(0, 16);
        existing = lookup();
      }
      if (existing?.task_id && taskId && existing.task_id !== taskId) {
        return {
          ok: false as const,
          error: "candidate-task-conflict",
          candidateId: id,
          existingTaskId: existing.task_id,
          requestedTaskId: taskId,
        };
      }
      if (!existing?.task_id && !taskId && active.length > 1)
        return {
          ok: false as const,
          error: "ambiguous-task",
          tasks: active,
          candidateId: undefined,
        };
      const effectiveTaskId = taskId ?? existing?.task_id ?? active[0] ?? null;
      if (
        effectiveTaskId &&
        db
          .query("SELECT 1 FROM task_routes WHERE task_id=? AND tier='formal'")
          .get(effectiveTaskId)
      ) {
        if (
          db
            .query(
              "SELECT 1 FROM task_targets WHERE task_id=? GROUP BY task_id HAVING count(receipt)=count(*)",
            )
            .get(effectiveTaskId) &&
          !existing
        )
          return {
            ok: false as const,
            error: "task-completed-use-new-id",
            candidateId: undefined,
          };
        attachScope(db, opts.cwd, effectiveTaskId);
        registerTargets(db, opts.cwd, effectiveTaskId);
      }
      if (effectiveTaskId && !existing)
        db.query(
          "INSERT OR IGNORE INTO candidate_lineage SELECT ?,id FROM candidates WHERE task_id=? ORDER BY rowid DESC LIMIT 1",
        ).run(id, effectiveTaskId);
      const createdAt = existing?.created_at ?? new Date().toISOString();
      db.query(
        `INSERT INTO candidates (id, head_sha, head_tree, staged_tree, author_session, task_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
           head_sha = excluded.head_sha,
           head_tree = excluded.head_tree,
           staged_tree = excluded.staged_tree,
           author_session = excluded.author_session,
           task_id = COALESCE(candidates.task_id, excluded.task_id)`,
      ).run(
        id,
        headSha,
        headTree,
        stagedTree,
        opts.authorSession.trim(),
        effectiveTaskId,
        createdAt,
      );
      return {
        ok: true as const,
        candidateId: id,
        headSha,
        headTree,
        stagedTree,
        authorSession: opts.authorSession.trim(),
        taskId: effectiveTaskId,
      };
    });
    return txRes;
  } finally {
    db.close();
  }
}

export function openReview(opts: {
  cwd: string;
  candidateId: string;
  reviewerSession: string;
  baseSha?: string | undefined;
  taskId?: string | undefined;
  stateDir?: string | undefined;
}) {
  const reviewer = opts.reviewerSession.trim();
  if (!reviewer) return { ok: false, error: "reviewer-session-required" };

  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const cand = db
        .query(
          `SELECT id, head_sha, head_tree, staged_tree, author_session, task_id FROM candidates WHERE id = ?1`,
        )
        .get(opts.candidateId) as {
        id: string;
        head_sha: string;
        head_tree: string;
        staged_tree: string;
        author_session: string;
        task_id: string | null;
      } | null;
      if (!cand) return { ok: false, error: "candidate-not-found" };

      // Hard non-author enforcement (C-Review-Identity)
      if (cand.author_session === reviewer) {
        return {
          ok: false,
          error: "author-cannot-self-review",
          authorSession: cand.author_session,
          reviewerSession: reviewer,
        };
      }

      const baseExplicit = opts.baseSha !== undefined ? 1 : 0;
      let baseSha = cand.head_sha;
      if (opts.baseSha !== undefined) {
        const trimmedBase = opts.baseSha.trim();
        if (!trimmedBase) {
          return {
            ok: false,
            error: "invalid-base-ref",
            baseSha: opts.baseSha,
          };
        }
        const resolvedBase = git(
          ["rev-parse", "--verify", `${trimmedBase}^{commit}`],
          { cwd: opts.cwd },
        );
        if (resolvedBase.code !== 0 || !resolvedBase.stdout.trim()) {
          return {
            ok: false,
            error: "invalid-base-ref",
            baseSha: opts.baseSha,
            detail: resolvedBase.stderr.trim(),
          };
        }
        baseSha = resolvedBase.stdout.trim();
      }

      if (opts.taskId && cand.task_id && opts.taskId.trim() !== cand.task_id)
        return { ok: false, error: "candidate-task-conflict" };
      const effectiveTaskId = opts.taskId?.trim() || cand.task_id || null;
      if (
        [effectiveTaskId, ...activeTasks(db, opts.cwd)].some((t) =>
          isContributor(db, t, cand.id, reviewer),
        )
      )
        return { ok: false, error: "author-cannot-self-review" };

      // Disqualified reviewer enforcement (Section 2.5): once marked handoff_required on a
      // candidate, the same reviewer cannot re-open or sign it OR any successor revision containing their work.
      const disqRows = loadDisqualificationsForReviewer(db, reviewer);
      const disqualified = findDisqualifyingHandoff({
        cwd: opts.cwd,
        reviewerSession: reviewer,
        candidateId: cand.id,
        candidateTree: cand.staged_tree,
        candidateHeadSha: cand.head_sha,
        baseSha,
        baseExplicit: baseExplicit === 1,
        taskId: effectiveTaskId,
        disqualifications: disqRows,
      });
      if (
        disqualified &&
        !removedContribution(db, effectiveTaskId, cand.id, reviewer)
      ) {
        return {
          ok: false,
          error: "reviewer-disqualified-for-candidate",
          priorDisqualifiedReviewId: disqualified.review_id,
          reviewerSession: reviewer,
        };
      }

      const reviewId = `rev-${randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      {
        db.query(
          `INSERT INTO reviews (id, candidate_id, base_sha, candidate_tree, author_session, reviewer_session, status, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'open', ?7)`,
        ).run(
          reviewId,
          cand.id,
          baseSha,
          cand.staged_tree,
          cand.author_session,
          reviewer,
          now,
        );
        db.query(
          `INSERT INTO review_meta (review_id, candidate_head_sha, base_explicit, task_id,route_revision)
         VALUES (?1, ?2, ?3, ?4,?5)`,
        ).run(
          reviewId,
          cand.head_sha,
          baseExplicit,
          effectiveTaskId,
          routeRevision(db, effectiveTaskId),
        );
        db.query(
          `INSERT INTO review_events (review_id, event_type, actor_session, verdict, detail, created_at)
         VALUES (?1, 'open', ?2, NULL, ?3, ?4)`,
        ).run(reviewId, reviewer, `base=${baseSha} head=${cand.head_sha}`, now);
      }
      return {
        ok: true,
        reviewId,
        candidateId: cand.id,
        baseSha,
        candidateTree: cand.staged_tree,
        authorSession: cand.author_session,
        reviewerSession: reviewer,
        taskId: effectiveTaskId,
        status: "open",
      };
    });
  } finally {
    db.close();
  }
}

/**
 * Disqualify reviewer if reviewer-authored code or test assertions entered the candidate (Section 2.5).
 * Never overwrites an already-signed FAIL verdict: instead preserves the immutable FAIL row while
 * STILL recording the reviewer disqualification for successor revisions.
 */
export function handoffReview(opts: {
  cwd: string;
  reviewId: string;
  reason: string;
  preserveFail?: boolean | undefined;
  paths?: string[] | undefined;
  stateDir?: string | undefined;
}) {
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => handoffInTransaction(db, opts));
  } finally {
    db.close();
  }
}
function handoffInTransaction(
  db: Database,
  opts: Parameters<typeof handoffReview>[0],
) {
  const row = db
    .query(
      `SELECT r.id, r.candidate_id, r.base_sha, r.candidate_tree, r.reviewer_session,
                r.status, r.verdict,
                COALESCE(m.candidate_head_sha, c.head_sha, '') AS candidate_head_sha,
                COALESCE(m.task_id, c.task_id) AS task_id
         FROM reviews r
         LEFT JOIN review_meta m ON m.review_id = r.id
         LEFT JOIN candidates c ON c.id = r.candidate_id
         WHERE r.id = ?1`,
    )
    .get(opts.reviewId) as {
    id: string;
    candidate_id: string;
    base_sha: string;
    candidate_tree: string;
    reviewer_session: string;
    status: string;
    verdict: string | null;
    candidate_head_sha: string;
    task_id: string | null;
  } | null;
  if (!row) return { ok: false, error: "review-not-found" };
  const reason = opts.reason.trim() || "reviewer-edits-entered-candidate";
  const fp = collectHandoffFingerprints(
    opts.cwd,
    row.base_sha,
    row.candidate_tree,
    row.candidate_head_sha,
  );
  if (opts.paths) {
    if (
      !opts.paths.length ||
      opts.paths.some((p) => !fp.changedPaths.includes(p))
    )
      return { ok: false, error: "unknown-contribution-path" };
    fp.changedPaths = opts.paths;
    fp.fileBlobs = Object.fromEntries(
      Object.entries(fp.fileBlobs).filter(([p]) => opts.paths!.includes(p)),
    );
    fp.addedLines = Object.fromEntries(
      Object.entries(fp.addedLines).filter(([p]) => opts.paths!.includes(p)),
    );
    fp.patchIds = [];
  }
  const now = new Date().toISOString();
  const isSignedFail = row.status === "signed" && row.verdict === "FAIL";
  {
    if (!isSignedFail) {
      db.query(
        `UPDATE reviews SET status = 'handoff_required', verdict = NULL, disqualified_reason = ?2, updated_at = ?3 WHERE id = ?1`,
      ).run(opts.reviewId, reason, now);
    }
    db.query(
      `INSERT INTO review_disqualifications
           (review_id, reviewer_session, candidate_id, candidate_tree, candidate_head_sha, base_sha, task_id,
            changed_paths_json, patch_ids_json, file_blobs_json, added_lines_json, reason, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
    ).run(
      row.id,
      row.reviewer_session,
      row.candidate_id,
      row.candidate_tree,
      row.candidate_head_sha,
      row.base_sha,
      row.task_id,
      JSON.stringify(fp.changedPaths),
      JSON.stringify(fp.patchIds),
      JSON.stringify(fp.fileBlobs),
      JSON.stringify(fp.addedLines),
      reason,
      now,
    );
    db.query(
      `INSERT INTO review_events (review_id, event_type, actor_session, verdict, detail, created_at)
         VALUES (?1, 'handoff', ?2, ?3, ?4, ?5)`,
    ).run(
      row.id,
      row.reviewer_session,
      isSignedFail ? "FAIL" : null,
      reason,
      now,
    );
  }
  if (isSignedFail) {
    if (opts.preserveFail) {
      return {
        ok: true,
        reviewId: row.id,
        status: "signed",
        verdict: "FAIL",
        preservedVerdict: "FAIL",
        disqualified: true,
        changedPaths: fp.changedPaths,
        next: "Preserved signed FAIL verdict and recorded reviewer disqualification; assign a new independent non-author reviewer for the updated candidate.",
      };
    }
    return {
      ok: false,
      error: "cannot-overwrite-signed-fail",
      reviewId: row.id,
      preservedVerdict: "FAIL",
      disqualified: true,
      changedPaths: fp.changedPaths,
      detail:
        "Preserved signed FAIL verdict on this review while recording reviewer disqualification for successor revisions.",
    };
  }
  return {
    ok: true,
    reviewId: opts.reviewId,
    status: "handoff_required",
    disqualified: true,
    changedPaths: fp.changedPaths,
    next: "Assign a new independent non-author reviewer for the updated candidate.",
  };
}

export function signReview(opts: {
  cwd: string;
  reviewId: string;
  reviewerSession: string;
  verdict: "PASS" | "FAIL" | "PENDING";
  gaps?: string[] | undefined;
  resolutions?: Record<string, string[]> | undefined;
  reviewerAuthoredCode?: boolean | undefined;
  stateDir?: string | undefined;
}) {
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const row = db
        .query(
          `SELECT r.id, r.candidate_id, r.base_sha, r.candidate_tree, r.author_session,
                r.reviewer_session, r.status, r.verdict,
                COALESCE(m.candidate_head_sha, c.head_sha) AS candidate_head_sha,
                m.base_explicit AS base_explicit,
                COALESCE(m.task_id, c.task_id) AS task_id
         FROM reviews r
         LEFT JOIN review_meta m ON m.review_id = r.id
         LEFT JOIN candidates c ON c.id = r.candidate_id
         WHERE r.id = ?1`,
        )
        .get(opts.reviewId) as {
        id: string;
        candidate_id: string;
        base_sha: string;
        candidate_tree: string;
        author_session: string;
        reviewer_session: string;
        status: string;
        verdict: string | null;
        candidate_head_sha: string | null;
        base_explicit: number | null;
        task_id: string | null;
      } | null;
      if (!row) return { ok: false, error: "review-not-found" };
      if (row.status === "handoff_required") {
        return { ok: false, error: "review-disqualified-handoff-required" };
      }
      if (row.reviewer_session !== opts.reviewerSession.trim()) {
        return { ok: false, error: "reviewer-session-mismatch" };
      }
      if (row.author_session === opts.reviewerSession.trim()) {
        return { ok: false, error: "author-cannot-self-sign" };
      }
      if (row.status === "signed" && row.verdict === "FAIL") {
        if (opts.reviewerAuthoredCode) {
          return handoffInTransaction(db, {
            cwd: opts.cwd,
            reviewId: opts.reviewId,
            reason: "reviewer-authored-code-or-assertions-entered-candidate",
            stateDir: opts.stateDir,
          });
        }
        return {
          ok: false,
          error: "cannot-overwrite-signed-fail",
          reviewId: row.id,
        };
      }

      if (
        [row.task_id, ...activeTasks(db, opts.cwd)].some((t) =>
          isContributor(db, t, row.candidate_id, row.reviewer_session),
        )
      )
        return { ok: false, error: "author-cannot-self-sign" };
      const meta = db
        .query("SELECT route_revision FROM review_meta WHERE review_id=?")
        .get(row.id) as { route_revision: number | null } | null;
      if ((meta?.route_revision ?? null) !== routeRevision(db, row.task_id))
        return { ok: false, error: "stale-review-revision" };
      const disqRows = loadDisqualificationsForReviewer(
        db,
        opts.reviewerSession.trim(),
      );
      const priorDisq = findDisqualifyingHandoff({
        cwd: opts.cwd,
        reviewerSession: opts.reviewerSession.trim(),
        candidateId: row.candidate_id,
        candidateTree: row.candidate_tree,
        candidateHeadSha: row.candidate_head_sha ?? "",
        baseSha: row.base_sha,
        baseExplicit: row.base_explicit === 1,
        taskId: row.task_id,
        disqualifications: disqRows,
      });
      if (
        priorDisq &&
        !removedContribution(
          db,
          row.task_id,
          row.candidate_id,
          row.reviewer_session,
        )
      ) {
        return {
          ok: false,
          error: "reviewer-disqualified-for-candidate",
          priorDisqualifiedReviewId: priorDisq.review_id,
        };
      }

      // Auto-disqualify if reviewer reports writing code/assertions into the candidate
      if (opts.reviewerAuthoredCode) {
        return handoffInTransaction(db, {
          cwd: opts.cwd,
          reviewId: opts.reviewId,
          reason: "reviewer-authored-code-or-assertions-entered-candidate",
          stateDir: opts.stateDir,
        });
      }

      // Verify staged tree still matches pinned candidate tree FIRST (stale candidate check)
      const currentTree = getStagedTree(opts.cwd);
      if (currentTree !== row.candidate_tree) {
        return {
          ok: false,
          error: "stale-candidate-tree",
          pinnedTree: row.candidate_tree,
          currentTree,
          next: "Re-pin candidate and re-open review on exact tree.",
        };
      }

      // Verify commit SHA still matches pinned candidate HEAD (Section 5.4: amend invalidates prior review)
      const pinnedHead = row.candidate_head_sha;
      if (pinnedHead) {
        const currentHead = getHeadCommit(opts.cwd);
        if (currentHead !== pinnedHead) {
          return {
            ok: false,
            error: "stale-candidate-head",
            pinnedHead,
            currentHead,
            next: "HEAD commit SHA changed (e.g. amend/rebase); re-pin candidate and re-open review.",
          };
        }
      }

      // Check commit author email/name collision only if reviewerSession looks like exact git author email
      const headAuthorEmail = git(["log", "-1", "--format=%ae"], {
        cwd: opts.cwd,
      }).stdout.trim();
      if (headAuthorEmail && headAuthorEmail === opts.reviewerSession.trim()) {
        return { ok: false, error: "git-author-matches-reviewer" };
      }

      const gaps = opts.gaps ?? [];
      const resolved =
        opts.verdict === "PASS"
          ? linkFindings(db, opts.cwd, row, opts.resolutions)
          : [];
      const receiptHash = sha256Bytes(
        JSON.stringify({
          reviewId: row.id,
          baseSha: row.base_sha,
          candidateTree: row.candidate_tree,
          author: row.author_session,
          reviewer: row.reviewer_session,
          verdict: opts.verdict,
          gaps,
        }),
      );

      const now = new Date().toISOString();
      {
        db.query(
          `UPDATE reviews SET status = 'signed', verdict = ?2, gaps_json = ?3, updated_at = ?4 WHERE id = ?1`,
        ).run(row.id, opts.verdict, JSON.stringify(gaps), now);
        db.query(
          `INSERT INTO review_events (review_id, event_type, actor_session, verdict, detail, created_at)
         VALUES (?1, 'sign', ?2, ?3, ?4, ?5)`,
        ).run(
          row.id,
          row.reviewer_session,
          opts.verdict,
          JSON.stringify(gaps),
          now,
        );
      }

      return {
        ok: true,
        reviewId: row.id,
        verdict: opts.verdict,
        candidateTree: row.candidate_tree,
        receiptHash,
        resolved,
        gaps,
      };
    });
  } finally {
    db.close();
  }
}

interface Classification {
  tier: "direct" | "formal";
  priorReviewRequired: boolean;
  reviewRequired: boolean;
  requirePlanBinding?: boolean | undefined;
  cards?: string[];
}

/** Recompute CLI routing in the same transaction as the repair facts and revision. */
export function recordTaskRoute(
  opts: {
    cwd: string;
    taskId: string;
    summary?: string | undefined;
    planSha256?: string | undefined;
    planSource?: string | undefined;
    targetRef?: string | undefined;
    remote?: string | undefined;
    factsFingerprint?: string | undefined;
    stateDir?: string | undefined;
  } & (
    Classification | { input: StrictRouteInput; repair?: Repair | undefined }
  ),
) {
  const taskId = opts.taskId.trim();
  if (!taskId) return { ok: false as const, error: "empty-task-id" };
  // Invalid route facts must not initialize or migrate a ledger.
  const initial = "input" in opts ? evaluateRouteStrict(opts.input) : null;
  if (initial && !initial.ok) return initial;
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const existing = db
        .query(
          `SELECT task_id, tier, prior_review_required, review_required, summary,
                  route_revision, plan_sha256, facts_fingerprint,plan_source
           FROM task_routes WHERE task_id = ?1`,
        )
        .get(taskId) as {
        task_id: string;
        tier: "direct" | "formal";
        prior_review_required: number;
        review_required: number;
        summary: string | null;
        route_revision: number;
        plan_sha256: string | null;
        facts_fingerprint: string | null;
        plan_source: string | null;
      } | null;
      if (
        existing &&
        db
          .query(
            "SELECT 1 FROM task_targets WHERE task_id=? AND receipt IS NOT NULL",
          )
          .get(taskId)
      )
        return { ok: false as const, error: "task-already-landed-use-new-id" };
      const rows = existing ? repairHistory(db, taskId) : [];
      const fact = "input" in opts ? opts.repair : undefined;
      let pending: Repair | undefined;
      if (fact) {
        if (fact.taskId !== taskId)
          return { ok: false as const, error: "repair-task-mismatch" };
        const status = checkRepair(rows, fact);
        if (status === "record") {
          pending = fact;
          rows.push(fact);
        } else if (status !== "replay") {
          return {
            ok: false as const,
            error: status,
            taskId,
            attempt: fact.attempt,
          };
        }
      }
      const repair = summarizeRepairs(rows);
      const nextSummary = opts.summary?.trim() || existing?.summary || null;
      let verdict: RouteVerdict | undefined;
      let route: Classification;
      if ("input" in opts) {
        const previous =
          existing?.summary === nextSummary
            ? registeredCards(existing.facts_fingerprint)
            : null;
        const input = { ...opts.input, task: nextSummary ?? "", repair };
        if (previous) {
          input.areas ??= specialistCards(previous);
          input.language ??= previous.includes("writing-zh") ? "zh" : "en";
        }
        const result =
          !existing && !repair && initial
            ? initial
            : evaluateRouteStrict(input);
        if (!result.ok) return result;
        if (opts.planSource?.startsWith("set:") && result.class !== "formal")
          return {
            ok: false as const,
            error: "plan-set-requires-formal-task-id",
          };
        verdict = result;
        route = {
          tier: result.class,
          priorReviewRequired: result.prior_review,
          requirePlanBinding: result.prior_review,
          reviewRequired: result.class === "formal",
          cards: result.cards,
        };
      } else route = opts;
      const priorReq = route.priorReviewRequired ? 1 : 0;
      const revReq = route.reviewRequired ? 1 : 0;
      if (existing) {
        if (
          (existing.tier === "formal" && route.tier === "direct") ||
          (existing.prior_review_required === 1 && priorReq === 0) ||
          (existing.review_required === 1 && revReq === 0)
        ) {
          return {
            ok: false as const,
            error: "cannot-downgrade-task-route",
            taskId,
            existingTier: existing.tier,
            existingPriorReviewRequired: existing.prior_review_required === 1,
            existingReviewRequired: existing.review_required === 1,
          };
        }
      }
      const nextPlanSha =
        opts.planSha256?.trim() || existing?.plan_sha256 || null;
      const source =
        route.requirePlanBinding && !nextPlanSha
          ? "unbound"
          : (opts.planSource ??
            (opts.planSha256
              ? "external"
              : (existing?.plan_source ?? "route")));
      const digest = sha256Bytes(
        JSON.stringify({
          tier: route.tier,
          ...(repair?.escalations && { escalations: repair.escalations }),
          priorReq,
          revReq,
          summary: nextSummary,
          planSha256: nextPlanSha,
          planSource: source,
          facts: opts.factsFingerprint ?? null,
        }),
      ).slice(0, 24);
      const nextFingerprint = route.cards
        ? digest + "|1|" + route.cards.join(",")
        : digest;
      let nextRevision = 1;
      if (existing) {
        const prevRev = existing.route_revision || 1;
        const materialChange =
          existing.facts_fingerprint !== null
            ? existing.facts_fingerprint !== digest &&
              existing.facts_fingerprint !== nextFingerprint
            : existing.tier !== route.tier ||
              existing.prior_review_required !== priorReq ||
              existing.review_required !== revReq ||
              (existing.summary ?? null) !== nextSummary ||
              (source.startsWith("set:") && existing.plan_source !== source) ||
              (existing.plan_sha256 ?? null) !== nextPlanSha;
        nextRevision = materialChange ? prevRev + 1 : prevRev;
      }
      // A newly bound set or escalation cannot inherit a pre-registration approval.
      if (
        (source.startsWith("set:") || repair?.escalations) &&
        nextRevision !== existing?.route_revision
      ) {
        const used = db.query(
          "SELECT 1 FROM prior_reviews WHERE task_id=? AND plan_sha256=? AND route_revision=?",
        );
        while (used.get(taskId, nextPlanSha, nextRevision)) nextRevision++;
      }
      const now = new Date().toISOString();
      db.query(
        `INSERT INTO task_routes (
           task_id, tier, prior_review_required, review_required, summary,
           route_revision, plan_sha256, facts_fingerprint, updated_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(task_id) DO UPDATE SET
           tier = excluded.tier,
           prior_review_required = excluded.prior_review_required,
           review_required = excluded.review_required,
           summary = COALESCE(excluded.summary, task_routes.summary),
           route_revision = excluded.route_revision,
           plan_sha256 = COALESCE(excluded.plan_sha256, task_routes.plan_sha256),
           facts_fingerprint = excluded.facts_fingerprint,
           updated_at = excluded.updated_at`,
      ).run(
        taskId,
        route.tier,
        priorReq,
        revReq,
        nextSummary,
        nextRevision,
        nextPlanSha,
        nextFingerprint,
        now,
      );
      db.query("UPDATE task_routes SET plan_source=? WHERE task_id=?").run(
        source,
        taskId,
      );
      if (pending) recordRepair(db, pending);
      if (route.tier === "formal") {
        attachScope(db, opts.cwd, taskId);
        registerTargets(db, opts.cwd, taskId, opts.targetRef, opts.remote);
      }
      const health = healthTaskSummary(db, taskId);
      return {
        ok: true as const,
        taskId,
        planSource: source,
        tier: route.tier,
        verdict,
        repair,
        health:
          health.findings.length || health.pending.length ? health : undefined,
        ...(fact && { repairRecorded: !!pending }),
        priorReviewRequired: priorReq === 1,
        reviewRequired: revReq === 1,
        routeRevision: nextRevision,
        planSha256: nextPlanSha,
      };
    });
  } finally {
    db.close();
  }
}

/**
 * Record an independent non-author prior design/architecture review conclusion for a formal task.
 */
export function recordPriorReview(opts: {
  cwd: string;
  taskId: string;
  reviewerSession: string;
  verdict: "PASS" | "FAIL";
  authorSession?: string | undefined;
  detail?: string | undefined;
  planSha256?: string | undefined;
  planSet?: string | undefined;
  routeRevision?: number | undefined;
  stateDir?: string | undefined;
}) {
  const taskId = opts.taskId.trim();
  const reviewer = opts.reviewerSession.trim();
  const author = opts.authorSession?.trim() || null;
  if (!taskId) return { ok: false, error: "empty-task-id" };
  if (!reviewer) return { ok: false, error: "reviewer-session-required" };
  if (author && author === reviewer) {
    return {
      ok: false,
      error: "author-cannot-self-sign-prior-review",
      authorSession: author,
      reviewerSession: reviewer,
    };
  }
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      const existingAuthors = db
        .query(
          `SELECT DISTINCT author_session FROM candidates WHERE task_id = ?1`,
        )
        .all(taskId) as Array<{ author_session: string }>;
      if (existingAuthors.some((a) => a.author_session === reviewer)) {
        return {
          ok: false,
          error: "author-cannot-self-sign-prior-review",
          taskId,
          reviewerSession: reviewer,
        };
      }
      const routeRow = db
        .query(
          `SELECT route_revision, plan_sha256, plan_source FROM task_routes WHERE task_id = ?1`,
        )
        .get(taskId) as {
        route_revision: number;
        plan_sha256: string | null;
        plan_source: string | null;
      } | null;
      if (
        opts.routeRevision !== undefined &&
        routeRow &&
        opts.routeRevision !== routeRow.route_revision
      ) {
        return {
          ok: false,
          error: "prior-review-revision-mismatch",
          taskId,
          expectedRevision: routeRow.route_revision,
          requestedRevision: opts.routeRevision,
        };
      }
      let behaviors: ReturnType<typeof readPlanSet>["behaviors"];
      let requestedPlanSha = opts.planSha256?.trim() || null;
      if (opts.planSet || routeRow?.plan_source?.startsWith("set:")) {
        if (
          !opts.planSet ||
          requestedPlanSha ||
          routeRow?.plan_source !== "set:" + opts.planSet ||
          !routeRow.plan_sha256
        )
          return {
            ok: false,
            error: "prior-review-requires-registered-plan-set",
          };
        try {
          const plan = readPlanSet(opts.cwd, opts.planSet);
          requestedPlanSha = plan.digest;
          behaviors = plan.behaviors;
        } catch (error) {
          return { ok: false, error: "invalid-plan-set:" + String(error) };
        }
      }
      if (
        requestedPlanSha &&
        routeRow?.plan_sha256 &&
        requestedPlanSha !== routeRow.plan_sha256
      ) {
        return {
          ok: false,
          error: "prior-review-plan-mismatch",
          taskId,
          expectedPlanSha256: routeRow.plan_sha256,
          requestedPlanSha256: requestedPlanSha,
        };
      }
      if (routeRow?.plan_sha256 && !requestedPlanSha)
        return { ok: false, error: "prior-review-requires-plan" };
      const boundRevision = opts.routeRevision ?? routeRow?.route_revision ?? 1;
      const boundPlanSha = requestedPlanSha ?? routeRow?.plan_sha256 ?? null;
      if (routeRow?.plan_source === "unbound" && opts.verdict === "PASS")
        return {
          ok: true,
          recorded: false,
          taskId,
          verdict: "PENDING",
          missing: [
            "register --plan-file, --plan-set or --plan-sha and repeat prior review",
          ],
        };
      const id = `prev-${randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      {
        db.query(
          `INSERT INTO prior_reviews (
           id, task_id, author_session, reviewer_session, verdict, detail,
           route_revision, plan_sha256, created_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
        ).run(
          id,
          taskId,
          author,
          reviewer,
          opts.verdict,
          opts.detail ?? null,
          boundRevision,
          boundPlanSha,
          now,
        );
      }
      return {
        ok: true,
        priorReviewId: id,
        ...(behaviors && { behaviors }),
        taskId,
        reviewerSession: reviewer,
        recorded: true,
        verdict: opts.verdict,
        detail: opts.detail ?? null,
        routeRevision: boundRevision,
        planSha256: boundPlanSha,
      };
    });
  } finally {
    db.close();
  }
}

export function confirmRemoval(opts: {
  cwd: string;
  stateDir?: string | undefined;
  taskId: string;
  candidateId: string;
  contributor: string;
  reviewer: string;
  evidence: string;
}) {
  const { taskId: id, candidateId: c, contributor, reviewer, evidence } = opts;
  const db = openStateDb(opts.cwd, opts.stateDir);
  try {
    return withImmediateTx(db, () => {
      if (
        !id ||
        !evidence.trim() ||
        !reviewer.trim() ||
        !contributor.trim() ||
        reviewer === contributor
      )
        return { ok: false, error: "independent-evidence-required" };
      const candidate = db
        .query(
          "SELECT author_session,head_sha,staged_tree FROM candidates WHERE task_id=? AND id=?",
        )
        .get(id, c) as {
        author_session: string;
        head_sha: string;
        staged_tree: string;
      } | null;
      if (
        !candidate ||
        candidate.head_sha !== getHeadCommit(opts.cwd) ||
        candidate.staged_tree !== getStagedTree(opts.cwd)
      )
        return { ok: false, error: "stale-clearance-candidate" };
      if (
        candidate.author_session === contributor ||
        isContributor(db, id, c, reviewer) ||
        loadDisqualificationsForReviewer(db, reviewer).some(
          (row) => row.task_id === id || row.candidate_id === c,
        )
      )
        return { ok: false, error: "independent-evidence-required" };
      if (
        !isContributor(db, id, c, contributor) &&
        !loadDisqualificationsForReviewer(db, contributor).some(
          (row) => row.task_id === id,
        )
      )
        return { ok: false, error: "unknown-contribution" };
      if (
        db
          .query(
            "SELECT 1 FROM reviews WHERE candidate_id=? AND reviewer_session=?",
          )
          .get(c, contributor)
      )
        return { ok: false, error: "already-reviewed: pin a new candidate" };
      db.query("INSERT INTO contributor_clearance VALUES(?,?,?,?,?)").run(
        id,
        c,
        contributor,
        reviewer,
        evidence,
      );
      return {
        ok: true,
        candidateId: c,
        taskId: id,
        contributor,
        reviewer,
        evidence,
      };
    });
  } finally {
    db.close();
  }
}
