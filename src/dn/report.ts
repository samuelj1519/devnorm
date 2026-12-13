import { readSession } from "./handoff.ts";
import { layers } from "./resume.ts";
import {
  evaluateDelivery,
  type DeliverySubject,
  type Route,
} from "./delivery.ts";
import { checkAcceptance, RunSchema } from "./acceptance.ts";
import { parseUniqueJson, StageSchema } from "./plan.ts";
import { registeredProject } from "./state.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { git } from "../shared/git.ts";
import { loadProjectConfig, mergeTreeFor } from "./gates.ts";

const HOOK_MARKER = "# devnorm-managed-hook";

const DeliveryReportSchema = z.object({
  headSha: z.string().regex(/^[0-9a-f]{7,40}$/),
  verified: z.array(
    z.object({
      check: z.string().min(1),
      exit: z.number().int(),
    }),
  ),
  gaps: z.array(z.string()),
  unrun: z.array(z.string()),
  uncovered: z.array(z.string()).optional(),
  runs: z.array(RunSchema).optional(),
});

export function reportHelp(cwd: string) {
  const headSha =
    git(["rev-parse", "--verify", "HEAD"], { cwd }).stdout.trim() || "0000000";
  const minimal = DeliveryReportSchema.parse({
    headSha,
    verified: [{ check: "smoke", exit: 0 }],
    gaps: [],
    unrun: [],
  });
  return {
    ok: true,
    usage:
      "dn report check --file <path|-> [--task T1] [--stage candidate|combination|activation|userTask|benefit] [--base SHA] [--require-pass] [--cwd DIR] [--state-dir DIR]",
    minimal,
    pending: DeliveryReportSchema.parse({
      headSha,
      verified: [],
      gaps: [],
      unrun: ["smoke"],
    }),
    planSet: {
      note: "Use --task and add runs to the report. Only the selected stage counts (default candidate). Use the exact route, commit and tree. For combination add baseSha and use the merged tree. Check actual adoption separately.",
      behaviors:
        "Optional plan-set behaviors map an id to mandatory check IDs in the same stage and target. See acceptance.behaviors for their results and gaps. All other mandatory checks still count.",
      results:
        "Use passed, failed, error (verifier failed after launch), or not_run (never started). A planned rejection needs the exact observed reason. Mandatory checks each need one direct result. Indirect and reused evidence leave them pending.",
      runs: [
        RunSchema.parse({
          task: "T1",
          routeRevision: 1,
          planSha256: "a".repeat(64),
          headSha: headSha.padEnd(40, "0"),
          stage: "candidate",
          tree: "b".repeat(40),
          target: "browser",
          artifact: "c".repeat(64),
          entry: "self-test",
          environment: "mac",
          fixture: "checkout",
          actor: "R",
          evidence: "log.txt",
          source: "direct",
          results: [
            {
              id: "V03",
              assertion: "browser ready",
              status: "not_run",
              observed: "browser unavailable",
            },
          ],
        }),
      ],
    },
    note: "Replace the sample with actual results for HEAD. Without managed hooks include uncovered or unrun. Valid pending reports exit 0 by default. --require-pass exits 0 only for deliveryVerdict=pass. Check target receipts separately.",
  };
}

function detectActualGitHooks(cwd: string): boolean | null {
  const rev = git(["rev-parse", "--git-path", "hooks"], { cwd });
  if (rev.code !== 0 || !rev.stdout.trim()) return null;
  const raw = rev.stdout.trim();
  const hooksDir = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  for (const name of ["pre-commit", "pre-push"]) {
    const p = path.join(hooksDir, name);
    if (!existsSync(p)) return false;
    try {
      const st = statSync(p);
      if (!st.isFile() || (st.mode & 0o111) === 0) return false;
      if (!readFileSync(p, "utf8").includes(HOOK_MARKER)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function checkDeliveryReport(opts: {
  cwd: string;
  taskId?: string | undefined;
  base?: string | undefined;
  stage?: string | undefined;
  stateDir?: string | undefined;
  filePath?: string | undefined;
  rawJson?: string | undefined;
}) {
  const raw =
    opts.rawJson ?? (opts.filePath ? readFileSync(opts.filePath, "utf8") : "");
  if (!raw.trim()) {
    return {
      ok: false,
      schemaValid: false,
      gate: "report",
      fail: ["empty-report-input"],
    };
  }
  let parsed: z.infer<typeof DeliveryReportSchema>;
  let stage: z.infer<typeof StageSchema> | undefined;
  try {
    stage = StageSchema.optional().parse(opts.stage);
    parsed = DeliveryReportSchema.parse(parseUniqueJson(raw));
  } catch (err) {
    return {
      ok: false,
      schemaValid: false,
      gate: "report",
      fail: [`schema-error: ${String(err)}`],
    };
  }

  const fail: string[] = [];
  const cfg = loadProjectConfig(opts.cwd);
  const uncovered = parsed.uncovered ?? [];

  // In a Git repo, derive hook status from real executable DevNorm hooks on disk (not stale tracked config booleans)
  const actualGitHooks = detectActualGitHooks(opts.cwd);
  const hooksEffective =
    actualGitHooks === null ? Boolean(cfg?.hooksInstalled) : actualGitHooks;

  // C-Harness-State-Fallback: when hooks are unavailable/unconfigured, report MUST explicitly record `uncovered`
  if (!hooksEffective) {
    if (uncovered.length === 0 && parsed.unrun.length === 0) {
      fail.push(
        "hooks-not-installed: report must explicitly list uncovered/unrun host checks (never silent pass)",
      );
    }
  }

  // Verify headSha matches current repository HEAD when inside a Git repo with a commit
  let headMatches: boolean | null = null;
  const headProbe = git(["rev-parse", "--verify", "HEAD"], { cwd: opts.cwd });
  if (headProbe.code === 0 && headProbe.stdout.trim()) {
    const actualHead = headProbe.stdout.trim();
    headMatches = actualHead.startsWith(parsed.headSha);
    if (!headMatches) {
      fail.push(
        `stale-head-sha: report headSha=${parsed.headSha} does not match current HEAD=${actualHead}`,
      );
    }
  }

  // Non-zero verified checks MUST fail delivery while keeping `schemaValid: true` and `deliveryVerdict: "fail"`
  const failedChecks = parsed.verified.filter((v) => v.exit !== 0);
  for (const fc of failedChecks) {
    fail.push(`failed-verified-check:${fc.check}(exit=${fc.exit})`);
  }

  const missing = [...parsed.unrun, ...uncovered];
  let subject: DeliverySubject | undefined;
  let acceptance: ReturnType<typeof checkAcceptance>;
  if (headMatches === null) missing.push("head-unavailable");
  function checkLegacyCoverage() {
    if (!parsed.verified.length && !parsed.unrun.length && !uncovered.length)
      fail.push(
        "empty-verified-list: report must include verified checks or declare unrun/uncovered",
      );
  }
  function resolveSubject(ref: string | null, route: Route | null = null) {
    if (!headMatches) {
      checkLegacyCoverage();
      return;
    }
    const actualHead = headProbe.stdout.trim();
    const target = opts.base ?? ref;
    const base =
      target &&
      git(["rev-parse", "--verify", target + "^{commit}"], {
        cwd: opts.cwd,
      }).stdout.trim();
    if (opts.base && !base) missing.push("unknown-report-base:" + opts.base);
    else if (opts.taskId && !base) missing.push("verify-target-base");
    const tree = git(["rev-parse", "--verify", actualHead + "^{tree}"], {
      cwd: opts.cwd,
    }).stdout.trim();
    let combinedTree: string | undefined;
    if (base && (base !== actualHead || stage === "combination")) {
      const merged = mergeTreeFor(opts.cwd, base, actualHead);
      if ("error" in merged) missing.push(merged.error);
      else combinedTree = merged.tree;
    }
    subject = {
      combinedTree,
      cwd: opts.cwd,
      candidateHeadSha: actualHead,
      candidateTree: tree,
      baseSha: base || null,
      explicitTaskId: opts.taskId,
      stateDir: opts.stateDir,
    };
    acceptance = checkAcceptance(
      subject,
      route,
      stage,
      parsed.runs,
      fail,
      missing,
    );
    if (!acceptance) checkLegacyCoverage();
    else for (const gap of parsed.gaps) missing.push("unclassified-gap:" + gap);
    return subject;
  }
  if (!opts.taskId) resolveSubject("main");
  const session = opts.taskId
    ? readSession(
        opts.cwd,
        opts.stateDir,
        opts.taskId,
        headProbe.stdout.trim() || null,
        { resolveSubject, failures: fail, missing },
      )
    : null;
  if (session?.stateStore.error) missing.push(session.stateStore.error);
  const resume = session?.resume ?? null;
  const evidence = resume?.evidence ?? (subject && evaluateDelivery(subject));
  if (evidence) {
    fail.push(...evidence.failures);
    missing.push(...evidence.missing);
    if (!opts.taskId && evidence.planSets.length)
      missing.push(
        "report-requires-task: specify --task for plan-set tasks " +
          evidence.planSets.join(","),
      );
  }
  if (resume?.planSource?.startsWith("set:") && resume.planStatus !== "matched")
    missing.push("working-plan-" + resume.planStatus + ":" + resume.taskId);
  const deliveryVerdict: "pass" | "fail" | "pending" =
    fail.length > 0 ? "fail" : missing.length > 0 ? "pending" : "pass";

  return {
    ok: fail.length === 0,
    schemaValid: true,
    deliveryVerdict,
    layers: layers(
      resume,
      stage && stage !== "candidate" ? "unknown" : deliveryVerdict,
    ),
    acceptance,
    resume: resume && { ...resume, evidence: undefined },
    stateStore: session?.stateStore,
    missing,
    evidence,
    ledger:
      registeredProject(opts.cwd) ?? "unregistered: no cross-clone coverage",
    gate: "report",
    headSha: parsed.headSha,
    headMatches,
    hooksActuallyInstalled: actualGitHooks,
    verifiedCount: parsed.verified.length,
    failedChecksCount: failedChecks.length,
    gapsCount: parsed.gaps.length,
    unrunCount: parsed.unrun.length,
    fail,
  };
}
