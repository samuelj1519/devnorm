import { z } from "zod";

export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const RouteRowSchema = z.object({
  known: z.boolean(),
  reversible: z.boolean(),
  bounded: z.boolean(),
  contractChange: z.boolean(),
  coreProduct: z.boolean(),
  guaranteeChange: z.boolean(),
  needsPriorReview: z.boolean(),
  route: z.enum(["direct", "formal"]),
});

export const RuleSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  sectionPath: z.string().min(1),
  zh: z.string().min(1),
  en: z.string().min(1),
  appliesSummary: z.string().min(1),
  requiredGuards: z.array(z.string()),
  cards: z.array(z.string()),
  theorems: z.array(z.string()).min(1),
});

export const GateSchema = z.object({
  op: z.enum([
    "commitTask",
    "pushTask",
    "commitTarget",
    "pushTarget",
    "merge",
    "publish",
    "install",
  ]),
  needsTrustedFull: z.boolean(),
  requires: z.array(z.string()),
  ruleId: z.string().min(1),
});

export const ProtocolSchema = z.object({
  id: z.string().min(1),
  specFile: z.string().min(1),
  cfgFile: z.string().min(1),
  specification: z.string().min(1),
  constants: z.array(z.object({ name: z.string(), value: z.string() })),
  invariants: z.array(z.string()),
  properties: z.array(z.string()),
  mutatedGuards: z.array(z.string()),
  mutationInvariants: z.record(z.string(), z.string()).optional(),
});

export const SpecIrSchema = z.object({
  schemaVersion: z.literal(1),
  toolchain: z.string().min(1),
  allowedAxioms: z.array(z.string()),
  verifiedTheorems: z.array(
    z.object({
      name: z.string().min(1),
      axioms: z.array(z.string()),
    }),
  ),
  routeTable: z.array(RouteRowSchema).length(64),
  taskSamples: z.record(z.string(), z.boolean()).optional(),
  stageSamples: z
    .record(z.string(), z.enum(["pass", "pending", "fail"]))
    .optional(),
  rules: z.array(RuleSchema).min(1),
  gates: z.array(GateSchema).min(1),
  protocols: z.array(ProtocolSchema).min(1),
});

export type SpecIr = z.infer<typeof SpecIrSchema>;
export type RuleSpec = z.infer<typeof RuleSchema>;
export type RouteRow = z.infer<typeof RouteRowSchema>;

export const SpecLockSchema = z.object({
  schemaVersion: z.literal(1),
  toolchain: z.string().min(1),
  tla2toolsSha256: Sha256Schema,
  kernelTreeHash: Sha256Schema,
  protocolsTreeHash: Sha256Schema,
  outputs: z.record(z.string(), Sha256Schema),
  ruleBlockHashes: z.record(z.string(), Sha256Schema),
});

export type SpecLock = z.infer<typeof SpecLockSchema>;

export const PINNED_TLA2TOOLS_VERSION = "v1.7.4";
export const PINNED_TLA2TOOLS_URL =
  "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
export const PINNED_TLA2TOOLS_SHA256 =
  "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
