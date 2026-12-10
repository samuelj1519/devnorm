import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export function sha256Bytes(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256File(filePath: string): string {
  return sha256Bytes(readFileSync(filePath));
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    "{" +
    entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",") +
    "}"
  );
}

export function hashObject(value: unknown): string {
  return sha256Bytes(canonicalJson(value));
}

export interface TreeEntryHash {
  path: string;
  mode: string;
  sha256: string;
}

/**
 * Deterministic tree digest over sorted relative paths, normalized executable bit, and raw bytes.
 * Symlink/OS-independent: only regular files and executable bit (0755 vs 0644) contribute.
 */
export function hashDirectory(
  rootDir: string,
  filter?: (relPath: string) => boolean,
): { treeHash: string; files: TreeEntryHash[] } {
  const files: TreeEntryHash[] = [];

  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(rootDir, abs).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (
          entry.name === ".lake" ||
          entry.name === ".git" ||
          entry.name === "node_modules"
        ) {
          continue;
        }
        walk(abs);
      } else if (entry.isFile()) {
        if (filter && !filter(rel)) continue;
        const st = statSync(abs);
        const mode = (st.mode & 0o111) !== 0 ? "0755" : "0644";
        files.push({ path: rel, mode, sha256: sha256File(abs) });
      }
    }
  }

  walk(rootDir);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest = files
    .map((f) => `${f.mode} ${f.sha256} ${f.path}`)
    .join("\n");
  return { treeHash: sha256Bytes(manifest), files };
}

export function hashFileMap(
  entries: Map<string, { bytes: Uint8Array; mode: "0644" | "0755" }>,
): {
  buildHash: string;
  manifest: TreeEntryHash[];
} {
  const manifest: TreeEntryHash[] = [];
  const keys = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const rel of keys) {
    const item = entries.get(rel)!;
    manifest.push({
      path: rel,
      mode: item.mode,
      sha256: sha256Bytes(item.bytes),
    });
  }
  const canonical = manifest
    .map((m) => `${m.mode} ${m.sha256} ${m.path}`)
    .join("\n");
  return { buildHash: sha256Bytes(canonical), manifest };
}
