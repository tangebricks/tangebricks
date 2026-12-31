// Story 16.8: the list of everything Studio stores (src/stored-data.ts) is complete, and deleting an organization follows it.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { app as studioApp, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { splitStatements } from "@tangebricks/sdk";
import { STORED_OBJECTS, STORED_TABLES } from "../src/stored-data.ts";
import type { StoredTable } from "../src/stored-data.ts";
import wranglerConfig from "../wrangler.jsonc?raw";
import listForPeople from "../../../docs/what-studio-stores.md?raw";

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB;

type Column = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
const columnsOf = async (table: string) => (await db.prepare(`PRAGMA table_info("${table}")`).all<Column>()).results ?? [];
const rowsOf = async (table: string, column: string, value: string) =>
  (await db.prepare(`SELECT * FROM "${table}" WHERE "${column}" = ?`).bind(value).all<Record<string, unknown>>()).results ?? [];

/** Writes a row with `values`, filling every other required column with something its CHECK takes. */
async function plant(table: string, values: Record<string, string>): Promise<void> {
  const { sql } = (await db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(table).first<{ sql: string }>())!;
  const row: Record<string, unknown> = {};
  for (const column of await columnsOf(table)) {
    if (column.name in values) row[column.name] = values[column.name];
    else if ((column.notnull && column.dflt_value === null) || (column.pk && !/int/i.test(column.type))) {
      const allowed = new RegExp(`"?${column.name}"? IN \\(\\s*'([^']+)'`).exec(sql)?.[1];
      row[column.name] = allowed ?? (/int|real/i.test(column.type) ? 1 : `x-${crypto.randomUUID()}`);
    }
  }
  const names = Object.keys(row);
  await db
    .prepare(`INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
    .bind(...Object.values(row))
    .run();
}

async function signUp(label: string) {
  const email = `stored-${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const res = await studioApp.request(
    "/api/auth/signup",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "Password12345!", name: label }) },
    studioEnv,
  );
  expect(res.status).toBeLessThan(300);
  const { user, session, token } = (await res.json()) as { user: { id: string }; session?: { token?: string }; token?: string };
  const bearer = token ?? session?.token ?? "";
  const req = (path: string, method = "GET", body?: unknown) =>
    studioApp.request(
      path,
      {
        method,
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      studioEnv,
    );
  return { userId: user.id, req };
}

beforeAll(() => ensureStudioD1Schema(db));

describe("the list of what Studio stores", () => {
  test("has every table of the database, and no other", async () => {
    const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    const real = (results ?? []).map((row) => row.name).filter((name) => !/^(sqlite_|_cf_|d1_)/.test(name));
    expect(real.filter((name) => !(name in STORED_TABLES))).toEqual([]);
    expect(Object.keys(STORED_TABLES).filter((name) => !real.includes(name) && !STORED_TABLES[name]!.madeLater)).toEqual([]);
  });

  test("names every column that says whose row it is", async () => {
    const missing: string[] = [];
    for (const [table, stored] of Object.entries(STORED_TABLES)) {
      const names = (await columnsOf(table)).map((column) => column.name);
      if (names.length === 0) continue;
      for (const column of [stored.org, stored.project, stored.person]) if (column && !names.includes(column)) missing.push(`${table}.${column} is not there`);
      const said = stored.why !== undefined || stored.orgDelete === "purge";
      if (names.includes("org_id") && !stored.org && !said) missing.push(`${table}.org_id`);
      if (names.includes("project_id") && !stored.project && !said && table !== "projects") missing.push(`${table}.project_id`);
      // Who made or did something is a person, whatever the column is called.
      const who = names.filter((name) => /^(user_?id|person|actor(_id)?|.*_by(_user)?|.*_user_id|.*email)$/i.test(name));
      if (who.length > 0 && stored.personDelete === "none") missing.push(`${table}.${who.join(", ")} may name a person`);
      if (stored.personDelete === "now" && !stored.person && !stored.personWhy && table !== "user")
        missing.push(`${table} says not how a person's rows are found`);
      if (stored.personDelete === "kept" && !stored.personWhy) missing.push(`${table} says no reason to keep a person's rows`);
      if ((stored.orgDelete === "kept" || stored.orgDelete === "none") && !stored.why) missing.push(`${table} says no reason`);
    }
    expect(missing).toEqual([]);
  });

  test("is also in the docs, whole: docs/what-studio-stores.md names every table and Durable Object once and leaves no cell empty", () => {
    const rows = listForPeople
      .split("\n")
      .filter((line) => line.startsWith("| ") && !line.startsWith("| **") && !/^\| (What|---) \| /.test(line))
      .map((line) => line.slice(1, -1).split(" | "));
    const named = rows.flatMap(([, where]) => [...(where ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]!));
    expect(named.sort()).toEqual([...Object.keys(STORED_TABLES), ...Object.keys(STORED_OBJECTS)].sort());
    expect(rows.filter((cells) => cells.length !== 4 || cells.some((cell) => cell.trim() === ""))).toEqual([]);
  });

  test("has every Durable Object", () => {
    const classes = [...wranglerConfig.matchAll(/"class_name":\s*"(\w+)"/g)].map((match) => match[1]!);
    expect(classes.sort()).toEqual(Object.keys(STORED_OBJECTS).sort());
  });
});

describe("deleting an organization", () => {
  test("leaves no row of it but those the list keeps, and refuses rows that come later", async () => {
    const owner = await signUp("owner");
    const other = await signUp("other");
    const made = await owner.req("/api/orgs", "POST", { name: "Goes" });
    const { org } = (await made.json()) as { org: { id: string } };
    const kept = (await (await other.req("/api/orgs", "POST", { name: "Stays" })).json()) as { org: { id: string } };
    const slug = `goes-${crypto.randomUUID().slice(0, 8)}`;
    expect((await owner.req(`/api/orgs/${org.id}/projects`, "POST", { project: slug })).status).toBe(201);
    expect((await owner.req(`/api/orgs/${org.id}/members`, "POST", { email: "asked@example.test", role: "viewer" })).status).toBeLessThan(300);

    const tables = Object.entries(STORED_TABLES).filter(([name, stored]) => (stored.org || stored.project) && name !== "projects" && !stored.madeLater);
    for (const [table, stored] of tables) {
      for (const [orgId, project] of [
        [org.id, slug],
        [kept.org.id, `stays-${slug}`],
      ] as const) {
        const running: Record<string, string> | undefined = (
          { sandbox_deploys: { status: "running", started_at: "9999" }, environment_deploy_claims: { lease_until: "9999" } } as Record<
            string,
            Record<string, string>
          >
        )[table];
        // A pasted token has its text and no kind.
        const token: Record<string, string> = table === "deploy_tokens" ? { ciphertext: "sealed" } : {};
        await plant(table, { ...running, ...token, ...(stored.org ? { [stored.org]: orgId } : {}), ...(stored.project ? { [stored.project]: project } : {}) });
      }
    }

    // Found through the connected apps, not by a column of its own.
    for (const orgId of [org.id, kept.org.id]) {
      const { id } = (await rowsOf("connected_projects", "org_id", orgId))[0] as { id: string };
      await plant("connected_project_groups", { project_id: id });
    }
    const groups = async () => (await db.prepare("SELECT COUNT(*) AS n FROM connected_project_groups").first<{ n: number }>())!.n;
    expect(await groups()).toBe(2);

    // The planted deploys count as running, each kind by itself. Then nothing at all is deleted.
    for (const ended of [
      "UPDATE sandbox_deploys SET status = 'succeeded' WHERE project_id = ?",
      "UPDATE environment_deploy_claims SET lease_until = '2020-01-01' WHERE project_id = ?",
      "UPDATE deployment_steps SET created_at = '2020-01-01' WHERE project_id = ?",
    ]) {
      const refused = await owner.req(`/api/orgs/${org.id}`, "DELETE");
      expect([refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([409, "ORG_DEPLOY_RUNNING"]);
      for (const [table, stored] of tables) {
        const [column, value] = stored.org ? [stored.org, org.id] : [stored.project!, slug];
        expect(await rowsOf(table, column, value), table).not.toEqual([]);
      }
      expect(await rowsOf("studio_deletions", "id", org.id)).toEqual([]);
      await db.prepare(ended).bind(slug).run();
    }

    const deleted = await owner.req(`/api/orgs/${org.id}`, "DELETE");
    expect(await deleted.json()).toMatchObject({ ok: true, finished: true, deletedOrgId: org.id, deletedProjects: [slug], pendingPurges: [] });

    expect(await groups()).toBe(1);
    const left: string[] = [];
    for (const [table, stored] of tables) {
      if (stored.orgDelete === "kept") continue;
      if (stored.org && (await rowsOf(table, stored.org, org.id)).length > 0) left.push(table);
      if (stored.project && (await rowsOf(table, stored.project, slug)).length > 0) left.push(table);
      const [column, value] = stored.org ? [stored.org, kept.org.id] : [stored.project!, `stays-${slug}`];
      expect(await rowsOf(table, column, value), `${table} of the other organization`).not.toEqual([]);
    }
    expect(left).toEqual([]);

    // The log stays, without the address; nothing else in it can be changed.
    const log = await rowsOf("studio_audit_logs", "org_id", org.id);
    expect(log.map((row) => row.action)).toEqual(expect.arrayContaining(["org.member.invite", "org.delete"]));
    expect(JSON.stringify([log, await rowsOf("studio_audit_log", "org_id", org.id)])).not.toContain("asked@example.test");
    await expect(db.prepare("UPDATE studio_audit_logs SET actor_id = 'x' WHERE org_id = ?").bind(org.id).run()).rejects.toThrow(/AUDIT_LOG_IMMUTABLE/);

    // A request that was under way writes now.
    const taken: string[] = [];
    for (const [table, stored] of tables) {
      const late = plant(table, { ...(stored.org ? { [stored.org]: org.id } : {}), ...(stored.project ? { [stored.project]: slug } : {}) });
      if (
        await late.then(
          () => true,
          (error: unknown) => !/OWNER_DELETED/.test(String(error)),
        )
      )
        taken.push(table);
    }
    expect(taken).toEqual([]);
  });

  test("the same name and a personal organization can be made again", async () => {
    const person = await signUp("again");
    const { orgs } = (await (await person.req("/api/orgs")).json()) as { orgs: Array<{ id: string }> };
    const orgId = orgs[0]!.id;
    const slug = `again-${crypto.randomUUID().slice(0, 8)}`;
    expect((await person.req(`/api/orgs/${orgId}/projects`, "POST", { project: slug })).status).toBe(201);
    expect((await person.req(`/api/orgs/${orgId}`, "DELETE")).status).toBe(200);
    expect((await person.req("/api/auth/me")).status).toBe(200);
    const next = `${orgId}_1`; // a new one, so that nothing of the old one is found under its id
    expect(await rowsOf("studio_org_members", "user_id", person.userId)).toMatchObject([{ org_id: next, role: "owner" }]);
    expect((await person.req(`/api/orgs/${next}/projects`, "POST", { project: slug })).status).toBe(201);
    await plant("deployment_steps", { project_id: slug });
  });
});

describe("deleting a person", () => {
  test("does with each table what the list says, in an organization that goes on, and refuses rows that come later", async () => {
    const [leaver, friend] = [await signUp("leaver"), await signUp("friend")];
    const { org } = (await (await friend.req("/api/orgs", "POST", { name: "Goes on" })).json()) as { org: { id: string } };
    const tables = Object.entries(STORED_TABLES).filter(([, stored]) => stored.person && !stored.madeLater);
    expect(tables.length).toBeGreaterThan(12);
    const row = (table: string, stored: StoredTable, person: string) => {
      // One row for each organization.
      const orgId = table === "studio_beta_cohort_partners" && person === friend.userId ? "org_of_friend" : org.id;
      return { [stored.person!]: person, ...(stored.org ? { [stored.org]: orgId } : {}) };
    };
    for (const [table, stored] of tables)
      for (const { userId } of [leaver, friend])
        if (!(await rowsOf(table, stored.person!, userId)).some((one) => !stored.org || one[stored.org] === org.id))
          await plant(table, row(table, stored, userId));

    const answer = await leaver.req("/api/me/delete", "POST", { password: "Password12345!" });
    expect(await answer.json()).toMatchObject({ finished: true, leftOrganizations: [{ id: org.id }] });
    for (const [table, stored] of tables) {
      expect((await rowsOf(table, stored.person!, leaver.userId)).length > 0, table).toBe(stored.personDelete === "kept");
      expect(await rowsOf(table, stored.person!, friend.userId), `${table} of the other person`).not.toEqual([]);
      await expect(plant(table, row(table, stored, leaver.userId)), table).rejects.toThrow(/OWNER_DELETED/);
    }
    expect(await rowsOf("user", "id", leaver.userId)).toEqual([]);
  });
});

// Last: it takes the database apart.
describe("a database that an older Studio made", () => {
  test("gets the triggers, takes a row in every table, and refuses one of something deleted", async () => {
    const things = async (type: string) =>
      (
        (
          await db
            .prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")
            .bind(type)
            .all<{ name: string }>()
        ).results ?? []
      ).map((row) => row.name);
    const now = await things("trigger");
    for (const type of ["trigger", "view", "table"]) for (const name of await things(type)) await db.prepare(`DROP ${type} "${name}"`).run();
    const migrations = import.meta.glob("../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const older = Object.keys(migrations)
      .sort()
      .filter((name) => !name.includes("/0025_"));
    expect(older.length).toBeGreaterThan(20);
    for (const name of older) for (const sql of splitStatements(migrations[name]!)) await db.prepare(sql).run();
    expect(await things("trigger")).not.toContain("trg_not_deleted_projects");

    // The telemetry tables are made once in an isolate, so here they are missing: the step goes on without them.
    await ensureStudioD1Schema(db);
    const tables = await things("table");
    expect((await things("trigger")).sort()).toEqual(now.filter((name) => !name.startsWith("trg_not_deleted_") || tables.includes(name.slice(16))).sort());
    await db.prepare("INSERT INTO studio_deletions (kind, id, at) VALUES ('organization', 'gone', '2026')").run();
    for (const [table, stored] of Object.entries(STORED_TABLES)) {
      if (stored.madeLater || !stored.org || !tables.includes(table)) continue;
      await plant(table, { [stored.org]: "org_there" });
      await expect(plant(table, { [stored.org]: "gone" }), table).rejects.toThrow(/OWNER_DELETED/);
    }
    // What the trigger costs an insert: rows read are paid for. Two owners in the row, two looks in an index.
    const cost = async () => {
      const sql =
        "INSERT INTO environment_deploy_claims (deploy_id, account_id, project_id, org_id, env_name) VALUES (?1, ?1, 'project_there', 'org_there', 'preview')";
      const { meta } = await db.prepare(sql).bind(crypto.randomUUID()).run();
      return meta as { rows_read?: number; rows_written?: number };
    };
    const guarded = await cost();
    await db.prepare("DROP TRIGGER trg_not_deleted_environment_deploy_claims").run();
    const bare = await cost();
    console.log("rows of an insert with and without the trigger:", JSON.stringify([guarded, bare]));
    expect(guarded.rows_written).toBe(bare.rows_written);
    expect(guarded.rows_read! - bare.rows_read!).toBeLessThanOrEqual(2);
  });
});
