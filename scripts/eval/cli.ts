#!/usr/bin/env bun
import path from "node:path";
import { runKitEval } from "../../src/eval/kit-eval.ts";

const rootDir = path.resolve(import.meta.dir, "../..");
const report = runKitEval(rootDir);
if (report.ok && process.argv.includes("--summary")) {
  const { passedScenarios, tokenStats } = report;
  console.log(JSON.stringify({ passedScenarios, estimatedTokens: tokenStats }));
} else console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exit(1);
