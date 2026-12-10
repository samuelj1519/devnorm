import path from "node:path";
import { buildSpec, runProtocols } from "../../src/spec/sync.ts";

const cmd = process.argv[2] ?? "build";
const rootDir = path.resolve(import.meta.dir, "../..");

if (cmd === "build") {
  buildSpec(rootDir);
} else if (cmd === "protocols") {
  const res = runProtocols(rootDir);
  if (res.status === "not_run") {
    process.exit(2);
  }
} else {
  console.error(`Usage: bun scripts/spec/cli.ts <build|protocols>`);
  process.exit(1);
}
