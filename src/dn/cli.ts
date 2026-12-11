#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import specIr from "../../spec/generated/spec.json";
import { runGitTestGuard } from "../guard/test-guard.ts";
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
  gateCommit,
  gateIntegrate,
  gatePush,
  loadProjectConfig,
} from "./gates.ts";
import { createHandoff } from "./handoff.ts";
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
import { checkDeliveryReport } from "./report.ts";
import {
  handoffReview,
  openReview,
  pinCandidate,
  signReview,
} from "./review.ts";
import { evaluateRoute } from "./route.ts";
import { openStateDb } from "./state.ts";

const VERSION = "1.4.0";

function parseFlags(args: string[]): {
  positional: string[];
  flags: Record<string, string | boolean>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function strFlag(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function emit(obj: unknown, exitCode?: number): never {
  console.log(JSON.stringify(obj));
  const ok =
    typeof obj === "object" && obj !== null && "ok" in obj
      ? Boolean((obj as { ok: unknown }).ok)
      : true;
  process.exit(exitCode ?? (ok ? 0 : 1));
}

const { positional, flags } = parseFlags(process.argv.slice(2));
const cwd = strFlag(flags, "cwd") ?? process.cwd();
const stateDir = strFlag(flags, "state-dir");

if (flags.version || positional[0] === "--version") {
  emit({ ok: true, version: VERSION });
}

const [cmd, sub] = positional;

switch (cmd) {
  case "init": {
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
    emit(
      initProjectHarness({
        cwd,
        commitCmd: strFlag(flags, "commit"),
        fixCmd: strFlag(flags, "fix"),
        quickCmd: strFlag(flags, "quick"),
        fullCmd: strFlag(flags, "full"),
        allowFile: strFlag(flags, "allow"),
        roles: hasRoles ? roles : undefined,
        dnBin: strFlag(flags, "dn-bin"),
        installHooks: !Boolean(flags["no-hooks"]),
        force: Boolean(flags.force),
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
    const res = evaluateRoute({
      cwd,
      task: strFlag(flags, "task") ?? "",
      known: flags.unknown ? false : true,
      reversible: flags.irreversible ? false : true,
      bounded: flags.unbounded ? false : true,
      contractChange: Boolean(flags.contract),
      coreProduct: Boolean(flags["core-product"]),
      guaranteeChange: Boolean(flags.guarantee),
      diffBase: strFlag(flags, "diff-base"),
    });
    emit(res);
  }
  case "candidate": {
    if (sub === "pin") {
      emit(
        pinCandidate({
          cwd,
          authorSession: strFlag(flags, "author") ?? "",
          stateDir,
        }),
      );
    }
    emit({ ok: false, error: "usage: dn candidate pin --author <session>" }, 2);
  }
  case "review": {
    if (sub === "open") {
      emit(
        openReview({
          cwd,
          candidateId: strFlag(flags, "candidate") ?? "",
          reviewerSession: strFlag(flags, "reviewer") ?? "",
          baseSha: strFlag(flags, "base"),
          stateDir,
        }),
      );
    }
    if (sub === "handoff") {
      emit(
        handoffReview({
          cwd,
          reviewId: strFlag(flags, "review") ?? "",
          reason:
            strFlag(flags, "reason") ?? "reviewer-edits-entered-candidate",
          stateDir,
        }),
      );
    }
    if (sub === "sign") {
      const verdict = (strFlag(flags, "verdict") ?? "").toUpperCase();
      if (verdict !== "PASS" && verdict !== "FAIL" && verdict !== "PENDING") {
        emit({ ok: false, error: "invalid-verdict: use PASS|FAIL|PENDING" }, 2);
      }
      const gapsRaw = strFlag(flags, "gaps");
      const gaps = gapsRaw
        ? gapsRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      emit(
        signReview({
          cwd,
          reviewId: strFlag(flags, "review") ?? "",
          reviewerSession: strFlag(flags, "reviewer") ?? "",
          verdict,
          gaps,
          reviewerAuthoredCode: Boolean(flags["reviewer-authored-code"]),
          stateDir,
        }),
      );
    }
    emit({ ok: false, error: "usage: dn review <open|handoff|sign>" }, 2);
  }
  case "guard": {
    if (sub === "tests") {
      const cfg = loadProjectConfig(cwd);
      const mode = flags.base ? "range" : "staged";
      const report = runGitTestGuard({
        cwd,
        mode,
        base: strFlag(flags, "base"),
        head: strFlag(flags, "head"),
        allowFile: strFlag(flags, "allow") ?? cfg?.allowFile,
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
    if (sub === "commit") emit(gateCommit({ cwd }));
    if (sub === "integrate")
      emit(
        gateIntegrate({
          cwd,
          base: strFlag(flags, "base") ?? "main",
          requireReview: Boolean(flags["require-review"]),
          stateDir,
        }),
      );
    if (sub === "push") {
      emit(
        gatePush({
          cwd,
          remote: strFlag(flags, "remote"),
          readbackRef: strFlag(flags, "readback-ref"),
          expectedSha: strFlag(flags, "expected-sha"),
          stateDir,
        }),
      );
    }
    emit({ ok: false, error: "usage: dn gate <commit|integrate|push>" }, 2);
  }
  case "budget": {
    const taskId = strFlag(flags, "task") ?? "";
    if (sub === "init") {
      emit(
        initBudget({
          cwd,
          taskId,
          cap: Number(strFlag(flags, "cap") ?? "0"),
          authorized:
            strFlag(flags, "authorized") === "1" || flags.authorized === true,
          stateDir,
        }),
      );
    }
    if (sub === "topup") {
      emit(
        topupBudget({
          cwd,
          taskId,
          amount: Number(strFlag(flags, "amount") ?? "0"),
          eventId: strFlag(flags, "id") ?? "",
          stateDir,
        }),
      );
    }
    if (sub === "grant") {
      emit(
        grantBudgetAuthority({
          cwd,
          taskId,
          eventId: strFlag(flags, "id") ?? "",
          stateDir,
        }),
      );
    }
    if (sub === "reserve") {
      emit(
        reserveBudget({
          cwd,
          taskId,
          cause: strFlag(flags, "cause") ?? "",
          opId: strFlag(flags, "op") ?? "",
          cost: Number(strFlag(flags, "cost") ?? "1"),
          stateDir,
        }),
      );
    }
    if (sub === "settle") {
      const status = strFlag(flags, "status");
      if (status !== "closed" && status !== "paused") {
        emit({ ok: false, error: "status must be closed|paused" }, 2);
      }
      emit(
        settleBudget({
          cwd,
          taskId,
          cause: strFlag(flags, "cause") ?? "",
          status,
          stateDir,
        }),
      );
    }
    if (sub === "check") emit(checkBudget({ cwd, taskId, stateDir }));
    emit(
      {
        ok: false,
        error: "usage: dn budget <init|topup|grant|reserve|settle|check>",
      },
      2,
    );
  }
  case "handoff": {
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
    if (!sub || positional.length !== 2) {
      emit(
        {
          ok: false,
          error:
            "usage: dn health <run|open|finding|prevent|resolve|close|status>",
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
      emit(
        registerHealthPrevention({
          cwd: hCwd,
          issueClass,
          kind: kindRaw,
          ref,
          manualStep,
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
          "usage: dn health <run|open|finding|prevent|resolve|close|status>",
      },
      2,
    );
  }
  case "report": {
    if (sub === "check") {
      const f = strFlag(flags, "file");
      const rawJson = f === "-" ? readFileSync(0, "utf8") : undefined;
      emit(
        checkDeliveryReport({
          cwd,
          filePath: f === "-" ? undefined : f,
          rawJson,
        }),
      );
    }
    emit({ ok: false, error: "usage: dn report check --file <path|->" }, 2);
  }
  case "hook": {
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
    if (sub === "stop") {
      emit(
        {
          ok: true,
          hook: "stop",
          note: "Run `dn report check` before final delivery.",
        },
        0,
      );
    }
    emit({ ok: false, error: "usage: dn hook <pre-bash|post-bash|stop>" }, 2);
  }
  default:
    emit(
      {
        ok: false,
        error:
          "usage: dn <init|audit|route|explain|candidate|review|guard|gate|budget|handoff|health|report|hook>",
        version: VERSION,
      },
      2,
    );
}
