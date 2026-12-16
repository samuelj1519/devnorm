import { registeredProject } from "./state.ts";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { isSourceFile } from "../guard/test-guard.ts";
import {
  discoverTests,
  isTestFile,
  isUnguardedTestCandidate,
} from "../guard/discovery.ts";
import { git } from "../shared/git.ts";
import {
  materializeTreeIsolated,
  ProjectConfigSchema,
  type ProjectConfig,
} from "./gates.ts";
import { HOOK_MARKER } from "./init.ts";

const MAX_READ_BYTES = 1024 * 1024; // 1 MiB cap for safe disk reads
const DEFAULT_LARGE_FILE_MB = 5;
const DEFAULT_PROBE_TIMEOUT_MS = 60_000;
const MAX_AGENTS_LINES = 120;

const KNOWN_LOCKFILES = [
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Gemfile.lock",
  "composer.lock",
  "gradle.lockfile",
];

const UNSUPPORTED_SOURCE_EXTS = new Set([
  ".rb",
  ".php",
  ".cs",
  ".scala",
  ".ex",
  ".exs",
  ".dart",
  ".sh",
  ".bash",
  ".zsh",
  ".lua",
  ".zig",
  ".vue",
  ".svelte",
]);

export type HookStatus =
  "devnorm-managed" | "non-executable" | "unmanaged" | "missing";

export interface LargeBlobEntry {
  path: string;
  bytes: number;
}

export interface ProbeCommandResult {
  kind: "commitCmd" | "quickCmd" | "fullCmd";
  cmd: string[];
  ok: boolean;
  exit: number;
  timedOut: boolean;
  elapsedMs: number;
  outputPreview: string;
}

export interface AuditReport {
  ok: true;
  generatedAt: string;
  repo: {
    cwd: string;
    repoRoot: string;
    isGit: boolean;
    branch: string | null;
    headSha: string | null;
    headTree: string | null;
    dirty: boolean;
    trackedFileCount: number;
    trackedBlobBytes: number;
    largeFileThresholdBytes: number;
    largeBlobs: LargeBlobEntry[];
    largeBlobTotal: number;
  };
  config: {
    present: boolean;
    commitCmd: string[] | null;
    fixCmd: string[] | null;
    quickCmd: string[] | null;
    fullCmd: string[] | null;
    allowFile: string | null;
    allowFilePresent: boolean;
    hooksInstalled: boolean | null;
    error: string | null;
  };
  hooks: {
    hooksDir: string | null;
    customHooksPath: string | null;
    preCommit: HookStatus;
    prePush: HookStatus;
  };
  lockfiles: string[];
  tests: {
    sourceBasis: "git-head" | "git-index" | "none";
    discovery: ReturnType<typeof discoverTests>;
    guardedTestFiles: number;
    sourceFiles: number;
    unguardedTestCandidates: string[];
    unguardedTestTotal: number;
    unsupportedSourceExts: string[];
  };
  ci: {
    files: string[];
    hasTestGuard: boolean;
    hasDnGate: boolean;
  };
  docs: {
    agentsMdPresent: boolean;
    agentsMdLines: number | null;
    agentsMdOversized: boolean;
  };
  probe: {
    status: "not_run" | "passed" | "failed" | "error";
    reason: string | null;
    timeoutMs: number;
    results: ProbeCommandResult[];
  };
  blockers: string[];
  uncovered: string[];
  recommendedSlices: string[];
}

export interface AuditOptions {
  cwd: string;
  probe?: boolean | undefined;
  largeFileMb?: number | undefined;
  probeTimeoutMs?: number | undefined;
  format?: "json" | "md" | undefined;
}

export type AuditResult =
  | {
      ok: true;
      format: "json" | "md";
      report: AuditReport;
      markdown: string;
    }
  | {
      ok: false;
      error: string;
    };

function isPathInside(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Safely read a regular file capped at MAX_READ_BYTES.
 * When `confineRoot` is provided, rejects symlinks or paths resolving outside `confineRoot`.
 */
function readSafeTextFile(
  filePath: string,
  confineRoot?: string,
): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const lst = lstatSync(filePath);
    if (lst.isDirectory()) return null;
    const realTarget = realpathSync(filePath);
    if (confineRoot) {
      const realRoot = realpathSync(confineRoot);
      if (realTarget !== realRoot && !isPathInside(realRoot, realTarget)) {
        return null;
      }
    }
    const st = statSync(realTarget);
    if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
    return readFileSync(realTarget, "utf8");
  } catch {
    return null;
  }
}

function inspectHook(hooksDir: string, name: string): HookStatus {
  const full = path.join(hooksDir, name);
  try {
    lstatSync(full);
  } catch {
    return "missing";
  }
  const content = readSafeTextFile(full);
  if (content !== null && content.includes(HOOK_MARKER)) {
    try {
      const st = statSync(full);
      if (!st.isFile() || (st.mode & 0o111) === 0) {
        return "non-executable";
      }
    } catch {
      return "non-executable";
    }
    return "devnorm-managed";
  }
  return "unmanaged";
}

function parseLsTreeBlobs(
  raw: string,
  thresholdBytes: number,
): {
  paths: string[];
  totalBytes: number;
  largeBlobs: LargeBlobEntry[];
  largeBlobTotal: number;
} {
  const paths: string[] = [];
  const allLarge: LargeBlobEntry[] = [];
  let totalBytes = 0;

  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).trim();
    const filePath = entry.slice(tabIdx + 1);
    if (!filePath) continue;
    const parts = meta.split(/\s+/);
    const objType = parts[1];
    const sizeStr = parts[3];
    // Ignore submodules (`160000 commit ... -`) and non-blob entries
    if (objType !== "blob") continue;
    const bytes = Number(sizeStr);
    paths.push(filePath);
    if (Number.isFinite(bytes) && bytes >= 0) {
      totalBytes += bytes;
      if (bytes >= thresholdBytes) {
        allLarge.push({ path: filePath, bytes });
      }
    }
  }

  allLarge.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  return {
    paths,
    totalBytes,
    largeBlobs: allLarge.slice(0, 10),
    largeBlobTotal: allLarge.length,
  };
}

function discoverCiFiles(repoRoot: string): string[] {
  const found: string[] = [];
  const wfDir = path.join(repoRoot, ".github", "workflows");
  try {
    if (existsSync(wfDir) && statSync(wfDir).isDirectory()) {
      for (const name of readdirSync(wfDir).sort()) {
        if (/\.(ya?ml)$/i.test(name)) {
          found.push(`.github/workflows/${name}`);
        }
      }
    }
  } catch {
    // ignore unreadable directory
  }
  for (const rel of [
    ".gitlab-ci.yml",
    ".circleci/config.yml",
    "Jenkinsfile",
    "azure-pipelines.yml",
  ]) {
    const abs = path.join(repoRoot, rel);
    try {
      if (existsSync(abs) && statSync(abs).isFile()) {
        found.push(rel);
      }
    } catch {
      // ignore
    }
  }
  return found;
}

function runIsolatedProbe(
  repoRoot: string,
  treeSha: string,
  cfg: ProjectConfig,
  timeoutMs: number,
): AuditReport["probe"] {
  const targets: Array<{
    kind: "commitCmd" | "quickCmd" | "fullCmd";
    cmd: string[];
  }> = [];
  if (cfg.commitCmd) targets.push({ kind: "commitCmd", cmd: cfg.commitCmd });
  if (cfg.quickCmd) targets.push({ kind: "quickCmd", cmd: cfg.quickCmd });
  if (cfg.fullCmd) targets.push({ kind: "fullCmd", cmd: cfg.fullCmd });

  if (targets.length === 0) {
    return {
      status: "not_run",
      reason: "no-configured-commands",
      timeoutMs,
      results: [],
    };
  }

  let isoDir: string;
  try {
    isoDir = materializeTreeIsolated(repoRoot, treeSha);
  } catch (err) {
    return {
      status: "error",
      reason: `materialize-failed:${String(err).slice(0, 300)}`,
      timeoutMs,
      results: [],
    };
  }

  const results: ProbeCommandResult[] = [];
  try {
    for (const t of targets) {
      const t0 = performance.now();
      const res = spawnSync(t.cmd[0]!, t.cmd.slice(1), {
        cwd: isoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
      });
      const elapsedMs = Math.round(performance.now() - t0);
      const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
      const timedOut = errCode === "ETIMEDOUT";
      const exit = res.status ?? 1;
      const preview = (
        res.stderr ||
        res.stdout ||
        (res.error ? String(res.error) : "")
      )
        .trim()
        .slice(0, 300);
      results.push({
        kind: t.kind,
        cmd: t.cmd,
        ok: !timedOut && exit === 0,
        exit,
        timedOut,
        elapsedMs,
        outputPreview: preview,
      });
    }
  } finally {
    rmSync(isoDir, { recursive: true, force: true });
  }

  const allOk = results.every((r) => r.ok);
  return {
    status: allOk ? "passed" : "failed",
    reason: allOk ? null : "one-or-more-probe-commands-failed",
    timeoutMs,
    results,
  };
}

export function renderAuditMarkdown(r: AuditReport): string {
  const lines: string[] = [];
  lines.push("# DevNorm Legacy Adoption Audit");
  lines.push("");
  lines.push(`- **Generated**: ${r.generatedAt}`);
  lines.push(
    `- **Repo**: \`${r.repo.repoRoot}\` (${r.repo.isGit ? `git branch \`${r.repo.branch ?? "detached"}\`, HEAD \`${r.repo.headSha ? r.repo.headSha.slice(0, 12) : "unborn"}\`, ${r.repo.dirty ? "dirty" : "clean"}` : "not a git repository"})`,
  );
  lines.push(
    `- **Tracked Files**: ${r.repo.trackedFileCount} (${(r.repo.trackedBlobBytes / (1024 * 1024)).toFixed(2)} MiB; large blobs >= ${(r.repo.largeFileThresholdBytes / (1024 * 1024)).toFixed(1)} MiB: ${r.repo.largeBlobTotal})`,
  );
  lines.push(
    `- **Config**: ${r.config.error ? `error (\`${r.config.error}\`)` : r.config.present ? `present (hooksInstalled=${String(r.config.hooksInstalled)}, fullCmd=${r.config.fullCmd ? "set" : "missing"})` : "missing"}`,
  );
  lines.push(
    `- **Hooks**: pre-commit=\`${r.hooks.preCommit}\`, pre-push=\`${r.hooks.prePush}\`${r.hooks.customHooksPath ? `, core.hooksPath=\`${r.hooks.customHooksPath}\`` : ""}`,
  );
  lines.push(
    `- **Tests**: guarded=${r.tests.guardedTestFiles}, source=${r.tests.sourceFiles}, unguardedCandidates=${r.tests.unguardedTestTotal}${r.tests.unsupportedSourceExts.length > 0 ? `, unsupportedExts=[${r.tests.unsupportedSourceExts.join(", ")}]` : ""}`,
  );
  lines.push(
    `- **CI**: files=${r.ci.files.length}, testGuard=${String(r.ci.hasTestGuard)}, dnGate=${String(r.ci.hasDnGate)}`,
  );
  lines.push(
    `- **Isolated Probe**: \`${r.probe.status}\`${r.probe.reason ? ` (${r.probe.reason})` : ""}`,
  );
  lines.push("");

  lines.push("## Blockers");
  if (r.blockers.length === 0) {
    lines.push("- (none)");
  } else {
    for (const b of r.blockers) lines.push(`- ${b}`);
  }
  lines.push("");

  lines.push("## Uncovered / Blind Spots");
  if (r.uncovered.length === 0) {
    lines.push("- (none)");
  } else {
    for (const u of r.uncovered) lines.push(`- ${u}`);
  }
  lines.push("");

  lines.push("## Options for confirmed gaps");
  if (r.recommendedSlices.length === 0) {
    lines.push(
      "- No changes suggested. Check blockers and unverified items separately.",
    );
  } else {
    for (const s of r.recommendedSlices) lines.push(`- ${s}`);
  }
  lines.push("");

  return lines.join("\n");
}

export function auditProject(opts: AuditOptions): AuditResult {
  const format = opts.format ?? "json";
  const largeFileMb = opts.largeFileMb ?? DEFAULT_LARGE_FILE_MB;
  const probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  if (!Number.isFinite(largeFileMb) || largeFileMb <= 0) {
    return { ok: false, error: "invalid-large-file-mb: positive number" };
  }
  if (!Number.isInteger(probeTimeoutMs) || probeTimeoutMs < 1) {
    return { ok: false, error: "invalid-probe-timeout-ms: integer >= 1" };
  }

  if (!opts.cwd || !opts.cwd.trim()) {
    return { ok: false, error: "empty-cwd" };
  }
  let absCwd = path.resolve(opts.cwd);
  try {
    if (!existsSync(absCwd) || !statSync(absCwd).isDirectory()) {
      return { ok: false, error: `invalid-cwd:${absCwd}` };
    }
    absCwd = realpathSync(absCwd);
  } catch {
    return { ok: false, error: `invalid-cwd:${absCwd}` };
  }

  const thresholdBytes = Math.round(largeFileMb * 1024 * 1024);
  const topRes = git(["rev-parse", "--show-toplevel"], { cwd: absCwd });
  const isGit = topRes.code === 0 && Boolean(topRes.stdout.trim());
  const repoRoot = isGit ? path.resolve(topRes.stdout.trim()) : absCwd;

  let branch: string | null = null;
  let headSha: string | null = null;
  let headTree: string | null = null;
  let dirty = false;
  let trackedPaths: string[] = [];
  let trackedBlobBytes = 0;
  let largeBlobs: LargeBlobEntry[] = [];
  let largeBlobTotal = 0;
  let sourceBasis: AuditReport["tests"]["sourceBasis"] = "none";

  let hooksDir: string | null = null;
  let customHooksPath: string | null = null;
  let preCommit: HookStatus = "missing";
  let prePush: HookStatus = "missing";

  if (isGit) {
    const br = git(["symbolic-ref", "--short", "HEAD"], { cwd: repoRoot });
    branch = br.code === 0 ? br.stdout.trim() || null : null;

    const hd = git(["rev-parse", "--verify", "HEAD"], { cwd: repoRoot });
    if (hd.code === 0 && hd.stdout.trim()) {
      headSha = hd.stdout.trim();
      const ht = git(["rev-parse", "HEAD^{tree}"], { cwd: repoRoot });
      headTree = ht.code === 0 ? ht.stdout.trim() || null : null;
    }

    const st = git(["status", "--porcelain"], { cwd: repoRoot });
    dirty = st.code === 0 && st.stdout.trim() !== "";

    if (headSha) {
      const lsTree = git(["ls-tree", "-r", "-l", "-z", "HEAD"], {
        cwd: repoRoot,
      });
      if (lsTree.code === 0) {
        const parsed = parseLsTreeBlobs(lsTree.stdout, thresholdBytes);
        trackedPaths = parsed.paths;
        trackedBlobBytes = parsed.totalBytes;
        largeBlobs = parsed.largeBlobs;
        largeBlobTotal = parsed.largeBlobTotal;
        sourceBasis = "git-head";
      }
    } else {
      const lsFiles = git(["ls-files", "-z"], { cwd: repoRoot });
      if (lsFiles.code === 0) {
        trackedPaths = lsFiles.stdout.split("\0").filter(Boolean);
        sourceBasis = "git-index";
      }
    }

    const customRes = git(["config", "--get", "core.hooksPath"], {
      cwd: repoRoot,
    });
    if (customRes.code === 0 && customRes.stdout.trim()) {
      customHooksPath = customRes.stdout.trim();
    }

    const hp = git(["rev-parse", "--git-path", "hooks"], { cwd: repoRoot });
    if (hp.code === 0 && hp.stdout.trim()) {
      const rawHooks = hp.stdout.trim();
      hooksDir = path.isAbsolute(rawHooks)
        ? rawHooks
        : path.resolve(repoRoot, rawHooks);
      preCommit = inspectHook(hooksDir, "pre-commit");
      prePush = inspectHook(hooksDir, "pre-push");
    }
  }

  // Config inspection (safe bounded read confined to repoRoot, graceful on malformed JSON/schema)
  const cfgPath = path.join(repoRoot, ".devnorm", "config.json");
  let configPresent = false;
  let parsedCfg: ProjectConfig | null = null;
  let configError: string | null = null;
  let cfgEntryExists = false;
  try {
    lstatSync(cfgPath);
    cfgEntryExists = true;
  } catch {
    cfgEntryExists = false;
  }
  if (cfgEntryExists) {
    configPresent = true;
    const rawCfg = readSafeTextFile(cfgPath, repoRoot);
    if (rawCfg === null) {
      configError = "invalid-project-config:unsafe-or-oversized-file";
    } else {
      try {
        parsedCfg = ProjectConfigSchema.parse(JSON.parse(rawCfg));
      } catch (err) {
        configError = `invalid-project-config:${String(err).slice(0, 200)}`;
      }
    }
  }

  const allowFile = parsedCfg?.allowFile ?? null;
  const allowFilePresent = Boolean(
    allowFile &&
    existsSync(
      path.isAbsolute(allowFile) ? allowFile : path.join(repoRoot, allowFile),
    ),
  );

  // Lockfiles present on repo root disk
  const lockfiles = KNOWN_LOCKFILES.filter((name) => {
    const abs = path.join(repoRoot, name);
    try {
      return existsSync(abs) && statSync(abs).isFile();
    } catch {
      return false;
    }
  });

  // Test & source coverage classification (check unguarded test candidates BEFORE isSourceFile)
  const discovery = discoverTests(trackedPaths);
  const guardedTestFiles = discovery.guarded.length;
  let sourceFiles = 0;
  const unguardedCandidates = discovery.unguarded;
  const unsupportedExts = new Set<string>();

  for (const rel of trackedPaths) {
    if (isTestFile(rel) || isUnguardedTestCandidate(rel)) continue;
    if (isSourceFile(rel)) {
      sourceFiles++;
      continue;
    }
    const ext = path.extname(rel).toLowerCase();
    if (UNSUPPORTED_SOURCE_EXTS.has(ext)) {
      unsupportedExts.add(ext);
    }
  }

  const unsupportedSourceExts = [...unsupportedExts].sort();

  // CI files inspection (safe bounded disk reads confined to repoRoot)
  const ciFiles = discoverCiFiles(repoRoot);
  let hasTestGuard = false;
  let hasDnGate = false;
  for (const rel of ciFiles) {
    const text = readSafeTextFile(path.join(repoRoot, rel), repoRoot);
    if (!text) continue;
    if (
      /\bdn\s+guard\s+tests\b|\bcheck:test-guard\b|--guard-base\b/.test(text)
    ) {
      hasTestGuard = true;
    }
    if (/\bdn\s+gate\s+(commit|integrate|push)\b/.test(text)) {
      hasDnGate = true;
    }
  }

  // AGENTS.md check
  const agentsText = readSafeTextFile(
    path.join(repoRoot, "AGENTS.md"),
    repoRoot,
  );
  const agentsMdPresent = agentsText !== null;
  const agentsMdLines =
    agentsText === null
      ? null
      : agentsText === ""
        ? 0
        : agentsText.replace(/\r?\n$/, "").split("\n").length;
  const agentsMdOversized =
    agentsMdLines !== null && agentsMdLines > MAX_AGENTS_LINES;

  // Optional isolated-tree probe
  let probe: AuditReport["probe"];
  if (!opts.probe) {
    probe = {
      status: "not_run",
      reason:
        "Static audit only. Use --probe only with approval after checking working tree commands, dependencies and side effects. The HEAD archive does not prevent external writes.",
      timeoutMs: probeTimeoutMs,
      results: [],
    };
  } else if (!isGit) {
    probe = {
      status: "not_run",
      reason: "not-a-git-repository",
      timeoutMs: probeTimeoutMs,
      results: [],
    };
  } else if (!headTree) {
    probe = {
      status: "not_run",
      reason: "unborn-head",
      timeoutMs: probeTimeoutMs,
      results: [],
    };
  } else if (!parsedCfg) {
    probe = {
      status: "not_run",
      reason: configError ?? "missing-devnorm-config",
      timeoutMs: probeTimeoutMs,
      results: [],
    };
  } else {
    probe = runIsolatedProbe(repoRoot, headTree, parsedCfg, probeTimeoutMs);
  }

  // Synthesize deterministic blockers, uncovered items, and vertical slices
  const blockers: string[] = [];
  const uncovered: string[] = [];
  if (!registeredProject(repoRoot))
    uncovered.push(
      "unregistered-ledger: no durable task coverage across machines",
    );
  const recommendedSlices: string[] = [];

  if (!isGit) {
    blockers.push("not-a-git-repository");
  }
  if (configError) {
    blockers.push(configError);
  } else if (!configPresent) {
    blockers.push("missing-.devnorm/config.json");
  } else if (!parsedCfg?.fullCmd) {
    blockers.push("missing-fullCmd-in-.devnorm/config.json");
  }
  if (preCommit === "unmanaged") {
    blockers.push("existing-unmanaged-pre-commit-hook");
  }
  if (prePush === "unmanaged") {
    blockers.push("existing-unmanaged-pre-push-hook");
  }
  if (probe.status === "failed" || probe.status === "error") {
    blockers.push(`isolated-probe-${probe.status}`);
  }

  const gitHooksActive =
    preCommit === "devnorm-managed" && prePush === "devnorm-managed";
  if (isGit && !gitHooksActive) {
    if (parsedCfg?.hooksInstalled) {
      uncovered.push(
        `config-hooksInstalled-mismatch-with-git-hooks(pre-commit=${preCommit},pre-push=${prePush})`,
      );
    } else {
      uncovered.push("host-or-git-hooks-not-installed");
    }
  }
  if (isGit && lockfiles.length === 0) {
    uncovered.push("no-known-dependency-lockfile-detected");
  }
  if (isGit && guardedTestFiles === 0 && sourceFiles > 0) {
    uncovered.push("zero-guarded-test-files-detected");
  }
  if (discovery.runnerConfigs.length)
    uncovered.push(
      `custom-test-discovery-or-loaders-not-verified: ${discovery.runnerConfigs.join(", ")}`,
    );
  if (unguardedCandidates.length > 0) {
    uncovered.push(
      `unguarded-test-candidates(${unguardedCandidates.length}): ${unguardedCandidates.slice(0, 5).join(", ")}`,
    );
  }
  if (unsupportedSourceExts.length > 0) {
    uncovered.push(
      `unsupported-source-exts-for-test-guard: ${unsupportedSourceExts.join(", ")}`,
    );
  }
  if (largeBlobTotal > 0) {
    uncovered.push(
      `large-tracked-blobs(${largeBlobTotal} >= ${largeFileMb}MiB): git archive gates may be slow`,
    );
  }
  if (ciFiles.length === 0) {
    uncovered.push("no-ci-workflow-detected");
  } else if (!hasTestGuard) {
    uncovered.push("ci-missing-test-guard");
  }
  if (!agentsMdPresent) {
    uncovered.push("missing-AGENTS.md");
  } else if (agentsMdOversized) {
    uncovered.push(
      `oversized-AGENTS.md(${agentsMdLines} lines > ${MAX_AGENTS_LINES})`,
    );
  }
  if (!opts.probe) {
    uncovered.push("isolated-tree-probe-not-run");
  }

  if (
    !configPresent ||
    !parsedCfg?.fullCmd ||
    lockfiles.length === 0 ||
    probe.status === "failed" ||
    probe.status === "error"
  ) {
    recommendedSlices.push(
      "Address missing dependency locks, offline checks or failed probes as applicable. Before `dn audit --probe`, verify the working tree configuration, dependencies and side effects and confirm permission to run all checks.",
    );
  }
  if (
    preCommit !== "devnorm-managed" ||
    prePush !== "devnorm-managed" ||
    !agentsMdPresent ||
    agentsMdOversized ||
    largeBlobTotal > 0
  ) {
    recommendedSlices.push(
      `Review flagged hooks, AGENTS.md or archive costs. The ${MAX_AGENTS_LINES}-line warning is diagnostic. Install with \`dn init\` or replace hooks only when authorized. Reducing or removing a gate requires decision-maker approval, evidence of equivalent protection and a recovery plan.`,
    );
  }
  if (ciFiles.length === 0 || !hasTestGuard) {
    recommendedSlices.push(
      "Check whether CI and branch protection enforce `fullCmd`, `dn guard tests --base <target>` and independent review for contributors without local `dn`.",
    );
  }
  if (
    guardedTestFiles === 0 ||
    unguardedCandidates.length > 0 ||
    unsupportedSourceExts.length > 0
  ) {
    recommendedSlices.push(
      "Check actual test discovery. Before changing untested paths, add characterization or smoke tests. Record remaining blind spots in `uncovered`.",
    );
  }

  const report: AuditReport = {
    ok: true,
    generatedAt: new Date().toISOString(),
    repo: {
      cwd: absCwd,
      repoRoot,
      isGit,
      branch,
      headSha,
      headTree,
      dirty,
      trackedFileCount: trackedPaths.length,
      trackedBlobBytes,
      largeFileThresholdBytes: thresholdBytes,
      largeBlobs,
      largeBlobTotal,
    },
    config: {
      present: configPresent,
      commitCmd: parsedCfg?.commitCmd ?? null,
      fixCmd: parsedCfg?.fixCmd ?? null,
      quickCmd: parsedCfg?.quickCmd ?? null,
      fullCmd: parsedCfg?.fullCmd ?? null,
      allowFile,
      allowFilePresent,
      hooksInstalled: parsedCfg?.hooksInstalled ?? null,
      error: configError,
    },
    hooks: {
      hooksDir,
      customHooksPath,
      preCommit,
      prePush,
    },
    lockfiles,
    tests: {
      sourceBasis,
      discovery,
      guardedTestFiles,
      sourceFiles,
      unguardedTestCandidates: unguardedCandidates.slice(0, 20),
      unguardedTestTotal: unguardedCandidates.length,
      unsupportedSourceExts,
    },
    ci: {
      files: ciFiles,
      hasTestGuard,
      hasDnGate,
    },
    docs: {
      agentsMdPresent,
      agentsMdLines,
      agentsMdOversized,
    },
    probe,
    blockers,
    uncovered,
    recommendedSlices,
  };

  return {
    ok: true,
    format,
    report,
    markdown: renderAuditMarkdown(report),
  };
}
