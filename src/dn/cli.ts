#!/usr/bin/env bun
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { version as sourceVersion } from "../../package.json";
import capabilities from "./capabilities.json";
import specIr from "../../spec/generated/spec.json";
import { runGitTestGuard } from "../guard/test-guard.ts";
import { sha256File } from "../shared/hash.ts";
import { draftFeedback, feedbackMarkdown } from "./feedback.ts";
import { auditProject } from "./audit.ts";
import {
  checkBudget,
  grantBudgetAuthority,
  initBudget,
  reserveBudget,
  settleBudget,
  topupBudget,
} from "./budget.ts";
import {
  commitInputError,
  gateCommit,
  gateIntegrate,
  gatePush,
  commitPolicy,
  rangePolicy,
} from "./gates.ts";
import { briefHandoff, createHandoff } from "./handoff.ts";
import {
  closeHealthCycle,
  getHealthStatus,
  openHealthCycle,
  recordHealthFinding,
  registerHealthPrevention,
  resolveHealthFindings,
  runHealthChecks,
} from "./health.ts";
import { initProjectHarness } from "./init.ts";
import { parseUniqueJson, readPlanSet } from "./plan.ts";
import { reconcile, reconcileBatch } from "./reconcile.ts";
import { parseRepair, type Repair } from "./repair.ts";
import { checkDeliveryReport, reportHelp } from "./report.ts";
import {
  handoffReview,
  confirmRemoval,
  openReview,
  pinCandidate,
  recordPriorReview,
  recordTaskRoute,
  signReview,
} from "./review.ts";
import {
  evaluateRouteStrict,
  specialistCards,
  type RouteVerdict,
} from "./route.ts";
import { openStateDb } from "./state.ts";
import { resolveGitRepoRoot } from "../shared/git.ts";

declare const __DEVNORM_VERSION__: string | undefined;
declare const __DEVNORM_BUILD__: Record<string, unknown> | undefined;
const VERSION =
  typeof __DEVNORM_VERSION__ !== "undefined"
    ? __DEVNORM_VERSION__
    : sourceVersion;

const DN_TOP_USAGE =
  "usage: dn <init|audit|route|explain|candidate|review|guard|gate|budget|handoff|health|report|hook|capabilities> [--help] [--version]";

function parseFlags(args: string[]): {
  positional: string[];
  flags: Record<string, string | boolean>;
  unknownShortFlag?: string | undefined;
  helpRequested: boolean;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let unknownShortFlag: string | undefined;
  let helpRequested = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--help" || a === "-h") {
      helpRequested = true;
      continue;
    }
    if (a.startsWith("--")) {
      const eqIdx = a.indexOf("=");
      const key = a.slice(2, eqIdx < 0 ? undefined : eqIdx);
      if (Object.hasOwn(flags, key))
        emit(
          {
            ok: false,
            error:
              args.includes("feedback") && args.includes("health")
                ? "duplicate-flag"
                : "duplicate-flag:--" + key,
          },
          2,
        );
      if (eqIdx >= 0) {
        flags[key] = a.slice(eqIdx + 1);
      } else {
        const next = args[i + 1];
        if (
          next !== undefined &&
          (!next.startsWith("-") || (key === "file" && next === "-"))
        ) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a.startsWith("-") && a.length > 1) {
      unknownShortFlag = unknownShortFlag ?? a;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags, unknownShortFlag, helpRequested };
}

function assertAllowedFlags(
  flags: Record<string, string | boolean>,
  allowed: ReadonlySet<string>,
): void {
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      emit({ ok: false, error: `unknown-flag:--${key}` }, 2);
    }
  }
}

function assertMaxPositional(positional: string[], max: number): void {
  if (positional.length > max) {
    emit(
      { ok: false, error: `unexpected-positional-arg:${positional[max]}` },
      2,
    );
  }
}

function optStrFlag(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const v = flags[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") {
    emit({ ok: false, error: `missing-value:--${key}` }, 2);
  }
  if (!v.trim()) {
    emit({ ok: false, error: `empty-value:--${key}` }, 2);
  }
  return v;
}

function optBoolFlag(
  flags: Record<string, string | boolean>,
  key: string,
): boolean {
  const v = flags[key];
  if (v === undefined) return false;
  if (v !== true) {
    emit({ ok: false, error: `invalid-flag:--${key}-takes-no-value` }, 2);
  }
  return true;
}

function optNumFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback: number,
): number {
  const raw = optStrFlag(flags, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    emit({ ok: false, error: `invalid-number:--${key}` }, 2);
  }
  return n;
}

function emit(obj: unknown, exitCode?: number): never {
  console.log(JSON.stringify(obj));
  const ok =
    typeof obj === "object" && obj !== null && "ok" in obj
      ? Boolean((obj as { ok: unknown }).ok)
      : true;
  process.exit(exitCode ?? (ok ? 0 : 1));
}

process.on("uncaughtException", (e) =>
  emit({ ok: false, error: e.message }, 1),
);
const { positional, flags, unknownShortFlag, helpRequested } = parseFlags(
  process.argv.slice(2),
);
if (helpRequested) {
  if (positional[0] === "health")
    emit({
      ok: true,
      usage:
        "dn health <run|open|finding|prevent|resolve|close|status|feedback> [--help]",
      finding:
        "--cycle C --class K --summary TEXT [--event E --target api --affected-version V --sample S --coverage applicable|before|outside|unknown] [--owner A] [--task T] [--blocker]",
      prevent:
        "--class K --kind auto-ticket|non-automatable --ref REF [--manual-step TEXT]. Scoped measures also need --cycle C --target api --measure M --owner A --review-at YYYY-MM-DD --expect-revision N (initially 0). Optional --task T --state planned|implemented|verified|active|manual|retired --proof JSON.",
      proof:
        "Use class,target,measure and the new revision. For verified or active include version,implementation,check,runner,events and fresh bad/good samples and evidence. Active needs deployment. See the Kit README for a complete example.",
      resolve:
        "--cycle C (--finding F or --all-blockers) --evidence TEXT. Records disposition only.",
      feedback:
        "[--finding F] [--format md|json] creates a local draft on stdout. Remove private details and obtain approval for the exact copy before sharing. No upload.",
    });
  if (positional[0] === "budget")
    emit({
      ok: true,
      usage: "dn budget <init|topup|grant|reserve|settle|check> --task ID",
      examples: [
        "dn budget init --task T1 --cap 2",
        "dn budget grant --task T1 --target linux --cause build --id G1",
        "dn budget reserve --task T1 --target linux --cause build --op O1",
        "dn budget check --task T1 --target linux",
        "dn budget settle --task T1 --target linux --cause build --status closed",
      ],
      note: "Use one stable target per operation. Only reserved=true allows dispatch. No target means unscoped work only. Unknown result: keep the reservation and query the original ID.",
    });
  if (positional[0] === "route")
    emit({
      ok: true,
      usage:
        "dn route --task SUMMARY [risk flags] [--diff-base SHA] [--area ui,tdd,debug,incident,metrics] [--language zh|en] [--production] [--brief]",
      facts:
        "--known|--unknown --reversible|--irreversible --bounded|--unbounded --contract|--no-contract --core-product|--no-core-product --guarantee|--no-guarantee",
      escalation:
        "--regression or --failed-attempts N. Reserve --direct for confirmed simple work.",
      repair:
        "--task-id ID --repair JSON records {taskId,behavior,hypothesis,attempt,candidate,result}. Keep the same attempt ID on replay. Use the full lowercase Git tree or diff digest (40/64 hex). Results: failed, recovered, environment, inconclusive. Two distinct failures under one hypothesis require prior review.",
      plan: "For formal tasks use --task-id ID and one of --plan-file PATH, --plan-sha SHA256 or --plan-set MANIFEST.json. Paths are repo-relative. Optional behaviors map {id,stage,target,checks:[id,...]} to mandatory checks at that stage and target.",
      examples: [
        'dn route --task "Adjust contrast" --direct --area ui',
        "dn route --task Checkout --core-product --task-id T1 --plan-file plan.md --target-ref refs/heads/main",
        'dn route --task Totals --direct --task-id T1 --repair \'{"taskId":"T1","behavior":"total","hypothesis":"rounding","attempt":"a1","candidate":"0123456789abcdef0123456789abcdef01234567","result":"failed"}\'',
      ],
      receipt:
        "Read currentCards first. Keep cards for later stages. --brief omits model suggestions. Match taskRoutePersisted, taskId, routeRevision and planSha256. If unclear, run dn handoff --task T1 before retrying.",
    });
  if (positional[0] === "review" && positional[1] === "prior")
    emit({
      ok: true,
      usage:
        "dn review prior --task ID --author A --reviewer D [--plan-file PATH | --plan-sha SHA256 | --plan-set MANIFEST.json] [--revision N] --verdict PASS|FAIL",
      note: "For a plan set, repeat the registered --plan-set path and review every listed file. Re-register any changed input before review.",
    });
  if (positional[0] === "report")
    emit(reportHelp(optStrFlag(flags, "cwd") ?? process.cwd()));
  if (positional[0] === "handoff")
    emit({
      ok: true,
      usage:
        "dn handoff [--task T1] [--brief] [--format json|md] [--note TEXT] [--next TEXT] [--out PATH] [--cwd DIR] [--state-dir DIR]",
      examples: [
        "dn handoff --task T1 --format json",
        "dn handoff --task T1 --brief",
        "dn handoff --task T1 --format md",
      ],
      note: "Follow resume.action after verifying the original task. The next field is a manual note only.",
    });
  emit(
    {
      ok: true,
      usage: DN_TOP_USAGE,
      version: VERSION,
      examples: [
        "capabilities --json [--expect /trusted/skill/capabilities.json]",
        "init --project-id demo --state-dir DIR --target-branch main --quick CMD --full CMD",
        "route --task SUMMARY --core-product --task-id T1 --plan-file plan.md [--target-ref refs/heads/main] [--remote origin]",
        "review prior --task T1 --author A --reviewer D --plan-file plan.md --revision 1 --verdict PASS",
        "candidate pin --author A --task T1",
        "review open --candidate CID --reviewer R --base SHA",
        "review sign --review RID --reviewer R --verdict PASS|FAIL|PENDING [--gaps LIST] [--resolutions JSON]",
        "review handoff --review RID --preserve-fail [--paths FILES]",
        "review clearance --task T1 --candidate CID --contributor A --reviewer R --evidence TEXT",
        "gate integrate --task T1 --base SHA",
        "gate push --remote origin --readback-ref refs/heads/main --expected-sha SHA",
        "review reconcile --task T1 --candidate CID --landed SHA [--base SHA] [--target-ref refs/heads/main] [--remote origin] [--cancel --reviewer R --evidence TEXT]",
        "review reconcile --batch pairs.json --landed SHA [--target-ref refs/heads/main] [--remote origin]",
        "handoff --task T1 --format json|md",
        "report check --task T1 --base SHA --file report.json [--require-pass]",
      ],
    },
    0,
  );
}
if (unknownShortFlag) {
  emit(
    {
      ok: false,
      error:
        positional[1] === "feedback"
          ? "unknown-flag"
          : `unknown-flag:${unknownShortFlag}`,
    },
    2,
  );
}
if (flags.version !== undefined || positional[0] === "--version") {
  if (flags.version !== undefined && flags.version !== true) {
    emit({ ok: false, error: "invalid-flag:--version-takes-no-value" }, 2);
  }
  emit({ ok: true, version: VERSION });
}
const cwd = optStrFlag(flags, "cwd") ?? process.cwd();
const stateDir = optStrFlag(flags, "state-dir");

const [cmd, sub] = positional;

switch (cmd) {
  case "capabilities": {
    assertMaxPositional(positional, 1);
    assertAllowedFlags(flags, new Set(["json", "expect"]));
    optBoolFlag(flags, "json");
    const expected = optStrFlag(flags, "expect");
    const actual = {
      ...capabilities,
      version: VERSION,
      ...(typeof __DEVNORM_BUILD__ === "undefined"
        ? {
            buildKind: "source",
            sourceCommit: null,
            sourceTree: null,
            dirty: null,
            dnBinarySha256: null,
          }
        : {
            ...__DEVNORM_BUILD__,
            dnBinarySha256: sha256File(import.meta.path),
          }),
    };
    if (expected) {
      const nextAction =
        "Stop writes. Restore the complete trusted skill and its bin/dn. Keep the original ledger.";
      let manifest: unknown;
      try {
        manifest = JSON.parse(readFileSync(expected, "utf8"));
      } catch {
        emit(
          { ok: false, error: "invalid-capability-manifest", nextAction },
          2,
        );
      }
      if (!isDeepStrictEqual(actual, manifest)) {
        emit({ ok: false, error: "capability-mismatch", nextAction }, 1);
      }
    }
    emit({ ok: true, ...actual });
  }
  case "init": {
    assertMaxPositional(positional, 1);
    assertAllowedFlags(
      flags,
      new Set([
        "cwd",
        "commit",
        "project-id",
        "state-dir",
        "fix",
        "quick",
        "full",
        "allow",
        "target-branch",
        "role-design",
        "role-implement",
        "role-review",
        "role-research",
        "dn-bin",
        "no-hooks",
        "update-config",
        "force-hooks",
        "force",
      ]),
    );
    const roleFlag = (k: string): string | undefined => {
      const v = flags[k];
      if (v === true) return "";
      return typeof v === "string" ? v : undefined;
    };
    const roles = {
      design: roleFlag("role-design"),
      implement: roleFlag("role-implement"),
      review: roleFlag("role-review"),
      research: roleFlag("role-research"),
    };
    const hasRoles = Object.values(roles).some((v) => v !== undefined);
    const targetBranchRaw = optStrFlag(flags, "target-branch");
    let targetBranches: string[] | undefined;
    if (targetBranchRaw !== undefined) {
      targetBranches = targetBranchRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (targetBranches.length === 0) {
        emit({ ok: false, error: "invalid-flag:--target-branch-empty" }, 2);
      }
    }
    emit(
      initProjectHarness({
        cwd,
        projectId: optStrFlag(flags, "project-id"),
        stateDir,
        commitCmd: optStrFlag(flags, "commit"),
        fixCmd: optStrFlag(flags, "fix"),
        quickCmd: optStrFlag(flags, "quick"),
        fullCmd: optStrFlag(flags, "full"),
        allowFile: optStrFlag(flags, "allow"),
        targetBranches,
        roles: hasRoles ? roles : undefined,
        dnBin: optStrFlag(flags, "dn-bin"),
        installHooks: !optBoolFlag(flags, "no-hooks"),
        updateConfig: optBoolFlag(flags, "update-config"),
        forceHooks: optBoolFlag(flags, "force-hooks"),
        force: optBoolFlag(flags, "force"),
      }),
    );
  }
  case "audit": {
    if (positional.length > 1) {
      emit(
        { ok: false, error: `unexpected-positional-arg:${positional[1]}` },
        2,
      );
    }
    const allowedAuditFlags = new Set([
      "cwd",
      "format",
      "probe",
      "large-file-mb",
      "probe-timeout-ms",
    ]);
    for (const key of Object.keys(flags)) {
      if (!allowedAuditFlags.has(key)) {
        emit({ ok: false, error: `unknown-flag:--${key}` }, 2);
      }
    }
    const reqVal = (k: string): string | undefined => {
      const v = flags[k];
      if (v === true) {
        emit({ ok: false, error: `missing-value:--${k}` }, 2);
      }
      return typeof v === "string" ? v : undefined;
    };
    const auditCwdRaw = reqVal("cwd");
    if (auditCwdRaw !== undefined && !auditCwdRaw.trim()) {
      emit({ ok: false, error: "empty-value:--cwd" }, 2);
    }
    const fmtRaw = reqVal("format") ?? "json";
    if (fmtRaw !== "json" && fmtRaw !== "md") {
      emit({ ok: false, error: "invalid-format: use json|md" }, 2);
    }
    if (flags.probe !== undefined && flags.probe !== true) {
      emit({ ok: false, error: "invalid-flag:--probe-takes-no-value" }, 2);
    }
    const largeMbRaw = reqVal("large-file-mb");
    let largeFileMb: number | undefined;
    if (largeMbRaw !== undefined) {
      const n = Number(largeMbRaw);
      if (!largeMbRaw.trim() || !Number.isFinite(n) || n <= 0) {
        emit({ ok: false, error: "invalid-large-file-mb: positive number" }, 2);
      }
      largeFileMb = n;
    }
    const timeoutRaw = reqVal("probe-timeout-ms");
    let probeTimeoutMs: number | undefined;
    if (timeoutRaw !== undefined) {
      const n = Number(timeoutRaw);
      if (!timeoutRaw.trim() || !Number.isInteger(n) || n < 1) {
        emit(
          {
            ok: false,
            error: "invalid-probe-timeout-ms: positive integer >= 1",
          },
          2,
        );
      }
      probeTimeoutMs = n;
    }
    const res = auditProject({
      cwd: auditCwdRaw ?? cwd,
      probe: flags.probe === true,
      largeFileMb,
      probeTimeoutMs,
      format: fmtRaw,
    });
    if (!res.ok) {
      emit(res, 1);
    }
    if (res.format === "md") {
      process.stdout.write(res.markdown);
      process.exit(0);
    }
    emit(res.report, 0);
  }
  case "route": {
    if (positional.length > 1) {
      emit(
        { ok: false, error: `unexpected-positional-arg:${positional[1]}` },
        2,
      );
    }
    const allowedRouteFlags = new Set([
      "brief",
      "cwd",
      "state-dir",
      "task",
      "task-id",
      "target-ref",
      "remote",
      "diff-base",
      "area",
      "language",
      "production",
      "direct",
      "known",
      "unknown",
      "reversible",
      "irreversible",
      "bounded",
      "unbounded",
      "contract",
      "no-contract",
      "core-product",
      "no-core-product",
      "guarantee",
      "no-guarantee",
      "regression",
      "failed-attempts",
      "repair",
      "plan-file",
      "plan-sha",
      "plan-set",
    ]);
    for (const key of Object.keys(flags)) {
      if (!allowedRouteFlags.has(key)) {
        emit({ ok: false, error: `unknown-flag:--${key}` }, 2);
      }
    }
    const boolFlag = (k: string): boolean => {
      const v = flags[k];
      if (v === undefined) return false;
      if (v !== true) {
        emit({ ok: false, error: `invalid-flag:--${k}-takes-no-value` }, 2);
      }
      return true;
    };
    const reqVal = (k: string): string | undefined => {
      const v = flags[k];
      if (v === true) {
        emit({ ok: false, error: `missing-value:--${k}` }, 2);
      }
      return typeof v === "string" ? v : undefined;
    };
    const brief = boolFlag("brief");
    const isDirect = boolFlag("direct");
    const production = boolFlag("production");
    const language = reqVal("language")?.toLowerCase();
    const areas = reqVal("area")?.split(",");
    if (language !== undefined && !/^[a-z]{2}$/.test(language))
      emit({ ok: false, error: "invalid-language: use a two-letter code" }, 2);
    if (
      areas?.some(
        (a) => !["ui", "debug", "tdd", "incident", "metrics"].includes(a),
      )
    )
      emit(
        { ok: false, error: "invalid-area: use ui,debug,tdd,incident,metrics" },
        2,
      );
    const isKnown = boolFlag("known");
    const isUnknown = boolFlag("unknown");
    const isReversible = boolFlag("reversible");
    const isIrreversible = boolFlag("irreversible");
    const isBounded = boolFlag("bounded");
    const isUnbounded = boolFlag("unbounded");
    const isContract = boolFlag("contract");
    const isNoContract = boolFlag("no-contract");
    const isCoreProduct = boolFlag("core-product");
    const isNoCoreProduct = boolFlag("no-core-product");
    const isGuarantee = boolFlag("guarantee");
    const isNoGuarantee = boolFlag("no-guarantee");
    const isRegression = boolFlag("regression");

    if (isKnown && isUnknown)
      emit({ ok: false, error: "conflicting-flags:--known/--unknown" }, 2);
    if (isReversible && isIrreversible)
      emit(
        { ok: false, error: "conflicting-flags:--reversible/--irreversible" },
        2,
      );
    if (isBounded && isUnbounded)
      emit({ ok: false, error: "conflicting-flags:--bounded/--unbounded" }, 2);
    if (isContract && isNoContract)
      emit(
        { ok: false, error: "conflicting-flags:--contract/--no-contract" },
        2,
      );
    if (isCoreProduct && isNoCoreProduct)
      emit(
        {
          ok: false,
          error: "conflicting-flags:--core-product/--no-core-product",
        },
        2,
      );
    if (isGuarantee && isNoGuarantee)
      emit(
        { ok: false, error: "conflicting-flags:--guarantee/--no-guarantee" },
        2,
      );
    if (
      isDirect &&
      (production ||
        isUnknown ||
        isIrreversible ||
        isUnbounded ||
        isContract ||
        isCoreProduct ||
        isGuarantee)
    ) {
      emit(
        {
          ok: false,
          error: "conflicting-flags:--direct-cannot-combine-with-risk-flags",
        },
        2,
      );
    }

    const failedAttemptsRaw = reqVal("failed-attempts");
    let failedAttempts: number | undefined;
    if (failedAttemptsRaw !== undefined) {
      const n = Number(failedAttemptsRaw);
      if (!failedAttemptsRaw.trim() || !Number.isInteger(n) || n < 0) {
        emit(
          {
            ok: false,
            error: "invalid-failed-attempts: non-negative integer >= 0",
          },
          2,
        );
      }
      failedAttempts = n;
    }

    const routeCwd = reqVal("cwd") ?? cwd;
    const task = reqVal("task") ?? "";
    const routeTaskId = optStrFlag(flags, "task-id")?.trim();
    const rawRepair = optStrFlag(flags, "repair");
    let repair: Repair | undefined;
    if (rawRepair) {
      if (!routeTaskId)
        emit(
          {
            ok: false,
            error: "repair-requires-task-id",
            taskRoutePersisted: false,
          },
          2,
        );
      try {
        repair = parseRepair(rawRepair, routeTaskId);
      } catch (error) {
        emit(
          {
            ok: false,
            error:
              error instanceof SyntaxError
                ? "invalid-repair-json"
                : (error as Error).message,
            taskRoutePersisted: false,
          },
          2,
        );
      }
    }
    const routeStateDir = optStrFlag(flags, "state-dir");
    const diffBase = reqVal("diff-base");
    const routePlanFile = optStrFlag(flags, "plan-file");
    const routePlanShaArg = optStrFlag(flags, "plan-sha");
    const routePlanSet = optStrFlag(flags, "plan-set");
    let routePlanSha: string | undefined = routePlanShaArg?.trim() || undefined;
    let planSource: string | undefined;
    if (
      (routePlanShaArg && !/^[0-9a-f]{64}$/.test(routePlanShaArg)) ||
      [routePlanFile, routePlanShaArg, routePlanSet].filter(Boolean).length > 1
    )
      emit({ ok: false, error: "invalid-plan-sha-or-duplicate-plan" }, 2);
    if (routePlanFile) {
      const resolvedPlan = path.resolve(routeCwd, routePlanFile);
      if (!existsSync(resolvedPlan)) {
        emit(
          {
            ok: false,
            error: `plan-file-not-found:${routePlanFile}`,
            taskRoutePersisted: false,
            nextAction:
              "Check dn handoff --task <ID> in the original project. Restore the exact plan. Resume any matching registration before retrying.",
          },
          2,
        );
      }
      const root = resolveGitRepoRoot(routeCwd) ?? path.resolve(routeCwd);
      const physical = realpathSync(resolvedPlan);
      const name = path.relative(root, physical);
      // Git returns a physical root, even when --cwd uses a checkout alias.
      // Only the root may have an alias. Every path below it must match.
      const prefix = path.relative(root, realpathSync(routeCwd));
      const alias = path.resolve(
        routeCwd,
        ...prefix
          .split(path.sep)
          .filter(Boolean)
          .map(() => ".."),
      );
      const fromAlias =
        path.relative(alias, path.resolve(routeCwd)) === prefix &&
        realpathSync(alias) === root &&
        path.relative(alias, resolvedPlan) === name;
      if (
        !name ||
        name === ".." ||
        name.startsWith("../") ||
        path.isAbsolute(name) ||
        (physical !== resolvedPlan && !fromAlias) ||
        !statSync(physical).isFile()
      )
        emit(
          {
            ok: false,
            error:
              "plan-file-must-be-in-repo: supply --plan-sha for external plans",
          },
          2,
        );
      planSource = "file:" + name;
      routePlanSha = sha256File(physical);
    }
    const input = {
      cwd: routeCwd,
      task,
      areas,
      language,
      production,
      known: isKnown ? true : isUnknown ? false : undefined,
      reversible: isReversible ? true : isIrreversible ? false : undefined,
      bounded: isBounded ? true : isUnbounded ? false : undefined,
      contractChange: isContract ? true : isNoContract ? false : undefined,
      coreProduct: isCoreProduct ? true : isNoCoreProduct ? false : undefined,
      guaranteeChange: isGuarantee ? true : isNoGuarantee ? false : undefined,
      direct: isDirect,
      regression: isRegression,
      failedAttempts,
      diffBase,
    };
    const receipt = ({ recommended_roles, ...core }: RouteVerdict) => ({
      ...core,
      currentCards:
        core.class === "direct"
          ? core.cards
          : ["design", ...specialistCards(core.cards)],
      ...(brief ? {} : { recommended_roles }),
    });
    let behaviors: ReturnType<typeof readPlanSet>["behaviors"];
    if (routePlanSet) {
      if (!routeTaskId)
        emit({ ok: false, error: "plan-set-requires-formal-task-id" }, 2);
      try {
        const plan = readPlanSet(routeCwd, routePlanSet);
        routePlanSha = plan.digest;
        behaviors = plan.behaviors;
        planSource = "set:" + routePlanSet;
      } catch (error) {
        emit(
          {
            ok: false,
            error: "invalid-plan-set:" + String(error),
            taskRoutePersisted: false,
          },
          2,
        );
      }
    }
    if (routeTaskId) {
      const factsFingerprint = JSON.stringify({
        known: isKnown ? true : isUnknown ? false : null,
        reversible: isReversible ? true : isIrreversible ? false : null,
        bounded: isBounded ? true : isUnbounded ? false : null,
        contract: isContract ? true : isNoContract ? false : null,
        coreProduct: isCoreProduct ? true : isNoCoreProduct ? false : null,
        guarantee: isGuarantee ? true : isNoGuarantee ? false : null,
        direct: isDirect,
        regression: isRegression,
        failedAttempts: failedAttempts ?? null,
        ...(production && { production }),
      });
      const persisted = recordTaskRoute({
        cwd: routeCwd,
        taskId: routeTaskId,
        input,
        repair,
        summary: task || undefined,
        planSha256: routePlanSha,
        planSource,
        targetRef: reqVal("target-ref"),
        remote: reqVal("remote"),
        factsFingerprint,
        stateDir: routeStateDir,
      });
      if (!persisted.ok) {
        const usage = [
          "incomplete-route-facts",
          "invalid-diff-base",
          "plan-set-requires-formal-task-id",
        ];
        emit(
          { ...persisted, taskRoutePersisted: false },
          usage.includes(persisted.error) ? 2 : 1,
        );
      }
      emit(
        {
          ...receipt(persisted.verdict!),
          repair: persisted.repair,
          repairRecorded: persisted.repairRecorded,
          health: persisted.health,
          behaviors,
          taskId: routeTaskId,
          taskRoutePersisted: true,
          planSource: persisted.planSource,
          routeRevision: persisted.routeRevision,
          planSha256: persisted.planSha256 ?? null,
        },
        0,
      );
    }
    const res = evaluateRouteStrict(input);
    if (!res.ok) emit({ ...res, taskRoutePersisted: false }, 2);
    emit({ ...receipt(res), taskRoutePersisted: false }, 0);
  }
  case "candidate": {
    assertMaxPositional(positional, 2);
    if (sub === "pin") {
      assertAllowedFlags(
        flags,
        new Set(["cwd", "state-dir", "author", "task"]),
      );
      emit(
        pinCandidate({
          cwd,
          authorSession: optStrFlag(flags, "author") ?? "",
          taskId: optStrFlag(flags, "task"),
          stateDir,
        }),
      );
    }
    emit({ ok: false, error: "usage: dn candidate pin --author <session>" }, 2);
  }
  case "review": {
    assertMaxPositional(positional, 2);
    if (sub === "clearance") {
      assertAllowedFlags(
        flags,
        new Set([
          "cwd",
          "state-dir",
          "task",
          "candidate",
          "contributor",
          "reviewer",
          "evidence",
        ]),
      );
      const value = (key: string) => optStrFlag(flags, key)?.trim() ?? "";
      emit(
        confirmRemoval({
          cwd,
          stateDir,
          taskId: value("task"),
          candidateId: value("candidate"),
          contributor: value("contributor"),
          reviewer: value("reviewer"),
          evidence: value("evidence"),
        }),
      );
    }
    if (sub === "reconcile") {
      assertAllowedFlags(
        flags,
        new Set([
          "cwd",
          "state-dir",
          "task",
          "candidate",
          "batch",
          "target-ref",
          "remote",
          "landed",
          "base",
          "cancel",
          "reviewer",
          "evidence",
        ]),
      );
      const value = (name: string) => optStrFlag(flags, name);
      const batch = value("batch");
      if (batch) {
        if (
          ["task", "candidate", "base", "cancel", "reviewer", "evidence"].some(
            (k) => Object.hasOwn(flags, k),
          )
        )
          emit({ ok: false, error: "conflicting-batch-options" }, 2);
        emit(
          reconcileBatch(
            {
              cwd,
              stateDir,
              landed: value("landed") ?? "",
              targetRef: value("target-ref"),
              remote: value("remote"),
            },
            parseUniqueJson(readFileSync(batch, "utf8")),
          ),
        );
      }
      emit(
        reconcile({
          cwd,
          stateDir,
          taskId: value("task") ?? "",
          candidateId: value("candidate") ?? "",
          targetRef: value("target-ref"),
          remote: value("remote"),
          landed: value("landed") ?? "",
          base: value("base"),
          cancel: optBoolFlag(flags, "cancel"),
          reviewer: value("reviewer"),
          evidence: value("evidence"),
        }),
      );
    }
    if (sub === "open") {
      assertAllowedFlags(
        flags,
        new Set(["cwd", "state-dir", "candidate", "reviewer", "base", "task"]),
      );
      emit(
        openReview({
          cwd,
          candidateId: optStrFlag(flags, "candidate") ?? "",
          reviewerSession: optStrFlag(flags, "reviewer") ?? "",
          baseSha: optStrFlag(flags, "base"),
          taskId: optStrFlag(flags, "task"),
          stateDir,
        }),
      );
    }
    if (sub === "handoff") {
      assertAllowedFlags(
        flags,
        new Set([
          "cwd",
          "state-dir",
          "review",
          "reason",
          "preserve-fail",
          "paths",
        ]),
      );
      emit(
        handoffReview({
          cwd,
          reviewId: optStrFlag(flags, "review") ?? "",
          reason:
            optStrFlag(flags, "reason") ?? "reviewer-edits-entered-candidate",
          preserveFail: optBoolFlag(flags, "preserve-fail"),
          paths: optStrFlag(flags, "paths")?.split(","),
          stateDir,
        }),
      );
    }
    if (sub === "sign") {
      assertAllowedFlags(
        flags,
        new Set([
          "cwd",
          "state-dir",
          "review",
          "reviewer",
          "verdict",
          "gaps",
          "reviewer-authored-code",
          "resolutions",
        ]),
      );
      const verdict = (optStrFlag(flags, "verdict") ?? "").toUpperCase();
      if (verdict !== "PASS" && verdict !== "FAIL" && verdict !== "PENDING") {
        emit({ ok: false, error: "invalid-verdict: use PASS|FAIL|PENDING" }, 2);
      }
      const gapsRaw = optStrFlag(flags, "gaps");
      const gaps = gapsRaw
        ? gapsRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      emit(
        signReview({
          cwd,
          reviewId: optStrFlag(flags, "review") ?? "",
          reviewerSession: optStrFlag(flags, "reviewer") ?? "",
          verdict,
          gaps,
          resolutions: flags.resolutions
            ? JSON.parse(optStrFlag(flags, "resolutions") ?? "")
            : undefined,
          reviewerAuthoredCode: optBoolFlag(flags, "reviewer-authored-code"),
          stateDir,
        }),
      );
    }
    if (sub === "prior") {
      assertAllowedFlags(
        flags,
        new Set([
          "cwd",
          "state-dir",
          "task",
          "reviewer",
          "author",
          "verdict",
          "detail",
          "plan-file",
          "plan-sha",
          "plan-set",
          "revision",
        ]),
      );
      const verdict = (optStrFlag(flags, "verdict") ?? "").toUpperCase();
      if (verdict !== "PASS" && verdict !== "FAIL") {
        emit({ ok: false, error: "invalid-verdict: use PASS|FAIL" }, 2);
      }
      const planFile = optStrFlag(flags, "plan-file");
      const planSet = optStrFlag(flags, "plan-set");
      let planSha256 = optStrFlag(flags, "plan-sha")?.trim() || undefined;
      if ([planFile, planSha256, planSet].filter(Boolean).length > 1)
        emit({ ok: false, error: "invalid-plan-sha-or-duplicate-plan" }, 2);
      if (planFile) {
        const resolvedPlan = path.resolve(cwd, planFile);
        if (!existsSync(resolvedPlan)) {
          emit({ ok: false, error: `plan-file-not-found:${planFile}` }, 2);
        }
        planSha256 = sha256File(resolvedPlan);
      }
      const revRaw = optStrFlag(flags, "revision");
      let routeRevision: number | undefined;
      if (revRaw !== undefined) {
        const n = Number(revRaw);
        if (!revRaw.trim() || !Number.isInteger(n) || n < 1) {
          emit({ ok: false, error: "invalid-revision: integer >= 1" }, 2);
        }
        routeRevision = n;
      }
      emit(
        recordPriorReview({
          cwd,
          taskId: optStrFlag(flags, "task") ?? "",
          reviewerSession: optStrFlag(flags, "reviewer") ?? "",
          authorSession: optStrFlag(flags, "author"),
          verdict,
          detail: optStrFlag(flags, "detail"),
          planSha256,
          planSet,
          routeRevision,
          stateDir,
        }),
      );
    }
    emit({ ok: false, error: "usage: dn review <open|handoff|sign|prior>" }, 2);
  }
  case "guard": {
    assertMaxPositional(positional, 2);
    if (sub === "tests") {
      assertAllowedFlags(flags, new Set(["cwd", "base", "head", "allow"]));
      const base = optStrFlag(flags, "base");
      const head = optStrFlag(flags, "head");
      const mode = base !== undefined ? "range" : "staged";
      const repoRoot = resolveGitRepoRoot(cwd) ?? cwd;
      const cfg =
        base === undefined
          ? commitPolicy(repoRoot).policy
          : rangePolicy(repoRoot, base, head ?? "HEAD");
      const report = runGitTestGuard({
        cwd,
        mode,
        base,
        head,
        allowFile: optStrFlag(flags, "allow") ?? cfg?.allowFile,
      });
      emit(report);
    }
    emit({ ok: false, error: "usage: dn guard tests [--base <ref>]" }, 2);
  }
  case "explain": {
    const query = (sub ?? "").trim().toLowerCase();
    if (!query) {
      emit({
        ok: true,
        rules: specIr.rules.map((r) => ({
          id: r.id,
          version: r.version,
          section: r.sectionPath,
        })),
      });
    }
    const found = specIr.rules.find(
      (r) =>
        r.id.toLowerCase() === query ||
        r.sectionPath.toLowerCase().includes(query),
    );
    if (!found) {
      emit(
        {
          ok: false,
          error: `rule-not-found:${query}`,
          available: specIr.rules.map((r) => r.id),
        },
        1,
      );
    }
    emit({
      ok: true,
      id: found.id,
      version: found.version,
      section: found.sectionPath,
      en: found.en,
      zh: found.zh,
      guards: found.requiredGuards,
      cards: found.cards,
      theorems: found.theorems,
    });
  }
  case "gate": {
    assertMaxPositional(positional, 2);
    if (sub === "commit") {
      assertAllowedFlags(flags, new Set(["cwd", "target", "state-dir"]));
      const target = optBoolFlag(flags, "target");
      let result;
      try {
        result = gateCommit({ cwd, stateDir, target });
      } catch (e) {
        emit({
          ok: false,
          gate: "commit",
          error: "commit-input: " + commitInputError(e),
          guard: { verdict: "not_run" },
          checkStatus: "not_run",
          quickExit: null,
        });
      }
      emit(result);
    }
    if (sub === "integrate") {
      assertAllowedFlags(
        flags,
        new Set(["cwd", "state-dir", "base", "require-review", "task"]),
      );
      emit(
        gateIntegrate({
          cwd,
          base: optStrFlag(flags, "base") ?? "main",
          requireReview: optBoolFlag(flags, "require-review"),
          taskId: optStrFlag(flags, "task"),
          stateDir,
        }),
      );
    }
    if (sub === "push") {
      assertAllowedFlags(
        flags,
        new Set([
          "cwd",
          "state-dir",
          "remote",
          "readback-ref",
          "expected-sha",
          "pre-push",
        ]),
      );
      emit(
        gatePush({
          cwd,
          remote: optStrFlag(flags, "remote"),
          readbackRef: optStrFlag(flags, "readback-ref"),
          expectedSha: optStrFlag(flags, "expected-sha"),
          prePush: optBoolFlag(flags, "pre-push"),
          stateDir,
        }),
      );
    }
    emit({ ok: false, error: "usage: dn gate <commit|integrate|push>" }, 2);
  }
  case "budget": {
    assertMaxPositional(positional, 2);
    const taskId = optStrFlag(flags, "task") ?? "";
    if (sub === "init") {
      assertAllowedFlags(
        flags,
        new Set(["cwd", "state-dir", "task", "cap", "authorized"]),
      );
      const authRaw = flags.authorized;
      let authorized = false;
      if (authRaw === true) {
        authorized = true;
      } else if (typeof authRaw === "string") {
        if (authRaw === "1" || authRaw === "true") authorized = true;
        else if (authRaw === "0" || authRaw === "false") authorized = false;
        else emit({ ok: false, error: "invalid-flag:--authorized" }, 2);
      }
      emit(
        initBudget({
          cwd,
          taskId,
          cap: optNumFlag(flags, "cap", 0),
          authorized,
          stateDir,
        }),
      );
    }
    if (sub === "topup") {
      assertAllowedFlags(
        flags,
        new Set(["cwd", "state-dir", "task", "amount", "id"]),
      );
      emit(
        topupBudget({
          cwd,
          taskId,
          amount: optNumFlag(flags, "amount", 0),
          eventId: optStrFlag(flags, "id") ?? "",
          stateDir,
        }),
      );
    }
    const target = optStrFlag(flags, "target");
    if (sub === "grant") {
      assertAllowedFlags(
        flags,
        new Set(["cwd", "state-dir", "task", "target", "id", "scope", "cause"]),
      );
      const scopeRaw = optStrFlag(flags, "scope") ?? "once";
      if (scopeRaw !== "once" && scopeRaw !== "task") {
        emit({ ok: false, error: "invalid-scope: use once|task" }, 2);
      }
      if (flags.cause === true) {
        emit({ ok: false, error: "missing-value:--cause" }, 2);
      }
      const causeRaw =
        typeof flags.cause === "string" ? flags.cause : undefined;
      if (causeRaw !== undefined && !causeRaw.trim()) {
        emit({ ok: false, error: "empty-cause-forbidden" }, 2);
      }
      if (scopeRaw === "task" && causeRaw !== undefined) {
        emit({ ok: false, error: "task-scope-grant-cannot-specify-cause" }, 2);
      }
      emit(
        grantBudgetAuthority({
          cwd,
          taskId,
          target,
          eventId: optStrFlag(flags, "id") ?? "",
          scope: scopeRaw,
          cause: causeRaw,
          stateDir,
        }),
      );
    }
    if (sub === "reserve") {
      assertAllowedFlags(
        flags,
        new Set(["cwd", "state-dir", "task", "target", "cause", "op", "cost"]),
      );
      emit(
        reserveBudget({
          cwd,
          taskId,
          target,
          cause: optStrFlag(flags, "cause") ?? "",
          opId: optStrFlag(flags, "op") ?? "",
          cost: optNumFlag(flags, "cost", 1),
          stateDir,
        }),
      );
    }
    if (sub === "settle") {
      assertAllowedFlags(
        flags,
        new Set(["cwd", "state-dir", "task", "target", "cause", "status"]),
      );
      const status = optStrFlag(flags, "status");
      if (status !== "closed" && status !== "paused") {
        emit({ ok: false, error: "status must be closed|paused" }, 2);
      }
      emit(
        settleBudget({
          cwd,
          taskId,
          target,
          cause: optStrFlag(flags, "cause") ?? "",
          status,
          stateDir,
        }),
      );
    }
    if (sub === "check") {
      assertAllowedFlags(
        flags,
        new Set(["cwd", "state-dir", "task", "target"]),
      );
      emit(checkBudget({ cwd, taskId, target, stateDir }));
    }
    emit(
      {
        ok: false,
        error: "usage: dn budget <init|topup|grant|reserve|settle|check>",
      },
      2,
    );
  }
  case "handoff": {
    assertMaxPositional(positional, 1);
    assertAllowedFlags(
      flags,
      new Set([
        "cwd",
        "state-dir",
        "format",
        "task",
        "note",
        "next",
        "out",
        "brief",
      ]),
    );
    const requiredOpt = (k: string): string | undefined => {
      const v = flags[k];
      if (v === true) {
        emit({ ok: false, error: `missing-value:--${k}` }, 2);
      }
      return typeof v === "string" ? v : undefined;
    };
    const handoffCwd = requiredOpt("cwd") ?? cwd;
    const handoffStateDir = requiredOpt("state-dir");
    const fmtRaw = requiredOpt("format") ?? "json";
    if (fmtRaw !== "json" && fmtRaw !== "md") {
      emit({ ok: false, error: "invalid-format: use json|md" }, 2);
    }
    const taskId = requiredOpt("task");
    if (taskId !== undefined && !taskId.trim()) {
      emit({ ok: false, error: "empty-value:--task" }, 2);
    }
    const outPath = requiredOpt("out");
    if (outPath !== undefined && !outPath.trim()) {
      emit({ ok: false, error: "empty-value:--out" }, 2);
    }
    const brief = optBoolFlag(flags, "brief");
    if (brief && (!taskId || outPath || fmtRaw !== "json"))
      emit({ ok: false, error: "brief-requires-task-json-stdout" }, 2);
    const res = createHandoff({
      cwd: handoffCwd,
      taskId,
      note: requiredOpt("note"),
      next: requiredOpt("next"),
      outPath,
      format: fmtRaw,
      stateDir: handoffStateDir,
    });
    if (!res.ok) {
      emit(res, 1);
    }
    if (brief) emit(briefHandoff(res.snapshot));
    if (res.format === "md" && !res.writtenTo) {
      process.stdout.write(res.markdown);
      process.exit(0);
    }
    emit(
      res.writtenTo
        ? {
            ok: true,
            format: res.format,
            writtenTo: res.writtenTo,
            snapshot: res.snapshot,
          }
        : res.snapshot,
    );
  }
  case "health": {
    if (sub === "feedback") {
      const format = optStrFlag(flags, "format") ?? "md";
      if (
        positional.length !== 2 ||
        !["json", "md"].includes(format) ||
        Object.keys(flags).some(
          (k) => !["finding", "format", "state-dir", "cwd"].includes(k),
        )
      )
        emit(
          {
            ok: false,
            error: "usage: dn health feedback [--finding F] [--format md|json]",
          },
          2,
        );
      const result = draftFeedback(
        cwd,
        stateDir,
        optStrFlag(flags, "finding"),
        VERSION,
        typeof __DEVNORM_BUILD__ === "undefined" ? null : VERSION,
      );
      if (!result.ok) emit(result, 1);
      if (format === "json") emit(result.draft);
      process.stdout.write(feedbackMarkdown(result.draft));
      break;
    }
    if (!sub || positional.length !== 2) {
      emit(
        {
          ok: false,
          error:
            "usage: dn health <run|open|finding|prevent|resolve|close|status|feedback>",
        },
        2,
      );
    }
    const assertAllowed = (allowed: Set<string>) => {
      for (const key of Object.keys(flags)) {
        if (!allowed.has(key)) {
          emit({ ok: false, error: `unknown-flag:--${key}` }, 2);
        }
      }
    };
    const reqVal = (k: string): string | undefined => {
      const v = flags[k];
      if (v === true) {
        emit({ ok: false, error: `missing-value:--${k}` }, 2);
      }
      return typeof v === "string" ? v : undefined;
    };
    const reqNonEmpty = (k: string): string | undefined => {
      const v = reqVal(k);
      if (v !== undefined && !v.trim()) {
        emit({ ok: false, error: `empty-value:--${k}` }, 2);
      }
      return v;
    };
    const reqBool = (k: string): boolean => {
      const v = flags[k];
      if (v === undefined) return false;
      if (v !== true) {
        emit({ ok: false, error: `invalid-flag:--${k}-takes-no-value` }, 2);
      }
      return true;
    };

    if (sub === "run") {
      assertAllowed(new Set(["cwd", "timeout-ms", "format"]));
      const runCwd = reqNonEmpty("cwd") ?? process.cwd();
      const fmtRaw = reqNonEmpty("format") ?? "json";
      if (fmtRaw !== "json" && fmtRaw !== "md") {
        emit({ ok: false, error: "invalid-format: use json|md" }, 2);
      }
      const timeoutRaw = reqNonEmpty("timeout-ms");
      let timeoutMs: number | undefined;
      if (timeoutRaw !== undefined) {
        const n = Number(timeoutRaw);
        if (!Number.isInteger(n) || n < 1) {
          emit(
            { ok: false, error: "invalid-timeout-ms: positive integer >= 1" },
            2,
          );
        }
        timeoutMs = n;
      }
      const res = runHealthChecks({ cwd: runCwd, timeoutMs, format: fmtRaw });
      if (!res.ok) emit(res, 1);
      if (res.format === "md") {
        process.stdout.write(res.markdown);
        process.exit(0);
      }
      emit(res.report, 0);
    }

    if (sub === "open") {
      assertAllowed(new Set(["cwd", "state-dir", "cycle", "owner"]));
      const hCwd = reqNonEmpty("cwd") ?? process.cwd();
      const hState = reqNonEmpty("state-dir");
      const cycleId = reqNonEmpty("cycle");
      if (!cycleId) emit({ ok: false, error: "missing-required:--cycle" }, 2);
      emit(
        openHealthCycle({
          cwd: hCwd,
          cycleId,
          owner: reqNonEmpty("owner"),
          stateDir: hState,
        }),
      );
    }

    if (sub === "finding") {
      assertAllowed(
        new Set([
          "cwd",
          "state-dir",
          "cycle",
          "class",
          "summary",
          "blocker",
          "owner",
          "event",
          "target",
          "affected-version",
          "task",
          "sample",
          "coverage",
        ]),
      );
      const hCwd = reqNonEmpty("cwd") ?? process.cwd();
      const hState = reqNonEmpty("state-dir");
      const cycleId = reqNonEmpty("cycle");
      const issueClass = reqNonEmpty("class");
      const summary = reqNonEmpty("summary");
      if (!cycleId || !issueClass || !summary) {
        emit(
          {
            ok: false,
            error: "missing-required: --cycle, --class, and --summary",
          },
          2,
        );
      }
      emit(
        recordHealthFinding({
          cwd: hCwd,
          cycleId,
          issueClass,
          summary,
          isBlocker: reqBool("blocker"),
          owner: reqNonEmpty("owner"),
          eventId: reqNonEmpty("event"),
          target: reqNonEmpty("target"),
          affectedVersion: reqNonEmpty("affected-version"),
          taskId: reqNonEmpty("task"),
          sample: reqNonEmpty("sample"),
          coverage: reqNonEmpty("coverage"),
          stateDir: hState,
        }),
      );
    }

    if (sub === "prevent") {
      assertAllowed(
        new Set([
          "cwd",
          "state-dir",
          "class",
          "kind",
          "ref",
          "manual-step",
          "measure",
          "expect-revision",
          "target",
          "owner",
          "review-at",
          "task",
          "state",
          "proof",
          "cycle",
        ]),
      );
      const hCwd = reqNonEmpty("cwd") ?? process.cwd();
      const hState = reqNonEmpty("state-dir");
      const issueClass = reqNonEmpty("class");
      const kindRaw = reqNonEmpty("kind");
      const ref = reqNonEmpty("ref");
      if (!issueClass || !kindRaw || !ref) {
        emit(
          { ok: false, error: "missing-required: --class, --kind, and --ref" },
          2,
        );
      }
      if (kindRaw !== "auto-ticket" && kindRaw !== "non-automatable") {
        emit(
          {
            ok: false,
            error: "invalid-kind: use auto-ticket|non-automatable",
          },
          2,
        );
      }
      const manualStep = reqNonEmpty("manual-step");
      if (kindRaw === "non-automatable" && !manualStep) {
        emit(
          {
            ok: false,
            error: "missing-required:--manual-step-for-non-automatable",
          },
          2,
        );
      }
      const expected = reqNonEmpty("expect-revision");
      if (expected !== undefined && !/^(0|[1-9]\d*)$/.test(expected))
        emit({ ok: false, error: "invalid-expected-revision" }, 2);
      const proof = reqNonEmpty("proof");
      emit(
        registerHealthPrevention({
          cwd: hCwd,
          issueClass,
          kind: kindRaw,
          ref,
          manualStep,
          measureId: reqNonEmpty("measure"),
          expectRevision: expected === undefined ? undefined : Number(expected),
          target: reqNonEmpty("target"),
          owner: reqNonEmpty("owner"),
          reviewAt: reqNonEmpty("review-at"),
          taskId: reqNonEmpty("task"),
          state: reqNonEmpty("state"),
          proof: proof === undefined ? undefined : parseUniqueJson(proof),
          cycleId: reqNonEmpty("cycle"),
          stateDir: hState,
        }),
      );
    }

    if (sub === "resolve") {
      assertAllowed(
        new Set([
          "cwd",
          "state-dir",
          "cycle",
          "finding",
          "all-blockers",
          "evidence",
        ]),
      );
      const hCwd = reqNonEmpty("cwd") ?? process.cwd();
      const hState = reqNonEmpty("state-dir");
      const cycleId = reqNonEmpty("cycle");
      const findingId = reqNonEmpty("finding");
      const allBlockers = reqBool("all-blockers");
      const evidence = reqNonEmpty("evidence");
      if (!cycleId || !evidence) {
        emit(
          { ok: false, error: "missing-required: --cycle and --evidence" },
          2,
        );
      }
      if ((findingId && allBlockers) || (!findingId && !allBlockers)) {
        emit(
          {
            ok: false,
            error: "specify-exactly-one-of: --finding <id> or --all-blockers",
          },
          2,
        );
      }
      emit(
        resolveHealthFindings({
          cwd: hCwd,
          cycleId,
          findingId,
          allBlockers,
          evidence,
          stateDir: hState,
        }),
      );
    }

    if (sub === "close") {
      assertAllowed(new Set(["cwd", "state-dir", "cycle"]));
      const hCwd = reqNonEmpty("cwd") ?? process.cwd();
      const hState = reqNonEmpty("state-dir");
      const cycleId = reqNonEmpty("cycle");
      if (!cycleId) emit({ ok: false, error: "missing-required:--cycle" }, 2);
      emit(closeHealthCycle({ cwd: hCwd, cycleId, stateDir: hState }));
    }

    if (sub === "status") {
      assertAllowed(new Set(["cwd", "state-dir", "cycle", "format"]));
      const hCwd = reqNonEmpty("cwd") ?? process.cwd();
      const hState = reqNonEmpty("state-dir");
      const fmtRaw = reqNonEmpty("format") ?? "json";
      if (fmtRaw !== "json" && fmtRaw !== "md") {
        emit({ ok: false, error: "invalid-format: use json|md" }, 2);
      }
      const res = getHealthStatus({
        cwd: hCwd,
        cycleId: reqNonEmpty("cycle"),
        format: fmtRaw,
        stateDir: hState,
      });
      if (!res.ok) emit(res, 1);
      if (res.format === "md") {
        process.stdout.write(res.markdown);
        process.exit(0);
      }
      emit(res.report, 0);
    }

    emit(
      {
        ok: false,
        error:
          "usage: dn health <run|open|finding|prevent|resolve|close|status|feedback>",
      },
      2,
    );
  }
  case "report": {
    assertMaxPositional(positional, 2);
    if (sub === "check") {
      assertAllowedFlags(
        flags,
        new Set([
          "cwd",
          "file",
          "task",
          "base",
          "stage",
          "state-dir",
          "require-pass",
        ]),
      );
      const f = optStrFlag(flags, "file");
      const rawJson = f === "-" ? readFileSync(0, "utf8") : undefined;
      const requirePass = optBoolFlag(flags, "require-pass");
      const result = checkDeliveryReport({
        cwd,
        stateDir,
        taskId: optStrFlag(flags, "task"),
        base: optStrFlag(flags, "base"),
        stage: optStrFlag(flags, "stage"),
        filePath: f === "-" ? undefined : f,
        rawJson,
      });
      emit(
        result,
        requirePass && result.deliveryVerdict !== "pass" ? 1 : undefined,
      );
    }
    emit({ ok: false, error: "usage: dn report check --file <path|->" }, 2);
  }
  case "hook": {
    assertMaxPositional(positional, 2);
    if (sub !== "pre-bash" && sub !== "post-bash" && sub !== "stop") {
      emit({ ok: false, error: "usage: dn hook <pre-bash|post-bash|stop>" }, 2);
    }
    assertAllowedFlags(flags, new Set(["cwd", "state-dir"]));
    if (sub === "stop") {
      emit(
        {
          ok: true,
          hook: "stop",
          note: "Run `dn report check --file <path|->` before final delivery.",
        },
        0,
      );
    }
    const stdinText = (() => {
      try {
        return readFileSync(0, "utf8");
      } catch {
        return "";
      }
    })();
    const payload = stdinText.trim()
      ? (() => {
          try {
            return JSON.parse(stdinText);
          } catch {
            return {};
          }
        })()
      : {};
    const bashCmd = String(payload?.tool_input?.command ?? "");
    if (sub === "pre-bash") {
      const blocked =
        /\bgit\s+(push\s+(--force|-f)|reset\s+--hard|commit\s+(--no-verify|--amend))|\b(sudo|npx|bunx)\b/.test(
          bashCmd,
        );
      if (blocked)
        emit(
          { ok: false, hook: "pre-bash", blocked: true, command: bashCmd },
          2,
        );
      emit({ ok: true, hook: "pre-bash", blocked: false }, 0);
    }
    if (sub === "post-bash") {
      const db = openStateDb(cwd, stateDir);
      try {
        db.query(
          `INSERT INTO hook_logs (hook, command, exit_code, created_at) VALUES ('post-bash', ?1, ?2, ?3)`,
        ).run(
          bashCmd.slice(0, 200),
          Number(payload?.tool_response?.exitCode ?? 0),
          new Date().toISOString(),
        );
      } finally {
        db.close();
      }
      emit({ ok: true, hook: "post-bash" }, 0);
    }
    emit({ ok: false, error: "usage: dn hook <pre-bash|post-bash|stop>" }, 2);
  }
  default:
    emit(
      {
        ok: false,
        error:
          "usage: dn <init|audit|route|explain|candidate|review|guard|gate|budget|handoff|health|report|hook|capabilities>",
        version: VERSION,
      },
      2,
    );
}
