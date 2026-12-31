// The fake control plane with a real database behind it (story 14.44): every migration a deploy applies to Preview's
// entity tables also runs on a local D1, and the account's tables are read back from it, as Cloudflare would give them.
import { splitStatements } from "@tangebricks/sdk";
import { expect, vi } from "vitest";
import { getStudioFakeControlPlane } from "../src/index.ts";
import { startProject, studioDb, TEST_ENV } from "./promotion-harness.ts";

const SYSTEM = ["id", "workspace_id", "created_at", "updated_at"];
const own = (name: string) => /^9|entity__/.test(name);

export async function withDatabase(name: string) {
  const p = await startProject(name);
  const tables = async () =>
    (await studioDb.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name GLOB 'ent_*'").all<{ name: string; sql: string }>()).results ??
    [];
  for (const table of await tables()) await studioDb.prepare(`DROP TABLE "${table.name}"`).run();
  const accountId = (await p.plan("preview")).body.target.accountId as string;
  const fake = getStudioFakeControlPlane(accountId, TEST_ENV);
  const ran: string[] = [];
  const apply = fake.applyDatabaseMigration.bind(fake);
  vi.spyOn(fake, "applyDatabaseMigration").mockImplementation(async (account, token, databaseId, migration) => {
    if (own(migration.name)) {
      await studioDb.batch(splitStatements(migration.sql).map((s) => studioDb.prepare(s)));
    }
    // The fake checks the SQL as well: it has to agree with the database.
    await apply(account, token, databaseId, migration);
    if (own(migration.name)) ran.push(migration.name);
  });
  // Every index, trigger and view, without those of the Studio that shares this database.
  const objects = async () =>
    (
      await studioDb
        .prepare("SELECT type || ' ' || name AS name, sql FROM sqlite_master WHERE type <> 'table' AND sql IS NOT NULL")
        .all<{ name: string; sql: string }>()
    ).results ?? [];
  const studios = new Set((await objects()).map((o) => o.name));
  const read = fake.getDatabase.bind(fake);
  vi.spyOn(fake, "getDatabase").mockImplementation(async (...args) => {
    const db = await read(...args);
    // As the real client.
    const results = (await objects()).filter((o) => !studios.has(o.name));
    return db && { ...db, tableSql: Object.fromEntries([...results, ...(await tables())].map((t) => [t.name, t.sql])) };
  });
  return {
    p,
    fake,
    ran,
    /** The columns of an entity's own table, without the four every entity has. */
    columns: async (entity = "notes") =>
      ((await studioDb.prepare(`SELECT name FROM pragma_table_info('ent_${entity}')`).all<{ name: string }>()).results ?? [])
        .map((r) => r.name)
        .filter((n) => !SYSTEM.includes(n)),
    insert: (values: Record<string, unknown>, entity = "notes") => {
      const row: Record<string, unknown> = { id: crypto.randomUUID(), workspace_id: "w", ...values };
      const names = Object.keys(row);
      return studioDb
        .prepare(`INSERT INTO "ent_${entity}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
        .bind(...Object.values(row))
        .run();
    },
    /** Saves the entity and deploys Preview, confirming what the answer asks for. Answers what ran on the database. */
    deploy: async (entity: object) => {
      await p.edit({ type: "update_entity", entity });
      const from = ran.length;
      const answer = await p.ship("preview");
      expect(answer.status, JSON.stringify(answer.body?.error)).toBe(200);
      return ran.slice(from);
    },
    changeRecord: async (change: (state: any) => void) => {
      const { state } = await p.recorded("preview");
      change(state);
      await studioDb
        .prepare("UPDATE project_environments SET deployed_state_json = ? WHERE project_id = ? AND env_name = 'preview'")
        .bind(JSON.stringify(state), p.project)
        .run();
    },
  };
}
