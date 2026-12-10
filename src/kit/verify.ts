import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { runGitTestGuard } from "../guard/test-guard.ts";
import { getStagedTree, git } from "../shared/git.ts";
import { sha256Bytes, sha256File } from "../shared/hash.ts";
import { checkStandard } from "../spec/check-standard.ts";
import { SpecIrSchema } from "../spec/schema.ts";
import { buildKit } from "./build.ts";
import { checkCardFreshness, loadAndValidateKitCards } from "./cards.ts";

export interface CheckStepResult {
  id: string;
  ok: boolean;
  exit: number;
  elapsedMs: number;
  detail?: string | undefined;
}

export interface VerifyAttestation {
  schemaVersion: 2;
  key: string;
  tree: string;
  toolchainLockHash: string;
  buildHash: string;
  ok: boolean;
  cached: boolean;
  elapsedMs: number;
  steps: CheckStepResult[];
  createdAt: string;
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
  const res = spawnSync(cmd[0]!, cmd.slice(1), { cwd, encoding: "utf8" });
  const elapsedMs = Math.round(performance.now() - t0);
  const exit = res.status ?? 1;
  return {
    id,
    ok: exit === 0,
    exit,
    elapsedMs,
    detail:
      exit === 0
        ? undefined
        : (res.stderr || res.stdout || "").trim().slice(0, 600),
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

function selectAffectedTests(rootDir: string, base: string): string[] {
  const diff = git(["diff", "--name-only", base], { cwd: rootDir });
  const changed =
    diff.code === 0 ? diff.stdout.trim().split("\n").filter(Boolean) : [];
  if (changed.length === 0) return listAllTestFiles(rootDir);
  const tests = new Set<string>();
  for (const f of changed) {
    if (f.startsWith("tests/") && f.endsWith(".test.ts")) tests.add(`./${f}`);
    if (f.startsWith("spec/") || f.startsWith("standard/")) {
      tests.add("./tests/spec.test.ts");
      tests.add("./tests/properties-and-diff.test.ts");
    }
    if (f.startsWith("src/guard/")) {
      tests.add("./tests/test-guard.test.ts");
      tests.add("./tests/properties-and-diff.test.ts");
    }
    if (f.startsWith("src/dn/")) {
      tests.add("./tests/dn.test.ts");
      tests.add("./tests/properties-and-diff.test.ts");
      tests.add("./tests/eval-kit.test.ts");
    }
    if (
      f.startsWith("src/kit/") ||
      f.startsWith("kit/") ||
      f.startsWith("vendor/")
    ) {
      tests.add("./tests/kit-build-release.test.ts");
      tests.add("./tests/eval-kit.test.ts");
    }
    if (f.startsWith("evals/") || f.startsWith("src/eval/")) {
      tests.add("./tests/eval-kit.test.ts");
    }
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
  } = {},
): Promise<VerifyAttestation> {
  const t0 = performance.now();
  const tree = getStagedTree(rootDir);
  const toolchainLockHash = computeToolchainLockHash(rootDir);
  const modeSuffix = opts.affected
    ? "affected"
    : opts.guardBase
      ? `full:${opts.guardBase}`
      : "full";
  const key = sha256Bytes(`${tree}:${toolchainLockHash}:${modeSuffix}`);
  const cacheDir = path.join(rootDir, ".cache", "verify");
  const cacheFile = path.join(cacheDir, `${key}.json`);

  if (!opts.noCache && !opts.affected && existsSync(cacheFile)) {
    const cached = JSON.parse(
      readFileSync(cacheFile, "utf8"),
    ) as VerifyAttestation;
    if (
      cached.ok &&
      cached.tree === tree &&
      cached.toolchainLockHash === toolchainLockHash
    ) {
      return {
        ...cached,
        cached: true,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }
  }

  const steps: CheckStepResult[] = [];

  // 1. Standard & Lean lock integrity (in-process, <100 ms)
  const stdRes = checkStandard(rootDir);
  steps.push({
    id: "check:standard",
    ok: stdRes.ok,
    exit: stdRes.ok ? 0 : 1,
    elapsedMs: stdRes.elapsedMs,
    detail: stdRes.ok ? undefined : stdRes.errors.join("\n"),
  });

  // 2. Test-guard: uses `range` against `--guard-base` in CI/PRs, or `staged` locally
  const tgStart = performance.now();
  const tg = runGitTestGuard({
    cwd: rootDir,
    mode: opts.guardBase ? "range" : "staged",
    base: opts.guardBase,
    head: "HEAD",
    allowFile: "verification/test-guard-allow.json",
  });
  steps.push({
    id: "check:test-guard",
    ok: tg.ok,
    exit: tg.ok ? 0 : 1,
    elapsedMs: Math.round(performance.now() - tgStart),
    detail: tg.ok
      ? undefined
      : tg.violations.map((v) => `${v.rule}:${v.file}:${v.detail}`).join("\n"),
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

  // 3. In-memory Kit build + license/card assertions
  let buildHash = "";
  const bStart = performance.now();
  try {
    const built = await buildKit(rootDir, { dirty: false });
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
          "--cache",
          "--cache-location",
          ".cache/prettier",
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
  const testTargets = opts.affected
    ? selectAffectedTests(rootDir, opts.base ?? "HEAD")
    : listAllTestFiles(rootDir);
  steps.push(
    runSubprocess(
      opts.affected ? "tests:affected" : "tests",
      [process.execPath, "--no-install", "test", ...testTargets],
      rootDir,
    ),
  );

  const ok = steps.every((s) => s.ok);
  const attestation: VerifyAttestation = {
    schemaVersion: 2,
    key,
    tree,
    toolchainLockHash,
    buildHash,
    ok,
    cached: false,
    elapsedMs: Math.round(performance.now() - t0),
    steps,
    createdAt: new Date().toISOString(),
  };

  if (ok && !opts.affected) {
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
