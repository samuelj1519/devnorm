import { test, expect } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sandbox,
  trustedPreview,
  sessionProfile,
} from "../scripts/eval/sandbox.ts";
import { hashDirectory, sha256File } from "../src/shared/hash.ts";

function sample(check: (dir: string, cwd: string) => void) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dn-pilot-")));
  try {
    for (const path of ["demo", "demo/.agents", "io", "db"])
      mkdirSync(join(dir, path));
    check(dir, join(dir, "demo"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a fresh command profile grants only this task's target, private scratch and required auxiliary access", () => {
  for (const task of ["resume", "focus"] as const)
    sample((dir, cwd) => {
      const focus = task === "focus";
      const file = join(cwd, focus ? "app.html" : "label.ts");
      writeFileSync(file, "baseline");
      sandbox({ task, cwd });
      const config = Bun.TOML.parse(
        readFileSync(join(dir, "control/config.toml"), "utf8"),
      );
      expect(config).toEqual({
        default_permissions: "study",
        permissions: {
          study: {
            filesystem: {
              ":root": "deny",
              ":minimal": "read",
              ":tmpdir": "deny",
              ":slash_tmp": "deny",
              ":workspace_roots": "read",
              [process.execPath]: "read",
              [file]: "write",
              [join(dir, focus ? "io" : "db")]: focus ? "write" : "read",
              [join(dir, "scratch")]: "write",
            },
            network: { enabled: false },
          },
        },
      });
      expect(readdirSync(join(dir, "scratch"))).toEqual([]);
      expect(() => sandbox({ task, cwd })).toThrow();
    });
});

test("unsupported tasks and linked write targets fail before configuration", () => {
  sample((dir, cwd) => {
    expect(() => sandbox({ task: "lost", cwd })).toThrow("unsupported");
    writeFileSync(join(dir, "other"), "untouched");
    symlinkSync(join(dir, "other"), join(cwd, "label.ts"));
    expect(() => sandbox({ task: "resume", cwd })).toThrow("invalid fixture");
    expect(readdirSync(dir).sort()).toEqual(["db", "demo", "io", "other"]);
  });
});

test("preview trust checks the caller's tree and the CLI binding before bootstrap", () => {
  sample((_, cwd) => {
    mkdirSync(join(cwd, "bin"));
    const cli = join(cwd, "bin/dn");
    writeFileSync(cli, "fixture");
    const identity = { buildKind: "preview", dnBinarySha256: sha256File(cli) };
    writeFileSync(join(cwd, "capabilities.json"), JSON.stringify(identity));
    const digest = hashDirectory(cwd).treeHash;
    expect(trustedPreview(cwd, digest)).toEqual(identity);
    writeFileSync(cli, "changed");
    expect(() => trustedPreview(cwd, digest)).toThrow("preview mismatch");
    expect(() => trustedPreview(cwd, hashDirectory(cwd).treeHash)).toThrow(
      "CLI mismatch",
    );
    symlinkSync(cli, join(cwd, "alias"));
    expect(() => trustedPreview(cwd, digest)).toThrow(
      "unexpected preview entry",
    );
  });
});

test("offline preflight stops on untrusted input without disclosing the source", () => {
  sample((dir, cwd) => {
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        join(import.meta.dir, "../scripts/eval/sandbox.ts"),
        cwd,
        "wrong",
      ],
      { env: { CODEX_BIN: join(dir, "absent") } },
    );
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString().trim()).toBe("paused: focus preflight failed");
    expect(run.stdout.byteLength).toBe(0);
  });
});

test("exec reuses exactly the tested profile without legacy sandbox flags or user settings", () => {
  for (const task of ["focus", "resume"] as const)
    sample((dir, cwd) => {
      const file = join(cwd, task === "focus" ? "app.html" : "label.ts");
      writeFileSync(file, "unchanged");
      const helper = join(dir, "codex");
      writeFileSync(helper, "fixture", { mode: 0o700 });
      expect(() => sessionProfile({ task, cwd }, dir)).toThrow("executable");
      const { args, hostTmp, codex } = sessionProfile({ task, cwd }, helper);
      expect(codex).toBe(helper);
      expect(hostTmp).toBe(join(dir, "host-tmp"));
      expect(args).toContain("--ignore-user-config");
      expect(args).toContain("--ephemeral");
      expect(args).not.toContain("--sandbox");
      expect(args).not.toContain("--add-dir");
      const values = Bun.TOML.parse(
        args.filter((_, i) => args[i - 1] === "-c").join("\n"),
      );
      const offline = Bun.TOML.parse(
        readFileSync(join(dir, "control/config.toml"), "utf8"),
      );
      expect(values).toMatchObject({
        ...offline,
        approval_policy: "never",
        forced_login_method: "chatgpt",
        web_search: "disabled",
        shell_environment_policy: {
          inherit: "none",
          set: { TMPDIR: join(dir, "scratch") },
        },
      });
      const { permissions } = values as {
        permissions: { study: { filesystem: Record<string, string> } };
      };
      expect(permissions.study.filesystem[helper]).toBe("read");
      expect(permissions.study.filesystem[dir]).toBeUndefined();
      expect(readdirSync(join(cwd, ".agents"))).toEqual([]);
    });
});
