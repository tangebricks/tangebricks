// Story 14.55: a deploy request is carried out as it was sent or refused, and a rollback says what really happened.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetStudioDeployTestState } from "../src/index.ts";
import { getStudioFakeControlPlane } from "../src/deploy-client.ts";
import { studioSandboxPlatformFor } from "../src/studio-sandbox-platform.ts";
import { before } from "./before-statement.ts";
import { appWithPlaceholderExecutors as studioApp } from "./placeholder-executors.ts";
import { TEST_ENV, startProject, studioDb } from "./promotion-harness.ts";

beforeEach(() => resetStudioDeployTestState());
afterEach(() => vi.restoreAllMocks());

type Project = Awaited<ReturnType<typeof startProject>>;
const ADDS = { name: "9950_invoices.sql", sql: "CREATE TABLE invoices (id TEXT PRIMARY KEY);" };
const deploysOf = async (p: Project) =>
  (await studioDb.prepare("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ?").bind(p.project).first<{ n: number }>())!.n;
const auditsOf = async (p: Project, action: string) =>
  (
    await studioDb
      .prepare("SELECT status, target_ref, details_json FROM studio_audit_logs WHERE project_id = ? AND action = ? ORDER BY rowid")
      .bind(p.project, action)
      .all<{ status: string; target_ref: string | null; details_json: string }>()
  ).results!.map((r) => ({ status: r.status, targetRef: r.target_ref, details: JSON.parse(r.details_json) }));
const account = async (p: Project) => {
  const row = await studioDb.prepare("SELECT account_id FROM project_environments WHERE project_id = ?").bind(p.project).first<{ account_id: string }>();
  return getStudioFakeControlPlane(row!.account_id, TEST_ENV);
};

describe("a body that does not fit", () => {
  it.each([
    ["preview", "plan"],
    ["preview", "deploy"],
    ["production", "promote"],
  ])("%s %s is refused by the name of the field, and nothing happens", async (envName, action) => {
    const p = await startProject("honest-body");
    expect((await p.ship("preview")).status).toBe(200);
    const count = await deploysOf(p);
    for (const [field, body] of [
      ["migrations.0.sql", { migrations: [{ name: "9950.sql", sql: "" }] }],
      ["rev", { rev: "2" }],
      ["approvalId", { approvalId: "" }],
      ["acknowledgeUpgrades.0", { acknowledgeUpgrades: ["core auth"] }],
    ] as const) {
      const res = await p.send(envName, action, body);
      if (action === "plan" && field === "approvalId") {
        expect(res.status).toBe(200); // a plan has no approval: an unknown field, ignored
        continue;
      }
      expect(res.status, `${field}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(400);
      expect(res.body.error).toMatchObject({ code: "INVALID_DEPLOY_BODY", fields: [field] });
      expect(res.body.error.message).toContain(field);
    }
    expect(await deploysOf(p)).toBe(count);
  });

  it("no body, an empty one and unknown fields go through; broken JSON and a list do not", async () => {
    const p = await startProject("honest-empty");
    const raw = async (body?: string) =>
      (
        await studioApp.fetch(
          new Request(`https://example.test/api/projects/${p.project}/environments/preview/plan`, {
            method: "POST",
            headers: { authorization: `Bearer ${p.token}`, "x-org-id": p.orgId },
            ...(body === undefined ? {} : { body }),
          }),
          TEST_ENV,
        )
      ).status;
    for (const body of [undefined, "", "  ", "null", "{}", '{"planId":"x","other":1}']) expect(await raw(body), String(body)).toBe(200);
    for (const body of ['{"rev": 1', "[]", '"x"']) expect(await raw(body), body).toBe(400);
  });

  it("somebody without access is told that, whatever the body", async () => {
    const p = await startProject("honest-access");
    const other = await startProject("honest-other");
    for (const action of ["plan", "deploy", "promote"]) {
      const path = `/api/projects/${p.project}/environments/preview/${action}`;
      const [bad, good] = [await other.call(path, { rev: "x" }), await other.call(path, {})];
      expect(bad.status).toBe(403);
      expect(bad.body).toEqual(good.body);
    }
  });
});

describe("a revision that is named", () => {
  it("is what ships, or the request is refused", async () => {
    const p = await startProject("honest-rev");
    const first = await p.ship("preview");
    await p.edit({ type: "set_metadata", metadata: { displayName: "Two" } });
    const draft = first.body.revision + 1;
    const count = await deploysOf(p);
    for (const action of ["plan", "deploy"])
      for (const named of [{ rev: first.body.revision }, { revision: first.body.revision }, { rev: draft, revision: first.body.revision }]) {
        const res = await p.send("preview", action, { ...named, migrations: [ADDS] });
        expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(409);
        expect(res.body.error).toMatchObject({ code: "REVISION_NOT_DRAFT", message: expect.stringContaining(`r${draft}`) });
      }
    expect(await deploysOf(p)).toBe(count);
    expect((await p.recorded("preview")).state.pendingCustomMigrations ?? []).toEqual([]);

    // Production's plan and promotion are of what Preview runs
    expect((await p.send("production", "plan", { rev: draft })).body.error.code).toBe("PRODUCTION_SHIPS_PREVIEW");
    expect((await p.send("production", "promote", { revision: draft })).body.error.code).toBe("PRODUCTION_SHIPS_PREVIEW");
    expect((await p.send("production", "plan", { rev: first.body.revision })).status).toBe(200);

    const shipped = await p.send("preview", "deploy", { rev: draft });
    expect([shipped.status, shipped.body.revision]).toEqual([200, draft]);
  });
});

/** Two deploys, the second with a migration; then the data goes back once, so the live and the target migrations are the same. */
async function sameMigrations(name: string) {
  const p = await startProject(name);
  const first = await p.ship("preview");
  await p.edit({ type: "set_metadata", metadata: { displayName: "Two" } });
  expect((await p.ship("preview", { migrations: [ADDS] })).status).toBe(200);
  const back = () => p.send("preview", "rollback", { targetDeploymentId: first.body.deployId, restoreData: true, confirmDataLoss: "preview" });
  const once = await back();
  expect(once.status, JSON.stringify(once.body).slice(0, 400)).toBe(200);
  const cp = await account(p);
  const dbName = `px-${p.project}-preview`;
  const accountId = once.body.environment.target.accountId as string;
  const token = cp.findActiveTokenForAccount(accountId)!;
  await cp.putStoredGraph(accountId, token, cp.inspectDatabase(accountId, dbName)!.uuid, "ws_customer", "later", "{}");
  const later = () => Object.keys(cp.inspectDatabase(accountId, dbName)!.graphs).includes("ws_customer:later");
  return { p, back, cp, accountId, token, dbName, later };
}

describe("a data restore whose answer is lost, with the same migrations before and after", () => {
  it("that happened is said to have happened, with the way back", async () => {
    const w = await sameMigrations("honest-restored");
    const restore = w.cp.restoreD1.bind(w.cp);
    vi.spyOn(w.cp, "restoreD1").mockImplementationOnce(async (...args) => {
      await restore(...args);
      throw new Error("the answer was lost");
    });
    const res = await w.back();
    expect(res.status, JSON.stringify(res.body).slice(0, 500)).toBe(200);
    expect(res.body.restoreData).toMatchObject({ restored: true, answerLost: true });
    expect(w.later()).toBe(false);
    await restore(w.accountId, w.token, w.cp.inspectDatabase(w.accountId, w.dbName)!.uuid, res.body.previous_bookmark);
    expect(w.later()).toBe(true);
  });

  it("that did not happen is said not to have happened", async () => {
    const w = await sameMigrations("honest-kept");
    vi.spyOn(w.cp, "restoreD1").mockRejectedValueOnce(new Error("refused"));
    const res = await w.back();
    expect(res.body.error).toMatchObject({ code: "DATA_RESTORE_FAILED", dataRestored: false });
    expect(w.later()).toBe(true);
    expect((await auditsOf(w.p, "environment.rollback")).at(-1)!.details.dataKept).toBe(true);
  });

  it("that nothing can tell is unknown: what to check, and the bookmark from before, in the answer, the log and the record", async () => {
    const w = await sameMigrations("honest-unknown");
    const restore = w.cp.restoreD1.bind(w.cp);
    vi.spyOn(w.cp, "restoreD1").mockImplementationOnce(async (...args) => {
      await restore(...args);
      // the mark Studio left cannot be read: only the migrations can
      const read = w.cp.getDatabase.bind(w.cp);
      vi.spyOn(w.cp, "getDatabase").mockImplementationOnce(async (...a) => {
        const found = await read(...a);
        if (found) delete found.recordedAt;
        return found;
      });
      throw new Error("the answer was lost");
    });
    const res = await w.back();
    expect(res.status, JSON.stringify(res.body).slice(0, 500)).toBe(502);
    expect(res.body.error).toMatchObject({ code: "DATA_RESTORE_STATE_UNKNOWN", codeRolledBack: true, dataRestored: "unknown" });
    const undo = res.body.error.previous_bookmark as string;
    expect(res.body.error.message).toContain(undo);
    expect(res.body.error.message).toContain("Check");
    expect(res.body.error.message).not.toContain("could not be read back");
    expect((await auditsOf(w.p, "environment.rollback")).at(-1)!.details).toMatchObject({ dataKept: "unknown", dataRestored: "unknown" });
    expect((await auditsOf(w.p, "environment.rollback.restore_data")).at(-1)).toMatchObject({ status: "unknown", details: { previous_bookmark: undo } });
    const { state } = await w.p.recorded("preview");
    expect(state.dataStateUnknown.reason).not.toContain("could not be read back");
    expect(state.lastDataRestore).toMatchObject({ previousBookmark: undo, outcome: "unknown" });
  });
});

it("a restore the older code needs, and that nothing can tell: the answer says the older code may run on a newer database", async () => {
  const p = await startProject("honest-needed");
  const first = await p.ship("preview");
  const drops = { name: "9950_drop.sql", sql: "DROP TABLE IF EXISTS legacy_notes;" };
  expect((await p.ship("preview", { migrations: [drops] })).status).toBe(200);
  const cp = await account(p);
  vi.spyOn(cp, "restoreD1").mockImplementationOnce(async () => {
    vi.spyOn(cp, "getDatabase").mockRejectedValueOnce(new Error("no answer"));
    throw new Error("no answer");
  });
  const res = await p.send("preview", "rollback", { targetDeploymentId: first.body.deployId, restoreData: true, confirmDataLoss: "preview" });
  expect(res.body.error, JSON.stringify(res.body).slice(0, 400)).toMatchObject({ code: "DATA_RESTORE_STATE_UNKNOWN", dataRestored: "unknown" });
  expect(res.body.error.message).toContain("the older code runs on a newer database than it knows");
  expect((await p.recorded("preview")).state.dataStateUnknown.reason).toContain("could not be read back");
});

describe("a rollback to a record that does not say its timed triggers", () => {
  it("keeps the ones that run, and says so, so a later rollback to it takes none away", async () => {
    const p = await startProject("honest-crons");
    await p.edit({ type: "enable_brick", brickId: "cron-alarms", config: {} });
    const first = await p.ship("preview");
    await p.edit({ type: "set_metadata", metadata: { displayName: "Two" } });
    await p.ship("preview");
    await studioDb.prepare("UPDATE deployments SET state_json = json_remove(state_json, '$.cronTriggers') WHERE deploy_id = ?").bind(first.body.deployId).run();
    const crons = (await p.recorded("preview")).state.cronTriggers;
    expect(crons).toEqual(["* * * * *"]);
    const running = async () => {
      const cp = await account(p);
      return cp.inspectWorker(cp.calls[0]!.accountId, `px-${p.project}-preview`)!.cronTriggers;
    };

    const dry = await p.send("preview", "rollback", { targetDeploymentId: first.body.deployId, dryRun: true });
    expect(dry.body.plan.cronTriggers.changed).toBe(false);
    const back = await p.send("preview", "rollback", { targetDeploymentId: first.body.deployId });
    expect(back.status, JSON.stringify(back.body).slice(0, 400)).toBe(200);
    expect(await running()).toEqual(crons);
    expect((await p.recorded("preview")).state.cronTriggers).toEqual(crons);

    // Nothing on record says what runs: that is recorded as not known, not as none.
    await studioDb
      .prepare("UPDATE project_environments SET deployed_state_json = json_remove(deployed_state_json, '$.cronTriggers') WHERE project_id = ?")
      .bind(p.project)
      .run();
    expect((await p.send("preview", "rollback", { targetDeploymentId: first.body.deployId })).status).toBe(200);
    expect((await p.recorded("preview")).state).not.toHaveProperty("cronTriggers");
    expect(await running()).toEqual(crons);
  });
});

describe("what is logged and answered", () => {
  it("a refused plan and a refused promotion are logged as what they are", async () => {
    const p = await startProject("honest-log");
    expect((await p.send("production", "promote")).body.error.code).toBe("NOTHING_ON_PREVIEW");
    expect((await auditsOf(p, "environment.promote")).at(-1)).toMatchObject({ status: "validation_failed", details: { code: "NOTHING_ON_PREVIEW" } });
    await p.send("preview", "plan", { rev: 9999 });
    expect((await auditsOf(p, "environment.plan")).at(-1)).toMatchObject({ status: "validation_failed", details: { code: "REVISION_NOT_DRAFT" } });
    expect(await auditsOf(p, "environment.deploy")).toEqual([]);
  });

  it("a promotion that waits for a destructive change to be confirmed is logged", async () => {
    const p = await startProject("honest-drop");
    await p.ship("preview");
    await p.ship("production");
    const drops = { name: "9950_drop.sql", sql: "DROP TABLE ent_notes;" };
    const res = await p.send("production", "promote", { migrations: [drops] });
    expect(res.body.error.code).toBe("DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED");
    expect((await auditsOf(p, "environment.promote")).at(-1)).toMatchObject({
      status: "validation_failed",
      details: { code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED", requiredMigrationNames: [drops.name] },
    });
  });

  it("the environments are listed when the sandbox's usage cannot be read", async () => {
    const p = await startProject("honest-sandbox");
    await p.ok(`/api/projects/${p.project}/sandbox/deploy`, {});
    const platform = studioSandboxPlatformFor(TEST_ENV, p.project);
    vi.spyOn(Object.getPrototypeOf(platform) as typeof platform, "getSandboxUsage").mockRejectedValue(new Error("no answer"));
    const res = await p.call(`/api/projects/${p.project}/environments`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.sandbox).toMatchObject({ status: "active", usageNotRead: true });
  });

  it("a rollback that is recorded answers that it is done, although reading the environment again fails", async () => {
    const p = await startProject("honest-after");
    const first = await p.ship("preview");
    await p.edit({ type: "set_metadata", metadata: { displayName: "Two" } });
    await p.ship("preview");
    const broken = before(/no_changes, rollback_from_deploy_id,\s+worker_url, version_id, database_id, actor_id, state_json, created_at\s+FROM/, async () => {
      throw new Error("D1_ERROR: made up");
    });
    const res = await studioApp.fetch(
      new Request(`https://example.test/api/projects/${p.project}/environments/preview/rollback`, {
        method: "POST",
        headers: { authorization: `Bearer ${p.token}`, "x-org-id": p.orgId },
        body: JSON.stringify({ targetDeploymentId: first.body.deployId }),
      }),
      { ...TEST_ENV, STUDIO_DB: broken.STUDIO_DB },
    );
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ ok: true, deployment: { deployId: body.deployId } });
    expect((await auditsOf(p, "environment.rollback")).at(-1)).toMatchObject({ status: "succeeded", targetRef: `${p.project}:preview` });
  });
});
