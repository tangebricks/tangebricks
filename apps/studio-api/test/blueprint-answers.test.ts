// Story 14.15: what Studio answers when a project's blueprint can't be read, which workflow a rerun runs, and what a step is
// given of a connection that was saved while its run was going.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Like, Executor } from "@tangebricks/sdk";
import { upsertSealedConnection } from "@tangebricks/runtime";
import { createStudioApiApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { placeholderExecutors } from "./placeholder-executors.ts";
import { seedPreviewWorkspace } from "./preview-workspace-seed.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const CONN_KEY = "studio-test-blueprint-answers-conn-key-2026";
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_CONN_KEY: CONN_KEY,
};
const LIVE = ["sk", "live", "0123456789abcdef"].join("_");
const TESTING = LIVE.replace("live", "test");

/** The template of each step that ran, and what it was given of the connection, or why it got none. */
const ran: string[] = [];
const given: string[] = [];
/** How a step asks for the connection. */
let asked: string | { app: string } = "sec_pay";
/** What happens in the middle of a run: in the step "n_first". */
let meanwhile: (() => Promise<unknown>) | null = null;
const step =
  (name?: string): Executor =>
  async (ctx) => {
    const template = name ?? String((ctx as unknown as { data: { template: string } }).data.template);
    ran.push(template);
    if (template === "first") await meanwhile?.();
    given.push(
      await Promise.resolve()
        .then(() => ctx.connection!(asked) as Promise<unknown>)
        .then(
          (found) => JSON.stringify(found),
          (error: unknown) => String(error),
        ),
    );
    return { out: { done: true } };
  };
const app = createStudioApiApp({
  executors: new Map<string, Executor>([...placeholderExecutors, ["core.noop", step("first")], ["core.format_template", step()]]),
});

type World = { project: string; orgId: string; token: string };
type Answer = { status: number; text: string; body: Record<string, any> };
async function call(path: string, options: Partial<World> & { body?: unknown } = {}): Promise<Answer> {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.orgId) headers.set("x-org-id", options.orgId);
  const init = options.body === undefined ? {} : { method: "POST", body: JSON.stringify(options.body) };
  const res = await app.fetch(new Request(`https://example.test${path}`, { headers, ...init }), TEST_ENV);
  const text = await res.text();
  return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, any> };
}
const post = (w: World, path: string, body: object = {}) => call(`/api/projects/${w.project}/${path}`, { ...w, body });
const read = (w: World, path: string) => call(`/api/projects/${w.project}${path}`, w);
let opNo = 0;
async function change(w: World, ...ops: object[]): Promise<number> {
  const saved = await post(w, "ops", { ops: ops.map((op) => ({ opId: `op-${(opNo += 1)}`, ...op })) });
  expect(saved.status, saved.text).toBe(200);
  return saved.body.revision as number;
}

const node = (id: string, type: string, data: object) => ({ id, type, label: id, data });
const workflow = (id: string, second: string) => ({
  id,
  name: id,
  trigger: "core.webhook",
  nodes: [
    node("n_start", "core.webhook", { path: `/${id.replace("_", "-")}`, method: "post" }),
    node("n_first", "core.noop", {}),
    node("n_second", "core.format_template", { template: second }),
  ],
  edges: [
    { id: "e1", source: "n_start", target: "n_first" },
    { id: "e2", source: "n_first", target: "n_second" },
  ],
});
/** A project with one workflow, as its first version has it. */
async function world(): Promise<World & { first: number }> {
  const project = `ba-${crypto.randomUUID().slice(0, 8)}`;
  const signUp = await call("/api/auth/signup", { body: { email: `${project}@example.com`, password: "OwnerPassword123!", displayName: "Owner" } });
  const token = signUp.body.token as string;
  const orgId = (await call("/api/orgs", { token, body: { name: "Answers", slug: project } })).body.id as string;
  expect((await call(`/api/orgs/${orgId}/projects`, { token, orgId, body: { project } })).status).toBe(201);
  const w = { project, orgId, token };
  const first = await change(
    w,
    { type: "enable_brick", brickId: "multi-workspace", config: {} },
    { type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
    { type: "add_workflow", workflow: workflow("wf_main", "as it was") },
  );
  await seedPreviewWorkspace(db, project, "ws_run");
  return { ...w, first };
}
async function deployed(w: World): Promise<Answer> {
  const answer = await post(w, "sandbox/deploy");
  expect(answer.status, answer.text).toBe(200);
  return answer;
}
const edit = (w: World) => change(w, { type: "update_node", workflowId: "wf_main", nodeId: "n_second", data: { template: "as it is" } });
const run = (w: World, body: object = {}, id = "wf_main") => post(w, `workflows/${id}/runs`, body);
const runsOf = async (w: World) => (await db.prepare("SELECT COUNT(*) AS n FROM px_runs WHERE project_id = ?").bind(w.project).first<{ n: number }>())!.n;
const revisionOf = async (runId: string) =>
  (await db.prepare("SELECT revision FROM px_runs WHERE run_id = ?").bind(runId).first<{ revision: number }>())!.revision;

beforeEach(() => {
  ran.length = 0;
  given.length = 0;
  meanwhile = null;
  asked = "sec_pay";
});

/** Runs `inside` while the blueprint's answers to `which` are an error, or none at all. */
async function unreadable<T>(how: string, which: (url: string) => boolean, inside: () => Promise<T>): Promise<T> {
  const real = TEST_ENV.BLUEPRINT_DO;
  const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
  TEST_ENV.BLUEPRINT_DO = new Proxy(real, {
    get: (target, key) => {
      const value = (target as any)[key];
      if (key !== "get" && key !== "getByName") return typeof value === "function" ? value.bind(target) : value;
      return (...args: unknown[]) => {
        const stub = value.apply(target, args);
        return {
          fetch: async (url: string, init?: RequestInit) => {
            if (!which(String(url))) return stub.fetch(url, init);
            if (how === "no answer") throw new Error("Network connection lost");
            if (how === "no JSON") return new Response("<html>", { status: 200 });
            return Response.json({ error: { code: "INTERNAL", message: "no" } }, { status: 500 });
          },
        };
      };
    },
  });
  try {
    return await inside();
  } finally {
    TEST_ENV.BLUEPRINT_DO = real;
    said.mockRestore();
  }
}

describe("reading a project", () => {
  it.each(["an error", "no answer", "no JSON"])("says that it can't be read just now when the blueprint gives %s", async (how) => {
    const w = await world();
    const paths = {
      project: "",
      "project at a revision": `?revision=${w.first}`,
      revision: `/revisions/${w.first}`,
      revisions: "/revisions",
      diff: `/diff?from=0&to=${w.first}`,
      export: "/export",
      snapshots: "/snapshots",
      proposals: "/proposals",
      pins: "/workflows/wf_main/pins",
      activity: "/activity",
      openapi: `/openapi.json?rev=${w.first}`,
      run: "/runs/run_none",
    };
    for (const [name, path] of Object.entries(paths)) {
      const before = await read(w, path);
      expect([name, before.status], before.text).toEqual([name, name === "run" ? 404 : 200]);
    }
    await unreadable(
      how,
      () => true,
      async () => {
        for (const [name, path] of Object.entries(paths)) {
          const answer = await read(w, path);
          expect([name, answer.status, answer.body.error?.code], answer.text).toEqual([name, 503, "PROJECT_STATE_UNAVAILABLE"]);
        }
        const rerun = await post(w, "runs/run_none/rerun", { fromNodeId: "n_first" });
        expect([rerun.status, rerun.body.error?.code], rerun.text).toEqual([503, "PROJECT_STATE_UNAVAILABLE"]);
        const history = await call("/api/mcp", {
          ...w,
          body: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_history", arguments: { project: w.project } } },
        });
        expect([history.status, history.body.id, history.body.error?.data?.code], history.text).toEqual([503, 7, "PROJECT_STATE_UNAVAILABLE"]);
      },
    );
    // Half an activity list would look like a whole one.
    for (const part of ["/revisions?", "/proposals?"]) {
      const half = await unreadable(
        how,
        (url) => url.includes(part),
        () => read(w, "/activity"),
      );
      expect([part, half.status]).toEqual([part, 503]);
    }
  });

  it("an agent's change and its imports change nothing when the blueprint can't be read", async () => {
    const w = await world();
    const issued = await call(`/api/orgs/${w.orgId}/mcp-tokens`, {
      ...w,
      body: { clientName: "agent", projectId: w.project, scopes: ["read", "edit"] },
    });
    const agent = { ...w, token: issued.body.token as string };
    const bundle = (await read(w, "/export")).body;
    const op = { opId: "op-agent", type: "enable_brick", brickId: "dynamic-entities", config: {} };
    await unreadable(
      "an error",
      (url) => url.includes("/state?"),
      async () => {
        for (const [path, body] of [
          ["ops", { ops: [op], mode: "apply" }],
          ["import", { bundle, mode: "replace" }],
          ["integrations/import/preview", { app: "weather", source: { kind: "url", url: "https://specs.example/weather.yaml" } }],
        ] as const) {
          const answer = await post(agent, path, body);
          expect([path, answer.status, answer.body.error?.code], answer.text).toEqual([path, 503, "PROJECT_STATE_UNAVAILABLE"]);
        }
      },
    );
    expect((await read(w, "")).body.revision).toBe(w.first);
  });

  it("answers 404 for an unknown project and for a revision that is not kept, and 400 for one that is no number", async () => {
    const w = await world();
    for (const path of ["?revision=999", "/revisions/999", "/openapi.json?rev=999", "/export?revision=999", "/diff?from=0&to=999"]) {
      const answer = await read(w, path);
      expect([path, answer.status, answer.body.error?.code], answer.text).toEqual([path, 404, "REVISION_NOT_FOUND"]);
    }
    for (const path of ["?revision=x", "/revisions/x", "/openapi.json?rev=x"]) {
      const answer = await read(w, path);
      expect([path, answer.status, answer.body.error?.code], answer.text).toEqual([path, 400, "INVALID_REVISION"]);
    }
    const none = { ...w, project: `${w.project}-none` };
    for (const path of ["", "/revisions/1"]) expect((await read(none, path)).status).toBe(404);
  });
});

describe("a rerun of the revision a run ran", () => {
  const asItRan = { fromNodeId: "n_second", useCurrentDraftRev: false };

  it("runs that revision while it is kept, and the draft when it is asked for that", async () => {
    const w = await world();
    await deployed(w);
    const source = await run(w);
    expect(source.body.runStatus, source.text).toBe("succeeded");
    await edit(w);
    ran.length = 0;
    const same = await post(w, `runs/${source.body.runId}/rerun`, asItRan);
    expect([same.body.runStatus, ...ran], same.text).toEqual(["succeeded", "as it was"]);
    expect(await revisionOf(same.body.runId)).toBe(w.first);
    ran.length = 0;
    const draft = await post(w, `runs/${source.body.runId}/rerun`, { fromNodeId: "n_second" });
    expect([draft.body.runStatus, ...ran], draft.text).toEqual(["succeeded", "as it is"]);
  });

  it.each([
    ["is not kept any more", 999],
    ["was not recorded", 0],
  ])("runs nothing when that revision %s", async (_why, revision) => {
    const w = await world();
    await deployed(w);
    const source = await run(w);
    await edit(w);
    await db.prepare("UPDATE px_runs SET revision = ? WHERE run_id = ?").bind(revision, source.body.runId).run();
    ran.length = 0;
    const before = await runsOf(w);
    const refused = await post(w, `runs/${source.body.runId}/rerun`, asItRan);
    expect([refused.status, refused.body.error?.code], refused.text).toEqual([409, "RUN_REVISION_NOT_KEPT"]);
    expect(refused.body.error.message).toContain("Nothing was run");
    expect([ran, await runsOf(w)]).toEqual([[], before]);
    // The draft still runs for somebody who asks for it.
    expect((await post(w, `runs/${source.body.runId}/rerun`, { fromNodeId: "n_second" })).body.runStatus).toBe("succeeded");
  });

  it("runs nothing when that revision has no such workflow, also when the draft has one", async () => {
    const w = await world();
    await deployed(w);
    await change(w, { type: "add_workflow", workflow: workflow("wf_later", "later") });
    const source = await run(w, {}, "wf_later");
    expect(source.body.runStatus, source.text).toBe("succeeded");
    await db.prepare("UPDATE px_runs SET revision = ? WHERE run_id = ?").bind(w.first, source.body.runId).run();
    ran.length = 0;
    const refused = await post(w, `runs/${source.body.runId}/rerun`, asItRan);
    expect([refused.status, refused.body.error?.code], refused.text).toEqual([404, "WORKFLOW_NOT_FOUND"]);
    expect(ran).toEqual([]);
  });

  it("a run of the deployed workflow is recorded with the deployed revision, so its rerun runs the same workflow", async () => {
    const w = await world();
    await deployed(w);
    const graphs = { wf_main: JSON.stringify(workflow("wf_main", "as it was")) };
    await db
      .prepare(
        `INSERT INTO project_environments (project_id, org_id, env_name, account_id, account_name, token_ref, deployed_rev, deployed_state_json, status, updated_at)
         VALUES (?1, ?2, 'preview', 'acc', 'Account', 'ref', ?3, ?4, 'deployed', '2026-12-01T00:00:00.000Z')
         ON CONFLICT (project_id, env_name) DO UPDATE SET deployed_rev = excluded.deployed_rev, deployed_state_json = excluded.deployed_state_json`,
      )
      .bind(w.project, w.orgId, w.first, JSON.stringify({ graphs }))
      .run();
    await edit(w);
    const source = await run(w, { useDeployedGraph: true });
    expect([source.body.runStatus, ...ran], source.text).toEqual(["succeeded", "first", "as it was"]);
    expect(await revisionOf(source.body.runId)).toBe(w.first);
    ran.length = 0;
    await post(w, `runs/${source.body.runId}/rerun`, asItRan);
    expect(ran).toEqual(["as it was"]);
  });
});

describe("a connection saved while a run is going", () => {
  const save = (w: World, value: string, envName: "preview" | "production" = "preview") =>
    upsertSealedConnection(
      db,
      { ref: "sec_pay", projectId: w.project, envName, app: "stripe", authType: "api-key", label: "Stripe", scopes: [], credentials: { apiKey: value } },
      CONN_KEY,
    );
  const steps = { connectionSteps: ["n_first", "n_second"] };
  const ways = {
    run: (w: World) => run(w, steps),
    "test run": (w: World) => run(w, { ...steps, mode: "test" }),
    rerun: async (w: World) => {
      const source = await run(w, steps);
      given.length = 0;
      meanwhile = () => save(w, LIVE);
      return post(w, `runs/${source.body.runId}/rerun`, { ...steps, fromNodeId: "n_first" });
    },
  };

  it.each(Object.keys(ways) as Array<keyof typeof ways>)("is not given to a later step of a %s when it has a live payment key", async (way) => {
    const w = await world();
    await deployed(w);
    await save(w, TESTING);
    if (way !== "rerun") meanwhile = () => save(w, LIVE);
    const done = await ways[way](w);
    expect(done.status, done.text).toBe(200);
    expect(given.length).toBe(2);
    for (const said of given) expect(said).toMatch(/production only/);
    expect(given.join() + done.text).not.toContain(LIVE);
  });

  it("is not given either to a step that asks for the app's connection, nor to a step tested on its own", async () => {
    const w = await world();
    await deployed(w);
    await save(w, TESTING);
    meanwhile = () => save(w, LIVE);
    asked = { app: "stripe" };
    await run(w, steps);
    await save(w, TESTING);
    const tested = await post(w, "workflows/wf_main/nodes/n_first/test-step", { input: {} });
    expect(tested.status, tested.text).toBe(200);
    expect(given.length).toBe(3);
    for (const said of given) expect(said).toMatch(/production only/);
    expect(given.join() + tested.text).not.toContain(LIVE);
  });

  it("is given to a later step when it has a test key, and one saved for production is not", async () => {
    const w = await world();
    await deployed(w);
    meanwhile = () => save(w, TESTING);
    expect((await run(w, steps)).body.runStatus).toBe("succeeded");
    expect(given.every((said) => said.includes(TESTING))).toBe(true);
    given.length = 0;
    meanwhile = () => save(w, LIVE, "production");
    await run(w, steps);
    for (const said of given) expect(said).toMatch(/is saved for production only/);
  });
});

describe("the data tables' step of a sandbox deploy", () => {
  const tablesStep = async (w: World) => (await read(w, "/sandbox")).body.lastDeploy.steps.find((s: { stepName: string }) => s.stepName === "data_schema");

  it("says that the app has none, and not so when they could not be checked", async () => {
    const w = await world();
    await deployed(w);
    const none = await tablesStep(w);
    // The deploy reads the blueprint first; the tables' step reads it again.
    let reads = 0;
    await unreadable(
      "an error",
      (url) => /\/state\?/.test(url) && (reads += 1) > 1,
      () => deployed(w),
    );
    expect(reads).toBeGreaterThan(1);
    const unchecked = await tablesStep(w);
    expect(unchecked).toMatchObject({
      status: "skipped",
      summary: "The app's data tables could not be checked just now. The next run or deploy checks them again",
    });
    expect(none.summary).not.toBe(unchecked.summary);
  });
});
