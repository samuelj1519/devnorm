import { registerLedger } from "./state.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { git, resolveGitRepoRoot } from "../shared/git.ts";
import {
  RoleConfigSchema,
  RoleTierSchema,
  type RoleConfig,
  type RolesMap,
} from "./gates.ts";

export const HOOK_MARKER = "# devnorm-managed-hook";

export function parseRoleSpec(
  raw: string,
): { ok: true; value: RoleConfig } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "empty-role-spec" };
  }
  const tierOnly = RoleTierSchema.safeParse(trimmed);
  if (tierOnly.success) {
    return { ok: true, value: { tier: tierOnly.data } };
  }
  if (trimmed.includes("=")) {
    const obj: Record<string, string> = {};
    for (const part of trimmed.split(",")) {
      const seg = part.trim();
      if (!seg) return { ok: false, error: `empty-role-segment:${raw}` };
      const eq = seg.indexOf("=");
      if (eq <= 0 || eq === seg.length - 1) {
        return { ok: false, error: `invalid-role-kv:${seg}` };
      }
      const k = seg.slice(0, eq).trim();
      const v = seg.slice(eq + 1).trim();
      if (Object.hasOwn(obj, k)) {
        return { ok: false, error: `duplicate-role-key:${k}` };
      }
      obj[k] = v;
    }
    const parsed = RoleConfigSchema.safeParse(obj);
    if (!parsed.success) {
      return {
        ok: false,
        error: `invalid-role-spec:${parsed.error.issues[0]?.message ?? raw}`,
      };
    }
    return { ok: true, value: parsed.data };
  }
  return { ok: true, value: { model: trimmed } };
}

function splitCommand(raw: string | undefined): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  return raw.trim().split(/\s+/);
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function renderGitHook(
  gateCmd: "commit" | "push",
  fallbackDn: string,
  fallbackBun: string,
): string {
  const quotedFallback = shellQuote(fallbackDn);
  const quotedBun = shellQuote(fallbackBun);
  // Prefer the exact pinned absolute `dn` executable that initialized the hook so an older
  // global `dn` on PATH cannot shadow the newer hook-installed CLI.
  const dnResolveLines = path.isAbsolute(fallbackDn)
    ? [
        `if [ -x ${quotedFallback} ]; then`,
        `  DN_BIN=${quotedFallback}`,
        "elif command -v dn >/dev/null 2>&1; then",
        '  DN_BIN="$(command -v dn)"',
        "else",
        `  echo "devnorm: dn binary not found at ${fallbackDn} or on PATH" >&2`,
        "  exit 1",
        "fi",
      ]
    : [
        "if command -v dn >/dev/null 2>&1; then",
        '  DN_BIN="$(command -v dn)"',
        "else",
        '  echo "devnorm: dn binary not found on PATH" >&2',
        "  exit 1",
        "fi",
      ];
  return [
    "#!/bin/sh",
    HOOK_MARKER,
    "set -e",
    ...dnResolveLines,
    "if command -v bun >/dev/null 2>&1; then",
    '  BUN_BIN="$(command -v bun)"',
    `elif [ -x ${quotedBun} ]; then`,
    `  BUN_BIN=${quotedBun}`,
    'elif [ -x "$HOME/.bun/bin/bun" ]; then',
    '  BUN_BIN="$HOME/.bun/bin/bun"',
    "else",
    '  echo "devnorm: bun runtime not found on PATH" >&2',
    "  exit 1",
    "fi",
    ...(gateCmd === "push"
      ? [
          'if [ -n "$1" ]; then',
          '  exec "$BUN_BIN" --no-install "$DN_BIN" gate push --pre-push --remote "$1"',
          "else",
          '  exec "$BUN_BIN" --no-install "$DN_BIN" gate push --pre-push',
          "fi",
        ]
      : [`exec "$BUN_BIN" --no-install "$DN_BIN" gate ${gateCmd}`]),
    "",
  ].join("\n");
}

function detectDefaultTargetBranch(cwd: string): string | null {
  const originHead = git(
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    { cwd },
  );
  if (originHead.code === 0) {
    const raw = originHead.stdout.trim();
    const prefix = "refs/remotes/origin/";
    if (raw.startsWith(prefix) && raw.length > prefix.length) {
      return raw.slice(prefix.length);
    }
  }
  for (const candidate of ["main", "master"]) {
    if (
      git(["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], {
        cwd,
      }).code === 0
    ) {
      return candidate;
    }
  }
  const sym = git(["symbolic-ref", "--short", "HEAD"], { cwd });
  return sym.code === 0 && sym.stdout.trim() ? sym.stdout.trim() : null;
}

/**
 * Resolve the bundled or invoked `dn` executable path for hook fallback when `dn` is not on PATH.
 */
function resolveFallbackDn(explicit?: string | undefined): string {
  if (explicit) return path.resolve(explicit);
  const argv1 = process.argv[1];
  if (argv1 && existsSync(argv1)) return path.resolve(argv1);
  return "dn";
}

export function initProjectHarness(opts: {
  cwd: string;
  projectId?: string | undefined;
  stateDir?: string | undefined;
  commitCmd?: string | undefined;
  fixCmd?: string | undefined;
  quickCmd?: string | undefined;
  fullCmd?: string | undefined;
  allowFile?: string | undefined;
  targetBranches?: string[] | undefined;
  roles?:
    | {
        design?: string | undefined;
        implement?: string | undefined;
        review?: string | undefined;
        research?: string | undefined;
      }
    | undefined;
  dnBin?: string | undefined;
  installHooks?: boolean | undefined;
  updateConfig?: boolean | undefined;
  forceHooks?: boolean | undefined;
  force?: boolean | undefined;
}) {
  let parsedRoles: RolesMap | undefined;
  if (opts.roles) {
    const acc: RolesMap = {};
    for (const key of ["design", "implement", "review", "research"] as const) {
      const raw = opts.roles[key];
      if (raw === undefined) continue;
      const res = parseRoleSpec(raw);
      if (!res.ok) {
        return { ok: false, error: `invalid-role-${key}:${res.error}` };
      }
      acc[key] = res.value;
    }
    if (Object.keys(acc).length > 0) parsedRoles = acc;
  }

  const installHooks = opts.installHooks ?? true;
  const force = opts.force ?? false;
  const updateConfig = opts.updateConfig ?? false;
  const forceHooks = opts.forceHooks ?? false;
  const fallbackDn = resolveFallbackDn(opts.dnBin);

  const configRoot = resolveGitRepoRoot(opts.cwd) ?? opts.cwd;
  const devnormDir = path.join(configRoot, ".devnorm");
  const configPath = path.join(devnormDir, "config.json");
  const configExists = existsSync(configPath);

  let existingCfg: Record<string, unknown> = {};
  if (configExists) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        if (!force) {
          return {
            ok: false,
            error: "invalid-existing-config",
            configPath,
            detail: `Existing ${configPath} is not a JSON object; fix it or pass --force to replace.`,
          };
        }
      } else {
        existingCfg = parsed as Record<string, unknown>;
      }
    } catch (err) {
      if (!force) {
        return {
          ok: false,
          error: "invalid-existing-config",
          configPath,
          detail: `Existing ${configPath} contains invalid JSON (${err instanceof Error ? err.message : String(err)}); fix it or pass --force to replace.`,
        };
      }
    }
  }

  const commit = splitCommand(opts.commitCmd);
  const fix = splitCommand(opts.fixCmd);
  const quick = splitCommand(opts.quickCmd);
  const full = splitCommand(opts.fullCmd);
  const explicitTargets =
    opts.targetBranches && opts.targetBranches.length > 0
      ? opts.targetBranches
      : undefined;

  const jsonEq = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) === JSON.stringify(b);

  if (configExists && !force && !updateConfig) {
    const ignoredConfigOptions: string[] = [];
    if (
      opts.commitCmd !== undefined &&
      !jsonEq(existingCfg.commitCmd, commit)
    ) {
      ignoredConfigOptions.push("--commit");
    }
    if (opts.fixCmd !== undefined && !jsonEq(existingCfg.fixCmd, fix)) {
      ignoredConfigOptions.push("--fix");
    }
    if (opts.quickCmd !== undefined && !jsonEq(existingCfg.quickCmd, quick)) {
      ignoredConfigOptions.push("--quick");
    }
    if (opts.fullCmd !== undefined && !jsonEq(existingCfg.fullCmd, full)) {
      ignoredConfigOptions.push("--full");
    }
    if (
      opts.allowFile !== undefined &&
      !jsonEq(existingCfg.allowFile, opts.allowFile)
    ) {
      ignoredConfigOptions.push("--allow");
    }
    if (
      explicitTargets !== undefined &&
      !jsonEq(existingCfg.targetBranches, explicitTargets)
    ) {
      ignoredConfigOptions.push("--target-branch");
    }
    if (parsedRoles !== undefined) {
      const existingRoles =
        existingCfg.roles &&
        typeof existingCfg.roles === "object" &&
        !Array.isArray(existingCfg.roles)
          ? (existingCfg.roles as Record<string, unknown>)
          : {};
      const rolesDiffer = Object.entries(parsedRoles).some(
        ([k, v]) => !jsonEq(existingRoles[k], v),
      );
      if (rolesDiffer) {
        ignoredConfigOptions.push("--role-*");
      }
    }
    if (ignoredConfigOptions.length > 0) {
      return {
        ok: false,
        error: "config-exists-without-force",
        configPath,
        ignoredConfigOptions,
        detail: `Existing ${configPath} differs on ${ignoredConfigOptions.join(", ")}; pass --update-config to merge without clobbering other fields/hooks (or --force to also overwrite unmanaged hooks).`,
      };
    }
  }

  const ledger = opts.projectId
    ? registerLedger(configRoot, opts.projectId, opts.stateDir)
    : undefined;
  const installedHooks: string[] = [];
  const skippedHooks: Array<{ hook: string; reason: string }> = [];
  let hooksDir: string | null = null;

  if (installHooks) {
    const rev = git(["rev-parse", "--git-path", "hooks"], { cwd: opts.cwd });
    if (rev.code !== 0) {
      return {
        ok: false,
        error: "not-a-git-repository",
        detail: rev.stderr.trim(),
      };
    }
    const rawHooksPath = rev.stdout.trim();
    hooksDir = path.isAbsolute(rawHooksPath)
      ? rawHooksPath
      : path.resolve(opts.cwd, rawHooksPath);
    mkdirSync(hooksDir, { recursive: true });

    const targets: Array<{ name: string; gate: "commit" | "push" }> = [
      { name: "pre-commit", gate: "commit" },
      { name: "pre-push", gate: "push" },
    ];
    for (const t of targets) {
      const hookPath = path.join(hooksDir, t.name);
      if (existsSync(hookPath)) {
        const existing = readFileSync(hookPath, "utf8");
        if (!existing.includes(HOOK_MARKER) && !force && !forceHooks) {
          skippedHooks.push({
            hook: t.name,
            reason:
              "existing-unmanaged-hook (pass --force-hooks or --force to overwrite)",
          });
          continue;
        }
      }
      writeFileSync(
        hookPath,
        renderGitHook(t.gate, fallbackDn, process.execPath),
        "utf8",
      );
      chmodSync(hookPath, 0o755);
      installedHooks.push(t.name);
    }
  }

  const hooksActive =
    installHooks &&
    installedHooks.includes("pre-commit") &&
    installedHooks.includes("pre-push");

  let configAction: "created" | "updated" | "kept" = "kept";
  if (!configExists || force || updateConfig) {
    mkdirSync(devnormDir, { recursive: true });
    // Merge onto existing config when updating so unspecified fields (quickCmd, fullCmd,
    // healthCmds, roles, etc.) are preserved instead of wiped.
    const cfg: Record<string, unknown> = configExists ? { ...existingCfg } : {};
    if (commit) cfg.commitCmd = commit;
    if (fix) cfg.fixCmd = fix;
    if (quick) cfg.quickCmd = quick;
    if (full) cfg.fullCmd = full;
    if (opts.allowFile) cfg.allowFile = opts.allowFile;
    if (parsedRoles) {
      const prevRoles =
        cfg.roles && typeof cfg.roles === "object" && !Array.isArray(cfg.roles)
          ? (cfg.roles as Record<string, unknown>)
          : {};
      cfg.roles = { ...prevRoles, ...parsedRoles };
    }
    if (explicitTargets) {
      cfg.targetBranches = explicitTargets;
    } else if (
      !Array.isArray(cfg.targetBranches) ||
      cfg.targetBranches.length === 0
    ) {
      const detected = detectDefaultTargetBranch(opts.cwd);
      if (detected) cfg.targetBranches = [detected];
    }
    if (installHooks || cfg.hooksInstalled === undefined) {
      cfg.hooksInstalled = hooksActive;
    }
    configAction = configExists ? "updated" : "created";
    writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  }

  return {
    ok: skippedHooks.length === 0,
    configPath,
    configAction,
    ledger,
    hooksDir,
    installedHooks,
    skippedHooks,
    hooksInstalled: hooksActive,
    fallbackDn,
  };
}
