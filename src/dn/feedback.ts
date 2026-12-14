import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readableTaskSchema, resolveStateDir } from "./state.ts";

// Never project user text, internal identifiers or database errors.
export function draftFeedback(
  cwd: string,
  stateDir: string | undefined,
  finding: string | undefined,
  dnVersion: string,
  kitVersion: string | null,
) {
  let observation: { blocking: boolean; resolved: boolean } | undefined;
  if (finding) {
    try {
      const db = new Database(
        join(resolveStateDir(cwd, stateDir), "state.sqlite"),
        { readonly: true },
      );
      try {
        const match = db.transaction(() => {
          const version = db
            .query<{ user_version: number }, []>("PRAGMA user_version")
            .get();
          if (!readableTaskSchema(version?.user_version))
            return "unsupported-ledger: use the matching Kit";
          const row = db
            .query<{ is_blocker: number; resolved: number }, [string]>(
              "SELECT is_blocker,resolved FROM health_findings WHERE id=?",
            )
            .get(finding);
          if (!row) return "finding-not-found: check the ID in health status";
          observation = {
            blocking: row.is_blocker === 1,
            resolved: row.resolved === 1,
          };
        })();
        if (match) return { ok: false as const, error: match };
      } finally {
        db.close();
      }
    } catch {
      return {
        ok: false as const,
        error:
          "ledger-unavailable: check project, permissions and ledger version",
      };
    }
  }
  const draft = {
    formatVersion: 1,
    id: randomUUID(),
    revision: 1,
    type: finding ? "defect" : "practice",
    kitVersion,
    dnVersion,
    ...observation,
    context: "",
    expected: "",
    observed: "",
    scope: "",
    proposal: "",
    evidence: "",
    cost: "",
    unknowns: "",
  };
  return { ok: true as const, draft };
}

export function feedbackMarkdown(
  d: Extract<ReturnType<typeof draftFeedback>, { ok: true }>["draft"],
) {
  return [
    "# DevNorm Feedback · local draft",
    "",
    "Replace prompts with synthetic examples. Remove private details. Share only an explicitly approved copy. Report security issues privately.",
    "",
    ...Object.entries(d).map(
      ([k, v]) =>
        "- " +
        k +
        " · " +
        (v === null
          ? "unknown"
          : v === ""
            ? "<fill or mark unknown>"
            : String(v)),
    ),
    "",
  ].join("\n");
}
