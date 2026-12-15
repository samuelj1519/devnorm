import { runCheckedStep } from "../shared/diagnostic.ts";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { runGitTestGuard } from "../guard/test-guard.ts";
import {
  diffScope,
  getHeadCommit,
  getHeadTree,
  getStagedTree,
  git,
  isCleanWorkingTree,
} from "../shared/git.ts";
import { sha256Bytes, sha256File } from "../shared/hash.ts";
import { checkStandard } from "../spec/check-standard.ts";
import { SpecIrSchema } from "../spec/schema.ts";
import { buildKit, parseSemver } from "./build.ts";
import { checkCardFreshness, loadAndValidateKitCards } from "./cards.ts";

export interface CheckStepResult {
  id: string;
  ok: boolean;
  exit: number;
  elapsedMs: number;
  detail?: string | undefined;
}

export const MANDATORY_FULL_VERIFY_STEPS = [
  "check:standard",
  "check:test-guard",
  "cards:freshness",
  "build:assertions",
  "typecheck",
  "format:check",
  "tests",
] as const;

export interface VerifyAttestation {
  schemaVersion: 2;
  key: string;
  sourceCommit?: string | undefined;
  version?: string | undefined;
  tree: string;
  toolchainLockHash: string;
  buildHash: string;
  ok: boolean;
  cached: boolean;
  cleanWorkingTree?: boolean | undefined;
  guardBase?: string | undefined;
  treeOnly?: boolean | undefined;
  elapsedMs: number;
  steps: CheckStepResult[];
  createdAt: string;
}

export function computeBoundVerifyKey(opts: {
  sourceCommit: string;
  tree: string;
  version: string;
  toolchainLockHash: string;
  modeSuffix: string;
}): string {
  return sha256Bytes(
    `${opts.sourceCommit}:${opts.tree}:${opts.version}:${opts.toolchainLockHash}:${opts.modeSuffix}`,
  );
}

/** The key, declared base and actual successful steps must describe one full run. */
function completeRun(
  att: VerifyAttestation,
  tree: string,
  lock: string,
  requiredBase: string | undefined,
  keyFor: (mode: string) => string,
): boolean {
  if (
    att?.schemaVersion !== 2 ||
    att.ok !== true ||
    att.tree !== tree ||
    att.toolchainLockHash !== lock ||
    att.cleanWorkingTree !== true ||
    att.treeOnly === true ||
    !Array.isArray(att.steps)
  )
    return false;
  const base = att.guardBase;
  if (base !== undefined && (typeof base !== "string" || !base.trim()))
    return false;
  if (requiredBase !== undefined && base !== requiredBase) return false;
  if (att.key !== keyFor(base ? "full:" + base : "full")) return false;
  const passed = new Set<string>();
  for (const step of att.steps) {
    if (
      step?.ok !== true ||
      step.exit !== 0 ||
      typeof step.id !== "string" ||
      !step.id ||
      passed.has(step.id)
    )
      return false;
    passed.add(step.id);
  }
  return MANDATORY_FULL_VERIFY_STEPS.every((id) => passed.has(id));
}

export function isValidBoundReleaseAttestation(
  att: VerifyAttestation,
  opts: {
    expectedCommit: string;
    expectedTree: string;
    expectedVersion: string;
    expectedToolchainLockHash: string;
    expectedGuardBase?: string | undefined;
    expectedBuildHash?: string | undefined;
  },
): boolean {
  return (
    att?.sourceCommit === opts.expectedCommit &&
    att.version === opts.expectedVersion &&
    typeof att.buildHash === "string" &&
    /^[0-9a-f]{64}$/.test(att.buildHash) &&
    (opts.expectedBuildHash === undefined ||
      att.buildHash === opts.expectedBuildHash) &&
    completeRun(
      att,
      opts.expectedTree,
      opts.expectedToolchainLockHash,
      opts.expectedGuardBase,
      (modeSuffix) =>
        computeBoundVerifyKey({
          sourceCommit: opts.expectedCommit,
          tree: opts.expectedTree,
          version: opts.expectedVersion,
          toolchainLockHash: opts.expectedToolchainLockHash,
          modeSuffix,
        }),
    )
  );
}

/** Older callers use the unversioned key. The publisher requires the bound API. */
export function isValidReleaseAttestation(
  att: VerifyAttestation,
  expectedTree: string,
  expectedToolchainLockHash: string,
  expectedGuardBase?: string | undefined,
): boolean {
  return completeRun(
    att,
    expectedTree,
    expectedToolchainLockHash,
    expectedGuardBase,
    (mode) =>
      sha256Bytes([expectedTree, expectedToolchainLockHash, mode].join(":")),
  );
}

/**
 * Toolchain lock hash depends ONLY on `.bun-version`, `bun.lock`, and `spec.lock.json`
 * (NEVER `node_modules` bytes or unrelated verification scripts—fixes the v4.1.0 rebuildability bug).
 */
export function computeToolchainLockHash(rootDir: string): string {
  const parts: string[] = [];
  for (const rel of [".bun-version", "bun.lock", "spec.lock.json"]) {
    const abs = path.join(rootDir, rel);
    parts.push(`${rel}:${existsSync(abs) ? sha256File(abs) : "missing"}`);
  }
  return sha256Bytes(parts.join("\n"));
}

function runSubprocess(
  id: string,
  cmd: string[],
  cwd: string,
): CheckStepResult {
  const t0 = performance.now();
  const { exit, detail } = runCheckedStep(id, cmd, cwd);
  return {
    id,
    ok: exit === 0,
    exit,
    elapsedMs: Math.round(performance.now() - t0),
    detail: detail || undefined,
  };
}

function listAllTestFiles(rootDir: string): string[] {
  const dir = path.join(rootDir, "tests");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".test.ts"))
    .sort()
    .map((f) => `./tests/${f}`);
}

export function selectAffectedTests(rootDir: string, base: string): string[] {
  const diff = diffScope(rootDir, base);
  if (!diff.ok || !diff.count || diff.files.has("src/shared/git.ts"))
    return listAllTestFiles(rootDir);
  const tests = new Set<string>();
  for (const f of diff.files) {
    if (f.startsWith("tests/") && f.endsWith(".test.ts")) {
      if (!existsSync(path.join(rootDir, f))) return listAllTestFiles(rootDir);
      tests.add(`./${f}`);
    }
    if (f.startsWith("spec/") || f.startsWith("standard/")) {
      tests.add("./tests/spec.test.ts");
      tests.add("./tests/model-binding.test.ts");
      tests.add("./tests/properties-and-diff.test.ts");
    }
    if (/^(src\/dn\/|spec\/)/.test(f)) {
      tests.add("./tests/health-lifecycle.test.ts");
      tests.add("./tests/ledger-bridge.test.ts");
      tests.add("./tests/repair-route.test.ts");
      tests.add("./tests/behavior-acceptance.test.ts");
      tests.add("./tests/stage-handoff.test.ts");
    }
    if (f.startsWith("src/guard/")) {
      tests.add("./tests/exception-evidence.test.ts");
      tests.add("./tests/guard-rename.test.ts");
      tests.add("./tests/test-guard.test.ts");
      tests.add("./tests/guard-semantic.test.ts");
      tests.add("./tests/properties-and-diff.test.ts");
    }
    if (f === "src/shared/diagnostic.ts")
      tests.add("./tests/diagnostic.test.ts");
    if (/^src\/dn\/(budget|cli|state)\.ts$/.test(f))
      tests.add("./tests/budget-targets.test.ts");
    if (
      /^src\/dn\/(cli|delivery|handoff|report|resume|state|review)\.ts$/.test(f)
    )
      tests.add("./tests/task-resume.test.ts");
    if (
      /^(src\/dn\/(cli\.ts|feedback\.ts|capabilities\.json)|src\/kit\/build\.ts|kit\/)/.test(
        f,
      )
    ) {
      tests.add("./tests/kit-capabilities.test.ts");
      tests.add("./tests/feedback.test.ts");
    }
    if (
      f === ".devnorm/config.json" ||
      /^src\/dn\/(delivery|gates|plan)\.ts$/.test(f)
    )
      tests.add("./tests/release-intent.test.ts");
    if (f.startsWith("src/dn/")) {
      tests.add("./tests/plan-set.test.ts");
      tests.add("./tests/acceptance.test.ts");
      tests.add("./tests/dn.test.ts");
      tests.add("./tests/model-binding.test.ts");
      tests.add("./tests/task-delivery.test.ts");
      tests.add("./tests/workflow-properties.test.ts");
      tests.add("./tests/properties-and-diff.test.ts");
      tests.add("./tests/eval-kit.test.ts");
    }
    if (
      f.startsWith("src/kit/") ||
      f.startsWith("scripts/kit/") ||
      f.startsWith("kit/") ||
      f.startsWith("vendor/")
    ) {
      tests.add("./tests/kit-guidance.test.ts");
      tests.add("./tests/kit-build-release.test.ts");
      tests.add("./tests/release-properties.test.ts");
      tests.add("./tests/reliability-r5.test.ts");
      if (f === "src/kit/verify.ts") {
        tests.add("./tests/reliability-r4.test.ts");
        tests.add("./tests/workflow-properties.test.ts");
      }
      if (f.startsWith("src/kit/release") || f.startsWith("scripts/kit/"))
        tests.add("./tests/release-intent.test.ts");
      tests.add("./tests/eval-kit.test.ts");
    }
    if (f.startsWith("scripts/eval/") || f === "evals/decisions.json")
      tests.add("./tests/eval-decisions.test.ts");
    if (f.startsWith("scripts/eval/")) {
      tests.add("./tests/eval-cost.test.ts");
      tests.add("./tests/context-pilot.test.ts");
      tests.add("./tests/eval-trace.test.ts");
      tests.add("./tests/eval-sandbox.test.ts");
    }
    if (
      f.startsWith("evals/") ||
      f.startsWith("src/eval/") ||
      f === "scripts/eval/cli.ts"
    ) {
      tests.add("./tests/eval-kit.test.ts");
    }
    if (/^src\/(dn|kit|shared|spec)\//.test(f))
      tests.add("./tests/delivery-properties.test.ts");
    if (f.startsWith("src/permissions/")) tests.add("./tests/sentinel.test.ts");
  }
  return tests.size > 0 ? [...tests] : listAllTestFiles(rootDir);
}

export async function runVerify(
  rootDir: string,
  opts: {
    noCache?: boolean | undefined;
    affected?: boolean | undefined;
    base?: string | undefined;
    guardBase?: string | undefined;
    skipFormat?: boolean | undefined;
    treeOnly?: boolean | undefined;
    version?: string | undefined;
  } = {},
): Promise<VerifyAttestation> {
  const t0 = performance.now();
  const pkg = JSON.parse(
    readFileSync(path.join(rootDir, "package.json"), "utf8"),
  ) as { version: string };
  const rawVersion = opts.version ?? pkg.version;
  const targetVersion = rawVersion.startsWith("v")
    ? rawVersion.slice(1)
    : rawVersion;
  parseSemver(targetVersion);
  const toolchainLockHash = computeToolchainLockHash(rootDir);

  const steps: CheckStepResult[] = [];
  function standard() {
    // 1. Standard & Lean lock integrity (in-process, <100 ms)
    const stdRes = checkStandard(rootDir);
    steps.push({
      id: "check:standard",
      ok: stdRes.ok,
      exit: stdRes.ok ? 0 : 1,
      elapsedMs: stdRes.elapsedMs,
      detail: stdRes.ok ? undefined : stdRes.errors.join("\n"),
    });
  }

  async function buildAndTest(sourceCommit: string, sourceTree: string) {
    // 3. In-memory Kit build + license/card assertions
    let buildHash = "";
    const bStart = performance.now();
    try {
      const built = await buildKit(rootDir, {
        version: targetVersion,
        dirty: !!opts.treeOnly,
        sourceCommit,
        sourceTree,
      });
      buildHash = built.buildHash;
      steps.push({
        id: "build:assertions",
        ok: true,
        exit: 0,
        elapsedMs: Math.round(performance.now() - bStart),
      });
    } catch (err) {
      steps.push({
        id: "build:assertions",
        ok: false,
        exit: 1,
        elapsedMs: Math.round(performance.now() - bStart),
        detail: String(err),
      });
    }

    // 4. TypeScript typecheck
    steps.push(
      runSubprocess(
        "typecheck",
        [
          process.execPath,
          "--no-install",
          "./node_modules/typescript/bin/tsc",
          "--noEmit",
        ],
        rootDir,
      ),
    );

    // 5. Prettier format check (with cache for speed)
    if (!opts.skipFormat) {
      steps.push(
        runSubprocess(
          "format:check",
          [
            process.execPath,
            "--no-install",
            "./node_modules/prettier/bin/prettier.cjs",
            ...(opts.treeOnly
              ? []
              : ["--cache", "--cache-location", ".cache/prettier"]),
            "--check",
            "src",
            "scripts",
            "tests",
            "package.json",
            "tsconfig.json",
          ],
          rootDir,
        ),
      );
    }

    // 6. Test suite (full explicit file list or --affected)
    const affected = !opts.treeOnly && opts.affected;
    const testTargets = affected
      ? selectAffectedTests(rootDir, opts.base ?? "HEAD")
      : listAllTestFiles(rootDir);
    steps.push(
      runSubprocess(
        opts.treeOnly ? "tests:tree" : affected ? "tests:affected" : "tests",
        [process.execPath, "--no-install", "test", ...testTargets],
        rootDir,
      ),
    );

    return buildHash;
  }

  if (opts.treeOnly) {
    standard();
    const buildHash = await buildAndTest("0".repeat(40), "0".repeat(40));
    const ok = steps.every((s) => s.ok);
    const treeKey = sha256Bytes(`tree-only:${toolchainLockHash}:${buildHash}`);
    return {
      schemaVersion: 2,
      key: treeKey,
      tree: "tree-only",
      toolchainLockHash,
      buildHash,
      ok,
      cached: false,
      cleanWorkingTree: false,
      treeOnly: true,
      elapsedMs: Math.round(performance.now() - t0),
      steps,
      createdAt: new Date().toISOString(),
    };
  }

  const headCommit = getHeadCommit(rootDir);
  const headTree = getHeadTree(rootDir);
  const stagedTree = getStagedTree(rootDir);
  const cleanBefore = isCleanWorkingTree(rootDir) && stagedTree === headTree;

  // Resolve --guard-base to an immutable commit SHA so moving branch names never alias cache keys.
  // On a clean working tree without explicit --guard-base, NEVER run a no-op `staged` guard when
  // commit history exists: default to @{upstream} (if strict ancestor), else origin/main (if strict
  // ancestor), else HEAD^ (if present), leaving `undefined` only for a single root commit.
  let resolvedGuardBase: string | undefined;
  if (opts.guardBase !== undefined) {
    const gbRes = git(["rev-parse", "--verify", `${opts.guardBase}^{commit}`], {
      cwd: rootDir,
    });
    if (gbRes.code !== 0 || !gbRes.stdout.trim()) {
      throw new Error(
        `Invalid --guard-base ref ${opts.guardBase}: ${gbRes.stderr.trim() || "not a commit"}`,
      );
    }
    resolvedGuardBase = gbRes.stdout.trim();
  } else if (cleanBefore) {
    const tryStrictAncestor = (ref: string): string | undefined => {
      const r = git(["rev-parse", "--verify", `${ref}^{commit}`], {
        cwd: rootDir,
      });
      if (r.code !== 0 || !r.stdout.trim()) return undefined;
      const sha = r.stdout.trim();
      if (sha === headCommit) return undefined;
      if (
        git(["merge-base", "--is-ancestor", sha, headCommit], { cwd: rootDir })
          .code === 0
      ) {
        return sha;
      }
      return undefined;
    };
    resolvedGuardBase =
      tryStrictAncestor("@{upstream}") ??
      tryStrictAncestor("refs/remotes/origin/main") ??
      tryStrictAncestor(`${headCommit}^`);
  }

  const tree = cleanBefore ? headTree : stagedTree;
  const modeSuffix = opts.affected
    ? "affected"
    : opts.skipFormat
      ? resolvedGuardBase
        ? `full:${resolvedGuardBase}:no-format`
        : "full:no-format"
      : resolvedGuardBase
        ? `full:${resolvedGuardBase}`
        : "full";
  const key = computeBoundVerifyKey({
    sourceCommit: headCommit,
    tree,
    version: targetVersion,
    toolchainLockHash,
    modeSuffix,
  });
  const cacheDir = path.join(rootDir, ".cache", "verify");
  const cacheFile = path.join(cacheDir, `${key}.json`);
  const canUseCache = cleanBefore && !opts.affected && !opts.skipFormat;

  if (canUseCache && !opts.noCache && existsSync(cacheFile)) {
    const cached = JSON.parse(
      readFileSync(cacheFile, "utf8"),
    ) as VerifyAttestation;
    if (
      isValidBoundReleaseAttestation(cached, {
        expectedCommit: headCommit,
        expectedTree: headTree,
        expectedVersion: targetVersion,
        expectedToolchainLockHash: toolchainLockHash,
        expectedGuardBase: resolvedGuardBase,
      })
    ) {
      return {
        ...cached,
        cached: true,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }
  }

  standard();

  // 2. Test-guard: uses `range` against resolved `--guard-base` in CI/PRs, or `staged` locally
  const tgStart = performance.now();
  const tg = runGitTestGuard({
    cwd: rootDir,
    mode: resolvedGuardBase ? "range" : "staged",
    base: resolvedGuardBase,
    head: "HEAD",
    allowFile: "verification/test-guard-allow.json",
  });
  steps.push({
    id: "check:test-guard",
    ok: tg.verdict === "pass",
    exit: tg.verdict === "pass" ? 0 : 1,
    elapsedMs: Math.round(performance.now() - tgStart),
    detail:
      tg.verdict === "pass"
        ? undefined
        : [
            ...tg.violations.map((v) => `${v.rule}:${v.file}:${v.detail}`),
            ...tg.pending.map(
              (p) => "pending:" + p.file + ":" + p.site + ":" + p.detail,
            ),
          ].join("\n"),
  });

  // 2b. Git-based micro-card freshness check (C-Rule-Sync)
  const freshStart = performance.now();
  const irForCards = SpecIrSchema.parse(
    JSON.parse(
      readFileSync(path.join(rootDir, "spec/generated/spec.json"), "utf8"),
    ),
  );
  const { cards } = loadAndValidateKitCards(rootDir, irForCards);
  const freshness = checkCardFreshness(rootDir, cards);
  steps.push({
    id: "cards:freshness",
    ok: freshness.ok,
    exit: freshness.ok ? 0 : 1,
    elapsedMs: Math.round(performance.now() - freshStart),
    detail: freshness.ok
      ? undefined
      : freshness.stale
          .map((s) => `stale card ${s.card} (older than ${s.source})`)
          .join("\n"),
  });

  const buildHash = await buildAndTest(headCommit, headTree);
  const ok = steps.every((s) => s.ok);
  const cleanAfter =
    cleanBefore &&
    isCleanWorkingTree(rootDir) &&
    getHeadCommit(rootDir) === headCommit &&
    getHeadTree(rootDir) === headTree &&
    getStagedTree(rootDir) === headTree;
  const attestation: VerifyAttestation = {
    schemaVersion: 2,
    key,
    sourceCommit: headCommit,
    version: targetVersion,
    tree,
    toolchainLockHash,
    buildHash,
    ok,
    cached: false,
    cleanWorkingTree: cleanAfter,
    guardBase: resolvedGuardBase,
    elapsedMs: Math.round(performance.now() - t0),
    steps,
    createdAt: new Date().toISOString(),
  };

  if (ok && canUseCache && cleanAfter) {
    try {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(
        cacheFile,
        JSON.stringify(attestation, null, 2) + "\n",
        "utf8",
      );
    } catch {
      // Read-only workspace (e.g. verification sandbox): keep ok=true without failing on cache write
    }
  }
  return attestation;
}
