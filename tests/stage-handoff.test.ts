import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gitOrThrow } from "../src/shared/git.ts";

test("brief and full receipts preserve checks, stop conditions and approval applicability through recovery", () => {
  const root = mkdtempSync(join(tmpdir(), "dn-brief-"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const env = {
    ...process.env,
    HOME: root,
    DEVNORM_STATE_DIR: join(root, "state"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) => gitOrThrow(args, { cwd, env });
  function cli(command: string, status = 0) {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../src/dn/cli.ts"),
        ...command.split(" "),
      ],
      { cwd, env },
    );
    expect(
      result.exitCode,
      result.stdout.toString() + result.stderr.toString(),
    ).toBe(status);
    const output = result.stdout.toString();
    return command.endsWith("--format md") ? output : JSON.parse(output);
  }
  const stage = "candidate",
    target = "web";
  const behaviors = [{ id: "B1", stage, target, checks: ["V1"] }];
  const set = {
    files: ["plan.md"],
    checks: [{ id: "V1", stage, target, assertion: "read back" }],
    behaviors,
  };
  const put = (name: string, text: string) =>
    writeFileSync(join(cwd, name), text);
  function handoff(action: string, card: string) {
    const full = cli("handoff --task T");
    const brief = cli("handoff --task T --brief");
    expect(brief.resume).toEqual(full.resume);
    expect(brief.layers).toEqual(full.layers);
    expect(brief.stateStore.openOps).toEqual(full.stateStore.openOps);
    expect(brief.stateStore.budgets).toEqual(full.stateStore.budgets);
    expect(brief.resume.action).toBe(action);
    expect(brief.resume.currentCards).toContain(card);
    expect(JSON.stringify(brief).length).toBeLessThan(
      JSON.stringify(full).length,
    );
    return brief.resume;
  }
  try {
    git("init", "-b", "main");
    git(
      "-c",
      "user.name=QA",
      "-c",
      "user.email=qa@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    git("switch", "-c", "feature");
    put("plan.md", "checkout");
    put("checks.json", JSON.stringify(set));
    const query = "route --task Checkout --core-product --area ui";
    const { recommended_roles, ...common } = cli(query);
    expect(cli(query + " --brief")).toEqual(common);
    expect(common.currentCards).toEqual(["design", "ui"]);
    expect(common.cards).toContain("prior-review");
    expect(cli("route --task Checkout --brief", 2).error).toBe(
      "incomplete-route-facts",
    );
    expect(cli("handoff --brief", 2).error).toBe(
      "brief-requires-task-json-stdout",
    );
    expect(
      cli(query + " --task-id T --plan-set checks.json --brief").behaviors,
    ).toEqual(behaviors);
    expect(handoff("prior_review", "prior-review").behaviors).toEqual(
      behaviors,
    );
    expect(
      cli(
        "review prior --task T --plan-set checks.json --author A --reviewer D --verdict PASS",
      ).behaviors,
    ).toEqual(behaviors);
    expect(handoff("implement", "implement").priorReview.applicable).toBe(true);
    const active = handoff("implement", "ui");
    expect(active.cards).toEqual(common.cards);
    expect(active.currentCards).toEqual(["implement", "ui"]);
    expect(cli("handoff --task T --format md")).toContain(
      common.cards.join(", "),
    );
    const register = query + ",tdd --task-id T2 --plan-set checks.json";
    const original = cli(register);
    expect(cli(register + " --brief").routeRevision).toBe(1);
    const resume = () => cli("handoff --task T2 --brief").resume;
    expect(resume().currentCards).toEqual([
      "prior-review",
      "design",
      "tdd",
      "ui",
    ]);
    const db = new Database(join(env.DEVNORM_STATE_DIR, "state.sqlite"));
    try {
      for (const suffix of ["", "|1|../unknown"]) {
        db.query(
          "UPDATE task_routes SET facts_fingerprint=substr(facts_fingerprint,1,24)||? WHERE task_id='T2'",
        ).run(suffix);
        expect(resume()).toMatchObject({
          cards: null,
          cardSource: "original-route-receipt-required",
        });
        expect(cli("handoff --task T2 --format md")).toContain(
          "请回查原分级回执",
        );
      }
      db.exec(
        "UPDATE task_routes SET facts_fingerprint=substr(facts_fingerprint,1,24) WHERE task_id='T2'",
      );
    } finally {
      db.close();
    }
    expect(cli(register).routeRevision).toBe(1);
    expect(resume().cards).toEqual(original.cards);
    cli(
      "review prior --task T2 --plan-set checks.json --author A --reviewer D --verdict PASS",
    );
    expect(cli(register + " --language zh").routeRevision).toBe(2);
    expect(resume().currentCards).toContain("writing-zh");
    expect(resume().priorReview.verdict).toBe("pending");
    put("plan.md", "changed");
    const drift = handoff("revise_plan", "design");
    expect(drift.priorReview.applicable).toBe(false);
    expect(drift.behaviors).toBeUndefined();
    expect(drift.missing).toContain("working-plan-changed:T");
    put("plan.md", "checkout");
    cli("budget init --task T --cap 2 --authorized");
    cli("budget reserve --task T --cause write --op op-1");
    expect(handoff("query_operation", "incident").currentCards).toEqual([
      "incident",
    ]);
    expect(handoff("query_operation", "incident").instruction).toContain(
      "op-1",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
