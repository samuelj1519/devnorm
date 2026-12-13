import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { hashObject } from "../shared/hash.ts";

export interface ReleaseTarget {
  tag: string;
  version: string;
  mode: "local" | "push";
  sourceDir: string;
  kitDir: string | null;
  sourceCommonDir: string;
  kitCommonDir: string | null;
  sourceRemote: string;
  kitRemote: string;
  sourcePushEndpoint: string | null;
  kitPushEndpoint: string | null;
  sign: boolean;
  allowLocalVerify: boolean;
  allowNonKitTarget: boolean;
}

export type ObservedState = "empty" | "missing" | "complete" | "unknown";
export interface RefPair {
  observedState?: ObservedState;
  main: string | null;
  tag: string | null;
  peeled: string | null;
}

export interface ReleasePlan extends ReleaseTarget {
  schemaVersion: 2;
  sourceCommit: string;
  sourceTree: string;
  guardBaseSha: string | null;
  verifyKey: string;
  buildHash: string;
  kitTree: string | null;
  kitHead: string | null;
  sourceLocal: RefPair;
  kitLocal: RefPair | null;
  sourceBefore: RefPair | null;
  kitBefore: RefPair | null;
}

export interface ReleaseObjects {
  sourceTagObj: string;
  kitCommit: string | null;
  kitTagObj: string | null;
}

export type Side = "source" | "kit";
interface Progress {
  state: "ready" | "sending" | "rejected" | "confirmed";
  attempts: number;
}

export interface ReleaseIntent {
  schemaVersion: 2;
  opId: string;
  revision: number;
  planHash: string;
  plan: ReleasePlan;
  createdAt: string;
  objects: ReleaseObjects | null;
  source: Progress;
  kit: Progress;
  completed: boolean;
  legacyHash?: string;
}

export function newIntent(plan: ReleasePlan): ReleaseIntent {
  return {
    schemaVersion: 2,
    opId: randomUUID(),
    revision: 0,
    planHash: hashObject(plan),
    plan,
    createdAt: new Date().toISOString(),
    objects: null,
    source: { state: "ready", attempts: 0 },
    kit: { state: "ready", attempts: 0 },
    completed: false,
  };
}

const opPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function readReceipt(file: string, tag: string) {
  if (!existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Unreadable release intent; inspect the original receipt.");
  }
  if (
    !parsed?.opId &&
    parsed?.tag === tag &&
    typeof parsed.sourceCommit === "string"
  )
    return { legacy: parsed };
  const { checksum, ...data } = parsed ?? {};
  const record = data as ReleaseIntent;
  if (
    record.schemaVersion !== 2 ||
    !opPattern.test(record.opId) ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1 ||
    record.plan?.tag !== tag ||
    record.plan.schemaVersion !== 2 ||
    record.planHash !== hashObject(record.plan) ||
    checksum !== hashObject(data) ||
    !record.source ||
    !record.kit ||
    typeof record.completed !== "boolean" ||
    (record.completed && !record.objects)
  )
    throw new Error("Invalid release intent; inspect the original receipt.");
  return { record };
}

function syncDirectory(dir: string) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function persist(file: string, record: ReleaseIntent) {
  const tmp = file + "." + randomUUID() + ".tmp";
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(
      fd,
      JSON.stringify({ ...record, checksum: hashObject(record) }, null, 2) +
        "\n",
    );
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  syncDirectory(path.dirname(file));
}

// SQLite holds only the OS lock. An interrupted owner cannot leave a stale PID lock.
export class ReleaseJournal {
  private readonly dir: string;
  private readonly active: string;
  private readonly tag: string;
  private readonly mutex: string;
  private lease: Database | null = null;
  private observed: string | null = null;
  private currentId: string | undefined;

  constructor(target: ReleaseTarget) {
    this.dir = path.join(target.sourceDir, ".cache", "release-intents");
    this.tag = target.tag;
    this.active = path.join(this.dir, this.tag + ".json");
    this.mutex = path.join(
      target.sourceCommonDir,
      "devnorm-release-" + this.tag + ".lock",
    );
  }

  private archive(opId: string) {
    if (!opPattern.test(opId)) throw new Error("Invalid release operation ID.");
    return path.join(this.dir, "completed", opId + ".json");
  }

  private fingerprint() {
    return existsSync(this.active)
      ? hashObject(readFileSync(this.active, "utf8"))
      : null;
  }

  load(opId?: string) {
    this.observed = this.fingerprint();
    const entry = readReceipt(this.active, this.tag);
    const current = entry?.record;
    this.currentId = current?.opId;
    if (existsSync(this.dir)) {
      for (const file of readdirSync(this.dir)) {
        if (!file.endsWith(".json") || file === path.basename(this.active))
          continue;
        let other;
        try {
          other = JSON.parse(readFileSync(path.join(this.dir, file), "utf8"));
        } catch {
          continue;
        }
        if (other?.tag === this.tag || other?.plan?.tag === this.tag)
          throw new Error(
            "Ambiguous release intent; inspect duplicate records.",
          );
      }
    }
    const wanted = opId ?? current?.opId;
    if (wanted) {
      const completed = readReceipt(this.archive(wanted), this.tag)?.record;
      if (completed) {
        if (
          !completed.completed ||
          completed.opId !== wanted ||
          (current?.opId === wanted &&
            hashObject(current) !== hashObject(completed))
        ) {
          throw new Error("Release intent conflicts with completed operation.");
        }
        return { record: completed };
      }
      if (opId && current?.opId !== opId)
        throw new Error(
          "Release operation not found in the original source repository.",
        );
    }
    return entry;
  }

  inProgress() {
    if (!existsSync(this.mutex)) return false;
    if (!this.acquire()) return true;
    this.close();
    return false;
  }

  recoverTerminal(record: ReleaseIntent) {
    if (this.currentId !== record.opId || !record.completed) return;
    if (!this.acquire())
      throw new Error("Release operation still in progress.");
    try {
      this.finish(record);
    } finally {
      this.close();
    }
  }

  acquire() {
    this.lease = new Database(this.mutex);
    try {
      this.lease.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    } catch (e) {
      this.close();
      if ((e as { code?: string }).code === "SQLITE_BUSY") return false;
      throw e;
    }
    if (this.observed !== this.fingerprint()) {
      this.close();
      return false;
    }
    return true;
  }

  close() {
    this.lease?.close();
    this.lease = null;
  }

  save(record: ReleaseIntent) {
    if (!this.lease || this.observed !== this.fingerprint())
      throw new Error(
        "Stale release intent; read back the operation before continuing.",
      );
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true });
      syncDirectory(path.dirname(this.dir));
    }
    record.revision++;
    persist(this.active, record);
    this.observed = this.fingerprint();
  }

  finish(record: ReleaseIntent) {
    if (!record.completed) {
      record.completed = true;
      this.save(record);
    }
    const dest = this.archive(record.opId);
    mkdirSync(path.dirname(dest), { recursive: true });
    syncDirectory(this.dir);
    const old = readReceipt(dest, this.tag)?.record;
    if (old && hashObject(old) !== hashObject(record))
      throw new Error("Conflicting completed operation.");
    if (!old) persist(dest, record);
    if (!this.lease || this.observed !== this.fingerprint())
      throw new Error("Stale release intent.");
    unlinkSync(this.active);
    syncDirectory(this.dir);
    this.observed = null;
  }
}
