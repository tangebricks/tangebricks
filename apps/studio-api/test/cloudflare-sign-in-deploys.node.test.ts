import { afterEach, describe, expect, test, vi } from "vitest";
import { createStudioApiApp } from "../src/index.ts";
import { createNodeStudioEnv } from "../../../scripts/lib/studio-node-env.ts";
import { createFakeCloudflare } from "../../../packages/deploy/test/support/fake-cloudflare.ts";

// Story 16.6: everything Studio does on a person's Cloudflare account, with an account connected by signing in. Studio runs
// in-process on the real Cloudflare client; Cloudflare is the fake of packages/deploy (no network) behind a gate that knows
// only the access token of the moment. In each path the access token ends halfway, and the person takes the access away.

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const OTHER = "f".repeat(32);
const INSIDE = "cfut_InsideTheFakeOnly00000000000000000000000000000";
const CLIENT_SECRET = "the-client-secret-of-this-studio";
const ENDED = "Studio no longer has access to this Cloudflare account. Connect Cloudflare again.";
const TOKENS = /ACCESS-[0-9a-f]|REFRESH-[0-9a-f]|cfsignin\./;

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  vi.restoreAllMocks();
});

interface Answer {
  status: number;
  text: string;
  body: any;
}

/** A Cloudflare whose access token can be ended, or whose sign-in can be taken away, just before a chosen request. */
function cloudflare() {
  const inner = createFakeCloudflare({ token: INSIDE, accountId: ACCOUNT });
  const state = {
    access: "",
    refresh: "",
    allowed: false,
    renewals: 0,
    /** Every request that reached Cloudflare: whether its bearer was good, and the bearer itself. */
    seen: [] as Array<{ method: string; path: string; bearer: string; good: boolean; write: boolean }>,
    before: null as null | ((request: { method: string; path: string }) => void),
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const issue = () => {
    state.access = `ACCESS-${crypto.randomUUID()}`;
    state.refresh = `REFRESH-${crypto.randomUUID()}`;
    return json({ access_token: state.access, refresh_token: state.refresh, expires_in: 3600, token_type: "bearer" });
  };
  const dash = (async (input: string, init: RequestInit) => {
    const form = new URLSearchParams(String(init.body));
    if (String(input).endsWith("/revoke")) {
      state.allowed = false;
      return new Response(null, { status: 200 });
    }
    if (form.get("grant_type") === "authorization_code") {
      state.allowed = true;
      return issue();
    }
    if (!state.allowed || form.get("refresh_token") !== state.refresh) return json({ error: "invalid_grant" }, 400);
    state.renewals += 1;
    return issue();
  }) as unknown as typeof fetch;
  const send = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.hostname !== "api.cloudflare.com") return inner.fetch(request);
    const path = url.pathname.replace("/client/v4", "").replace(ACCOUNT, "{account}");
    state.before?.({ method: request.method, path });
    const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    // The files of an upload go with a token of the upload's own.
    const ofUpload = path.endsWith("/workers/assets/upload");
    const good = ofUpload || (state.allowed && bearer === state.access);
    // A database is asked with POST too: only a SELECT is a read.
    const sql = path.endsWith("/query") ? ((await request.clone().json()) as { sql?: string }).sql : undefined;
    const write = request.method !== "GET" && !(sql !== undefined && /^\s*select\b/i.test(sql));
    state.seen.push({ method: request.method, path, bearer, good, write });
    if (!good) return json({ success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }, 401);
    if (path === "/accounts") {
      const accounts = [
        { id: ACCOUNT, name: "My account" },
        { id: OTHER, name: "Another account" },
      ];
      return json({ success: true, errors: [], result: accounts, result_info: { total_pages: 1 } });
    }
    if (ofUpload) return inner.fetch(request);
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${INSIDE}`);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    return inner.fetch(new Request(request.url, { method: request.method, headers, ...(body ? { body } : {}) }));
  };
  return {
    inner,
    state,
    dash,
    send,
    /** The writes Studio sent, answered or refused. */
    writes: (from = 0) => state.seen.slice(from).filter((r) => r.write),
    /** The access token ends as the nth write arrives; the sign-in itself lives on. */
    endAccessAtWrite(nth: number) {
      let writes = 0;
      state.before = ({ method }) => {
        if (method !== "GET" && ++writes === nth) state.access = `ACCESS-${crypto.randomUUID()}`;
      };
    },
    endAccessNow() {
      state.access = `ACCESS-${crypto.randomUUID()}`;
    },
    /** What a person does at Cloudflare under Access Management, Authorizations. */
    takeAway() {
      state.allowed = false;
    },
  };
}

async function studio() {
  const cf = cloudflare();
  const logged: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.map(String).join(" ")));
  const app = createStudioApiApp({
    deploy: {
      fetch: cf.send,
      workerFetch: cf.inner.fetch,
      sleep: async () => {},
      bundle: async ({ project, envName, files }) => ({
        code: `export class GraphRunner {}\nexport default { fetch() { return new Response("${project}:${envName}:${JSON.stringify(files).length}"); } };`,
      }),
    },
  });
  const node = createNodeStudioEnv({ rootSecret: "sign-in-deploys-root-secret-0123456789" });
  closers.push(() => node.close());
  const env = {
    ...node.env,
    __OAUTH_FETCHER: cf.dash,
    PX_CLOUDFLARE_OAUTH_CLIENT_ID: "client-id",
    PX_CLOUDFLARE_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
  };
  const answers: string[] = [];
  let session = "";
  let orgId = "";
  const call = async (method: string, path: string, body?: unknown, bearer = session): Promise<Answer> => {
    const res = await app.fetch(
      new Request(`https://studio.local${path}`, {
        method,
        headers: {
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          ...(orgId && bearer === session ? { "x-org-id": orgId } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );
    const text = await res.text();
    answers.push(text, res.headers.get("location") ?? "");
    let parsed: unknown = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      // a redirect has no body
    }
    return Object.assign({ status: res.status, text, body: parsed }, { location: res.headers.get("location") });
  };
  const ok = async (method: string, path: string, body?: unknown, bearer?: string) => {
    const answer = await call(method, path, body, bearer);
    expect(answer.status, `${method} ${path}: ${answer.text.slice(0, 800)}`).toBeLessThan(300);
    return answer.body;
  };
  session = (await ok("POST", "/api/auth/signup", { email: "owner@s166.test", password: "Password12345!", name: "Owner" })).token;
  orgId = (await ok("POST", "/api/orgs", { name: "S166", slug: "s166" })).id;
  const project = "s166-app";
  await ok("POST", `/api/orgs/${orgId}/projects`, { project });

  const signIn = async (replaceTokenRef?: string): Promise<string> => {
    const { authorizeUrl } = await ok("POST", `/api/orgs/${orgId}/cloudflare-sign-in/start`, {
      projectId: project,
      ...(replaceTokenRef ? { replaceTokenRef } : {}),
    });
    const state = new URL(authorizeUrl).searchParams.get("state");
    const back = (await call("GET", `/api/cloudflare/sign-in/callback?state=${state}&code=a-code`)) as Answer & { location: string };
    const tokenRef = new URL(back.location, "https://studio.local").searchParams.get("signIn");
    expect(tokenRef, back.location).toBeTruthy();
    await ok("POST", `/api/cloudflare/sign-in/${tokenRef}/account`, { accountId: ACCOUNT });
    return tokenRef!;
  };
  const edit = async (summary: string, ...ops: Array<Record<string, unknown>>) =>
    ok("POST", `/api/projects/${project}/ops`, { summary, ops: ops.map((op, i) => ({ opId: `op_${summary}_${i}`, ...op })) });
  const seed = () =>
    edit(
      "seed",
      { type: "enable_brick", brickId: "multi-workspace", config: {} },
      { type: "enable_brick", brickId: "credit-wallet", config: {} },
      {
        type: "add_workflow",
        workflow: {
          id: "wf-debit",
          name: "Debit",
          nodes: [
            { id: "trigger", type: "trigger.manual", label: "T", data: {} },
            { id: "debit", type: "credit-wallet.debit", label: "D", data: { amount: 5 } },
          ],
          edges: [{ id: "e1", source: "trigger", target: "debit", sourceHandle: "out", targetHandle: "in" }],
        },
      },
    );
  /** What production needs besides: people who sign in to the app. */
  const readyForProduction = async () => {
    await edit("auth", { type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } }, { type: "set_identity", identity: "core-auth" });
    for (const secretName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
      const ref = `sec_${secretName.toLowerCase()}`;
      const bindTarget = { targetKind: "brick", targetId: "core-auth", secretName };
      await ok("POST", `/api/projects/${project}/secrets`, {
        ref,
        kind: "brick_secret",
        label: secretName,
        appOrBrick: "core-auth",
        value: `value-of-${ref}-0123456789`,
        bindTarget,
      });
    }
  };
  const change = (amount: number) => edit(`amount${amount}`, { type: "update_node", workflowId: "wf-debit", nodeId: "debit", data: { amount } });
  const at = (envName: string, action: string, body: unknown = {}) => call("POST", `/api/projects/${project}/environments/${envName}/${action}`, body);
  const environment = async (envName: string) =>
    (await ok("GET", `/api/projects/${project}/environments`)).environments.find((e: any) => e.envName === envName);
  const tokenRow = (ref: string) =>
    env.STUDIO_DB.prepare("SELECT status, ciphertext FROM deploy_tokens WHERE token_ref = ?").bind(ref).first<{ status: string; ciphertext: string | null }>();

  /** No token and no stand-in in any answer, log line or stored row, and no stand-in sent to Cloudflare. */
  const nothingGotOut = async () => {
    const tables = (await env.STUDIO_DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results ?? [];
    const rows: string[] = [];
    for (const { name } of tables) rows.push(JSON.stringify((await env.STUDIO_DB.prepare(`SELECT * FROM "${name}"`).all()).results));
    for (const [where, text] of [
      ["answers", answers.join("\n")],
      ["logs", logged.join("\n")],
      ["rows", rows.join("\n")],
    ] as const) {
      expect(TOKENS.exec(text)?.[0], where).toBeUndefined();
      expect(text.includes(CLIENT_SECRET), where).toBe(false);
    }
    expect(cf.state.seen.filter((r) => r.bearer.includes("cfsignin"))).toEqual([]);
  };
  /** The plain sentence, what it is called, and the project's environments asking for a new connection. */
  const askedToConnectAgain = async (answer: Answer, ref: string) => {
    expect(answer.body.error, answer.text.slice(0, 800)).toMatchObject({ code: "CLOUDFLARE_ACCESS_ENDED", message: ENDED });
    expect(answer.status).toBe(403);
    expect(await tokenRow(ref)).toEqual({ status: "revoked", ciphertext: null });
    expect((await environment("preview")).status).toBe("token_revoked");
    await nothingGotOut();
  };
  return {
    cf,
    env,
    orgId,
    project,
    session,
    call,
    ok,
    edit,
    seed,
    readyForProduction,
    change,
    at,
    signIn,
    environment,
    tokenRow,
    nothingGotOut,
    askedToConnectAgain,
  };
}

describe("an account connected by signing in, through Studio's whole paths", { timeout: 120_000 }, () => {
  test("deploy, plan, promote, drift and rollback go on when the access token ends halfway", async () => {
    const s = await studio();
    await s.signIn();
    await s.seed();
    await s.readyForProduction();
    s.cf.endAccessNow();
    expect((await s.at("preview", "plan")).status).toBe(200);

    s.cf.endAccessAtWrite(3);
    const first = await s.at("preview", "deploy");
    expect(first.status, first.text.slice(0, 800)).toBe(200);
    expect(s.cf.inner.codeOf(`px-${s.project}-preview`)).toContain(s.project);
    expect(s.cf.state.renewals).toBeGreaterThan(0);

    let renewals = s.cf.state.renewals;
    s.cf.endAccessAtWrite(2);
    const promoted = await s.at("production", "promote");
    expect(promoted.status, promoted.text.slice(0, 800)).toBe(200);
    expect(s.cf.inner.codeOf(`px-${s.project}-production`) ?? s.cf.inner.codeOf(`px-${s.project}-prod`)).toContain(s.project);
    expect(s.cf.state.renewals).toBe(renewals + 1);

    s.cf.state.before = null;
    renewals = s.cf.state.renewals;
    s.cf.endAccessNow();
    const drift = await s.at("preview", "check-drift");
    expect(drift.status, drift.text.slice(0, 400)).toBe(200);
    expect(drift.body.environment.drift).toEqual({ status: "checked" });
    expect(s.cf.state.renewals).toBe(renewals + 1);

    await s.change(9);
    expect((await s.at("preview", "deploy")).status).toBe(200);
    s.cf.endAccessAtWrite(1);
    renewals = s.cf.state.renewals;
    const back = await s.at("preview", "rollback", { targetDeploymentId: first.body.deployId });
    expect(back.status, back.text.slice(0, 800)).toBe(200);
    expect(s.cf.state.renewals).toBe(renewals + 1);
    await s.nothingGotOut();
  });

  test.each(["deploy", "promote", "rollback"] as const)("%s after the access was taken away: refused before anything is written", async (action) => {
    const s = await studio();
    const ref = await s.signIn();
    await s.seed();
    await s.readyForProduction();
    const first = await s.at("preview", "deploy");
    expect(first.status, first.text.slice(0, 400)).toBe(200);
    await s.change(9);
    expect((await s.at("preview", "deploy")).status).toBe(200);
    await s.change(11);
    const before = s.cf.state.seen.length;
    s.cf.takeAway();
    const answer = await s.at(
      action === "promote" ? "production" : "preview",
      action,
      action === "rollback" ? { targetDeploymentId: first.body.deployId } : {},
    );
    await s.askedToConnectAgain(answer, ref);
    expect(s.cf.writes(before)).toEqual([]);

    // The next attempt does not go to Cloudflare at all, and a new sign-in puts it right.
    const asked = s.cf.state.seen.length;
    const again = await s.at("preview", "deploy");
    expect(again.status).toBe(422);
    expect(again.body.error.code).toBe("TOKEN_REVOKED");
    expect(s.cf.state.seen.length).toBe(asked);
    await s.signIn(ref);
    const fixed = await s.at("preview", "deploy");
    expect(fixed.status, fixed.text.slice(0, 800)).toBe(200);
  });

  test("a rollback that restores the data says the access is gone, not that the restore point may be too old", async () => {
    const s = await studio();
    const ref = await s.signIn();
    await s.seed();
    const first = await s.at("preview", "deploy");
    const entity = { name: "notes", workspaceScoped: true, fields: [{ name: "title", type: "text", required: false }] };
    await s.edit("notes", { type: "enable_brick", brickId: "dynamic-entities", config: {} }, { type: "add_entity", entity });
    const second = await s.at("preview", "deploy");
    expect(second.status, second.text.slice(0, 800)).toBe(200);
    const before = s.cf.state.seen.length;
    s.cf.takeAway();
    const answer = await s.at("preview", "rollback", { targetDeploymentId: first.body.deployId, restoreData: true, confirmDataLoss: "preview" });
    await s.askedToConnectAgain(answer, ref);
    expect(s.cf.writes(before)).toEqual([]);
  });

  test("the access taken away in the middle of a deploy: the answer says what was done and asks to connect again", async () => {
    const s = await studio();
    const ref = await s.signIn();
    await s.seed();
    let writes = 0;
    s.cf.state.before = ({ method }) => {
      if (method !== "GET" && ++writes === 3) s.cf.takeAway();
    };
    const answer = await s.at("preview", "deploy");
    expect(s.cf.writes().filter((r) => r.good).length).toBeGreaterThan(0);
    expect(answer.body.error.partial ?? answer.body.partial, answer.text.slice(0, 800)).toBeTruthy();
    await s.askedToConnectAgain(answer, ref);

    // The environment is free again at once: with a new sign-in the next deploy finishes what this one began.
    s.cf.state.before = null;
    await s.signIn(ref);
    const next = await s.at("preview", "deploy");
    expect(next.status, next.text.slice(0, 800)).toBe(200);
    expect(s.cf.inner.codeOf(`px-${s.project}-preview`)).toContain(s.project);

    // A rollback after such a deploy first reads the database: without access it says that, not that Cloudflare is silent.
    const entity = { name: "notes", workspaceScoped: true, fields: [{ name: "title", type: "text", required: false }] };
    await s.edit("notes", { type: "enable_brick", brickId: "dynamic-entities", config: {} }, { type: "add_entity", entity });
    s.cf.state.before = ({ method, path }) => {
      if (method !== "GET" && path.includes("/workers/scripts")) s.cf.takeAway();
    };
    expect((await s.at("preview", "deploy")).body.error.code).toBe("CLOUDFLARE_ACCESS_ENDED");
    s.cf.state.before = null;
    const third = await s.signIn();
    s.cf.takeAway();
    await s.askedToConnectAgain(await s.at("preview", "rollback", { targetDeploymentId: next.body.deployId }), third);
  });

  test("plan and drift check after the access was taken away still answer, and say so", async () => {
    const s = await studio();
    const ref = await s.signIn();
    await s.seed();
    expect((await s.at("preview", "deploy")).status).toBe(200);
    s.cf.takeAway();
    const plan = await s.at("preview", "plan");
    expect(plan.status, plan.text.slice(0, 400)).toBe(200);
    const drift = await s.at("preview", "check-drift");
    expect(drift.status).toBe(200);
    expect(drift.body.environment.drift).toEqual({ status: "unknown", code: "CLOUDFLARE_ACCESS_ENDED", error: ENDED });
    expect(await s.tokenRow(ref)).toEqual({ status: "revoked", ciphertext: null });
    expect((await s.environment("preview")).status).toBe("token_revoked");
    await s.nothingGotOut();
  });

  test("the move from the sandbox: goes on when the access token ends, refused before a write when the access is gone", async () => {
    const s = await studio();
    const ref = await s.signIn();
    await s.seed();
    await s.ok("POST", `/api/projects/${s.project}/sandbox/deploy`, {});
    s.cf.takeAway();
    const refused = await s.call("POST", `/api/projects/${s.project}/sandbox/promote-to-byoc`, { tokenRef: ref });
    await s.askedToConnectAgain(refused, ref);
    expect(s.cf.writes()).toEqual([]);

    const next = await s.signIn(ref);
    s.cf.endAccessAtWrite(2);
    const moved = await s.call("POST", `/api/projects/${s.project}/sandbox/promote-to-byoc`, { tokenRef: next });
    expect(moved.status, moved.text.slice(0, 800)).toBe(200);
    expect(s.cf.inner.codeOf(`px-${s.project}-preview`)).toContain(s.project);
    await s.nothingGotOut();
  });

  test("deleting the project asks Cloudflare nothing and keeps the organization's sign-in, also when the access is gone", async () => {
    const s = await studio();
    const ref = await s.signIn();
    await s.seed();
    expect((await s.at("preview", "deploy")).status).toBe(200);
    s.cf.takeAway();
    const asked = s.cf.state.seen.length;
    const deleted = await s.call("DELETE", `/api/projects/${s.project}`, { confirmProject: s.project });
    expect(deleted.status, deleted.text.slice(0, 400)).toBe(200);
    expect(s.cf.state.seen.length).toBe(asked);
    expect((await s.tokenRow(ref))!.status).toBe("active");
    await s.nothingGotOut();
  });

  test("an agent's approved deploy: renewed halfway, and refused in plain words when the access is gone", async () => {
    const s = await studio();
    const ref = await s.signIn();
    await s.seed();
    const agent = (await s.ok("POST", `/api/orgs/${s.orgId}/mcp-tokens`, { name: "agent", projectId: s.project, scopes: ["read", "edit", "deploy"] })).token;
    const tool = async (args: Record<string, unknown> = {}) => {
      const params = { name: "deploy_apply", arguments: { project: s.project, env: "preview", ...args } };
      const reply = await s.call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params }, agent);
      return { isError: Boolean(reply.body.result?.isError), text: String(reply.body.result?.content?.[0]?.text ?? reply.text) };
    };
    const approved = async () => {
      const { approvalId } = JSON.parse((await tool()).text).error;
      await s.ok("POST", `/api/projects/${s.project}/approvals/${approvalId}/approve`, {});
      return approvalId as string;
    };
    s.cf.endAccessAtWrite(3);
    const applied = await tool({ approvalId: await approved() });
    expect(applied.isError, applied.text.slice(0, 800)).toBe(false);
    expect(s.cf.state.renewals).toBe(1);

    await s.change(9);
    const approvalId = await approved();
    const before = s.cf.state.seen.length;
    s.cf.state.before = null;
    s.cf.takeAway();
    const refused = await tool({ approvalId });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("CLOUDFLARE_ACCESS_ENDED");
    expect(refused.text).toContain(ENDED);
    expect(s.cf.writes(before)).toEqual([]);
    expect((await s.tokenRow(ref))!.status).toBe("revoked");
    await s.nothingGotOut();

    // An agent can neither begin a sign-in nor see or finish one.
    for (const [method, path] of [
      ["POST", `/api/orgs/${s.orgId}/cloudflare-sign-in/start`],
      ["GET", `/api/cloudflare/sign-in/${ref}`],
      ["POST", `/api/cloudflare/sign-in/${ref}/account`],
    ] as const) {
      const answer = await s.call(method, path, method === "POST" ? { accountId: ACCOUNT } : undefined, agent);
      expect([403, 404], `${method} ${path}: ${answer.text}`).toContain(answer.status);
    }
    const start = await s.call("POST", `/api/orgs/${s.orgId}/cloudflare-sign-in/start`, {}, agent);
    expect(start.body.error.code).toBe("HUMAN_CONSENT_REQUIRED");
  });
});
