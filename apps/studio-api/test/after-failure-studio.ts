import { afterEach, expect } from "vitest";
import type { D1Like, D1Statement } from "@tangebricks/sdk";
import { upsertProjectDeployEnvironments } from "../src/security/token-vault.ts";
import { createStudioApiApp } from "../src/index.ts";
import { createNodeStudioEnv } from "../../../scripts/lib/studio-node-env.ts";
import type { RequestBudget } from "../../../packages/deploy/src/provisioner/cloudflare.ts";
import { GRAPH_TABLE } from "../../../packages/deploy/src/worker/graph-run.ts";
import { createFakeCloudflare } from "../../../packages/deploy/test/support/fake-cloudflare.ts";

// A Studio with one app, deployed through its own routes and its real Cloudflare client; Cloudflare is the fake (a fetch, no
// network).

export const TOKEN = "cfut_DeployAfterFailureTokenAAAAcccccccccccccccccccccc";
export const ACCOUNT = "fedcba9876543210fedcba9876543210";
export const PROJECT = "after-failure";
export const WORKER = `px-${PROJECT}-preview`;

/** The database, away for each statement or batch that `away` says yes to; it is asked once for each. */
function sometimesAway(db: D1Like, away: () => boolean): D1Like {
  const bare = new WeakMap<object, D1Statement>();
  const answer = async <T>(ask: () => Promise<T>): Promise<T> => {
    if (away()) throw new Error("D1 is away");
    return ask();
  };
  const wrap = (statement: D1Statement): D1Statement => {
    const wrapped: D1Statement = {
      bind: (...values) => wrap(statement.bind(...values)),
      first: <Row>() => answer(() => statement.first<Row>()),
      run: () => answer(() => statement.run()),
      all: <Row>() => answer(() => statement.all<Row>()),
    };
    bare.set(wrapped, statement);
    return wrapped;
  };
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (key === "batch") return (statements: D1Statement[]) => answer(() => target.batch(statements.map((s) => bare.get(s) ?? s)));
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const o of open.splice(0)) o.close();
});

export interface Answer {
  status: number;
  body: Record<string, unknown> & { error?: { code: string; message: string } };
}

export async function studioWithApp() {
  const fake = createFakeCloudflare({ token: TOKEN, accountId: ACCOUNT });
  const control = { healthy: true, code: "v1", checks: 0, onBundle: async () => {}, onCheck: async () => {}, onSleep: async () => {} };
  const app = createStudioApiApp({
    deploy: {
      fetch: fake.fetch,
      workerFetch: async (request: Request) => {
        control.checks += 1;
        await control.onCheck();
        return control.healthy ? fake.fetch(request) : new Response("broken", { status: 500 });
      },
      sleep: () => control.onSleep(),
      budgetFor: () => ({ take: async () => {} }) as RequestBudget, // the shared one waits after 1,100 requests
      bundle: async () => {
        await control.onBundle();
        return { code: `export class GraphRunner {}\nexport default { fetch() { return new Response("${control.code}"); } };` };
      },
    },
  });
  const studio = createNodeStudioEnv({ rootSecret: "after-failure-root-secret-0123456789" });
  open.push({ close: () => studio.close() });
  // Runs once, right before the next deploy or rollback takes the environment.
  let hook: (() => Promise<void>) | null = null;
  let away: () => boolean = () => false;
  const plain = sometimesAway(studio.env.STUDIO_DB, () => away());
  const env = {
    ...studio.env,
    STUDIO_DB: new Proxy(plain, {
      get(db, key) {
        if (key === "prepare")
          return (sql: string) => {
            const statement = db.prepare(sql);
            if (!hook || !sql.includes("INSERT INTO environment_deploy_claims")) return statement;
            const run = hook;
            hook = null;
            return { bind: (...values: unknown[]) => ({ run: async () => (await run(), statement.bind(...values).run()) }) };
          };
        const value: unknown = Reflect.get(db, key);
        return typeof value === "function" ? value.bind(db) : value;
      },
    }),
  };
  let session = "";
  let orgId = "";
  const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<Answer> => {
    const res = await app.fetch(
      new Request(`https://studio.local${path}`, {
        method,
        headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}`, "x-org-id": orgId } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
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
    db: studio.env.STUDIO_DB,
    env: studio.env,
    /** Runs `what` with a database that is away for each statement or batch `when` says yes to. */
    withDatabase: async <T>(when: () => boolean, what: () => Promise<T>): Promise<T> => {
      away = when;
      try {
        return await what();
      } finally {
        away = () => false;
      }
    },
    beforeClaim: (run: () => Promise<void>) => void (hook = run),
    orgId,
    remove: () => call(`/api/projects/${PROJECT}`, { confirmProject: PROJECT }, "DELETE"),
    call,
    ops,
    ok,
    store: (ref: string, value: string) => ok(call(`/api/projects/${PROJECT}/secrets`, { ref, label: ref, kind: "brick_secret", value })),
    bind: (secretName: string, ref: string) =>
      ops([{ opId: `op_bind_${(op += 1)}`, type: "bind_secret_ref", targetKind: "brick", targetId: "credit-wallet", secretName, ref }]),
    rollback: async (back = 1, body: object = {}) => {
      const rows = await studio.env.STUDIO_DB.prepare("SELECT deploy_id FROM deployments WHERE env_name = 'preview' ORDER BY created_at DESC, rowid DESC").all<{
        deploy_id: string;
      }>();
      return call(`/api/projects/${PROJECT}/environments/preview/rollback`, { targetDeploymentId: rows.results![back]!.deploy_id, ...body });
    },
    plan: (envName = "preview") => call(`/api/projects/${PROJECT}/environments/${envName}/plan`, {}),
    /** What Studio says is deployed: how many deploys it recorded, and the mark of one that did not end well. */
    recorded: async () => {
      const count = await studio.env.STUDIO_DB.prepare("SELECT COUNT(*) AS n FROM deployments").first<{ n: number }>();
      const claim = await studio.env.STUDIO_DB.prepare("SELECT * FROM environment_deploy_claims").first<Record<string, string | null>>();
      return { deploys: Number(count!.n), claim };
    },
    unbind: (secretName: string) =>
      ops([{ opId: `op_unbind_${(op += 1)}`, type: "unbind_secret_ref", targetKind: "brick", targetId: "credit-wallet", secretName }]),
    deploy: (envName = "preview", body: object = {}) => call(`/api/projects/${PROJECT}/environments/${envName}/deploy`, body),
    /** Connects the project to another Cloudflare account, as Studio's own routes save it. */
    connect: async (accountId: string) => {
      const token = await studio.env.STUDIO_DB.prepare("SELECT token_ref FROM deploy_tokens").first<{ token_ref: string }>();
      const target = { orgId, projectIds: [PROJECT], accountId, accountName: "Account", tokenRef: token!.token_ref };
      expect(await upsertProjectDeployEnvironments(studio.env.STUDIO_DB, target)).toHaveLength(2);
    },
    /** The graphs the app reads from its own database. */
    graphs: async (): Promise<string> => {
      const { uuid } = fake.state().databases.find((d) => d.name.includes("preview"))!;
      const sql = `SELECT id, graph FROM ${GRAPH_TABLE}`;
      const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
      const init = { method: "POST", headers, body: JSON.stringify({ sql }) };
      const res = await fake.fetch(new Request(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${uuid}/query`, init));
      return JSON.stringify(await res.json());
    },
  };
}
