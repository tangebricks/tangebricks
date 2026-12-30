// Story 14.15: what the data browser and the seed of a project's preview data show, write and record.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import dataBrowserSql from "../migrations/0005_cp6_data_browser.sql?raw";
import { createStudioApiApp, resetStudioDeployTestState } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";
import { before } from "./before-statement.ts";
import { OWNER_ENV, call, ownerWorld } from "./owner-world.ts";
import type { World } from "./owner-world.ts";
import { activateTestSandbox, dropAllTables } from "./sandbox-data-store.ts";

const studioDb = OWNER_ENV.STUDIO_DB as D1Like;
const previewDb = (env as unknown as { DB: D1Like }).DB;
const WS = "ws_one";

const failing = (match: RegExp): StudioApiEnv => ({
  ...OWNER_ENV,
  STUDIO_DB: before(match, async () => {
    throw new Error("the database is not available");
  }).STUDIO_DB,
});
/** A Studio that cannot read any blueprint. */
const unreadable: StudioApiEnv = {
  ...OWNER_ENV,
  BLUEPRINT_DO: new Proxy(OWNER_ENV.BLUEPRINT_DO, {
    get(target, key) {
      if (key === "get") return () => ({ fetch: async () => new Response("overloaded", { status: 503 }) });
      const value = (target as any)[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  }),
};

const data = (w: World, rest: string) => `/api/projects/${w.project}/environments/preview/data/${rest}`;
const field = { name: "title", type: "text", required: true, maxLength: 100 };
const note = (id: string, title: string) => ({ id, workspace_id: WS, title, created_at: "2026-12-30T10:00:00Z" });
const notes = async () => (await previewDb.prepare("SELECT id, title FROM ent_notes ORDER BY id").all<{ id: string; title: string }>()).results ?? [];
const audits = async (w: World, action: string) =>
  (await studioDb.prepare("SELECT * FROM studio_audit_log WHERE project_id = ? AND action = ?").bind(w.project, action).all<Record<string, string>>())
    .results ?? [];

async function world(entities: string[] = ["notes"]): Promise<World> {
  const w = await ownerWorld();
  const ops = [
    { type: "enable_brick", brickId: "multi-workspace", config: {} },
    ...entities.map((name) => ({ type: "add_entity", entity: { name, workspaceScoped: true, fields: [field] } })),
  ];
  const res = await call(`/api/projects/${w.project}/ops`, w, { ops: ops.map((op) => ({ opId: crypto.randomUUID(), ...op })) });
  expect(res.status, res.text).toBe(200);
  await activateTestSandbox(studioDb, { project: w.project, orgId: w.orgId });
  return w;
}

beforeEach(async () => {
  await ensureStudioD1Schema(studioDb);
  await applyMigration(studioDb, dataBrowserSql);
  resetStudioDeployTestState({ createSandboxD1: () => previewDb });
  await dropAllTables(previewDb);
});

describe("columns the data browser leaves out", () => {
  it("the code of a workspace invite is not among them, nor in the rows", async () => {
    const w = await world();
    expect((await call(data(w, `tables?workspaceId=${WS}`), w)).status).toBe(200);
    await previewDb.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'One', 'u_1')").bind(WS).run();
    await previewDb.prepare("INSERT INTO mw_invites (token, workspace_id, role, created_by) VALUES ('invite-code-0001', ?, 'admin', 'u_1')").bind(WS).run();
    for (const query of ["", "&sortCol=token", "&filterCol=token&filterOp=contains&filterVal=invite"]) {
      const rows = await call(data(w, `tables/mw_invites/rows?workspaceId=${WS}${query}`), w);
      expect(rows.body.rows, rows.text).toEqual([expect.objectContaining({ workspace_id: WS, role: "admin" })]);
      expect(rows.text).not.toContain("invite-code-0001");
    }
    const tables = (await call(data(w, `tables?workspaceId=${WS}`), w)).body.tables as Array<{ tableName: string; columns: Array<{ name: string }> }>;
    expect(tables.find((t) => t.tableName === "mw_invites")?.columns.map((c) => c.name)).not.toContain("token");
  });

  it("nothing is read or written while the project's blueprint can't be read", async () => {
    const w = await world();
    const invites = structuredClone(catalog.bricks["multi-workspace"]!) as { manifest: { nodes: unknown[] } };
    invites.manifest.nodes = [{ secretFields: ["title"] }];
    const app = createStudioApiApp({ catalog: { ...catalog, bricks: { ...catalog.bricks, "multi-workspace": invites } } as never });
    const readable = await call(data(w, `tables/notes/rows?workspaceId=${WS}`), w, undefined, { app });
    expect(readable.body.columns.map((c: { name: string }) => c.name)).not.toContain("title");
    const studio = { app, env: unreadable };
    for (const res of [
      await call(data(w, `tables/notes/rows?workspaceId=${WS}`), w, undefined, studio),
      await call(data(w, "tables"), w, undefined, studio),
      await call(`/api/projects/${w.project}/sandbox/app/data`, w, undefined, studio),
      await call(`/api/projects/${w.project}/sandbox/app/data/notes`, w, undefined, studio),
      await call(data(w, "tables/notes/rows"), w, { workspaceId: WS, confirmWrite: true, row: { title: "one" } }, studio),
      await call(data(w, "seed"), w, { tables: { ent_notes: [note("n1", "one")] } }, studio),
    ]) {
      expect([res.status, res.body.error?.code], res.text).toEqual([503, "PROJECT_STATE_UNAVAILABLE"]);
      expect(res.text).not.toContain("title");
    }
    expect(await notes()).toEqual([]);
  });
});

describe("the seed of preview data", () => {
  it("adds rows, records who did, and leaves a row that is there as it is", async () => {
    const w = await world();
    const first = await call(data(w, "seed"), w, { tables: { ent_notes: [note("n1", "one")] }, rows: [{ table: "ent_notes", values: note("n2", "two") }] });
    expect(first.body, first.text).toMatchObject({ ok: true, insertedCount: 2, keptCount: 0 });
    const again = await call(data(w, "seed"), w, { tables: { ent_notes: [note("n1", "changed"), note("n3", "three")] } });
    expect(again.body, again.text).toMatchObject({ ok: true, insertedCount: 1, keptCount: 1 });
    expect(await notes()).toEqual([
      { id: "n1", title: "one" },
      { id: "n2", title: "two" },
      { id: "n3", title: "three" },
    ]);
    const rows = await audits(w, "data_browser.seed");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ actor_id: w.userId, actor_type: "human", status: "succeeded" });
    expect(JSON.stringify(rows)).toContain("ent_notes");
    expect(JSON.stringify(rows)).not.toContain("three");
  });

  it("a request with anything it can't write writes nothing", async () => {
    const w = await world();
    const good = note("n1", "one");
    const bodies: Array<[number, Record<string, unknown>]> = [
      [422, { tables: { ent_notes: [good, null] } }],
      [422, { tables: { ent_notes: [good, []] } }],
      [422, { tables: { ent_notes: [good, {}] } }],
      [422, { tables: { ent_notes: { id: "n1" } }, rows: [{ table: "ent_notes", values: good }] }],
      [422, { tables: { ent_notes: [good] }, rows: [{ table: "ent_notes" }] }],
      [422, { tables: [good] }],
      [422, { tables: { ent_notes: [good] }, rows: "all" }],
      [422, { tables: { ent_notes: [good, { ...note("n2", "two"), "no such": 1 }] } }],
      [422, { tables: { ent_notes: [good, { ...note("n2", "two"), missing: 1 }] } }],
      [422, { tables: { ent_notes: [good, { ...note("n2", "two"), title: null }] } }],
      ...[undefined, null, "", 7, { a: 1 }].flatMap((value): Array<[number, Record<string, unknown>]> => [
        [422, { tables: { ent_notes: [good, { ...note("n2", "two"), id: value }] } }],
        [422, { tables: { ent_notes: [good, { ...note("n2", "two"), workspace_id: value }] } }],
      ]),
      [422, { tables: { ent_notes: [good, { ...note("n2", "two"), TITLE: "three" }] } }],
      [422, { tables: { ent_notes: Array.from({ length: 1_001 }, (_, i) => note(`n${i}`, "one")) } }],
      [422, { tables: { ent_notes: [good, note("n2", "x".repeat(1_000_001))] } }],
    ];
    for (const [status, body] of bodies) {
      const res = await call(data(w, "seed"), w, body);
      expect(res.status, `${JSON.stringify(body)}: ${res.text}`).toBe(status);
      expect(res.body.error.code).toBe("SEED_ROWS_INVALID");
    }
    expect(await notes().catch(() => [])).toEqual([]);
    expect(await audits(w, "data_browser.seed")).toEqual([]);
  });

  it("a table with a ledger's name can't be seeded, as it can't be edited", async () => {
    const w = await world(["wallet_ledger"]);
    const res = await call(data(w, "seed"), w, { tables: { ent_wallet_ledger: [note("l1", "one")] } });
    expect([res.status, res.body.error?.code], res.text).toEqual([403, "LEDGER_IMMUTABLE_READ_ONLY"]);
  });
});

describe("a change to preview data that is made but not recorded", () => {
  it("answers with the change and says that it was not recorded", async () => {
    const w = await world();
    const row = (id: string) => ({ workspaceId: WS, confirmWrite: true, row: { id, title: id } });
    for (const [id, table] of [
      ["n1", /INSERT INTO data_browser_audit_log/],
      ["n2", /INSERT INTO studio_audit_log/],
    ] as const) {
      const res = await call(data(w, "tables/notes/rows"), w, row(id), { env: failing(table) });
      expect(res.status, res.text).toBe(201);
      expect(res.body).toMatchObject({ operation: "insert", rowId: id, notRecorded: true });
    }
    const seeded = await call(data(w, "seed"), w, { tables: { ent_notes: [note("n3", "n3")] } }, { env: failing(/INSERT INTO studio_audit_log/) });
    expect(seeded.body, seeded.text).toMatchObject({ insertedCount: 1, notRecorded: true });
    expect((await notes()).map((n) => n.id)).toEqual(["n1", "n2", "n3"]);
    const recorded = await call(data(w, "tables/notes/rows"), w, row("n4"));
    expect(recorded.body).toMatchObject({ auditId: expect.any(String) });
    expect(recorded.body).not.toHaveProperty("notRecorded");
  });
});

describe("a preview that can't be looked up", () => {
  it("is not reported as one that is not deployed", async () => {
    const w = await world();
    for (const [path, body] of [
      ["tables", undefined],
      ["seed", { tables: { ent_notes: [note("n1", "one")] } }],
    ] as const) {
      const res = await call(data(w, path), w, body, { env: failing(/SELECT sandbox_id FROM studio_sandboxes/) });
      expect([res.status, res.body.error?.code], res.text).toEqual([503, "PROJECT_STATE_UNAVAILABLE"]);
    }
    await studioDb.prepare("DELETE FROM studio_sandboxes WHERE project_id = ?").bind(w.project).run();
    expect((await call(data(w, "tables"), w)).body.error.code).toBe("PREVIEW_NOT_DEPLOYED");
  });
});
