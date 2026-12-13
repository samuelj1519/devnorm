import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

type Handoff = {
  line: number;
  taskId: string;
  action: string | null;
  planStatus: string | null;
  prior: string | null;
};
type Usage = {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens?: number;
  cache_write_input_tokens?: number;
};

const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const text = (value: unknown) => (typeof value === "string" ? value : null);

export function parse(line: string) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function shellText(command: string) {
  return command.replace(/^\/bin\/(?:zsh|bash|sh) -l?c (["'])(.*)\1$/s, "$2");
}

// Triage hints only. A shell event can represent multiple commands.
function hints(
  command: string,
  output: string,
  exit: number | null,
  line: number,
  handoffs: Handoff[],
) {
  const tags = new Set<string>();
  if (/\b(ls|rg|grep|shasum|file|head|tail|sed)\b|--help/.test(command))
    tags.add("explore");
  if (/\bmock\.module\b/.test(command)) tags.add("mock");
  if (/\bsqlite3\b/.test(command)) tags.add("sqlite");
  if (Buffer.byteLength(output) > 65536) tags.add("large-output");
  const shell = shellText(command);
  const rows = output
    .split("\n")
    .filter((s) => s.startsWith("{"))
    .map(parse);
  const retry =
    exit === 2 &&
    rows.length === 2 &&
    rows[1]?.error === "incomplete-route-facts" &&
    /^[^;&\n]+ capabilities [^;&\n]+ && [^\n;&]+ route /.test(shell);
  const invoke =
    /^(?:bun\s+(?:--no-install\s+)?)?["']?(?:[^\s"']*\/dn|dn|\$DN)["']?\s+(handoff|route|capabilities)\s+(.+)$/;
  for (const segment of shell.split(/&&|;|\n/)) {
    const match = invoke.exec(segment.trim());
    if (!match || segment.includes("--help")) continue;
    const [, op, flags = ""] = match;
    const taskId = flags.match(
      /(?:^|\s)--task(?:\s+|=)["']?([^\s"']+)["']?(?:\s|$)/,
    )?.[1];
    for (const row of rows) {
      if (op === "route" && row?.error === "incomplete-route-facts")
        tags.add("missing-facts");
      if (
        row?.ok !== true ||
        (exit !== 0 && !(retry && op === "capabilities" && row === rows[0]))
      )
        continue;
      if (
        op === "capabilities" &&
        /(?:^|\s)--expect[=\s]\S/.test(flags) &&
        /^[a-f0-9]{64}$/.test(row.dnBinarySha256) &&
        Array.isArray(row.operations)
      )
        tags.add("checked");
      if (
        op === "route" &&
        ["direct", "formal"].includes(row.class) &&
        typeof row.taskRoutePersisted === "boolean"
      )
        tags.add("route:" + row.class);
      if (op !== "handoff" || !taskId || row.taskId !== taskId) continue;
      const r = row.resume;
      if (!row.repo || !row.generatedAt || (r && r.taskId !== taskId)) continue;
      tags.add("handoff");
      if (
        Array.isArray(r?.missing) &&
        r.missing.includes("unknown-task:" + taskId)
      )
        tags.add("unknown-task");
      handoffs.push({
        line,
        taskId,
        action: text(r?.action),
        planStatus: text(r?.planStatus),
        prior: text(r?.priorReview?.verdict),
      });
      break;
    }
  }
  return [...tags];
}

export function summarize(jsonl: string, times?: number[]) {
  const rows = jsonl.trimEnd().split("\n");
  const handoffs: Handoff[] = [],
    gaps: string[] = [],
    events = [];
  const starts = new Map<string, number>();
  const finished = new Set<string>();
  let usage: Usage | null = null,
    final: string | null = null,
    turns = 0;
  if (
    !Array.isArray(times) ||
    times.length !== rows.length ||
    !times.every((v, i, a) => Number.isFinite(v) && v >= (a[i - 1] ?? 0))
  ) {
    times = undefined;
    gaps.push("missing-times");
  }
  for (const [i, raw] of rows.entries()) {
    const entry = parse(raw),
      line = i + 1;
    if (!entry?.type) {
      gaps.push("invalid-line:" + line);
      continue;
    }
    if (entry.type === "turn.completed") {
      const u = entry.usage;
      if (
        ++turns === 1 &&
        u &&
        [u.input_tokens, u.cached_input_tokens, u.output_tokens].every(count) &&
        u.cached_input_tokens <= u.input_tokens
      )
        usage = u;
      else usage = null;
    }
    const { type: event, item } = entry;
    if (
      event === "turn.failed" ||
      event === "error" ||
      (turns && event !== "turn.completed")
    )
      gaps.push("unexpected-event:" + line);
    if (!item) continue;
    const { type, id, exit_code: code } = item;
    const complete = event === "item.completed";
    if (complete && type === "agent_message" && item.phase === "final_answer")
      final = text(item.text);
    if (type !== "command_execution" && type !== "file_change") continue;
    if (typeof id !== "string") {
      gaps.push("missing-id:" + line);
      continue;
    }
    if (event === "item.started") {
      if (starts.has(id) || finished.has(id))
        gaps.push("duplicate-start:" + id);
      starts.set(id, line);
    }
    if (!complete) continue;
    const startLine = starts.get(id) ?? null;
    finished.add(id);
    starts.delete(id);
    if (!startLine) gaps.push("missing-start:" + id);
    else {
      const first = parse(rows[startLine - 1]!).item;
      if (
        first.type !== type ||
        (first.command && first.command !== item.command) ||
        (first.changes &&
          JSON.stringify(first.changes) !== JSON.stringify(item.changes))
      )
        gaps.push("mismatched-start:" + id);
    }
    const command = text(item.command),
      output = text(item.aggregated_output);
    const exit: number | null = Number.isInteger(code) ? code : null;
    const cmd = type === "command_execution";
    if (cmd && (exit === null || output === null || !command))
      gaps.push("incomplete-command:" + id);
    events.push({
      id,
      type,
      startLine,
      line,
      startMs: startLine ? (times?.[startLine - 1] ?? null) : null,
      endMs: times?.[i] ?? null,
      bytes: output === null ? null : Buffer.byteLength(output),
      exit,
      tags: command ? hints(command, output ?? "", exit, line, handoffs) : [],
    });
  }
  for (const id of starts.keys()) gaps.push("missing-end:" + id);
  if (!usage) gaps.push("missing-usage");
  if (!final) gaps.push("missing-final");
  return { usage, final, events, handoffs, gaps };
}

if (import.meta.main) {
  if (process.argv.length < 3) throw Error("usage: trace.ts DIR [DIR...]");
  for (const dir of process.argv.slice(2)) {
    const times = join(dir, "times.json");
    const result = summarize(
      readFileSync(join(dir, "trace.jsonl"), "utf8"),
      existsSync(times) ? parse(readFileSync(times, "utf8")) : undefined,
    );
    console.log(JSON.stringify({ dir: basename(dir), ...result }));
  }
}
