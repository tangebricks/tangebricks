// Story 16.8: the list of everything Studio stores (src/stored-data.ts) is complete, and deleting an organization follows it.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { app as studioApp, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { STORED_OBJECTS, STORED_TABLES } from "../src/stored-data.ts";
import wranglerConfig from "../wrangler.jsonc?raw";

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
      const allowed = new RegExp(`"?${column.name}"? IN \\('([^']+)'`).exec(sql)?.[1];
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
      if ((stored.orgDelete === "kept" || stored.orgDelete === "none") && !stored.why) missing.push(`${table} says no reason`);
    }
    expect(missing).toEqual([]);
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
        await plant(table, { ...(stored.org ? { [stored.org]: orgId } : {}), ...(stored.project ? { [stored.project]: project } : {}) });
      }
    }

    const deleted = await owner.req(`/api/orgs/${org.id}`, "DELETE");
    expect(await deleted.json()).toMatchObject({ ok: true, pendingPurges: [] });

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
    expect(await rowsOf("studio_org_members", "org_id", orgId)).toHaveLength(1);
    expect((await person.req(`/api/orgs/${orgId}/projects`, "POST", { project: slug })).status).toBe(201);
    await plant("deployment_steps", { project_id: slug });
  });
});
