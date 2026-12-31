// Story 14.15, part 10: a move from the sandbox, and a plan with custom migrations, neither delete data nor write over a newer
// deploy unseen. The entity tables are real ones on a local D1.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import type { StudioCaller } from "../src/auth.ts";
import { moveApprovalOf } from "../src/move-approval.ts";
import { before } from "./before-statement.ts";
import { withDatabase } from "./deploy-database.ts";
import { TEST_ENV, cronWorkflow, notes, studioDb } from "./promotion-harness.ts";

beforeEach(() => {
  vi.restoreAllMocks();
  resetStudioDeployTestState();
});

type World = Awaited<ReturnType<typeof withDatabase>>;
const move = (t: World, body: object = {}) => t.p.call(`/api/projects/${t.p.project}/sandbox/promote-to-byoc`, body);
const rows = async () => (await studioDb.prepare("SELECT COUNT(*) AS n FROM ent_notes").first<{ n: number }>())!.n;
const waiting = async (t: World, env = "preview") => ((await t.p.recorded(env)).state.pendingCustomMigrations ?? []).map((m: { name: string }) => m.name);

describe("a move while a custom migration waits from an earlier plan", () => {
  it.each([
    ["drops a table", "DROP TABLE ent_notes;"],
    ["deletes rows", "DELETE /* all */\nFROM ent_notes;"],
    ["overwrites rows", "UPDATE ent_notes SET title = NULL;"],
    [
      "makes a table again without its rows",
      "CREATE TABLE n2 (id TEXT, workspace_id TEXT, created_at TEXT, updated_at TEXT, title TEXT); DROP TABLE ent_notes; ALTER TABLE n2 RENAME TO ent_notes;",
    ],
    ["replaces rows", "INSERT OR REPLACE INTO ent_notes (id, workspace_id) SELECT id, workspace_id FROM ent_notes;"],
  ])("one that %s is refused by name, and runs once it is confirmed", async (_what, sql) => {
    const t = await withDatabase("move-custom");
    await t.p.ship("preview");
    await t.insert({ title: "kept" });
    expect((await t.p.plan("preview", { migrations: [{ name: "9950_clean.sql", sql }] })).status).toBe(200);
    await t.p.ok(`/api/projects/${t.p.project}/sandbox/deploy`, {});

    const refused = await move(t);
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({ code: "MOVE_DELETES_DATA", requiredMigrationNames: ["9950_clean.sql"] });
    expect(await rows()).toBe(1);
    expect(await waiting(t)).toEqual(["9950_clean.sql"]);

    const confirmed = await move(t, { confirmDestructive: true, confirmedMigrationNames: ["9950_clean.sql"] });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(t.ran).toContain("9950_clean.sql");
  });

  it("one that waits on Production stops the move there", async () => {
    const t = await withDatabase("move-custom-production");
    await t.p.ship("preview");
    await t.p.ship("production");
    await t.p.plan("production", { migrations: [{ name: "9950_clean.sql", sql: "DELETE FROM ent_notes;" }] });
    await t.p.ok(`/api/projects/${t.p.project}/sandbox/deploy`, {});
    const stopped = await move(t, { deployProduction: true });
    expect(stopped.body.error, JSON.stringify(stopped.body).slice(0, 400)).toMatchObject({ code: "MOVE_STOPPED_AT_PRODUCTION", reason: "MOVE_DELETES_DATA" });
    expect(await waiting(t, "production")).toEqual(["9950_clean.sql"]);
  });

  it("an agent has to name it before anybody is asked, and the approval calls it destructive", async () => {
    const plan = {
      d1: { pendingMigrations: ["9950_clean.sql"], pendingMigrationSql: { "9950_clean.sql": "DELETE FROM ent_notes;" }, destructiveWarnings: [] },
    };
    const deployedState = { pendingCustomMigrations: [{ name: "9950_clean.sql", sql: "DELETE FROM ent_notes;", sha256: "x" }] };
    const ask = (body: object) => moveApprovalOf({ kind: "mcp_token" } as StudioCaller, body, async () => ({ ok: true, plan, deployedState }));
    const refused = (await ask({})) as Response;
    expect(((await refused.json()) as { error: object }).error).toMatchObject({ requiredMigrationNames: ["9950_clean.sql"] });
    const asked = await ask({ confirmDestructive: true, confirmedMigrationNames: ["9950_clean.sql"] });
    expect(asked).toMatchObject({ summary: { destructiveWarnings: 1, migrations: [{ name: "9950_clean.sql", destructive: true }] } });
  });

  it("one that only adds goes along", async () => {
    const t = await withDatabase("move-custom-adds");
    await t.p.ship("preview");
    await t.p.plan("preview", { migrations: [{ name: "9951_adds.sql", sql: "CREATE INDEX IF NOT EXISTS notes_by_title ON ent_notes (title);" }] });
    await t.p.ok(`/api/projects/${t.p.project}/sandbox/deploy`, {});
    expect((await move(t)).status).toBe(200);
    expect(t.ran).toContain("9951_adds.sql");
  });
});

describe("a move that includes Production", () => {
  /** Runs once the preview half uploads its Worker. */
  const duringPreview = (t: World, then: () => Promise<unknown>) => {
    const put = t.fake.putScript.bind(t.fake);
    vi.spyOn(t.fake, "putScript").mockImplementationOnce(async (...args) => {
      await then();
      return put(...args);
    });
  };
  const suspend = (kind: string, id: string) =>
    studioDb
      .prepare("INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES (?, ?, 'test', '2026-01-01', 'operator')")
      .bind(kind, id)
      .run();
  const owner = async (t: World) => (await studioDb.prepare("SELECT user_id FROM studio_org_members WHERE org_id = ?").bind(t.p.orgId).first<{ user_id: string }>())!.user_id; // prettier-ignore

  it.each([
    ["the organization is suspended", (t: World) => suspend("organization", t.p.orgId), "ORGANIZATION_SUSPENDED"],
    ["the person is suspended", async (t: World) => suspend("person", await owner(t)), "ACCOUNT_SUSPENDED"],
    [
      "the person may not deploy any more",
      (t: World) => studioDb.prepare("UPDATE studio_org_members SET role = 'viewer' WHERE org_id = ?").bind(t.p.orgId).run(),
      "FORBIDDEN_ROLE",
    ],
  ])("stops before Production when %s meanwhile", async (_when, change, reason) => {
    const t = await withDatabase("move-suspended");
    await t.p.ok(`/api/projects/${t.p.project}/sandbox/deploy`, {});
    duringPreview(t, () => change(t));
    const stopped = await move(t, { deployProduction: true });
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(409);
    expect(stopped.body.error).toMatchObject({ code: "MOVE_STOPPED_AT_PRODUCTION", reason });
    expect((await t.p.recorded("preview")).rev).not.toBeNull();
    expect((await t.p.recorded("production")).rev).toBeNull();
  });
});

describe("what a plan or a review saves", () => {
  const custom = { name: "9960_mine.sql", sql: "CREATE TABLE IF NOT EXISTS mine (id TEXT);" };
  const newer = { versionId: "ver_newer", secretHashes: { NEW_KEY: "hash" } };
  /** Changes the record right before the next request saves its reading of it, as a deploy that ends then does. */
  const beforeItSaves = (t: World, change: (state: Record<string, unknown>) => void) => {
    TEST_ENV.STUDIO_DB = before(/UPDATE project_environments\s+SET deployed_state_json/, () => t.changeRecord(change)).STUDIO_DB;
  };
  afterEach(() => {
    TEST_ENV.STUDIO_DB = studioDb as typeof TEST_ENV.STUDIO_DB;
  });

  it("a plan with custom migrations keeps what a deploy recorded meanwhile", async () => {
    const t = await withDatabase("plan-keeps");
    await t.p.ship("preview");
    beforeItSaves(t, (state) => Object.assign(state, newer));
    expect((await t.p.plan("preview", { migrations: [custom] })).status).toBe(200);
    expect((await t.p.recorded("preview")).state).toMatchObject(newer);
    expect(await waiting(t)).toEqual([custom.name]);
  });

  it("a rollback's reading of the database keeps the rest, and is not saved once another one was", async () => {
    const t = await withDatabase("reconcile-keeps");
    const first = await t.p.ship("preview");
    const unknown = () => t.changeRecord((state) => (state.dataStateUnknown = { since: "2026-01-01T00:00:00.000Z", reason: "x" }));
    const review = () => t.p.send("preview", "rollback", { targetDeploymentId: first.body.deployId, dryRun: true });
    await unknown();
    beforeItSaves(t, (state) => Object.assign(state, newer));
    expect((await review()).status).toBe(200);
    const { state } = await t.p.recorded("preview");
    expect(state).toMatchObject(newer);
    expect(state.dataStateUnknown).toBeUndefined();

    await unknown();
    beforeItSaves(t, (state) => {
      delete state.dataStateUnknown;
      state.appliedMigrations = ["only_the_newer_one.sql"];
    });
    expect((await review()).body.error.code).toBe("ENVIRONMENT_CHANGED");
    expect((await t.p.recorded("preview")).state.appliedMigrations).toEqual(["only_the_newer_one.sql"]);
  });

  it("a rollback does not undo a deploy that ended while it read what is live", async () => {
    const t = await withDatabase("rollback-reads");
    const first = await t.p.ship("preview");
    await t.deploy(notes("title", "body"));
    // It changes no table: another migration would stop the rollback anyway.
    await t.p.edit({ type: "add_workflow", workflow: cronWorkflow("wf-newer", "0 6 * * *") });
    TEST_ENV.STUDIO_DB = before(/FROM deployments\s+WHERE project_id = \? AND env_name = \? AND status = \?/, async () => {
      expect((await t.p.ship("preview")).status).toBe(200);
    }).STUDIO_DB;
    const answer = await t.p.send("preview", "rollback", { targetDeploymentId: first.body.deployId });
    expect(answer.status, JSON.stringify(answer.body).slice(0, 400)).toBe(409);
    expect(answer.body.error.code).toBe("ENVIRONMENT_PLAN_OUTDATED");
    const { state } = await t.p.recorded("preview");
    expect(state.lastAction).not.toBe("rollback");
    expect(Object.keys(state.graphs)).toContain("wf-newer");
  });

  it("a migration planned while a deploy runs still waits when that deploy is recorded", async () => {
    const t = await withDatabase("planned-meanwhile");
    await t.p.ship("preview");
    await t.p.edit({ type: "add_entity", entity: { name: "tasks", workspaceScoped: true, fields: [{ name: "a", type: "text", required: false }] } });
    const put = t.fake.putScript.bind(t.fake);
    vi.spyOn(t.fake, "putScript").mockImplementationOnce(async (...args) => {
      expect((await t.p.plan("preview", { migrations: [custom] })).status).toBe(200);
      return put(...args);
    });
    expect((await t.p.ship("preview")).status).toBe(200);
    expect(await waiting(t)).toEqual([custom.name]);
    expect((await t.p.ship("preview")).status).toBe(200);
    expect(t.ran).toContain(custom.name);
    expect(await waiting(t)).toEqual([]);
  });
});
