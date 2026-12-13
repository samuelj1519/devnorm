import {
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { hashObject, sha256File, sha256Bytes } from "../shared/hash.ts";
import { registeredProject, resolveStateDir } from "./state.ts";
import { git } from "../shared/git.ts";

interface Inputs {
  cwd: string;
  dir: string;
  stateDir?: string | undefined;
  base: string;
  head: string;
  tree: string;
  cmd: string[];
  reconcile: boolean;
}

const digestPattern = /^[a-f0-9]{64}$/;

// The executor must pin the check image and supply the original digest out of band.
// Only content-pure commands over regular files are eligible. A miss always runs fullCmd.
function receipt(inputs: Inputs) {
  const { cwd, dir, stateDir, base, head, tree, cmd } = inputs;
  const { DEVNORM_TRUSTED_FULL_SHA256: expected, ...env } = process.env;
  const runtime = env.DEVNORM_SEALED_RUNTIME_SHA256;
  if (!runtime || !digestPattern.test(runtime)) return;
  const project = registeredProject(cwd);
  if (
    !project ||
    git(["merge-base", "--is-ancestor", base, head], { cwd }).code !== 0
  )
    return;
  const ledger = resolveStateDir(cwd, stateDir);
  if (!path.relative(cwd, ledger).startsWith(".." + path.sep)) return;
  const bin = cmd[0]!;
  if (!path.isAbsolute(bin) || !lstatSync(bin).isFile()) return;
  const entries = [];
  for (const name of readdirSync(dir, {
    recursive: true,
    encoding: "utf8",
  }).sort()) {
    const file = path.join(dir, name);
    const st = lstatSync(file);
    if (
      name.split(path.sep).includes("node_modules") ||
      !(st.isDirectory() || st.isFile())
    )
      return;
    entries.push([name, st.mode, st.isFile() ? sha256File(file) : null]);
  }
  const key = hashObject({
    project,
    base,
    head,
    tree,
    cmd,
    env,
    entries,
    tool: sha256File(bin),
    runtime,
  });
  return { key, expected, file: path.join(ledger, "full-check.json") };
}

export function fullCheck(
  inputs: Inputs | null,
  run: () => { exit: number; stderr: string },
) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let binding;
  let reason = inputs ? "unverified-inputs" : "not-eligible";
  try {
    binding = inputs && receipt(inputs);
    if (binding && inputs?.reconcile) {
      const { file, expected, key } = binding;
      reason = "no-trusted-proof";
      if (
        expected &&
        digestPattern.test(expected) &&
        lstatSync(file).isFile()
      ) {
        const body = readFileSync(file, "utf8");
        if (sha256Bytes(body) === expected && JSON.parse(body).key === key)
          return {
            exit: 0,
            stderr: "",
            status: "reused",
            digest: expected,
            elapsedMs: elapsed(),
            reason: "exact-inputs",
          };
      }
    }
  } catch {
    reason = "proof-unavailable";
  }
  const result = run();
  let digest;
  if (result.exit === 0 && binding && !inputs?.reconcile) {
    const tmp = binding.file + "." + randomUUID();
    try {
      const body = JSON.stringify({ key: binding.key, run: randomUUID() });
      writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
      renameSync(tmp, binding.file);
      digest = sha256Bytes(body);
      reason = "issued";
    } catch {
      reason = "proof-unavailable";
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Unpublished temporary files cannot serve as receipts.
      }
    }
  }
  return {
    ...result,
    status: "executed",
    elapsedMs: elapsed(),
    digest,
    reason,
  };
}
