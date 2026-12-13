import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  getHeadCommit,
  getHeadTree,
  isCleanWorkingTree,
  resolveGitRepoRoot,
} from "../shared/git.ts";
import {
  hashFileMap,
  sha256Bytes,
  sha256File,
  type TreeEntryHash,
} from "../shared/hash.ts";
import { SpecIrSchema, SpecLockSchema } from "../spec/schema.ts";
import {
  estimateTokens,
  referenceTokens,
  loadAndValidateExplicitSkills,
  loadAndValidateKitCards,
} from "./cards.ts";
import { renderThirdPartyNotices } from "./vendor.ts";

export interface KitFile {
  bytes: Uint8Array;
  mode: "0644" | "0755";
}

export interface KitBuildResult {
  version: string;
  tag: string | null;
  sourceCommit: string;
  sourceTree: string;
  dirty: boolean;
  buildHash: string;
  specLockHash: string;
  elapsedMs: number;
  files: Map<string, KitFile>;
  manifest: TreeEntryHash[];
  stats: {
    totalFiles: number;
    totalBytes: number;
    agentReachableFiles: number;
    agentReachableTokens: number;
    routerTokens: number;
    cardCount: number;
    maxCardTokens: number;
    tokenDelta: Record<keyof typeof referenceTokens, number>;
    explicitSkillCount: number;
  };
}

const enc = new TextEncoder();

function toBytes(text: string): Uint8Array {
  return enc.encode(text);
}

function canonicalizePath(target: string): string {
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

function isSameOrAncestor(candidate: string, target: string): boolean {
  const rel = path.relative(candidate, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function listExtraManagedEntries(
  outAbs: string,
  expectedFiles: Map<string, KitFile>,
): string[] {
  const expectedDirs = new Set<string>();
  for (const rel of expectedFiles.keys()) {
    let dir = path.dirname(rel);
    while (dir && dir !== ".") {
      expectedDirs.add(dir);
      dir = path.dirname(dir);
    }
  }
  const extras: string[] = [];
  const walk = (absDir: string, relPrefix: string) => {
    for (const name of readdirSync(absDir)) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const abs = path.join(absDir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        extras.push(`symlink:${rel}`);
      } else if (st.isDirectory()) {
        if (!expectedDirs.has(rel)) {
          extras.push(`dir:${rel}`);
        } else {
          walk(abs, rel);
        }
      } else if (!expectedFiles.has(rel)) {
        extras.push(rel);
      }
    }
  };
  walk(outAbs, "");
  return extras.sort();
}

function assertSafeOutDir(
  rootDir: string,
  rawOutDir: string,
  expectedFiles: Map<string, KitFile>,
): string {
  const outAbs = path.resolve(rawOutDir);
  const canonOut = canonicalizePath(outAbs);
  const canonRoot = canonicalizePath(rootDir);
  const canonHome = canonicalizePath(homedir());
  const fsRoot = path.parse(canonOut).root;

  if (canonOut === fsRoot) {
    throw new Error(
      `Refusing to write Kit output to filesystem root: ${outAbs}`,
    );
  }
  if (canonOut === canonHome) {
    throw new Error(
      `Refusing to write Kit output to home directory: ${outAbs}`,
    );
  }
  if (isSameOrAncestor(canonOut, canonRoot)) {
    throw new Error(
      `Refusing to write Kit output to source repository or its ancestor: ${outAbs}`,
    );
  }
  if (canonOut.split(path.sep).includes(".git")) {
    throw new Error(`Refusing to write Kit output inside .git: ${outAbs}`);
  }

  if (existsSync(outAbs)) {
    const st = lstatSync(outAbs);
    if (!st.isDirectory()) {
      throw new Error(
        `Refusing to overwrite non-directory output path: ${outAbs}`,
      );
    }
    if (existsSync(path.join(outAbs, ".git"))) {
      throw new Error(
        `Refusing to wipe Git repository at ${outAbs}; use \`release --kit\` instead.`,
      );
    }
    const entries = readdirSync(outAbs);
    if (entries.length > 0) {
      const hasManagedMarker =
        existsSync(path.join(outAbs, "release.json")) &&
        existsSync(path.join(outAbs, "skills", "devnorm", "SKILL.md"));
      if (!hasManagedMarker) {
        throw new Error(
          `Refusing to overwrite non-empty unmanaged directory: ${outAbs}`,
        );
      }
      const extras = listExtraManagedEntries(outAbs, expectedFiles);
      if (extras.length > 0) {
        throw new Error(
          `Refusing to overwrite preview directory containing untracked extra file(s): ${extras.slice(0, 5).join(", ")}`,
        );
      }
    }
  }
  return outAbs;
}

function writeFilesAtomicallyToOutDir(
  rootDir: string,
  rawOutDir: string,
  files: Map<string, KitFile>,
): void {
  const outAbs = assertSafeOutDir(rootDir, rawOutDir, files);
  const parentDir = path.dirname(outAbs);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(path.join(parentDir, ".devnorm-kit-stage-"));
  let backupDir: string | null = null;
  try {
    for (const [rel, f] of files) {
      const dest = path.join(stageDir, rel);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, f.bytes);
      chmodSync(dest, f.mode === "0755" ? 0o755 : 0o644);
    }
    if (existsSync(outAbs)) {
      backupDir = `${stageDir}-bak`;
      renameSync(outAbs, backupDir);
    }
    try {
      renameSync(stageDir, outAbs);
    } catch (swapErr) {
      if (backupDir && existsSync(backupDir) && !existsSync(outAbs)) {
        renameSync(backupDir, outAbs);
      }
      throw swapErr;
    }
    if (backupDir) {
      rmSync(backupDir, { recursive: true, force: true });
      backupDir = null;
    }
  } finally {
    if (existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

/**
 * Compile `src/dn/cli.ts` in-memory to a zero-dependency executable Bun/JS bundle
 * shipped at `skills/devnorm/bin/dn` (0 prompt tokens).
 */
export async function bundleDnCli(
  rootDir: string,
  version?: string | undefined,
  source?: Record<string, unknown>,
): Promise<Uint8Array> {
  const entry = path.join(rootDir, "src", "dn", "cli.ts");
  const resolvedVersion =
    version ??
    (
      JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf8")) as {
        version: string;
      }
    ).version;
  const result = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    minify: true,
    sourcemap: "none",
    external: [],
    define: {
      __DEVNORM_VERSION__: JSON.stringify(resolvedVersion),
      ...(source && { __DEVNORM_BUILD__: JSON.stringify(source) }),
    },
  });
  if (!result.success) {
    const msgs = result.logs.map((l) => l.message).join("; ");
    throw new Error(`Failed to bundle dn CLI: ${msgs}`);
  }
  const raw = await result.outputs[0]!.text();
  const body = raw.startsWith("#!") ? raw : `#!/usr/bin/env bun\n${raw}`;
  return toBytes(body);
}

function renderTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  let out = template;
  for (const [k, v] of Object.entries(vars)) {
    out = out.replaceAll(`{{${k}}}`, v);
  }
  return out;
}

export type ProjectionFormat = "v1" | "v2";

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string): ParsedSemver {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) {
    throw new Error(`Invalid SemVer version: ${raw}`);
  }
  const prerelease = m[4] ? m[4].split(".") : [];
  if (prerelease.some((id) => id.length === 0)) {
    throw new Error(`Invalid SemVer prerelease identifier: ${raw}`);
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const an = Number(ai);
      const bn = Number(bi);
      if (an !== bn) return an < bn ? -1 : 1;
    } else if (aNum) {
      return -1;
    } else if (bNum) {
      return 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Determine Kit projection format strictly from the trusted source SemVer.
 * Historical releases up to v1.4.0 use v1 hash/manifest layout for exact <1s tree recomputation;
 * all releases after v1.4.0 (v1.4.1+) use v2 with full template/metadata buildHash coverage.
 */
export function resolveProjectionFormat(version: string): ProjectionFormat {
  return compareSemver(version, "1.4.0") <= 0 ? "v1" : "v2";
}

/**
 * Pure in-memory deterministic compiler: `buildKit(rootDir, opts) -> Map<path, {bytes, mode}> + buildHash`.
 * Zero temp workspace copies, zero `node_modules` byte hashing, OS/symlink invariant.
 */
export async function buildKit(
  rootDir: string,
  opts: {
    version?: string | undefined;
    dirty?: boolean | undefined;
    sourceCommit?: string | undefined;
    sourceTree?: string | undefined;
    prebundledDn?: Uint8Array | undefined;
    outDir?: string | undefined;
    projectionFormat?: ProjectionFormat | undefined;
    purpose?: "preview" | "release";
  } = {},
): Promise<KitBuildResult> {
  const t0 = performance.now();
  const pkg = JSON.parse(
    readFileSync(path.join(rootDir, "package.json"), "utf8"),
  ) as {
    version: string;
  };
  const rawVersion = opts.version ?? pkg.version;
  const version = rawVersion.startsWith("v") ? rawVersion.slice(1) : rawVersion;
  parseSemver(version);
  const buildKind = opts.purpose ?? "release";
  const projectionFormat =
    buildKind === "preview"
      ? "v2"
      : (opts.projectionFormat ?? resolveProjectionFormat(version));
  const tag = buildKind === "preview" ? null : `v${version}`;

  const hasGit = resolveGitRepoRoot(rootDir) !== null;
  const dirty =
    opts.dirty !== undefined
      ? opts.dirty
      : hasGit
        ? !isCleanWorkingTree(rootDir)
        : true;
  const sourceCommit =
    opts.sourceCommit ??
    (hasGit
      ? getHeadCommit(rootDir)
      : dirty
        ? "0".repeat(40)
        : getHeadCommit(rootDir));
  const sourceTree =
    opts.sourceTree ??
    (hasGit
      ? getHeadTree(rootDir)
      : dirty
        ? "0".repeat(40)
        : getHeadTree(rootDir));

  const irPath = path.join(rootDir, "spec", "generated", "spec.json");
  const lockPath = path.join(rootDir, "spec.lock.json");
  if (!existsSync(irPath) || !existsSync(lockPath)) {
    throw new Error(
      "Missing spec/generated/spec.json or spec.lock.json; run `spec:build` first.",
    );
  }
  const ir = SpecIrSchema.parse(JSON.parse(readFileSync(irPath, "utf8")));
  const lock = SpecLockSchema.parse(JSON.parse(readFileSync(lockPath, "utf8")));
  const specLockHash = sha256File(lockPath);

  const { routerRaw, routerTokens, cards, errors } = loadAndValidateKitCards(
    rootDir,
    ir,
  );
  const explicitCheck = loadAndValidateExplicitSkills(rootDir);
  const allCardErrors = [...errors, ...explicitCheck.errors];
  if (allCardErrors.length > 0) {
    throw new Error(
      `Kit card validation failed:\n- ${allCardErrors.join("\n- ")}`,
    );
  }

  const notices = renderThirdPartyNotices(rootDir);
  // C-Licenses hard assertions: Apache-2.0 full text & impeccable NOTICE must be present verbatim
  if (
    !notices.content.includes("Apache License") ||
    !notices.content.includes("ehmo/platform-design-skills")
  ) {
    throw new Error(
      "License compliance assertion failed: missing Apache-2.0 text or impeccable NOTICE.md",
    );
  }

  // Historical archives supply their own CLI and templates. Never inject current source metadata into v1.
  const contractPath = path.join(rootDir, "src/dn/capabilities.json");
  const source =
    projectionFormat === "v2" && existsSync(contractPath)
      ? { buildKind, sourceCommit, sourceTree, dirty }
      : undefined;
  const dnBytes =
    opts.prebundledDn ?? (await bundleDnCli(rootDir, version, source));
  const dnBinarySha256 = sha256Bytes(dnBytes);
  const files = new Map<string, KitFile>();

  const put = (
    rel: string,
    bytes: Uint8Array,
    mode: "0644" | "0755" = "0644",
  ) => {
    if (rel.startsWith("/") || rel.includes("..")) {
      throw new Error(`Path confinement violation: ${rel}`);
    }
    files.set(rel, { bytes, mode });
  };

  // 1. Main skill `skills/devnorm/` (router + stage cards + `bin/dn` + unlinked notices)
  put("skills/devnorm/SKILL.md", toBytes(routerRaw), "0644");
  for (const card of cards) {
    // Strip build-time source metadata from shipped card body? Keep minimal compact card body only!
    put(`skills/devnorm/cards/${card.file}`, toBytes(card.body), "0644");
  }
  put("skills/devnorm/bin/dn", dnBytes, "0755");
  if (source) {
    const contract = JSON.parse(readFileSync(contractPath, "utf8"));
    put(
      "skills/devnorm/capabilities.json",
      toBytes(
        JSON.stringify(
          {
            ...contract,
            version,
            ...source,
            dnBinarySha256,
          },
          null,
          2,
        ) + "\n",
      ),
    );
  }
  put(
    "skills/devnorm/THIRD_PARTY_NOTICES.md",
    toBytes(notices.content),
    "0644",
  );

  // 2. Explicit-only auxiliary skills (with unlinked THIRD_PARTY_NOTICES.md per standalone unit)
  const explicitSkillPaths = new Set<string>();
  for (const aux of explicitCheck.skills) {
    const relSkill = `skills/${aux.name}/SKILL.md`;
    explicitSkillPaths.add(relSkill);
    put(relSkill, toBytes(aux.raw), "0644");
    if (source) {
      put(
        `skills/${aux.name}/agents/openai.yaml`,
        toBytes("policy:\n  allow_implicit_invocation: false\n"),
      );
    }
    put(
      `skills/${aux.name}/THIRD_PARTY_NOTICES.md`,
      toBytes(notices.content),
      "0644",
    );
  }

  // 3. Deterministic host hooks & plugin manifests
  put(
    "hooks/claude-settings.json",
    readFileSync(path.join(rootDir, "kit/hooks/claude-settings.json")),
    "0644",
  );
  if (
    !source ||
    (buildKind === "release" && compareSemver(version, "1.4.1") <= 0)
  ) {
    put(
      "hooks/cursor-hooks.json",
      readFileSync(path.join(rootDir, "kit/hooks/cursor-hooks.json")),
    );
  }
  if (source) {
    const cursor = {
      version: 1,
      hooks: { stop: [{ command: "dn hook stop" }] },
    };
    put(
      "hooks/cursor/hooks.json",
      toBytes(JSON.stringify(cursor, null, 2) + "\n"),
    );
  }
  const pluginManifest =
    JSON.stringify(
      {
        name: "devnorm",
        version,
        description:
          "Lean 4 verified workflow standard, micro-cards, and `dn` deterministic Harness.",
        skills: "./skills",
        license: "MIT",
      },
      null,
      2,
    ) + "\n";
  put(".claude-plugin/plugin.json", toBytes(pluginManifest), "0644");
  put(".cursor-plugin/plugin.json", toBytes(pluginManifest), "0644");

  // 4. Root OSS metadata, notices, compiled decision table & gates
  put("LICENSE", readFileSync(path.join(rootDir, "LICENSE")), "0644");
  put("SECURITY.md", readFileSync(path.join(rootDir, "SECURITY.md")), "0644");
  put("CHANGELOG.md", readFileSync(path.join(rootDir, "CHANGELOG.md")), "0644");
  put(
    ".gitattributes",
    toBytes("* text=auto eol=lf\nskills/devnorm/bin/dn text eol=lf\n"),
    "0644",
  );
  put("THIRD_PARTY_NOTICES.md", toBytes(notices.content), "0644");
  put(
    "gates.json",
    readFileSync(path.join(rootDir, "spec/generated/gates.json")),
    "0644",
  );
  put(
    "decision.md",
    readFileSync(path.join(rootDir, "spec/generated/decision.md")),
    "0644",
  );

  // 5. Generated Kit root docs & release.json (zero hand-edited Kit docs)
  const readmeTmpl = readFileSync(
    path.join(rootDir, "kit/templates/README.md.tmpl"),
    "utf8",
  );
  const contributingTmpl = readFileSync(
    path.join(rootDir, "kit/templates/CONTRIBUTING.md.tmpl"),
    "utf8",
  );
  const baseTmplVars = {
    version,
    tag: tag ?? "",
    buildKind,
    sourceCommit,
    sourceTree,
    theoremCount: String(ir.verifiedTheorems.length),
    dnSizeKb: String(Math.round(dnBytes.byteLength / 1024)),
  };

  let payloadHash: string;
  let buildHash: string;
  if (projectionFormat === "v1") {
    // Legacy v1.0.0–v1.4.0 projection: hash core payload BEFORE README.md / CONTRIBUTING.md / release.json
    payloadHash = hashFileMap(files).buildHash;
    buildHash = dirty ? `${payloadHash}-dirty` : payloadHash;
    const tmplVars = {
      ...baseTmplVars,
      buildHash,
    };
    put("README.md", toBytes(renderTemplate(readmeTmpl, tmplVars)), "0644");
    put(
      "CONTRIBUTING.md",
      toBytes(renderTemplate(contributingTmpl, tmplVars)),
      "0644",
    );
  } else {
    // v2 projection (v1.4.1+): include CONTRIBUTING.md, README template, and release metadata in buildHash
    put(
      "CONTRIBUTING.md",
      toBytes(renderTemplate(contributingTmpl, baseTmplVars)),
      "0644",
    );
    const coreFilesHash = hashFileMap(files).buildHash;
    payloadHash = sha256Bytes(
      JSON.stringify({
        coreFilesHash,
        readmeTmplSha256: sha256Bytes(readmeTmpl),
        version,
        tag,
        sourceCommit,
        sourceTree,
        specLockHash,
        kernelTreeHash: lock.kernelTreeHash,
        protocolsTreeHash: lock.protocolsTreeHash,
        dnBinarySha256,
      }),
    );
    buildHash = dirty ? `${payloadHash}-dirty` : payloadHash;
    const tmplVars = {
      ...baseTmplVars,
      buildHash,
    };
    put("README.md", toBytes(renderTemplate(readmeTmpl, tmplVars)), "0644");
  }

  const releaseMeta =
    projectionFormat === "v1"
      ? {
          schemaVersion: 2,
          version,
          tag,
          dirty,
          sourceCommit,
          sourceTree,
          buildHash,
          specLockHash,
          kernelTreeHash: lock.kernelTreeHash,
          protocolsTreeHash: lock.protocolsTreeHash,
          verifiedTheorems: ir.verifiedTheorems.length,
          rules: ir.rules.map((r) => ({ id: r.id, version: r.version })),
          dnBinarySha256,
        }
      : {
          schemaVersion: 2,
          projectionVersion: 2,
          ...(source && { buildKind }),
          version,
          tag,
          dirty,
          sourceCommit,
          sourceTree,
          buildHash,
          specLockHash,
          kernelTreeHash: lock.kernelTreeHash,
          protocolsTreeHash: lock.protocolsTreeHash,
          verifiedTheorems: ir.verifiedTheorems.length,
          rules: ir.rules.map((r) => ({ id: r.id, version: r.version })),
          dnBinarySha256,
        };
  put(
    "release.json",
    toBytes(JSON.stringify(releaseMeta, null, 2) + "\n"),
    "0644",
  );

  // In-memory structural assertions (replacing slow post-write disk re-scan)
  for (const [rel] of files) {
    if (
      rel.includes("references/upstream/") ||
      rel.endsWith("provenance.json")
    ) {
      throw new Error(`Forbidden bloat artifact emitted into kit: ${rel}`);
    }
  }

  const { manifest } = hashFileMap(files);
  let totalBytes = 0;
  let agentReachableFiles = 0;
  let agentReachableTokens = 0;
  for (const [rel, f] of files) {
    totalBytes += f.bytes.byteLength;
    if (
      rel === "skills/devnorm/SKILL.md" ||
      (rel.startsWith("skills/devnorm/cards/") && rel.endsWith(".md")) ||
      explicitSkillPaths.has(rel)
    ) {
      agentReachableFiles++;
      agentReachableTokens += estimateTokens(new TextDecoder().decode(f.bytes));
    }
  }

  const maxCardTokens = Math.max(...cards.map((c) => c.estimatedTokens), 0);
  if (opts.outDir) {
    writeFilesAtomicallyToOutDir(rootDir, opts.outDir, files);
  }

  const elapsedMs = Math.round(performance.now() - t0);
  return {
    version,
    tag,
    sourceCommit,
    sourceTree,
    dirty,
    buildHash,
    specLockHash,
    elapsedMs,
    files,
    manifest,
    stats: {
      totalFiles: files.size,
      totalBytes,
      agentReachableFiles,
      agentReachableTokens,
      routerTokens,
      cardCount: cards.length,
      maxCardTokens,
      tokenDelta: {
        router: routerTokens - referenceTokens.router,
        card: maxCardTokens - referenceTokens.card,
        explicit:
          Math.max(...explicitCheck.skills.map((s) => s.estimatedTokens), 0) -
          referenceTokens.explicit,
        reachable: agentReachableTokens - referenceTokens.reachable,
      },
      explicitSkillCount: explicitCheck.skills.length,
    },
  };
}
