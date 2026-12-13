import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { git } from "../shared/git.ts";

const VendorEntrySchema = z.object({
  id: z.string().min(1),
  repository: z.string().url(),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  license: z.string().min(1),
  licenseFiles: z.array(z.string().min(1)).min(1),
  noticeFiles: z.array(z.string().min(1)),
  derivedNote: z.string().min(1),
});

export const UpstreamManifestSchema = z.object({
  schemaVersion: z.literal(1),
  ownLicense: z.string().min(1),
  runtimeLicenses: z.array(z.string().min(1)).optional(),
  vendors: z.array(VendorEntrySchema).min(1),
});

export type UpstreamManifest = z.infer<typeof UpstreamManifestSchema>;

export function loadUpstreamManifest(rootDir: string): UpstreamManifest {
  const abs = path.join(rootDir, "vendor", "UPSTREAM.json");
  if (!existsSync(abs)) {
    throw new Error("Missing vendor/UPSTREAM.json");
  }
  return UpstreamManifestSchema.parse(JSON.parse(readFileSync(abs, "utf8")));
}

/**
 * Generates verbatim `THIRD_PARTY_NOTICES.md` satisfying MIT and Apache-2.0 §4(a)-(d)
 * (including verbatim MIT copyright+permission texts, full Apache-2.0 text, and `impeccable/NOTICE.md`).
 * Never linked from Agent `SKILL.md` or cards (0 prompt tokens).
 */
export function renderThirdPartyNotices(rootDir: string): {
  content: string;
  vendorCount: number;
  includedLicenses: string[];
} {
  const manifest = loadUpstreamManifest(rootDir);
  const includedLicenses: string[] = [];
  const sections: string[] = [
    "# Third-Party Notices & Licenses",
    "",
    "DevNorm original standards, formal specifications, harness code, and micro-cards are licensed under MIT (see own license below). Upstream inspirations and third-party notices are preserved verbatim below; no raw upstream skill directories are bundled into agent-reachable paths.",
    "",
  ];

  const ownAbs = path.join(rootDir, manifest.ownLicense);
  if (!existsSync(ownAbs)) {
    throw new Error(`Missing own license file: ${manifest.ownLicense}`);
  }
  sections.push(
    "## DevNorm Own License (MIT)",
    "",
    "```text",
    readFileSync(ownAbs, "utf8").trim(),
    "```",
    "",
  );
  includedLicenses.push(manifest.ownLicense);

  for (const v of manifest.vendors) {
    sections.push(
      `## ${v.id} (${v.license})`,
      "",
      `- Repository: ${v.repository}`,
      `- Pinned Commit: \`${v.commit}\``,
      `- Scope: ${v.derivedNote}`,
      "",
    );
    for (const lf of v.licenseFiles) {
      const abs = path.join(rootDir, lf);
      if (!existsSync(abs)) {
        throw new Error(`Missing vendor license file for ${v.id}: ${lf}`);
      }
      sections.push(
        `### License (${lf})`,
        "",
        "```text",
        readFileSync(abs, "utf8").trim(),
        "```",
        "",
      );
      includedLicenses.push(lf);
    }
    for (const nf of v.noticeFiles) {
      const abs = path.join(rootDir, nf);
      if (!existsSync(abs)) {
        throw new Error(`Missing vendor notice file for ${v.id}: ${nf}`);
      }
      sections.push(
        `### Notice (${nf})`,
        "",
        "```text",
        readFileSync(abs, "utf8").trim(),
        "```",
        "",
      );
      includedLicenses.push(nf);
    }
  }

  if (
    existsSync(path.join(rootDir, "src/guard/javascript.ts")) &&
    !manifest.runtimeLicenses?.length
  )
    throw new Error("Missing runtime license manifest for the bundled parser");
  for (const file of manifest.runtimeLicenses ?? []) {
    sections.push(
      "## Bundled dependency (" + file + ")",
      "",
      readFileSync(path.join(rootDir, file), "utf8").trim(),
      "",
    );
    includedLicenses.push(file);
  }
  return {
    content: sections.join("\n") + "\n",
    vendorCount: manifest.vendors.length,
    includedLicenses,
  };
}

export function checkVendorStatus(rootDir: string): Array<{
  id: string;
  pinned: string;
  remoteHead: string | null;
  status: "up-to-date" | "behind" | "unreachable";
}> {
  const manifest = loadUpstreamManifest(rootDir);
  return manifest.vendors.map((v) => {
    const res = git(["ls-remote", v.repository, "HEAD"], { cwd: rootDir });
    if (res.code !== 0) {
      return {
        id: v.id,
        pinned: v.commit,
        remoteHead: null,
        status: "unreachable" as const,
      };
    }
    const sha = res.stdout.trim().split(/\s+/)[0] ?? null;
    if (!sha)
      return {
        id: v.id,
        pinned: v.commit,
        remoteHead: null,
        status: "unreachable" as const,
      };
    return {
      id: v.id,
      pinned: v.commit,
      remoteHead: sha,
      status: sha === v.commit ? ("up-to-date" as const) : ("behind" as const),
    };
  });
}
