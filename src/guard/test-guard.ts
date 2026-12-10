import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { git, gitOrThrow } from "../shared/git.ts";
import { sha256Bytes } from "../shared/hash.ts";

export type GuardRuleId =
  | "delete-or-rename"
  | "assertion-decrease"
  | "new-skip"
  | "source-and-assertion";

export interface GuardViolation {
  rule: GuardRuleId;
  file: string;
  detail: string;
}

export interface GuardReport {
  ok: boolean;
  mode: "staged" | "range";
  base: string;
  violations: GuardViolation[];
  checkedTestFiles: number;
  checkedSourceFiles: number;
}

const ExceptionEntrySchema = z.object({
  file: z.string().min(1),
  rule: z.enum([
    "delete-or-rename",
    "assertion-decrease",
    "new-skip",
    "source-and-assertion",
  ]),
  status: z.enum(["approved", "pending"]),
  approver: z.string().min(1).nullable(),
  approvedAt: z.string().datetime({ offset: true }).nullable(),
  reason: z.string().min(1),
  diffSha256: z.string().regex(/^[0-9a-f]{64}$/),
  reviewRef: z
    .object({
      path: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .nullable(),
});

const ExceptionsFileSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.array(ExceptionEntrySchema),
});

const SOURCE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cpp",
  ".h",
  ".lean",
]);

const ASSERTION_IDENTIFIERS = new Set([
  "expect",
  "assert",
  "assertEquals",
  "assertStrictEquals",
  "assertThrows",
  "assertRejects",
  "assertEqual",
  "assertNotEqual",
  "deepStrictEqual",
  "strictEqual",
  "assert_eq",
  "assert_ne",
]);

const SKIP_METHODS = new Set([
  "skip",
  "only",
  "todo",
  "skipIf",
  "skipif",
  "runIf",
  "todoIf",
  "if",
  "Skip",
  "SkipNow",
  "Skipf",
]);
const SKIP_TOP_LEVEL = new Set([
  "xit",
  "xdescribe",
  "xtest",
  "fit",
  "fdescribe",
  "ftest",
]);

export function isTestFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  return (
    norm.startsWith("tests/") ||
    norm.includes("/__tests__/") ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(norm) ||
    /_test\.(go|py|rs)$/.test(norm) ||
    /test_.*\.py$/.test(path.basename(norm))
  );
}

export function isSourceFile(relPath: string): boolean {
  if (isTestFile(relPath)) return false;
  return SOURCE_EXTS.has(path.extname(relPath));
}

export interface TokenMetrics {
  assertions: number;
  skips: number;
  assertionLines: string[];
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

function canStartRegex(prevSignificantChar: string, prevWord: string): boolean {
  if (!prevSignificantChar) return true;
  if ("([{:;,=!?&|+-*%^~<>".includes(prevSignificantChar)) return true;
  if (REGEX_PREV_KEYWORDS.has(prevWord)) return true;
  return false;
}

/**
 * Line-preserving lexical stripper handling:
 * - JS/TS comments (`//`, `/* ... *\/`), strings (`'`, `"`), regex literals (`/.../` incl. char classes `[...]`),
 *   and nested template literals (`` `...${code}...` `` preserving embedded code expressions!).
 * - Python comments (`#`) and triple-quoted strings (`"""`, `'''`).
 * - Rust lifetime tokens (`'a`) and `#[ignore]` attributes (preserved as `#` non-comment in Rust).
 */
export function stripCommentsAndStrings(source: string, ext = ".ts"): string {
  const isPython = ext === ".py";
  const isRust = ext === ".rs";
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  let prevSig = "";
  let prevWord = "";
  const templateBraceStack: number[] = [];

  const pushSpace = (ch: string) => out.push(ch === "\n" ? "\n" : " ");

  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Python `#` comment & triple-quoted strings
    if (isPython && ch === "#") {
      while (i < n && source[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (
      isPython &&
      (source.startsWith('"""', i) || source.startsWith("'''", i))
    ) {
      const delim = source.slice(i, i + 3);
      out.push("   ");
      i += 3;
      while (i < n && !source.startsWith(delim, i)) {
        if (source[i] === "\\" && i + 1 < n) {
          pushSpace(source[i]!);
          pushSpace(source[i + 1]!);
          i += 2;
          continue;
        }
        pushSpace(source[i]!);
        i++;
      }
      if (i < n) {
        out.push("   ");
        i += 3;
      }
      prevSig = '"';
      prevWord = "";
      continue;
    }

    // C-family `//` and `/* ... */` comments
    if (!isPython && ch === "/" && next === "/") {
      out.push("  ");
      i += 2;
      while (i < n && source[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (!isPython && ch === "/" && next === "*") {
      out.push("  ");
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        pushSpace(source[i]!);
        i++;
      }
      if (i < n) {
        out.push("  ");
        i += 2;
      }
      continue;
    }

    // JS/TS regex literal `/.../` (prevents `/'/` from swallowing the rest of the file!)
    if (
      !isPython &&
      !isRust &&
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      canStartRegex(prevSig, prevWord)
    ) {
      out.push(" ");
      i++;
      let inClass = false;
      while (i < n && source[i] !== "\n") {
        const rc = source[i]!;
        if (rc === "\\" && i + 1 < n) {
          out.push("  ");
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          out.push(" ");
          i++;
          while (i < n && /[a-z]/i.test(source[i]!)) {
            out.push(" ");
            i++;
          }
          break;
        }
        out.push(" ");
        i++;
      }
      prevSig = "/";
      prevWord = "";
      continue;
    }

    // Rust lifetime `'a` / `'static` (do not mistake for char/string literal)
    if (
      isRust &&
      ch === "'" &&
      next &&
      /[A-Za-z_]/.test(next) &&
      source[i + 2] !== "'"
    ) {
      out.push(ch);
      i++;
      continue;
    }

    // Single / double quoted strings
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(" ");
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < n) {
          pushSpace(source[i]!);
          pushSpace(source[i + 1]!);
          i += 2;
          continue;
        }
        if (source[i] === "\n" && !isPython) break;
        pushSpace(source[i]!);
        i++;
      }
      if (i < n && source[i] === quote) {
        out.push(" ");
        i++;
      }
      prevSig = quote;
      prevWord = "";
      continue;
    }

    // JS/TS template literal with `${ ... }` code preservation
    if (!isPython && !isRust && ch === "`") {
      out.push(" ");
      i++;
      while (i < n && source[i] !== "`") {
        if (source[i] === "\\" && i + 1 < n) {
          pushSpace(source[i]!);
          pushSpace(source[i + 1]!);
          i += 2;
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          out.push("  ");
          i += 2;
          templateBraceStack.push(1);
          prevSig = "{";
          prevWord = "";
          break;
        }
        pushSpace(source[i]!);
        i++;
      }
      if (i < n && source[i] === "`") {
        out.push(" ");
        i++;
        prevSig = "`";
        prevWord = "";
      }
      continue;
    }

    // Track braces inside template `${ ... }` so closing `}` resumes template string mode
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1]!++;
      } else if (ch === "}") {
        const depth = --templateBraceStack[templateBraceStack.length - 1]!;
        if (depth === 0) {
          templateBraceStack.pop();
          out.push(" ");
          i++;
          // Resume scanning template literal tail until `` ` `` or next `${`
          while (i < n && source[i] !== "`") {
            if (source[i] === "\\" && i + 1 < n) {
              pushSpace(source[i]!);
              pushSpace(source[i + 1]!);
              i += 2;
              continue;
            }
            if (source[i] === "$" && source[i + 1] === "{") {
              out.push("  ");
              i += 2;
              templateBraceStack.push(1);
              prevSig = "{";
              prevWord = "";
              break;
            }
            pushSpace(source[i]!);
            i++;
          }
          if (i < n && source[i] === "`") {
            out.push(" ");
            i++;
            prevSig = "`";
            prevWord = "";
          }
          continue;
        }
      }
    }

    out.push(ch);
    if (!/\s/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(ch)) {
        if (/[A-Za-z0-9_$]/.test(prevSig)) prevWord += ch;
        else prevWord = ch;
      } else {
        prevWord = "";
      }
      prevSig = ch;
    }
    i++;
  }
  return out.join("");
}

export function scanTestMetrics(
  source: string,
  filePath = "file.test.ts",
): TokenMetrics {
  const ext = path.extname(filePath);
  const cleaned = stripCommentsAndStrings(source, ext);
  const rawLines = source.split("\n");
  const cleanLines = cleaned.split("\n");
  let assertions = 0;
  let skips = 0;
  const assertionLines: string[] = [];

  const tokenRe = /(\.)?\b([A-Za-z_$][A-Za-z0-9_$]*)\b(\s*:\s*true\b)?/g;
  for (let idx = 0; idx < cleanLines.length; idx++) {
    const line = cleanLines[idx]!;
    let lineHasAssertion = false;

    // Rust `#[ignore]` (Python `@pytest.mark.skip` / `skipif` / `@unittest.skip` are caught by `.skip` / `.skipif`)
    if (/#\[\s*ignore\b/.test(line)) skips++;

    let m: RegExpExecArray | null;
    tokenRe.lastIndex = 0;
    while ((m = tokenRe.exec(line)) !== null) {
      const hasDot = Boolean(m[1]);
      const ident = m[2]!;
      const colonTrue = Boolean(m[3]);

      if (!hasDot && SKIP_TOP_LEVEL.has(ident)) {
        skips++;
      } else if (hasDot && SKIP_METHODS.has(ident)) {
        skips++;
      } else if (
        !hasDot &&
        colonTrue &&
        (ident === "skip" || ident === "only" || ident === "todo")
      ) {
        skips++;
      }

      if (!hasDot && ASSERTION_IDENTIFIERS.has(ident)) {
        assertions++;
        lineHasAssertion = true;
      } else if (
        hasDot &&
        (ident === "assert" ||
          ident === "strictEqual" ||
          ident === "deepStrictEqual" ||
          ident === "equal" ||
          ident === "throws")
      ) {
        assertions++;
        lineHasAssertion = true;
      }
    }
    if (lineHasAssertion) {
      const trimmed = (rawLines[idx] ?? "").trim();
      if (trimmed) assertionLines.push(trimmed);
    }
  }

  return { assertions, skips, assertionLines };
}

function multisetDiffRemoved(before: string[], after: string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of after) counts.set(line, (counts.get(line) ?? 0) + 1);
  const removed: string[] = [];
  for (const line of before) {
    const c = counts.get(line) ?? 0;
    if (c > 0) counts.set(line, c - 1);
    else removed.push(line);
  }
  return removed;
}

function loadApprovedExceptions(
  rootDir: string,
  allowFile: string | undefined,
): Map<string, z.infer<typeof ExceptionEntrySchema>> {
  const map = new Map<string, z.infer<typeof ExceptionEntrySchema>>();
  if (!allowFile) return map;
  const abs = path.isAbsolute(allowFile)
    ? allowFile
    : path.join(rootDir, allowFile);
  if (!existsSync(abs)) return map;
  const parsed = ExceptionsFileSchema.parse(
    JSON.parse(readFileSync(abs, "utf8")),
  );
  for (const e of parsed.entries) {
    if (e.status !== "approved" || !e.approver || !e.approvedAt || !e.reviewRef)
      continue;
    const revAbs = path.isAbsolute(e.reviewRef.path)
      ? e.reviewRef.path
      : path.join(rootDir, e.reviewRef.path);
    if (!existsSync(revAbs)) continue;
    const actualSha = sha256Bytes(readFileSync(revAbs));
    if (actualSha !== e.reviewRef.sha256) continue;
    map.set(`${e.rule}:${e.file}`, e);
  }
  return map;
}

export interface SnapshotPair {
  file: string;
  status: string;
  before: string | null;
  after: string | null;
  diffSha256: string;
}

export function evaluateTestGuard(
  pairs: SnapshotPair[],
  approvedExceptions: Map<string, z.infer<typeof ExceptionEntrySchema>>,
): {
  violations: GuardViolation[];
  checkedTestFiles: number;
  checkedSourceFiles: number;
} {
  const violations: GuardViolation[] = [];
  let checkedTestFiles = 0;
  let checkedSourceFiles = 0;

  const hasSourceChange = pairs.some((p) => isSourceFile(p.file));
  for (const p of pairs) {
    if (isSourceFile(p.file)) checkedSourceFiles++;
  }

  const isExempt = (rule: GuardRuleId, p: SnapshotPair): boolean => {
    const ex = approvedExceptions.get(`${rule}:${p.file}`);
    return Boolean(ex && ex.diffSha256 === p.diffSha256);
  };

  for (const p of pairs) {
    if (!isTestFile(p.file)) continue;
    checkedTestFiles++;

    if (p.status.startsWith("D") || p.status.startsWith("R")) {
      if (!isExempt("delete-or-rename", p)) {
        violations.push({
          rule: "delete-or-rename",
          file: p.file,
          detail: `Test file deleted or renamed (${p.status}) without verified external approval.`,
        });
      }
      continue;
    }

    const beforeMetrics = p.before
      ? scanTestMetrics(p.before, p.file)
      : { assertions: 0, skips: 0, assertionLines: [] };
    const afterMetrics = p.after
      ? scanTestMetrics(p.after, p.file)
      : { assertions: 0, skips: 0, assertionLines: [] };

    if (afterMetrics.assertions < beforeMetrics.assertions) {
      if (!isExempt("assertion-decrease", p)) {
        violations.push({
          rule: "assertion-decrease",
          file: p.file,
          detail: `Assertion count dropped from ${beforeMetrics.assertions} to ${afterMetrics.assertions}.`,
        });
      }
    }

    if (afterMetrics.skips > beforeMetrics.skips) {
      if (!isExempt("new-skip", p)) {
        violations.push({
          rule: "new-skip",
          file: p.file,
          detail: `Skip/only markers increased from ${beforeMetrics.skips} to ${afterMetrics.skips}.`,
        });
      }
    }

    if (hasSourceChange && p.before !== null) {
      const removedAssertions = multisetDiffRemoved(
        beforeMetrics.assertionLines,
        afterMetrics.assertionLines,
      );
      if (
        removedAssertions.length > 0 &&
        !isExempt("source-and-assertion", p)
      ) {
        violations.push({
          rule: "source-and-assertion",
          file: p.file,
          detail: `Existing assertion modified/removed alongside production source changes (${removedAssertions.length} line(s)).`,
        });
      }
    }
  }

  return { violations, checkedTestFiles, checkedSourceFiles };
}

function readGitBlob(cwd: string, spec: string): string | null {
  const r = git(["show", spec], { cwd });
  return r.code === 0 ? r.stdout : null;
}

export function runGitTestGuard(opts: {
  cwd: string;
  mode: "staged" | "range";
  base?: string | undefined;
  head?: string | undefined;
  allowFile?: string | undefined;
}): GuardReport {
  const base = opts.base ?? "HEAD";
  const head = opts.head ?? "HEAD";
  const diffArgs =
    opts.mode === "staged"
      ? ["diff", "--cached", "--name-status", "-M"]
      : ["diff", "--name-status", "-M", `${base}..${head}`];

  const nameStatus = gitOrThrow(diffArgs, { cwd: opts.cwd }).trim();
  const lines = nameStatus ? nameStatus.split("\n") : [];
  const pairs: SnapshotPair[] = [];

  for (const line of lines) {
    const parts = line.split("\t");
    const status = parts[0] ?? "";
    const oldFile = parts[1] ?? "";
    const newFile = status.startsWith("R") ? (parts[2] ?? oldFile) : oldFile;
    if (!oldFile) continue;

    // Only read blobs for test files; source/non-test files only signal `hasSourceChange`
    // (avoids spawning thousands of `git show` subprocesses on large doc/archive cleanups).
    if (!isTestFile(oldFile) && !isTestFile(newFile)) {
      if (isSourceFile(oldFile) || isSourceFile(newFile)) {
        pairs.push({
          file: oldFile,
          status,
          before: null,
          after: null,
          diffSha256: "",
        });
      }
      continue;
    }

    let before: string | null = null;
    let after: string | null = null;
    if (opts.mode === "staged") {
      before = status.startsWith("A")
        ? null
        : readGitBlob(opts.cwd, `HEAD:${oldFile}`);
      after = status.startsWith("D")
        ? null
        : readGitBlob(opts.cwd, `:${newFile}`);
    } else {
      before = status.startsWith("A")
        ? null
        : readGitBlob(opts.cwd, `${base}:${oldFile}`);
      after = status.startsWith("D")
        ? null
        : readGitBlob(opts.cwd, `${head}:${newFile}`);
    }
    const diffSha256 = sha256Bytes(`${before ?? ""}\0${after ?? ""}`);
    pairs.push({ file: oldFile, status, before, after, diffSha256 });
  }

  const exceptions = loadApprovedExceptions(opts.cwd, opts.allowFile);
  const { violations, checkedTestFiles, checkedSourceFiles } =
    evaluateTestGuard(pairs, exceptions);
  return {
    ok: violations.length === 0,
    mode: opts.mode,
    base,
    violations,
    checkedTestFiles,
    checkedSourceFiles,
  };
}
