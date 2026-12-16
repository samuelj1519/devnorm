import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { git } from "../shared/git.ts";
import type { SpecIr } from "../spec/schema.ts";

// Historical estimates for comparison only. They do not measure model usage.
export const referenceTokens = {
  router: 200,
  card: 250,
  explicit: 250,
  reachable: 4000,
};

const requiredGuidance: Record<string, string[]> = {
  router: [
    "capabilities --json --expect",
    "dn handoff --task",
    "dn route --task",
    "--direct",
    "--task-id",
    "currentCards",
    "Stop",
    "incident.md",
    "dn report check --file",
  ],
  design: ["independent expectation", "--plan-set", "taskRoutePersisted=true"],
  "prior-review": ["non-author", "dn review prior", "--verdict PASS"],
  implement: ["dn guard tests", "dn candidate pin"],
  review: ["dn review open", "dn review sign", "dn review handoff"],
  verify: ["direct result", "not_run"],
  close: ["dn gate integrate", "dn review reconcile", "--require-pass"],
  incident: ["original ID", "Never redispatch"],
  metrics: ["dn budget reserve", "reserved=true"],
};

export interface ExplicitSkillMeta {
  name: string;
  file: string;
  description: string;
  raw: string;
  estimatedTokens: number;
}

export interface CardMeta {
  id: string;
  file: string;
  rules: string[];
  sources: string[];
  body: string;
  raw: string;
  estimatedTokens: number;
}

/**
 * Transparent offline token estimator matching the audit baseline formula:
 * CJK chars / 1.5 + non-CJK chars / 4.0.
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let rest = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    const isCjk =
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef);
    if (isCjk) cjk++;
    else rest++;
  }
  return Math.ceil(cjk / 1.5 + rest / 4.0);
}

function parseFrontmatter(raw: string): {
  meta: Record<string, string>;
  body: string;
} {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { meta, body: m[2]! };
}

function parseInlineList(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  return trimmed
    .slice(1, -1)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const FORBIDDEN_SKILL_LINK_PATTERNS = [
  /provenance\.json/i,
  /THIRD_PARTY_NOTICES/i,
  /references\/upstream\//i,
];

export function loadAndValidateKitCards(
  rootDir: string,
  ir: SpecIr,
): {
  routerRaw: string;
  routerTokens: number;
  cards: CardMeta[];
  errors: string[];
} {
  const errors: string[] = [];
  const ruleIds = new Set(ir.rules.map((r) => r.id));

  const routerPath = path.join(rootDir, "kit", "router", "SKILL.md");
  if (!existsSync(routerPath)) {
    return {
      routerRaw: "",
      routerTokens: 0,
      cards: [],
      errors: ["Missing kit/router/SKILL.md"],
    };
  }
  const routerRaw = readFileSync(routerPath, "utf8");
  const routerTokens = estimateTokens(routerRaw);
  for (const re of FORBIDDEN_SKILL_LINK_PATTERNS) {
    if (re.test(routerRaw)) {
      errors.push(
        `kit/router/SKILL.md contains forbidden reachable link matching ${re}`,
      );
    }
  }

  const cardsDir = path.join(rootDir, "kit", "cards");
  const cardFiles = existsSync(cardsDir)
    ? readdirSync(cardsDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
    : [];
  const cards: CardMeta[] = [];

  for (const file of cardFiles) {
    const abs = path.join(cardsDir, file);
    const raw = readFileSync(abs, "utf8");
    const { meta, body: content } = parseFrontmatter(raw);
    const body = content.trimStart();
    const id = meta.id ?? path.basename(file, ".md");
    if (file !== id + ".md")
      errors.push(`kit/cards/${file} must match id ${id}`);
    const rules = parseInlineList(meta.rules);
    const sources = parseInlineList(meta.sources);
    const tokens = estimateTokens(body);

    if (
      !body
        .replace(/<!--[^]*?-->/g, "")
        .split("\n")
        .some((line) => /^(?!#).*\p{L}/u.test(line.trim()))
    ) {
      errors.push(`kit/cards/${file} missing actionable body`);
    }
    if (rules.length === 0) {
      errors.push(
        `kit/cards/${file} must declare at least one Lean rule in frontmatter \`rules:\``,
      );
    }
    for (const rid of rules) {
      if (!ruleIds.has(rid)) {
        errors.push(
          `kit/cards/${file} references unknown Lean rule \`${rid}\``,
        );
      }
    }
    if (sources.length === 0) {
      errors.push(
        `kit/cards/${file} must declare authoritative \`sources:\` paths`,
      );
    }
    for (const src of sources) {
      if (!existsSync(path.join(rootDir, src))) {
        errors.push(`kit/cards/${file} references missing source \`${src}\``);
      }
    }
    for (const re of FORBIDDEN_SKILL_LINK_PATTERNS) {
      if (re.test(raw)) {
        errors.push(
          `kit/cards/${file} contains forbidden reachable reference matching ${re}`,
        );
      }
    }
    cards.push({
      id,
      file,
      rules,
      sources,
      body,
      raw,
      estimatedTokens: tokens,
    });
  }

  // Ensure every card referenced by Lean `allRules` exists
  const cardIds = new Set(cards.map((c) => c.id));
  for (const r of ir.rules) {
    for (const cid of r.cards) {
      if (!cardIds.has(cid)) {
        errors.push(
          `Lean rule \`${r.id}\` references missing micro-card \`${cid}\``,
        );
      }
    }
  }

  // Historical archives use the instructions of their own rule revision.
  if (ir.rules.some((r) => r.id === "prior-design-review" && r.version >= 6)) {
    const combined = ir.rules.some(
      (r) => r.id === "test-protection" && r.version >= 5,
    );
    for (const [id, markers] of Object.entries(requiredGuidance)) {
      const text = (
        id === "router"
          ? parseFrontmatter(routerRaw).body
          : (cards.find((c) => c.id === id)?.body ?? "")
      ).replace(/<!--[^]*?-->/g, "");
      const required =
        combined && id === "router"
          ? [
              ...markers,
              "dn gate commit",
              "ok=true",
              "guard.verdict=pass",
              "checkStatus=passed",
            ]
          : markers;
      for (const marker of required)
        if (!text.includes(marker))
          errors.push(`Missing guidance in ${id}: ${marker}`);
    }
  }
  return { routerRaw, routerTokens, cards, errors };
}

const EXPLICIT_SKILL_NAME_RE = /^[a-z0-9-]+$/;

/**
 * Discover and validate all explicit-only auxiliary skills under `kit/explicit/<name>/SKILL.md`.
 * Enforces `disable-model-invocation: true`, LF-only hygiene, and zero forbidden links.
 */
export function loadAndValidateExplicitSkills(rootDir: string): {
  skills: ExplicitSkillMeta[];
  errors: string[];
} {
  const errors: string[] = [];
  const skills: ExplicitSkillMeta[] = [];
  const explicitDir = path.join(rootDir, "kit", "explicit");
  if (!existsSync(explicitDir)) {
    return {
      skills,
      errors: ["Missing kit/explicit directory (expected >= 1 explicit skill)"],
    };
  }

  const entries = readdirSync(explicitDir, { withFileTypes: true }).sort(
    (a, b) => a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      errors.push(
        `Unexpected non-directory entry in kit/explicit: ${entry.name}`,
      );
      continue;
    }
    const dirName = entry.name;
    if (!EXPLICIT_SKILL_NAME_RE.test(dirName) || dirName === "devnorm") {
      errors.push(`Invalid explicit skill directory name: ${dirName}`);
      continue;
    }
    const relFile = `kit/explicit/${dirName}/SKILL.md`;
    const skillPath = path.join(explicitDir, dirName, "SKILL.md");
    if (!existsSync(skillPath)) {
      errors.push(`Missing explicit skill entrypoint: ${relFile}`);
      continue;
    }
    const raw = readFileSync(skillPath, "utf8");
    if (raw.includes("\r\n")) {
      errors.push(`CRLF line ending found in ${relFile}`);
    }
    const { meta, body } = parseFrontmatter(raw);
    if (!body.replace(/<!--[^]*?-->/g, "").trim())
      errors.push(`${relFile} missing body`);
    if (meta.name !== dirName) {
      errors.push(
        `${relFile} frontmatter \`name\` (${meta.name ?? "missing"}) must match directory \`${dirName}\``,
      );
    }
    const description = (meta.description ?? "").trim();
    if (!description) {
      errors.push(`${relFile} must declare a non-empty \`description:\``);
    }
    if (meta["disable-model-invocation"] !== "true") {
      errors.push(`${relFile} must declare \`disable-model-invocation: true\``);
    }
    const tokens = estimateTokens(raw);
    for (const re of FORBIDDEN_SKILL_LINK_PATTERNS) {
      if (re.test(raw)) {
        errors.push(
          `${relFile} contains forbidden reachable reference matching ${re}`,
        );
      }
    }
    skills.push({
      name: dirName,
      file: relFile,
      description,
      raw,
      estimatedTokens: tokens,
    });
  }

  if (skills.length === 0) {
    errors.push("kit/explicit must contain at least one explicit skill");
  }

  return { skills, errors };
}

/**
 * Git-based card freshness check (C-Rule-Sync):
 * Flags any micro-card whose latest git commit timestamp is strictly older than the latest
 * commit touching any of its declared authoritative `sources:` (unless the card is uncommitted/newer in worktree).
 */
export function checkCardFreshness(
  rootDir: string,
  cards: CardMeta[],
): {
  ok: boolean;
  stale: Array<{
    card: string;
    source: string;
    cardTs: number;
    sourceTs: number;
  }>;
} {
  const stale: Array<{
    card: string;
    source: string;
    cardTs: number;
    sourceTs: number;
  }> = [];
  const lastCommitTs = (relPath: string): number | null => {
    const r = git(["log", "-1", "--format=%ct", "--", relPath], {
      cwd: rootDir,
    });
    if (r.code !== 0) return null;
    const raw = r.stdout.trim();
    if (!raw) return null;
    const ts = Number(raw);
    return Number.isFinite(ts) ? ts : null;
  };
  const isDirtyInWorktree = (relPath: string): boolean => {
    const r = git(["status", "--porcelain", "--", relPath], { cwd: rootDir });
    return r.code === 0 && r.stdout.trim() !== "";
  };

  for (const card of cards) {
    const cardRel = `kit/cards/${card.file}`;
    if (isDirtyInWorktree(cardRel)) continue;
    const cardTs = lastCommitTs(cardRel);
    if (cardTs === null) continue;
    for (const src of card.sources) {
      const srcTs = lastCommitTs(src);
      if (srcTs !== null && srcTs > cardTs) {
        stale.push({ card: cardRel, source: src, cardTs, sourceTs: srcTs });
      }
    }
  }
  return { ok: stale.length === 0, stale };
}
