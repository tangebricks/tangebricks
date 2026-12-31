// Story 14.43: a promotion ships what Preview runs, whatever was edited since: its plan, SQL, crons, secrets, graphs and
// the state recorded for Production are of the revision Preview's build was made from.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStudioFakeControlPlane, resetStudioDeployTestState } from "../src/index.ts";
import { cronWorkflow, notes, startProject, studioDb, TEST_ENV } from "./promotion-harness.ts";

beforeEach(() => resetStudioDeployTestState());

const fieldsOf = (state: { entities?: Array<{ name: string; fields: Array<{ name: string }> }> }) =>
  state.entities?.find((e) => e.name === "notes")?.fields.map((f) => f.name);
const evolutionOf = (names: string[]) => names.filter((n) => n.startsWith("9"));

describe("a promotion after the blueprint was edited", () => {
  it("plans, runs and records Preview's revision", async () => {
    const p = await startProject("ships-preview");
    await p.edit({ type: "enable_brick", brickId: "cron-alarms", config: {} }); // the app's one cron (a step's own cron is none, story 14.54)
    expect((await p.ship("preview")).status).toBe(200);
    expect((await p.ship("production")).status).toBe(200);
    await p.edit({ type: "update_entity", entity: notes("title", "body") });
    const preview = await p.ship("preview");
    expect(preview.status).toBe(200);

    // The draft moves on: a field dropped, one added, no cron any more, a new graph and a secret bound to another value.
    await p.edit(
      { type: "update_entity", entity: notes("body", "draft_only") },
      { type: "remove_brick", brickId: "cron-alarms" },
      { type: "remove_workflow", workflowId: "wf-first" },
      { type: "add_workflow", workflow: cronWorkflow("wf-draft", "30 6 * * *") },
    );
    await p.secret("GITHUB_CLIENT_ID", "sec_draft_client");

    const plan = (await p.plan("production")).body;
    expect(plan.revision).toBe(preview.body.revision);
    expect(evolutionOf(plan.d1.pendingMigrations)).toEqual(["9004_add_column__notes_body.sql"]);
    expect(plan.d1.destructiveWarnings).toEqual([]);
    expect(plan.cronTriggers.nextCrons).toEqual(["* * * * *"]);
    expect(plan.workflows.map((w: { workflowName: string }) => w.workflowName)).toEqual(["wf-first"]);
    expect(plan.secrets.find((s: { name: string }) => s.name === "GITHUB_CLIENT_ID").ref).toBe("sec_github_client_id");
    expect(plan.headRevision).toBeGreaterThan(preview.body.revision);

    const promoted = await p.send("production", "promote");
    expect(promoted.status).toBe(200);
    expect(evolutionOf(promoted.body.plan.d1.pendingMigrations)).toEqual(["9004_add_column__notes_body.sql"]);
    const { rev, buildHash, state } = await p.recorded("production");
    const onPreview = await p.recorded("preview");
    expect({ rev, buildHash }).toEqual({ rev: preview.body.revision, buildHash: preview.body.buildHash });
    expect(fieldsOf(state)).toEqual(["title", "body"]);
    expect(state.graphs).toEqual(onPreview.state.graphs);
    expect(state.cronTriggers).toEqual(["* * * * *"]);
    expect(evolutionOf(state.appliedMigrations)).toEqual(["9004_add_column__notes_body.sql"]);
  });
});

describe("a move from the sandbox after the blueprint was edited", () => {
  it("plans and records the sandbox's revision on both environments", async () => {
    const p = await startProject("moves-sandbox");
    await p.edit({ type: "enable_brick", brickId: "cron-alarms", config: {} }); // the app's one cron (a step's own cron is none, story 14.54)
    const sandbox = await p.ok(`/api/projects/${p.project}/sandbox/deploy`, {});
    await p.edit({ type: "update_entity", entity: notes("title", "body") });
    expect((await p.ship("preview")).status).toBe(200); // Preview is ahead of the sandbox, with a column the sandbox lacks
    await p.edit(
      { type: "update_entity", entity: notes("draft_only") },
      { type: "remove_workflow", workflowId: "wf-first" },
      { type: "remove_brick", brickId: "cron-alarms" },
    );

    // Going back to the sandbox's fields deletes "body" on Preview, so it is confirmed by name (story 14.44).
    const confirmed = { confirmDestructive: true, confirmedMigrationNames: ["9002_drop_column__notes_body.sql"] };
    const moved = await p.call(`/api/projects/${p.project}/sandbox/promote-to-byoc`, { deployProduction: true, ...confirmed });
    expect(moved.status, JSON.stringify(moved.body?.error)).toBe(200);
    for (const envName of ["preview", "production"]) {
      const { rev, buildHash, state } = await p.recorded(envName);
      expect({ rev, buildHash }).toEqual({ rev: sandbox.revision, buildHash: sandbox.buildHash });
      expect(fieldsOf(state)).toEqual(["title"]);
      expect(Object.keys(state.graphs)).toEqual(["wf-first"]);
      expect(state.cronTriggers).toEqual(["* * * * *"]);
    }
  });
});

describe("Production's checks", () => {
  it("look at the build that ships: a stub identity on Preview stays blocked when only the draft has a real one", async () => {
    const p = await startProject("stub-on-preview");
    await p.edit({ type: "set_identity", identity: "stub" });
    expect((await p.ship("preview")).status).toBe(200);
    await p.edit({ type: "set_identity", identity: "core-auth" });
    const refused = await p.send("production", "promote");
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("PRODUCTION_IDENTITY_STUB_FORBIDDEN");
    expect((await p.recorded("production")).buildHash).toBeNull();
    expect((await p.ship("preview")).status).toBe(200);
    expect((await p.ship("production")).status).toBe(200);
  });
});

describe("a promotion that removes the last cron", () => {
  it("removes it from the app in Cloudflare", async () => {
    const p = await startProject("last-cron");
    await p.edit({ type: "enable_brick", brickId: "cron-alarms", config: {} });
    await p.ship("preview");
    await p.ship("production");
    const { accountId } = (await p.plan("production")).body.target;
    const fake = getStudioFakeControlPlane(accountId, TEST_ENV);
    const put = vi.spyOn(fake, "putCronTriggers");
    await p.edit({ type: "remove_brick", brickId: "cron-alarms" }, { type: "update_entity", entity: notes("title", "body") });
    expect((await p.ship("preview")).status).toBe(200);
    expect((await p.ship("production")).status).toBe(200);
    expect(put.mock.calls.map((c) => c[3])).toEqual([[], []]);
  });
});

describe("a record an older Studio left", () => {
  it("doesn't ask to drop a draft's field that never was in Production's table", async () => {
    const p = await startProject("older-record");
    await p.ship("preview");
    await p.ship("production");
    const { state } = await p.recorded("production");
    state.entities[0].fields.push({ name: "body", type: "text" });
    await studioDb
      .prepare("UPDATE project_environments SET deployed_state_json = ? WHERE project_id = ? AND env_name = 'production'")
      .bind(JSON.stringify(state), p.project)
      .run();
    expect((await p.plan("production")).body.d1.pendingMigrations).toEqual([]);
    expect((await p.send("production", "promote")).status).toBe(200);
    expect(fieldsOf((await p.recorded("production")).state)).toEqual(["title"]);
  });

  it("a field that was added there still asks before it is dropped", async () => {
    const p = await startProject("real-drop");
    await p.ship("preview");
    await p.ship("production");
    await p.edit({ type: "update_entity", entity: notes("title", "body") });
    await p.ship("preview");
    await p.ship("production");
    await p.edit({ type: "update_entity", entity: notes("title") });
    await p.ship("preview");
    const refused = await p.send("production", "promote");
    expect(refused.status).toBe(422);
    expect(refused.body.error.requiredMigrationNames).toEqual(["9002_drop_column__notes_body.sql"]);
  });
});

describe("an agent's promotion", () => {
  it("keeps its approval while only the draft changes, and needs a new one when Preview does", async () => {
    const p = await startProject("agent");
    await p.ship("preview");
    const { token } = await p.ok(`/api/orgs/${p.orgId}/mcp-tokens`, { clientName: "agent", projectId: p.project, scopes: ["read", "edit", "deploy"] });
    const promote = (body: object = {}) => p.call(`/api/projects/${p.project}/environments/production/promote`, body, token);
    const approve = async () => {
      const asked = await promote();
      const approvalId = asked.body.error?.approvalId ?? asked.body.approval?.id ?? asked.body.approvalId;
      expect(approvalId, JSON.stringify(asked.body)).toBeTruthy();
      await p.ok(`/api/projects/${p.project}/approvals/${approvalId}/approve`, {});
      return approvalId as string;
    };
    const first = await approve();
    await p.edit({ type: "update_entity", entity: notes("title", "body") });
    await p.ship("preview");
    expect((await promote({ approvalId: first })).status).not.toBe(200);
    const second = await approve();
    await p.edit({ type: "update_entity", entity: notes("draft_only") });
    const promoted = await promote({ approvalId: second });
    expect(promoted.status, JSON.stringify(promoted.body?.error)).toBe(200);
    expect(fieldsOf((await p.recorded("production")).state)).toEqual(["title", "body"]);
  });
});

describe("when the revision Preview's build was made from can't be used", () => {
  const onPreview = (set: string) => (id: string) =>
    studioDb.prepare(`UPDATE project_environments SET ${set} WHERE project_id = ? AND env_name = 'preview'`).bind(id).run();
  const cases: Array<[string, (project: string) => Promise<unknown>]> = [
    ["the build is of other content", (id) => studioDb.prepare("UPDATE builds SET semantic_hash = 'other' WHERE project_id = ?").bind(id).run()],
    ["the revision isn't kept", onPreview("deployed_rev = 9999")],
    ["Preview has no revision on record", onPreview("deployed_rev = NULL")],
  ];
  it.each(cases)("%s: the plan and the promotion are refused, and Production stays as it was", async (_name, damage) => {
    const p = await startProject("unreadable");
    expect((await p.ship("preview")).status).toBe(200);
    expect((await p.ship("production")).status).toBe(200);
    await p.edit({ type: "update_entity", entity: notes("title", "body") });
    const before = await p.recorded("production");
    await damage(p.project);
    for (const answer of [await p.plan("production"), await p.send("production", "promote")]) {
      expect(answer.status).toBe(409);
      expect(answer.body.error.code).toBe("PROMOTED_REVISION_UNREADABLE");
      expect(answer.body.error.message).toContain("Deploy Preview again");
    }
    expect(await p.recorded("production")).toEqual(before);
    // The way out works: a deploy of Preview, also when nothing else changed since.
    expect((await p.ship("preview")).status).toBe(200);
    expect((await p.ship("production")).status).toBe(200);
    expect(fieldsOf((await p.recorded("production")).state)).toEqual(["title", "body"]);
  });

  it("the build is gone: refused, and the draft is not shipped in its place", async () => {
    const p = await startProject("build-gone");
    const preview = await p.ship("preview");
    await p.edit({ type: "update_entity", entity: notes("title", "body") });
    await studioDb.prepare("DELETE FROM builds WHERE build_hash = ?").bind(preview.body.buildHash).run();
    const refused = await p.send("production", "promote");
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("PROMOTED_REVISION_UNREADABLE");
    expect((await p.recorded("production")).buildHash).toBeNull();
  });

  it("a later revision that gave the same build doesn't get in the way", async () => {
    const p = await startProject("same-build");
    const first = await p.ship("preview");
    await p.edit({ type: "update_entity", entity: notes("title", "body") });
    await p.edit({ type: "update_entity", entity: notes("title") });
    expect((await p.plan("preview")).status).toBe(200); // builds the same content again, for a later revision
    const promoted = await p.ship("production");
    expect(promoted.status).toBe(200);
    expect(promoted.body).toMatchObject({ revision: first.body.revision, buildHash: first.body.buildHash });
  });
});
