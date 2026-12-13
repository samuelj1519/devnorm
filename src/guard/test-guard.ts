import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  changedDiscovery,
  discoverTests,
  isTestFile,
  JS_FILE,
  runnerConfig,
} from "./discovery.ts";
import { jsMetrics, type JsMetrics } from "./javascript.ts";
export { isTestFile } from "./discovery.ts";
import {
  git,
  gitBuffer,
  readGitBlobs,
  gitOrThrow,
  resolveGitRepoRoot,
} from "../shared/git.ts";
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

export interface ExternalApprovalSource {
  kind: "allowFile" | "reviewRef";
  path: string;
  sha256: string;
}

export interface GuardPending {
  file: string;
  site: string;
  detail: string;
}

type ExceptionCheck = {
  file: string;
  rule: GuardRuleId | "pending";
  diffSha256: string;
  status: "matched" | "diff-mismatch" | "unverified";
  reviewRef?: { path: string; sha256: string } | null;
};

interface Assessment {
  exceptionChecks?: ExceptionCheck[];
  next?: string;
  verdict: "pass" | "pending" | "fail";
  pending: GuardPending[];
  violations: GuardViolation[];
  discovery: ReturnType<typeof discoverTests>;
  checkedTestFiles: number;
  checkedSourceFiles: number;
}

export interface GuardReport extends Assessment {
  ok: boolean;
  mode: "staged" | "range";
  base: string;
  externalApprovalSources?: ExternalApprovalSource[] | undefined;
}

const ExceptionEntrySchema = z.object({
  file: z.string().min(1),
  rule: z.enum([
    "delete-or-rename",
    "assertion-decrease",
    "new-skip",
    "source-and-assertion",
    "pending",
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

export function isSourceFile(relPath: string): boolean {
  if (isTestFile(relPath)) return false;
  return SOURCE_EXTS.has(path.extname(relPath));
}

const TEST_API_ROOTS = new Set([
  "test",
  "it",
  "describe",
  "suite",
  "context",
  "specify",
  "bench",
  "fixture",
  "scenario",
  "story",
  "xtest",
  "xit",
  "xdescribe",
  "ftest",
  "fit",
  "fdescribe",
]);

const TEST_API_CHAIN_PROPS = new Set([
  ...TEST_API_ROOTS,
  "concurrent",
  "serial",
  "sequential",
  "failing",
  "each",
  "for",
  "only",
  "skip",
  "todo",
  "skipIf",
  "skipif",
  "runIf",
  "todoIf",
  "if",
  "step",
  "extend",
]);

const ASSERT_API_ROOTS = new Set(["assert", "Assert", "chai", "self", "t"]);

const ASSERT_MEMBER_METHODS = new Set([
  "assert",
  "equal",
  "notEqual",
  "strictEqual",
  "notStrictEqual",
  "deepEqual",
  "notDeepEqual",
  "deepStrictEqual",
  "notDeepStrictEqual",
  "ok",
  "fail",
  "throws",
  "doesNotThrow",
  "rejects",
  "doesNotReject",
  "match",
  "doesNotMatch",
  "ifError",
]);

const TEST_FRAMEWORK_MODULES = new Set([
  "bun:test",
  "vitest",
  "@jest/globals",
  "node:test",
  "mocha",
  "ava",
  "tape",
  "playwright",
  "@playwright/test",
  "uvu",
  "tap",
]);

const ASSERT_FRAMEWORK_MODULES = new Set([
  "node:assert",
  "node:assert/strict",
  "assert",
  "assert/strict",
  "chai",
  "power-assert",
]);

interface ImportedTestAliases {
  testAliases: Set<string>;
  testNamespaces: Set<string>;
  expectAliases: Set<string>;
  assertReceivers: Set<string>;
  namedAssertFns: Set<string>;
}

function extractImportedAliases(commentStripped: string): ImportedTestAliases {
  const aliases: ImportedTestAliases = {
    testAliases: new Set(),
    testNamespaces: new Set(),
    expectAliases: new Set(),
    assertReceivers: new Set(),
    namedAssertFns: new Set(),
  };
  const registerNamed = (mod: string, body: string) => {
    const isTestMod = TEST_FRAMEWORK_MODULES.has(mod);
    const isAssertMod = ASSERT_FRAMEWORK_MODULES.has(mod);
    if (!isTestMod && !isAssertMod) return;
    for (const rawSpec of body.split(",")) {
      const spec = rawSpec.replace(/^\s*type\s+/, "").trim();
      if (!spec) continue;
      const parts = spec.split(/\s+as\s+|\s*:\s*/);
      const orig = parts[0]?.trim() ?? "";
      const local = (parts[1] ?? orig).trim();
      if (!orig || !local) continue;
      if (isTestMod) {
        if (TEST_API_ROOTS.has(orig)) aliases.testAliases.add(local);
        if (orig === "expect") aliases.expectAliases.add(local);
        if (orig === "assert") aliases.assertReceivers.add(local);
      }
      if (isAssertMod) {
        if (orig === "strict" || orig === "assert" || orig === "default") {
          aliases.assertReceivers.add(local);
        }
        if (ASSERT_MEMBER_METHODS.has(orig)) {
          aliases.namedAssertFns.add(local);
        }
      }
    }
  };
  const registerDefault = (mod: string, name: string) => {
    if (!name) return;
    if (TEST_FRAMEWORK_MODULES.has(mod)) aliases.testAliases.add(name);
    if (ASSERT_FRAMEWORK_MODULES.has(mod)) aliases.assertReceivers.add(name);
  };
  const registerNamespace = (mod: string, name: string) => {
    if (!name) return;
    if (TEST_FRAMEWORK_MODULES.has(mod)) aliases.testNamespaces.add(name);
    if (ASSERT_FRAMEWORK_MODULES.has(mod)) aliases.assertReceivers.add(name);
  };

  // ES imports: import def, { a as b } from "mod" | import * as ns from "mod"
  // Negative lookahead prevents crossing a semicolon-less side-effect `import "./setup"` line.
  const importRe =
    /\bimport\s+((?:(?!\bimport\b)[^;])+?)\s+from\s+["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(commentStripped)) !== null) {
    const clause = m[1]!.trim();
    const mod = m[2]!.trim();
    if (
      !TEST_FRAMEWORK_MODULES.has(mod) &&
      !ASSERT_FRAMEWORK_MODULES.has(mod)
    ) {
      continue;
    }
    const nsMatch = /^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(clause);
    if (nsMatch) {
      registerNamespace(mod, nsMatch[1]!);
      continue;
    }
    const braceMatch = /\{([^}]*)\}/.exec(clause);
    if (braceMatch) {
      registerNamed(mod, braceMatch[1]!);
      const beforeBrace = clause
        .slice(0, braceMatch.index)
        .replace(/,\s*$/, "")
        .trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeBrace)) {
        registerDefault(mod, beforeBrace);
      }
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clause)) {
      registerDefault(mod, clause);
    }
  }

  // CommonJS requires: const { a: b } = require("mod") | const x = require("mod")
  const reqRe =
    /\b(?:const|let|var)\s+(?:\{([^}]*)\}|([A-Za-z_$][A-Za-z0-9_$]*))\s*=\s*require\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = reqRe.exec(commentStripped)) !== null) {
    const mod = m[3]!.trim();
    if (m[1]) registerNamed(mod, m[1]);
    if (m[2]) registerDefault(mod, m[2]);
  }
  return aliases;
}

function scanBalancedBackward(cleaned: string, closeIdx: number): number {
  const closeCh = cleaned[closeIdx]!;
  const openCh = closeCh === ")" ? "(" : closeCh === "]" ? "[" : "{";
  let depth = 0;
  let i = closeIdx;
  while (i >= 0) {
    const ch = cleaned[i]!;
    if (ch === closeCh) depth++;
    else if (ch === openCh) {
      depth--;
      if (depth === 0) return i;
    }
    i--;
  }
  return 0;
}

function extractReceiverChainBeforeDot(
  cleaned: string,
  dotIdx: number,
): string[] {
  const segments: string[] = [];
  let p = dotIdx - 1;
  for (let steps = 0; steps < 8 && p >= 0; steps++) {
    while (p >= 0 && /\s/.test(cleaned[p]!)) p--;
    if (p < 0) break;
    // Skip trailing call/index/generic suffix on chain segment (e.g., `test.each<Row>([[1]]).skip`)
    while (
      p >= 0 &&
      (cleaned[p] === ")" || cleaned[p] === "]" || cleaned[p] === ">")
    ) {
      if (cleaned[p] === ">") {
        let angle = 0;
        let q = p;
        let matched = false;
        while (q >= 0) {
          if (cleaned[q] === ">") angle++;
          else if (cleaned[q] === "<") {
            angle--;
            if (angle === 0) {
              p = q - 1;
              matched = true;
              break;
            }
          } else if (cleaned[q] === ";") {
            break;
          }
          q--;
        }
        if (!matched) break;
      } else {
        p = scanBalancedBackward(cleaned, p) - 1;
      }
      while (p >= 0 && /\s/.test(cleaned[p]!)) p--;
    }
    if (p < 0 || !/[A-Za-z0-9_$]/.test(cleaned[p]!)) break;
    const end = p + 1;
    while (p >= 0 && /[A-Za-z0-9_$]/.test(cleaned[p]!)) p--;
    const id = cleaned.slice(p + 1, end);
    segments.unshift(id);
    while (p >= 0 && /\s/.test(cleaned[p]!)) p--;
    if (p >= 0 && cleaned[p] === ".") {
      p--;
      if (p >= 0 && cleaned[p] === "?") p--;
      continue;
    }
    break;
  }
  return segments;
}

function isTestApiReceiver(
  cleaned: string,
  dotIdx: number,
  ext: string,
  aliases: ImportedTestAliases,
): boolean {
  const chain = extractReceiverChainBeforeDot(cleaned, dotIdx);
  if (chain.length === 0) return false;
  if (ext === ".go") {
    return true;
  }
  if (ext === ".py") {
    return (
      chain.includes("pytest") ||
      chain.includes("mark") ||
      chain.includes("unittest") ||
      chain[0] === "self"
    );
  }
  const root = chain[0]!;
  if (aliases.testNamespaces.has(root)) {
    if (chain.length < 2) return false;
    return chain.slice(1).every((seg) => TEST_API_CHAIN_PROPS.has(seg));
  }
  if (!TEST_API_ROOTS.has(root) && !aliases.testAliases.has(root)) {
    return false;
  }
  return chain.slice(1).every((seg) => TEST_API_CHAIN_PROPS.has(seg));
}

function isAssertApiReceiver(
  cleaned: string,
  dotIdx: number,
  ext: string,
  aliases: ImportedTestAliases,
): boolean {
  const chain = extractReceiverChainBeforeDot(cleaned, dotIdx);
  if (chain.length === 0) return false;
  const root = chain[0]!;
  if (ext === ".py" && root === "self") return true;
  if (ext === ".go" && chain.length === 1) return true;
  if (!ASSERT_API_ROOTS.has(root) && !aliases.assertReceivers.has(root)) {
    return false;
  }
  return chain.slice(1).every((seg) => seg === "strict" || seg === "assert");
}

function hasFollowingCallParen(
  cleaned: string,
  fromIdx: number,
  isPython: boolean,
): boolean {
  let p = fromIdx;
  const n = cleaned.length;
  while (
    p < n &&
    (isPython
      ? cleaned[p] === " " || cleaned[p] === "\t"
      : /\s/.test(cleaned[p]!))
  ) {
    p++;
  }
  if (p < n && cleaned[p] === "(") return true;
  if (!isPython && p < n && cleaned[p] === "<") {
    let angle = 0;
    let q = p;
    while (q < n) {
      if (cleaned[q] === "=" && cleaned[q + 1] === ">") {
        q += 2;
        continue;
      }
      if (cleaned[q] === "<") angle++;
      else if (cleaned[q] === ">") {
        angle--;
        if (angle === 0) {
          q++;
          while (q < n && /\s/.test(cleaned[q]!)) q++;
          return q < n && cleaned[q] === "(";
        }
      } else if (cleaned[q] === ";") {
        return false;
      }
      q++;
    }
  }
  return false;
}

export interface TokenMetrics {
  assertions: number;
  skips: number;
  eachRowCount: number;
  assertionLines: string[];
  skipSites: string[];
}

const CONDITIONAL_SKIP_ON_TRUE = new Set(["skipIf", "skipif", "todoIf"]);
const CONDITIONAL_RUN_ON_TRUE = new Set(["runIf", "if"]);
const SPACE_BEFORE_PAREN_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "throw",
  "await",
  "yield",
  "typeof",
  "new",
  "assert",
  "and",
  "or",
  "not",
  "in",
  "of",
  "case",
  "delete",
  "void",
  "else",
]);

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

interface LexedSource {
  cleaned: string;
  commentStripped: string;
  isLiteral: Uint8Array;
}

/**
 * Single-pass line-preserving lexical scanner producing:
 * - `cleaned`: comments, strings, regexes, and template text blanked (preserving `${...}` code & line numbers)
 * - `commentStripped`: comments blanked while strings/templates/regexes are preserved verbatim
 * - `isLiteral`: byte mask marking string/template/regex literal offsets for whitespace-safe normalization
 */
function lexSource(source: string, ext = ".ts"): LexedSource {
  const isPython = ext === ".py";
  const isRust = ext === ".rs";
  const n = source.length;
  const cleanOut: string[] = [];
  const noCommentOut: string[] = [];
  const isLiteral = new Uint8Array(n);
  let i = 0;
  let prevSig = "";
  let prevWord = "";
  const templateBraceStack: number[] = [];

  const pushCommentChar = (ch: string) => {
    const s = ch === "\n" ? "\n" : " ";
    cleanOut.push(s);
    noCommentOut.push(s);
  };
  const pushLiteralChar = (idx: number, ch: string) => {
    cleanOut.push(ch === "\n" ? "\n" : " ");
    noCommentOut.push(ch);
    isLiteral[idx] = 1;
  };
  const pushCodeChar = (ch: string) => {
    cleanOut.push(ch);
    noCommentOut.push(ch);
  };

  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Python `#` comment & triple-quoted strings
    if (isPython && ch === "#") {
      while (i < n && source[i] !== "\n") {
        pushCommentChar(source[i]!);
        i++;
      }
      continue;
    }
    if (
      isPython &&
      (source.startsWith('"""', i) || source.startsWith("'''", i))
    ) {
      const delim = source.slice(i, i + 3);
      for (let k = 0; k < 3; k++) pushLiteralChar(i + k, source[i + k]!);
      i += 3;
      while (i < n && !source.startsWith(delim, i)) {
        if (source[i] === "\\" && i + 1 < n) {
          pushLiteralChar(i, source[i]!);
          pushLiteralChar(i + 1, source[i + 1]!);
          i += 2;
          continue;
        }
        pushLiteralChar(i, source[i]!);
        i++;
      }
      if (i < n) {
        for (let k = 0; k < 3 && i + k < n; k++) {
          pushLiteralChar(i + k, source[i + k]!);
        }
        i += 3;
      }
      prevSig = '"';
      prevWord = "";
      continue;
    }

    // C-family `//` and `/* ... */` comments
    if (!isPython && ch === "/" && next === "/") {
      pushCommentChar("/");
      pushCommentChar("/");
      i += 2;
      while (i < n && source[i] !== "\n") {
        pushCommentChar(source[i]!);
        i++;
      }
      continue;
    }
    if (!isPython && ch === "/" && next === "*") {
      pushCommentChar("/");
      pushCommentChar("*");
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        pushCommentChar(source[i]!);
        i++;
      }
      if (i < n) {
        pushCommentChar("*");
        if (i + 1 < n) pushCommentChar("/");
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
      pushLiteralChar(i, ch);
      i++;
      let inClass = false;
      while (i < n && source[i] !== "\n") {
        const rc = source[i]!;
        if (rc === "\\" && i + 1 < n) {
          pushLiteralChar(i, source[i]!);
          pushLiteralChar(i + 1, source[i + 1]!);
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          pushLiteralChar(i, rc);
          i++;
          while (i < n && /[a-z]/i.test(source[i]!)) {
            pushLiteralChar(i, source[i]!);
            i++;
          }
          break;
        }
        pushLiteralChar(i, rc);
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
      pushCodeChar(ch);
      i++;
      continue;
    }

    // Single / double quoted strings
    if (ch === "'" || ch === '"') {
      const quote = ch;
      pushLiteralChar(i, ch);
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < n) {
          pushLiteralChar(i, source[i]!);
          pushLiteralChar(i + 1, source[i + 1]!);
          i += 2;
          continue;
        }
        if (source[i] === "\n" && !isPython) break;
        pushLiteralChar(i, source[i]!);
        i++;
      }
      if (i < n && source[i] === quote) {
        pushLiteralChar(i, source[i]!);
        i++;
      }
      prevSig = quote;
      prevWord = "";
      continue;
    }

    // JS/TS template literal with `${ ... }` code preservation
    if (!isPython && !isRust && ch === "`") {
      pushLiteralChar(i, ch);
      i++;
      while (i < n && source[i] !== "`") {
        if (source[i] === "\\" && i + 1 < n) {
          pushLiteralChar(i, source[i]!);
          pushLiteralChar(i + 1, source[i + 1]!);
          i += 2;
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          pushLiteralChar(i, "$");
          pushLiteralChar(i + 1, "{");
          i += 2;
          templateBraceStack.push(1);
          prevSig = "{";
          prevWord = "";
          break;
        }
        pushLiteralChar(i, source[i]!);
        i++;
      }
      if (i < n && source[i] === "`") {
        pushLiteralChar(i, source[i]!);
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
          pushLiteralChar(i, "}");
          i++;
          while (i < n && source[i] !== "`") {
            if (source[i] === "\\" && i + 1 < n) {
              pushLiteralChar(i, source[i]!);
              pushLiteralChar(i + 1, source[i + 1]!);
              i += 2;
              continue;
            }
            if (source[i] === "$" && source[i + 1] === "{") {
              pushLiteralChar(i, "$");
              pushLiteralChar(i + 1, "{");
              i += 2;
              templateBraceStack.push(1);
              prevSig = "{";
              prevWord = "";
              break;
            }
            pushLiteralChar(i, source[i]!);
            i++;
          }
          if (i < n && source[i] === "`") {
            pushLiteralChar(i, source[i]!);
            i++;
            prevSig = "`";
            prevWord = "";
          }
          continue;
        }
      }
    }

    pushCodeChar(ch);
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
  return {
    cleaned: cleanOut.join(""),
    commentStripped: noCommentOut.join(""),
    isLiteral,
  };
}

/**
 * Line-preserving lexical stripper handling:
 * - JS/TS comments (`//`, `/* ... *\/`), strings (`'`, `"`), regex literals (`/.../` incl. char classes `[...]`),
 *   and nested template literals (`` `...${code}...` `` preserving embedded code expressions!).
 * - Python comments (`#`) and triple-quoted strings (`"""`, `'''`).
 * - Rust lifetime tokens (`'a`) and `#[ignore]` attributes (preserved as `#` non-comment in Rust).
 */
export function stripCommentsAndStrings(source: string, ext = ".ts"): string {
  return lexSource(source, ext).cleaned;
}

function normalizeCommentStrippedSlice(
  commentStripped: string,
  isLiteral: Uint8Array,
  start: number,
  end: number,
  collapseNewlines = false,
): string {
  const lines: string[] = [];
  let cur = "";
  let pendingSpace = false;
  let lastNonSpaceChar = "";
  let lastWord = "";

  const flushLine = () => {
    if (cur.length > 0) {
      lines.push(cur);
      cur = "";
    }
    pendingSpace = false;
    lastNonSpaceChar = "";
    lastWord = "";
  };

  for (let idx = start; idx < end; idx++) {
    const ch = commentStripped[idx]!;
    if (isLiteral[idx] === 1) {
      if (
        pendingSpace &&
        cur.length > 0 &&
        lastNonSpaceChar !== "(" &&
        lastNonSpaceChar !== "[" &&
        lastNonSpaceChar !== "."
      ) {
        cur += " ";
      }
      pendingSpace = false;
      cur += ch;
      lastNonSpaceChar = ch;
      lastWord = "";
      continue;
    }
    if (ch === "\r") continue;
    if (ch === "\n") {
      if (collapseNewlines) {
        if (cur.length > 0) pendingSpace = true;
      } else {
        flushLine();
      }
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (cur.length > 0) pendingSpace = true;
      continue;
    }
    const suppressSpaceBeforeOpenParen =
      ch === "(" &&
      /[A-Za-z0-9_$>\]]/.test(lastNonSpaceChar) &&
      !SPACE_BEFORE_PAREN_KEYWORDS.has(lastWord);
    const suppressSpaceAroundDot =
      collapseNewlines && (lastNonSpaceChar === "." || ch === ".");
    if (
      pendingSpace &&
      cur.length > 0 &&
      lastNonSpaceChar !== "(" &&
      lastNonSpaceChar !== "[" &&
      ch !== ")" &&
      ch !== "]" &&
      ch !== "," &&
      ch !== ";" &&
      !suppressSpaceAroundDot &&
      !suppressSpaceBeforeOpenParen
    ) {
      cur += " ";
    }
    pendingSpace = false;
    cur += ch;
    lastNonSpaceChar = ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      lastWord += ch;
    } else {
      lastWord = "";
    }
  }
  flushLine();
  return lines.join("\n");
}

function extractAssertionExpr(
  source: string,
  lexed: LexedSource,
  startOffset: number,
  tokenLen: number,
  isPython: boolean,
  isPythonAssertStmt: boolean,
): string {
  const { cleaned, commentStripped, isLiteral } = lexed;
  const n = cleaned.length;
  let i = startOffset + tokenLen;
  // Optional Rust macro `!`
  if (i < n && cleaned[i] === "!") i++;

  // Skip inline spaces/tabs (not newlines yet)
  let ws = i;
  while (ws < n && (cleaned[ws] === " " || cleaned[ws] === "\t")) ws++;

  const scanBalanced = (openIdx: number): number => {
    let depth = 0;
    let k = openIdx;
    while (k < n) {
      const ch = cleaned[k]!;
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        depth--;
        if (depth === 0) return k + 1;
      }
      k++;
    }
    return k;
  };

  // Speculatively scan TypeScript generic type arguments `<...>` (skipping `=>` arrow types
  // and respecting nested `()/[]/{}`); returns the index of the following `(` if and only if
  // balanced `>` is immediately followed by optional whitespace (including newlines) + `(`.
  const scanSpeculativeGenericsToCall = (fromIdx: number): number | null => {
    let p = fromIdx;
    while (
      p < n &&
      (isPython
        ? cleaned[p] === " " || cleaned[p] === "\t"
        : /\s/.test(cleaned[p]!))
    ) {
      p++;
    }
    if (p >= n || cleaned[p] !== "<") return null;
    let angle = 0;
    let brace = 0;
    let paren = 0;
    let bracket = 0;
    while (p < n) {
      const ch = cleaned[p]!;
      if (ch === "=" && cleaned[p + 1] === ">") {
        p += 2;
        continue;
      }
      if (
        paren === 0 &&
        bracket === 0 &&
        brace === 0 &&
        ((ch === "&" && cleaned[p + 1] === "&") ||
          (ch === "|" && cleaned[p + 1] === "|"))
      ) {
        return null;
      }
      if (ch === "(") paren++;
      else if (ch === ")") {
        if (paren === 0) return null;
        paren--;
      } else if (ch === "[") bracket++;
      else if (ch === "]") {
        if (bracket === 0) return null;
        bracket--;
      } else if (ch === "{") brace++;
      else if (ch === "}") {
        if (brace === 0) return null;
        brace--;
      } else if (ch === "<" && paren === 0 && bracket === 0 && brace === 0) {
        angle++;
      } else if (ch === ">" && paren === 0 && bracket === 0 && brace === 0) {
        angle--;
        if (angle === 0) {
          let after = p + 1;
          while (after < n && /\s/.test(cleaned[after]!)) after++;
          return after < n && cleaned[after] === "(" ? after : null;
        }
      } else if (ch === ";" && brace === 0) {
        return null;
      }
      p++;
    }
    return null;
  };

  // Preserve leading statement modifiers (e.g., `await `, `!`, `return `), including
  // `await\n expect(...)` across a newline, while stopping at delimiters and template `${`.
  let exprStart = startOffset;
  let b = startOffset - 1;
  while (b >= 0) {
    const ch = cleaned[b]!;
    if (ch === "\n") {
      // Peek across whitespace/newlines for a directly preceding `await` or `return` modifier
      let p = b - 1;
      while (p >= 0 && /\s/.test(cleaned[p]!)) p--;
      if (p >= 0 && /[A-Za-z0-9_$]/.test(cleaned[p]!)) {
        const wEnd = p + 1;
        while (p >= 0 && /[A-Za-z0-9_$]/.test(cleaned[p]!)) p--;
        const word = cleaned.slice(p + 1, wEnd);
        if (
          (word === "await" || word === "return") &&
          (p < 0 || !/[A-Za-z0-9_$.]/.test(cleaned[p]!))
        ) {
          exprStart = p + 1;
          break;
        }
      }
      exprStart = b + 1;
      break;
    }
    if (ch === ";" || ch === "{" || ch === "}" || ch === "(" || ch === ",") {
      exprStart = b + 1;
      break;
    }
    if (ch === ">" && b > 0 && cleaned[b - 1] === "=") {
      exprStart = b + 1;
      break;
    }
    if (source[b] === "{" && b > 0 && source[b - 1] === "$") {
      exprStart = b + 1;
      break;
    }
    if (b === 0) {
      exprStart = 0;
      break;
    }
    b--;
  }
  while (exprStart < startOffset && /\s/.test(commentStripped[exprStart]!)) {
    exprStart++;
  }

  let end = i;
  if (isPythonAssertStmt || (isPython && (ws >= n || cleaned[ws] !== "("))) {
    // Python `assert expr [, msg]` is ALWAYS a statement (even when expr starts with `(`!)
    let depth = 0;
    let k = i;
    while (k < n) {
      const ch = cleaned[k]!;
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        if (depth > 0) depth--;
      } else if (ch === ";" && depth === 0) {
        break;
      } else if (ch === "\n" && depth === 0) {
        let prev = k - 1;
        while (prev >= i && (cleaned[prev] === " " || cleaned[prev] === "\t")) {
          prev--;
        }
        if (prev < i || cleaned[prev] !== "\\") break;
      }
      k++;
    }
    end = k;
  } else {
    // Allow optional generic type args `<...>` or newline before initial `(`
    const genericCall = scanSpeculativeGenericsToCall(ws);
    let callStart = genericCall ?? ws;
    if (genericCall === null) {
      while (callStart < n && /\s/.test(cleaned[callStart]!)) callStart++;
    }
    if (callStart < n && cleaned[callStart] === "(") {
      end = scanBalanced(callStart);
      // Consume chained member/matcher calls across newlines (including `.toEqual<T>\n(2)`,
      // `.toEqual\n(2)`, `["toBe"](2)`, and `[matcher](2)`)
      while (end < n) {
        let next = end;
        while (next < n && /\s/.test(cleaned[next]!)) next++;
        if (next >= n) break;
        if (cleaned[next] === "?" && cleaned[next + 1] === ".") {
          next += 2;
          while (next < n && /\s/.test(cleaned[next]!)) next++;
          if (next < n && cleaned[next] === "[") {
            end = scanBalanced(next);
          } else {
            const idStart = next;
            while (next < n && /[A-Za-z0-9_$]/.test(cleaned[next]!)) next++;
            if (next === idStart) break;
            end = next;
          }
        } else if (cleaned[next] === ".") {
          next += 1;
          while (next < n && /\s/.test(cleaned[next]!)) next++;
          const idStart = next;
          while (next < n && /[A-Za-z0-9_$]/.test(cleaned[next]!)) next++;
          if (next === idStart) break;
          end = next;
        } else if (cleaned[next] === "[") {
          end = scanBalanced(next);
        } else {
          break;
        }
        const chainedGenericCall = scanSpeculativeGenericsToCall(end);
        if (chainedGenericCall !== null) {
          end = scanBalanced(chainedGenericCall);
        } else {
          let argProbe = end;
          while (
            argProbe < n &&
            (isPython
              ? cleaned[argProbe] === " " || cleaned[argProbe] === "\t"
              : /\s/.test(cleaned[argProbe]!))
          ) {
            argProbe++;
          }
          if (argProbe < n && cleaned[argProbe] === "(") {
            end = scanBalanced(argProbe);
          }
        }
      }
    } else {
      // Bare identifier without parens: capture to end of statement/line
      let k = i;
      while (k < n && cleaned[k] !== "\n" && cleaned[k] !== ";") k++;
      end = k;
    }
  }

  return normalizeCommentStrippedSlice(
    commentStripped,
    isLiteral,
    exprStart,
    end,
    !isPython,
  );
}

function scanBalancedClose(cleaned: string, openIdx: number): number {
  const n = cleaned.length;
  let depth = 0;
  let k = openIdx;
  while (k < n) {
    const ch = cleaned[k]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return k + 1;
    }
    k++;
  }
  return k;
}

function splitTopLevelCommas(
  cleaned: string,
  start: number,
  end: number,
): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let segStart = start;
  let depth = 0;
  for (let i = start; i < end; i++) {
    const ch = cleaned[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
    } else if (ch === "," && depth === 0) {
      parts.push([segStart, i]);
      segStart = i + 1;
    }
  }
  if (segStart < end) parts.push([segStart, end]);
  return parts;
}

function extractFirstCallArg(
  lexed: LexedSource,
  openParenIdx: number,
): { arg: string; afterClose: number } | null {
  const { cleaned, commentStripped, isLiteral } = lexed;
  if (openParenIdx >= cleaned.length || cleaned[openParenIdx] !== "(") {
    return null;
  }
  const afterClose = scanBalancedClose(cleaned, openParenIdx);
  const innerEnd =
    afterClose > openParenIdx + 1 && cleaned[afterClose - 1] === ")"
      ? afterClose - 1
      : afterClose;
  const parts = splitTopLevelCommas(cleaned, openParenIdx + 1, innerEnd);
  if (parts.length === 0) return { arg: "", afterClose };
  const [s, e] = parts[0]!;
  const arg = normalizeCommentStrippedSlice(commentStripped, isLiteral, s, e)
    .replace(/\s+/g, " ")
    .trim();
  return { arg, afterClose };
}

function extractSkipTargetAfter(
  lexed: LexedSource,
  fromIdx: number,
  ext: string,
): string {
  const { cleaned } = lexed;
  const n = cleaned.length;
  if (ext === ".py") {
    const tail = cleaned.slice(fromIdx);
    const m = /\b(?:async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
      tail,
    );
    return m?.[1] ? `py:${m[1]}` : "<anonymous>";
  }
  if (ext === ".rs") {
    const tail = cleaned.slice(fromIdx);
    const m = /\b(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(tail);
    return m?.[1] ? `rs:${m[1]}` : "<anonymous>";
  }
  // JS/TS: skip optional chained modifiers like `.concurrent` / `.each(...)` until test call `(`
  let p = fromIdx;
  while (p < n && /\s/.test(cleaned[p]!)) p++;
  while (p < n && cleaned[p] === ".") {
    p++;
    while (p < n && /\s/.test(cleaned[p]!)) p++;
    const idStart = p;
    while (p < n && /[A-Za-z0-9_$]/.test(cleaned[p]!)) p++;
    if (p === idStart) break;
    while (p < n && /\s/.test(cleaned[p]!)) p++;
    if (p < n && cleaned[p] === "(") {
      const nextClose = scanBalancedClose(cleaned, p);
      let after = nextClose;
      while (after < n && /\s/.test(cleaned[after]!)) after++;
      if (after < n && cleaned[after] === "(") {
        p = after;
        break;
      }
      if (after < n && cleaned[after] === ".") {
        p = nextClose;
      } else {
        break;
      }
    }
    while (p < n && /\s/.test(cleaned[p]!)) p++;
  }
  if (p < n && cleaned[p] === "(") {
    const first = extractFirstCallArg(lexed, p);
    if (first && first.arg) return first.arg;
  }
  return "<anonymous>";
}

function extractEnclosingCallFirstArg(
  lexed: LexedSource,
  posIdx: number,
): string {
  const { cleaned } = lexed;
  let braceDepth = 0;
  let parenDepth = 0;
  for (let i = posIdx - 1; i >= 0; i--) {
    const ch = cleaned[i]!;
    if (ch === "}") braceDepth++;
    else if (ch === "{") {
      if (braceDepth > 0) braceDepth--;
    } else if (ch === ")") parenDepth++;
    else if (ch === "(") {
      if (parenDepth > 0) parenDepth--;
      else if (braceDepth === 0) {
        const first = extractFirstCallArg(lexed, i);
        if (first && first.arg) return first.arg;
        return "<anonymous>";
      }
    }
  }
  return "<anonymous>";
}

function extractEnclosingGoFunc(cleaned: string, posIdx: number): string {
  const prefix = cleaned.slice(0, posIdx);
  const re = /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let last: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prefix)) !== null) {
    last = m[1]!;
  }
  return last ? `go:${last}` : "<anonymous>";
}

function normalizeStaticCondition(cond: string): string {
  let c = cond.replace(/\s+/g, " ").trim();
  while (c.startsWith("(") && c.endsWith(")")) {
    const inner = c.slice(1, -1).trim();
    if (!inner) break;
    let d = 0;
    let ok = true;
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === "(") d++;
      else if (inner[i] === ")") {
        d--;
        if (d < 0) {
          ok = false;
          break;
        }
      }
    }
    if (ok && d === 0) c = inner;
    else break;
  }
  return c;
}

interface SuiteSpan {
  label: string;
  bodyStart: number;
  bodyEnd: number;
}

function collectSuiteSpans(lexed: LexedSource, ext: string): SuiteSpan[] {
  const { cleaned } = lexed;
  const n = cleaned.length;
  const spans: SuiteSpan[] = [];

  if (ext === ".py") {
    const lines = cleaned.split("\n");
    const stack: Array<{ indent: number; label: string; bodyStart: number }> =
      [];
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        const indent = line.length - line.trimStart().length;
        while (stack.length > 0 && indent <= stack[stack.length - 1]!.indent) {
          const popped = stack.pop()!;
          spans.push({
            label: popped.label,
            bodyStart: popped.bodyStart,
            bodyEnd: offset,
          });
        }
        const cm = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
        if (cm) {
          stack.push({
            indent,
            label: `py:${cm[1]!}`,
            bodyStart: offset + line.length,
          });
        }
      }
      offset += line.length + 1;
    }
    while (stack.length > 0) {
      const popped = stack.pop()!;
      spans.push({
        label: popped.label,
        bodyStart: popped.bodyStart,
        bodyEnd: n,
      });
    }
    return spans;
  }

  return spans;
}

function formatSkipTargetWithSuite(
  suiteSpans: SuiteSpan[],
  tokStart: number,
  target: string,
): string {
  const parents = suiteSpans
    .filter((s) => tokStart > s.bodyStart && tokStart < s.bodyEnd)
    .map((s) => s.label);
  return parents.length > 0 ? `${parents.join(" > ")} > ${target}` : target;
}

function extractArrayLiteralRows(
  lexed: LexedSource,
  openBracketIdx: number,
): string[] {
  const { cleaned, commentStripped, isLiteral } = lexed;
  const arrClose = scanBalancedClose(cleaned, openBracketIdx);
  const arrInnerEnd =
    arrClose > openBracketIdx + 1 && cleaned[arrClose - 1] === "]"
      ? arrClose - 1
      : arrClose;
  const elems = splitTopLevelCommas(cleaned, openBracketIdx + 1, arrInnerEnd);
  const rows: string[] = [];
  for (const [s, e] of elems) {
    const norm = normalizeCommentStrippedSlice(
      commentStripped,
      isLiteral,
      s,
      e,
      true,
    ).trim();
    if (norm.length > 0) {
      rows.push(`each-row:${norm}`);
    }
  }
  return rows;
}

function extractEachDataRows(
  source: string,
  lexed: LexedSource,
  afterEachIdentIdx: number,
): string[] {
  const { cleaned } = lexed;
  const n = cleaned.length;
  let p = afterEachIdentIdx;
  while (p < n && /\s/.test(cleaned[p]!)) p++;
  // Skip optional TypeScript generic type args on `test.each<Row>([...])`
  if (p < n && cleaned[p] === "<") {
    let angle = 0;
    let q = p;
    while (q < n) {
      if (cleaned[q] === "=" && cleaned[q + 1] === ">") {
        q += 2;
        continue;
      }
      if (cleaned[q] === "<") angle++;
      else if (cleaned[q] === ">") {
        angle--;
        if (angle === 0) {
          p = q + 1;
          while (p < n && /\s/.test(cleaned[p]!)) p++;
          break;
        }
      } else if (cleaned[q] === ";") {
        break;
      }
      q++;
    }
  }
  if (p >= n) return [];

  const rows: string[] = [];
  if (cleaned[p] === "(") {
    const closeIdx = scanBalancedClose(cleaned, p);
    let inner = p + 1;
    while (inner < closeIdx && /\s/.test(cleaned[inner]!)) inner++;
    if (inner < closeIdx && cleaned[inner] === "[") {
      return extractArrayLiteralRows(lexed, inner);
    }
  } else if (source[p] === "`") {
    // Tagged template table: test.each` a | b \n 1 | 2 `
    let q = p + 1;
    while (q < source.length) {
      if (source[q] === "\\") {
        q += 2;
        continue;
      }
      if (source[q] === "`") break;
      q++;
    }
    if (q < source.length && source[q] === "`") {
      const rawLines = source
        .slice(p + 1, q)
        .split("\n")
        .map((l) => l.replace(/\s+/g, " ").trim())
        .filter((l) => l.length > 0);
      const startRow =
        rawLines.length > 1 && rawLines[0]!.includes("|") ? 1 : 0;
      for (let r = startRow; r < rawLines.length; r++) {
        rows.push(`each-row:${rawLines[r]!}`);
      }
    }
  }
  return rows;
}

export function scanTestMetrics(
  source: string,
  filePath = "file.test.ts",
): TokenMetrics {
  if (JS_FILE.test(filePath)) {
    try {
      return jsMetrics(source, filePath);
    } catch {
      /* The public lexical counters still work on incomplete input. */
    }
  }
  return lexicalMetrics(source, filePath);
}

function lexicalMetrics(
  source: string,
  filePath = "file.test.ts",
): TokenMetrics {
  const ext = path.extname(filePath);
  const isPython = ext === ".py";
  const lexed = lexSource(source, ext);
  const cleaned = lexed.cleaned;
  const aliases = extractImportedAliases(lexed.commentStripped);
  const suiteSpans = collectSuiteSpans(lexed, ext);
  const cleanLines = cleaned.split("\n");
  let assertions = 0;
  let skips = 0;
  let eachRowCount = 0;
  const assertionLines: string[] = [];
  const skipSites: string[] = [];

  const tokenRe = /(\.)?\b([A-Za-z_$][A-Za-z0-9_$]*)\b(\s*:\s*true\b)?/g;
  let lineOffset = 0;
  for (let idx = 0; idx < cleanLines.length; idx++) {
    const line = cleanLines[idx]!;

    // Rust `#[ignore]` (Python `@pytest.mark.skip` / `skipif` / `@unittest.skip` are caught by `.skip` / `.skipif`)
    const rustIgnoreRe = /#\[\s*ignore\b[^\]]*\]/g;
    let rm: RegExpExecArray | null;
    while ((rm = rustIgnoreRe.exec(line)) !== null) {
      skips++;
      const pos = lineOffset + rm.index;
      const target = extractSkipTargetAfter(lexed, pos + rm[0].length, ext);
      skipSites.push(
        `ignore:${formatSkipTargetWithSuite(suiteSpans, pos, target)}`,
      );
    }

    let m: RegExpExecArray | null;
    tokenRe.lastIndex = 0;
    while ((m = tokenRe.exec(line)) !== null) {
      const hasDot = Boolean(m[1]);
      const ident = m[2]!;
      const colonTrue = Boolean(m[3]);
      const dotIdx = hasDot ? lineOffset + m.index : -1;
      const tokStart = lineOffset + m.index + (hasDot ? 1 : 0);
      const tokEnd = tokStart + ident.length;

      if (!hasDot && SKIP_TOP_LEVEL.has(ident)) {
        skips++;
        const kind = ident.startsWith("f") ? "only" : "skip";
        const target = extractSkipTargetAfter(lexed, tokEnd, ext);
        skipSites.push(
          `${kind}:${formatSkipTargetWithSuite(suiteSpans, tokStart, target)}`,
        );
      } else if (
        hasDot &&
        SKIP_METHODS.has(ident) &&
        isTestApiReceiver(cleaned, dotIdx, ext, aliases)
      ) {
        if (
          CONDITIONAL_SKIP_ON_TRUE.has(ident) ||
          CONDITIONAL_RUN_ON_TRUE.has(ident)
        ) {
          let openP = tokEnd;
          while (openP < cleaned.length && /\s/.test(cleaned[openP]!)) openP++;
          const firstCond =
            openP < cleaned.length && cleaned[openP] === "("
              ? extractFirstCallArg(lexed, openP)
              : null;
          const normCond = firstCond
            ? normalizeStaticCondition(firstCond.arg)
            : "";
          const isStaticallyActive =
            (CONDITIONAL_SKIP_ON_TRUE.has(ident) &&
              (normCond === "false" ||
                normCond === "False" ||
                normCond === "!true" ||
                normCond === "!True")) ||
            (CONDITIONAL_RUN_ON_TRUE.has(ident) &&
              (normCond === "true" ||
                normCond === "True" ||
                normCond === "!false" ||
                normCond === "!False"));
          if (!isStaticallyActive) {
            skips++;
            const afterCond = firstCond ? firstCond.afterClose : tokEnd;
            const target = extractSkipTargetAfter(lexed, afterCond, ext);
            skipSites.push(
              `${ident}(${normCond || "?"}):${formatSkipTargetWithSuite(suiteSpans, tokStart, target)}`,
            );
          }
        } else if (
          ident === "Skip" ||
          ident === "SkipNow" ||
          ident === "Skipf"
        ) {
          skips++;
          const target = extractEnclosingGoFunc(cleaned, tokStart);
          skipSites.push(`skip:${target}`);
        } else {
          skips++;
          const target = extractSkipTargetAfter(lexed, tokEnd, ext);
          skipSites.push(
            `${ident}:${formatSkipTargetWithSuite(suiteSpans, tokStart, target)}`,
          );
        }
      } else if (
        !hasDot &&
        colonTrue &&
        (ident === "skip" || ident === "only" || ident === "todo")
      ) {
        skips++;
        const target = extractEnclosingCallFirstArg(lexed, tokStart);
        skipSites.push(
          `${ident}:${formatSkipTargetWithSuite(suiteSpans, tokStart, target)}`,
        );
      }

      // Only inline tables can be counted when lexical fallback has no scope information.
      if (
        hasDot &&
        ident === "each" &&
        isTestApiReceiver(cleaned, dotIdx, ext, aliases)
      ) {
        const rows = extractEachDataRows(source, lexed, tokEnd);
        eachRowCount += rows.length;
        for (const row of rows) {
          assertionLines.push(row);
        }
      }

      const isRustMacroBang =
        tokEnd < cleaned.length && cleaned[tokEnd] === "!";
      const isPythonBareAssert = isPython && !hasDot && ident === "assert";
      const hasCallAfter =
        isRustMacroBang || hasFollowingCallParen(cleaned, tokEnd, isPython);
      const isBareAssertionCall =
        !hasDot &&
        (isPythonBareAssert ||
          (hasCallAfter &&
            (ASSERTION_IDENTIFIERS.has(ident) ||
              aliases.expectAliases.has(ident) ||
              aliases.namedAssertFns.has(ident))));
      const isMemberAssertionCall =
        hasDot &&
        ASSERT_MEMBER_METHODS.has(ident) &&
        isAssertApiReceiver(cleaned, dotIdx, ext, aliases) &&
        hasFollowingCallParen(cleaned, tokEnd, isPython);

      if (isBareAssertionCall || isMemberAssertionCall) {
        assertions++;
        const expr = extractAssertionExpr(
          source,
          lexed,
          tokStart,
          ident.length,
          isPython,
          isPython && !hasDot && ident === "assert",
        );
        if (expr) assertionLines.push(expr);
      }
    }
    lineOffset += line.length + 1;
  }

  return { assertions, skips, eachRowCount, assertionLines, skipSites };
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

function canonicalizeExistingAncestor(target: string): string {
  const abs = path.resolve(target);
  const tail: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try {
    base = realpathSync(cur);
  } catch {
    base = cur;
  }
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

function readGitBlobBytes(cwd: string, spec: string): Buffer | null {
  try {
    return gitBuffer(["show", spec], { cwd });
  } catch {
    return null;
  }
}

function loadApprovedExceptions(
  rootDir: string,
  allowFile: string | undefined,
  snapshot?: { mode: "staged" | "range"; head: string },
): {
  exceptions: Map<string, z.infer<typeof ExceptionEntrySchema>>;
  externalSources: ExternalApprovalSource[];
} {
  const map = new Map<string, z.infer<typeof ExceptionEntrySchema>>();
  const externalSources: ExternalApprovalSource[] = [];
  if (!allowFile) return { exceptions: map, externalSources };
  const baseRoot = resolveGitRepoRoot(rootDir) ?? rootDir;
  const absBase = path.resolve(baseRoot);
  const canonRoot = canonicalizeExistingAncestor(absBase);

  const resolveRepoRelativePath = (abs: string): string | null => {
    const relRaw = path.relative(absBase, abs);
    if (
      relRaw === "" ||
      (!relRaw.startsWith("..") && !path.isAbsolute(relRaw))
    ) {
      return relRaw;
    }
    const relCanon = path.relative(canonRoot, abs);
    if (
      relCanon === "" ||
      (!relCanon.startsWith("..") && !path.isAbsolute(relCanon))
    ) {
      return relCanon;
    }
    // Check ancestors for OS path aliases (e.g., macOS /var -> /private/var)
    // WITHOUT following symlinks inside the repository worktree.
    let anc = abs;
    while (true) {
      if (existsSync(anc)) {
        try {
          if (realpathSync(anc) === canonRoot) {
            return path.relative(anc, abs);
          }
        } catch {
          // ignore unreadable ancestor
        }
      }
      const parent = path.dirname(anc);
      if (parent === anc) break;
      anc = parent;
    }
    // Lexically outside repo: if an external symlink resolves INTO canonRoot, still bind to Git snapshot.
    const canonTarget = canonicalizeExistingAncestor(abs);
    const canonRel = path.relative(canonRoot, canonTarget);
    if (
      canonRel === "" ||
      (!canonRel.startsWith("..") && !path.isAbsolute(canonRel))
    ) {
      return canonRel;
    }
    return null;
  };

  const readBoundFile = (
    rawPath: string,
    kind: "allowFile" | "reviewRef",
  ): Buffer | null => {
    const abs = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(absBase, rawPath);
    const repoRel = resolveRepoRelativePath(abs);

    if (repoRel !== null && snapshot) {
      const gitRel = repoRel.split(path.sep).join("/");
      const spec =
        snapshot.mode === "staged"
          ? `:${gitRel}`
          : `${snapshot.head}:${gitRel}`;
      return readGitBlobBytes(baseRoot, spec);
    }
    if (!existsSync(abs)) return null;
    const buf = readFileSync(abs);
    if (repoRel === null) {
      externalSources.push({
        kind,
        path: canonicalizeExistingAncestor(abs),
        sha256: sha256Bytes(buf),
      });
    }
    return buf;
  };

  const allowBytes = readBoundFile(allowFile, "allowFile");
  if (!allowBytes) return { exceptions: map, externalSources };
  const parsed = ExceptionsFileSchema.parse(
    JSON.parse(allowBytes.toString("utf8")),
  );
  for (const e of parsed.entries) {
    if (e.status !== "approved" || !e.approver || !e.approvedAt || !e.reviewRef)
      continue;
    const revBytes = readBoundFile(e.reviewRef.path, "reviewRef");
    if (!revBytes) continue;
    const actualSha = sha256Bytes(revBytes);
    if (actualSha !== e.reviewRef.sha256) continue;
    map.set(`${e.rule}:${e.file}`, e);
  }
  return { exceptions: map, externalSources };
}

export interface SnapshotPair {
  file: string;
  status: string;
  before: string | null;
  after: string | null;
  diffSha256: string;
  discoveryChanged?: boolean;
}

function compareJs(
  before: JsMetrics,
  after: JsMetrics,
  withSource: boolean,
  report: (rule: GuardRuleId, detail: string) => void,
  pending: (site: string, detail: string) => void,
) {
  const addedSkips = multisetDiffRemoved(after.skipSites, before.skipSites);
  if (addedSkips.length)
    report(
      "new-skip",
      "New skip, exclusive or failure mode at " +
        addedSkips.slice(0, 3).join(", "),
    );
  const lost = multisetDiffRemoved(before.assertionLines, after.assertionLines);
  const dynamic = Array.from(after.sites.values()).some((s) =>
    s.unknown.has("dynamic test table"),
  );
  if (
    before.assertions > after.assertions ||
    (!dynamic && before.eachRowCount > after.eachRowCount)
  )
    report(
      "assertion-decrease",
      "Assertion or parameterized row count decreased.",
    );
  if (withSource && lost.length && !dynamic)
    report(
      "source-and-assertion",
      "Existing assertion or parameterized row changed alongside production code.",
    );
  function unmatched(previous: JsMetrics, current: JsMetrics) {
    const signatures = new Map<string, string[]>();
    for (const [key, site] of previous.sites) {
      if (
        current.sites.has(key) ||
        !site.body ||
        !site.uniqueParent ||
        site.unknown.size ||
        site.children.length
      )
        continue;
      const parent = site.uniqueParent;
      const signature = JSON.stringify([
        parent,
        site.body,
        site.rows,
        site.markers,
        site.assertions,
      ]);
      const list = signatures.get(signature) ?? [];
      list.push(key);
      signatures.set(signature, list);
    }
    return signatures;
  }
  const removed = unmatched(before, after),
    added = unmatched(after, before);
  const renamed = new Map<string, string>();
  for (const [signature, prior] of removed) {
    const current = added.get(signature);
    if (prior.length === 1 && current?.length === 1)
      renamed.set(prior[0]!, current[0]!);
  }
  for (const [name, old] of before.sites) {
    const next = after.sites.get(renamed.get(name) ?? name);
    if (!next) {
      if (old.unknown.size || (old.assertions.length && !lost.length))
        pending(name, "Cannot match the old case to a unique successor.");
      continue;
    }
    for (const [reason, value] of next.unknown) {
      if (old.unknown.get(reason) !== value || withSource)
        pending(name, reason);
    }
    if (
      old.unknown.has("dynamic test table") &&
      !next.unknown.has("dynamic test table")
    )
      pending(name, "Cannot compare the old dynamic test table.");
    const staticRows = !next.unknown.has("dynamic test table");
    if (
      old.assertions.length > next.assertions.length ||
      (staticRows && old.rows.length > next.rows.length)
    )
      report("assertion-decrease", "Assertions or rows removed at " + name);
    if (
      withSource &&
      (multisetDiffRemoved(old.assertions, next.assertions).length ||
        (staticRows && multisetDiffRemoved(old.rows, next.rows).length))
    )
      report(
        "source-and-assertion",
        "Existing assertion or table changed at " + name,
      );
  }
}

export function evaluateTestGuard(
  pairs: SnapshotPair[],
  approvedExceptions: Map<string, z.infer<typeof ExceptionEntrySchema>>,
): Assessment {
  const metrics = new Map<string, JsMetrics>();
  function parse(source: string, file: string) {
    const key = path.extname(file) + "\0" + source;
    const cached = metrics.get(key);
    if (cached) return cached;
    const result = jsMetrics(source, file);
    // Metrics may retain their syntax tree for rename comparison.
    if (metrics.size < 128 && source.length <= 65536) metrics.set(key, result);
    return result;
  }
  const exceptionChecks = new Map<string, ExceptionCheck>();
  const violations: GuardViolation[] = [];
  const pending: GuardPending[] = [];
  let checkedTestFiles = 0;
  const checkedSourceFiles = pairs.filter((p) => isSourceFile(p.file)).length;
  // Node also discovers helpers such as src/guard/test-guard.ts by filename.
  const withSource =
    checkedSourceFiles > 0 ||
    pairs.some((p) => /^src\/(?:.*\/)?test-[^/]+\.[cm]?[jt]s$/.test(p.file));
  for (const p of pairs) {
    const approved = (rule: GuardRuleId | "pending") => {
      const key = `${rule}:${p.file}`;
      const entry = approvedExceptions.get(key);
      const matched = entry?.diffSha256 === p.diffSha256;
      exceptionChecks.set(key, {
        file: p.file,
        rule,
        diffSha256: p.diffSha256,
        status: matched ? "matched" : entry ? "diff-mismatch" : "unverified",
        ...(entry && { reviewRef: entry.reviewRef }),
      });
      return matched;
    };
    const seen = new Set<GuardRuleId>();
    const report = (rule: GuardRuleId, detail: string) => {
      if (!approved(rule) && !seen.has(rule))
        violations.push({ rule, file: p.file, detail });
      seen.add(rule);
    };
    const defer = (site: string, detail: string) => {
      if (!approved("pending")) pending.push({ file: p.file, site, detail });
    };
    if (p.discoveryChanged)
      defer(
        "<runner>",
        "Test discovery settings changed. Verify the old and new runner file sets.",
      );
    if (!isTestFile(p.file)) continue;
    checkedTestFiles++;
    if (p.status.startsWith("D") || p.status.startsWith("R")) {
      report(
        "delete-or-rename",
        `Test file deleted or renamed (${p.status}) without verified external approval.`,
      );
      continue;
    }
    if (JS_FILE.test(p.file)) {
      try {
        const before = parse(p.before ?? "", p.file);
        const after = parse(p.after ?? "", p.file);
        compareJs(before, after, withSource, report, defer);
        continue;
      } catch (error) {
        if (p.before !== null && p.before !== p.after)
          defer("<file>", "Cannot parse test: " + String(error).slice(0, 200));
      }
    }
    const before = lexicalMetrics(p.before ?? "", p.file);
    const after = lexicalMetrics(p.after ?? "", p.file);
    if (
      before.assertions > after.assertions ||
      before.eachRowCount > after.eachRowCount
    )
      report(
        "assertion-decrease",
        "Assertion or parameterized row count decreased.",
      );
    const addedSkips = multisetDiffRemoved(after.skipSites, before.skipSites);
    if (addedSkips.length)
      report(
        "new-skip",
        "New or changed skip at " + addedSkips.slice(0, 3).join(", "),
      );
    if (
      withSource &&
      multisetDiffRemoved(before.assertionLines, after.assertionLines).length
    )
      report(
        "source-and-assertion",
        "Existing assertion changed alongside production code.",
      );
  }
  return {
    ...(exceptionChecks.size && {
      exceptionChecks: [...exceptionChecks.values()],
      next: "Check the exact diff, decision and reviewRef. Confirm runner discovery and replay the original failure plus a valid neighbor independently. A digest match alone cannot establish equivalence.",
    }),
    verdict: violations.length ? "fail" : pending.length ? "pending" : "pass",
    violations,
    pending,
    discovery: discoverTests(pairs.map((p) => p.file)),
    checkedTestFiles,
    checkedSourceFiles,
  };
}

export function runGitTestGuard(opts: {
  cwd: string;
  mode: "staged" | "range";
  base?: string | undefined;
  head?: string | undefined;
  allowFile?: string | undefined;
}): GuardReport {
  const repoRoot = resolveGitRepoRoot(opts.cwd) ?? opts.cwd;
  const base = opts.base ?? "HEAD";
  const head = opts.head ?? "HEAD";
  const args = [
    "diff",
    "--no-relative",
    "--raw",
    "--no-abbrev",
    "-M",
    "-z",
    ...(opts.mode === "staged" ? ["--cached"] : [base, head]),
    "--",
  ];
  const tokens = gitOrThrow(args, { cwd: repoRoot }).split("\0");
  const inspect = (file: string) => isTestFile(file) || runnerConfig(file);
  const changes = [];
  const ids: string[] = [];
  for (let i = 0; i < tokens.length - 1;) {
    const [, , src, dst, status] = tokens[i++]!.split(" ");
    const oldFile = tokens[i++]!;
    if (!status || !src || !dst || !oldFile)
      throw new Error("Malformed Git diff");
    const isRenameOrCopy = /^[RC]/.test(status);
    const newFile = isRenameOrCopy ? tokens[i++]! : oldFile;
    if (!newFile) throw new Error("Missing Git rename destination");
    const oldOid = !/^[AC]/.test(status) && inspect(oldFile) ? src : null;
    const newOid =
      !status.startsWith("D") &&
      (inspect(newFile) || (status.startsWith("R") && oldOid))
        ? dst
        : null;
    if (oldOid) ids.push(oldOid);
    if (newOid) ids.push(newOid);
    changes.push({ status, oldFile, newFile, isRenameOrCopy, oldOid, newOid });
  }
  const data = readGitBlobs(repoRoot, ids);
  const pairs: SnapshotPair[] = [];
  for (const {
    status,
    oldFile,
    newFile,
    isRenameOrCopy,
    oldOid,
    newOid,
  } of changes) {
    const before = oldOid ? data.get(oldOid)!.toString("utf8") : null;
    const after = newOid ? data.get(newOid)!.toString("utf8") : null;
    const digest = sha256Bytes(`${before ?? ""}\0${after ?? ""}`);
    if (!status.startsWith("C"))
      pairs.push({
        file: oldFile,
        status,
        before,
        after,
        diffSha256: digest,
        discoveryChanged: changedDiscovery(
          oldFile,
          before,
          isRenameOrCopy ? null : after,
        ),
      });
    if (isRenameOrCopy) {
      const prior = isTestFile(oldFile) ? before : null;
      pairs.push({
        file: newFile,
        status: prior !== null ? "M" : "A",
        before: prior,
        after,
        diffSha256: sha256Bytes(`${prior ?? ""}\0${after ?? ""}`),
        discoveryChanged: changedDiscovery(newFile, null, after),
      });
    }
  }
  if (pairs.some((p) => p.discoveryChanged)) {
    const previous = opts.mode === "staged" ? "HEAD" : base;
    const unborn =
      opts.mode === "staged" &&
      git(["rev-parse", "--verify", "HEAD"], { cwd: repoRoot }).code !== 0;
    if (
      unborn ||
      !gitOrThrow(["ls-tree", "-rz", "--name-only", previous], {
        cwd: repoRoot,
      })
        .split("\0")
        .some(isTestFile)
    ) {
      for (const pair of pairs) pair.discoveryChanged = false;
    }
  }

  const { exceptions, externalSources } = loadApprovedExceptions(
    repoRoot,
    opts.allowFile,
    { mode: opts.mode, head },
  );
  const assessment = evaluateTestGuard(pairs, exceptions);
  return {
    ...assessment,
    ok: assessment.verdict === "pass",
    mode: opts.mode,
    base,

    ...(externalSources.length > 0
      ? { externalApprovalSources: externalSources }
      : {}),
  };
}
