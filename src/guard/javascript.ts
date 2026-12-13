import type { ParserOptions } from "prettier";
import { parsers } from "prettier/plugins/babel";
import type { TokenMetrics } from "./test-guard.ts";

interface Node {
  type: string;
  [name: string]: unknown;
}

function isNode(value: unknown): value is Node {
  return (
    !!value &&
    typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string"
  );
}

function children(value: unknown): Node[] {
  return Array.isArray(value)
    ? value.filter(isNode)
    : isNode(value)
      ? [value]
      : [];
}

const wrappers = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "TypeCastExpression",
]);
function unwrap(expr: unknown): Node | undefined {
  while (isNode(expr) && wrappers.has(expr.type)) expr = expr.expression;
  return isNode(expr) ? expr : undefined;
}

function isCall(node: Node) {
  return (
    node.type === "CallExpression" || node.type === "OptionalCallExpression"
  );
}

function isMember(node: Node) {
  return (
    node.type === "MemberExpression" || node.type === "OptionalMemberExpression"
  );
}

const testModules = new Set([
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
const assertModules = new Set([
  "node:assert",
  "node:assert/strict",
  "assert",
  "assert/strict",
  "chai",
  "power-assert",
]);
const testNames = new Set([
  "test",
  "it",
  "specify",
  "bench",
  "fixture",
  "scenario",
  "story",
  "xtest",
  "xit",
  "ftest",
  "fit",
]);
const suiteNames = new Set([
  "describe",
  "suite",
  "context",
  "fdescribe",
  "xdescribe",
]);
const assertions = new Set([
  "expect",
  "assert",
  "Assert",
  "chai",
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
const factories = new Set([
  "skipIf",
  "skipif",
  "todoIf",
  "if",
  "runIf",
  "failingIf",
  "each",
  "for",
  "extend",
]);
const markers = new Set(["only", "skip", "todo", "failing"]);
const contextModules = new Set(["node:test", "ava", "tape", "tap"]);

type API = {
  kind: "test" | "suite" | "namespace" | "assertion" | "context";
  module: string;
  steps: { name: string; args?: Node[] }[];
  indirect?: string;
};

function apiFor(name: string, mod = ""): API | undefined {
  if (assertModules.has(mod))
    return { kind: "assertion", module: mod, steps: [] };
  if (mod && !testModules.has(mod)) return;
  if (name === "*") return { kind: "namespace", module: mod, steps: [] };
  if (assertions.has(name))
    return { kind: "assertion", module: mod, steps: [] };
  const kind =
    testNames.has(name) || name === "default"
      ? "test"
      : suiteNames.has(name)
        ? "suite"
        : undefined;
  if (!kind) return;
  const marker = ["xtest", "xit", "xdescribe"].includes(name)
    ? "skip"
    : ["ftest", "fit", "fdescribe"].includes(name)
      ? "only"
      : "";
  return { kind, module: mod, steps: marker ? [{ name: marker }] : [] };
}

function property(api: API | undefined, key: string): API | undefined {
  if (!api) return;
  if (
    api.kind === "namespace" ||
    (api.kind === "test" &&
      (testNames.has(key) || suiteNames.has(key) || assertions.has(key)))
  )
    return apiFor(key, api.module);
  if (api.kind === "context" && key === "test")
    return apiFor("test", api.module);
  if (api.kind === "context" && !markers.has(key)) {
    if (key === "assert" || api.module !== "node:test")
      return apiFor("assert", api.module);
    return;
  }
  return { ...api, steps: [...api.steps, { name: key }] };
}

type Binding = {
  api?: API | undefined;
  value?: Node | undefined;
  member?: string | undefined;
  mutable?: boolean;
};
type Scope = Map<string, Binding>;

function bind(scope: Scope, pattern: unknown, binding: Binding) {
  if (!isNode(pattern)) return;
  if (pattern.type === "Identifier") scope.set(String(pattern.name), binding);
  if (pattern.type === "AssignmentPattern") bind(scope, pattern.left, binding);
  if (pattern.type === "RestElement") bind(scope, pattern.argument, {});
  if (pattern.type === "ArrayPattern")
    for (const item of children(pattern.elements)) bind(scope, item, {});
  if (pattern.type === "ObjectPattern") {
    for (const p of children(pattern.properties)) {
      if (p.type === "RestElement") bind(scope, p.argument, {});
      else if (isNode(p.key))
        bind(scope, p.value, {
          ...binding,
          member: String(p.key.name ?? p.key.value),
        });
    }
  }
}

function declarations(scope: Scope, statement: Node) {
  if (
    statement.type === "ExportNamedDeclaration" &&
    isNode(statement.declaration)
  )
    declarations(scope, statement.declaration);
  if (
    statement.type === "ImportDeclaration" &&
    statement.importKind !== "type" &&
    isNode(statement.source)
  ) {
    for (const s of children(statement.specifiers)) {
      if (s.importKind === "type") continue;
      const name = isNode(s.imported)
        ? String(s.imported.name ?? s.imported.value)
        : s.type === "ImportDefaultSpecifier"
          ? "default"
          : "*";
      bind(scope, s.local, {
        api: apiFor(name, String(statement.source.value)),
      });
    }
  }
  if (statement.type === "VariableDeclaration")
    for (const d of children(statement.declarations)) {
      bind(scope, d.id, {
        value: unwrap(d.init),
        mutable: statement.kind !== "const",
      });
    }
  if (
    statement.type === "FunctionDeclaration" ||
    statement.type === "ClassDeclaration"
  )
    bind(scope, statement.id, { value: statement });
}

const ignored = new Set([
  "start",
  "end",
  "loc",
  "range",
  "comments",
  "tokens",
  "extra",
  "typeAnnotation",
  "typeParameters",
  "typeArguments",
  "returnType",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "__contentEnd",
]);
const literal = (n: Node) =>
  [
    "StringLiteral",
    "NumericLiteral",
    "BooleanLiteral",
    "BigIntLiteral",
    "NullLiteral",
  ].includes(n.type);

class Bindings {
  private scopes = new WeakMap<Node, Scope>();
  private mutations = new WeakMap<Node, Node[]>();
  private calls: Node[] = [];

  index(node: Node, parent: Scope = new Map()) {
    if (isCall(node)) this.calls.push(node);
    let scope = parent;
    if (node.type === "Program" || node.type === "BlockStatement") {
      scope = new Map(parent);
      for (const s of children(node.body)) declarations(scope, s);
    } else if (
      Array.isArray(node.params) ||
      node.type === "CatchClause" ||
      node.type.startsWith("For")
    ) {
      scope = new Map(parent);
      for (const parameter of children(node.params ?? node.param))
        bind(scope, parameter, {});
      const init = unwrap(node.init ?? node.left);
      if (init) declarations(scope, init);
    }
    this.scopes.set(node, scope);
    for (const key in node) {
      const value = node[key];
      if (!value || typeof value !== "object" || ignored.has(key)) continue;
      if (Array.isArray(value)) {
        for (const n of value) if (isNode(n)) this.index(n, scope);
      } else if (isNode(value)) this.index(value, scope);
    }
    let target = unwrap(
      node.type === "AssignmentExpression"
        ? node.left
        : node.type === "UpdateExpression"
          ? node.argument
          : null,
    );
    const callee = unwrap(node.callee);
    if (
      callee &&
      isMember(callee) &&
      [
        "copyWithin",
        "fill",
        "pop",
        "push",
        "reverse",
        "shift",
        "sort",
        "splice",
        "unshift",
      ].includes(this.key(callee))
    )
      target = unwrap(callee.object);
    while (target && isMember(target)) target = unwrap(target.object);
    if (target) {
      const value = this.value(target);
      if (
        value?.type === "ArrayExpression" ||
        value?.type === "ObjectExpression"
      ) {
        const mutations = this.mutations.get(value) ?? [];
        mutations.push(node);
        this.mutations.set(value, mutations);
      }
    }
  }

  namedCallbacks() {
    const callbacks = new WeakSet<Node>();
    for (const call of this.calls) {
      const last = unwrap(children(call.arguments).at(-1));
      if (last?.type !== "Identifier") continue;
      const fn = this.value(last);
      if (!fn || !Array.isArray(fn.params)) continue;
      const api = this.api(call.callee);
      if (api?.kind !== "test" && api?.kind !== "suite") continue;
      const step = api.steps.at(-1);
      if (step && !step.args && factories.has(step.name)) continue;
      callbacks.add(fn);
    }
    return callbacks;
  }

  context(callback: Node, module: string) {
    const first = children(callback.params)[0];
    if (!first) return;
    const bindings: Scope = new Map();
    bind(bindings, first, { api: { kind: "context", module, steps: [] } });
    for (const [name, value] of bindings) {
      const cell = this.scopes.get(callback)?.get(name);
      if (cell) Object.assign(cell, value);
    }
  }

  private lookup(id: Node) {
    return this.scopes.get(id)?.get(String(id.name));
  }

  value(input: unknown, depth = 0): Node | undefined {
    const expr = unwrap(input);
    if (!expr || expr.type !== "Identifier" || depth >= 32) return expr;
    const decl = this.lookup(expr);
    if (!decl?.value || decl.member || decl.mutable) return expr;
    return this.value(decl.value, depth + 1);
  }

  table(input: unknown) {
    const expr = this.value(input);
    if (expr?.type === "TemplateLiteral") {
      const values = children(expr.expressions);
      const raw = children(expr.quasis)
        .map((part, i) => {
          const fragment = (part.value as { cooked: string }).cooked;
          return (
            fragment + (i < values.length ? this.signature(values[i]) : "")
          );
        })
        .join("");
      const [header, ...rows] = raw
        .split(/\r?\n/)
        .map((row) => row.trim())
        .filter(Boolean);
      return rows.map((row) => JSON.stringify([header, row]));
    }
    if (
      expr?.type !== "ArrayExpression" ||
      this.mutations.has(expr) ||
      !Array.isArray(expr.elements) ||
      expr.elements.some((n) => !isNode(n) || n.type === "SpreadElement")
    )
      return;
    const rows: string[] = [];
    for (const item of children(expr.elements)) {
      const row = this.row(item);
      if (row === undefined) return;
      rows.push(row);
    }
    return rows;
  }

  private row(input: Node): string | undefined {
    const bindings = this;
    let expanded = 0;
    let uncertain = false;
    try {
      const row = JSON.stringify(input, function (key, value) {
        if (ignored.has(key)) return;
        const n = unwrap(value);
        if (!n) return value;
        if (n.type === "SpreadElement") uncertain = true;
        if (
          n.type !== "Identifier" ||
          (["property", "key"].includes(key) && !this.computed)
        )
          return n;
        const bound = bindings.value(n);
        if (!bound) return n;
        if (literal(bound)) return bound;
        if (
          bound.type !== "ArrayExpression" &&
          bound.type !== "ObjectExpression"
        )
          return n;
        if (++expanded > 4096 || bindings.mutations.has(bound)) {
          uncertain = true;
          return n;
        }
        return bound;
      });
      return uncertain ? undefined : row;
    } catch {
      return undefined;
    }
  }

  dependency(input: unknown): string {
    const expr = this.value(input);
    if (!expr) return "";
    const callee = this.value(expr.callee);
    return this.signature([expr, this.mutations.get(expr), callee]);
  }

  key(expr: Node) {
    const key = unwrap(expr.property ?? expr.key);
    if (!key) return "";
    return String(
      !expr.computed && key.type === "Identifier"
        ? key.name
        : (this.value(key)?.value ?? ""),
    );
  }

  api(input: unknown, depth = 0): API | undefined {
    const expr = unwrap(input);
    if (!expr || depth >= 48) return;
    if (expr.type === "Identifier") {
      const binding = this.lookup(expr);
      if (!binding) return apiFor(String(expr.name));
      let api = binding.api ?? this.api(binding.value, depth + 1);
      if (binding.member) api = property(api, binding.member);
      if (api && binding.mutable)
        return { ...api, indirect: this.dependency(binding.value) };
      return api;
    }
    if (expr.type === "ConditionalExpression") {
      const known = this.truth(expr.test);
      if (known !== undefined)
        return this.api(known ? expr.consequent : expr.alternate, depth + 1);
      const left = this.api(expr.consequent, depth + 1);
      const right = this.api(expr.alternate, depth + 1);
      if (
        left &&
        right &&
        left.kind === right.kind &&
        !left.steps.length &&
        !right.steps.length &&
        !left.indirect &&
        !right.indirect
      ) {
        return contextModules.has(right.module) ? right : left;
      }
      const candidate = left ?? right;
      if (candidate)
        return { ...candidate, steps: [], indirect: this.dependency(expr) };
    }
    if (isMember(expr))
      return property(this.api(expr.object, depth + 1), this.key(expr));
    if (expr.type === "TaggedTemplateExpression") {
      const api = this.api(expr.tag, depth + 1);
      if (api?.steps.at(-1)?.name === "each")
        return {
          ...api,
          steps: [
            ...api.steps.slice(0, -1),
            { name: "each", args: children(expr.quasi) },
          ],
        };
    }
    if (isCall(expr)) {
      const callee = unwrap(expr.callee);
      const args = children(expr.arguments);
      if (
        callee?.name === "require" &&
        !this.lookup(callee) &&
        args[0]?.type === "StringLiteral"
      )
        return apiFor("default", String(args[0].value));
      const api = this.api(callee, depth + 1);
      if (!api) {
        for (const arg of args) {
          if (arg.type !== "Identifier" && !isMember(arg)) continue;
          const passed = this.api(arg, depth + 1);
          if (passed && (passed.kind === "suite" || passed.kind === "test"))
            return { ...passed, indirect: this.dependency(expr) };
        }
        return;
      }
      const step = api.steps.at(-1);
      if (api.kind === "assertion") return api;
      if (step && factories.has(step.name) && !step.args)
        return {
          ...api,
          steps: [...api.steps.slice(0, -1), { name: step.name, args }],
        };
    }
    return;
  }

  signature(input: unknown): string {
    const bindings = this;
    return JSON.stringify(input, function (key, value) {
      if (ignored.has(key)) return;
      const n = unwrap(value);
      if (!n) return value;
      if (
        n.type === "Identifier" &&
        !(["property", "key"].includes(key) && !this.computed)
      ) {
        const resolved = bindings.value(n);
        if (resolved && literal(resolved)) return resolved;
      }
      return n;
    });
  }

  truth(input: unknown): boolean | undefined {
    const n = this.value(input);
    if (!n) return;
    if (literal(n)) return Boolean(n.value);
    if (n.type === "UnaryExpression" && n.operator === "!") {
      const value = this.truth(n.argument);
      if (value !== undefined) return !value;
    }
    return;
  }
}

interface Site {
  body?: string;
  uniqueParent?: string;
  name: string;
  assertions: string[];
  rows: string[];
  markers: string[];
  unknown: Map<string, string>;
  children: Site[];
}

function site(name: string): Site {
  return {
    name,
    assertions: [],
    rows: [],
    markers: [],
    unknown: new Map(),
    children: [],
  };
}

function recordRegistration(
  api: API,
  call: Node,
  index: Bindings,
  parent: Site,
): Site {
  const args = children(call.arguments);
  const title = index.value(args[0]);
  const label =
    title?.type === "StringLiteral"
      ? String(title.value)
      : title?.type === "TemplateLiteral" && !children(title.expressions).length
        ? index.signature(title)
        : "<dynamic title>";
  const target = site(api.kind + " " + label);
  if (
    api.kind === "test" &&
    title?.type === "StringLiteral" &&
    args.length >= 2
  )
    // Full bodies only distinguish duplicate names and one-to-one renames.
    Object.defineProperty(target, "body", {
      enumerable: true,
      get: () => index.signature([call.callee, ...args.slice(1)]),
    });
  parent.children.push(target);
  const callback = index.value(args.at(-1));
  if (
    callback &&
    Array.isArray(callback.params) &&
    contextModules.has(api.module)
  )
    index.context(callback, api.module);
  if (api.indirect)
    target.unknown.set("indirect test registration", api.indirect);
  for (const step of api.steps) {
    const { name, args: params } = step;
    if (name === "each" || name === "for") {
      const rows = index.table(params?.[0]);
      if (rows) target.rows.push(...rows);
      else
        target.unknown.set(
          "dynamic test table",
          index.dependency(params?.[0] ?? call.callee),
        );
    } else if (markers.has(name)) target.markers.push(name);
    else if (factories.has(name) && name !== "extend") {
      const cond = params?.[0];
      const value = index.truth(cond);
      if (value === undefined)
        target.unknown.set(
          "dynamic " + name,
          index.signature(index.value(cond) ?? call.callee),
        );
      else if (value !== (name === "runIf" || name === "if"))
        target.markers.push(name);
    } else if (!name)
      target.unknown.set("computed test method", index.signature(call.callee));
  }
  for (const arg of args.slice(0, -1)) {
    const opts = index.value(arg);
    if (opts?.type !== "ObjectExpression") continue;
    for (const prop of children(opts.properties)) {
      const name = index.key(prop);
      if (!markers.has(name)) continue;
      const value = index.truth(prop.value);
      if (value) target.markers.push(name);
      if (value === undefined)
        target.unknown.set("dynamic " + name, index.signature(prop));
    }
  }
  return target;
}

export interface JsMetrics extends TokenMetrics {
  sites: Map<string, Site>;
}

function summarize(root: Site): JsMetrics {
  const result: JsMetrics = {
    sites: new Map(),
    assertions: 0,
    skips: 0,
    eachRowCount: 0,
    assertionLines: [],
    skipSites: [],
  };
  function add(node: Site, key: string, unique = true) {
    result.sites.set(key, node);
    result.assertions += node.assertions.length;
    result.eachRowCount += node.rows.length;
    result.skips += node.markers.length;
    result.assertionLines.push(...node.assertions, ...node.rows);
    result.skipSites.push(...node.markers.map((m) => m + ":" + key));

    const groups = Map.groupBy(node.children, (s) => s.name);
    for (const siblings of groups.values()) {
      if (siblings.length > 1) {
        // Keep a reordered case with its own assertions, independently of skip state.
        const shape = (s: Site) =>
          JSON.stringify(s, (k, v) => (k === "markers" ? undefined : v));
        const keys = new Map(siblings.map((child) => [child, shape(child)]));
        siblings.sort((a, b) =>
          keys.get(a)! < keys.get(b)!
            ? -1
            : keys.get(a)! > keys.get(b)!
              ? 1
              : 0,
        );
      }
      for (const [position, child] of siblings.entries()) {
        const unambiguous = unique && siblings.length === 1;
        if (unambiguous) child.uniqueParent = key;
        add(
          child,
          key + " / " + JSON.stringify(child.name) + "#" + (position + 1),
          unambiguous,
        );
      }
    }
  }
  add(root, "<file>");
  return result;
}

export function jsMetrics(source: string, file: string): JsMetrics {
  const parser = /\.[cm]?tsx?$/i.test(file) ? "babel-ts" : "babel";
  const tree: unknown = parsers[parser].parse(source, {
    parser,
    filepath: file,
    originalText: source,
  } as ParserOptions);
  if (!isNode(tree) || !isNode(tree.program) || tree.program.type !== "Program")
    throw new Error("Unexpected parser result.");
  if (Array.isArray(tree.errors) && tree.errors.length) throw tree.errors[0];
  const index = new Bindings();
  index.index(tree.program);
  const root = site("<file>");
  const registered = index.namedCallbacks();
  const visiting = new Set<Node>();

  function walk(node: Node, current: Site, chained = false, awaited = false) {
    if (isCall(node) && !chained) {
      const api = index.api(node.callee);
      const step = api?.steps.at(-1);
      if (api?.kind === "assertion") {
        current.assertions.push(
          (awaited ? "await " : "") + index.signature(node),
        );
      } else if (api?.kind === "context") {
        if (step && markers.has(step.name)) current.markers.push(step.name);
      } else if (
        (api?.kind === "test" || api?.kind === "suite") &&
        !(step && !step.args && factories.has(step.name))
      ) {
        current = recordRegistration(api, node, index, current);
        const arg = unwrap(children(node.arguments).at(-1));
        const callback =
          arg?.type === "Identifier" ? index.value(arg) : undefined;
        if (callback && registered.has(callback)) {
          if (visiting.has(callback)) {
            current.unknown.set(
              "recursive test callback",
              index.signature(arg),
            );
          } else {
            visiting.add(callback);
            walk(callback, current);
            visiting.delete(callback);
          }
        }
      }
    }
    for (const key in node) {
      const value = node[key];
      if (!value || typeof value !== "object" || ignored.has(key)) continue;
      const wrapped = wrappers.has(node.type) && key === "expression";
      const inner =
        (key === "callee" && isCall(node)) ||
        (key === "object" && isMember(node) && chained);
      for (const child of children(value)) {
        if (registered.has(child)) continue;
        walk(
          child,
          current,
          wrapped ? chained : inner,
          wrapped ? awaited : node.type === "AwaitExpression",
        );
      }
    }
  }
  walk(tree.program, root);
  return summarize(root);
}
