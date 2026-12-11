import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { hashDirectory, sha256Bytes, sha256File } from "../shared/hash.ts";
import {
  PINNED_TLA2TOOLS_SHA256,
  PINNED_TLA2TOOLS_URL,
  SpecIrSchema,
  type SpecIr,
  type SpecLock,
} from "./schema.ts";

function resolveLakeBin(): string {
  const candidates = [
    process.env.LAKE_BIN,
    path.join(process.env.HOME ?? "", ".elan", "bin", "lake"),
    "/usr/local/bin/lake",
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const probe = spawnSync("lake", ["--version"], { encoding: "utf8" });
  if (probe.status === 0) return "lake";
  throw new Error(
    "Lean 4 `lake` not found. Install pinned toolchain in `spec/lean-toolchain` (nothing is auto-installed at runtime).",
  );
}

export function ruleMarkerStart(id: string): string {
  return `<!-- devnorm:rule:${id}:start -->`;
}

export function ruleMarkerEnd(id: string): string {
  return `<!-- devnorm:rule:${id}:end -->`;
}

export function legacyConditionStart(id: string): string {
  return `<!-- devnorm:condition:${id}:start -->`;
}

export function legacyConditionEnd(id: string): string {
  return `<!-- devnorm:condition:${id}:end -->`;
}

export function formatRuleBlock(id: string, body: string): string {
  return `${ruleMarkerStart(id)}\n${body.trim()}\n${ruleMarkerEnd(id)}`;
}

/**
 * Sync generated rule blocks into `standard/*.md`, replacing either `devnorm:rule:<id>`
 * or legacy `devnorm:condition:<id>` blocks while keeping surrounding prose intact.
 */
export function syncStandardRuleBlocks(
  rootDir: string,
  ir: SpecIr,
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const rule of ir.rules) {
    const abs = path.join(rootDir, rule.sectionPath);
    if (!existsSync(abs)) {
      throw new Error(
        `Rule ${rule.id} points to missing section: ${rule.sectionPath}`,
      );
    }
    const content = readFileSync(abs, "utf8");
    const replacement = formatRuleBlock(rule.id, rule.zh);
    let updated: string | null = null;

    const markerPairs: ReadonlyArray<readonly [string, string]> = [
      [ruleMarkerStart(rule.id), ruleMarkerEnd(rule.id)],
      [legacyConditionStart(rule.id), legacyConditionEnd(rule.id)],
    ];
    for (const [startTag, endTag] of markerPairs) {
      const sIdx = content.indexOf(startTag);
      const eIdx = content.indexOf(endTag);
      if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
        updated =
          content.slice(0, sIdx) +
          replacement +
          content.slice(eIdx + endTag.length);
        break;
      }
    }
    if (updated === null) {
      throw new Error(
        `Missing rule/condition markers for ${rule.id} in ${rule.sectionPath}`,
      );
    }
    if (updated !== content) {
      writeFileSync(abs, updated, "utf8");
    }
    hashes[rule.id] = sha256Bytes(rule.zh.trim());
  }
  return hashes;
}

export function computeKernelTreeHash(rootDir: string): string {
  return hashDirectory(path.join(rootDir, "spec"), (rel) => {
    if (
      rel === "lean-toolchain" ||
      rel === "lakefile.lean" ||
      rel === "DevNormSpec.lean"
    ) {
      return true;
    }
    return rel.startsWith("DevNormSpec/") && rel.endsWith(".lean");
  }).treeHash;
}

export function computeProtocolsTreeHash(rootDir: string): string {
  return hashDirectory(path.join(rootDir, "spec", "protocols"), (rel) => {
    return rel.endsWith(".tla") || rel.endsWith(".cfg");
  }).treeHash;
}

export function writeSpecLock(
  rootDir: string,
  ir: SpecIr,
  ruleBlockHashes: Record<string, string>,
): SpecLock {
  const outputPaths = [
    "spec/generated/spec.json",
    "spec/generated/gates.json",
    "spec/generated/decision.md",
    ...ir.protocols.map((p) => p.cfgFile),
  ].sort();

  const outputs: Record<string, string> = {};
  for (const rel of outputPaths) {
    outputs[rel] = sha256File(path.join(rootDir, rel));
  }

  const lock: SpecLock = {
    schemaVersion: 1,
    toolchain: ir.toolchain,
    tla2toolsSha256: PINNED_TLA2TOOLS_SHA256,
    kernelTreeHash: computeKernelTreeHash(rootDir),
    protocolsTreeHash: computeProtocolsTreeHash(rootDir),
    outputs,
    ruleBlockHashes,
  };
  writeFileSync(
    path.join(rootDir, "spec.lock.json"),
    JSON.stringify(lock, null, 2) + "\n",
    "utf8",
  );
  return lock;
}

export function buildSpec(rootDir: string): SpecLock {
  const lake = resolveLakeBin();
  const t0 = performance.now();

  const b = spawnSync(lake, ["--dir", path.join(rootDir, "spec"), "build"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (b.status !== 0) {
    throw new Error(
      `lake build failed (exit ${b.status}):\n${b.stdout}\n${b.stderr}`,
    );
  }

  const exp = spawnSync(
    lake,
    [
      "--dir",
      path.join(rootDir, "spec"),
      "env",
      "lean",
      "--run",
      "spec/DevNormSpec/Export.lean",
      rootDir,
    ],
    { cwd: rootDir, encoding: "utf8" },
  );
  if (exp.status !== 0) {
    throw new Error(
      `DevNormSpec.Export failed (exit ${exp.status}):\n${exp.stdout}\n${exp.stderr}`,
    );
  }

  const ir = SpecIrSchema.parse(
    JSON.parse(
      readFileSync(path.join(rootDir, "spec/generated/spec.json"), "utf8"),
    ),
  );
  const ruleBlockHashes = syncStandardRuleBlocks(rootDir, ir);
  const lock = writeSpecLock(rootDir, ir, ruleBlockHashes);
  const elapsedMs = Math.round(performance.now() - t0);
  console.log(
    JSON.stringify({
      ok: true,
      action: "spec:build",
      elapsedMs,
      theorems: ir.verifiedTheorems.length,
      rules: ir.rules.length,
      kernelTreeHash: lock.kernelTreeHash,
      protocolsTreeHash: lock.protocolsTreeHash,
    }),
  );
  return lock;
}

function isRegularFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

export function buildTlaInstallHint(targetPath: string): string {
  const dir = path.dirname(targetPath);
  return `mkdir -p ${shellQuote(dir)} && curl -fsSL -o ${shellQuote(targetPath)} ${shellQuote(PINNED_TLA2TOOLS_URL)}`;
}

export function resolveTla2ToolsJar(env: NodeJS.ProcessEnv = process.env):
  | { status: "found"; source: "env" | "cache"; path: string }
  | {
      status: "missing";
      source: "env" | "cache";
      path: string;
      defaultPath: string;
    } {
  const cacheRoot =
    env.XDG_CACHE_HOME?.trim() || path.join(env.HOME || homedir(), ".cache");
  const defaultJar = path.join(cacheRoot, "devnorm", "tla2tools.jar");
  const explicit = env.TLA2TOOLS;
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (trimmed && isRegularFile(trimmed)) {
      return { status: "found", source: "env", path: path.resolve(trimmed) };
    }
    return {
      status: "missing",
      source: "env",
      path: trimmed,
      defaultPath: defaultJar,
    };
  }
  if (isRegularFile(defaultJar)) {
    return { status: "found", source: "cache", path: defaultJar };
  }
  return {
    status: "missing",
    source: "cache",
    path: defaultJar,
    defaultPath: defaultJar,
  };
}

export function resolveJavaBin(
  env: NodeJS.ProcessEnv = process.env,
):
  | { status: "found"; source: "env" | "path" | "mise"; bin: string }
  | { status: "missing"; source: "env" | "auto"; bin: string | null } {
  if (env.JAVA !== undefined) {
    const explicit = env.JAVA.trim();
    if (!explicit) {
      return { status: "missing", source: "env", bin: "" };
    }
    const probe = spawnSync(explicit, ["-version"], { encoding: "utf8" });
    if (probe.status === 0) {
      return { status: "found", source: "env", bin: explicit };
    }
    return { status: "missing", source: "env", bin: explicit };
  }
  const home = env.HOME || homedir();
  const candidates: Array<{ source: "path" | "mise"; bin: string }> = [
    { source: "path", bin: "java" },
    {
      source: "mise",
      bin: path.join(home, ".local", "share", "mise", "shims", "java"),
    },
  ];
  for (const c of candidates) {
    if (c.bin.includes(path.sep) && !existsSync(c.bin)) continue;
    const probe = spawnSync(c.bin, ["-version"], { encoding: "utf8" });
    if (probe.status === 0) {
      return { status: "found", source: c.source, bin: c.bin };
    }
  }
  return { status: "missing", source: "auto", bin: null };
}

export function runProtocols(rootDir: string): {
  status: "passed" | "not_run";
  runs: number;
} {
  const jarRes = resolveTla2ToolsJar();
  if (jarRes.status === "missing") {
    const hintTarget = jarRes.path || jarRes.defaultPath;
    const reason =
      jarRes.source === "env"
        ? jarRes.path
          ? `TLA2TOOLS does not point to a regular file: ${jarRes.path}`
          : "TLA2TOOLS is set but empty"
        : `Missing pinned tla2tools.jar at ${jarRes.path} (sha256=${PINNED_TLA2TOOLS_SHA256})`;
    console.log(
      JSON.stringify({
        ok: false,
        status: "not_run",
        reason,
        installHint: buildTlaInstallHint(hintTarget),
      }),
    );
    return { status: "not_run", runs: 0 };
  }
  const jar = jarRes.path;
  const actualSha = sha256File(jar);
  if (actualSha !== PINNED_TLA2TOOLS_SHA256) {
    throw new Error(
      `TLA2TOOLS sha256 mismatch: expected ${PINNED_TLA2TOOLS_SHA256}, got ${actualSha}`,
    );
  }
  const javaRes = resolveJavaBin();
  if (javaRes.status === "missing") {
    console.log(
      JSON.stringify({
        ok: false,
        status: "not_run",
        reason:
          javaRes.source === "env"
            ? javaRes.bin
              ? `JAVA does not point to a working Java runtime: ${javaRes.bin}`
              : "JAVA is set but empty"
            : "No working Java runtime found on PATH or mise shims",
        installHint: "mise use -g java@temurin-25",
      }),
    );
    return { status: "not_run", runs: 0 };
  }
  const javaBin = javaRes.bin;

  const ir = SpecIrSchema.parse(
    JSON.parse(
      readFileSync(path.join(rootDir, "spec/generated/spec.json"), "utf8"),
    ),
  );
  const scratch = mkdtempSync(path.join(tmpdir(), "devnorm-tlc-"));
  let runs = 0;
  try {
    for (const proto of ir.protocols) {
      const specAbs = path.join(rootDir, proto.specFile);
      const cfgAbs = path.join(rootDir, proto.cfgFile);
      const metaDir = path.join(scratch, proto.id);
      mkdirSync(metaDir, { recursive: true });

      const normal = spawnSync(
        javaBin,
        [
          "-XX:+UseParallelGC",
          "-cp",
          jar,
          "tlc2.TLC",
          "-workers",
          "auto",
          "-metadir",
          metaDir,
          "-config",
          cfgAbs,
          specAbs,
        ],
        { encoding: "utf8" },
      );
      runs++;
      if (normal.status !== 0) {
        throw new Error(
          `TLC failed on ${proto.id} (exit ${normal.status}):\n${normal.stdout}\n${normal.stderr}`,
        );
      }

      const baseCfg = readFileSync(cfgAbs, "utf8");
      for (const guard of proto.mutatedGuards) {
        const mutCfgPath = path.join(metaDir, `${proto.id}.${guard}.cfg`);
        const mutCfg = baseCfg.replace(
          'DisabledGuard = "none"',
          `DisabledGuard = "${guard}"`,
        );
        if (mutCfg === baseCfg) {
          throw new Error(
            `Protocol ${proto.id} cfg missing 'DisabledGuard = "none"' placeholder`,
          );
        }
        writeFileSync(mutCfgPath, mutCfg, "utf8");
        const mutMeta = path.join(metaDir, `mut-${guard}`);
        mkdirSync(mutMeta, { recursive: true });
        const mut = spawnSync(
          javaBin,
          [
            "-XX:+UseParallelGC",
            "-cp",
            jar,
            "tlc2.TLC",
            "-workers",
            "auto",
            "-metadir",
            mutMeta,
            "-config",
            mutCfgPath,
            specAbs,
          ],
          { encoding: "utf8" },
        );
        runs++;
        if (mut.status === 0) {
          throw new Error(
            `TLC mutation ${proto.id}/${guard} unexpectedly PASSED (guard not caught!)`,
          );
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  console.log(
    JSON.stringify({
      ok: true,
      status: "passed",
      protocols: ir.protocols.length,
      runs,
    }),
  );
  return { status: "passed", runs };
}
