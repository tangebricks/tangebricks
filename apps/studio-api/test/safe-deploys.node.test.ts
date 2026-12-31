import { describe, expect, test } from "vitest";
import { studioWithApp } from "./after-failure-studio.ts";

// Story 14.15, part 10: what a deploy or rollback does with the database, on the real Cloudflare client.

const code = (answer: { body: { error?: { code: string } } }) => answer.body.error?.code;
const text = (name: string) => ({ name, type: "text", required: false });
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
    const again = await s.deploy();
    expect(["DATABASE_NOT_AS_RECORDED", undefined]).toContain(code(again));
    if (code(again)) await s.ok(s.deploy());
    expect((await s.recorded()).claim).toBeNull();
  });

  test("a field that was dropped still does", async () => {
    const s = await failedWith("body");
    expect(code(await s.rollback(0))).toBe("ROLLBACK_NEEDS_DATA_RESTORE");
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
  expect((await s.ok(s.plan())).accountChanged).toBe(true);
});
