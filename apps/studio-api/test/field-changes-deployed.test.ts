// Story 14.44: a changed field or entity reaches an app that is already deployed. Each planned migration runs on a real
// local D1 that the app's own create migration made, so a wrong table name or a column added twice fails as in an account.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import { withDatabase } from "./deploy-database.ts";
import { notes, studioDb } from "./promotion-harness.ts";

beforeEach(() => {
  vi.restoreAllMocks();
  resetStudioDeployTestState();
});

const text = (name: string) => ({ name, type: "text", required: false });
const entity = (...fields: object[]) => ({ name: "notes", workspaceScoped: true, fields });
const money = entity({ name: "fee", type: "money", required: false, currencies: ["INR"] });

describe("a field of a deployed app", () => {
  it("is added, dropped and added again, each time under a name of its own", async () => {
    const { p, ran, columns, deploy } = await withDatabase("comes-back");
    expect((await p.ship("preview")).status).toBe(200);
    expect(await columns()).toEqual(["title"]);
    for (const fields of [["title", "body"], ["title"], ["title", "body"], ["title"], ["title", "body"]]) {
      await deploy(notes(...fields));
      expect(await columns()).toEqual(fields);
    }
    expect(ran.slice(1)).toEqual([
      "9004_add_column__notes_body.sql",
      "9002_drop_column__notes_body.sql",
      "9004_add_column__notes_body.2.sql",
      "9002_drop_column__notes_body.2.sql",
      "9004_add_column__notes_body.3.sql",
    ]);
    expect((await p.plan("preview")).body.d1.pendingMigrations).toEqual([]);
  });

  it("can have a name that is a word of SQL, and be required while there are rows", async () => {
    const { p, columns, deploy, insert } = await withDatabase("keywords");
    await p.ship("preview");
    await insert({ title: "kept" });
    const words = ["order", "group", "from"];
    await deploy(entity(text("title"), ...words.map((name) => ({ name, type: "text", required: true }))));
    expect(await columns()).toEqual(["title", ...words]);
    expect(await studioDb.prepare("SELECT title FROM ent_notes").first()).toEqual({ title: "kept" });
    await deploy(entity(text("title")));
    expect(await columns()).toEqual(["title"]);
  });

  it("a second drop asks again: the first one's confirmation doesn't cover it", async () => {
    const { p, columns, deploy } = await withDatabase("drop-again");
    await p.ship("preview");
    for (const fields of [["title", "body"], ["title"], ["title", "body"]]) await deploy(notes(...fields));
    await p.edit({ type: "update_entity", entity: notes("title") });
    const refused = await p.send("preview", "deploy", { confirmDestructive: true, confirmedMigrationNames: ["9002_drop_column__notes_body.sql"] });
    expect(refused.status).toBe(422);
    expect(refused.body.error.requiredMigrationNames).toEqual(["9002_drop_column__notes_body.2.sql"]);
    expect(await columns()).toEqual(["title", "body"]);
  });

  it("that is money goes and comes back with both its columns, with rows there", async () => {
    const { p, columns, deploy, insert } = await withDatabase("money");
    await p.ship("preview");
    await insert({ title: "a" });
    await deploy(money);
    expect(await columns()).toEqual(["fee", "fee__currency"]);
    await insert({ fee: 100, fee__currency: "INR" });
    await deploy(notes("title"));
    await deploy(money);
    expect(await columns()).toEqual(["fee", "fee__currency"]);
  });

  it("can't change between text, number and money: refused with what to do, and nothing changes", async () => {
    const { p, ran, columns, deploy } = await withDatabase("types");
    await p.ship("preview");
    for (const type of ["number", "boolean"]) {
      await p.edit({ type: "update_entity", entity: entity({ name: "title", type, required: false }) });
      const refused = await p.ship("preview");
      expect(refused.status).toBe(422);
      expect(refused.body.error).toMatchObject({ code: "FIELD_TYPE_CHANGE_UNSUPPORTED", remediation: expect.stringContaining("another name") });
    }
    expect(ran).toHaveLength(1);
    // What the answer says to do works.
    expect(await deploy(entity(text("title"), { name: "title_no", type: "number", required: false }))).toEqual(["9004_add_column__notes_title_no.sql"]);
    await deploy(entity(text("title"), money.fields[0]!));
    await p.edit({ type: "update_entity", entity: entity(text("title"), { name: "fee", type: "number", required: false }) });
    expect((await p.ship("preview")).body.error.code).toBe("FIELD_TYPE_CHANGE_UNSUPPORTED");
    expect(await columns()).toEqual(["title", "fee", "fee__currency"]);
  });
});

describe("an entity of a deployed app", () => {
  it("that is removed and declared again gets its table again", async () => {
    const { p, ran, columns } = await withDatabase("table");
    await p.ship("preview");
    for (const [fields, n] of [
      [["title", "body"], ""],
      [["title"], ".2"],
    ] as const) {
      const from = ran.length;
      await p.edit({ type: "remove_entity", name: "notes" });
      expect((await p.ship("preview")).status).toBe(200);
      expect(await columns()).toEqual([]);
      await p.edit({ type: "add_entity", entity: notes(...fields) });
      expect((await p.ship("preview")).status).toBe(200);
      expect(await columns()).toEqual(fields);
      expect(ran.slice(from)).toEqual([`9001_drop_table__notes${n}.sql`, `9005_create_table__notes${n}.sql`]);
    }
  });
});

describe("a database that is not as Studio had it on record", () => {
  /** The first try is refused and nothing runs; the next plan is made from the database. */
  const planAgain = async (t: Awaited<ReturnType<typeof withDatabase>>) => {
    const before = t.ran.length;
    const refused = await t.p.ship("preview");
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "DATABASE_NOT_AS_RECORDED", message: expect.stringContaining("plan again") });
    expect(t.ran).toHaveLength(before);
    const again = await t.p.ship("preview");
    expect(again.status, JSON.stringify(again.body?.error)).toBe(200);
    return t.ran.slice(before);
  };

  it("after a code rollback the column is still there and isn't added twice", async () => {
    const { p, columns, deploy } = await withDatabase("rolled-back");
    const first = await p.ship("preview");
    await deploy(notes("title", "body"));
    expect((await p.send("preview", "rollback", { targetDeploymentId: first.body.deployId })).status).toBe(200);
    expect(await deploy(notes("title", "body", "more"))).toEqual(["9004_add_column__notes_more.sql"]);
    expect(await columns()).toEqual(["title", "body", "more"]);
  });

  it("a field left by a rollback can't come back as another type", async () => {
    const { p, ran, deploy } = await withDatabase("rolled-back-type");
    const first = await p.ship("preview");
    await deploy(notes("title", "body"));
    expect((await p.send("preview", "rollback", { targetDeploymentId: first.body.deployId })).status).toBe(200);
    const count = ran.length;
    await p.edit({ type: "update_entity", entity: entity(text("title"), { name: "body", type: "number", required: false }) });
    expect((await p.ship("preview")).body.error).toMatchObject({
      code: "FIELD_TYPE_CHANGE_UNSUPPORTED",
      message: expect.stringContaining("is text in the database"),
    });
    expect(ran).toHaveLength(count);
  });

  it("a wrong type on record doesn't block a field that the table has as the app wants it", async () => {
    const t = await withDatabase("wrong-type");
    await t.p.ship("preview");
    await t.changeRecord((state) => (state.entities[0].fields[0].type = "number"));
    expect(await t.deploy(notes("title", "body"))).toEqual(["9004_add_column__notes_body.sql"]);
    // Money on record, but the table has only an amount: said in the plan, instead of failing in the database each time.
    await t.deploy(entity(text("title"), { name: "fee", type: "number", required: false }));
    await t.insert({ title: "a", fee: 5 });
    await t.changeRecord((state) => (state.entities[0].fields[1].type = "money"));
    await t.p.edit({ type: "update_entity", entity: entity(text("title"), money.fields[0]!) });
    expect((await t.p.ship("preview")).body.error.code).toBe("FIELD_TYPE_CHANGE_UNSUPPORTED");
  });

  it("a custom migration that loses a column is still found out after the record was read from the database", async () => {
    const t = await withDatabase("lint-after-read");
    vi.spyOn(t.fake, "putScript").mockRejectedValueOnce(new Error("upload failed"));
    expect((await t.p.ship("preview")).status).toBeGreaterThanOrEqual(500);
    await t.p.edit({ type: "update_entity", entity: notes("title", "body") });
    // Nothing is on record yet: the plan has a new table, the database has the old one.
    expect(await planAgain(t)).toEqual(["9004_add_column__notes_body.sql"]);
    const sql = "CREATE TABLE n2 (id TEXT, title TEXT); DROP TABLE ent_notes; ALTER TABLE n2 RENAME TO ent_notes;";
    const { d1 } = (await t.p.plan("preview", { migrations: [{ name: "9950_rebuild.sql", sql }] })).body;
    expect(d1.destructiveWarnings.map((w: { affectedColumn?: string }) => w.affectedColumn)).toContain("body");
  });

  it("a field that an older Studio recorded but never added is added", async () => {
    const t = await withDatabase("never-added");
    await t.p.ship("preview");
    await t.p.edit({ type: "update_entity", entity: notes("title", "body") });
    // An older promotion recorded the draft's fields; or its migration, which named the entity and not its table, was taken as applied.
    await t.changeRecord((state) => {
      state.entities[0].fields.push({ name: "body", type: "text" });
      state.appliedMigrations.push("9004_add_column__notes_body.sql");
      state.appliedMigrationSql["9004_add_column__notes_body.sql"] = "ALTER TABLE notes ADD COLUMN body TEXT;";
    });
    // The account's own list doesn't have it, so the name is still free there.
    expect(await planAgain(t)).toEqual(["9004_add_column__notes_body.sql"]);
    expect(await t.columns()).toEqual(["title", "body"]);
    expect(await t.deploy(notes("title", "body", "more"))).toEqual(["9004_add_column__notes_more.sql"]);
  });

  it("a deploy that ran but was not recorded: nothing runs twice, and a field it dropped can come back", async () => {
    const t = await withDatabase("half-way");
    await t.p.ship("preview");
    await t.deploy(notes("title", "body"));
    const failOnce = () => vi.spyOn(t.fake, "putScript").mockRejectedValueOnce(new Error("upload failed"));
    await t.p.edit({ type: "update_entity", entity: notes("title") });
    failOnce();
    expect((await t.p.ship("preview")).status).toBeGreaterThanOrEqual(500);
    expect(await t.columns()).toEqual(["title"]);
    // The person changes their mind before the retry.
    await t.p.edit({ type: "update_entity", entity: notes("title", "body") });
    expect(await planAgain(t)).toEqual(["9004_add_column__notes_body.2.sql"]);

    await t.p.edit({ type: "update_entity", entity: notes("title", "body", "more") });
    failOnce();
    expect((await t.p.ship("preview")).status).toBeGreaterThanOrEqual(500);
    // A plain retry goes through at once.
    const count = t.ran.length;
    expect((await t.p.ship("preview")).status).toBe(200);
    expect(t.ran).toHaveLength(count);
    expect(await t.columns()).toEqual(["title", "body", "more"]);
  });

  it("another account with an empty database gets whole tables, not changes to tables it doesn't have", async () => {
    const t = await withDatabase("other-account");
    await t.p.ship("preview");
    await t.deploy(notes("title", "body"));
    await studioDb.prepare("DROP TABLE ent_notes").run();
    vi.spyOn(t.fake, "getDatabase").mockResolvedValueOnce(null);
    await t.p.edit({ type: "update_entity", entity: notes("title", "more") });
    const refused = await t.p.ship("preview");
    expect(refused.body.error.code).toBe("DATABASE_NOT_AS_RECORDED");
    const plan = (await t.p.plan("preview")).body.d1;
    expect(plan.destructiveWarnings).toEqual([]);
    expect(plan.pendingMigrations.filter((n: string) => /^9|entity__/.test(n))).toEqual([expect.stringContaining("entity__notes.sql")]);
  });

  it("a required column that no field fills any more is dropped, once confirmed, so that new rows can be saved", async () => {
    const t = await withDatabase("left-over");
    await t.p.edit({ type: "update_entity", entity: entity(text("title"), { name: "code", type: "text", required: true }) });
    await t.p.ship("preview");
    await t.changeRecord((state) => (state.entities[0].fields = [text("title")]));
    await t.p.edit({ type: "update_entity", entity: notes("title") });
    await expect(t.insert({ title: "a" })).rejects.toThrow(/NOT NULL/);
    const refused = await t.p.send("preview", "deploy", {});
    expect(refused.body.error.requiredMigrationNames).toEqual(["9002_drop_column__notes_code.sql"]);
    expect((await t.p.ship("preview")).status).toBe(200);
    await t.insert({ title: "a" });
  });
});

describe("custom migrations", () => {
  const add = (table: string) => `CREATE TABLE ${table} (id TEXT);`;
  it("without a name each SQL runs once; a name used for other SQL is refused", async () => {
    const { p } = await withDatabase("custom");
    for (const table of ["one", "two", "three", "four", "five", "six", "seven"]) await studioDb.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    const send = async (...migrations: object[]) => (await p.ship("preview", { migrations })).body;
    const customs = async () => (await p.recorded("preview")).state.appliedMigrations.filter((n: string) => n.startsWith("99"));
    await send({ sql: add("one") });
    expect(await customs()).toEqual(["9900_custom_migration.sql"]);
    await send({ sql: add("one") });
    expect(await customs()).toHaveLength(1);
    await send({ sql: add("two") }, { sql: add("three") });
    expect(new Set(await customs()).size).toBe(3);
    await send({ sql: add("two") });
    expect(await customs()).toHaveLength(3);

    await send({ name: "9910_mine.sql", sql: add("four") });
    for (const name of ["9910_mine.sql", "9911_mine.sql"]) {
      expect((await send({ name, sql: add("five") })).error).toMatchObject({ code: "CUSTOM_MIGRATION_NAME_USED" });
    }
    expect((await send({ name: "9912_a.sql", sql: add("six") }, { name: "9912_a.sql", sql: add("seven") })).error.code).toBe("CUSTOM_MIGRATION_NAME_USED");
    expect(await customs()).toHaveLength(4);
  });

  it("one whose name is on record without its SQL is held against what ran", async () => {
    const { p, changeRecord } = await withDatabase("custom-name-only");
    for (const table of ["one", "two"]) await studioDb.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    expect((await p.ship("preview", { migrations: [{ name: "9910_a.sql", sql: add("one") }] })).status).toBe(200);
    await changeRecord((state) => delete state.appliedMigrationSql["9910_a.sql"]);
    expect((await p.ship("preview", { migrations: [{ name: "9910_a.sql", sql: add("two") }] })).body.error.code).toBe("CUSTOM_MIGRATION_NAME_USED");
    expect((await p.ship("preview", { migrations: [{ name: "9910_a.sql", sql: add("one") }] })).status).toBe(200);
  });

  it("one whose name ran unrecorded with other SQL is refused, not skipped, and does not block the next deploy", async () => {
    const { p, fake } = await withDatabase("custom-half-way");
    for (const table of ["one", "two"]) await studioDb.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    await p.ship("preview");
    vi.spyOn(fake, "putScript").mockRejectedValueOnce(new Error("upload failed"));
    await p.edit({ type: "add_entity", entity: { ...notes("a"), name: "tasks" } });
    expect((await p.ship("preview", { migrations: [{ sql: add("one") }] })).status).toBeGreaterThanOrEqual(500);
    expect((await p.ship("preview", { migrations: [{ sql: add("two") }] })).body.error.code).toBe("CUSTOM_MIGRATION_NAME_USED");
    expect((await p.ship("preview")).status).toBe(200);
  });
});

describe("moving a sandbox to the account", () => {
  it("does not delete a field's values there unless they are confirmed by name", async () => {
    const t = await withDatabase("move");
    await t.p.ship("preview");
    await t.deploy(notes("title", "body"));
    await t.p.edit({ type: "update_entity", entity: notes("title") });
    await t.p.ok(`/api/projects/${t.p.project}/sandbox/deploy`, {});
    const move = (body: object) => t.p.call(`/api/projects/${t.p.project}/sandbox/promote-to-byoc`, body);
    const refused = await move({});
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({ code: "MOVE_DELETES_DATA", requiredMigrationNames: ["9002_drop_column__notes_body.sql"] });
    expect(await t.columns()).toEqual(["title", "body"]);
    const confirmed = await move({ confirmDestructive: true, confirmedMigrationNames: ["9002_drop_column__notes_body.sql"] });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBeLessThan(300);
    expect(await t.columns()).toEqual(["title"]);
  });

  it("to a database that has nothing isn't refused for data that isn't there", async () => {
    const t = await withDatabase("move-empty");
    await t.p.ship("preview");
    await t.deploy(notes("title", "body"));
    await t.p.edit({ type: "update_entity", entity: notes("title") });
    await t.p.ok(`/api/projects/${t.p.project}/sandbox/deploy`, {});
    vi.spyOn(t.fake, "getDatabase").mockResolvedValueOnce(null);
    const move = () => t.p.call(`/api/projects/${t.p.project}/sandbox/promote-to-byoc`, {});
    expect((await move()).body.error.code).toBe("DATABASE_NOT_AS_RECORDED");
    expect((await t.p.plan("preview")).body.d1.destructiveWarnings).toEqual([]);
  });
});
