// Story 14.15: a code-only rollback after a deploy that added a date, long text, relation or money field. The older code runs on
// the tables that a real local D1 has then, so a CHECK that would stop its writes fails here.
import { beforeEach, expect, it, vi } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import { withDatabase } from "./deploy-database.ts";
import { studioDb } from "./promotion-harness.ts";

beforeEach(() => {
  vi.restoreAllMocks();
  resetStudioDeployTestState();
});

const field = (name: string, type: string, more: object = {}) => ({ name, type, required: false, ...more });
const entity = (...fields: object[]) => ({ name: "notes", workspaceScoped: true, fields: [field("title", "text"), ...fields] });
const NEW = [
  field("due", "date"),
  field("body", "longtext"),
  field("parent", "relation", { relation: "notes" }),
  field("fee", "money", { currencies: ["INR", "USD"] }),
];

it("goes back, and the older code still writes and changes rows", async () => {
  const t = await withDatabase("new-fields");
  const first = await t.p.ship("preview");
  await t.insert({ title: "from before" });
  expect(await t.deploy(entity(...NEW))).toHaveLength(5);
  await t.insert({ title: "from the new code", due: "2026-12-31", body: "text", parent: crypto.randomUUID(), fee: 500, fee__currency: "INR" });

  const back = await t.p.send("preview", "rollback", { targetDeploymentId: first.body.deployId });
  expect(back.status, JSON.stringify(back.body.error)).toBe(200);
  await t.insert({ title: "from the older code" });
  const changed = await studioDb.prepare("UPDATE ent_notes SET title = title || '!', updated_at = datetime('now')").run();
  expect(changed.meta?.changes).toBe(3);
  // The checks are there: it is only that the older code never writes these columns.
  await expect(t.insert({ title: "x", due: "not a date" })).rejects.toThrow(/CHECK/);
  await expect(t.insert({ title: "x", fee: 5 })).rejects.toThrow(/CHECK/);

  // And forward again: the columns are there.
  expect(await t.deploy(entity(...NEW, field("more", "text")))).toEqual(["9004_add_column__notes_more.sql"]);
});

it("a column with a CHECK from a custom migration still stands in the way", async () => {
  const t = await withDatabase("custom-check");
  const first = await t.p.ship("preview");
  const migrations = [{ name: "9950_state.sql", sql: `ALTER TABLE "ent_notes" ADD COLUMN "state" TEXT CHECK ("state" IS NOT NULL OR "title" IS NULL);` }];
  expect((await t.p.ship("preview", { migrations })).status).toBe(200);
  const back = await t.p.send("preview", "rollback", { targetDeploymentId: first.body.deployId });
  expect(back.body.error?.code).toBe("ROLLBACK_NEEDS_DATA_RESTORE");
});
