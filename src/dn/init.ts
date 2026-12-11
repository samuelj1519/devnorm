import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { git } from "../shared/git.ts";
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
  return [
    "#!/bin/sh",
    HOOK_MARKER,
    "set -e",
    "if command -v dn >/dev/null 2>&1; then",
    '  DN_BIN="$(command -v dn)"',
    `elif [ -x ${quotedFallback} ]; then`,
    `  DN_BIN=${quotedFallback}`,
    "else",
    `  echo "devnorm: dn binary not found on PATH or at ${fallbackDn}" >&2`,
    "  exit 1",
    "fi",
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
    `exec "$BUN_BIN" --no-install "$DN_BIN" gate ${gateCmd}`,
    "",
  ].join("\n");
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
  commitCmd?: string | undefined;
  fixCmd?: string | undefined;
  quickCmd?: string | undefined;
  fullCmd?: string | undefined;
  allowFile?: string | undefined;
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
  const fallbackDn = resolveFallbackDn(opts.dnBin);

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
        if (!existing.includes(HOOK_MARKER) && !force) {
          skippedHooks.push({
            hook: t.name,
            reason: "existing-unmanaged-hook (pass --force to overwrite)",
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

  const devnormDir = path.join(opts.cwd, ".devnorm");
  const configPath = path.join(devnormDir, "config.json");
  const hooksActive =
    installHooks &&
    installedHooks.includes("pre-commit") &&
    installedHooks.includes("pre-push");

  let configAction: "created" | "updated" | "kept" = "kept";
  if (!existsSync(configPath) || force) {
    mkdirSync(devnormDir, { recursive: true });
    const cfg: Record<string, unknown> = {};
    const commit = splitCommand(opts.commitCmd);
    const fix = splitCommand(opts.fixCmd);
    const quick = splitCommand(opts.quickCmd);
    const full = splitCommand(opts.fullCmd);
    if (commit) cfg.commitCmd = commit;
    if (fix) cfg.fixCmd = fix;
    if (quick) cfg.quickCmd = quick;
    if (full) cfg.fullCmd = full;
    if (opts.allowFile) cfg.allowFile = opts.allowFile;
    if (parsedRoles) cfg.roles = parsedRoles;
    cfg.hooksInstalled = hooksActive;
    configAction = existsSync(configPath) ? "updated" : "created";
    writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  }

  return {
    ok: skippedHooks.length === 0,
    configPath,
    configAction,
    hooksDir,
    installedHooks,
    skippedHooks,
    hooksInstalled: hooksActive,
    fallbackDn,
  };
}
