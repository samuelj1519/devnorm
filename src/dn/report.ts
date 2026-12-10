import { readFileSync } from "node:fs";
import { z } from "zod";
import { loadProjectConfig } from "./gates.ts";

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
});

export function checkDeliveryReport(opts: {
  cwd: string;
  filePath?: string | undefined;
  rawJson?: string | undefined;
}) {
  const raw =
    opts.rawJson ?? (opts.filePath ? readFileSync(opts.filePath, "utf8") : "");
  if (!raw.trim()) {
    return { ok: false, gate: "report", fail: ["empty-report-input"] };
  }
  let parsed: z.infer<typeof DeliveryReportSchema>;
  try {
    parsed = DeliveryReportSchema.parse(JSON.parse(raw));
  } catch (err) {
    return {
      ok: false,
      gate: "report",
      fail: [`schema-error: ${String(err)}`],
    };
  }

  const fail: string[] = [];
  const cfg = loadProjectConfig(opts.cwd);
  // C-Harness-State-Fallback: when hooks are unavailable/unconfigured, report MUST explicitly record `uncovered`
  if (!cfg?.hooksInstalled) {
    const uncovered = parsed.uncovered ?? [];
    if (uncovered.length === 0 && parsed.unrun.length === 0) {
      fail.push(
        "hooks-not-installed: report must explicitly list uncovered/unrun host checks (never silent pass)",
      );
    }
  }

  return {
    ok: fail.length === 0,
    gate: "report",
    headSha: parsed.headSha,
    verifiedCount: parsed.verified.length,
    gapsCount: parsed.gaps.length,
    unrunCount: parsed.unrun.length,
    fail,
  };
}
