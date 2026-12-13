import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildKit } from "../src/kit/build.ts";
import {
  computeBoundVerifyKey,
  computeToolchainLockHash,
  MANDATORY_FULL_VERIFY_STEPS,
} from "../src/kit/verify.ts";
import { hashDirectory, sha256File } from "../src/shared/hash.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const version = "8.1.0";
const tag = "v" + version;
const gitBin = Bun.which("git")!;
async function fixture(reviewTasks?: string[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dn-intent-")));
  roots.push(root);
  const source = join(root, "源 '仓");
  const kit = join(root, "编译 仓");
  const s = join(root, "s.git");
  const k = join(root, "k.git");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  function git(cwd: string, ...args: string[]) {
    const r = Bun.spawnSync([gitBin, ...args], { cwd, env });
    if (r.exitCode) throw new Error(args.join(" ") + "\n" + r.stderr);
    return r.stdout.toString().trim();
  }
  for (const [dir, remote, name] of [
    [source, s, "upstream"],
    [kit, k, "delivery"],
  ] as const) {
    git(root, "init", "--bare", "-b", "main", remote);
    git(root, "init", "-b", "main", dir);
    git(dir, "remote", "add", name, remote);
  }
  for (const item of [
    "package.json",
    ".gitignore",
    ".bun-version",
    "bun.lock",
    "spec.lock.json",
    "spec/generated",
    "src",
    "scripts/kit",
    "kit",
    "vendor",
    "delivery/licenses",
    "standard",
    "LICENSE",
    "SECURITY.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
  ])
    cpSync(join(import.meta.dir, "..", item), join(source, item), {
      recursive: true,
    });
  symlinkSync(
    join(import.meta.dir, "../node_modules"),
    join(source, "node_modules"),
    "dir",
  );
  if (reviewTasks) {
    mkdirSync(join(source, ".devnorm"));
    writeFileSync(
      join(source, ".devnorm/config.json"),
      JSON.stringify({
        releaseReview: { version, tasks: reviewTasks },
      }),
    );
  }
  git(source, "add", ".");
  git(source, "commit", "-m", "base");
  const guardBase = git(source, "rev-parse", "HEAD");
  git(source, "push", "-u", "upstream", "main");
  git(source, "commit", "--allow-empty", "-m", "intermediate");
  const mid = git(source, "rev-parse", "HEAD");
  git(source, "commit", "--allow-empty", "-m", "candidate");
  const sourceCommit = git(source, "rev-parse", "HEAD");
  const tree = git(source, "rev-parse", "HEAD^{tree}");
  const { buildHash } = await buildKit(source, {
    dirty: false,
    sourceCommit,
    sourceTree: tree,
    version,
  });
  const toolchainLockHash = computeToolchainLockHash(source);
  const key = computeBoundVerifyKey({
    sourceCommit,
    tree,
    toolchainLockHash,
    version,
    modeSuffix: "full:" + guardBase,
  });
  const cache = join(source, ".cache/verify");
  mkdirSync(cache, { recursive: true });
  writeFileSync(
    join(cache, key + ".json"),
    JSON.stringify({
      schemaVersion: 2,
      key,
      sourceCommit,
      tree,
      toolchainLockHash,
      version,
      guardBase,
      buildHash,
      ok: true,
      cached: false,
      cleanWorkingTree: true,
      elapsedMs: 1,
      createdAt: new Date().toISOString(),
      steps: MANDATORY_FULL_VERIFY_STEPS.map((id) => ({
        id,
        ok: true,
        exit: 0,
        elapsedMs: 1,
      })),
    }),
  );
  const args = [
    "bun",
    "run",
    "release",
    tag,
    "--kit",
    "../编译 仓",
    "--allow-local-verify",
    "--guard-base",
    guardBase,
    "--source-remote",
    "upstream",
    "--kit-remote",
    "delivery",
  ];
  const receipt = join(source, ".cache/release-intents", tag + ".json");
  const run = (
    input: string[] | string,
    ok: boolean,
    extra: Record<string, string> = {},
  ) => {
    const r = Bun.spawnSync(
      typeof input === "string" ? ["/bin/sh", "-c", input] : input,
      { cwd: source, env: { ...env, ...extra } },
    );
    const out = r.stdout.toString().trim();
    if ((r.exitCode === 0) !== ok || !out)
      throw new Error(
        JSON.stringify({
          args: input,
          code: r.exitCode,
          out,
          err: r.stderr.toString(),
        }),
      );
    return JSON.parse(out);
  };
  const refs = (repo: string) =>
    git(repo, "for-each-ref", "--format=%(refname) %(objectname)");
  const snapshot = () => ({
    refs: [source, kit, s, k].map(refs),
    files: [source, kit].map(
      (repo) =>
        hashDirectory(
          repo,
          (rel) => !rel.startsWith(".git/") && !rel.startsWith(".cache/"),
        ).treeHash,
    ),
    index: [source, kit]
      .map((dir) => join(dir, ".git/index"))
      .map((file) => (existsSync(file) ? sha256File(file) : null)),
    intent: existsSync(receipt) ? sha256File(receipt) : null,
  });
  function shim(body: string) {
    const wrapper = join(root, "wrapped-git");
    writeFileSync(
      wrapper,
      "#!/bin/sh\nset -e\n" + body + '\nexec "' + gitBin + '" "$@"\n',
      { mode: 0o755 },
    );
    return { GIT_BIN: wrapper };
  }
  function hook(dir: string, name: string, body: string) {
    const file = join(dir, "hooks", name);
    writeFileSync(file, "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    return file;
  }
  return {
    root,
    source,
    kit,
    s,
    k,
    git,
    guardBase,
    sourceCommit,
    tree,
    mid,
    receipt,
    args,
    run,
    refs,
    snapshot,
    shim,
    hook,
  };
}

test("A1 failed preview retry remains read-only; execute verifies the plan and local writes stay local", async () => {
  const f = await fixture();
  const before = f.snapshot();
  renameSync(f.k, f.k + ".offline");
  const failure = f.run([...f.args, "--dry-run"], false);
  renameSync(f.k + ".offline", f.k);
  expect(failure.stage).toBe("kit");
  expect(failure.kitReadback.observedState).toBe("unknown");
  expect(failure.resumeCommand).toContain("--dry-run");
  expect(failure.retryCommand).toBe(failure.resumeCommand);
  expect(failure.executeCommand).toBeUndefined();
  expect(f.snapshot()).toEqual(before);
  const preview = f.run(failure.retryCommand, true);
  expect(preview.resumeCommand).toBeUndefined();
  expect(preview.sourceReadback.observedState).toBe("missing");
  expect(preview.kitReadback.observedState).toBe("empty");
  expect(preview.executeArgs).toContain("--expect-plan");
  expect(preview.executeArgs).toContain(f.source);
  expect(preview.executeArgs).toContain(f.kit);
  expect(f.run(preview.retryArgs, true).planHash).toBe(preview.planHash);
  expect(f.snapshot()).toEqual(before);
  f.git(f.root, "init", "--bare", join(f.root, "other.git"));
  f.git(f.kit, "remote", "set-url", "delivery", join(f.root, "other.git"));
  expect(f.run(preview.executeCommand, false).error).toMatch(/plan/i);
  f.git(f.kit, "remote", "set-url", "delivery", f.k);
  expect(f.run([...preview.executeArgs, "--sign"], false).error).toMatch(
    /plan/i,
  );
  expect(f.snapshot()).toEqual(before);
  f.git(f.source, "push", "upstream", f.mid + ":refs/heads/main");
  const advanced = f.snapshot();
  expect(f.run(preview.executeArgs, false).error).toMatch(/plan/i);
  expect(f.snapshot()).toEqual(advanced);
  const local = f.run([...f.args, "--dry-run", "--local"], true);
  expect(local.executeMode).toBe("local");
  expect(local.resumeCommand).toBe(local.executeCommand);
  expect(f.run(local.retryCommand, true).planHash).toBe(local.planHash);
  expect(f.snapshot()).toEqual(advanced);
  const executed = f.run(local.executeCommand, true);
  expect(executed.mode).toBe("local");
  expect(f.git(f.kit, "rev-parse", tag + "^{}")).toBe(executed.kitCommit);
  expect(f.git(f.source, "rev-parse", tag + "^{}")).toBe(f.sourceCommit);
  expect([f.refs(f.s), f.refs(f.k)]).toEqual(advanced.refs.slice(2));
}, 90000);

test("A2 cross-clone resume checks identity, survives Kit rejection, then only reads completed refs", async () => {
  const a = await fixture(),
    b = await fixture();
  expect(a.sourceCommit).toBe(b.sourceCommit);
  const original = b.snapshot();
  const hook = a.hook(a.k, "pre-receive", "exit 1");
  const partial = a.run(a.args, false);
  expect(partial.sourceReadback.outcome).toBe("confirmed");
  expect(partial.sourceReadback.observedState).toBe("complete");
  expect(partial.kitReadback.outcome).toBe("rejected");
  expect(partial.resumeArgs).toContain("--resume");
  expect(partial.resumeArgs).toContain(partial.opId);
  expect(partial.resumeArgs).toContain(a.source);
  expect(partial.resumeArgs).toContain(a.kit);
  const saved = a.snapshot();
  const data = readFileSync(a.receipt, "utf8");
  renameSync(a.receipt, a.receipt + ".missing");
  expect(a.run(partial.resumeArgs, false).error).toMatch(/intent|operation/i);
  writeFileSync(a.receipt, "{}");
  expect(a.run(partial.resumeArgs, false).error).toMatch(/intent|operation/i);
  writeFileSync(a.receipt, data);
  expect(a.run([...partial.resumeArgs, "--local"], false).error).toMatch(
    /mismatch/i,
  );
  expect(a.snapshot()).toEqual(saved);
  renameSync(hook, hook + ".disabled");
  const finished = b.run(partial.resumeCommand, true);
  expect(finished.opId).toBe(partial.opId);
  expect(b.snapshot()).toEqual(original);
  expect(existsSync(a.receipt)).toBe(false);
  const archive = join(
    a.source,
    ".cache/release-intents/completed",
    partial.opId + ".json",
  );
  const terminal = readFileSync(archive, "utf8");
  writeFileSync(a.receipt, data);
  expect(a.run(partial.resumeArgs, false).error).toMatch(/conflict/i);
  expect(readFileSync(a.receipt, "utf8")).toBe(data);
  writeFileSync(a.receipt, terminal);
  expect(a.run(partial.resumeArgs, true).opId).toBe(partial.opId);
  expect(existsSync(a.receipt)).toBe(false);
  renameSync(archive, a.receipt);
  expect(a.run(partial.resumeArgs, true).opId).toBe(partial.opId);
  expect(readFileSync(archive, "utf8")).toBe(terminal);
  const after = a.snapshot();
  expect(a.run(partial.resumeArgs, true).kitReadback.outcome).toBe("confirmed");
  expect(a.snapshot()).toEqual(after);
  a.git(a.k, "update-ref", "-d", "refs/tags/" + tag);
  const changed = a.snapshot();
  expect(a.run(partial.resumeArgs, false).kitReadback.outcome).toBe("conflict");
  expect(a.snapshot()).toEqual(changed);
}, 90000);

for (const side of ["source", "kit"] as const) {
  test(
    "A2 lost " + side + " readback never repeats an effective push",
    async () => {
      const f = await fixture();
      const remote = side === "source" ? f.s : f.k;
      for (const repo of [f.s, f.k])
        f.hook(repo, "post-receive", 'echo applied >> "$PWD/effects"');
      const trace = f.shim(`
if [ "$1" = ls-remote ] && [ -f "${remote}/effects" ]; then
  for arg in "$@"; do if [ "$arg" = "${remote}" ]; then exit 1; fi; done
fi`);
      const first = f.run(f.args, false, trace);
      expect(first[side + "Readback"].outcome).toBe("unknown");
      if (side === "source") expect(f.refs(f.k)).toBe("");
      const during = f.snapshot();
      expect(
        f.run(first.resumeArgs, false, trace)[side + "Readback"].outcome,
      ).toBe("unknown");
      expect(f.snapshot()).toEqual(during);
      const completed = f.run(first.resumeArgs, true);
      expect(completed.opId).toBe(first.opId);
      for (const repo of [f.s, f.k])
        expect(readFileSync(join(repo, "effects"), "utf8")).toBe("applied\n");
    },
    90000,
  );
}

for (const competing of ["main", "tag"] as const) {
  test(
    "A2 conditional atomic push preserves concurrent " +
      competing +
      " after final query",
    async () => {
      const f = await fixture();
      const ref = competing === "main" ? "refs/heads/main" : "refs/tags/" + tag;
      const before = f.refs(f.k);
      const race = f.shim(`
if [ "$1" = push ] && [ ! -e "${f.root}/race" ]; then
  touch "${f.root}/race"
  "${gitBin}" push "${f.s}" "${f.mid}:${ref}"
fi`);
      const result = f.run(f.args, false, race);
      expect(result.sourceReadback.outcome).toBe("conflict");
      expect(f.refs(f.s)).toBe(
        competing === "main"
          ? ref + " " + f.mid
          : "refs/heads/main " + f.guardBase + "\n" + ref + " " + f.mid,
      );
      expect(f.refs(f.k)).toBe(before);
    },
    90000,
  );
}

test("A2 simultaneous claim has one writer; confirmed rejection alone allows a retry", async () => {
  const f = await fixture();
  const competing = join(f.root, "second.json");
  const hook = f.hook(f.s, "pre-receive", "exit 1");
  for (const dir of [f.s, f.k])
    f.hook(dir, "post-receive", 'echo applied >> "$PWD/effects"');
  const race = f.shim(`
if [ "$1" = push ] && [ ! -e "${competing}" ]; then
  GIT_BIN="${gitBin}" bun run release ${tag} --kit "../编译 仓" --allow-local-verify --guard-base ${f.guardBase} --source-remote upstream --kit-remote delivery > "${competing}" || true
fi`);
  const first = f.run(f.args, false, race);
  const other = JSON.parse(readFileSync(competing, "utf8"));
  expect(other.opId).toBe(first.opId);
  expect(other.ok).toBe(false);
  expect(other.nextAction).toBe("wait");
  expect(first.sourceReadback.outcome).toBe("rejected");
  expect(f.refs(f.s)).toBe("refs/heads/main " + f.guardBase);
  expect(f.refs(f.k)).toBe("");
  renameSync(hook, hook + ".disabled");
  const done = f.run(first.resumeArgs, true);
  expect(done.opId).toBe(first.opId);
  for (const dir of [f.s, f.k])
    expect(readFileSync(join(dir, "effects"), "utf8")).toBe("applied\n");
}, 90000);

test("A2 unproven legacy intent and unknown IDs cannot fall through to a fresh operation", async () => {
  const f = await fixture();
  const before = f.snapshot();
  expect(
    f.run(
      [...f.args, "--resume", "12345678-1234-4123-b123-123456789012"],
      false,
    ).error,
  ).toMatch(/intent|operation/i);
  expect(f.snapshot()).toEqual(before);
  mkdirSync(join(f.source, ".cache/release-intents"), { recursive: true });
  writeFileSync(
    f.receipt,
    JSON.stringify({
      tag,
      version,
      sourceDir: f.source,
      kitDir: f.kit,
      mode: "push",
      sourceCommit: f.sourceCommit,
      sourceTree: f.tree,
      guardBaseSha: f.guardBase,
      sourceRemote: "upstream",
      kitRemote: "delivery",
      sourcePushEndpoint: "local:" + f.s,
      kitPushEndpoint: "local:" + f.k,
      createdAt: new Date().toISOString(),
    }),
  );
  const old = f.snapshot();
  const blocked = f.run(f.args, false);
  expect(blocked.error).toMatch(/legacy/i);
  expect(blocked.nextAction).toBe("inspect");
  expect(f.snapshot()).toEqual(old);
  const legacy = readFileSync(f.receipt, "utf8");
  const duplicate = join(f.source, ".cache/release-intents/duplicate.json");
  writeFileSync(duplicate, legacy);
  expect(f.run(f.args, false).error).toMatch(/ambiguous/i);
  renameSync(duplicate, duplicate + ".moved");
  renameSync(f.receipt, f.receipt + ".saved");
  const done = f.run(f.args, true);
  const completed = join(f.source, ".cache/release-intents/completed");
  renameSync(join(completed, done.opId + ".json"), join(f.root, "original"));
  writeFileSync(f.receipt, legacy);
  const refs = f.snapshot().refs;
  const imported = f.run(f.args, true);
  const migrated = JSON.parse(
    readFileSync(join(completed, imported.opId + ".json"), "utf8"),
  );
  expect(migrated.legacyHash).toMatch(/^[a-f0-9]{64}$/);
  expect(migrated.source.attempts).toBe(0);
  expect(migrated.kit.attempts).toBe(0);
  expect(f.snapshot().refs).toEqual(refs);
}, 90000);

test("A2 unreachable execution keeps prepared objects and preserves Kit edits until checkout can finish", async () => {
  const f = await fixture();
  const edits = join(f.kit, "README.md");
  const stop = f.shim(`
if [ "$1" = update-ref ] && [ "$PWD" = "${f.kit}" ]; then
  "${gitBin}" "$@"
  echo editing > "${edits}"
  exit 1
fi`);
  const first = f.run([...f.args, "--local"], false, stop);
  expect(first.stage).toBe("execution");
  expect(first.opId).toBeTruthy();
  const prepared = f.git(f.kit, "rev-parse", "refs/tags/" + tag);
  expect(prepared).toBe(first.kitTagObj);
  expect(f.refs(f.source)).not.toContain("refs/tags/" + tag);
  const conflict = f.run(first.resumeArgs, false);
  expect(conflict.opId).toBe(first.opId);
  expect(readFileSync(edits, "utf8")).toBe("editing\n");
  expect(f.refs(f.source)).not.toContain("refs/tags/" + tag);
  renameSync(edits, join(f.root, "saved-notes"));
  const done = f.run(first.resumeArgs, true);
  expect(done.kitTagObj).toBe(prepared);
  expect(f.git(f.kit, "status", "--porcelain")).toBe("");
  expect(f.refs(f.k)).toBe("");
}, 90000);

test("a local subdirectory is never redirected to its parent Git repository", async () => {
  const f = await fixture();
  const subdir = join(f.s, "ordinary-directory");
  mkdirSync(subdir);
  f.git(f.source, "remote", "set-url", "upstream", subdir);
  const before = f.snapshot();
  const result = f.run([...f.args, "--dry-run"], false);
  expect(result.ok).toBe(false);
  expect(f.snapshot()).toEqual(before);
}, 30000);

test("a confirmed rejection remains recoverable after a disconnected first readback", async () => {
  const f = await fixture();
  const hook = f.hook(f.s, "pre-receive", 'touch "$PWD/rejected"; exit 1');
  const disconnect = f.shim(
    'if [ "$1" = ls-remote ] && [ -e "' + f.s + '/rejected" ]; then exit 1; fi',
  );
  const first = f.run(f.args, false, disconnect);
  expect(first.sourceReadback.outcome).toBe("unknown");
  expect(f.refs(f.s)).toBe("refs/heads/main " + f.guardBase);
  expect(f.refs(f.k)).toBe("");
  renameSync(hook, hook + ".disabled");
  expect(f.run(first.resumeArgs, true).opId).toBe(first.opId);
}, 60000);

test("a remote attempt pins local refs through recovery and terminal readback", async () => {
  const f = await fixture();
  const hook = f.hook(f.k, "pre-receive", "exit 1");
  const partial = f.run(f.args, false);
  expect(partial.sourceReadback.outcome).toBe("confirmed");
  renameSync(hook, hook + ".disabled");
  const ref = "refs/tags/" + tag;
  const expected = f.git(f.source, "rev-parse", ref);
  f.git(f.source, "update-ref", "-d", ref, expected);
  const before = f.snapshot();
  expect(f.run(partial.resumeArgs, false).error).toContain("refs changed");
  expect(f.snapshot()).toEqual(before);
  f.git(f.source, "update-ref", ref, expected);
  expect(f.run(partial.resumeArgs, true).opId).toBe(partial.opId);
}, 60000);

test("replaying an approved plan recovers lost instructions without sending again", async () => {
  const f = await fixture();
  const hook = f.hook(f.k, "pre-receive", "exit 1");
  const preview = f.run([...f.args, "--dry-run"], true);
  const started = f.run(preview.executeArgs, false);
  renameSync(hook, hook + ".disabled");
  const saved = f.snapshot();
  const recovery = f.run(preview.executeCommand, false);
  expect(recovery.nextAction).toBe("resume");
  expect(recovery.resumeArgs).toEqual(started.resumeArgs);
  expect(f.snapshot()).toEqual(saved);
  expect(f.run(recovery.resumeArgs, true).opId).toBe(started.opId);
}, 90000);

test("release properties: invalid options and ambiguous repositories never enter execution", async () => {
  const f = await fixture();
  const before = f.snapshot();
  for (const arg of [
    "--help",
    "-h",
    "--dryrun",
    "--dry-run=true",
    "--kit",
    "--source",
    "--guard-base",
    "--kit-remote",
    "--source-remote",
  ]) {
    const help = arg === "--help" || arg === "-h";
    const inputs =
      help || arg.startsWith("--dry") ? [[arg]] : [[arg, ""], [arg + "=   "]];
    for (const suffix of inputs) {
      const cmd = [
        "bun",
        "--no-install",
        "scripts/kit/cli.ts",
        "release",
        tag,
        ...suffix,
      ];
      const r = Bun.spawnSync(cmd, {
        cwd: f.source,
        env: {
          PATH: process.env.PATH,
          HOME: f.root,
          GIT_ALLOW_PROTOCOL: "file",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });
      expect(r.exitCode, cmd.join(" ")).toBe(help ? 0 : 2);
      expect((help ? r.stdout : r.stderr).toString()).toMatch(
        help
          ? /Usage:.*release/
          : /unknown-flag|empty-flag-value|unexpected-value/,
      );
    }
  }
  expect(f.snapshot()).toEqual(before);
  for (const kit of [f.source, join(f.source, "kit"), join(f.source, ".git")]) {
    const args = f.args.with(5, kit);
    expect(f.run(args, false).error).toMatch(/same Git repository/);
    expect(f.snapshot()).toEqual(before);
  }
  for (const remote of ["upstream", "delivery"]) {
    const args = f.args.with(f.args.indexOf(remote), "absent");
    expect(f.run([...args, "--dry-run"], false).error).toContain(
      "preflight failed",
    );
    expect(f.snapshot()).toEqual(before);
  }
  for (const repo of [f.s, f.k]) {
    const subdir = join(repo, "ordinary", "child");
    mkdirSync(subdir, { recursive: true });
    const source = repo === f.s,
      dir = source ? f.source : f.kit,
      name = source ? "upstream" : "delivery";
    f.git(dir, "remote", "set-url", name, subdir);
    const failed = f.run([...f.args, "--dry-run"], false);
    expect(failed.stage).toBe(source ? "source" : "kit");
    expect(failed.error).toBe("remote-read-failed");
    f.git(dir, "remote", "set-url", name, repo);
    expect(failed.retryArgs).toContain("--dry-run");
    expect(failed.retryArgs).toContain(f.guardBase);
    expect(f.run(failed.retryCommand, true).executeMode).toBe("push");
    expect(f.snapshot()).toEqual(before);
  }

  const tree = f.git(f.kit, "write-tree");
  const old = f.git(f.kit, "commit-tree", tree, "-m", "business");
  const ref = "refs/tags/" + tag;
  for (const name of ["refs/heads/master", "refs/heads/topic/业务", ref]) {
    f.git(f.source, "push", f.k, f.guardBase + ":" + name);
    const saved = f.snapshot();
    const failed = f.run([...f.args, "--dry-run"], false);
    expect(failed.stage).toBe("kit");
    expect(failed.error).toBe(
      name === ref ? "remote-tag-conflict" : "remote-non-kit-refs-present",
    );
    expect(f.snapshot()).toEqual(saved);
    f.git(f.k, "update-ref", "-d", name, f.guardBase);
  }
  for (const annotated of [true, false]) {
    f.git(f.kit, "tag", ...(annotated ? ["-a", "-m", "old"] : []), tag, old);
    const saved = f.snapshot();
    const failed = f.run(
      [...f.args, "--local", "--allow-non-kit-target", "--dry-run"],
      false,
    );
    expect(failed.error).toMatch(
      annotated ? /conflicting commit/ : /lightweight tag/,
    );
    expect(f.snapshot()).toEqual(saved);
    f.git(f.kit, "tag", "-d", tag);
  }
}, 60000);

test("release properties: rejection remains recoverable with either local tag missing or a lost readback", async () => {
  const f = await fixture(),
    caller = await fixture();
  expect(caller.sourceCommit).toBe(f.sourceCommit);
  const untouched = caller.snapshot();
  const tracked = "refs/remotes/upstream/main";
  expect(f.git(f.source, "rev-parse", tracked)).toBe(f.guardBase);
  const preview = f.run(
    [...f.args.map((a) => (a === f.guardBase ? tracked : a)), "--dry-run"],
    true,
  );
  expect(preview.executeArgs).toContain(f.guardBase);
  let next = preview.executeArgs;
  for (const remote of [f.s, f.k]) {
    const side = remote === f.s ? "source" : "kit";
    const hook = f.hook(remote, "pre-receive", 'touch "$PWD/rejected"; exit 1');
    const offline = f.shim(
      'if [ "$1" = ls-remote ] && [ -e "' +
        remote +
        '/rejected" ]; then exit 1; fi',
    );
    const failed = caller.run(next, false, offline);
    expect(failed[side + "Readback"].outcome).toBe("unknown");
    expect(JSON.parse(readFileSync(f.receipt, "utf8"))[side].state).toBe(
      "rejected",
    );
    renameSync(hook, hook + ".off");
    f.git(f.source, "fetch", "upstream");
    expect(f.git(f.source, "rev-parse", tracked)).toBe(
      remote === f.s ? f.guardBase : f.sourceCommit,
    );
    const saved = f.snapshot();
    const replay = caller.run(preview.executeCommand, false);
    expect(replay.resumeArgs).toEqual(failed.resumeArgs);
    expect(replay.resumeArgs).toContain(f.guardBase);
    expect(replay.resumeArgs).toContain(f.source);
    expect(replay.resumeArgs).toContain(f.kit);
    expect(f.snapshot()).toEqual(saved);
    next = replay.resumeArgs;
    const repo = remote === f.s ? f.source : f.kit;
    const ref = "refs/tags/" + tag;
    const id = f.git(repo, "rev-parse", ref);
    f.git(repo, "update-ref", "-d", ref, id);
    const missing = f.snapshot();
    expect(f.run(next, false).error).toContain("refs changed");
    expect(f.snapshot()).toEqual(missing);
    f.git(repo, "update-ref", ref, id);
  }
  const done = caller.run(next, true);
  expect(caller.snapshot()).toEqual(untouched);
  expect(next).toContain(done.opId);
  expect(f.git(f.kit, "status", "--porcelain")).toBe("");
  const dn = join(f.kit, "skills/devnorm/bin/dn");
  expect(f.run([dn, "--version"], true).version).toBe(version);
  f.git(f.source, "remote", "add", "split", f.k);
  f.git(f.source, "remote", "set-url", "--push", "split", f.s);
  const gate = [dn, "gate", "push", "--remote", "split"];
  expect(f.run(gate, true).readback).toBe("not_requested");
  for (const ref of [
    "refs/heads/main",
    "refs/tags/" + tag,
    "refs/tags/" + tag + "^{}",
  ]) {
    const id = f.git(f.s, "rev-parse", ref);
    const wrong = f.git(f.k, "rev-parse", ref);
    const pair = ["--readback-ref", ref, "--expected-sha", id];
    for (const half of [pair.slice(0, 2), pair.slice(2)])
      expect(f.run([...gate, ...half], false).fail.join()).toMatch(/pair/);
    expect(f.run([...gate, ...pair], true).actualSha).toBe(id);
    expect(f.run([...gate, ...pair.with(-1, wrong)], false).readback).toBe(
      "mismatch",
    );
  }

  const verify = ["bun", "run", "verify-kit", tag, "--kit", f.kit];
  const readme = f.git(f.kit, "rev-parse", "HEAD:README.md");
  for (const mode of ["100755", "120000", "160000", "100644"]) {
    const object = mode === "160000" ? done.kitCommit : readme;
    f.git(
      f.kit,
      "update-index",
      "--cacheinfo",
      mode + "," + object + ",README.md",
    );
    const tree = f.git(f.kit, "write-tree");
    const commit = f.git(f.kit, "commit-tree", tree, "-m", "mode " + mode);
    f.git(f.kit, "tag", "-fa", tag, commit, "-m", "mode " + mode);
    const projection = f.run(verify, mode === "100644");
    expect(projection.actualKitTree).toBe(tree);
    expect(projection.expectedKitTree).toBe(done.kitTree);
    expect(projection.ok).toBe(tree === done.kitTree);
  }
}, 90000);

test("release properties: versioned projections verify across checkout upgrades and local mode remains local", async () => {
  const f = await fixture(),
    caller = await fixture();
  const other = caller.snapshot();
  const remotes = () => [f.refs(f.s), f.refs(f.k)];
  const before = remotes();
  const dn = join(f.kit, "skills/devnorm/bin/dn");
  const manifest = () =>
    JSON.parse(readFileSync(join(f.kit, "release.json"), "utf8"));
  for (const old of ["1.0.0", "1.4.0", "1.4.1"]) {
    const outDir = join(f.root, old);
    const oldTag = "v" + old;
    const compiled = await buildKit(f.source, {
      version: old,
      sourceCommit: f.mid,
      sourceTree: f.tree,
      projectionFormat: old === "1.4.1" ? "v2" : "v1",
      outDir,
      dirty: false,
    });
    cpSync(outDir, f.kit, { recursive: true });
    f.git(f.kit, "add", ".");
    f.git(f.kit, "commit", "-m", oldTag);
    f.git(f.kit, "tag", "-a", oldTag, "-m", oldTag);
    f.git(f.source, "tag", "-a", oldTag, f.mid, "-m", oldTag);
    expect(f.run([dn, "--version"], true).version).toBe(old);
    expect(manifest().version).toBe(old);
    expect(manifest().buildHash).toBe(compiled.buildHash);
    const verified = f.run(
      ["bun", "run", "verify-kit", oldTag, "--kit", f.kit],
      true,
    );
    expect(verified.expectedKitTree).toBe(
      f.git(f.kit, "rev-parse", "HEAD^{tree}"),
    );
  }
  const args = [...f.args, "--local", "--dry-run"];
  const restricted = args.filter((arg) => arg !== "--allow-local-verify");
  expect(f.run(restricted, false).error).toContain("--allow-local-verify");
  const implicit = f.run(args, true);
  expect(f.run(restricted, true, { CI: "1" }).buildHash).toBe(
    implicit.buildHash,
  );
  const explicit = caller.run(
    [...args.with(5, f.kit), "--source", f.source],
    true,
  );
  expect(explicit.planHash).toBe(implicit.planHash);
  expect(caller.run(implicit.retryCommand, true).executeMode).toBe("local");
  const original = f.snapshot();
  for (const [repo, file] of [
    [f.kit, "README.md"],
    [f.source, "kit/templates/README.md.tmpl"],
    [f.source, ""],
  ] as const) {
    const target = join(repo, file);
    const change = file
      ? `echo note >> "${target}"`
      : `"${gitBin}" update-ref refs/heads/main ${f.mid}`;
    const race = f.shim(`if [ "$1" = archive ]; then
      "${gitBin}" "$@"
      ${change}
      exit 0
    fi`);
    const stopped = caller.run(explicit.executeArgs, false, race);
    expect(stopped.error).toMatch(
      file ? /working tree is dirty/ : /source refs changed/,
    );
    if (file) {
      expect(readFileSync(target, "utf8")).toEndWith("note\n");
      f.git(repo, "restore", "--", file);
    } else {
      expect(f.git(repo, "rev-parse", "main")).toBe(f.mid);
      f.git(repo, "update-ref", "refs/heads/main", f.sourceCommit, f.mid);
    }
    expect(f.snapshot().refs).toEqual(original.refs);
    expect(f.snapshot().files).toEqual(original.files);
  }
  const done = caller.run(explicit.executeCommand, true);
  expect(done.mode).toBe("local");
  expect(f.git(f.kit, "status", "--porcelain")).toBe("");
  expect(f.run([dn, "--version"], true).version).toBe(version);
  expect(manifest().buildHash).toBe(done.buildHash);
  expect(manifest().sourceCommit).toBe(f.sourceCommit);
  const signed = f.run([...args, "--sign"], false);
  expect(signed.error).toMatch(/failed signature verification/);
  expect(remotes()).toEqual(before);
  expect(caller.snapshot()).toEqual(other);
}, 90000);

test("releaseReview requires every named task against the push baseline, including after preview", async () => {
  const f = await fixture(["A", "B"]);
  const state = { DEVNORM_STATE_DIR: join(f.root, "ledger") };
  const dn = (...args: string[]) =>
    f.run(["bun", "--no-install", "src/dn/cli.ts", ...args], true, state);
  const preview = (ok = false) => f.run([...f.args, "--dry-run"], ok, state);
  const before = f.snapshot();
  expect(preview().error).toContain("no ledger");
  function prepare(task: string) {
    dn(
      "route",
      "--task",
      "release",
      "--core-product",
      "--task-id",
      task,
      "--plan-file",
      "CHANGELOG.md",
    );
    dn(
      "review",
      "prior",
      "--task",
      task,
      "--author",
      "writer",
      "--reviewer",
      "designer",
      "--plan-file",
      "CHANGELOG.md",
      "--verdict",
      "PASS",
    );
    return dn("candidate", "pin", "--task", task, "--author", "writer")
      .candidateId;
  }
  function review(cid: string, base: string) {
    const r = dn(
      "review",
      "open",
      "--base",
      base,
      "--candidate",
      cid,
      "--reviewer",
      "independent",
    );
    dn(
      "review",
      "sign",
      "--review",
      r.reviewId,
      "--reviewer",
      "independent",
      "--verdict",
      "PASS",
    );
  }
  review(prepare("A"), f.guardBase);
  expect(preview().error).toContain("required-formal-task-unavailable:B");
  const b = prepare("B");
  review(b, f.mid);
  expect(preview().error).toContain("review-base-mismatch:B");
  review(b, f.guardBase);
  const plan = preview(true);
  expect(
    f.run(plan.executeArgs, false, {
      DEVNORM_STATE_DIR: join(f.root, "missing"),
    }).error,
  ).toContain("no ledger");
  expect(f.snapshot()).toEqual(before);
  expect(f.run(plan.executeArgs, true, state).ok).toBe(true);
  expect(f.git(f.s, "rev-parse", "main")).toBe(f.sourceCommit);
  expect(f.git(f.k, "rev-parse", tag + "^{}")).toBe(
    f.git(f.k, "rev-parse", "main"),
  );
}, 30000);
