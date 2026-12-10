#!/usr/bin/env bun
import path from "node:path";
import { runKitEval } from "../../src/eval/kit-eval.ts";

const rootDir = path.resolve(import.meta.dir, "../..");
const report = runKitEval(rootDir);
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exit(1);
