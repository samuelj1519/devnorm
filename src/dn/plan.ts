import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { gitOrThrow, readGitBlobs, resolveGitRepoRoot } from "../shared/git.ts";
import { hashObject, sha256Bytes } from "../shared/hash.ts";

export const StageSchema = z.enum([
  "candidate",
  "combination",
  "activation",
  "userTask",
  "benefit",
]);
const text = z
  .string()
  .min(1)
  .refine((s) => s === s.trim() && s.isWellFormed());
const CheckSchema = z.strictObject({
  id: text,
  stage: StageSchema,
  target: text,
  assertion: text,
  expected: text.optional(),
  artifact: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  optional: z.boolean().optional(),
});
export type PlanCheck = z.infer<typeof CheckSchema>;
const ManifestSchema = z.strictObject({
  files: z.array(text).min(1),
  checks: z.array(CheckSchema).default([]),
});

export function parseUniqueJson(raw: string): unknown {
  let count = 0;
  const parsed = JSON.parse(raw, (_, value) => {
    if (value && typeof value === "object" && !Array.isArray(value))
      count += Object.keys(value).length;
    return value;
  });
  // Each colon outside a string declares a key. JSON.parse collapses duplicates,
  // including keys written with different Unicode escapes.
  const keys = raw.replace(/"(?:[^"\\]|\\.)*"/g, "").match(/:/g);
  if (count !== (keys?.length ?? 0)) throw new Error("duplicate-json-key");
  return parsed;
}

function readFiles(cwd: string, names: string[], tree?: string) {
  for (const name of names) {
    if (
      !name.isWellFormed() ||
      name !== name.trim() ||
      /^[a-z]:/i.test(name) ||
      /[\\\x00-\x1f\x7f]/.test(name) ||
      name
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            part.toLowerCase() === ".git",
        )
    )
      throw new Error("invalid-plan-set-path:" + name);
  }
  if (tree === undefined) {
    return names.map((name) => {
      let current = cwd;
      const parts = name.split("/");
      for (const [i, part] of parts.entries()) {
        current = path.join(current, part);
        const stat = lstatSync(current);
        if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())
          throw new Error("invalid-plan-set-file:" + name);
      }
      return readFileSync(current);
    });
  }
  const entries = gitOrThrow(
    [
      "ls-tree",
      "--full-tree",
      "-z",
      tree,
      "--",
      ...names.map((name) => ":(literal)" + name),
    ],
    { cwd },
  );
  const oids = new Map<string, string>();
  for (const entry of entries.split("\0")) {
    const match = /^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (match) oids.set(match[2]!, match[1]!);
  }
  const ids = names.map((name) => {
    const id = oids.get(name);
    if (!id) throw new Error("invalid-plan-set-file:" + name);
    return id;
  });
  const blobs = readGitBlobs(cwd, ids);
  return ids.map((id) => blobs.get(id)!);
}

export function readPlanSet(cwd: string, name: string, tree?: string) {
  const root = tree === undefined ? resolveGitRepoRoot(cwd) : cwd;
  if (!root) throw new Error("plan-set-requires-repo");
  const raw = readFiles(root, [name], tree)[0]!;
  const { files, checks } = ManifestSchema.parse(
    parseUniqueJson(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
  );
  if (new Set([name, ...files]).size !== files.length + 1)
    throw new Error("duplicate-plan-set-path");
  const keys = checks.map(({ stage, target, id }) =>
    JSON.stringify([stage, target, id]),
  );
  if (new Set(keys).size !== checks.length)
    throw new Error("duplicate-plan-set-check");
  files.sort();
  const contents = readFiles(root, files, tree);
  const digest = hashObject({
    manifest: [name, sha256Bytes(raw)],
    files: files.map((file, i) => [file, sha256Bytes(contents[i]!)]),
  });
  return { digest, checks };
}
