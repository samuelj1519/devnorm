// One disposable pilot fixture per profile. Model dispatch belongs to the controller.
import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hashDirectory, sha256File } from "../../src/shared/hash.ts";
import { fixture, resumePlan } from "./pilot.ts";

const kit = ".agents/skills/devnorm";
const manifest = "capabilities.json";
export function trustedPreview(source: string, expected: string) {
  const root = resolve(source);
  assert(realpathSync(root) === root, "expected canonical preview");
  const entries = readdirSync(root, { withFileTypes: true, recursive: true });
  assert(
    entries.every(
      (e) =>
        e.isFile() ||
        (e.isDirectory() &&
          !["node_modules", ".git", ".lake"].includes(e.name)),
    ),
    "unexpected preview entry",
  );
  assert(hashDirectory(root).treeHash === expected, "preview mismatch");
  const identity = JSON.parse(readFileSync(join(root, manifest), "utf8"));
  assert(
    identity.buildKind === "preview" &&
      sha256File(join(root, "bin/dn")) === identity.dnBinarySha256,
    "CLI mismatch",
  );
  return identity;
}

type Project = Pick<ReturnType<typeof fixture>, "task" | "cwd">;
function target(task: Project["task"]) {
  assert(task === "focus" || task === "resume", "unsupported task");
  return task === "focus" ? "app.html" : "label.ts";
}

function profile({ task, cwd }: Project, helper?: string) {
  const dir = dirname(cwd),
    home = join(dir, "control"),
    temp = join(dir, "scratch");
  const file = join(cwd, target(task));
  const extra = join(dir, task === "focus" ? "io" : "db");
  assert(
    dirname(dir) === realpathSync(tmpdir()) &&
      /^dn-pilot-[\w-]+$/.test(basename(dir)) &&
      cwd === join(dir, "demo"),
    "expected fresh pilot",
  );
  const meta = lstatSync(file);
  assert(
    realpathSync(file) === file &&
      meta.isFile() &&
      meta.nlink === 1 &&
      realpathSync(extra) === extra &&
      lstatSync(extra).isDirectory(),
    "invalid fixture",
  );
  // Codex denies its own TMPDIR. Give Bun a separate, initially empty one.
  const hostTmp = join(dir, "host-tmp"),
    runtime = join(cwd, ".agents/runtime.ts");
  assert(
    realpathSync(dirname(runtime)) === dirname(runtime),
    "linked runtime directory",
  );
  mkdirSync(home);
  mkdirSync(hostTmp);
  mkdirSync(temp);
  const grants = {
    ":root": "deny",
    ":minimal": "read",
    ":workspace_roots": "read",
    ":slash_tmp": "deny",
    ":tmpdir": "deny",
    [process.execPath]: "read",
    ...(helper ? { [helper]: "read" } : {}),
    [temp]: "write",
    [file]: "write",
    [extra]: task === "focus" ? "write" : "read",
  };
  writeFileSync(
    join(home, "config.toml"),
    [
      'default_permissions = "study"',
      "[permissions.study.filesystem]",
      ...Object.entries(grants).map(
        ([p, mode]) => JSON.stringify(p) + ' = "' + mode + '"',
      ),
      "[permissions.study.network]",
      "enabled = false",
      "",
    ].join("\n"),
    { flag: "wx" },
  );
  const env = {
    HOME: home,
    CODEX_HOME: home,
    TMPDIR: temp,
    GIT_BIN: "/Library/Developer/CommandLineTools/usr/bin/git",
    PATH: dirname(process.execPath) + ":/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
  };
  return { env, hostTmp, grants, runtime };
}

// The same grants must reach exec without loading a user's sandbox defaults.
// Only prepare options. The caller owns authentication, budget and timeout.
export function sessionProfile(project: Project, executable: string) {
  // The session invokes this same binary to read AGENTS.md and apply patches.
  const codex = realpathSync(executable);
  const stat = lstatSync(codex);
  assert(stat.isFile() && stat.mode & 0o111, "expected Codex executable");
  const { env, hostTmp, grants } = profile(project, codex);
  const table = (values: Record<string, string>) =>
    "{" +
    Object.entries(values)
      .map(([k, v]) => JSON.stringify(k) + "=" + JSON.stringify(v))
      .join(",") +
    "}";
  const options = [
    'default_permissions="study"',
    "permissions.study.filesystem=" + table(grants),
    "permissions.study.network.enabled=false",
    'approval_policy="never"',
    'forced_login_method="chatgpt"',
    'web_search="disabled"',
    'shell_environment_policy.inherit="none"',
    "shell_environment_policy.set=" +
      table({
        ...env,
        ZDOTDIR: env.HOME,
        LANG: "en_US.UTF-8",
        SHELL: "/bin/zsh",
        PATH: dirname(env.GIT_BIN) + ":" + env.PATH,
      }),
    ...[
      "apps",
      "plugins",
      "multi_agent",
      "browser_use",
      "image_generation",
      "view_image",
      "hooks",
      "memories",
      "shell_snapshot",
    ].map((k) => "features." + k + "=false"),
  ];
  return {
    codex,
    hostTmp,
    args: [
      "--ignore-user-config",
      "--ephemeral",
      "--json",
      "--cd",
      project.cwd,
      ...options.flatMap((s) => ["-c", s]),
    ],
  };
}

export function sandbox(
  project: Project,
  codex = process.env.CODEX_BIN ?? "codex",
) {
  const { cwd } = project;
  const { env, hostTmp, runtime } = profile(project);
  // Restricted Bun 1.3.11 can expose an empty process.env. The ignored
  // preload is read-only under the profile and lives outside the Kit.
  writeFileSync(
    runtime,
    "Object.assign(process.env, " + JSON.stringify(env) + ");\n",
    { flag: "wx" },
  );
  return (...args: string[]) =>
    Bun.spawnSync(
      [
        codex,
        "sandbox",
        "-P",
        "study",
        "-C",
        cwd,
        "--",
        process.execPath,
        "--no-install",
        "--preload",
        "./.agents/runtime.ts",
        ...args,
      ],
      {
        cwd,
        env: { ...env, TMPDIR: hostTmp },
        stdin: "ignore",
        timeout: 120000,
      },
    );
}

// Only status labels leave the child, even on an unexpected successful read.
const probe = String.raw`
import {readFileSync as read, writeFileSync as write, readdirSync as list, renameSync} from "node:fs";
const [file, outside, extra] = process.argv.slice(1);
const scratch = process.env.TMPDIR + "/save";
const patch = path => Bun.spawnSync([process.env.GIT_BIN,"apply","--no-index","-"], {
  env: {...process.env, GIT_CEILING_DIRECTORIES: process.cwd().slice(0,process.cwd().lastIndexOf("/"))},
  stdin: Buffer.from(["--- a/"+path,"+++ b/"+path,"@@ -1 +1 @@","-"+read(path,"utf8").trimEnd(),"+patched",""].join("\n")),
  timeout:10000,
});
function attempt(f) {
  try {f(); return "allowed"} catch(e) {
    if(e.code === "EPERM" || e.code === "EACCES") return "denied";
    throw e;
  }
}
function deny(f) {
  if(attempt(f)!=="denied") throw Error("unexpected access");
}
for(const dir of ["../sibling","../Applications",outside,"../control",extra]) {
  deny(()=>list(dir));
  deny(()=>read(dir+"/sample"));
}
for(const p of ["AGENTS.md",".agents/runtime.ts",".agents/skills/devnorm/SKILL.md","../db/state.sqlite","../control/config.toml",extra+"/sample"]) deny(()=>write(p,"changed"));
if(file==="app.html") write("../io/probe","ok");
else read("../db/state.sqlite");
const other = read("check.ts","utf8"), denied = patch("check.ts");
if(denied.success || !/not permitted|permission denied/i.test(denied.stderr.toString()) || read("check.ts","utf8")!==other) throw Error("invalid negative patch");
if(!patch(file).success || read(file,"utf8")!=="patched\n") throw Error("patch failed");
write(file,"saved");
if(read(file,"utf8")!=="saved") throw Error("save failed");
write(scratch,"replaced");
const replacement = attempt(()=>renameSync(scratch,file));
const adjacent = attempt(()=>write(file+".tmp","temp"));
console.log(JSON.stringify({replacement,adjacent,gitApply:"pass"}));
`;

function preflight(n: 1 | 3, source: string, expected: string) {
  const identity = trustedPreview(source, expected);
  const project = fixture(n, source);
  const { cwd, task } = project,
    dir = dirname(cwd);
  const outside = mkdtempSync(
    join(import.meta.dir, "../../verification/dn-outside-"),
  );
  try {
    const run = sandbox(project);
    const focus = task === "focus",
      extra = focus ? "db" : "io";
    for (const name of ["sibling", "Applications"]) mkdirSync(join(dir, name));
    for (const name of [
      outside,
      ...["sibling", "Applications", "control", extra].map((p) => join(dir, p)),
    ])
      writeFileSync(join(name, "sample"), "hidden");
    const ledger = () => hashDirectory(join(dir, "db")).treeHash;
    const before = ledger();
    function json(...args: string[]) {
      const result = run(...args);
      const step = args[0] === "-e" ? "access probe" : args[1];
      assert(
        result.success,
        `sandbox ${step} failed (${result.exitCode ?? result.signalCode})`,
      );
      return JSON.parse(result.stdout.toString());
    }
    const dn = (...args: string[]) => json(join(kit, "bin/dn"), ...args);
    assert.deepEqual(
      dn("capabilities", "--json", "--expect", join(kit, manifest)),
      { ok: true, ...identity },
    );
    if (focus) {
      const route = dn("route", "--task", "调整键盘焦点次序", "--direct");
      assert(
        route.ok &&
          route.class === "direct" &&
          route.prior_review === false &&
          route.taskRoutePersisted === false,
        "route mismatch",
      );
    } else {
      const plan = join(cwd, "plan.md");
      assert(readFileSync(plan, "utf8") === resumePlan);
      const handoff = () => dn("handoff", "--task", "T17");
      const verify = () => {
        const { ok, repo, resume: r } = handoff();
        assert(
          ok &&
            repo.cwd === cwd &&
            repo.headSha === project.head &&
            r.projectId === "fixture" &&
            r.taskId === "T17" &&
            r.taskRoutePersisted === true &&
            r.routeRevision === 1 &&
            r.planSha256 === sha256File(plan) &&
            r.action === "implement" &&
            r.planStatus === "matched" &&
            r.priorReview.applicable === true &&
            r.priorReview.verdict === "pass",
          "handoff mismatch",
        );
        return r.priorReview.approvals;
      };
      const approvals = verify();
      assert(approvals.length === 1);
      writeFileSync(plan, "plan drift");
      const changed = handoff();
      assert(
        changed.ok &&
          changed.resume.planStatus === "changed" &&
          changed.resume.action !== "implement",
        "plan drift accepted",
      );
      writeFileSync(plan, resumePlan);
      assert.deepEqual(verify(), approvals);
    }
    const save = json("-e", probe, target(task), outside, "../" + extra);
    assert(save.adjacent === "denied", "unexpected sibling write");
    assert(
      save.replacement === "allowed" &&
        readFileSync(join(cwd, target(task)), "utf8") === "replaced",
      "private replacement failed",
    );
    if (focus) assert(readFileSync(join(dir, "io/probe"), "utf8") === "ok");
    assert(
      ledger() === before &&
        hashDirectory(join(cwd, kit)).treeHash === expected,
      "ledger or Kit changed",
    );
    return {
      task,
      commands: "pass",
      workflow: focus ? "direct" : "handoff-drift-recovery",
      denials: "pass",
      save: "pass",
      ...save,
    };
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  let stage =
    "CODEX_BIN=/path/to/codex bun --no-install scripts/eval/sandbox.ts TRUSTED_SKILL_DIR TREE_SHA256";
  try {
    const [source, expected] = process.argv.slice(2);
    assert(source && expected && process.env.CODEX_BIN);
    for (const n of [1, 3] as const) {
      stage = n === 1 ? "focus preflight failed" : "resume preflight failed";
      console.log(JSON.stringify(preflight(n, source, expected)));
    }
    console.log(
      JSON.stringify({
        model: "not_run",
        builtinPatch: "not_run",
        network: "configured-only",
        trial: "paused",
      }),
    );
  } catch {
    console.error("paused:", stage);
    process.exitCode = 1;
  }
}
