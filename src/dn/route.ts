import specIr from "../../spec/generated/spec.json";
import { git } from "../shared/git.ts";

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
}

export interface RouteVerdict {
  ok: true;
  class: "direct" | "formal";
  prior_review: boolean;
  cards: string[];
  signals: string[];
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
  /\b(ui|ux|layout|css|html|frontend|button|modal|a11y|wcag|screen)\b|界面|交互|排版|无障碍/i;
const DEBUG_KEYWORDS =
  /\b(bug|fix|crash|error|fail|debug|broken)\b|(?<!non-)\bregression\b|故障|报错|缺陷|修复|失败/i;
const INCIDENT_KEYWORDS =
  /\b(incident|outage|rollback|recovery|retry|lost\s*ack|unknown)\b|事故|回滚|恢复|重试/i;
const METRIC_KEYWORDS =
  /\b(coverage|metric|dispatch|budget|quota|benchmark|perf)\b|覆盖率|指标|预算|派工|性能/i;
const TDD_KEYWORDS =
  /\b(tdd|unit\s*test|parser|calculator|rule\s*engine|state\s*machine)\b|测试驱动|规则计算|解析/i;
const ZH_DOC_KEYWORDS = /\b(docs?|readme|markdown|copy)\b|文档|中文|文案/i;

export function evaluateRoute(input: RouteInput): RouteVerdict {
  const signals: string[] = [];
  let known = input.known ?? true;
  let reversible = input.reversible ?? true;
  let bounded = input.bounded ?? true;
  let contractChange = input.contractChange ?? false;
  let coreProduct = input.coreProduct ?? false;
  let guaranteeChange = input.guaranteeChange ?? false;

  if (input.diffBase) {
    const diff = git(["diff", "--name-only", input.diffBase], {
      cwd: input.cwd,
    });
    if (diff.code === 0) {
      const files = diff.stdout.trim().split("\n").filter(Boolean);
      if (files.length > 12) {
        bounded = false;
        signals.push(`large-diff:${files.length}-files`);
      }
      for (const f of files) {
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
  }

  // Exact lookup against the Lean 4 kernel-proved 64-row routeTable (zero drift)
  const match = specIr.routeTable.find(
    (r) =>
      r.known === known &&
      r.reversible === reversible &&
      r.bounded === bounded &&
      r.contractChange === contractChange &&
      r.coreProduct === coreProduct &&
      r.guaranteeChange === guaranteeChange,
  );
  if (!match) {
    throw new Error("Internal error: Lean 4 routeTable missing fact vector");
  }

  const cards: string[] = [];
  if (match.route === "formal") {
    if (match.needsPriorReview) cards.push("prior-review");
    cards.push("design");
    cards.push("implement");
    if (TDD_KEYWORDS.test(input.task)) cards.push("tdd");
    if (DEBUG_KEYWORDS.test(input.task)) cards.push("debug");
    if (UI_KEYWORDS.test(input.task)) cards.push("ui");
    if (INCIDENT_KEYWORDS.test(input.task)) cards.push("incident");
    if (METRIC_KEYWORDS.test(input.task)) cards.push("metrics");
    if (ZH_DOC_KEYWORDS.test(input.task)) cards.push("writing-zh");
    cards.push("review", "verify", "close");
  } else {
    if (DEBUG_KEYWORDS.test(input.task)) cards.push("debug");
    else cards.push("implement");
    if (TDD_KEYWORDS.test(input.task)) cards.push("tdd");
    if (UI_KEYWORDS.test(input.task)) cards.push("ui");
    if (ZH_DOC_KEYWORDS.test(input.task)) cards.push("writing-zh");
  }

  return {
    ok: true,
    class: match.route as "direct" | "formal",
    prior_review: match.needsPriorReview,
    cards: [...new Set(cards)],
    signals,
  };
}
