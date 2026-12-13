import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

const TLC_TIMEOUT_MS = 120_000;

export interface TlcClassification {
  ok: boolean;
  kind:
    | "passed"
    | "invariant_violated"
    | "property_violated"
    | "unexpected_pass"
    | "timeout"
    | "config_or_runtime_error";
  violated?: string | undefined;
  detail?: string | undefined;
}

/**
 * Strictly classify a TLC subprocess outcome so config errors (exit 255 / ConfigFileException),
 * deadlocks (exit 11), timeouts, or crashes NEVER count as caught guard mutations.
 */
export function classifyTlcResult(opts: {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error | undefined;
  stdout: string;
  stderr: string;
  mode: "normal" | "mutation";
  invariants: string[];
  properties: string[];
  expectedInvariant?: string | undefined;
}): TlcClassification {
  const combined = `${opts.stdout}\n${opts.stderr}`;
  const errCode = (opts.error as NodeJS.ErrnoException | undefined)?.code;
  if (errCode === "ETIMEDOUT") {
    return { ok: false, kind: "timeout", detail: "TLC timed out" };
  }
  if (opts.error || opts.signal !== null || opts.status === null) {
    return {
      ok: false,
      kind: "config_or_runtime_error",
      detail:
        opts.error?.message ??
        `TLC terminated abnormally (signal=${opts.signal ?? "none"})`,
    };
  }
  if (
    /ConfigFileException|TLC threw an unexpected exception/i.test(combined) ||
    opts.status === 255
  ) {
    return {
      ok: false,
      kind: "config_or_runtime_error",
      detail: `TLC config/runtime exception (exit ${opts.status})`,
    };
  }

  if (opts.mode === "normal") {
    if (
      opts.status === 0 &&
      combined.includes("Model checking completed. No error has been found.")
    ) {
      return { ok: true, kind: "passed" };
    }
    return {
      ok: false,
      kind: "config_or_runtime_error",
      detail: `TLC normal check did not cleanly pass (exit ${opts.status})`,
    };
  }

  // Mutation mode: ONLY genuine safety violation (exit 12) or liveness violation (exit 13) passes.
  if (opts.status === 0) {
    return {
      ok: false,
      kind: "unexpected_pass",
      detail: "Mutation passed without violating any invariant or property",
    };
  }
  if (opts.status === 12) {
    const m = combined.match(/Invariant\s+([A-Za-z0-9_]+)\s+is violated/);
    if (!m) {
      return {
        ok: false,
        kind: "config_or_runtime_error",
        detail: "TLC exited 12 without reporting an invariant violation",
      };
    }
    const invName = m[1]!;
    if (opts.invariants.length > 0 && !opts.invariants.includes(invName)) {
      return {
        ok: false,
        kind: "config_or_runtime_error",
        detail: `Violated undeclared invariant ${invName}`,
      };
    }
    if (opts.expectedInvariant && opts.expectedInvariant !== invName) {
      return {
        ok: false,
        kind: "config_or_runtime_error",
        detail: `Expected ${opts.expectedInvariant}, violated ${invName}`,
      };
    }
    return { ok: true, kind: "invariant_violated", violated: invName };
  }
  if (opts.status === 13) {
    if (
      !opts.expectedInvariant &&
      opts.properties.length > 0 &&
      /Temporal properties were violated|Property\s+\S+\s+is violated/.test(
        combined,
      )
    ) {
      return { ok: true, kind: "property_violated" };
    }
    return {
      ok: false,
      kind: "config_or_runtime_error",
      detail: "TLC exited 13 without a declared temporal property violation",
    };
  }
  return {
    ok: false,
    kind: "config_or_runtime_error",
    detail: `Unexpected TLC exit code ${opts.status} for mutation`,
  };
}

function stageProtocolTlaFiles(srcProtoDir: string, destDir: string): void {
  for (const entry of readdirSync(srcProtoDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".tla")) {
      copyFileSync(
        path.join(srcProtoDir, entry.name),
        path.join(destDir, entry.name),
      );
    }
  }
}

export function runProtocols(rootDir: string): {
  status: "passed" | "not_run";
  runs: number;
  mutationsCaught?: number | undefined;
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
  let mutationsCaught = 0;
  try {
    for (const proto of ir.protocols) {
      const specAbs = path.join(rootDir, proto.specFile);
      const cfgAbs = path.join(rootDir, proto.cfgFile);
      const srcProtoDir = path.dirname(specAbs);
      const specName = path.basename(specAbs);
      const cfgName = path.basename(cfgAbs);

      // Stage .tla + .cfg into the SAME isolated run directory so TLC resolves configs cleanly
      // and never writes states/ into the repository tree.
      const normalDir = path.join(scratch, `${proto.id}-normal`);
      const normalMeta = path.join(normalDir, "meta");
      mkdirSync(normalMeta, { recursive: true });
      stageProtocolTlaFiles(srcProtoDir, normalDir);
      copyFileSync(cfgAbs, path.join(normalDir, cfgName));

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
          normalMeta,
          "-config",
          cfgName,
          specName,
        ],
        { cwd: normalDir, encoding: "utf8", timeout: TLC_TIMEOUT_MS },
      );
      runs++;
      const normalClass = classifyTlcResult({
        status: normal.status,
        signal: normal.signal,
        error: normal.error,
        stdout: normal.stdout ?? "",
        stderr: normal.stderr ?? "",
        mode: "normal",
        invariants: proto.invariants,
        properties: proto.properties,
      });
      if (!normalClass.ok) {
        throw new Error(
          `TLC failed on ${proto.id} (${normalClass.kind}: ${normalClass.detail}):\n${normal.stdout}\n${normal.stderr}`,
        );
      }

      const baseCfg = readFileSync(cfgAbs, "utf8");
      for (const guard of proto.mutatedGuards) {
        const expectedInvariant = proto.mutationInvariants?.[guard];
        if (
          (proto.id === "ReleaseRefs" || proto.mutationInvariants) &&
          (!expectedInvariant || !proto.invariants.includes(expectedInvariant))
        ) {
          throw new Error(
            `Protocol ${proto.id}/${guard} has no declared mutation invariant`,
          );
        }
        const mutDir = path.join(scratch, `${proto.id}-mut-${guard}`);
        const mutMeta = path.join(mutDir, "meta");
        mkdirSync(mutMeta, { recursive: true });
        stageProtocolTlaFiles(srcProtoDir, mutDir);

        const mutCfgName = `${proto.id}.${guard}.cfg`;
        const mutCfg = baseCfg.replace(
          'DisabledGuard = "none"',
          `DisabledGuard = "${guard}"`,
        );
        if (mutCfg === baseCfg) {
          throw new Error(
            `Protocol ${proto.id} cfg missing 'DisabledGuard = "none"' placeholder`,
          );
        }
        writeFileSync(path.join(mutDir, mutCfgName), mutCfg, "utf8");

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
            mutCfgName,
            specName,
          ],
          { cwd: mutDir, encoding: "utf8", timeout: TLC_TIMEOUT_MS },
        );
        runs++;
        const mutClass = classifyTlcResult({
          status: mut.status,
          signal: mut.signal,
          error: mut.error,
          stdout: mut.stdout ?? "",
          stderr: mut.stderr ?? "",
          mode: "mutation",
          expectedInvariant,
          invariants: proto.invariants,
          properties: proto.properties,
        });
        if (!mutClass.ok) {
          throw new Error(
            `TLC mutation ${proto.id}/${guard} failed verification (${mutClass.kind}: ${mutClass.detail}):\n${mut.stdout}\n${mut.stderr}`,
          );
        }
        mutationsCaught++;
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
      mutationsCaught,
    }),
  );
  return { status: "passed", runs, mutationsCaught };
}
