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

interface SubcommandSpec {
  valueFlags: ReadonlySet<string>;
  boolFlags: ReadonlySet<string>;
  minPos: number;
  maxPos: number;
  usage: string;
}

const SUBCOMMAND_SPECS: Record<string, SubcommandSpec> = {
  "check:standard": {
    valueFlags: new Set(),
    boolFlags: new Set(),
    minPos: 0,
    maxPos: 0,
    usage: "Usage: cli.ts check:standard",
  },
  "check:test-guard": {
    valueFlags: new Set(["base", "head", "allow"]),
    boolFlags: new Set(),
    minPos: 0,
    maxPos: 0,
    usage:
      "Usage: cli.ts check:test-guard [--base REF] [--head REF] [--allow PATH]",
  },
  build: {
    valueFlags: new Set(["version", "out"]),
    boolFlags: new Set(["dirty"]),
    minPos: 0,
    maxPos: 0,
    usage: "Usage: cli.ts build [--version X.Y.Z] [--out DIR] [--dirty]",
  },
  verify: {
    valueFlags: new Set(["base", "guard-base", "version"]),
    boolFlags: new Set(["no-cache", "affected", "skip-format", "tree-only"]),
    minPos: 0,
    maxPos: 0,
    usage:
      "Usage: cli.ts verify [--no-cache] [--affected] [--base REF] [--guard-base REF] [--version X.Y.Z] [--skip-format] [--tree-only]",
  },
  release: {
    valueFlags: new Set([
      "source",
      "kit",
      "guard-base",
      "source-remote",
      "kit-remote",
      "resume",
      "expect-plan",
    ]),
    boolFlags: new Set([
      "dry-run",
      "local",
      "allow-local-verify",
      "allow-non-kit-target",
      "sign",
    ]),
    minPos: 1,
    maxPos: 1,
    usage:
      'Usage: cli.ts release vX.Y.Z [--kit DIR] [--source DIR] [--dry-run | --expect-plan SHA256 | --resume OP_ID] [--local] [--allow-local-verify] [--allow-non-kit-target] [--sign] [--guard-base SHA] [--source-remote NAME] [--kit-remote NAME]\nNote: Save BASE_SHA=$(git rev-parse origin/main) BEFORE advancing main/origin/main.\nExample (pinned SHA for safe resume): BASE_SHA=$(git rev-parse origin/main) && bun run verify --guard-base "$BASE_SHA" --version X.Y.Z && bun run release vX.Y.Z --kit ../devnorm-kit --kit-remote origin --allow-local-verify --guard-base "$BASE_SHA"',
  },
  "verify-kit": {
    valueFlags: new Set(["kit", "source"]),
    boolFlags: new Set(),
    minPos: 1,
    maxPos: 1,
    usage: "Usage: cli.ts verify-kit vX.Y.Z --kit DIR [--source DIR]",
  },
  "vendor:status": {
    valueFlags: new Set(),
    boolFlags: new Set(),
    minPos: 0,
    maxPos: 0,
    usage: "Usage: cli.ts vendor:status",
  },
  sentinel: {
    valueFlags: new Set(["repo", "remote", "state-dir"]),
    boolFlags: new Set(),
    minPos: 1,
    maxPos: 1,
    usage:
      "Usage: cli.ts sentinel <install|guard|remove> [--repo DIR] [--remote NAME] [--state-dir DIR]",
  },
};

const TOP_LEVEL_USAGE =
  "Usage: cli.ts <check:standard|check:test-guard|build|verify|release|verify-kit|vendor:status|sentinel> [--help]";

function failArgError(payload: Record<string, unknown>): never {
  console.error(JSON.stringify({ ok: false, ...payload }));
  process.exit(2);
}

function parseSubcommandArgs(argv: string[]): {
  cmd: string | undefined;
  pos: string[];
  flags: Record<string, string | boolean>;
} {
  // Handle --help / -h BEFORE any side-effecting command execution
  const helpRequested = argv.some((a) => a === "--help" || a === "-h");
  const firstPos = argv.find((a) => !a.startsWith("-"));
  if (helpRequested) {
    const spec = firstPos ? SUBCOMMAND_SPECS[firstPos] : undefined;
    console.log(spec ? spec.usage : TOP_LEVEL_USAGE);
    process.exit(0);
  }

  const cmd = argv[0];
  if (!cmd || cmd.startsWith("-") || !SUBCOMMAND_SPECS[cmd]) {
    console.error(TOP_LEVEL_USAGE);
    process.exit(2);
  }

  const spec = SUBCOMMAND_SPECS[cmd]!;
  const pos: string[] = [cmd];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eqIdx = a.indexOf("=");
      const k = eqIdx >= 0 ? a.slice(2, eqIdx) : a.slice(2);
      const inlineVal = eqIdx >= 0 ? a.slice(eqIdx + 1) : undefined;
      if (!k) {
        failArgError({ error: "unknown-flag", flag: a });
      }
      if (cmd === "release" && Object.hasOwn(flags, k))
        failArgError({ error: "duplicate-flag", flag: "--" + k });
      if (spec.valueFlags.has(k)) {
        const val = inlineVal !== undefined ? inlineVal : argv[i + 1];
        if (
          val === undefined ||
          (inlineVal === undefined && val.startsWith("-")) ||
          val.trim().length === 0
        ) {
          failArgError({
            error: "missing-or-empty-flag-value",
            flag: `--${k}`,
          });
        }
        flags[k] = val;
        if (inlineVal === undefined) i++;
      } else if (spec.boolFlags.has(k)) {
        if (inlineVal !== undefined) {
          failArgError({
            error: "unexpected-value-for-boolean-flag",
            flag: `--${k}`,
          });
        }
        const next = argv[i + 1];
        if (
          next !== undefined &&
          (next.toLowerCase() === "true" || next.toLowerCase() === "false")
        ) {
          failArgError({
            error: "unexpected-value-for-boolean-flag",
            flag: `--${k}`,
            value: next,
          });
        }
        flags[k] = true;
      } else {
        failArgError({ error: "unknown-flag", flag: `--${k}` });
      }
    } else if (a.startsWith("-") && a.length > 1) {
      failArgError({ error: "unknown-flag", flag: a });
    } else {
      pos.push(a);
    }
  }

  const extraPosCount = pos.length - 1;
  if (extraPosCount > spec.maxPos) {
    failArgError({
      error: "unexpected-positional-arg",
      arg: pos[spec.maxPos + 1],
    });
  }
  if (extraPosCount < spec.minPos) {
    console.error(spec.usage);
    process.exit(2);
  }
  return { cmd, pos, flags };
}

const { cmd, pos, flags } = parseSubcommandArgs(process.argv.slice(2));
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
    process.exit(res.ok && res.verdict === "pass" ? 0 : 1);
  }
  case "build": {
    const res = await buildKit(rootDir, {
      purpose: "preview",
      version: str("version"),
      dirty: flags.dirty ? true : undefined,
      outDir: str("out"),
    });
    console.log(
      JSON.stringify({
        ok: true,
        buildKind: "preview",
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
      treeOnly: Boolean(flags["tree-only"]),
      version: str("version"),
    });
    console.log(JSON.stringify(res));
    process.exit(res.ok ? 0 : 1);
  }
  case "release": {
    const version = pos[1];
    if (!version) {
      console.error(SUBCOMMAND_SPECS.release!.usage);
      process.exit(2);
    }
    const explicitSource = str("source");
    if (
      [flags["dry-run"], flags["expect-plan"], flags.resume].filter(Boolean)
        .length > 1
    )
      failArgError({ error: "conflicting-release-actions" });
    if (!str("kit") && (str("kit-remote") || flags["allow-non-kit-target"]))
      failArgError({ error: "missing-kit-path" });
    const res = await releaseVersion({
      expectPlan: str("expect-plan"),
      resume: str("resume"),
      sourceDir: explicitSource ?? rootDir,
      explicitSourceDir: explicitSource !== undefined,
      kitDir: str("kit"),
      version,
      dryRun: Boolean(flags["dry-run"]),
      localOnly: Boolean(flags.local),
      allowLocalVerify: Boolean(flags["allow-local-verify"]),
      allowNonKitTarget: Boolean(flags["allow-non-kit-target"]),
      sign: Boolean(flags.sign),
      guardBase: str("guard-base"),
      sourceRemote: str("source-remote"),
      kitRemote: str("kit-remote"),
    }).catch((error: unknown) => ({
      ok: false,
      mode: flags["dry-run"] ? "dry-run" : flags.local ? "local" : "push",
      stage: "preflight",
      nextAction: "inspect",
      error: error instanceof Error ? error.message : String(error),
    }));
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
