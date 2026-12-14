import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildKit } from "../src/kit/build.ts";

test("isolated Kit drafts are opt-in and disclose no finding or error text", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dn-private-"));
  const secret = "PRIVATE_QUIRK";
  const path = join(cwd, "state.sqlite");
  try {
    const { version, files } = await buildKit(join(import.meta.dir, ".."), {
      purpose: "preview",
      dirty: true,
      outDir: join(cwd, "kit"),
    });
    const skill = join(cwd, "kit/skills/devnorm");
    const run = (...args: string[]) => {
      const p = Bun.spawnSync([join(skill, "bin/dn"), ...args], {
        cwd,
        env: {
          ...process.env,
          HOME: cwd,
          DEVNORM_STATE_DIR: cwd,
          GIT_ALLOW_PROTOCOL: "file",
        },
      });
      const out = p.stdout.toString();
      if (args[1] === "feedback") {
        expect(out + p.stderr.toString()).not.toContain(secret);
        expect(out + p.stderr.toString()).not.toContain(cwd);
      }
      return { out, exit: p.exitCode };
    };
    const draft = (...args: string[]) => run("health", "feedback", ...args);
    expect(draft().out).toContain("Feedback");
    expect(draft("--finding", secret).exit).toBe(1);
    expect(existsSync(path)).toBe(false);
    expect(
      JSON.parse(
        run(
          "capabilities",
          "--json",
          "--expect",
          join(skill, "capabilities.json"),
        ).out,
      ).operations,
    ).toContain("health feedback");
    expect(
      [...files.keys()].filter((k) =>
        /inbox|ISSUE_TEMPLATE|scripts\/feedback/.test(k),
      ),
    ).toEqual([]);
    const db = new Database(path);
    try {
      db.exec(`PRAGMA user_version=7;
        CREATE TABLE health_findings(id TEXT PRIMARY KEY, summary TEXT, issue_class TEXT,is_blocker INTEGER,resolved INTEGER);
        INSERT INTO health_findings VALUES('${secret}','${secret}','${secret}',1,0);`);
      const before = readFileSync(path);
      expect(draft("--finding", secret).out).toContain("resolved · false");
      const good = draft("--finding", secret, "--format", "json");
      expect(good.exit).toBe(0);
      const data = JSON.parse(good.out);
      expect(data).toMatchObject({
        formatVersion: 1,
        revision: 1,
        kitVersion: version,
        dnVersion: version,
        type: "defect",
        blocking: true,
        resolved: false,
      });
      expect(data.id).not.toBe(JSON.parse(draft("--format", "json").out).id);
      expect(readFileSync(path).equals(before)).toBe(true);
      expect(draft("--finding", "other").exit).toBe(1);
      expect(draft("--" + secret).exit).toBe(2);
      expect(draft("--" + secret, "--" + secret).exit).toBe(2);
      db.exec("PRAGMA user_version=99");
      expect(draft("--finding", secret).exit).toBe(1);
    } finally {
      db.close();
    }
    const route = (...args: string[]) =>
      run(
        "route",
        "--task",
        "Totals",
        "--task-id",
        "R",
        "--direct",
        "--state-dir",
        join(cwd, "attempts"),
        ...args,
      );
    for (const attempt of ["a", "b"]) {
      const row = {
        taskId: "R",
        behavior: "sum",
        hypothesis: "round",
        attempt,
        candidate: attempt.repeat(40),
        result: "failed",
      };
      const res = route("--repair", JSON.stringify(row));
      expect(JSON.parse(res.out)).toMatchObject({
        prior_review: attempt === "b",
        cards: expect.arrayContaining(["debug"]),
      });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
