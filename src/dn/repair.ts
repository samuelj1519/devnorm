import type { Database } from "bun:sqlite";
import { z } from "zod";
import { parseUniqueJson } from "./plan.ts";

const id = z
  .string()
  .min(1)
  .refine(
    (s) => s.isWellFormed() && s === s.trim() && !/[\x00-\x1f\x7f]/.test(s),
  );
const repairSchema = z.strictObject({
  taskId: id,
  behavior: id,
  hypothesis: id,
  attempt: id,
  candidate: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  result: z.enum(["failed", "recovered", "environment", "inconclusive"]),
});
export type Repair = z.infer<typeof repairSchema>;

export function parseRepair(raw: string, taskId: string) {
  const fact = repairSchema.safeParse(parseUniqueJson(raw));
  if (!fact.success) throw new Error("invalid-repair-fact");
  if (fact.data.taskId !== taskId) throw new Error("repair-task-mismatch");
  return fact.data;
}

export function repairHistory(db: Database, taskId: string) {
  return db
    .query(
      "SELECT task_id AS taskId,behavior,hypothesis,attempt,candidate,result FROM repair_attempts WHERE task_id=? ORDER BY seq",
    )
    .all(taskId) as Repair[];
}

function confirmed(row: Repair) {
  return row.result === "failed" || row.result === "recovered";
}

export function checkRepair(rows: Repair[], next: Repair) {
  const previous = rows.find((row) => row.attempt === next.attempt);
  if (previous)
    return previous.behavior === next.behavior &&
      previous.hypothesis === next.hypothesis &&
      previous.candidate === next.candidate &&
      previous.result === next.result
      ? "replay"
      : "repair-attempt-conflict";
  if (confirmed(next)) {
    const prior = rows.find(
      (row) =>
        confirmed(row) &&
        row.behavior === next.behavior &&
        row.candidate === next.candidate,
    );
    if (
      prior &&
      (prior.result !== next.result || prior.hypothesis !== next.hypothesis)
    )
      return "repair-candidate-conflict";
  }
  return "record";
}

export function recordRepair(db: Database, row: Repair) {
  db.query(
    "INSERT INTO repair_attempts(task_id,behavior,hypothesis,attempt,candidate,result) VALUES(?,?,?,?,?,?)",
  ).run(
    row.taskId,
    row.behavior,
    row.hypothesis,
    row.attempt,
    row.candidate,
    row.result,
  );
}

export function summarizeRepairs(rows: Repair[]) {
  const latest = rows.at(-1);
  if (!latest) return;
  const seen = new Set<string>();
  const groups = new Map<string, Map<string, number>>();
  let escalations = 0;
  for (const row of rows) {
    if (!confirmed(row)) continue;
    const key = JSON.stringify([row.behavior, row.candidate]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.result === "recovered") {
      groups.delete(row.behavior);
      continue;
    }
    const group = groups.get(row.behavior) ?? new Map<string, number>();
    groups.set(row.behavior, group);
    const count = (group.get(row.hypothesis) ?? 0) + 1;
    group.set(row.hypothesis, count);
    if (count === 2) escalations++;
  }
  const active = [...groups].flatMap(([behavior, group]) =>
    [...group].map(([hypothesis, failedAttempts]) => ({
      behavior,
      hypothesis,
      failedAttempts,
    })),
  );
  return { latest, active, escalations };
}
