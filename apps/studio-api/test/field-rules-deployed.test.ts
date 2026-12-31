// Story 14.51: a changed rule of a field (a new enum value, a longer text, a wider number, another currency, not required any
// more) reaches a table that exists. The app's own router writes the rows, on a real local D1 that every migration ran on.
import { createEntityRoutes } from "@tangebricks/dynamic-entities";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import { withDatabase } from "./deploy-database.ts";
import { studioDb } from "./promotion-harness.ts";

beforeEach(async () => {
  for (const view of ["open_notes", "ids", "broken"]) await studioDb.prepare(`DROP VIEW IF EXISTS ${view}`).run();
  vi.restoreAllMocks();
  resetStudioDeployTestState();
});

type Field = { name: string; type: string; required: boolean } & Record<string, unknown>;
const field = (name: string, type: string, more: object = {}): Field => ({ name, type, required: false, ...more });
const entity = (...fields: Field[]) => ({ name: "notes", workspaceScoped: true, fields });
const title = field("title", "text");
const status = (...values: string[]) => field("status", "enum", { values });
const fee = (currencies: string[], more: object = {}) => field("fee", "money", { currencies, ...more });

/** The deployed app with these entities: its router on the database, for a member of workspace "w". */
function app(shape: object) {
  const server = new Hono<any>();
  server.use("*", async (c, next) => {
    c.set("user", { uid: "u" });
    c.set("workspace", { id: "w", role: "owner" });
    await next();
  });
  server.route("/", createEntityRoutes({ entities: [shape] }) as unknown as Hono<any>);
  return async (method: string, path: string, body?: object) => {
    const init = { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) };
    const answer = await server.request(path, init, { DB: studioDb });
    return { status: answer.status, body: (await answer.json().catch(() => null)) as any };
  };
}

type World = Awaited<ReturnType<typeof withDatabase>>;
const start = async (name: string, shape: object) => {
  const t = await withDatabase(name);
  await t.p.edit({ type: "update_entity", entity: shape });
  expect((await t.p.ship("preview")).status).toBe(200);
  return t;
};
const rows = async () => (await studioDb.prepare("SELECT * FROM ent_notes ORDER BY id").all<Record<string, unknown>>()).results ?? [];
const widened = (t: World) => t.ran.filter((n) => n.includes("widen_column"));

const WIDER: Array<[string, Field, Field, unknown, unknown]> = [
  ["a new enum value", status("open"), status("open", "done"), "open", "done"],
  ["one enum value in place of another", status("open", "old"), status("open", "done"), "old", "done"],
  ["a longer text", field("body", "text", { maxLength: 5 }), field("body", "text", { maxLength: 50 }), "short", "x".repeat(50)],
  ["a longer long text", field("body", "longtext", { maxLength: 5 }), field("body", "longtext", { maxLength: 50 }), "short", "x".repeat(50)],
  ["text that becomes long text", field("body", "text", { maxLength: 5 }), field("body", "longtext"), "short", "x".repeat(9000)],
  ["wider bounds", field("points", "number", { min: 1, max: 5 }), field("points", "number", { min: -1, max: 50 }), 5, 50],
  ["no upper bound any more", field("points", "number", { min: 1, max: 5 }), field("points", "number", { min: 1 }), 5, 5_000_000_000],
  ["a yes/no that becomes a number", field("points", "boolean"), field("points", "number"), true, 7],
  ["a choice that becomes text", status("open"), field("status", "text"), "open", "anything"],
  ["a date that becomes text", field("day", "date"), field("day", "text"), "2026-12-31", "tomorrow"],
  ["a relation that becomes text", field("parent", "relation", { relation: "notes" }), field("parent", "text"), null, "none"],
  ["another currency", fee(["INR"]), fee(["INR", "USD"]), { amount: 5, currency: "INR" }, { amount: 7, currency: "USD" }],
  ["not required any more", field("code", "text", { required: true }), field("code", "text"), "c", null],
  ["money not required any more", fee(["INR"], { required: true }), fee(["INR"]), { amount: 5, currency: "INR" }, null],
];

describe("a wider rule of a field", () => {
  it.each(WIDER)("%s: the app can save it, and every row is still there", async (_what, before, after, old, wanted) => {
    const t = await start("wider", entity(title, before));
    const first = await app(entity(title, before))("POST", "/notes", { title: "kept", [before.name]: old });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const [was] = await rows();

    await t.deploy(entity(title, after));
    const call = app(entity(title, after));
    const second = await call("POST", "/notes", { title: "new", [after.name]: wanted });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect((await rows()).find((r) => r.id === was!.id)).toEqual(was);
    expect((await call("PATCH", `/notes/${was!.id}`, { title: "changed" })).status).toBe(200);
    expect(widened(t)).toHaveLength(1);
    // Nothing is left to do, and nothing is asked again.
    expect((await t.p.plan("preview")).body.d1.pendingMigrations).toEqual([]);
  });

  it("is deployed the first time although the database has the app's own view, which is not on Studio's record", async () => {
    const t = await start("wider-own-view", entity(title, status("a")));
    const read = vi.mocked(t.fake.getDatabase).getMockImplementation()!;
    const view = "CREATE VIEW px_steps AS SELECT * FROM px_step_events";
    vi.mocked(t.fake.getDatabase).mockImplementation(async (...args) => {
      const db = await read(...args);
      return db && { ...db, tableSql: { ...db.tableSql, "view px_steps": view } };
    });
    await t.p.edit({ type: "update_entity", entity: entity(title, status("a", "b")) });
    const answer = await t.p.ship("preview");
    expect(answer.status, JSON.stringify(answer.body?.error)).toBe(200);
    expect(widened(t)).toHaveLength(1);
  });

  it("is planned as a copy: nothing to confirm, said in the plan, and named apart each time", async () => {
    const t = await start("wider-plan", entity(title, status("a")));
    await t.p.edit({ type: "update_entity", entity: entity(title, status("a", "b")) });
    const { d1 } = (await t.p.plan("preview")).body;
    expect(d1.pendingMigrations).toEqual(["9003_widen_column__notes_status.sql"]);
    expect(d1.destructiveWarnings).toEqual([]);
    expect(d1.pendingMigrationSql["9003_widen_column__notes_status.sql"]).toMatch(/^-- .*copied.*nothing is deleted/i);
    const sent = await t.p.send("preview", "deploy", {});
    expect(sent.status, JSON.stringify(sent.body?.error)).toBe(200);
    expect(await t.deploy(entity(title, status("a", "b", "c")))).toEqual(["9003_widen_column__notes_status.2.sql"]);
  });

  it("keeps many rows, the indexes, the triggers, the views and the default, and a trigger doesn't run for the copy", async () => {
    const t = await start("wider-objects", entity(title, status("a"), fee(["INR"])));
    await studioDb.prepare("DROP TABLE IF EXISTS log").run();
    const sql = `CREATE UNIQUE INDEX one_title ON ent_notes(title, status); CREATE INDEX by_fee ON ent_notes(fee) WHERE status = 'a';
      CREATE TABLE log (what TEXT);
      CREATE TRIGGER on_change AFTER UPDATE ON ent_notes BEGIN INSERT INTO log VALUES ('it''s; ' || new.status); END;
      CREATE VIEW open_notes AS SELECT id, status FROM ent_notes WHERE status = 'a';`;
    const answer = await t.p.ship("preview", { migrations: [{ name: "9950_mine.sql", sql }] });
    expect(answer.status, JSON.stringify(answer.body?.error)).toBe(200);
    // The harness runs only entity migrations and those from 9xxx, so the custom one is there.
    await studioDb
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
         INSERT INTO ent_notes (id, workspace_id, title, status, fee, fee__currency) SELECT 'r' || i, 'w', 't' || i, 'a', i, 'INR' FROM n`,
      )
      .run();
    const objects = async () =>
      (await studioDb.prepare("SELECT type, name, sql FROM sqlite_master WHERE type <> 'table' AND sql LIKE '%ent_notes%' ORDER BY name").all()).results;
    const [before, had] = [await rows(), await objects()];
    expect(had).toHaveLength(5);

    await t.deploy(entity(title, status("a", "b"), fee(["INR", "USD"])));
    expect(widened(t)).toHaveLength(2);
    expect(await rows()).toEqual(before);
    expect(await objects()).toEqual(had);
    expect(await studioDb.prepare("SELECT count(*) AS n FROM log").first()).toEqual({ n: 0 });
    expect(
      (await app(entity(title, status("a", "b"), fee(["INR", "USD"])))("POST", "/notes", { status: "b", fee: { amount: 1, currency: "USD" } })).status,
    ).toBe(201);
  });

  const OBJECTS = [
    "CREATE UNIQUE INDEX one_title ON ent_notes(title, status)",
    "CREATE VIEW open_notes AS SELECT id, status FROM ent_notes",
    "CREATE VIEW ids AS SELECT status AS s FROM open_notes",
    "CREATE VIEW broken AS SELECT x FROM not_there",
    // By name it comes after its view, and it has the name of the table.
    "CREATE TRIGGER ent_notes INSTEAD OF INSERT ON open_notes BEGIN INSERT INTO log VALUES (new.status); END",
    "CREATE TRIGGER touch AFTER UPDATE ON ent_notes BEGIN UPDATE ent_notes SET updated_at = 'touched' WHERE id = new.id; END",
  ];
  const made = async () => {
    const sql =
      "SELECT type, name, sql FROM sqlite_master WHERE type <> 'table' AND name IN ('one_title', 'open_notes', 'ids', 'broken', 'ent_notes', 'touch') ORDER BY type, name";
    return (await studioDb.prepare(sql).all<{ sql: string }>()).results ?? [];
  };
  const withObjects = async (name: string, first: object) => {
    const t = await start(name, first);
    await studioDb.prepare("CREATE TABLE IF NOT EXISTS log (what TEXT)").run();
    await t.insert({ id: "1", title: "x", status: "a" });
    for (const sql of OBJECTS) await studioDb.prepare(sql).run();
    return t;
  };
  /** A first try may be refused because the database is not as recorded; the next one goes. */
  const shipAgain = async (t: World) => {
    const first = await t.p.ship("preview");
    if (first.status === 200) return;
    expect(first.body.error.code, JSON.stringify(first.body.error)).toBe("DATABASE_NOT_AS_RECORDED");
    const second = await t.p.ship("preview");
    expect(second.status, JSON.stringify(second.body?.error)).toBe(200);
  };

  it("works with views on views, their own triggers and a broken view, and all come back", async () => {
    const t = await withObjects("wider-views", entity(title, status("a")));
    const [before, had] = [await rows(), await made()];
    expect(had).toHaveLength(OBJECTS.length);
    await t.p.edit({ type: "update_entity", entity: entity(title, status("a", "b")) });
    await shipAgain(t);
    expect(widened(t)).toHaveLength(1);
    expect(await rows()).toEqual(before);
    expect(await made()).toEqual(had);
    await t.insert({ title: "y", status: "b" });
  });

  it("stopped between any two statements, what it had set aside comes back as well", async () => {
    const { splitStatements } = await import("@tangebricks/sdk");
    for (let after = 1; ; after++) {
      for (const view of ["open_notes", "ids", "broken"]) await studioDb.prepare(`DROP VIEW IF EXISTS ${view}`).run();
      const t = await withObjects(`half-${after}`, entity(title, status("a")));
      const [before, had] = [await rows(), await made()];
      await t.p.edit({ type: "update_entity", entity: entity(title, status("a", "b")) });
      expect((await t.p.ship("preview")).body.error?.code).toBe("DATABASE_NOT_AS_RECORDED");
      const { d1 } = (await t.p.plan("preview")).body;
      const [name] = d1.pendingMigrations;
      const statements = splitStatements(d1.pendingMigrationSql[name]);
      for (const s of statements.slice(0, after)) await studioDb.prepare(s).run();
      await t.changeRecord((state) => (state.fieldChangesTried = { [name]: d1.pendingMigrationSql[name] }));
      for (const db of (t.fake as any).databases.values()) delete db.tableSql;
      await shipAgain(t);
      expect(await rows(), `after ${after}`).toEqual(before);
      expect(await made(), `after ${after}`).toEqual(had);
      await t.insert({ title: "y", status: "b" });
      vi.restoreAllMocks();
      resetStudioDeployTestState();
      if (after === statements.length) break;
    }
  }, 120_000);

  it("a trigger that counts on the order of the columns: the column stays, and the plan says so", async () => {
    const t = await start("wider-order", entity(title, status("a")));
    await studioDb.prepare("CREATE TABLE IF NOT EXISTS old_notes AS SELECT * FROM ent_notes").run();
    await studioDb.prepare("CREATE TRIGGER keep BEFORE DELETE ON ent_notes BEGIN INSERT INTO old_notes SELECT * FROM ent_notes WHERE id = old.id; END").run();
    await t.p.edit({ type: "update_entity", entity: entity(title, status("a", "b")) });
    await shipAgain(t);
    expect(widened(t)).toEqual([]);
    expect((await t.p.plan("preview")).body.d1.notes).toEqual([expect.stringContaining("may still refuse new values")]);
  });

  it("a field that is removed after its change stopped half-way takes all its values along, once confirmed", async () => {
    const t = await start("wider-removed", entity(title, status("a")));
    await t.insert({ title: "x", status: "a" });
    for (const s of [`ADD COLUMN "_new_status" TEXT`, `DROP COLUMN "status"`]) await studioDb.prepare(`ALTER TABLE ent_notes ${s}`).run();
    for (const db of (t.fake as any).databases.values()) delete db.tableSql;
    await t.p.edit({ type: "update_entity", entity: entity(title) });
    await shipAgain(t);
    expect(await t.columns()).toEqual(["title"]);
  });

  it("a custom migration can't have the name of Studio's own", async () => {
    const t = await start("wider-name", entity(title));
    const answer = await t.p.ship("preview", { migrations: [{ name: "9950_widen_column__notes_title.sql", sql: "SELECT 1;" }] });
    expect(answer.body.error.code).toBe("CUSTOM_MIGRATION_NAME_USED");
  });

  it("keeps a column's default", async () => {
    const t = await start("wider-default", entity(title));
    const sql = `ALTER TABLE ent_notes ADD COLUMN "level" TEXT DEFAULT 'a''b' CHECK ("level" IN ('low'));`;
    // Its default isn't one of its values: SQLite only looks when a row is written.
    const migrations = [{ name: "9950_level.sql", sql: sql.replace("a''b", "low") }];
    expect((await t.p.ship("preview", { migrations })).status).toBe(200);
    await t.deploy(entity(title, field("level", "enum", { values: ["low", "high"] })));
    expect(widened(t)).toHaveLength(1);
    await t.insert({ title: "x" });
    expect((await rows())[0]!.level).toBe("low");
  });

  it("a column that something else in the table reads is left as it is, and the plan says so", async () => {
    const t = await start("wider-stuck", entity(title, status("a")));
    const sql = `ALTER TABLE ent_notes ADD COLUMN extra TEXT CHECK (extra IS NULL OR status IS NOT NULL);`;
    expect((await t.p.ship("preview", { migrations: [{ name: "9950_extra.sql", sql }] })).status).toBe(200);
    await t.p.edit({ type: "update_entity", entity: entity(title, status("a", "b")) });
    const { d1 } = (await t.p.plan("preview")).body;
    expect(d1.pendingMigrations).toEqual([]);
    expect(d1.notes).toEqual([expect.stringMatching(/database may still refuse new values of "status" of "notes"/)]);
    expect((await t.p.ship("preview")).status).toBe(200);
  });

  it("a deploy that stopped after the copy: a retry loses nothing", async () => {
    const t = await start("wider-retry", entity(title, status("a")));
    await t.insert({ title: "x", status: "a" });
    await t.p.edit({ type: "update_entity", entity: entity(title, status("a", "b")) });
    vi.spyOn(t.fake, "putScript").mockRejectedValueOnce(new Error("upload failed"));
    expect((await t.p.ship("preview")).status).toBeGreaterThanOrEqual(500);
    await t.p.edit({ type: "update_entity", entity: entity(title, status("a", "b", "c")) });
    const again = async () => {
      const first = await t.p.ship("preview");
      return first.status === 409 ? t.p.ship("preview") : first;
    };
    expect((await again()).status).toBe(200);
    await t.insert({ title: "y", status: "c" });
    expect((await rows()).map((r) => r.status).sort()).toEqual(["a", "c"]);
  });

  // D1 runs a migration as one batch. Should one ever stop between two statements, the values are in one of the two columns.
  it.each([1, 2, 3, 4, 5, 6, 7])("a migration that stopped after statement %i is finished by the next deploy", async (after) => {
    const { splitStatements } = await import("@tangebricks/sdk");
    const old = entity(title, fee(["INR"]));
    const wide = entity(title, fee(["INR", "USD"]));
    const t = await start("wider-half", old);
    await t.insert({ id: "1", title: "x", fee: 5, fee__currency: "INR" });
    await t.insert({ id: "2", title: "none" });
    const before = await rows();
    await t.p.edit({ type: "update_entity", entity: wide });
    const { d1 } = (await t.p.plan("preview")).body;
    const statements = splitStatements(d1.pendingMigrationSql[d1.pendingMigrations[0]]);
    expect(statements).toHaveLength(7);
    for (const s of statements.slice(0, after)) await studioDb.prepare(s).run();
    // The fake checks SQL against its own copy of the tables, which didn't see these.
    for (const db of (t.fake as any).databases.values()) delete db.tableSql;
    const first = await t.p.ship("preview");
    if (first.status !== 200) {
      expect(first.body.error.code).toBe("DATABASE_NOT_AS_RECORDED");
      const second = await t.p.ship("preview");
      expect(second.status, JSON.stringify(second.body?.error)).toBe(200);
    }
    expect(await rows()).toEqual(before);
    expect((await app(wide)("POST", "/notes", { fee: { amount: 1, currency: "USD" } })).status).toBe(201);
    expect((await t.columns()).filter((n) => n.startsWith("_"))).toEqual([]);
  });

  it("older code runs on it after a rollback, and a later deploy has nothing to do", async () => {
    const old = entity(title, field("code", "text", { required: true }), status("a", "old"), fee(["INR"]));
    const wide = entity(title, field("code", "text"), status("a", "b"), fee(["USD"]));
    const t = await start("wider-back", old);
    const first = await t.p.recorded("preview");
    expect(first.rev).not.toBeNull();
    const deployId = (await t.p.ship("preview")).body.deployId;
    await t.deploy(wide);
    const back = await t.p.send("preview", "rollback", { targetDeploymentId: deployId });
    expect(back.status, JSON.stringify(back.body.error)).toBe(200);
    expect((await app(old)("POST", "/notes", { code: "c", status: "old", fee: { amount: 1, currency: "INR" } })).status).toBe(201);
    expect(await t.deploy(wide)).toEqual([]);
    expect((await app(wide)("POST", "/notes", { status: "b", fee: { amount: 1, currency: "USD" } })).status).toBe(201);
  });
});

const NARROWER: Array<[string, Field, Field, unknown, unknown]> = [
  ["a value taken out", status("a", "old"), status("a"), "old", "a"],
  ["a shorter text", field("body", "text", { maxLength: 50 }), field("body", "text", { maxLength: 5 }), "x".repeat(50), "short"],
  ["narrower bounds", field("points", "number"), field("points", "number", { min: 1, max: 5 }), 90, 5],
  ["a currency taken out", fee(["INR", "USD"]), fee(["INR"]), { amount: 5, currency: "USD" }, { amount: 5, currency: "INR" }],
  ["required from now on", field("code", "text"), field("code", "text", { required: true }), null, "c"],
];

describe("a stricter rule of a field", () => {
  it.each(NARROWER)("%s: new values follow it, and a row with an old value stays usable", async (_what, before, after, old, good) => {
    const t = await start("stricter", entity(title, before));
    await app(entity(title, before))("POST", "/notes", { title: "kept", [before.name]: old });
    const [was] = await rows();
    await t.p.edit({ type: "update_entity", entity: entity(title, after) });
    const { d1 } = (await t.p.plan("preview")).body;
    expect(d1.pendingMigrations).toEqual([]);
    expect(d1.notes).toEqual([expect.stringMatching(new RegExp(`"${after.name}" of "notes".*rows.*not changed`))]);
    expect((await t.p.ship("preview")).status).toBe(200);

    const call = app(entity(title, after));
    expect((await call("GET", `/notes/${was!.id}`)).body.item[after.name]).toEqual(old);
    expect((await call("GET", "/notes")).status).toBe(200);
    expect((await call("PATCH", `/notes/${was!.id}`, { title: "changed" })).status).toBe(200);
    expect((await call("POST", "/notes", { title: "bad", [after.name]: old })).status).toBeGreaterThanOrEqual(400);
    expect((await call("POST", "/notes", { title: "good", [after.name]: good })).status).toBe(201);
    // Said once: with the plan that brings it.
    expect((await t.p.plan("preview")).body.d1.notes ?? []).toEqual([]);
  });
});
