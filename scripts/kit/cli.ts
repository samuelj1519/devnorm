import path from "node:path";
import { runGitTestGuard } from "../../src/guard/test-guard.ts";
import { buildKit } from "../../src/kit/build.ts";
import { releaseVersion, verifyKitProjection } from "../../src/kit/release.ts";
import { checkVendorStatus } from "../../src/kit/vendor.ts";
import { runVerify } from "../../src/kit/verify.ts";
import {
  guardPushSentinel,
  installPushSentinel,
  removePushSentinel,
} from "../../src/permissions/sentinel.ts";
import { checkStandard } from "../../src/spec/check-standard.ts";

const rootDir = path.resolve(import.meta.dir, "../..");

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

const { pos, flags } = parseArgs(process.argv.slice(2));
const cmd = pos[0];
const str = (k: string) =>
  typeof flags[k] === "string" ? (flags[k] as string) : undefined;

switch (cmd) {
  case "check:standard": {
    const res = checkStandard(rootDir);
    console.log(JSON.stringify(res));
    process.exit(res.ok ? 0 : 1);
  }
  case "check:test-guard": {
    const mode = flags.base ? "range" : "staged";
    const res = runGitTestGuard({
      cwd: rootDir,
      mode,
      base: str("base"),
      head: str("head"),
      allowFile: str("allow") ?? "verification/test-guard-allow.json",
    });
    console.log(JSON.stringify(res));
    process.exit(res.ok ? 0 : 1);
  }
  case "build": {
    const res = await buildKit(rootDir, {
      version: str("version"),
      dirty: flags.dirty ? true : undefined,
      outDir: str("out"),
    });
    console.log(
      JSON.stringify({
        ok: true,
        version: res.version,
        dirty: res.dirty,
        buildHash: res.buildHash,
        elapsedMs: res.elapsedMs,
        stats: res.stats,
        outDir: str("out") ?? null,
      }),
    );
    process.exit(0);
  }
  case "verify": {
    const res = await runVerify(rootDir, {
      noCache: Boolean(flags["no-cache"]),
      affected: Boolean(flags.affected),
      base: str("base"),
      guardBase: str("guard-base"),
      skipFormat: Boolean(flags["skip-format"]),
    });
    console.log(JSON.stringify(res));
    process.exit(res.ok ? 0 : 1);
  }
  case "release": {
    const version = pos[1];
    if (!version) {
      console.error(
        "Usage: cli.ts release vX.Y.Z [--kit DIR] [--dry-run] [--local] [--allow-local-verify] [--sign]",
      );
      process.exit(2);
    }
    const res = await releaseVersion({
      sourceDir: str("source") ?? rootDir,
      kitDir: str("kit"),
      version,
      dryRun: Boolean(flags["dry-run"]),
      localOnly: Boolean(flags.local),
      allowLocalVerify: Boolean(flags["allow-local-verify"]),
      sign: Boolean(flags.sign),
      sourceRemote: str("source-remote"),
      kitRemote: str("kit-remote"),
    });
    console.log(JSON.stringify(res));
    process.exit(res.ok ? 0 : 1);
  }
  case "verify-kit": {
    const tag = pos[1];
    const kitDir = str("kit");
    if (!tag || !kitDir) {
      console.error("Usage: cli.ts verify-kit vX.Y.Z --kit DIR [--source DIR]");
      process.exit(2);
    }
    const res = await verifyKitProjection({
      sourceDir: str("source") ?? rootDir,
      kitDir,
      tag,
    });
    console.log(JSON.stringify(res));
    process.exit(res.ok ? 0 : 1);
  }
  case "vendor:status": {
    const res = checkVendorStatus(rootDir);
    console.log(JSON.stringify({ ok: true, vendors: res }));
    process.exit(0);
  }
  case "sentinel": {
    const sub = pos[1];
    const repo = str("repo") ?? rootDir;
    const stateDir = str("state-dir");
    if (sub === "install") {
      console.log(
        JSON.stringify(
          installPushSentinel(repo, { remote: str("remote"), stateDir }),
        ),
      );
      process.exit(0);
    }
    if (sub === "guard") {
      const r = guardPushSentinel(repo, { stateDir });
      console.log(JSON.stringify(r));
      process.exit(r.ok ? 0 : 1);
    }
    if (sub === "remove") {
      console.log(JSON.stringify(removePushSentinel(repo, { stateDir })));
      process.exit(0);
    }
    console.error("Usage: cli.ts sentinel <install|guard|remove>");
    process.exit(2);
  }
  default:
    console.error(
      "Usage: cli.ts <check:standard|check:test-guard|build|verify|release|verify-kit|vendor:status|sentinel>",
    );
    process.exit(2);
}
