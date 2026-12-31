// Story 14.44: a preview sandbox keeps its database from one deploy to the next, so a field added since has to be added there
// too. The app's own migration only creates the table, and it has run.
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { resetStudioDeployTestState } from "../src/index.ts";
import { notes, startProject } from "./promotion-harness.ts";

it("a redeployed sandbox has the fields that were added, keeps its rows, and loses nothing", async () => {
  const db = (env as unknown as { DB: D1Like }).DB; // a real D1 in place of the platform's in-memory one
  resetStudioDeployTestState({ createSandboxD1: () => db });
  const p = await startProject("sandbox-fields");
  const deploy = () => p.ok(`/api/projects/${p.project}/sandbox/deploy`, {});
  await deploy();
  const columns = async () => ((await db.prepare("SELECT name FROM pragma_table_info('ent_notes')").all<{ name: string }>()).results ?? []).map((r) => r.name);
  await db.prepare("INSERT INTO ent_notes (id, workspace_id, title) VALUES ('1', 'w', 'kept')").run();
  expect(await columns()).not.toContain("order");

  await p.edit({ type: "update_entity", entity: notes("title", "order") });
  await deploy();
  expect(await columns()).toContain("order");
  await deploy();

  // A field that is taken out stays in the sandbox's table with its values: nobody was asked.
  await p.edit({ type: "update_entity", entity: notes("order", "more") });
  await deploy();
  expect(await columns()).toEqual(expect.arrayContaining(["title", "order", "more"]));
  expect(await db.prepare("SELECT title FROM ent_notes").first()).toEqual({ title: "kept" });

  // Story 14.51: a wider rule arrives as well.
  const mood = (...values: string[]) => ({
    type: "update_entity",
    entity: {
      ...notes("order"),
      fields: [...notes("order").fields, { name: "mood", type: "text", required: false }, { name: "state", type: "enum", required: false, values }],
    },
  });
  await db.prepare(`ALTER TABLE ent_notes ADD COLUMN "state" TEXT CHECK ("state" IN ('a'))`).run();
  await db.prepare("UPDATE ent_notes SET state = 'a'").run();
  await p.edit(mood("a", "b"));
  await deploy();
  expect(await db.prepare("SELECT title, state FROM ent_notes").first()).toEqual({ title: "kept", state: "a" });
  await db.prepare("UPDATE ent_notes SET state = 'b'").run();
  await deploy();
  expect(await db.prepare("SELECT title, state FROM ent_notes").first()).toEqual({ title: "kept", state: "b" });

  // A type the table can't follow leaves that field alone, and the others still arrive.
  await p.edit({ type: "update_entity", entity: { ...notes("late"), fields: [...notes("late").fields, { name: "amount", type: "number", required: false }] } });
  await deploy();
  await db.prepare("INSERT INTO ent_notes (id, workspace_id, amount) VALUES ('2', 'w', 5)").run();
  await p.edit({
    type: "update_entity",
    entity: { ...notes("later"), fields: [...notes("later").fields, { name: "amount", type: "money", required: false, currencies: ["INR"] }] },
  });
  await deploy();
  expect(await columns()).toEqual(expect.arrayContaining(["late", "later", "amount"]));
  expect(await columns()).not.toContain("amount__currency");
});
