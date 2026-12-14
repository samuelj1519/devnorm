import specIr from "../../spec/generated/spec.json";
import { diffScope } from "../shared/git.ts";
import type { summarizeRepairs } from "./repair.ts";
import {
  loadProjectConfig,
  type RoleConfig,
  type RoleReasoning,
  type RoleTier,
} from "./gates.ts";

export interface RouteInput {
  task: string;
  cwd: string;
  known?: boolean | undefined;
  reversible?: boolean | undefined;
  bounded?: boolean | undefined;
  contractChange?: boolean | undefined;
  coreProduct?: boolean | undefined;
  guaranteeChange?: boolean | undefined;
  diffBase?: string | undefined;
  areas?: string[] | undefined;
  language?: string | undefined;
  production?: boolean | undefined;
}

export interface StrictRouteInput extends RouteInput {
  direct?: boolean | undefined;
  regression?: boolean | undefined;
  failedAttempts?: number | undefined;
  repair?: ReturnType<typeof summarizeRepairs>;
}

export type StrictRouteResult =
  | RouteVerdict
  | {
      ok: false;
      error: "incomplete-route-facts" | "invalid-diff-base";
      missingFacts?: string[] | undefined;
      signals?: string[] | undefined;
      detail?: string | undefined;
      hint?: string | undefined;
    };

export interface RecommendedRole {
  tier: RoleTier;
  reasoning: RoleReasoning;
  model?: string | undefined;
  independent?: true | undefined;
  source: "default" | "config";
}

export interface RouteVerdict {
  ok: true;
  class: "direct" | "formal";
  prior_review: boolean;
  cards: string[];
  signals: string[];
  recommended_roles: {
    design?: RecommendedRole | undefined;
    implement: RecommendedRole;
    review?: RecommendedRole | undefined;
    research: RecommendedRole;
  };
}

const specialists = new Set([
  "tdd",
  "debug",
  "ui",
  "incident",
  "metrics",
  "writing-zh",
]);
const cardIds = new Set([
  ...specialists,
  "prior-review",
  "design",
  "implement",
  "review",
  "verify",
  "close",
]);

export function specialistCards(cards: string[]) {
  return cards.filter((id) => specialists.has(id));
}

export function registeredCards(fingerprint?: string | null) {
  const match = /^[0-9a-f]{24}\|1\|([a-z,-]*)$/.exec(fingerprint ?? "");
  if (!match) return null;
  const ids = match[1] ? match[1].split(",") : [];
  return ids.every((id) => cardIds.has(id)) && new Set(ids).size === ids.length
    ? ids
    : null;
}

const SENSITIVE_PATH_PATTERNS: Array<{
  re: RegExp;
  signal: string;
  flag: "coreProduct" | "guaranteeChange" | "contractChange";
}> = [
  { re: /^spec\//, signal: "touches-formal-spec", flag: "guaranteeChange" },
  { re: /^standard\//, signal: "touches-standard", flag: "guaranteeChange" },
  {
    re: /(^|\/)(auth|permission|security|guard|policy|migration|schema)/i,
    signal: "touches-boundary-or-migration",
    flag: "guaranteeChange",
  },
  {
    re: /^(package\.json|bun\.lock|\.github\/)/,
    signal: "touches-deps-or-ci",
    flag: "contractChange",
  },
];

const UI_KEYWORDS =
  /\b(ui|ux|layout|css|html|frontend|button|modal|a11y|wcag|screen)\b|界面|交互|排版|无障碍|按钮|焦点|对比度/i;
const DEBUG_KEYWORDS =
  /\b(bug|fix|crash|error|fail|debug|broken)\b|(?<!non-)\bregression\b|故障|报错|缺陷|修复|失败/i;
const INCIDENT_KEYWORDS =
  /\b(incident|outage|rollback|recovery|retry|lost\s*ack|unknown)\b|事故|回滚|恢复|重试|(?:没(?:有)?收到|未收到|丢失)回执|回执(?:丢失|未知)/i;
const METRIC_KEYWORDS =
  /\b(coverage|metric|dispatch|budget|quota|benchmark|perf)\b|覆盖率|指标|预算|派工|性能/i;
const TDD_KEYWORDS =
  /\b(tdd|unit\s*tests?|parser|calculator|rule\s*engine|state\s*machine)\b|测试驱动|规则计算|解析|单元测试|状态机/i;
const ZH_DOC_KEYWORDS = /\b(chinese|zh)\b|中文|汉语|简体|繁体/i;
const EXPLICIT_ENGLISH = /\b(english|en)\b|英文|英语/i;
const READ_ONLY_LIMIT =
  /^(?:请\s*)?只(?:读|解释|查看|阅读)|^(?:please\s+)?(?:only\s+(?:explain|read|inspect)|read[- ]only)\b/i;
const READ_ONLY_PROPERTY =
  /^(?:只读\s*(?:字段|属性|列|副本)|read[- ]only\s+(?:fields?|properties|property|columns?|replicas?)\b)/i;

export function isReadOnlyTask(summary: string | null) {
  // Only an explicit restriction can override the main request from another clause.
  return (summary ?? "")
    .trim()
    .split(/[。！？；，：:,.!?;\n]/)
    .some((part, index) => {
      const clause = part.trim();
      if (READ_ONLY_PROPERTY.test(clause)) return false;
      return (
        READ_ONLY_LIMIT.test(clause) ||
        (index === 0 &&
          /^(?:please\s+)?(?:explain|read|inspect)\b/i.test(clause))
      );
    });
}

function buildVerdict(opts: {
  cwd: string;
  input: StrictRouteInput;
  route: "direct" | "formal";
  needsPriorReview: boolean;
  signals: string[];
}): RouteVerdict {
  const { task, areas, language, production } = opts.input;
  const formal = opts.route === "formal";
  const wants = (id: string, re: RegExp) =>
    areas?.includes(id) || re.test(task);
  const readOnly = isReadOnlyTask(task);
  const debug =
    opts.input.regression ||
    (opts.input.failedAttempts ?? 0) >= 2 ||
    !!opts.input.repair?.active.length ||
    !!opts.input.repair?.escalations ||
    wants("debug", DEBUG_KEYWORDS);
  const cards: string[] = [];
  if (opts.needsPriorReview) cards.push("prior-review");
  if (formal) cards.push("design");
  if (!readOnly && (formal || !debug)) cards.push("implement");
  if (areas?.includes("tdd") || (!readOnly && TDD_KEYWORDS.test(task)))
    cards.push("tdd");
  if (debug) cards.push("debug");
  if (wants("ui", UI_KEYWORDS)) cards.push("ui");
  if (wants("incident", INCIDENT_KEYWORDS)) cards.push("incident");
  if (areas?.includes("metrics") || (formal && METRIC_KEYWORDS.test(task)))
    cards.push("metrics");
  if (
    language
      ? language === "zh"
      : ZH_DOC_KEYWORDS.test(task) ||
        (!EXPLICIT_ENGLISH.test(task) && /文档|文案/.test(task))
  )
    cards.push("writing-zh");
  if (formal) cards.push("review");
  if (formal || production) cards.push("verify");
  if (formal) cards.push("close");

  const TIER_DEFAULT_REASONING: Record<RoleTier, RoleReasoning> = {
    deep: "high",
    balanced: "medium",
    fast: "low",
  };
  const cfgRoles = loadProjectConfig(opts.cwd)?.roles;
  const resolveRole = (
    role: "design" | "implement" | "review" | "research",
    fallbackTier: RoleTier,
    fallbackReasoning: RoleReasoning,
    independent?: true,
  ): RecommendedRole => {
    const custom: RoleConfig | undefined = cfgRoles?.[role];
    const hasCustom = Boolean(
      custom &&
      (custom.tier !== undefined ||
        custom.model !== undefined ||
        custom.reasoning !== undefined),
    );
    const resolvedTier = custom?.tier ?? fallbackTier;
    const resolvedReasoning =
      custom?.reasoning ??
      (custom?.tier !== undefined
        ? TIER_DEFAULT_REASONING[custom.tier]
        : fallbackReasoning);
    const out: RecommendedRole = {
      tier: resolvedTier,
      reasoning: resolvedReasoning,
      source: hasCustom ? "config" : "default",
    };
    if (custom?.model) out.model = custom.model;
    if (independent) out.independent = true;
    return out;
  };

  const recommended_roles: RouteVerdict["recommended_roles"] =
    opts.route === "formal"
      ? {
          design: resolveRole("design", "deep", "high"),
          implement: resolveRole("implement", "balanced", "medium"),
          review: resolveRole("review", "deep", "high", true),
          research: resolveRole("research", "fast", "low"),
        }
      : {
          implement: resolveRole("implement", "balanced", "medium"),
          research: resolveRole("research", "fast", "low"),
        };

  return {
    ok: true,
    class: opts.route,
    prior_review: opts.needsPriorReview,
    cards: [...new Set(cards)],
    signals: opts.signals,
    recommended_roles,
  };
}

/**
 * Fail-closed CLI routing over the Lean 4 64-row truth table:
 * - Never silently defaults omitted facts to optimistic `direct`.
 * - Evaluates all completions of omitted facts; succeeds iff every completion
 *   yields the exact same `(route, needsPriorReview)` verdict (or `--direct` was
 *   explicitly confirmed for the benign baseline).
 * - Fails closed on invalid `--diff-base` and applies Standard 2.2 escalation
 *   signals (`--regression`, `--failed-attempts >= 2`).
 */
export function evaluateRouteStrict(
  input: StrictRouteInput,
): StrictRouteResult {
  const signals: string[] = [];
  let known = input.direct ? (input.known ?? true) : input.known;
  const reversible = input.direct
    ? (input.reversible ?? true)
    : input.reversible;
  let bounded = input.direct ? (input.bounded ?? true) : input.bounded;
  let contractChange = input.direct
    ? (input.contractChange ?? false)
    : input.contractChange;
  let coreProduct = input.direct
    ? (input.coreProduct ?? false)
    : input.coreProduct;
  let guaranteeChange = input.direct
    ? (input.guaranteeChange ?? false)
    : input.guaranteeChange;

  if (input.regression) {
    signals.push("confirmed-regression");
  }
  let failed = input.failedAttempts ?? 0;
  for (const group of input.repair?.active ?? [])
    failed = Math.max(failed, group.failedAttempts);
  if (failed >= 2) {
    known = false;
    signals.push(`repeated-failed-repairs:${failed}`);
  } else if (input.repair?.escalations) {
    known = false;
    signals.push("repair-escalation-retained");
  }

  if (input.diffBase) {
    const diff = diffScope(input.cwd, input.diffBase);
    if (!diff.ok)
      return {
        ok: false,
        error: "invalid-diff-base",
        detail: diff.error || `git diff failed for ${input.diffBase}`,
      };
    if (diff.count > 12) {
      bounded = false;
      signals.push(`large-diff:${diff.count}-files`);
    }
    for (const f of diff.files) {
      for (const p of SENSITIVE_PATH_PATTERNS) {
        if (p.re.test(f)) {
          signals.push(`${p.signal}:${f}`);
          if (p.flag === "coreProduct") coreProduct = true;
          if (p.flag === "guaranteeChange") guaranteeChange = true;
          if (p.flag === "contractChange") contractChange = true;
        }
      }
    }
  }

  const completions = specIr.routeTable.filter(
    (r) =>
      (known === undefined || r.known === known) &&
      (reversible === undefined || r.reversible === reversible) &&
      (bounded === undefined || r.bounded === bounded) &&
      (contractChange === undefined || r.contractChange === contractChange) &&
      (coreProduct === undefined || r.coreProduct === coreProduct) &&
      (guaranteeChange === undefined || r.guaranteeChange === guaranteeChange),
  );
  if (completions.length === 0) {
    throw new Error("Internal error: Lean 4 routeTable missing fact vector");
  }

  const routes = new Set<"direct" | "formal">(
    completions.map((r) =>
      input.regression ? "formal" : (r.route as "direct" | "formal"),
    ),
  );
  const priorReviews = new Set<boolean>(
    completions.map((r) => r.needsPriorReview),
  );

  if (routes.size === 1 && priorReviews.size === 1) {
    return buildVerdict({
      cwd: input.cwd,
      input,
      route: [...routes][0]!,
      needsPriorReview: [...priorReviews][0]!,
      signals,
    });
  }

  const missingFacts: string[] = [];
  if (known === undefined) missingFacts.push("known (--known|--unknown)");
  if (reversible === undefined)
    missingFacts.push("reversible (--reversible|--irreversible)");
  if (routes.size > 1 && bounded === undefined)
    missingFacts.push("bounded (--bounded|--unbounded)");
  if (routes.size > 1 && contractChange === undefined)
    missingFacts.push("contractChange (--contract|--no-contract)");
  if (coreProduct === undefined)
    missingFacts.push("coreProduct (--core-product|--no-core-product)");
  if (guaranteeChange === undefined)
    missingFacts.push("guaranteeChange (--guarantee|--no-guarantee)");

  return {
    ok: false,
    error: "incomplete-route-facts",
    missingFacts,
    signals,
    hint: "Supply the missing fact flags (or pass --direct when all 6 facts are explicitly confirmed safe).",
  };
}

/** Preserve the legacy defaults and its best-effort handling of a missing base. */
export function evaluateRoute(input: RouteInput): RouteVerdict {
  const facts = {
    ...input,
    direct: true,
    regression: false,
    failedAttempts: 0,
  };
  const verdict = evaluateRouteStrict(facts);
  if (verdict.ok) return verdict;
  if (verdict.error === "invalid-diff-base") {
    const fallback = evaluateRouteStrict({ ...facts, diffBase: undefined });
    if (fallback.ok) return fallback;
  }
  throw new Error("Internal error: expected complete route facts");
}
