import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { createStudioApiApp } from "../../apps/studio-api/src/index.ts";
import { catalog as shipped } from "../../packages/assembler/catalog.generated.ts";
import { createFakeCloudflare } from "../../packages/deploy/test/support/fake-cloudflare.ts";
import { KEY_HEADER } from "../../packages/deploy/src/worker/gate.ts";
import { buildLocalKit, createFsKitSource } from "../../packages/deploy/src/kit/fs-source.ts";
import type { KitPin } from "../../packages/deploy/src/kit/manifest.ts";
import { createStudioCall } from "../lib/live-studio.ts";
import { createNodeStudioEnv } from "../lib/studio-node-env.ts";
import { liveProofOps } from "../live-studio-deploy.ts";

// Story 11.26: the Cloudflare calls of one hosted-style Studio deploy (Studio's real client against the fake Cloudflare, the
// kit path of story 11.2, the ops of the live proof). Measured on the same fixture before this story (008a1010): 59 calls for
// a first deploy (the 11.2 live run counted 48 on Cloudflare, plus 3 kit reads; Workers Free stops a request at 50).

const TOKEN = "cfut_StudioDeployCallsToken1126aaaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const PROJECT = "tangebricks-test-1126c0de";
const KITS_DIR = "out/test-kits-11-26";
const BEFORE_11_26 = 59;

let pin: KitPin;
beforeAll(async () => {
  pin = await buildLocalKit({ dir: KITS_DIR });
}, 120_000);

const closers: Array<() => void> = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
});

async function world() {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT, tokenKind: "user" });
  const studio = createNodeStudioEnv({ rootSecret: "deploy-calls-root-secret-0123456789abcdef" });
  closers.push(() => studio.close());
  const workerFetch = async (r: Request) => new Response(JSON.stringify({ ok: true }), { status: r.headers.get(KEY_HEADER) ? 200 : 401 });
  const app = createStudioApiApp({
    catalog: shipped,
    deploy: { fetch: fake.fetch, workerFetch, kits: { source: createFsKitSource(KITS_DIR), pins: [pin], current: pin.kitHash }, sleep: async () => {} },
  });
  const call = createStudioCall(app, studio.env);
  const session = String((await call("POST", "/api/auth/signup", { email: "owner@calls.test", password: "Password12345!", name: "Owner" })).body.token);
  const org = String((await call("POST", "/api/orgs", { name: "Calls", slug: "calls-1126" }, session)).body.id);
  await call("POST", `/api/orgs/${org}/projects`, { project: PROJECT }, session);
  await call("POST", `/api/orgs/${org}/cloudflare-tokens/verify-and-save`, { token: TOKEN, accountId: ACCOUNT, projectId: PROJECT }, session);
  await call("POST", `/api/projects/${PROJECT}/ops`, { summary: "the live proof's app", ops: liveProofOps() }, session, org);
  const deploy = async () => {
    await call("POST", `/api/projects/${PROJECT}/environments/preview/plan`, {}, session, org);
    const start = fake.requests.length;
    const res = await call("POST", `/api/projects/${PROJECT}/environments/preview/deploy`, {}, session, org);
    const calls = fake.requests.slice(start).map((r) => `${r.method} ${r.path.replace(/[0-9a-f-]{36}/g, "{id}")}`);
    return { res, calls };
  };
  return { fake, deploy };
}

const count = (calls: string[], re: RegExp) => calls.filter((c) => re.test(c)).length;

describe("story 11.26: one Studio deploy's Cloudflare calls", () => {
  test("a first deploy makes well under half the calls it made before, with each lookup made once", async () => {
    const { fake, deploy } = await world();
    const { res, calls } = await deploy();
    expect(res.status).toBe(200);
    console.log(`story 11.26 Studio first deploy: ${calls.length} Cloudflare calls (before: ${BEFORE_11_26})\n${calls.join("\n")}`);
    expect(calls.length * 2).toBeLessThan(BEFORE_11_26);
    expect(calls.length).toBeLessThanOrEqual(24);
    // the deploy request's own lookups, once each (the drift check after it reads the account afresh, on its own client)
    // the databases: listed once by the deploy, once by name by the drift check (every D1 helper used to list them again)
    expect(count(calls, /^GET .*\/d1\/database$/)).toBe(2);
    expect(count(calls, /^GET \S*\/accounts\/[^/]+\/workers\/subdomain$/)).toBe(1); // the account's workers.dev name
    expect(count(calls, /^GET .*\/queues$/)).toBeLessThanOrEqual(1);
    // the new database's tables, all ten migrations, the graphs, the deploy-state record: five writes; two drift
    // reads. Story 14.47: with credit-wallet's 0006 the migrations are more than one batch holds (50 statements), so they take two.
    expect(count(calls, /^POST .*\/query$/)).toBe(7);
    expect(count(calls, /\/secrets\//)).toBe(0); // the secrets rode on the upload
    // the same account as before: every migration recorded, the graphs and the deploy-state record stored
    const db = `px-${PROJECT}-preview-db`;
    expect(fake.rows(db, "SELECT name FROM _projectx_migrations").length).toBeGreaterThanOrEqual(9);
    expect(fake.rows(db, "SELECT key FROM _projectx_studio_state ORDER BY key").map((r) => r.key)).toEqual(
      expect.arrayContaining(["build_hash", "code_hash", "graph_hash"]),
    );
    expect(fake.rows(db, "SELECT id FROM poc_graphs").length).toBeGreaterThan(0);
  });

  test("a redeploy with nothing to change makes no write call", async () => {
    const { deploy } = await world();
    expect((await deploy()).res.status).toBe(200);
    const { res, calls } = await deploy();
    expect(res.status).toBe(200);
    expect(res.body.noChanges ?? (res.body.result as { noChanges?: boolean } | undefined)?.noChanges).toBe(true);
    console.log(`story 11.26 Studio no-change redeploy: ${calls.length} Cloudflare calls`);
    expect(calls.filter((c) => !c.startsWith("GET ") && !c.endsWith("/query"))).toEqual([]);
  });
});
