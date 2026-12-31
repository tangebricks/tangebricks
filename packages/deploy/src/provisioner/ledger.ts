import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { PROOF_NAME_POLICY } from "./names.ts";
import type { NamePolicy } from "./names.ts";

// The record of what this tool created in the owner's account. Teardown deletes only what is listed here, and only if the
// name carries the proof's prefix. An entry is written BEFORE the create call is made ("creating"), so a crash between the
// call and the answer still leaves a trace and nothing is created that the ledger does not know about.

export type ResourceKind = "d1_database" | "worker_script" | "workflow" | "queue" | "d1_bookmark" | "allow_destructive";
export interface LedgerEntry {
  kind: ResourceKind;
  name: string;
  id?: string;
  status: "creating" | "created" | "removed";
  at: string;
}
export interface LedgerData {
  suffix: string;
  /** Which account the entries are in: a fingerprint, never the id. A ledger from before there was one has none. */
  account?: string;
  entries: LedgerEntry[];
}
export interface LedgerStore {
  read(): LedgerData | null;
  write(data: LedgerData): void;
}

export function memoryStore(initial: LedgerData | null = null): LedgerStore & { snapshot(): LedgerData | null } {
  let data = initial ? structuredClone(initial) : null;
  return {
    read: () => (data ? structuredClone(data) : null),
    write: (next) => {
      data = structuredClone(next);
    },
    snapshot: () => (data ? structuredClone(data) : null),
  };
}

/** A ledger in a JSON file, written by writing a temporary file and renaming it, so a crash never leaves half a file. */
export function fileStore(path: string): LedgerStore {
  return {
    read() {
      if (!existsSync(path)) return null;
      return JSON.parse(readFileSync(path, "utf8")) as LedgerData;
    },
    write(data) {
      mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`);
      renameSync(temporary, path);
    },
  };
}

export interface Ledger {
  readonly suffix: string;
  entries(): LedgerEntry[];
  has(kind: ResourceKind, name: string): boolean;
  /** Called before the resource is created. */
  planned(kind: ResourceKind, name: string): void;
  created(kind: ResourceKind, name: string, id?: string): void;
  removed(kind: ResourceKind, name: string): void;
}

/** The account id as a ledger may hold it: with the ledger's own suffix, so two ledgers don't show that they share an account. */
const fingerprint = (suffix: string, accountId: string) => createHash("sha256").update(`ledger:${suffix}:${accountId}`).digest("hex");

/**
 * With `accountId` the ledger belongs to that account, and is refused for any other: there nothing it lists is found, and a
 * teardown would note it all as removed while it goes on running where it is.
 */
export function openLedger(
  store: LedgerStore,
  newSuffix: () => string,
  now: () => Date = () => new Date(),
  policy: NamePolicy = PROOF_NAME_POLICY,
  accountId?: string,
): Ledger {
  let data = store.read();
  if (!data) {
    data = { suffix: newSuffix(), entries: [] };
    store.write(data);
  }
  const current = data;
  if (accountId !== undefined) {
    const account = fingerprint(current.suffix, accountId);
    const empty = current.entries.every((e) => e.status === "removed");
    if (!empty && current.account !== undefined && current.account !== account)
      throw new Error(
        "refusing: this ledger lists what was made in another Cloudflare account. Use the credentials of that account; nothing was sent or changed",
      );
    // An older ledger that still lists something may be another account's: it stays without one.
    if (empty && current.account !== account) {
      current.account = account;
      store.write(current);
    }
  }
  const find = (kind: ResourceKind, name: string) => current.entries.find((e) => e.kind === kind && e.name === name);
  const save = () => store.write(current);
  const stamp = () => now().toISOString();
  return {
    suffix: current.suffix,
    entries: () => structuredClone(current.entries),
    has: (kind, name) => {
      const entry = find(kind, name);
      return entry !== undefined && entry.status !== "removed";
    },
    planned(kind, name) {
      if (!policy.isName(name)) throw new Error(`refusing to record "${name}": it does not carry the proof's prefix ${policy.prefix}`);
      const existing = find(kind, name);
      if (existing) {
        existing.status = "creating";
        existing.at = stamp();
      } else current.entries.push({ kind, name, status: "creating", at: stamp() });
      save();
    },
    created(kind, name, id) {
      const entry = find(kind, name);
      if (!entry) throw new Error(`"${name}" was never planned in the ledger`);
      entry.status = "created";
      if (id !== undefined) entry.id = id;
      entry.at = stamp();
      save();
    },
    removed(kind, name) {
      const entry = find(kind, name);
      if (!entry) return;
      entry.status = "removed";
      entry.at = stamp();
      save();
    },
  };
}
