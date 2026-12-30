import { describe, expect, test } from "vitest";
import { AppliedMigrationSet, migrationKey } from "../src/migration-key.ts";
import { planMigrations } from "../src/provisioner/plan-core.ts";
import { MockCloudflareControlPlane, computeDeployPlan, computeRollbackPlan } from "../src/target.ts";
import type { DeployTarget } from "../src/target.ts";

// Story 6.3 review: the assembler numbers an app's migrations with one counter across all bricks, so a brick that adds a
// migration renumbers every later one. Every "has this run?" decision is keyed by the name without that counter.

const OLD = ["0001_auth__0001_users.sql", "0002_wallet__0001_wallets.sql", "0003_wallet__0002_add_note.sql"];
// `auth` added 0002_sessions.sql: wallet's files moved from 0002/0003 to 0003/0004
const NEW = ["0001_auth__0001_users.sql", "0002_auth__0002_sessions.sql", "0003_wallet__0001_wallets.sql", "0004_wallet__0002_add_note.sql"];
const sql = (name: string) =>
  name.includes("0001_wallets")
    ? "CREATE TABLE IF NOT EXISTS wallets (id TEXT);"
    : name.includes("add_note")
      ? "ALTER TABLE wallets ADD COLUMN note TEXT;"
      : `CREATE TABLE IF NOT EXISTS t_${migrationKey(name).replace(/\W/g, "_")} (id TEXT);`;

describe("migrationKey and AppliedMigrationSet", () => {
  test("a renumbered migration is the same migration; a new one is not", () => {
    expect(migrationKey("0004_wallet__0002_add_note.sql")).toBe("wallet__0002_add_note.sql");
    const applied = new AppliedMigrationSet(OLD);
    expect(NEW.filter((n) => !applied.has(n))).toEqual(["0002_auth__0002_sessions.sql"]);
    // the recorded names are kept as they were
    expect([...applied]).toEqual(OLD);
  });

  test("planMigrations keys too, and still catches an edited migration under its new counter (MIGRATION_EDITED)", () => {
    const hashOf = (s: string) => `h:${s}`;
    const applied = new Map(OLD.map((n) => [n, hashOf(sql(n))]));
    const plan = planMigrations(
      NEW.map((name) => ({ name, sql: sql(name) })),
      applied,
      { hashOf },
    );
    expect(plan.migrations.map((m) => m.name)).toEqual(["0002_auth__0002_sessions.sql"]);
    expect(plan.blocks).toEqual([]);
    const edited = planMigrations(
      NEW.map((name) => ({ name, sql: name.includes("add_note") ? "ALTER TABLE wallets ADD COLUMN note2 TEXT;" : sql(name) })),
      applied,
      { hashOf },
    );
    expect(edited.blocks).toEqual([expect.objectContaining({ code: "MIGRATION_EDITED", message: expect.stringContaining("0004_wallet__0002_add_note.sql") })]);
  });
});

describe("Studio's plan and the mock control plane", () => {
  const target: DeployTarget = { type: "byoc", accountId: "0".repeat(32), tokenRef: "tok_renumber01", envName: "preview" } as DeployTarget;
  const input = (names: string[]) => ({
    project: "renumber",
    buildHash: "b".repeat(64),
    codeHash: "c".repeat(64),
    graphHash: "g".repeat(64),
    bundle: { code: "export default {}", sha256: "c".repeat(64) },
    migrations: names.map((name) => ({ name, sql: sql(name), sha256: `s_${name}` })),
    queues: [],
    cronTriggers: [],
    workflows: [],
    identity: "core-auth",
  });

  test("computeDeployPlan lists only the genuinely new migration after a renumbering", () => {
    const plan = computeDeployPlan(target, input(NEW) as never, { deployedRev: 1, databaseExists: true, appliedMigrations: OLD } as never);
    expect(plan.d1.pendingMigrations).toEqual(["0002_auth__0002_sessions.sql"]);
  });

  test("a rollback to a build recorded under the old counters re-runs nothing", () => {
    const rollback = computeRollbackPlan(target, deployment(NEW) as never, deployment(OLD) as never, "renumber");
    expect(rollback.d1.pendingMigrations).toEqual([]);
    // the renumbered migrations are the same ones: only the genuinely newer one is listed since the target
    expect(rollback.rollbackSchema.migrationsSinceTarget.map((m: { name: string }) => m.name)).toEqual(["0002_auth__0002_sessions.sql"]);
  });

  test("the mock D1, like the real one, fails a migration that already ran under another counter", async () => {
    const cp = new MockCloudflareControlPlane();
    const account = "0".repeat(32);
    cp.registerToken({ token: "tok", accountId: account });
    const db = await cp.ensureDatabase(account, "tok", "renumber-db");
    for (const name of OLD) await cp.applyDatabaseMigration(account, "tok", db.uuid, { name, sql: sql(name), sha256: name });
    // the same name again is a no-op; the same migration under a new counter fails, as an ADD COLUMN run twice would
    await cp.applyDatabaseMigration(account, "tok", db.uuid, { name: OLD[2]!, sql: sql(OLD[2]!), sha256: OLD[2]! });
    await expect(cp.applyDatabaseMigration(account, "tok", db.uuid, { name: NEW[3]!, sql: sql(NEW[3]!), sha256: NEW[3]! })).rejects.toThrow(/already ran/);
    await cp.applyDatabaseMigration(account, "tok", db.uuid, { name: NEW[1]!, sql: sql(NEW[1]!), sha256: NEW[1]! });
    expect(cp.inspectDatabase(account, "renumber-db")!.appliedMigrations.map((m) => m.name)).toEqual([...OLD, NEW[1]]);
  });
});

function deployment(applied: string[]) {
  return {
    revision: 1,
    buildHash: "a".repeat(64),
    codeHash: "a".repeat(64),
    graphHash: "a".repeat(64),
    appliedMigrations: applied,
    appliedMigrationSql: Object.fromEntries(applied.map((n) => [n, sql(n)])),
    queues: [],
    cronTriggers: [],
    workflows: [],
    identity: "core-auth",
  };
}
