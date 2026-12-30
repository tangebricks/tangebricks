import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { unsealConnectionCredentials } from "@tangebricks/runtime";
import { app as studioApp } from "../src/index.ts";
import { giveOAuthClient } from "./oauth-client.ts";
import type { StudioApiEnv } from "../src/index.ts";

// Connection refs are per project: px_connections is keyed by (project_id, ref). Every project can use the default refs
// (`sec_better_auth_secret`, `sec_<app>_oauth`, ...) for its own connections, and a write in one project never changes,
// or depends on, another project's row with the same ref.

const studioEnv = env as unknown as StudioApiEnv;
// px_connections lives in STUDIO_DB: Studio reads no other database (story 11.25).
const envDb = studioEnv.STUDIO_DB as D1Like;
const PX_CONN_KEY = studioEnv.PX_CONN_KEY ?? studioEnv.PX_VAULT_KEY ?? studioEnv.BETTER_AUTH_SECRET;

interface Owner {
  orgId: string;
  req: (path: string, init?: RequestInit, envOverride?: StudioApiEnv) => Promise<Response>;
}

async function signUp(label: string): Promise<Owner> {
  const email = `refs-${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const res = await studioApp.request(
    "/api/auth/signup",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "Password12345!", name: `Refs ${label}` }),
    },
    studioEnv,
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as { token: string; user: { id: string } };
  const req = async (path: string, init: RequestInit = {}, envOverride: StudioApiEnv = studioEnv): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${body.token}`);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    return studioApp.request(path, { ...init, headers }, envOverride);
  };
  return { orgId: `org_personal_${body.user.id}`, req };
}

async function ownerWithProject(label: string): Promise<Owner & { project: string }> {
  const owner = await signUp(label);
  const project = `refs-${label}-${crypto.randomUUID().slice(0, 8)}`;
  const created = await owner.req(`/api/orgs/${owner.orgId}/projects`, { method: "POST", body: JSON.stringify({ project }) });
  expect(created.status, await created.clone().text()).toBe(201);
  await giveOAuthClient(studioEnv, owner.orgId);
  return { ...owner, project };
}

interface PxRow {
  project_id: string;
  ref: string;
  ciphertext_b64: string;
  iv_b64: string;
  status: string;
}

const pxRow = (project: string, ref: string) =>
  envDb.prepare("SELECT * FROM px_connections WHERE project_id = ? AND ref = ?").bind(project, ref).first<PxRow>();

async function secretOf(project: string, ref: string): Promise<Record<string, unknown>> {
  const row = await pxRow(project, ref);
  expect(row, `${project}/${ref}`).toBeTruthy();
  return unsealConnectionCredentials(row!.ciphertext_b64, row!.iv_b64, PX_CONN_KEY);
}

describe("connection refs are per project", () => {
  test("POST /secrets: two projects in two orgs save the same default ref, each to its own row", async () => {
    const a = await ownerWithProject("sec-a");
    const b = await ownerWithProject("sec-b");
    const ref = "sec_better_auth_secret";
    const save = (o: Owner & { project: string }, value: string) =>
      o.req(`/api/projects/${o.project}/secrets`, {
        method: "POST",
        body: JSON.stringify({ ref, kind: "brick_secret", label: "BETTER_AUTH_SECRET", appOrBrick: "core-auth", value }),
      });

    const savedA = await save(a, "value-of-project-a-0123456789");
    expect(savedA.status, await savedA.clone().text()).toBeLessThan(300);
    const rowA = await pxRow(a.project, ref);

    const savedB = await save(b, "value-of-project-b-0123456789");
    expect(savedB.status, await savedB.clone().text()).toBeLessThan(300);
    expect(await savedB.text()).not.toContain(a.project);
    expect(await pxRow(a.project, ref)).toEqual(rowA);
    expect((await secretOf(a.project, ref)).apiKey).toBe("value-of-project-a-0123456789");
    expect((await secretOf(b.project, ref)).apiKey).toBe("value-of-project-b-0123456789");

    // B rotates its own secret: A's row is unchanged.
    const rotatedB = await save(b, "rotated-value-of-project-b-0123");
    expect(rotatedB.status).toBeLessThan(300);
    expect(await pxRow(a.project, ref)).toEqual(rowA);
    expect((await secretOf(b.project, ref)).apiKey).toBe("rotated-value-of-project-b-0123");

    // Each project lists only its own secret; B's delete removes only B's row.
    const listA = await (await a.req(`/api/projects/${a.project}/secrets`)).text();
    expect(listA).not.toContain(b.project);
    const deletedB = await b.req(`/api/projects/${b.project}/secrets/${ref}`, { method: "DELETE" });
    expect(deletedB.status, await deletedB.clone().text()).toBeLessThan(300);
    expect(await pxRow(b.project, ref)).toBeNull();
    expect(await pxRow(a.project, ref)).toEqual(rowA);
  });

  test("POST /connections and the OAuth callback: the same default ref works in two projects", async () => {
    const a = await ownerWithProject("conn-a");
    const b = await ownerWithProject("conn-b");

    // POST /connections with the default ref of an app.
    const ref = "sec_slack";
    for (const [o, value] of [
      [a, "xox" + "b-project-a-value-123456"],
      [b, "xox" + "b-project-b-value-123456"],
    ] as const) {
      const res = await o.req(`/api/projects/${o.project}/connections`, {
        method: "POST",
        body: JSON.stringify({ ref, app: "slack", authType: "apiKey", value }),
      });
      expect(res.status, await res.clone().text()).toBeLessThan(300);
    }
    expect((await secretOf(a.project, ref)).apiKey).toBe("xox" + "b-project-a-value-123456");
    expect((await secretOf(b.project, ref)).apiKey).toBe("xox" + "b-project-b-value-123456");

    // The OAuth flow with no ref given uses the default `sec_slack_oauth` in both projects.
    const oauthRef = "sec_slack_oauth";
    for (const [o, token] of [
      [a, "xoxb_oauth_access_of_project_a_1111"],
      [b, "xoxb_oauth_access_of_project_b_2222"],
    ] as const) {
      const oauthEnv: StudioApiEnv = {
        ...studioEnv,
        __OAUTH_FETCHER: (async () => Response.json({ access_token: token, refresh_token: `${token}_refresh`, expires_in: 3600 })) as typeof fetch,
      };
      const start = await o.req(`/api/projects/${o.project}/connections/oauth/slack/start`, { method: "POST", body: JSON.stringify({}) }, oauthEnv);
      expect(start.status, await start.clone().text()).toBe(200);
      const { state } = (await start.json()) as { state: string };
      const cb = await o.req(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(state)}&code=code_${o.project}`, {}, oauthEnv);
      expect(cb.status, await cb.clone().text()).toBe(200);
      expect(((await cb.json()) as { connection: { ref: string } }).connection.ref).toBe(oauthRef);
    }
    expect((await secretOf(a.project, oauthRef)).accessToken).toBe("xoxb_oauth_access_of_project_a_1111");
    expect((await secretOf(b.project, oauthRef)).accessToken).toBe("xoxb_oauth_access_of_project_b_2222");
  });

  test("reauthorize with new credentials for a ref the project does not hold is 404, whether or not another project holds it", async () => {
    const a = await ownerWithProject("reauth-a");
    const b = await ownerWithProject("reauth-b");
    const held = `sec_held_${crypto.randomUUID().slice(0, 6)}`;
    const created = await b.req(`/api/projects/${b.project}/connections`, {
      method: "POST",
      body: JSON.stringify({ ref: held, app: "slack", authType: "apiKey", value: "xox" + "b-held-by-b-123456" }),
    });
    expect(created.status).toBeLessThan(300);
    const rowB = await pxRow(b.project, held);

    const answers: Array<{ status: number; body: string }> = [];
    for (const ref of [held, `sec_nobody_${crypto.randomUUID().slice(0, 6)}`]) {
      const res = await a.req(`/api/projects/${a.project}/connections/${ref}/reauthorize`, {
        method: "POST",
        body: JSON.stringify({ app: "slack", authType: "apiKey", value: "xox" + "b-new-value-123456" }),
      });
      const body = (await res.json()) as { error: { code: string } };
      answers.push({ status: res.status, body: body.error.code });
      expect(await pxRow(a.project, ref)).toBeNull();
    }
    expect(answers).toEqual([
      { status: 404, body: "CONNECTION_NOT_FOUND" },
      { status: 404, body: "CONNECTION_NOT_FOUND" },
    ]);
    expect(await pxRow(b.project, held)).toEqual(rowB);
  });

  test("the project slug `default` is reserved: project create and a first write are both refused", async () => {
    const owner = await signUp("reserved");
    const created = await owner.req(`/api/orgs/${owner.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: "default" }) });
    expect(created.status).toBe(400);
    expect(((await created.json()) as { error: { code: string } }).error.code).toBe("PROJECT_SLUG_RESERVED");

    const write = await owner.req(`/api/projects/default/secrets`, {
      method: "POST",
      body: JSON.stringify({ ref: "sec_any", label: "any", value: "sk_test_any_value_123456" }),
    });
    expect(write.status).toBe(400);
    expect(((await write.json()) as { error: { code: string } }).error.code).toBe("PROJECT_SLUG_RESERVED");
    expect(await studioEnv.STUDIO_DB.prepare("SELECT 1 AS x FROM projects WHERE project_id = 'default'").first()).toBeNull();
  });
});
