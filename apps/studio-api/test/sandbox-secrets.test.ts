// Story 14.15: which secrets a sandbox deploy checks, hands over and leaves out.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { upsertSealedConnection } from "@tangebricks/runtime";
import { resetStudioDeployTestState } from "../src/index.ts";
import { connectionKeyOf } from "../src/root-keys.ts";
import { defaultSandboxIdFor } from "../src/project-purge.ts";
import { getStudioSandboxPlatform } from "../src/studio-sandbox-platform.ts";
import { TEST_ENV, startProject, studioDb } from "./promotion-harness.ts";

beforeEach(() => resetStudioDeployTestState());
afterEach(() => vi.restoreAllMocks());

type Project = Awaited<ReturnType<typeof startProject>>;
const LIVE = "sk_live_0123456789abcdef";
const TESTING = "sk_test_0123456789abcdef";
const deploy = (p: Project, body: object = {}, as?: string) => p.call(`/api/projects/${p.project}/sandbox/deploy`, body, as);
const save = (p: Project, ref: string, value: string, envScope?: string) =>
  p.ok(`/api/projects/${p.project}/secrets`, { ref, label: "Stripe key", appOrBrick: "stripe", value, ...(envScope ? { envScope } : {}) });
/** What the sandbox holds, by name. */
const heldBy = (sandboxId: string) => getStudioSandboxPlatform().getWorker("px-sandboxes", sandboxId)!.secrets;
const connect = (p: Project, ref: string, value: string, envName: "preview" | "production") =>
  upsertSealedConnection(
    studioDb,
    { ref, projectId: p.project, envName, app: "stripe", authType: "api-key", label: "Stripe", scopes: [], credentials: { apiKey: value, token: value } },
    connectionKeyOf(TEST_ENV)!,
  );

describe("a live payment key", () => {
  it("saved for production only stays out of the sandbox and does not stop its deploy", async () => {
    const p = await startProject("live-prod");
    await save(p, "sec_stripe_live", LIVE, "production");
    const done = await deploy(p);
    expect(done.status, JSON.stringify(done.body).slice(0, 300)).toBe(200);
    expect(done.body.secretsLeftOut).toEqual([{ ref: "sec_stripe_live", savedFor: "production" }]);
    const held = heldBy(done.body.sandboxId);
    expect(held).not.toHaveProperty("sec_stripe_live");
    expect(JSON.stringify(held)).not.toContain(LIVE);
    expect(JSON.stringify(done.body)).not.toContain(LIVE);
  });

  it.each([undefined, "all", "preview", "sandbox"])("that the sandbox would get is refused: saved for %s", async (scope) => {
    const p = await startProject("live-served");
    // A key saved for the sandbox is refused when it is saved already: the row is then as an older Studio left it.
    await save(p, "sec_stripe_live", LIVE, scope === "sandbox" ? "production" : scope);
    if (scope === "sandbox") await studioDb.prepare("UPDATE studio_secret_vault SET env_scope = 'sandbox' WHERE project_id = ?").bind(p.project).run();
    const refused = await deploy(p);
    expect([refused.status, refused.body.error?.code]).toEqual([403, "SANDBOX_LIVE_PAYMENTS_BLOCKED"]);
    expect(getStudioSandboxPlatform().getWorker("px-sandboxes", defaultSandboxIdFor(p.project))).toBeNull();
  });

  it("can't be saved while the first sandbox is being deployed", async () => {
    const p = await startProject("live-while-deploying");
    const running = (startedAt: number) =>
      studioDb
        .prepare(
          "INSERT OR REPLACE INTO sandbox_deploys (deploy_id, project_id, sandbox_id, env_name, status, started_at) VALUES (?, ?, ?, 'preview', 'running', ?)",
        )
        .bind(`sbxdep_${p.project}`, p.project, defaultSandboxIdFor(p.project), new Date(startedAt).toISOString())
        .run();
    const attempt = () => p.call(`/api/projects/${p.project}/secrets`, { ref: "sec_live", label: "Stripe key", appOrBrick: "stripe", value: LIVE });
    await running(Date.now());
    const refused = await attempt();
    expect([refused.status, refused.body.error?.code]).toEqual([403, "SANDBOX_LIVE_PAYMENTS_BLOCKED"]);
    // One that was cut off long ago holds nothing up.
    await running(Date.now() - 10 * 60_000);
    expect((await attempt()).status).toBeLessThan(300);
  });

  it("in the request is refused, also under the name of a production secret", async () => {
    const p = await startProject("live-request");
    await save(p, "sec_stripe_live", LIVE, "production");
    for (const secrets of [{ STRIPE_SECRET_KEY: LIVE }, { sec_stripe_live: LIVE }]) {
      const refused = await deploy(p, { secrets });
      expect([refused.status, refused.body.error?.code]).toEqual([403, "SANDBOX_LIVE_PAYMENTS_BLOCKED"]);
    }
  });

  it("in a connection is refused when runs on the sandbox's data would use it, and only then", async () => {
    const p = await startProject("live-connection");
    await connect(p, "conn_stripe_prod", LIVE, "production");
    expect((await deploy(p)).status).toBe(200);
    await connect(p, "conn_stripe", LIVE, "preview");
    const refused = await deploy(p);
    expect([refused.status, refused.body.error?.code]).toEqual([403, "SANDBOX_LIVE_PAYMENTS_BLOCKED"]);
    expect(JSON.stringify(refused.body)).not.toContain(LIVE);
    await connect(p, "conn_stripe", TESTING, "preview");
    expect((await deploy(p)).status).toBe(200);
  });
});

describe("a live payment key saved for production only, while a sandbox is active", () => {
  /** Where the value could come from for the sandbox or a run on its data: what both ask for, and what they are given. */
  const reaches = async (p: Project, sandboxId: string) => {
    const again = await deploy(p);
    expect(again.status, JSON.stringify(again.body).slice(0, 300)).toBe(200);
    const row = await studioDb.prepare("SELECT env_name FROM px_connections WHERE project_id = ? AND ref = 'sec_pay'").bind(p.project).first();
    expect(row).toEqual({ env_name: "production" });
    const vault = await studioDb.prepare("SELECT env_scope FROM studio_secret_vault WHERE project_id = ? AND ref = 'sec_pay'").bind(p.project).first();
    if (vault) expect(vault).toEqual({ env_scope: "production" });
    return JSON.stringify([heldBy(sandboxId), again.body]);
  };
  const saves = {
    secrets: (envScope?: string, value = LIVE, more: object = {}) => ({ ref: "sec_pay", label: "Stripe key", appOrBrick: "stripe", value, ...(envScope ? { envScope } : {}), ...more }), // prettier-ignore
    connections: (envScope?: string, value = LIVE, more: object = {}) => ({ ref: "sec_pay", app: "stripe", authType: "apiKey", value, ...(envScope ? { envScope } : {}), ...more }), // prettier-ignore
  };

  it.each(["secrets", "connections"] as const)("is saved through %s and stays out; no route then takes it anywhere else", async (route) => {
    const p = await startProject("live-kept");
    const { sandboxId } = (await deploy(p)).body;
    const save = (body: object, to: string = route) => p.call(`/api/projects/${p.project}/${to}`, body);
    const isRefused = (answer: Awaited<ReturnType<typeof save>>) =>
      expect([answer.status, answer.body.error?.code]).toEqual([403, "SANDBOX_LIVE_PAYMENTS_BLOCKED"]);
    for (const scope of [undefined, "all", "preview", "sandbox"]) isRefused(await save(saves[route](scope)));
    for (const scope of ["production", " Production "]) expect((await save(saves[route](scope))).status).toBe(200);
    expect(await reaches(p, sandboxId)).not.toContain(LIVE);
    // Another scope, by either route, needs the value again and is refused with it; without it nothing changes.
    for (const to of ["secrets", "connections"] as const) {
      for (const scope of ["all", "preview", "sandbox"]) {
        isRefused(await save(saves[to](scope), to));
        expect((await save(saves[to](scope, undefined, { value: undefined, label: "Renamed" }), to)).status).toBe(422);
      }
    }
    expect(await reaches(p, sandboxId)).not.toContain(LIVE);
    // A new name and a new value keep the scope when they name none.
    const next = `${LIVE}9`;
    for (const to of ["secrets", "connections"] as const) expect((await save(saves[to](undefined, next, { label: "Renamed" }), to)).status).toBe(200);
    expect((await p.call(`/api/projects/${p.project}/connections/sec_pay/reauthorize`, { value: LIVE })).status).toBe(200);
    expect(await reaches(p, sandboxId)).not.toContain(LIVE);
    // A test key may go anywhere, and then the ref takes no live one without its scope.
    expect((await save(saves[route]("all", TESTING))).status).toBe(200);
    isRefused(await save(saves[route](undefined)));
  });
});

/** What happens to a project while its sandbox deploy runs: right after the deploy has read the sandbox. */
const whileDeploying = (then: () => Promise<unknown>) => {
  const platform = getStudioSandboxPlatform();
  const getWorker = platform.getWorker.bind(platform);
  vi.spyOn(platform, "getWorker").mockImplementationOnce((async (...args: Parameters<typeof getWorker>) => {
    const found = getWorker(...args);
    await then();
    return found;
  }) as never);
  return platform;
};
const suspend = (p: Project) =>
  studioDb
    .prepare("INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES ('organization', ?, 'test', ?, 'operator')")
    .bind(p.orgId, new Date().toISOString())
    .run();
const WF_TWO = { type: "add_workflow", workflow: { id: "wf-two", name: "Two", nodes: [{ id: "n1", type: "core.webhook", label: "Start", data: { method: "post" } }], edges: [] } }; // prettier-ignore

describe("a sandbox deploy that changes only workflows", () => {
  it("writes nothing for an organization suspended while it ran", async () => {
    const p = await startProject("graphs-suspended");
    const first = (await deploy(p)).body;
    await p.edit(WF_TWO);
    const platform = whileDeploying(() => suspend(p));
    const put = vi.spyOn(platform, "putStoredGraph");
    const refused = await deploy(p);
    expect([refused.status, refused.body.error?.code]).toEqual([403, "DEPLOY_SUSPENDED"]);
    expect(put).not.toHaveBeenCalled();
    expect(platform.getWorker("px-sandboxes", first.sandboxId)!.graphHash).toBe(first.graphHash);
    await studioDb.prepare("DELETE FROM studio_suspensions WHERE id = ?").bind(p.orgId).run();
    const done = await deploy(p);
    expect(done.body.deployment?.action, JSON.stringify(done.body).slice(0, 300)).toBe("hot_apply_graphs");
    expect(put).toHaveBeenCalled();
  });

  it("writes nothing for a project deleted while it ran", async () => {
    const p = await startProject("graphs-deleted");
    await deploy(p);
    await p.edit(WF_TWO);
    const platform = whileDeploying(() => studioDb.prepare("DELETE FROM projects WHERE project_id = ?").bind(p.project).run());
    const put = vi.spyOn(platform, "putStoredGraph");
    const refused = await deploy(p);
    expect([refused.status, refused.body.error?.code]).toEqual([404, "PROJECT_NOT_FOUND"]);
    expect(put).not.toHaveBeenCalled();
  });
});

it("a first sandbox deploy makes no database for an organization suspended while it ran", async () => {
  const p = await startProject("first-suspended");
  const platform = whileDeploying(() => suspend(p));
  const made = vi.spyOn(platform, "ensureDatabase");
  expect((await deploy(p)).body.error?.code).toBe("DEPLOY_SUSPENDED");
  expect(made).not.toHaveBeenCalled();
});

describe("a secret that is new or changed, when the build is the same", () => {
  it("is in the sandbox after the next deploy, and a deploy without one changes nothing", async () => {
    const p = await startProject("secret-later");
    const first = (await deploy(p, { secrets: { OPENAI_API_KEY: "value-one" } })).body;
    await save(p, "sec_added_later", TESTING);
    const second = await deploy(p, { secrets: { OPENAI_API_KEY: "value-two" } });
    expect(second.status, JSON.stringify(second.body).slice(0, 300)).toBe(200);
    expect(second.body.buildHash).toBe(first.buildHash);
    expect(heldBy(first.sandboxId)).toMatchObject({ OPENAI_API_KEY: "value-two", sec_added_later: "sealed:sec_added_later" });
    expect(second.body.deployment).toMatchObject({ action: "update", noChanges: false, changes: 2 });
    expect(JSON.stringify(second.body)).not.toContain("value-two");
    const third = (await deploy(p, { secrets: { OPENAI_API_KEY: "value-two" } })).body;
    expect(third.deployment).toMatchObject({ action: "noop", noChanges: true, changes: 0 });
  });

  it("also comes with a deploy that changes only workflows", async () => {
    const p = await startProject("secret-graphs");
    const { sandboxId } = (await deploy(p, { secrets: { OPENAI_API_KEY: "value-one" } })).body;
    await p.edit({ type: "add_workflow", workflow: { id: "wf-two", name: "Two", nodes: [{ id: "n1", type: "core.webhook", label: "Start", data: { method: "post" } }], edges: [] } }); // prettier-ignore
    await save(p, "sec_added_later", TESTING);
    expect((await deploy(p, { secrets: { OPENAI_API_KEY: "value-two" } })).status).toBe(200);
    expect(heldBy(sandboxId)).toMatchObject({ OPENAI_API_KEY: "value-two", sec_added_later: "sealed:sec_added_later" });
  });

  it("that can't be set leaves the workflows as they were", async () => {
    const p = await startProject("secret-graphs-fail");
    const first = (await deploy(p, { secrets: { OPENAI_API_KEY: "value-one" } })).body;
    const platform = getStudioSandboxPlatform();
    const was = platform.getWorker("px-sandboxes", first.sandboxId)!.graphHash;
    await p.edit({ type: "add_workflow", workflow: { id: "wf-two", name: "Two", nodes: [{ id: "n1", type: "core.webhook", label: "Start", data: { method: "post" } }], edges: [] } }); // prettier-ignore
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(platform, "putSecret").mockImplementationOnce(() => {
      throw new Error("no answer");
    });
    expect((await deploy(p, { secrets: { OPENAI_API_KEY: "value-two" } })).status).toBeGreaterThanOrEqual(500);
    expect(platform.getWorker("px-sandboxes", first.sandboxId)!.graphHash).toBe(was);
    expect((await deploy(p, { secrets: { OPENAI_API_KEY: "value-two" } })).status).toBe(200);
    expect(platform.getWorker("px-sandboxes", first.sandboxId)!.graphHash).not.toBe(was);
  });
});

it("a stored secret that can't be read is named in the answer and in the build's step", async () => {
  const p = await startProject("secret-unreadable");
  await save(p, "sec_broken", TESTING);
  await studioDb.prepare("UPDATE studio_secret_vault SET ciphertext_b64 = 'AAAA' WHERE project_id = ? AND ref = 'sec_broken'").bind(p.project).run();
  const done = await deploy(p);
  expect(done.status, JSON.stringify(done.body).slice(0, 300)).toBe(200);
  expect(done.body.secretsLeftOut).toEqual([{ ref: "sec_broken", savedFor: "all", unreadable: true }]);
  expect(heldBy(done.body.sandboxId)).not.toHaveProperty("sec_broken");
  const { sandbox } = await p.ok(`/api/projects/${p.project}/sandbox`);
  expect(JSON.stringify(sandbox)).not.toContain(TESTING);
});

describe("when the project's blueprint can't be read", () => {
  it.each(["an error", "no answer"])("the sandbox deploy, the environments and the drift check say so: %s", async (how) => {
    const p = await startProject("state-unread");
    expect((await deploy(p)).status).toBe(200);
    const real = TEST_ENV.BLUEPRINT_DO;
    const stub = {
      fetch: async () => {
        if (how === "no answer") throw new Error("Network connection lost");
        return Response.json({ error: { code: "INTERNAL", message: "no" } }, { status: 500 });
      },
    };
    TEST_ENV.BLUEPRINT_DO = new Proxy(real, { get: (t, k) => (k === "get" || k === "getByName" ? () => stub : (t as any)[k].bind(t)) });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const answers = [
        await deploy(p),
        await p.call(`/api/projects/${p.project}/environments`),
        await p.call(`/api/projects/${p.project}/environments/preview/check-drift`, {}),
      ];
      for (const answer of answers) expect([answer.status, answer.body?.error?.code]).toEqual([503, "PROJECT_STATE_UNAVAILABLE"]);
    } finally {
      TEST_ENV.BLUEPRINT_DO = real;
    }
    // The refused deploy holds nothing back.
    expect((await deploy(p)).status).toBe(200);
  });
});

it("a drift check whose body can't be read is refused, after the access check", async () => {
  const p = await startProject("drift-body");
  const url = `/api/projects/${p.project}/environments/preview/check-drift`;
  const bad = await p.call(url, { simulateOutOfBand: { workerHash: 5 } });
  expect([bad.status, bad.body.error?.code]).toEqual([400, "INVALID_DEPLOY_BODY"]);
  expect((await p.call(url, { simulateOutOfBand: { workerHash: 5 } }, "nobody")).status).toBe(401);
  expect((await p.call(url, {})).status).toBe(200);
});
