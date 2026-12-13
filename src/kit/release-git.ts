import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { git, gitOrThrow, resolvePushRemoteUrl } from "../shared/git.ts";
import { hashObject } from "../shared/hash.ts";
import type {
  RefPair,
  ObservedState,
  ReleaseIntent,
  Side,
  ReleaseJournal,
} from "./release-intent.ts";

export type RemoteOutcome =
  "confirmed" | "incomplete" | "rejected" | "conflict" | "unknown";

export interface ReadbackResult {
  remote: string;
  outcome: RemoteOutcome;
  observedState: ObservedState;
  remoteMain: string | null;
  remoteTag: string | null;
  remoteTagPeeled: string | null;
  expectedCommit: string;
  expectedTagObject: string;
  detail?: string;
}

export function isGitCommitAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
): boolean {
  if (!ancestor || !descendant) return false;
  return (
    git(
      [
        "--no-replace-objects",
        "merge-base",
        "--is-ancestor",
        ancestor,
        descendant,
      ],
      { cwd },
    ).code === 0
  );
}

function canonicalizeExistingPath(target: string): string {
  const abs = path.resolve(target);
  const tail: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try {
    base = realpathSync(cur);
  } catch {
    base = cur;
  }
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

export function canonicalizeGitRemoteEndpoint(
  rawUrl: string,
  repoDir: string,
): string {
  const trimmed = rawUrl.trim();
  const isLocalPathLike = (s: string): boolean =>
    s.startsWith("/") ||
    s.startsWith("./") ||
    s.startsWith("../") ||
    s === "." ||
    s === ".." ||
    (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) &&
      !/^[^/\\:@]+@[^/\\:]+:.+/.test(s) &&
      !/^[A-Za-z0-9.-]+:.+/.test(s));

  let localPath: string | null = null;
  if (trimmed.startsWith("file://")) {
    try {
      localPath = fileURLToPath(trimmed);
    } catch {
      localPath = trimmed.slice("file://".length);
    }
  } else if (isLocalPathLike(trimmed)) {
    localPath = path.resolve(repoDir, trimmed);
  }

  if (localPath !== null) {
    let candidate = localPath;
    if (!existsSync(candidate) && existsSync(`${candidate}.git`)) {
      candidate = `${candidate}.git`;
    }
    const canon = canonicalizeExistingPath(candidate).replace(/\/+$/, "");
    if (existsSync(canon)) {
      const root = git(["rev-parse", "--show-toplevel"], { cwd: canon });
      const dir = git(["rev-parse", "--absolute-git-dir"], { cwd: canon });
      if (
        ![root, dir].some(
          (r) =>
            r.code === 0 &&
            r.stdout.trim() &&
            canonicalizeExistingPath(r.stdout.trim()) === canon,
        )
      )
        return "local:" + canon;
      const common = git(["rev-parse", "--git-common-dir"], { cwd: canon });
      if (common.code === 0 && common.stdout.trim()) {
        return `local:${canonicalizeExistingPath(path.resolve(canon, common.stdout.trim())).replace(/\/+$/, "")}`;
      }
    }
    return `local:${canon}`;
  }

  // SCP-style remote: [user@]host:org/repo(.git)
  const scpMatch = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
  if (scpMatch && !trimmed.includes("://")) {
    const host = scpMatch[1]!.toLowerCase();
    const repoPath = scpMatch[2]!
      .replace(/^\/+/, "")
      .replace(/\/+/g, "/")
      .replace(/\/$/, "")
      .replace(/\.git$/i, "");
    return `remote:${host}/${repoPath}`;
  }

  // Standard URL remote: https://, http://, ssh://, git://
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const defaultPorts: Record<string, string> = {
      "ssh:": "22",
      "http:": "80",
      "https:": "443",
      "git:": "9418",
    };
    const port =
      parsed.port && parsed.port !== defaultPorts[parsed.protocol]
        ? `:${parsed.port}`
        : "";
    const repoPath = parsed.pathname
      .replace(/^\/+/, "")
      .replace(/\/+/g, "/")
      .replace(/\/$/, "")
      .replace(/\.git$/i, "");
    return `remote:${host}${port}/${repoPath}`;
  } catch {
    return `raw:${trimmed}`;
  }
}

export function resolveCanonicalGitCommonDir(repoDir: string): string {
  const raw = gitOrThrow(["rev-parse", "--git-common-dir"], {
    cwd: repoDir,
  }).trim();
  const abs = path.resolve(repoDir, raw);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export interface Endpoint {
  repoDir: string;
  remote: string;
  url: string;
  canonical: string;
  id: string;
}

export function getPushEndpoint(
  repoDir: string,
  remote: string,
  side: Side,
): Endpoint {
  const resolved = resolvePushRemoteUrl(repoDir, remote);
  if (!resolved.ok) {
    const name = side === "source" ? "Source" : "Kit";
    throw new Error(
      `${name} remote '${remote}' preflight failed: ${resolved.error === "multiple-push-urls-unsupported" ? resolved.error : "no unique push URL"}`,
    );
  }
  const original = resolved.url;
  const canonical = canonicalizeGitRemoteEndpoint(original, repoDir);
  const url = original;
  if (!url || url.startsWith("-") || /[\r\n]/.test(url))
    throw new Error("Invalid push destination.");
  // A pinned URL must remain literal for both the read and the write, even under url.* rewrites.
  const rules = git(
    ["config", "-z", "--get-regexp", "^url[.].*[.](push)?insteadof$"],
    { cwd: repoDir },
  );
  if (
    rules.code > 1 ||
    rules.stdout
      .split("\0")
      .filter(Boolean)
      .some((line) => url.startsWith(line.slice(line.indexOf("\n") + 1)))
  )
    throw new Error(
      "Ambiguous Git URL rewrite; use a stable push destination.",
    );
  return {
    repoDir,
    remote,
    url,
    canonical,
    id: hashObject({ canonical, original }),
  };
}

export function observe(
  endpoint: Endpoint,
  tag: string,
  inspectAll = false,
): ReadbackResult {
  const { repoDir, remote, url } = endpoint;
  const result: ReadbackResult = {
    remote,
    outcome: "incomplete",
    observedState: "unknown",
    remoteMain: null,
    remoteTag: null,
    remoteTagPeeled: null,
    expectedCommit: "",
    expectedTagObject: "",
  };
  const tagRef = `refs/tags/${tag}`;
  const r = git(["ls-remote", url], { cwd: repoDir });
  if (r.code)
    return { ...result, outcome: "unknown", detail: "remote-read-failed" };
  let other = false;
  for (const line of r.stdout.trim().split("\n").filter(Boolean)) {
    const [sha, ref] = line.split(/\s+/);
    if (!sha || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha) || !ref)
      return {
        ...result,
        outcome: "unknown",
        detail: "invalid-remote-readback",
      };
    if (ref === "refs/heads/main") result.remoteMain = sha;
    else if (ref === tagRef) result.remoteTag = sha;
    else if (ref === tagRef + "^{}") result.remoteTagPeeled = sha;
    else other = true;
  }
  result.observedState = !r.stdout.trim()
    ? "empty"
    : result.remoteMain && result.remoteTag && result.remoteTagPeeled
      ? "complete"
      : "missing";
  if (inspectAll && !result.remoteMain && other)
    return {
      ...result,
      outcome: "conflict",
      detail: "remote-non-kit-refs-present",
    };
  return result;
}

export function classify(
  result: ReadbackResult,
  commit: string,
  tagObject: string,
  before: RefPair,
): ReadbackResult {
  const read = {
    ...result,
    expectedCommit: commit,
    expectedTagObject: tagObject,
  };
  if (read.outcome === "unknown" || read.outcome === "conflict") return read;
  const tagMatches =
    read.remoteTag === tagObject && read.remoteTagPeeled === commit;
  if (read.remoteMain === commit && tagMatches)
    return { ...read, outcome: "confirmed" };
  if (read.remoteTag !== before.tag || read.remoteTagPeeled !== before.peeled)
    return { ...read, outcome: "conflict", detail: "remote-tag-conflict" };
  if (read.remoteMain !== before.main)
    return { ...read, outcome: "conflict", detail: "remote-main-diverged" };
  if (before.observedState && read.observedState !== before.observedState)
    return { ...read, outcome: "conflict", detail: "remote-state-changed" };
  return read;
}

export function readbackRemote(opts: {
  repoDir: string;
  remote: string;
  pinnedPushUrl?: string | undefined;
  tag: string;
  expectedCommit: string;
  expectedTagObject: string;
  expectedOldMain: string | null;
}): ReadbackResult {
  const {
    repoDir,
    remote,
    expectedCommit,
    expectedTagObject,
    expectedOldMain,
    tag,
  } = opts;
  const dest = opts.pinnedPushUrl
    ? { ok: true as const, url: opts.pinnedPushUrl }
    : resolvePushRemoteUrl(repoDir, remote);
  if (!dest.ok) {
    const multi = dest.error === "multiple-push-urls-unsupported";
    return {
      remote,
      outcome: multi ? "rejected" : "unknown",
      observedState: "unknown",
      remoteMain: null,
      remoteTag: null,
      remoteTagPeeled: null,
      expectedCommit,
      expectedTagObject,
      detail: multi ? dest.error : "remote-read-failed",
    };
  }
  const seen = observe(
    { repoDir, remote, url: dest.url, canonical: "", id: "" },
    tag,
  );
  const classified = classify(seen, expectedCommit, expectedTagObject, {
    main: expectedOldMain,
    tag: null,
    peeled: null,
  });
  if (
    classified.outcome === "incomplete" &&
    expectedOldMain &&
    !isGitCommitAncestor(repoDir, expectedOldMain, expectedCommit)
  ) {
    return {
      ...classified,
      outcome: "conflict",
      detail: "remote-main-diverged",
    };
  }
  return classified;
}

export function localRefs(cwd: string, tag: string): RefPair {
  const tagRef = "refs/tags/" + tag;
  const lines = gitOrThrow(
    [
      "for-each-ref",
      "--format=%(objectname) %(refname) %(*objectname)",
      "refs/heads/main",
      tagRef,
    ],
    { cwd },
  );
  const refs: RefPair = { main: null, tag: null, peeled: null };
  for (const line of lines.split("\n")) {
    const [sha, ref, peeled] = line.split(" ");
    if (sha && ref === "refs/heads/main") refs.main = sha;
    if (sha && ref === tagRef) {
      refs.tag = sha;
      refs.peeled = peeled || null;
    }
  }
  return refs;
}

export function ensureClean(cwd: string, side: Side) {
  // git status otherwise refreshes and rewrites .git/index even in a dry run.
  if (
    gitOrThrow(["--no-optional-locks", "status", "--porcelain"], { cwd }).trim()
  ) {
    throw new Error(
      side === "source"
        ? "Source working tree is dirty; commit all changes before releasing."
        : "Kit working tree is dirty; preserve edits and inspect the checkout.",
    );
  }
}

// Let Git handle signing and the tagger identity, with temporary refs and the real object store.
export function prepareTag(
  cwd: string,
  tag: string,
  commit: string,
  message: string,
  sign: boolean,
): string {
  const tmp = mkdtempSync(path.join(tmpdir(), "devnorm-tag-"));
  try {
    const common = resolveCanonicalGitCommonDir(cwd);
    gitOrThrow(["init", "--bare", "--quiet", tmp], { cwd });
    const env = {
      ...process.env,
      GIT_DIR: tmp,
      GIT_OBJECT_DIRECTORY: path.join(common, "objects"),
    };
    gitOrThrow(
      [
        "-c",
        "include.path=" + path.join(common, "config"),
        "tag",
        sign ? "-s" : "-a",
        tag,
        commit,
        "-m",
        message,
      ],
      { cwd, env },
    );
    const obj = gitOrThrow(["rev-parse", "refs/tags/" + tag], {
      cwd,
      env,
    }).trim();
    if (sign) gitOrThrow(["verify-tag", obj], { cwd });
    return obj;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function syncCheckout(cwd: string, old: string | null, commit: string) {
  if (
    git(["diff-index", "--cached", "--quiet", commit, "--"], { cwd }).code === 0
  )
    return;
  const base = old ?? gitOrThrow(["mktree"], { cwd, input: "" }).trim();
  if (
    git(["diff-index", "--cached", "--quiet", base, "--"], { cwd }).code !==
      0 ||
    git(["diff-files", "--quiet"], { cwd }).code !== 0
  )
    throw new Error(
      "Kit checkout has concurrent local edits; inspect the index and worktree.",
    );
  gitOrThrow(["read-tree", "-m", "-u", base, commit], { cwd });
}

export function updateLocal(record: ReleaseIntent, side: Side) {
  const { plan, objects } = record;
  const source = side === "source";
  const cwd = source ? plan.sourceDir : plan.kitDir!;
  const old = source ? plan.sourceLocal : plan.kitLocal!;
  const commit = source ? plan.sourceCommit : objects!.kitCommit!;
  const tagObject = source ? objects!.sourceTagObj : objects!.kitTagObj!;
  const refs = localRefs(cwd, plan.tag);
  if (refs.main !== commit || refs.tag !== tagObject) {
    if (hashObject(old) !== hashObject(refs))
      throw new Error("Concurrent local release ref change.");
    const main =
      commit === old.main
        ? `verify refs/heads/main ${commit}`
        : old.main
          ? `update refs/heads/main ${commit} ${old.main}`
          : `create refs/heads/main ${commit}`;
    const tag = old.tag
      ? `verify refs/tags/${plan.tag} ${tagObject}`
      : `create refs/tags/${plan.tag} ${tagObject}`;
    gitOrThrow(["update-ref", "--stdin"], {
      cwd,
      input: `start\n${main}\n${tag}\nprepare\ncommit\n`,
    });
  }
  if (!source && plan.kitHead === "refs/heads/main" && commit !== old.main) {
    if (
      gitOrThrow(["symbolic-ref", "-q", "HEAD"], { cwd }).trim() !==
      plan.kitHead
    )
      throw new Error("Kit checkout changed before synchronization.");
    syncCheckout(cwd, old.main, commit);
    ensureClean(cwd, "kit");
  }
}

export function pushAtomic(
  record: ReleaseIntent,
  journal: ReleaseJournal,
  side: Side,
  endpoint: Endpoint,
  read: () => ReadbackResult,
) {
  const { plan, objects } = record;
  const source = side === "source";
  const commit = source ? plan.sourceCommit : objects!.kitCommit!;
  const tagObject = source ? objects!.sourceTagObj : objects!.kitTagObj!;
  const old = source ? plan.sourceBefore! : plan.kitBefore!;
  const progress = record[side];
  const before = read();
  if (before.outcome === "confirmed" && progress.state !== "confirmed") {
    progress.state = "confirmed";
    journal.save(record);
  }
  if (before.outcome !== "incomplete") return before;
  if (progress.state === "sending")
    return {
      ...before,
      outcome: "unknown" as const,
      detail: "previous-outcome-unknown",
    };
  if (progress.state === "confirmed")
    return {
      ...before,
      outcome: "conflict" as const,
      detail: "confirmed-refs-changed",
    };
  if (old.main && !isGitCommitAncestor(endpoint.repoDir, old.main, commit))
    throw new Error("Release must fast-forward main.");
  if (old.tag && old.tag !== tagObject)
    throw new Error("Release cannot replace existing tags.");
  const main = "refs/heads/main",
    tag = "refs/tags/" + plan.tag;
  const leases: string[] = [],
    specs: string[] = [];
  if (old.main !== commit) {
    leases.push(`--force-with-lease=${main}:${old.main ?? ""}`);
    specs.push(`${commit}:${main}`);
  }
  if (!old.tag) {
    leases.push(`--force-with-lease=${tag}:`);
    specs.push(`${tagObject}:${tag}`);
  }
  progress.state = "sending";
  progress.attempts++;
  journal.save(record);
  const result = git(
    [
      "push",
      "--porcelain",
      "--atomic",
      "--no-follow-tags",
      "--recurse-submodules=no",
      ...leases,
      endpoint.url,
      ...specs,
    ],
    { cwd: endpoint.repoDir },
  );
  // A definite rejection and the ability to observe refs are independent facts.
  const rejected =
    result.code !== 0 &&
    (/^!\t[^\t]+\t\[(?:remote )?rejected\]/m.test(result.stdout) ||
      /does not support (?:--)?atomic push/i.test(result.stderr));
  if (rejected) {
    progress.state = "rejected";
    journal.save(record);
  }
  const after = read();
  if (after.outcome === "confirmed") {
    progress.state = "confirmed";
    journal.save(record);
  } else if (rejected && after.outcome === "incomplete") {
    return {
      ...after,
      outcome: "rejected" as const,
      detail: /does not support (?:--)?atomic push/i.test(result.stderr)
        ? "atomic-push-unsupported"
        : "atomic-update-rejected",
    };
  } else if (after.outcome === "incomplete") {
    return {
      ...after,
      outcome: "unknown" as const,
      detail: "push-outcome-unknown",
    };
  }
  return after;
}
