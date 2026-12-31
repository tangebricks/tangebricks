// Story 14.15, part 13: a move from the sandbox makes the secrets Studio can make and stops for the ones it can't, by the rules
// of a deploy and a promotion, and ships exactly the sandbox's build.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { resetStudioDeployTestState } from "../src/index.ts";
import { decryptSecretValue } from "../src/secrets-vault.ts";
import { withDatabase } from "./deploy-database.ts";
import { TEST_ENV, cronWorkflow, notes, studioDb } from "./promotion-harness.ts";

type World = Awaited<ReturnType<typeof withDatabase>>;
const REF = "sec_better_auth_secret";

beforeEach(async () => {
  vi.restoreAllMocks();
  resetStudioDeployTestState();
  await applyMigration(studioDb, approvalsSql);
});

const forget = async (t: World, name: string) => {
  await t.p.edit({ type: "unbind_secret_ref", targetKind: "brick", targetId: "core-auth", secretName: name });
  await studioDb.prepare("DELETE FROM studio_secret_vault WHERE project_id = ? AND label = ?").bind(t.p.project, name).run();
};
/** A project whose sandbox runs, and nobody saved a session secret for it. */
async function world(name: string) {
  const t = await withDatabase(name);
  await forget(t, "BETTER_AUTH_SECRET");
  const sandbox = await t.p.ok(`/api/projects/${t.p.project}/sandbox/deploy`, {});
  const uploadScript = t.fake.putScript.bind(t.fake);
  const upload = vi.spyOn(t.fake, "putScript");
  /** The secrets each Worker was given: its name, the secret's and the vault row it came from. */
  const given: Array<{ script: string; name: string; from: string }> = [];
  const put = t.fake.putScriptSecret.bind(t.fake);
  vi.spyOn(t.fake, "putScriptSecret").mockImplementation(async (account, token, script, name, value) => {
    given.push({ script, name, from: value });
    return put(account, token, script, name, value);
  });
  const move = (body: object = {}, as?: string) => t.p.call(`/api/projects/${t.p.project}/sandbox/promote-to-byoc`, body, as);
  const state = async () => (await t.p.call(`/api/projects/${t.p.project}`)).body;
  const session = () => given.filter((g) => g.name === "BETTER_AUTH_SECRET");
  return { ...t, sandbox, upload, uploadScript, session, move, state };
}
const row = (project: string) =>
  studioDb
    .prepare("SELECT ciphertext_b64, iv_b64, env_scope, key_hint FROM studio_secret_vault WHERE project_id = ? AND ref = ?")
    .bind(project, REF)
    .first<{ ciphertext_b64: string; iv_b64: string; env_scope: string; key_hint: string }>();
const agentOf = async (t: World) =>
  (await t.p.ok(`/api/orgs/${t.p.orgId}/mcp-tokens`, { clientName: "agent", projectId: t.p.project, scopes: ["read", "edit", "deploy"] })).token as string;
const approve = (t: World, id: string) => t.p.ok(`/api/projects/${t.p.project}/approvals/${id}/approve`, {});

describe("a move and the secrets Studio makes", () => {
  it("both environments get the session secret, the sandbox's build ships, and the draft binds the secret", async () => {
    const w = await world("move-makes");
    const answer = await w.move({ deployProduction: true });
    expect(answer.status, JSON.stringify(answer.body).slice(0, 600)).toBe(200);
    expect(w.session().map((g) => [g.script.replace(w.p.project, "app"), g.from])).toEqual([
      ["px-app-preview", `sealed:${REF}`],
      ["px-app-production", `sealed:${REF}`],
    ]);

    for (const envName of ["preview", "production"]) {
      expect(await w.p.recorded(envName)).toMatchObject({ rev: w.sandbox.revision, buildHash: w.sandbox.buildHash });
    }
    const { state, revision } = await w.state();
    expect(state.secretRefs).toContainEqual(expect.objectContaining({ targetId: "core-auth", secretName: "BETTER_AUTH_SECRET", ref: REF }));
    expect(revision).toBe(w.sandbox.revision + 1);

    const stored = (await row(w.p.project))!;
    expect(stored).toMatchObject({ env_scope: "preview", key_hint: "generated" });
    const value = await decryptSecretValue(stored.ciphertext_b64, stored.iv_b64, TEST_ENV.PX_VAULT_KEY);
    const audit = JSON.stringify((await studioDb.prepare("SELECT * FROM studio_audit_logs WHERE project_id = ?").bind(w.p.project).all()).results);
    expect(audit).toContain("secret.generate");
    expect(audit).not.toContain(value);
    expect(JSON.stringify(answer.body)).not.toContain(value);
  });

  it("the next deploy and promotion use the same value", async () => {
    const w = await world("move-then-deploy");
    expect((await w.move({ deployProduction: true })).status).toBe(200);
    const before = await row(w.p.project);
    await w.p.edit({ type: "add_workflow", workflow: cronWorkflow("wf-next", "0 6 * * *") });
    for (const envName of ["preview", "production"] as const) {
      const shipped = await w.p.ship(envName);
      expect(shipped.status, JSON.stringify(shipped.body).slice(0, 400)).toBe(200);
    }
    expect(await row(w.p.project)).toEqual(before);
    expect(new Set(w.session().map((g) => g.from))).toEqual(new Set([`sealed:${REF}`]));
  });

  it("a move that failed at the upload works when it is tried again, with the same value", async () => {
    const w = await world("move-again");
    w.upload.mockRejectedValueOnce(new Error("upload failed"));
    expect((await w.move()).status).toBeGreaterThanOrEqual(400);
    const before = await row(w.p.project);
    expect(before).not.toBeNull();
    const again = await w.move();
    expect(again.status, JSON.stringify(again.body).slice(0, 400)).toBe(200);
    expect(await row(w.p.project)).toEqual(before);
    expect(await w.p.recorded("preview")).toMatchObject({ rev: w.sandbox.revision, buildHash: w.sandbox.buildHash });
    expect((await w.state()).revision).toBe(w.sandbox.revision + 1);
  });

  it("one that stopped at Production works again too", async () => {
    const w = await world("move-again-production");
    w.upload.mockImplementationOnce(w.uploadScript).mockRejectedValueOnce(new Error("upload failed"));
    expect((await w.move({ deployProduction: true })).body.error.code).toBe("MOVE_STOPPED_AT_PRODUCTION");
    const again = await w.move({ deployProduction: true });
    expect(again.status, JSON.stringify(again.body).slice(0, 400)).toBe(200);
    expect(w.session().at(-1)).toMatchObject({ script: expect.stringContaining("production"), from: `sealed:${REF}` });
  });

  it("a draft that moved on keeps its own content: the sandbox's build ships, and only the secret is bound", async () => {
    const w = await world("move-draft");
    await w.p.edit({ type: "update_entity", entity: notes("title", "later") });
    expect((await w.move()).status).toBe(200);
    expect(await w.p.recorded("preview")).toMatchObject({ rev: w.sandbox.revision, buildHash: w.sandbox.buildHash });
    expect(await w.columns()).toEqual(["title"]);
    expect((await w.state()).state.entities[0].fields.map((f: { name: string }) => f.name)).toEqual(["title", "later"]);
  });

  it("a draft without the brick any more is not changed", async () => {
    const w = await world("move-no-brick");
    await w.p.edit({ type: "set_identity", identity: "stub" }, { type: "remove_brick", brickId: "core-auth" });
    const { revision } = await w.state();
    const answer = await w.move();
    expect(answer.status, JSON.stringify(answer.body).slice(0, 400)).toBe(200);
    expect(w.session()).toHaveLength(1);
    expect((await w.state()).revision).toBe(revision);
  });
});

describe("a move of an app with the stub identity, which trusts a request header", () => {
  it("to Production is refused as a promotion refuses it, with nothing written; to Preview it goes", async () => {
    const t = await withDatabase("move-stub");
    await t.p.edit({ type: "set_identity", identity: "stub" });
    await t.p.ok(`/api/projects/${t.p.project}/sandbox/deploy`, {});
    const from = t.fake.mutatingCalls.length;
    const move = (body: object) => t.p.call(`/api/projects/${t.p.project}/sandbox/promote-to-byoc`, body);
    const refused = await move({ deployProduction: true });
    expect(refused.status).toBe(422);
    expect(t.fake.mutatingCalls).toHaveLength(from);
    for (const envName of ["preview", "production"]) expect((await t.p.recorded(envName)).rev).toBeNull();

    expect((await move({})).status).toBe(200);
    const promotion = await t.p.send("production", "promote");
    expect(promotion.body.error.code).toBe("PRODUCTION_IDENTITY_STUB_FORBIDDEN");
    expect(refused.body.error).toEqual(promotion.body.error);
  });
});

describe("a move and the secrets Studio can't make", () => {
  it.each([
    ["preview", {}],
    ["preview, before production", { deployProduction: true }],
  ])("a missing one stops it as it stops a deploy, with nothing written: %s", async (_what, body) => {
    const t = await withDatabase("move-missing");
    await forget(t, "BETTER_AUTH_SECRET");
    await t.p.edit({ type: "enable_brick", brickId: "webhook-gateway", config: {} });
    await t.p.ok(`/api/projects/${t.p.project}/sandbox/deploy`, {});
    const deploy = await t.p.send("preview", "deploy");
    expect(deploy.body.error.code).toBe("MISSING_REQUIRED_SECRETS");
    const from = t.fake.mutatingCalls.length;
    const answer = await t.p.call(`/api/projects/${t.p.project}/sandbox/promote-to-byoc`, body);
    expect(answer.status).toBe(422);
    expect(answer.body.error).toEqual(deploy.body.error);
    expect(t.fake.mutatingCalls).toHaveLength(from);
    expect(await row(t.p.project)).toBeNull();
    expect((await t.p.recorded("preview")).rev).toBeNull();
  });

  it("one that is only saved for Preview and one only for Production are told apart", async () => {
    const w = await world("move-scope");
    await w.p.ok(`/api/projects/${w.p.project}/secrets`, { ref: REF, kind: "brick_secret", label: "BETTER_AUTH_SECRET", appOrBrick: "core-auth", value: "only-for-production-0123456789", envScope: "production" }); // prettier-ignore
    const answer = await w.move();
    expect(answer.body.error).toMatchObject({ code: "MISSING_REQUIRED_SECRETS", message: expect.stringContaining("for production only") });
    expect(w.upload).not.toHaveBeenCalled();
  });
});

describe("an agent's move", () => {
  it("its approval lists what is made and what Production gets, and allows that", async () => {
    const w = await world("move-agent");
    const agent = await agentOf(w);
    const asked = await w.move({ deployProduction: true }, agent);
    expect(asked.body.error.code, JSON.stringify(asked.body)).toBe("APPROVAL_REQUIRED");
    expect(asked.body.error.message).toContain("generate BETTER_AUTH_SECRET");
    expect(await row(w.p.project)).toBeNull();
    const { approval } = await approve(w, asked.body.error.approvalId);
    expect(approval.summary).toMatchObject({ generateSecrets: ["BETTER_AUTH_SECRET"], generate: ["generate BETTER_AUTH_SECRET"] });
    expect(approval.summary.secretsFromPreview).toContain("BETTER_AUTH_SECRET");
    const moved = await w.move({ deployProduction: true, approvalId: asked.body.error.approvalId }, agent);
    expect(moved.status, JSON.stringify(moved.body).slice(0, 400)).toBe(200);
    expect(w.session()).toHaveLength(2);
  });

  it("an approval given while the secret was there does not cover making one", async () => {
    const w = await world("move-agent-less");
    const agent = await agentOf(w);
    await w.p.secret("BETTER_AUTH_SECRET", REF);
    const asked = await w.move({}, agent);
    await approve(w, asked.body.error.approvalId);
    await forget(w, "BETTER_AUTH_SECRET");
    const refused = await w.move({ approvalId: asked.body.error.approvalId }, agent);
    expect(refused.body.error.code).toBe("APPROVAL_STALE");
    expect(await row(w.p.project)).toBeNull();
    expect(w.upload).not.toHaveBeenCalled();
  });
});
