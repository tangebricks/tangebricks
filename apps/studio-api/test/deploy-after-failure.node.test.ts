import { afterEach, describe, expect, test } from "vitest";
import { createStudioApiApp } from "../src/index.ts";
import { createNodeStudioEnv } from "../../../scripts/lib/studio-node-env.ts";
import { createFakeCloudflare } from "../../../packages/deploy/test/support/fake-cloudflare.ts";

// What the next deploy does and says after one that stopped halfway, through Studio's own routes and its real Cloudflare
// client; Cloudflare is the fake (a fetch, no network).

const TOKEN = "cfut_DeployAfterFailureTokenAAAAcccccccccccccccccccccc";
const ACCOUNT = "fedcba9876543210fedcba9876543210";
const PROJECT = "after-failure";
const WORKER = `px-${PROJECT}-preview`;

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const o of open.splice(0)) o.close();
});

interface Answer {
  status: number;
  body: Record<string, unknown> & { error?: { code: string; message: string } };
}

async function studioWithApp() {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT });
  const control = { healthy: true, code: "v1", checks: 0, onBundle: async () => {} };
  const app = createStudioApiApp({
    deploy: {
      fetch: fake.fetch,
      workerFetch: async (request: Request) => {
        control.checks += 1;
        return control.healthy ? fake.fetch(request) : new Response("broken", { status: 500 });
      },
      sleep: async () => {},
      bundle: async () => {
        await control.onBundle();
        return { code: `export class GraphRunner {}\nexport default { fetch() { return new Response("${control.code}"); } };` };
      },
    },
  });
  const studio = createNodeStudioEnv({ rootSecret: "after-failure-root-secret-0123456789" });
  open.push({ close: () => studio.close() });
  let session = "";
  let orgId = "";
  const call = async (path: string, body?: unknown): Promise<Answer> => {
    const res = await app.fetch(
      new Request(`https://studio.local${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}`, "x-org-id": orgId } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      studio.env,
    );
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Answer["body"] };
  };
  const ok = async (answer: Promise<Answer>, status = 200) => {
    const got = await answer;
    expect(got.status, JSON.stringify(got.body)).toBe(status);
    return got.body;
  };
  const signup = await ok(call("/api/auth/signup", { email: "owner@after-failure.test", password: "Password12345!", name: "Owner" }), 201);
  session = String(signup.token);
  orgId = String((await call("/api/orgs", { name: "After", slug: "after" })).body.id);
  await call(`/api/orgs/${orgId}/projects`, { project: PROJECT });
  await ok(call(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: TOKEN, accountId: ACCOUNT, projectId: PROJECT }), 201);
  const ops = (list: unknown[]) => call(`/api/projects/${PROJECT}/ops`, { summary: "change", ops: list });
  await ok(ops([{ opId: "op_ws", type: "enable_brick", brickId: "multi-workspace", config: {} }]));
  await ok(ops([{ opId: "op_wallet", type: "enable_brick", brickId: "credit-wallet", config: {} }]));
  let op = 0;
  return {
    fake,
    control,
    call,
    ops,
    ok,
    store: (ref: string, value: string) => ok(call(`/api/projects/${PROJECT}/secrets`, { ref, label: ref, kind: "brick_secret", value })),
    bind: (secretName: string, ref: string) =>
      ops([{ opId: `op_bind_${(op += 1)}`, type: "bind_secret_ref", targetKind: "brick", targetId: "credit-wallet", secretName, ref }]),
    unbind: (secretName: string) =>
      ops([{ opId: `op_unbind_${(op += 1)}`, type: "unbind_secret_ref", targetKind: "brick", targetId: "credit-wallet", secretName }]),
    deploy: (envName = "preview") => call(`/api/projects/${PROJECT}/environments/${envName}/deploy`, {}),
  };
}

describe("a deploy after a failed one", { timeout: 120_000 }, () => {
  test("an app that still does not answer is not recorded as deployed", async () => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    s.control.code = "v2";
    s.control.healthy = false;
    expect((await s.deploy()).body.error?.code).toBe("SMOKE_CHECK_FAILED");
    const again = await s.deploy();
    expect(again.body.error?.code, JSON.stringify(again.body).slice(0, 300)).toBe("SMOKE_CHECK_FAILED");
    s.control.healthy = true;
    const checks = s.control.checks;
    await s.ok(s.deploy());
    expect(s.control.checks).toBeGreaterThan(checks);
  });

  test("a secret put back to its old value reaches the app", async () => {
    const s = await studioWithApp();
    await s.store("cred_my_key", "value-old");
    await s.ok(s.bind("MY_KEY", "cred_my_key"));
    await s.ok(s.deploy());
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBe("value-old");
    await s.store("cred_my_key", "value-new");
    s.control.healthy = false;
    expect((await s.deploy()).status).toBe(502);
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBe("value-new");
    await s.store("cred_my_key", "value-old");
    s.control.healthy = true;
    await s.ok(s.deploy());
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBe("value-old");
  });

  test("a secret only a failed deploy added is removed when it is no longer chosen", async () => {
    const s = await studioWithApp();
    await s.ok(s.deploy());
    await s.store("cred_my_key", "value-1");
    await s.ok(s.bind("MY_KEY", "cred_my_key"));
    s.control.healthy = false;
    expect((await s.deploy()).status).toBe(502);
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBe("value-1");
    await s.ok(s.unbind("MY_KEY"));
    s.control.healthy = true;
    await s.ok(s.deploy());
    expect(s.fake.secretOf(WORKER, "MY_KEY")).toBeUndefined();
  });
});

describe("what the platform sets itself", { timeout: 120_000 }, () => {
  test.each(["POC_ACCESS_KEY", "PX_TELEMETRY_SECRET", "PX_TELEMETRY_WEBHOOK_SECRET", "PX_PROJECT_ID", "DB"])(
    "%s can't be bound to a secret of the project",
    async (name) => {
      const s = await studioWithApp();
      await s.store("cred_mine", "chosen-by-the-project");
      const bound = await s.bind(name, "cred_mine");
      await s.deploy();
      expect(s.fake.secretOf(WORKER, name)).not.toBe("chosen-by-the-project");
      expect(bound.status, JSON.stringify(bound.body).slice(0, 200)).not.toBe(200);
    },
  );
});

describe("two deploys of one environment", { timeout: 120_000 }, () => {
  test("the second is refused while the first runs", async () => {
    const s = await studioWithApp();
    let second: Answer | undefined;
    s.control.onBundle = async () => {
      s.control.onBundle = async () => {};
      second = await s.deploy();
    };
    await s.ok(s.deploy());
    expect(second?.status, JSON.stringify(second?.body).slice(0, 300)).toBe(409);
    await s.ok(s.deploy());
  });
});
