import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  loadAndValidateExplicitSkills,
  loadAndValidateKitCards,
} from "../kit/cards.ts";
import { sha256Bytes, sha256File } from "../shared/hash.ts";
import {
  PINNED_TLA2TOOLS_SHA256,
  SpecIrSchema,
  SpecLockSchema,
} from "./schema.ts";
import {
  computeKernelTreeHash,
  computeProtocolsTreeHash,
  ruleMarkerEnd,
  ruleMarkerStart,
} from "./sync.ts";

export interface StandardCheckResult {
  ok: boolean;
  elapsedMs: number;
  errors: string[];
  checkedFiles: number;
  checkedRules: number;
  checkedCards: number;
  checkedExplicitSkills: number;
}

function collectMarkdownFiles(dir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectMarkdownFiles(abs));
    else if (entry.isFile() && entry.name.endsWith(".md")) results.push(abs);
  }
  return results.sort();
}

function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~()（）【】[\].,，。：:、；;！？!?/\\]/g, "")
    .replace(/\s+/g, "-");
}

function extractAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^#{1,6}\s+(.+)$/);
    if (!m) continue;
    const base = slugifyHeading(m[1]!);
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

/**
 * Bun-only, sub-300ms standard integrity checker (satisfies C-SSOT, C-Rule-Sync, C-Safe-Transition):
 * 1. Verifies `spec.lock.json` against `spec/DevNormSpec/*.lean`, `spec/protocols/*`, and all generated outputs.
 * 2. Verifies all 8 Lean-derived `<!-- devnorm:rule:<id> -->` blocks in `standard/*.md` match `spec.json` verbatim.
 * 3. Validates all 12 Agent micro-cards + router token budgets, rule bindings, and zero forbidden links.
 * 4. Preserves all structural invariants of `standard/` (README + 5 chapters, 12 principles, 11 UI checks w/ WCAG literals,
 *    `verification/参考来源.json`, markdown links/anchors/fences/LF hygiene).
 */
export function checkStandard(rootDir: string): StandardCheckResult {
  const t0 = performance.now();
  const errors: string[] = [];

  // 1. Verify spec.lock.json + spec.json integrity (C-SSOT)
  const lockPath = path.join(rootDir, "spec.lock.json");
  const irPath = path.join(rootDir, "spec", "generated", "spec.json");
  if (!existsSync(lockPath)) {
    return {
      ok: false,
      elapsedMs: Math.round(performance.now() - t0),
      errors: ["Missing spec.lock.json; run `bun run spec:build`."],
      checkedFiles: 0,
      checkedRules: 0,
      checkedCards: 0,
      checkedExplicitSkills: 0,
    };
  }
  if (!existsSync(irPath)) {
    return {
      ok: false,
      elapsedMs: Math.round(performance.now() - t0),
      errors: ["Missing spec/generated/spec.json; run `bun run spec:build`."],
      checkedFiles: 0,
      checkedRules: 0,
      checkedCards: 0,
      checkedExplicitSkills: 0,
    };
  }

  const lock = SpecLockSchema.parse(JSON.parse(readFileSync(lockPath, "utf8")));
  const ir = SpecIrSchema.parse(JSON.parse(readFileSync(irPath, "utf8")));

  if (lock.tla2toolsSha256 !== PINNED_TLA2TOOLS_SHA256) {
    errors.push(`spec.lock.json tla2toolsSha256 mismatch`);
  }
  const actualKernelHash = computeKernelTreeHash(rootDir);
  if (actualKernelHash !== lock.kernelTreeHash) {
    errors.push(
      `Lean kernel drifted (${actualKernelHash} != lock ${lock.kernelTreeHash}); run \`bun run spec:build\``,
    );
  }
  const actualProtoHash = computeProtocolsTreeHash(rootDir);
  if (actualProtoHash !== lock.protocolsTreeHash) {
    errors.push(
      `TLA+ protocols drifted (${actualProtoHash} != lock ${lock.protocolsTreeHash}); run \`bun run spec:build\``,
    );
  }
  for (const [rel, expectedSha] of Object.entries(lock.outputs)) {
    const abs = path.join(rootDir, rel);
    if (!existsSync(abs)) {
      errors.push(`Missing locked spec output: ${rel}`);
    } else if (sha256File(abs) !== expectedSha) {
      errors.push(`Spec output drifted: ${rel} (run \`bun run spec:build\`)`);
    }
  }
  // Verify zero sorryAx in exported axioms record
  for (const thm of ir.verifiedTheorems) {
    if (
      thm.axioms.includes("sorryAx") ||
      thm.axioms.includes("Lean.ofReduceBool")
    ) {
      errors.push(
        `Disallowed axiom in exported theorem ${thm.name}: ${thm.axioms.join(", ")}`,
      );
    }
  }

  // 2. Verify all 8 generated rule blocks in standard/*.md match spec.json & spec.lock.json
  for (const rule of ir.rules) {
    const abs = path.join(rootDir, rule.sectionPath);
    if (!existsSync(abs)) {
      errors.push(`Rule ${rule.id} section missing: ${rule.sectionPath}`);
      continue;
    }
    const content = readFileSync(abs, "utf8");
    const sTag = ruleMarkerStart(rule.id);
    const eTag = ruleMarkerEnd(rule.id);
    const sIdx = content.indexOf(sTag);
    const eIdx = content.indexOf(eTag);
    if (sIdx === -1 || eIdx === -1 || eIdx <= sIdx) {
      errors.push(
        `Missing generated rule block markers for ${rule.id} in ${rule.sectionPath}`,
      );
      continue;
    }
    const body = content.slice(sIdx + sTag.length, eIdx).trim();
    if (body !== rule.zh.trim()) {
      errors.push(
        `Generated rule block drifted for ${rule.id} in ${rule.sectionPath}; edit spec/DevNormSpec/Rules.lean and run \`bun run spec:build\``,
      );
    }
    if (lock.ruleBlockHashes[rule.id] !== sha256Bytes(body)) {
      errors.push(`spec.lock.json ruleBlockHashes mismatch for ${rule.id}`);
    }
  }

  // 3. Validate Kit micro-cards, router & explicit auxiliary skills (C-Rule-Sync)
  const kitCheck = loadAndValidateKitCards(rootDir, ir);
  errors.push(...kitCheck.errors);
  const explicitCheck = loadAndValidateExplicitSkills(rootDir);
  errors.push(...explicitCheck.errors);

  // 4. Structural invariants on `standard/` (README + 5 concise chapters, 12 principles, 11 UI checks w/ WCAG literals)
  const requiredChapters = [
    "standard/README.md",
    "standard/1-工程原则.md",
    "standard/2-任务与协作流程.md",
    "standard/3-质量与标准演进.md",
    "standard/4-交互与界面.md",
    "standard/5-Git与发布协作.md",
  ];
  for (const ch of requiredChapters) {
    if (!existsSync(path.join(rootDir, ch)))
      errors.push(`Missing core standard chapter: ${ch}`);
  }

  const ch1Path = path.join(rootDir, "standard/1-工程原则.md");
  if (existsSync(ch1Path)) {
    const ch1 = readFileSync(ch1Path, "utf8");
    for (const sub of ["1.1", "1.2", "1.3", "1.4", "1.5"]) {
      if (!ch1.includes(`## ${sub}`))
        errors.push(`Missing section ${sub} in standard/1-工程原则.md`);
    }
    for (const sub of [
      "1.1.1",
      "1.1.2",
      "1.2.1",
      "1.2.2",
      "1.2.3",
      "1.2.4",
      "1.2.5",
      "1.3.1",
      "1.3.2",
      "1.3.3",
      "1.4.1",
      "1.4.2",
    ]) {
      if (!ch1.includes(`### ${sub}`))
        errors.push(`Missing core principle ${sub} in standard/1-工程原则.md`);
    }
  }

  const ch2Path = path.join(rootDir, "standard/2-任务与协作流程.md");
  if (existsSync(ch2Path)) {
    const ch2 = readFileSync(ch2Path, "utf8");
    for (const sub of ["2.1", "2.2", "2.3", "2.4", "2.5", "2.6", "2.7"]) {
      if (!ch2.includes(`## ${sub}`))
        errors.push(`Missing section ${sub} in standard/2-任务与协作流程.md`);
    }
  }

  const ch3Path = path.join(rootDir, "standard/3-质量与标准演进.md");
  if (existsSync(ch3Path)) {
    const ch3 = readFileSync(ch3Path, "utf8");
    for (const sub of ["3.1", "3.2", "3.3", "3.4"]) {
      if (!ch3.includes(`## ${sub}`))
        errors.push(`Missing section ${sub} in standard/3-质量与标准演进.md`);
    }
  }

  const uiPath = path.join(rootDir, "standard/4-交互与界面.md");
  if (existsSync(uiPath)) {
    const uiText = readFileSync(uiPath, "utf8");
    for (const sub of ["4.1", "4.2"]) {
      if (!uiText.includes(`## ${sub}`))
        errors.push(`Missing section ${sub} in standard/4-交互与界面.md`);
    }
    for (const num of [
      "4.2.1",
      "4.2.2",
      "4.2.3",
      "4.2.4",
      "4.2.5",
      "4.2.6",
      "4.2.7",
      "4.2.8",
      "4.2.9",
      "4.2.10",
      "4.2.11",
    ]) {
      if (!uiText.includes(num))
        errors.push(
          `Missing UI checklist item ${num} in standard/4-交互与界面.md`,
        );
    }
    for (const lit of ["4.5:1", "3:1", "24×24", "WCAG"]) {
      if (!uiText.includes(lit))
        errors.push(
          `Missing WCAG literal \`${lit}\` in standard/4-交互与界面.md`,
        );
    }
  }

  const ch5Path = path.join(rootDir, "standard/5-Git与发布协作.md");
  if (existsSync(ch5Path)) {
    const ch5 = readFileSync(ch5Path, "utf8");
    for (const sub of ["5.1", "5.2", "5.3", "5.4"]) {
      if (!ch5.includes(`## ${sub}`))
        errors.push(`Missing section ${sub} in standard/5-Git与发布协作.md`);
    }
  }

  if (!existsSync(path.join(rootDir, "verification/参考来源.json"))) {
    errors.push("Missing verification/参考来源.json");
  }

  // 5. Markdown hygiene & relative link/anchor check across standard/, templates/, docs/, root docs
  const mdFiles = [
    ...collectMarkdownFiles(path.join(rootDir, "standard")),
    ...collectMarkdownFiles(path.join(rootDir, "templates")),
    ...collectMarkdownFiles(path.join(rootDir, "docs")),
    ...[
      "README.md",
      "README.zh-CN.md",
      "AGENTS.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "CHANGELOG.md",
      "THIRD_PARTY_NOTICES.md",
    ]
      .map((f) => path.join(rootDir, f))
      .filter((f) => existsSync(f)),
  ];

  const anchorCache = new Map<string, Set<string>>();
  const getAnchors = (filePath: string): Set<string> => {
    let set = anchorCache.get(filePath);
    if (!set) {
      set = extractAnchors(readFileSync(filePath, "utf8"));
      anchorCache.set(filePath, set);
    }
    return set;
  };

  for (const file of mdFiles) {
    const text = readFileSync(file, "utf8");
    const rel = path.relative(rootDir, file);
    if (text.includes("\r\n")) {
      errors.push(`CRLF line ending found in ${rel}`);
    }
    let inFence = false;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      // Strip inline code spans before scanning links
      const stripped = line.replace(/`[^`]*`/g, "");
      const linkRe = /\[[^\]]+\]\(([^)]+)\)/g;
      let m: RegExpExecArray | null;
      while ((m = linkRe.exec(stripped)) !== null) {
        const target = m[1]!.trim();
        if (
          target.startsWith("http://") ||
          target.startsWith("https://") ||
          target.startsWith("mailto:") ||
          target.startsWith("file://")
        ) {
          continue;
        }
        const [rawPath, rawAnchor] = target.split("#");
        const resolved = rawPath
          ? path.resolve(path.dirname(file), decodeURIComponent(rawPath))
          : file;
        if (!existsSync(resolved)) {
          errors.push(`Broken link in ${rel}:${i + 1} -> ${target}`);
          continue;
        }
        if (rawAnchor && resolved.endsWith(".md")) {
          const anchors = getAnchors(resolved);
          const wanted = slugifyHeading(decodeURIComponent(rawAnchor));
          if (!anchors.has(wanted)) {
            errors.push(`Broken anchor in ${rel}:${i + 1} -> ${target}`);
          }
        }
      }
    }
    if (inFence) {
      errors.push(`Unclosed fenced code block in ${rel}`);
    }
  }

  return {
    ok: errors.length === 0,
    elapsedMs: Math.round(performance.now() - t0),
    errors,
    checkedFiles: mdFiles.length,
    checkedRules: ir.rules.length,
    checkedCards: kitCheck.cards.length,
    checkedExplicitSkills: explicitCheck.skills.length,
  };
}
