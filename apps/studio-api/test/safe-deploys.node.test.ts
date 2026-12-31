import { describe, expect, test } from "vitest";
import { studioWithApp } from "./after-failure-studio.ts";

// Story 14.15, part 10: what a deploy or rollback does with the database, on the real Cloudflare client.

const code = (answer: { body: { error?: { code: string } } }) => answer.body.error?.code;
const text = (name: string) => ({ name, type: "text", required: false });
const pending = (plan: Record<string, unknown>) => (plan.d1 as { pendingMigrations: string[] }).pendingMigrations;
const notes = (...fields: string[]) => ({ name: "notes", workspaceScoped: true, fields: fields.map(text) });

/** An app with an entity of its own, deployed. */
async function appWithNotes() {
  const s = await studioWithApp();
  await s.ok(s.ops([{ opId: "op_entities", type: "enable_brick", brickId: "dynamic-entities", config: {} }]));
  await s.ok(s.ops([{ opId: "op_notes", type: "add_entity", entity: notes("title") }]));
  await s.ok(s.deploy());
  return s;
}

describe("a rollback after a deploy that changed fields and failed", { timeout: 120_000 }, () => {
  const failedWith = async (...fields: string[]) => {
    const s = await appWithNotes();
    await s.ok(s.ops([{ opId: "op_change", type: "update_entity", entity: notes(...fields) }]));
    s.control.code = "v2";
    s.control.healthy = false;
    const failed = await s.deploy("preview", { confirmDestructive: true, confirmedMigrationNames: ["9002_drop_column__notes_title.sql"] });
    expect(code(failed), JSON.stringify(failed.body).slice(0, 400)).toBe("SMOKE_CHECK_FAILED");
    s.control.healthy = true;
    s.control.code = "v1";
    return s;
  };

  test("a field that was added does not stand in its way, and the next deploy does not add it again", async () => {
    const s = await failedWith("title", "body");
    const review = await s.ok(s.rollback(0, { dryRun: true }));
    expect(JSON.stringify(review.rollback)).toContain("9004_add_column__notes_body.sql");
    await s.ok(s.rollback(0));
    s.control.code = "v2";
    const again = await s.ok(s.deploy());
    expect(JSON.stringify(again.appliedActions)).not.toContain("d1_migration");
    expect((await s.recorded()).claim).toBeNull();
  });

  test("a field that was dropped still does", async () => {
    const s = await failedWith("body");
    expect(code(await s.rollback(0))).toBe("ROLLBACK_NEEDS_DATA_RESTORE");
  });
});

describe("a rollback after a deploy with a custom migration that failed", { timeout: 120_000 }, () => {
  const failedWith = async (sql: string) => {
    const s = await appWithNotes();
    s.control.healthy = false;
    s.control.code = "v2";
    expect(code(await s.deploy("preview", { migrations: [{ name: "0900_custom.sql", sql }] }))).toBe("SMOKE_CHECK_FAILED");
    s.control.healthy = true;
    s.control.code = "v1";
    return s;
  };

  test("one that only adds does not stand in its way", async () => {
    const s = await failedWith("CREATE TABLE extra (id TEXT PRIMARY KEY);\nCREATE INDEX extra_idx ON extra(id);");
    const review = await s.ok(s.rollback(0, { dryRun: true }));
    expect(JSON.stringify(review.rollback)).toContain("0900_custom.sql");
    await s.ok(s.rollback(0));
  });

  test("one that changes rows does, and the answer says which statement", async () => {
    const s = await failedWith("UPDATE ent_notes SET title = 'x';");
    const refused = await s.rollback(0);
    expect(code(refused)).toBe("ROLLBACK_NEEDS_DATA_RESTORE");
    expect(refused.body.error!.message).toContain("UPDATE ent_notes");
  });
});

describe("a deploy that only runs a migration", { timeout: 120_000 }, () => {
  test("is checked, and is not recorded when the app does not answer", async () => {
    const s = await appWithNotes();
    const migrations = [{ name: "0900_extra.sql", sql: "CREATE TABLE extra (id TEXT PRIMARY KEY);" }];
    const { deploys } = await s.recorded();
    s.control.healthy = false;
    expect(code(await s.deploy("preview", { migrations }))).toBe("SMOKE_CHECK_FAILED");
    expect((await s.recorded()).deploys).toBe(deploys);
    expect((await s.ok(s.plan())).lastDeployDidNotPass).toEqual({ since: expect.any(String) });
    s.control.healthy = true;
    await s.ok(s.deploy());
    const { checks } = s.control;
    await s.ok(s.deploy("preview", { migrations: [{ name: "0901_more.sql", sql: "CREATE TABLE more (id TEXT PRIMARY KEY);" }] }));
    expect(s.control.checks).toBeGreaterThan(checks);
  });
});

test("connected to another account at the same revision, the plan says there is something to deploy", { timeout: 120_000 }, async () => {
  const s = await appWithNotes();
  const plan = await s.ok(s.plan());
  expect(plan).toMatchObject({ action: "noop" });
  expect(plan.accountChanged).toBeUndefined();
  await s.connect("0123456789abcdef0123456789abcdef");
  // Nothing of this account can be read here: the plan lists every migration.
  const there = await s.ok(s.plan());
  expect(there).toMatchObject({ accountChanged: true, databaseNotRead: true, action: "update", d1: { createDatabase: true, destructiveWarnings: [] } });
  expect(pending(there).length).toBeGreaterThan(5);
  expect(pending(there)).toContainEqual(expect.stringContaining("entity__notes.sql"));
});

describe("the plan of an environment whose record is of another account", { timeout: 120_000 }, () => {
  /** The record says another account; the one it is connected to has the app's database. */
  const recordOfAnother = async () => {
    const s = await appWithNotes();
    await s.db.prepare("UPDATE project_environments SET deployed_state_json = json_set(deployed_state_json, '$.accountId', ?)").bind("0".repeat(32)).run();
    return s;
  };

  test("lists only what the account's database lacks, and changes nothing there", async () => {
    const s = await recordOfAnother();
    await s.ok(s.ops([{ opId: "op_body", type: "update_entity", entity: notes("title", "body") }]));
    const before = s.fake.state();
    const plan = await s.ok(s.plan());
    expect(plan).toMatchObject({ accountChanged: true, d1: { createDatabase: false } });
    expect(plan.databaseNotRead).toBeUndefined();
    expect(pending(plan)).toEqual(["9004_add_column__notes_body.sql"]);
    expect(s.fake.state()).toEqual(before);
    await s.ok(s.deploy("preview", { shown: plan.shown }));
    const after = await s.ok(s.plan());
    expect(after.accountChanged).toBeUndefined();
    expect(pending(after)).toEqual([]);
  });

  test("a rollback judges a migration by what ran in this account, not by the one of that name in the other", async () => {
    const s = await recordOfAnother();
    const name = "9900_custom_migration.sql";
    s.control.healthy = false;
    s.control.code = "v2";
    expect(code(await s.deploy("preview", { migrations: [{ name, sql: "UPDATE ent_notes SET title = 'x';" }] }))).toBe("SMOKE_CHECK_FAILED");
    s.control.healthy = true;
    await s.db
      .prepare(
        "UPDATE project_environments SET deployed_state_json = json_set(deployed_state_json, '$.appliedMigrationSql', json_patch(json_extract(deployed_state_json, '$.appliedMigrationSql'), ?))",
      )
      .bind(JSON.stringify({ [name]: "CREATE TABLE extra (id TEXT);" }))
      .run();
    const refused = await s.rollback(0);
    expect(code(refused)).toBe("ROLLBACK_NEEDS_DATA_RESTORE");
    expect(refused.body.error!.message).toContain("UPDATE ent_notes");
  });

  test("a deploy of what the plan showed runs, and what it ran is on record", async () => {
    const s = await recordOfAnother();
    await s.db
      .prepare("UPDATE project_environments SET deployed_state_json = json_set(deployed_state_json, '$.appliedMigrations', json('[\"0900_only_there.sql\"]'))")
      .run();
    const plan = await s.ok(s.plan());
    expect(pending(plan)).toEqual([]);
    await s.ok(s.deploy("preview", { shown: plan.shown }));
    const row = await s.db.prepare("SELECT deployed_state_json AS state FROM project_environments WHERE env_name = 'preview'").first<{ state: string }>();
    const { appliedMigrations, accountId } = JSON.parse(row!.state);
    expect(accountId).not.toBe("0".repeat(32));
    expect(appliedMigrations).not.toContain("0900_only_there.sql");
    expect(appliedMigrations).toContainEqual(expect.stringContaining("entity__notes.sql"));
  });
});
