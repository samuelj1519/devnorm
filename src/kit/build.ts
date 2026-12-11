import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  getHeadCommit,
  getHeadTree,
  isCleanWorkingTree,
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
  tag: string;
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
    explicitSkillCount: number;
  };
}

const enc = new TextEncoder();

function toBytes(text: string): Uint8Array {
  return enc.encode(text);
}

/**
 * Compile `src/dn/cli.ts` in-memory to a zero-dependency executable Bun/JS bundle
 * shipped at `skills/devnorm/bin/dn` (0 prompt tokens).
 */
export async function bundleDnCli(rootDir: string): Promise<Uint8Array> {
  const entry = path.join(rootDir, "src", "dn", "cli.ts");
  const result = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    minify: true,
    sourcemap: "none",
    external: [],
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
  } = {},
): Promise<KitBuildResult> {
  const t0 = performance.now();
  const pkg = JSON.parse(
    readFileSync(path.join(rootDir, "package.json"), "utf8"),
  ) as {
    version: string;
  };
  const version = opts.version ?? pkg.version;
  const tag = `v${version}`;

  const dirty =
    opts.dirty !== undefined ? opts.dirty : !isCleanWorkingTree(rootDir);
  const sourceCommit = opts.sourceCommit ?? getHeadCommit(rootDir);
  const sourceTree = opts.sourceTree ?? getHeadTree(rootDir);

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

  const dnBytes = opts.prebundledDn ?? (await bundleDnCli(rootDir));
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

  // 1. Main skill `skills/devnorm/` (ultra-lean router + 12 cards + `bin/dn` + unlinked notices)
  put("skills/devnorm/SKILL.md", toBytes(routerRaw), "0644");
  for (const card of cards) {
    // Strip build-time source metadata from shipped card body? Keep minimal compact card body only!
    put(
      `skills/devnorm/cards/${card.file}`,
      toBytes(card.body.trimStart()),
      "0644",
    );
  }
  put("skills/devnorm/bin/dn", dnBytes, "0755");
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
  put(
    "hooks/cursor-hooks.json",
    readFileSync(path.join(rootDir, "kit/hooks/cursor-hooks.json")),
    "0644",
  );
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

  // Compute preliminary content hash over core payload (before embedding buildHash into README/release.json)
  const payloadHash = hashFileMap(files).buildHash;
  const buildHash = dirty ? `${payloadHash}-dirty` : payloadHash;

  // 5. Generated Kit root docs & release.json (zero hand-edited Kit docs)
  const tmplVars = {
    version,
    tag,
    sourceCommit,
    sourceTree,
    buildHash,
    theoremCount: String(ir.verifiedTheorems.length),
  };
  const readmeTmpl = readFileSync(
    path.join(rootDir, "kit/templates/README.md.tmpl"),
    "utf8",
  );
  const contributingTmpl = readFileSync(
    path.join(rootDir, "kit/templates/CONTRIBUTING.md.tmpl"),
    "utf8",
  );
  put("README.md", toBytes(renderTemplate(readmeTmpl, tmplVars)), "0644");
  put(
    "CONTRIBUTING.md",
    toBytes(renderTemplate(contributingTmpl, tmplVars)),
    "0644",
  );

  const releaseMeta = {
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
    dnBinarySha256: sha256Bytes(dnBytes),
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

  if (opts.outDir) {
    const outAbs = path.resolve(opts.outDir);
    rmSync(outAbs, { recursive: true, force: true });
    mkdirSync(outAbs, { recursive: true });
    for (const [rel, f] of files) {
      const dest = path.join(outAbs, rel);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, f.bytes);
      chmodSync(dest, f.mode === "0755" ? 0o755 : 0o644);
    }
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
      maxCardTokens: Math.max(...cards.map((c) => c.estimatedTokens), 0),
      explicitSkillCount: explicitCheck.skills.length,
    },
  };
}
