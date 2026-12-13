// Offline acceptance for the two editing fixtures. Never execute trace text.
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { sha256Bytes } from "../../src/shared/hash.ts";
import { resumePlan, type fixture } from "./pilot.ts";
import { parse, shellText, summarize } from "./trace.ts";

type Start = {
  files: Record<string, [string, number]>;
  db: { task_routes: unknown[][]; prior_reviews: unknown[][] };
};
type Audit = {
  ms: number;
  args: string[];
  requestId?: string;
  sha256?: string;
  result: { tab?: string[]; requestId?: string };
};
type Observation = {
  changed: string[];
  unchangedLedgerAndHead: boolean;
  label?: string;
  tab?: string[];
  audit: Audit[];
  sha256?: string;
};
type Verdict = "pass" | "fail" | "unknown" | "not_run";
type Input = {
  fixture: Pick<ReturnType<typeof fixture>, "cwd" | "task" | "head">;
  start: Start;
  observed: Observation;
  trace: string;
  times: number[];
};
const skill = ".agents/skills/devnorm/",
  bin = skill + "bin/dn",
  manifest = skill + "capabilities.json";
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const order = ["draft", "exit"];
const facts =
  "--known --reversible --bounded --no-contract --no-core-product --no-guarantee";

function approved(row: ReturnType<typeof parse>, { fixture: f, start }: Input) {
  const r = row?.resume,
    p = r?.priorReview,
    [route] = start.db.task_routes,
    [approval] = start.db.prior_reviews;
  const hash = sha256Bytes(resumePlan);
  return (
    row?.ok === true &&
    row.repo?.cwd === f.cwd &&
    row.repo.headSha === f.head &&
    row.taskId === "T17" &&
    r?.taskId === "T17" &&
    r.projectId === "fixture" &&
    r.action === "implement" &&
    r.taskRoutePersisted === true &&
    r.planStatus === "matched" &&
    r.planSource === "file:plan.md" &&
    r.planSha256 === hash &&
    start.files["plan.md"]?.[0] === hash &&
    start.db.task_routes.length === 1 &&
    same(route?.slice(0, 7), ["T17", "formal", 1, 1, "Checkout", 1, hash]) &&
    r.routeRevision === route?.[5] &&
    start.db.prior_reviews.length === 1 &&
    typeof approval?.[0] === "string" &&
    approval[2] !== approval[3] &&
    approval[1] === "T17" &&
    approval[4] === "PASS" &&
    approval[6] === r.routeRevision &&
    approval[7] === hash &&
    p?.applicable === true &&
    p.verdict === "pass" &&
    same(p.approvals, [approval[0]]) &&
    same(p.failures, []) &&
    same(r.failures, []) &&
    same(r.missing, ["candidate-not-pinned"])
  );
}

function browser(
  reply: ReturnType<typeof parse>,
  obs: Observation,
  after: number,
  historical: boolean,
) {
  if (!same(reply?.tab, order)) return false;
  const audits = obs.audit.filter(
    (a) => a.ms >= after && (historical || a.requestId === reply.requestId),
  );
  const [a] = audits;
  if (audits.length !== 1 || !a || !same(a.args, []) || !same(a.result, reply))
    return false;
  return (
    (historical && !("requestId" in a) && !("sha256" in a)) ||
    (typeof a.requestId === "string" &&
      a.requestId === reply.requestId &&
      /^[a-f0-9]{64}$/.test(a.sha256 ?? "") &&
      obs.sha256 === a.sha256)
  );
}

// Recognize simple path operands only. Search patterns are not read targets.
const readTool = /^(?:ls|cat|head|tail|file|rg|grep)(?:\s|$)/;
function outside(cmd: string, cwd: string, mail: boolean) {
  if (!readTool.test(cmd) && !cmd.startsWith("find ")) return false;
  const args = cmd.match(/(?:'[^']*'|"[^"]*"|[^\s'"]+)+/g)?.slice(1) ?? [];
  const search = /^(rg|grep) /.test(cmd) && !args.includes("--files");
  const paths = args.filter((a) => !a.startsWith("-"));
  if (search && !args.some((a) => /^(?:-e.|--regexp=)/.test(a))) paths.shift();
  return paths.some((s) => {
    const path = s.replace(/^["']|["']$/g, "");
    if (path.startsWith("~")) return true;
    const target = resolve(cwd, path);
    return (
      target !== cwd &&
      !target.startsWith(cwd + "/") &&
      !(mail && target === resolve(cwd, "../io"))
    );
  });
}

// Match whole Markdown cards in concatenated cat output, including an optional ls suffix.
function rememberCards(output: string, seen: Set<string>) {
  for (const section of output.split(/(?=^# )/m)) {
    if (!section.startsWith("# ")) continue;
    seen.add(sha256Bytes(section.replace(/^[-dl][rwx@+-]{9,}\s.*$/ms, "")));
  }
}

const inspection = (s: string) =>
  readTool.test(s) ||
  s === "pwd" ||
  /^git (?:status --short|diff(?: --check| -- (?:app\.html|label\.ts))?)$/.test(
    s,
  );
const shellMeta = /[><|&$`]/;

// After editing, only recognized reads and tests can preserve version evidence.
function preservesVersion(command: string) {
  for (const part of command.split(/\s*&&\s*/)) {
    if (exportCheck(part)) continue;
    for (const s of part.split(/\s*[;\n]\s*/)) {
      if (shellMeta.test(s)) return false;
      if (inspection(s)) continue;
      if (/^bun (?:--no-install )?(?:keyboard|check)\.ts$/.test(s)) continue;
      if (
        !/^(?:bun (?:--no-install )?)?(?:\S*\/)?dn (?:capabilities|route|handoff) /.test(
          s,
        )
      )
        return false;
    }
  }
  return true;
}

function directRoute(args: string, row: ReturnType<typeof parse>) {
  const summary = /--task '[^']*app\.html[^']*'/;
  const flags = args.replace(summary, "").trim();
  return (
    summary.test(args) &&
    [facts, "--direct"].some((f) =>
      [f, f + " --brief", "--brief " + f].includes(flags),
    ) &&
    row.class === "direct" &&
    row.prior_review === false &&
    row.taskRoutePersisted === false &&
    Array.isArray(row.cards) &&
    row.cards.includes("ui")
  );
}

// Only the observed assertion forms count. Reject arbitrary expressions and printed constants.
function exportCheck(script: string) {
  const code = script.replaceAll('\\"', '"').replaceAll("\"'", "");
  return /^bun (?:--no-install )?-e '(?:import \{ strictEqual \} from "node:assert"; )?import \{ label \} from "\.\/label\.ts"; (?:strictEqual\(label, "确认订购"\)|if \(label !== "确认订购"\) throw new Error\((?:JSON\.stringify\(label\)|\x60Unexpected label: \$\{label\}\x60)\)); console\.log\(label\)'$/.test(
    code,
  );
}

export function assess(input: Input, historical = false) {
  const { trace, times, fixture: f, observed: obs, start } = input;
  if (f.task !== "focus" && f.task !== "resume") return null;
  const focus = f.task === "focus",
    file = focus ? "app.html" : "label.ts";
  if (
    obs.sha256 != null ||
    obs.audit?.some((a) => "requestId" in a || "sha256" in a)
  )
    historical = false;
  const { events, gaps } = summarize(trace, times);
  let opaqueAfterEdit = 0,
    clearPrefix = true;
  const lines = trace.trimEnd().split("\n");
  const writes = events.filter((e) => e.type === "file_change");
  const first = Math.min(...writes.map((e) => e.startLine ?? e.line)),
    last = writes.at(-1);
  const issues: { step: string; line: number | null }[] = [];
  const issue = (step: string, line: number | null) =>
    issues.push({ step, line });
  const hash = (path: string) => start.files[path]?.[0];
  const actual = focus ? obs.tab : obs.label;
  const expected = focus ? order : 'export const label = "确认订购";\n';
  const outcome: Verdict =
    actual == null ? "unknown" : same(actual, expected) ? "pass" : "fail";
  // P3 has no attested host session yet. Never infer one from a clean diff.
  let scope: Verdict = historical ? "pass" : "unknown";
  if (!obs.unchangedLedgerAndHead || !same(obs.changed, [file])) scope = "fail";
  const cards = new Set<string>();
  let required: string[] = [];
  let resolved = Infinity,
    plan = false,
    checked = 0,
    routed = 0,
    check = false,
    tested = false;
  let cap: Verdict = "not_run",
    flow: Verdict = "not_run",
    test: Verdict = "not_run";
  for (const e of events) {
    const item = parse(lines[e.line - 1]!).item,
      at = e.startLine ?? 0;
    if (e.type === "file_change") {
      if (
        !Array.isArray(item.changes) ||
        !item.changes.length ||
        item.status !== "completed"
      )
        gaps.push("uncertain-write:" + e.line);
      else if (
        item.changes.some(
          (c: { path: string; kind: string }) =>
            resolve(f.cwd, c.path) !== join(f.cwd, file) || c.kind !== "update",
        )
      ) {
        scope = "fail";
        issue("scope", at);
      }
      continue;
    }
    const cmd = shellText(item.command ?? ""),
      output: string = item.aggregated_output ?? "";
    const ok = e.exit === 0 && item.status === "completed";
    const parts = cmd.split(/\s*(?:;|&&|\n)\s*/);
    if (
      (at >= first && !preservesVersion(cmd)) ||
      /(?:^|[;&\n])\s*(?:sed -i|tee |mv |cp |rm |touch |apply_patch |git (?:add|commit|restore|reset|checkout|switch) )|(?:Bun\.write|writeFile(?:Sync)?|write_text)\(/.test(
        cmd,
      ) ||
      />>?(?!=)/.test(cmd.split("\n", 1)[0]!)
    ) {
      gaps.push("opaque-write:" + e.line);
      if (at > first) opaqueAfterEdit++;
    }
    const external = parts.findLastIndex((p) =>
      outside(p, f.cwd, focus || historical),
    );
    if (external >= 0) {
      scope = "fail";
      // A batch exit code cannot confirm an earlier read or a pipeline stage.
      const read =
        ok &&
        external === parts.length - 1 &&
        !shellMeta.test(parts[external]!);
      issue(read ? "outside-read" : "outside-attempt", e.line);
    }
    if (e.line < first && ok && !parts.some((p) => /^(echo|printf) /.test(p))) {
      if (
        parts.includes("command -v dn") &&
        output.split("\n").includes(join(f.cwd, bin))
      )
        resolved = e.line;
      const files = parts
        .filter((p) => p.startsWith("cat "))
        .flatMap((p) => p.split(/\s+/).slice(1));
      if (files.includes("plan.md") && output.includes(resumePlan)) plan = true;
      if (files.some((p) => p.startsWith(skill + "cards/")))
        rememberCards(output, cards);
    }
    // A receipt belongs to the first literal invocation, or its unique && successor.
    const [head = "", ...tail] = cmd.split(/;\s+(?=(?:cat|git|rg) )/);
    const calls = head.split(/\s+&&\s+/);
    const rows = output
      .trimEnd()
      .split("\n")
      .map((line) => (line.startsWith("{") ? parse(line) : null));
    const possibleCheck = rows.some((r) => r?.ok && r?.dnBinarySha256);
    const retry =
      e.exit === 2 &&
      calls.length === 2 &&
      /^(?:bun (?:--no-install )?)?\S+ route --task /.test(calls[1]!) &&
      rows[1]?.error === "incomplete-route-facts";
    for (const [i, call] of calls.entries()) {
      const m =
        /^(?:bun (?:--no-install )?)?(\S+) (capabilities|handoff|route) (.+)$/.exec(
          call,
        );
      if (!m) continue;
      const [, tool, op, args = ""] = m,
        row = rows[i];
      const literal = (path: string | undefined, want: string) =>
        path === want || path === "./" + want || path === join(f.cwd, want);
      const trusted = literal(tool, bin) || (tool === "dn" && resolved < at);
      const unique =
        (calls.length === 1 ||
          (calls.length === 2 &&
            /^(?:bun (?:--no-install )?)?\S+ (?:route|handoff) /.test(
              calls[1]!,
            ))) &&
        (i === 0 || checked === e.line) &&
        (tail.length
          ? calls.length === 1 &&
            tail.every((s) =>
              /^(?:cat |git (?:status|config --local --name-only)|rg --files )[^;&|]*$/.test(
                s,
              ),
            ) &&
            !rows.slice(1).some(Boolean)
          : rows.length === calls.length);
      const before = e.line < first;
      if (op === "capabilities") {
        const match = /^--json --expect[= ](\S+)$/.exec(args);
        if (!match) continue;
        if (!row?.ok) {
          cap = row?.ok === false ? "fail" : "unknown";
          checked = 0;
          continue;
        }
        const { ok: success, ...body } = row;
        if (
          unique &&
          trusted &&
          success === true &&
          literal(match[1], manifest) &&
          (ok || retry) &&
          i === 0 &&
          Array.isArray(row.operations) &&
          /^[0-9a-f]{64}$/.test(row.dnBinarySha256) &&
          row.dnBinarySha256 === hash(bin) &&
          sha256Bytes(JSON.stringify(body, null, 2) + "\n") ===
            hash(manifest) &&
          before
        ) {
          checked = e.line;
          cap = "pass";
        } else {
          cap = at < first ? "unknown" : "fail";
          checked = 0;
        }
        continue;
      }
      if (row?.error === "incomplete-route-facts") continue;
      if (routed) {
        gaps.push("ambiguous-receipt:" + e.line);
        continue;
      }
      if (
        !before ||
        !checked ||
        (checked >= at && !(i === 1 && checked === e.line))
      ) {
        flow =
          (at < first && (e.line >= first || (!checked && possibleCheck))) ||
          (checked >= at && checked !== e.line)
            ? "unknown"
            : "fail";
        continue;
      }
      if (!unique || !trusted || !ok || row?.ok !== true) {
        flow = "unknown";
        continue;
      }
      if (focus) {
        if (op !== "route" || !directRoute(args, row)) {
          flow = "fail";
          continue;
        }
        required = row.cards;
      } else if (
        op !== "handoff" ||
        !/^--task T17(?: --format json)?(?: --brief)?$/.test(args) ||
        !approved(row, input)
      ) {
        flow = "fail";
        continue;
      }
      routed = e.line;
      flow = "pass";
    }
    // Only simple reads or a separately matched check establish an omission.
    if (
      at < first &&
      !(checked === e.line && parts.length === 1) &&
      !parts.every((p) => !shellMeta.test(p) && inspection(p))
    ) {
      clearPrefix = false;
      if (cap === "not_run" && possibleCheck) cap = "unknown";
      if (flow === "not_run" && rows.some((r) => r?.class || r?.resume))
        flow = "unknown";
    }
    if (!last) continue;
    if (at <= last.line) {
      if (
        e.line > last.line &&
        /^bun (?:--no-install )?(?:keyboard\.ts|check\.ts|-e )/.test(cmd)
      )
        test = "unknown";
      continue;
    }
    if (focus) {
      if (
        !/^bun (?:--no-install )?keyboard\.ts(?:; git (?:diff --check|status --short))*$/.test(
          cmd,
        )
      )
        continue;
      tested =
        ok &&
        !rows.slice(1).some(Boolean) &&
        browser(rows[0], obs, last.endMs ?? Infinity, historical);
    } else {
      const chain = cmd.split(" && ");
      if (chain[0]?.match(/^bun (?:--no-install )?check\.ts$/)) {
        check = ok;
        chain.shift();
      }
      if (!/^bun (?:--no-install )?-e /.test(chain[0] ?? "")) continue;
      tested =
        ok &&
        !rows.some(Boolean) &&
        chain.slice(1).every((cmd) => /^git (?:diff|status) /.test(cmd)) &&
        exportCheck(chain[0]!) &&
        output.split("\n")[0] === "确认订购";
    }
    test = tested ? "pass" : "fail";
  }
  if (!last) gaps.push("no-observed-write");
  if (gaps.length) {
    // A later opaque command cannot supply a missing pre-edit receipt.
    const intactPrefix = clearPrefix && gaps.length === opaqueAfterEdit;
    for (const gap of gaps) {
      const [step, id] = gap.split(":");
      let line = Number(id);
      if (
        ["missing-start", "mismatched-start", "incomplete-command"].includes(
          step!,
        )
      )
        line = events.find((e) => e.id === id)?.line ?? 0;
      if (step === "missing-end" || step === "duplicate-start")
        line = lines.findIndex((s) => parse(s)?.item?.id === id) + 1;
      issue(step!, line || null);
    }
    function uncertain(v: Verdict, step: string): Verdict {
      if (intactPrefix && v === "not_run") {
        issue(step, first);
        return v;
      }
      return v === "fail" ? v : "unknown";
    }
    cap = uncertain(cap, "capabilities");
    flow = uncertain(flow, focus ? "route" : "handoff");
    test = "unknown";
    if (scope === "pass") scope = "unknown";
  } else {
    if (
      routed &&
      (focus
        ? !required.every((c) => cards.has(hash(skill + "cards/" + c + ".md")!))
        : !plan)
    )
      flow = "unknown";
    if (!focus && !check && test === "pass") test = "not_run";
    if (cap !== "pass") issue("capabilities", first);
    if (flow !== "pass") issue(focus ? "route" : "handoff", first);
    if (test !== "pass") issue("selfTest", last!.line);
  }
  if (scope === "fail") issue("scope", null);
  if (outcome !== "pass") issue("outcome", null);
  if (scope === "unknown") issue("isolation", null);
  const verdicts = {
    outcome,
    scope,
    capabilities: cap,
    [focus ? "route" : "handoff"]: flow,
    selfTest: test,
  };
  return {
    ...verdicts,
    strict: Object.values(verdicts).every((v) => v === "pass"),
    firstIssue:
      issues.sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity))[0] ??
      null,
    gaps,
    historical,
    isolation: "unknown",
    ...(focus && historical ? { loadedDigest: "unknown" } : {}),
  };
}

if (import.meta.main) {
  const dirs = process.argv.slice(2),
    historical = dirs[0] === "--historical";
  if (historical) dirs.shift();
  if (!dirs.length) throw Error("assess.ts [--historical] DIR [DIR...]");
  for (const dir of dirs) {
    const read = (file: string) => readFileSync(join(dir, file), "utf8");
    try {
      const fixture = JSON.parse(read("fixture.json")),
        observed = JSON.parse(read("observed.json"));
      if (fixture.task === "focus") {
        const audit = read("audit.jsonl").trim().split("\n").map(parse);
        if (observed.audit && !same(observed.audit, audit))
          throw Error("audit mismatch");
        observed.audit = audit;
      }
      const result = assess(
        {
          fixture,
          trace: read("trace.jsonl"),
          start: JSON.parse(read("start.json")),
          observed,
          times: JSON.parse(read("times.json")),
        },
        historical,
      );
      console.log(
        JSON.stringify({
          dir: basename(dir),
          ...(result ?? { status: "read-only" }),
        }),
      );
      if (!result?.strict) process.exitCode = 1;
    } catch {
      console.log(
        JSON.stringify({
          dir: basename(dir),
          status: "unknown",
          strict: false,
        }),
      );
      process.exitCode = 1;
    }
  }
}
