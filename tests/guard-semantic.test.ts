import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditProject } from "../src/dn/audit.ts";
import {
  evaluateTestGuard,
  isTestFile,
  runGitTestGuard,
  scanTestMetrics,
} from "../src/guard/test-guard.ts";
import { gitOrThrow, readGitBlobs } from "../src/shared/git.ts";
import { sha256Bytes } from "../src/shared/hash.ts";

function changed(file: string, before: string, after: string) {
  return {
    file,
    status: "M",
    before,
    after,
    diffSha256: sha256Bytes(before + "\0" + after),
  };
}

function compare(before: string, after: string, withSource = true) {
  const pairs = [changed("tax.test.ts", before, after)];
  if (withSource) pairs.push(changed("src/tax.ts", "2", "3"));
  return evaluateTestGuard(pairs, new Map());
}

function repository(
  run: (repo: string, git: (...args: string[]) => string) => void,
) {
  const repo = mkdtempSync(path.join(tmpdir(), "dn-guard-discovery-"));
  try {
    const git = (...args: string[]) => gitOrThrow(args, { cwd: repo });
    git("init", "-b", "main");
    git("config", "user.email", "fixture@example.test");
    git("config", "user.name", "Guard fixture");
    git("config", "diff.relative", "true");
    git("config", "core.quotepath", "true");
    run(repo, git);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

const tax = '("tax", () => expect(tax).toBe(2))';

test("guard and audit discover mixed Bun and Node suites, including both paths of a rename", () => {
  for (const name of [
    "src/tax_test.ts",
    "src/tax_spec.js",
    "test/tax.js",
    "lib/test/group/tax.mjs",
    "lib/test-tax.cjs",
    "lib/tax-test.cts",
    "test.ts",
    "__tests__/tax.ts",
    "tests/tax.test.ts",
  ]) {
    expect(isTestFile(name)).toBe(true);
  }
  for (const name of [
    "src/tax.ts",
    "src/contest.ts",
    "src/testimonials.ts",
    "test/prices.json",
    "src/test/FooTest.java",
  ]) {
    expect(isTestFile(name)).toBe(false);
  }
  repository((repo, git) => {
    const files = [
      "src/税 率_test.ts",
      "test/tax.js",
      "tests/tax.test.ts",
    ] as const;
    for (const file of [...files, "src/tax.e2e.ts"]) {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), "test" + tax);
    }
    git("add", ".");
    git("commit", "-m", "fixture");
    const cwd = path.join(repo, "tests");
    const audit = auditProject({ cwd });
    if (!audit.ok) throw new Error("audit failed");
    expect(audit.report.tests.guardedTestFiles).toBe(3);
    expect(audit.report.tests.unguardedTestCandidates).toContain(
      "src/tax.e2e.ts",
    );
    expect(
      audit.report.tests.discovery.guarded.map((item) => item.file).sort(),
    ).toEqual([...files].sort());
    git("mv", files[0]!, "src/new.ts");
    git("rm", files[1]!);
    writeFileSync(path.join(repo, files[2]!), "test.skip" + tax);
    git("add", ".");
    const staged = runGitTestGuard({ cwd, mode: "staged" });
    expect(staged.violations.map((v) => [v.file, v.rule])).toEqual([
      [files[0], "delete-or-rename"],
      [files[1], "delete-or-rename"],
      [files[2], "new-skip"],
    ]);
    git("commit", "-m", "exercise both sides");
    const range = runGitTestGuard({ cwd, mode: "range", base: "HEAD^" });
    expect(range.verdict).toBe("fail");
    expect(range.violations).toEqual(staged.violations);
  });
});

test("real aliases, conditional skips and reversed failure expectations retain their test site", () => {
  const pre =
    'import { test as run, expect } from "bun:test";const check = run;';
  for (const call of [
    "check.skip",
    'check["only"]',
    "check.todo",
    "check.skipIf(true)",
    "check.if(false)",
    "check.failing",
    "check.failingIf(!false)",
  ]) {
    const r = compare(pre + "check" + tax, pre + call + tax);
    expect(r.violations.map((v) => v.rule)).toContain("new-skip");
    expect(r.violations.find((v) => v.rule === "new-skip")?.detail).toContain(
      "tax",
    );
  }
  for (const call of [
    "check.skipIf(false)",
    "check.if(true)",
    "check.failingIf(false)",
  ]) {
    expect(compare(pre + "check" + tax, pre + call + tax).verdict).toBe("pass");
  }
  const repeat = (a: string, b: string) =>
    'describe("suite",()=>{test' +
    a +
    '("tax",()=>expect(x).toBe(1))});describe("suite",()=>{test' +
    b +
    '("tax",()=>expect(x).toBe(2))})';
  expect(
    compare(repeat(".only", ""), repeat("", ".only")).violations.map(
      (v) => v.rule,
    ),
  ).toContain("new-skip");
  const pages = (n: number) =>
    pre +
    "function page(check: any){ check.skip(" +
    n +
    '); } const query={skip(i:number){return i}}; check("page",()=>{const p=query.skip(' +
    n +
    "); expect(p).toBeDefined()})";
  expect(compare(pages(1), pages(2)).verdict).toBe("pass");
});

test("Node context methods are tracked through imports and local bindings but not business methods", () => {
  for (const decl of [
    'import run from "node:test";',
    'import { test as run } from "node:test";',
    'const { test: run }=require("node:test");',
  ]) {
    const body = (line: string) =>
      decl + 'run("tax", ctx=>{const t=ctx;' + line + "t.assert.equal(tax,2)})";
    for (const line of ["t.skip();", "ctx.todo('later');"]) {
      expect(
        compare(body(""), body(line)).violations.map((v) => v.rule),
      ).toContain("new-skip");
    }
    expect(
      compare(body(""), body("").replace("tax,2", "tax,3")).violations.map(
        (v) => v.rule,
      ),
    ).toContain("source-and-assertion");
    expect(
      compare(body(""), body("{const t={skip(){}};t.skip();}")).verdict,
    ).toBe("pass");
  }
});

test("the each data, matcher and assertion bindings come from the visible scope", () => {
  const table = (outer: string, inner: number) =>
    'import * as bt from "bun:test"; const cases=' +
    outer +
    " as const; {const cases=[[" +
    inner +
    ']]; void cases;} bt.describe("old",()=>{const cases=[[1]];bt.test.each(cases)("legacy",n=>bt.expect(n).toBe(1))});bt.test.each(cases)("current", n => bt.expect(tax)["toBe"](n))';
  const before = table("[[2],[2]]", 8);
  expect(
    compare(before, table("[[3],[2]]", 8)).violations.map((v) => v.rule),
  ).toContain("source-and-assertion");
  expect(
    compare(before, table("[[2]]", 8), false).violations.map((v) => v.rule),
  ).toContain("assertion-decrease");
  expect(compare(before, table("[[2],[2],[3]]", 9)).verdict).toBe("pass");
  expect(compare(before, table("[[2],[2]]", 9)).verdict).toBe("pass");
  const pre =
    'import * as b from "bun:test";import strict from "node:assert/strict";const verify=b.expect;const m="toBe";';
  for (const expr of [
    'b.expect(tax)["toBe"](2)',
    "verify(tax)[m](2)",
    "strict.deepEqual(tax,2)",
    "strict(tax===2)",
    "await verify(tax).resolves.toBe(2)",
  ]) {
    expect(
      compare(pre + expr, pre + expr.replace("2", "3")).violations.map(
        (v) => v.rule,
      ),
    ).toContain("source-and-assertion");
  }
  expect(
    compare(
      pre + "verify(tax)[m](2)",
      pre.replace("toBe", "toEqual") + "verify(tax)[m](2)",
    ).verdict,
  ).toBe("fail");
  expect(
    compare(
      "expect(tax).toEqual<number>(2)",
      "expect( (tax) )\n.toEqual /* note */\n<number>(2);expect(x).toBe(true)",
    ).verdict,
  ).toBe("pass");
  expect(
    scanTestMetrics(pre + "verify(tax)[m](2);strict(tax)").assertions,
  ).toBe(2);
});

test("dynamic or malformed old protection cannot silently pass or hide a known failure", () => {
  const dynamic = (name: string) =>
    "const rows=" + name + '();test.each(rows)("tax", n=>expect(tax).toBe(n))';
  const pending = compare(dynamic("base"), dynamic("next"));
  expect(pending.verdict).toBe("pending");
  expect(pending.pending[0]?.site).toContain("tax");
  expect(pending.pending[0]?.file).toBe("tax.test.ts");
  expect(
    compare(dynamic("base"), dynamic("base") + "; // note", false).verdict,
  ).toBe("pass");
  expect(compare("test" + tax, "test" + tax + "; {").verdict).toBe("pending");
  const both = compare("test" + tax, "test.skip" + tax + "; {");
  expect(both.pending.length).toBeGreaterThan(0);
  expect(both.violations.map((v) => v.rule)).toContain("new-skip");
  expect(both.verdict).toBe("fail");
});

test("pending needs an exact independent check and cannot suppress known skips", () => {
  repository((repo, git) => {
    const file = "src_test.ts";
    const before = 'test.each(load())("tax",()=>expect(tax).toBe(2))';
    const after = before.replace("load", "changed");
    writeFileSync(path.join(repo, file), before);
    git("add", ".");
    git("commit", "-m", "base");
    writeFileSync(path.join(repo, file), after);
    git("add", ".");
    const guard = () =>
      runGitTestGuard({ cwd: repo, mode: "staged", allowFile: "allow.json" });
    expect(guard().ok).toBe(false);
    expect(guard().verdict).toBe("pending");
    const review = "Checked the exact generated rows independently";
    const approve = (candidate: string) => {
      writeFileSync(path.join(repo, "review.md"), review);
      writeFileSync(
        path.join(repo, "allow.json"),
        JSON.stringify({
          schemaVersion: 1,
          entries: [
            {
              ...changed(file, before, candidate),
              rule: "pending",
              status: "approved",
              approvedAt: "2026-12-12T12:00:00Z",
              approver: "owner",
              reason: "verified rows",
              reviewRef: { path: "review.md", sha256: sha256Bytes(review) },
            },
          ],
        }),
      );
      git("add", ".");
    };
    approve(after);
    expect(guard().ok).toBe(true);
    const skip = after.replace("test.each", "test.skip.each");
    writeFileSync(path.join(repo, file), skip);
    git("add", file);
    expect(guard().pending.length).toBeGreaterThan(0);
    approve(skip);
    expect(guard().verdict).toBe("fail");
    expect(guard().violations.map((v) => v.rule)).toContain("new-skip");
  });
});

test("known rows and skips survive incomplete neighbouring cases, while inconclusive bindings stay pending", () => {
  const old = 'test.each([[1],[2]])("tax",n=>expect(x).toBe(n))';
  const dynamic = 'test.each(makeCases())("tax",n=>expect(x).toBe(n))';
  expect(compare(old, dynamic).verdict).toBe("pending");
  expect(
    compare(old, old + ";test.each(makeCases())('extra',()=>{})").verdict,
  ).toBe("pass");
  const indirect = (factory: string) =>
    "const check=" + factory + '(test);check("tax",()=>expect(x).toBe(2))';
  expect(compare(indirect("wrap"), indirect("replace")).verdict).toBe(
    "pending",
  );
  const mutated = (n: number) =>
    "const rows=[[1]];rows.push([" +
    n +
    ']);test.each(rows)("tax",n=>expect(x).toBe(n))';
  expect(compare(mutated(2), mutated(3), false).verdict).toBe("pending");
  const control = (n: number) =>
    "const rows=[[1]];{const rows=[[" +
    n +
    ']];rows.push([2]);}test.each(rows)("tax",n=>expect(x).toBe(n))';
  expect(compare(control(2), control(3)).verdict).toBe("pass");
  expect(
    compare(
      old + ";" + dynamic,
      old.replace("[2]", "[3]") + ";" + dynamic,
    ).violations.map((v) => v.rule),
  ).toContain("source-and-assertion");
});

test("same-name suites keep distinct sites when reordered or when a skip changes target", () => {
  const part = (n: number, flag: string) =>
    'describe("tax",()=>test' +
    flag +
    '("totals",()=>expect(tax).toBe(' +
    n +
    ")));";
  const before = part(1, ".skip") + part(2, "");
  expect(compare(before, part(2, "") + part(1, ".skip")).verdict).toBe("pass");
  expect(
    compare(before, part(2, ".skip") + part(1, "")).violations.map(
      (v) => v.rule,
    ),
  ).toContain("new-skip");
  const first =
    'test("a",()=>{expect(x).toBe(2);expect(y).toBe(1)});test("b",()=>{})';
  const moved =
    'test("a",()=>{expect(x).toBe(2)});test("b",()=>{expect(y).toBe(1)})';
  expect(compare(first, moved, false).violations.map((v) => v.rule)).toContain(
    "assertion-decrease",
  );
});

test("tagged tables, nested aliases, context destructuring and assertion receivers", () => {
  const tagged =
    "test.each`a | b\\n 1 | 2\\n 3 | 4`('row',({a,b})=>expect(a).toBe(b))".replaceAll(
      "\\n",
      "\n",
    );
  expect(
    compare(tagged, tagged.replace("3 | 4", "3 | 5")).violations.map(
      (v) => v.rule,
    ),
  ).toContain("source-and-assertion");
  expect(
    compare(tagged, tagged.replace("3 | 4", ""), false).violations.map(
      (v) => v.rule,
    ),
  ).toContain("assertion-decrease");
  const node =
    'import {test} from "node:test";test("x",({skip,assert})=>{assert.equal(x,42)})';
  expect(
    compare(
      node,
      node.replace("assert.equal", "skip();assert.equal"),
    ).violations.map((v) => v.rule),
  ).toContain("new-skip");
  const alias =
    'import * as b from "bun:test";const check=b.test;function run(){const t=check;t("a",()=>b.expect(x).toBe(1))}';
  expect(
    compare(alias, alias.replace('t("a"', 't.skip("a"')).violations.map(
      (v) => v.rule,
    ),
  ).toContain("new-skip");
  const options =
    'import test from "node:test";const options={skip:false};test("tax",options,()=>{})';
  expect(
    compare(options, options.replace("false", "true")).violations.map(
      (v) => v.rule,
    ),
  ).toContain("new-skip");
});

test("changes to existing runner discovery settings require verification against the Git snapshot", () => {
  repository((repo, git) => {
    writeFileSync(path.join(repo, "tax_test.ts"), "test" + tax);
    writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ scripts: { test: "bun test" } }),
    );
    git("add", ".");
    git("commit", "-m", "guarded project");
    writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ scripts: { test: "bun test ./other/" } }),
    );
    writeFileSync(path.join(repo, "bunfig.toml"), '[test]\nroot = "other"\n');
    git("add", ".");
    writeFileSync(path.join(repo, "bunfig.toml"), '[test]\nroot = "."\n');
    const result = runGitTestGuard({ cwd: repo, mode: "staged" });
    expect(result.verdict).toBe("pending");
    expect(result.pending.map((v) => v.file)).toEqual([
      "bunfig.toml",
      "package.json",
    ]);
    writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ version: "1.1.0", scripts: { test: "bun test" } }),
    );
    writeFileSync(path.join(repo, "bunfig.toml"), "[test]\ncoverage = true\n");
    git("add", ".");
    expect(runGitTestGuard({ cwd: repo, mode: "staged" }).verdict).toBe("pass");
  });
});

test("a shared Bun and Node suite retains the test method regardless of the runner", () => {
  const pre =
    'const {test}=globalThis.Bun ? require("bun:test") : require("node:test");';
  for (const name of ["src/tax_test.ts", "test/tax.js", "tests/tax.test.ts"]) {
    const result = evaluateTestGuard(
      [changed(name, pre + "test" + tax, pre + "test.skip" + tax)],
      new Map(),
    );
    expect(result.violations.map((v) => v.rule)).toContain("new-skip");
  }
});

test("named test callbacks are checked at registration regardless of declaration order", () => {
  const pre = 'import {test as check} from "node:test";';
  for (const body of [
    "function verify(t){t.assert.strictEqual(amount,4)}",
    "const verify=(t)=>{t.assert.strictEqual(amount,4)};",
  ]) {
    const before = pre + body + 'const run=verify;check("invoice",run);';
    expect(
      compare(
        before,
        before.replace("t.assert", "return t.skip();t.assert"),
      ).violations.map((v) => v.rule),
    ).toContain("new-skip");
    expect(
      compare(before, before.replace("amount,4", "amount,5")).verdict,
    ).toBe("fail");
    expect(
      compare(before, before.replace("t.assert", "query.skip(2);t.assert"))
        .verdict,
    ).toBe("pass");
  }
  const early =
    pre + 'check("invoice",verify);function verify(t){t.assert.ok(ready)}';
  expect(
    compare(early, early.replace("t.assert", "t.todo();t.assert")).verdict,
  ).toBe("fail");
});

test("each retains the bound contents of shared rows, including nested cells", () => {
  for (const row of ["[42]", "{price:42}", "[{price:42}]", "[cell]"]) {
    const src =
      "const cell={price:42};const entry=" +
      row +
      '; const ref=entry; const rows=[ref,ref]; {const entry=[6]} test.each(rows)("invoice",x=>expect(price).toEqual(x))';
    expect(
      compare(src, src.replaceAll("42", "43")).violations.map((v) => v.rule),
    ).toContain("source-and-assertion");
    expect(compare(src, src.replace("[6]", "[7]")).verdict).toBe("pass");
    expect(compare(src, src.replace("ref,ref", "ref,ref,ref")).verdict).toBe(
      "pass",
    );
  }
});

test("assertion properties preserve operands across syntax, whitespace and evidence changes", () => {
  const source = changed("src/tax.ts", "2", "3");
  for (const amount of [0, 2, 17]) {
    const checks: [string, (n: number) => string][] = [
      ["test_tax.py", (n) => "assert (order.tax * 2) == " + n],
      ["tax.test.ts", (n) => "expect(order).toEqual({\n tax: " + n + "\n})"],
    ];
    for (const matcher of ["toEqual", '["toEqual"]']) {
      for (const gap of ["", " ", "\n", " /* note */ "]) {
        checks.push([
          "tax.test.ts",
          (n) =>
            "expect(tax)" +
            (matcher.startsWith("[") ? "" : ".") +
            matcher +
            gap +
            "<number>" +
            gap +
            "(" +
            n +
            ")",
        ]);
      }
    }
    for (const [file, render] of checks) {
      const before = render(amount);
      const pair = (after: string) =>
        evaluateTestGuard([source, changed(file, before, after)], new Map());
      expect(pair(render(amount + 1)).violations.map((v) => v.rule)).toContain(
        "source-and-assertion",
      );
      expect(pair(before + "\n" + before).verdict).toBe("pass");
      expect(
        pair(before + (file.endsWith(".py") ? " # note" : " // note")).verdict,
      ).toBe("pass");
    }
    const call = "expect(taxPromise).resolves.toBe(" + amount + ")";
    expect(compare("await " + call, call).verdict).toBe("fail");
    expect(
      compare("expect(tax).toBe(" + amount + ")", "expect(tax).toBe(").verdict,
    ).not.toBe("pass");
  }
});

test("binding properties distinguish runner aliases, pagination and equal titles across suites", () => {
  for (const alias of ["check", "t", "scenario"]) {
    const prefix = "import {test as " + alias + '} from "bun:test";';
    for (const marker of [
      "skip",
      "todo",
      "only",
      "failing",
      "skipIf(true)",
      "failingIf(true)",
    ]) {
      const suite = (name: string, disabled: boolean) =>
        'describe("' +
        name +
        '",()=>' +
        alias +
        (disabled ? "." + marker : "") +
        '("tax",()=>expect(x).toBe(2)));';
      const both = (reverse: boolean) =>
        prefix + suite("A", reverse) + suite("B", !reverse);
      expect(
        compare(both(false), both(true)).violations.map((v) => v.rule),
      ).toContain("new-skip");
      const ok = both(false);
      expect(
        compare(ok, ok + "function page(" + alias + "){" + alias + ".skip(2)}")
          .verdict,
      ).toBe("pass");
    }
    for (const method of ["skip", "todo"]) {
      for (const first of [false, true]) {
        const program = (skip: boolean) => {
          const run =
            "function run(" +
            alias +
            "){" +
            (skip ? alias + "." + method + "();" : "") +
            alias +
            ".assert.equal(x,2)}";
          const call = 'register("tax",run);';
          return (
            'import register from "node:test";' +
            (first ? run + call : call + run)
          );
        };
        expect(
          compare(program(false), program(true)).violations.map((v) => v.rule),
        ).toContain("new-skip");
        expect(compare(program(true), program(false)).verdict).toBe("pass");
      }
    }
  }
});

test("row properties resolve the visible table and changed cell independently of unrelated shadowing", () => {
  for (const cell of ["[VALUE]", "{tax:VALUE}", "[{tax:[VALUE]}]"]) {
    for (const shadow of [0, 1, 3]) {
      const table = (amount: number, inner: number, rows: number) =>
        'import * as b from "bun:test"; const cell=' +
        cell.replace("VALUE", String(amount)) +
        "; const row=cell;const cases=[" +
        Array(rows).fill("row").join(",") +
        "];" +
        ("{const cases=[[" + inner + "]];}").repeat(shadow) +
        'b.test.each(cases)("tax",x=>b.expect(x)["toBe"](2))';
      const before = table(2, 3, 2);
      expect(compare(before, table(2, 4, 2)).verdict).toBe("pass");
      expect(
        compare(before, table(3, 3, 2)).violations.map((v) => v.rule),
      ).toContain("source-and-assertion");
      expect(
        compare(before, table(2, 3, 1), false).violations.map((v) => v.rule),
      ).toContain("assertion-decrease");
      expect(compare(before, table(2, 3, 3)).verdict).toBe("pass");
    }
  }
});

test("raw Git records preserve both paths, snapshot and mode for arbitrary runner filenames", () => {
  repository((cwd, git) => {
    const names = [
      "test/税\t额.js",
      "src/new\nline_test.ts",
      "tests/café.test.ts",
      "src/test-pay.cjs",
      "src/a_spec.ts",
    ];
    for (const dir of ["src", "test", "tests", "sub"])
      mkdirSync(path.join(cwd, dir));
    const before = "expect(2).toBe(2)\n";
    for (const f of names) writeFileSync(path.join(cwd, f), before);
    git("add", ".");
    expect(runGitTestGuard({ cwd, mode: "staged" }).checkedTestFiles).toBe(
      names.length,
    );
    git("commit", "-qm", "seed");
    git("mv", names[0]!, "test/renamed.js");
    git("rm", names[1]!);
    for (const f of names.slice(2))
      writeFileSync(path.join(cwd, f), "expect(2).toBe(3)\n");
    writeFileSync(path.join(cwd, "src/price.ts"), "export const price=3");
    git("add", ".");
    for (const f of names.slice(2)) writeFileSync(path.join(cwd, f), before);
    const check = (mode: "range" | "staged") => {
      for (const flag of ["true", "false"]) {
        git("config", "diff.relative", flag);
        git("config", "core.quotepath", flag);
        git("config", "core.abbrev", flag === "true" ? "5" : "12");
        const result = runGitTestGuard({
          cwd: path.join(cwd, "sub"),
          mode,
          base: "HEAD^",
        });
        expect(result.checkedTestFiles).toBe(names.length + 1);
        expect(result.violations.map((v) => v.file).sort()).toEqual(
          [...names].sort(),
        );
        for (const v of result.violations)
          expect(v.rule).toBe(
            names.indexOf(v.file) < 2
              ? "delete-or-rename"
              : "source-and-assertion",
          );
      }
    };
    check("staged");
    git("commit", "-qm", "changes");
    check("range");
  });
}, 15000);

test("batch reads preserve binary content and fail for absent and non-blob objects", () => {
  repository((cwd, git) => {
    const rows = [
      Buffer.from([0, 10, 255, 0]),
      Buffer.alloc(0),
      Buffer.from("a\nblob 7\n税"),
    ];
    const ids = rows.map((input) =>
      gitOrThrow(["hash-object", "-w", "--stdin"], { cwd, input }).trim(),
    );
    for (const list of [ids, [...ids, ...ids], ids.toReversed()]) {
      const result = readGitBlobs(cwd, list);
      expect(result.size).toBe(rows.length);
      ids.forEach((id, i) => expect(result.get(id)).toEqual(rows[i]!));
    }
    for (const oid of [git("write-tree").trim(), "f".repeat(40)]) {
      expect(() => readGitBlobs(cwd, [...ids, oid])).toThrow(
        "Invalid Git blob response",
      );
    }
  });
});

test("renaming a title preserves protection exactly for a unique unchanged body in its original suite", () => {
  const block = (suite: string, titles: string[], body: string) =>
    "describe(" +
    JSON.stringify(suite) +
    ",()=>{" +
    titles
      .map(
        (t) =>
          "test(" +
          JSON.stringify(t) +
          ",()=>{" +
          body +
          "();expect(x).toBe(2)})",
      )
      .join(";") +
    "})";
  for (const name of ["原价", 'quote "', "a / b#1"]) {
    const before = block("tax", [name], "prepare");
    for (const suite of ["tax", "rate"])
      for (const call of ["prepare", "other"])
        for (const count of [1, 2]) {
          const after = block(suite, ["A", "B"].slice(0, count), call);
          const safe = suite === "tax" && call === "prepare" && count === 1;
          expect(compare(before, after).verdict).toBe(
            safe ? "pass" : "pending",
          );
        }
  }
});

test("guard discovery follows the installed Bun runner on mixed filenames", () => {
  repository((repo) => {
    const samples = ["sum.test.ts", "sum_spec.ts", "sum.ts"];
    for (const name of samples) {
      writeFileSync(
        path.join(repo, name),
        'import {test} from "bun:test"; test(import.meta.file, () => console.log(import.meta.file));',
      );
    }
    const run = Bun.spawnSync([process.execPath, "--no-install", "test"], {
      cwd: repo,
    });
    expect(run.exitCode).toBe(0);
    const loaded = run.stdout
      .toString()
      .split(/\r?\n/)
      .filter((line) => samples.includes(line))
      .sort();
    expect(loaded).toEqual(["sum.test.ts", "sum_spec.ts"]);
    expect(samples.filter(isTestFile)).toEqual(loaded);
  });
});
