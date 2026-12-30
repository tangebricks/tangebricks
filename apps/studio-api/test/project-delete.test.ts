// Story 11.18: deleting a project from Settings' Danger zone. DELETE /api/projects/:project is owner or admin,
// human-only (an agent's MCP token is refused with 403 FORBIDDEN_TOKEN_CALLER and the refusal audited), needs the slug
// typed as confirmProject (checked by the server), is refused while a deploy is running (in the same D1 batch as the
// delete) and is audited with who, what and when. It purges Studio's state for the project (Blueprint and sandbox DOs,
// rows, secrets, approvals, agent tokens bound to it), so a new project with the same slug starts empty. The app on the
// user's Cloudflare account is not touched: the answer lists its environments as kept.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { app as studioApp, ensureStudioD1Schema, getStudioSandboxPlatform } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { sandboxDurableObjectName } from "../src/sandbox-do.ts";
import type { SandboxDoNamespace, SandboxDoRpc } from "../src/sandbox-do.ts";
import { joinOrgDirectly } from "./org-member.ts";

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB;
const sandboxNamespace = studioEnv.SANDBOX_DO as unknown as SandboxDoNamespace;

type Req = (path: string, init?: RequestInit) => Promise<Response>;

function requester(token: string): Req {
  return async (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    return studioApp.request(path, { ...init, headers }, studioEnv);
  };
}

async function signIn(label: string): Promise<{ userId: string; orgId: string; req: Req }> {
  const email = `delete-${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const res = await studioApp.request(
    "/api/auth/signup",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "Password12345!", name: `Delete ${label}` }),
    },
    studioEnv,
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as { token: string; user: { id: string } };
  return { userId: body.user.id, orgId: `org_personal_${body.user.id}`, req: requester(body.token) };
}

async function countRows(table: string, project: string, column = "project_id"): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).bind(project).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function deleteAudit(project: string): Promise<Array<{ status: string; actor_id: string; details: Record<string, unknown> }>> {
  const rows = await db
    .prepare("SELECT status, actor_id, details_json FROM studio_audit_log WHERE project_id = ? AND action = 'project.delete' ORDER BY created_at ASC")
    .bind(project)
    .all<{ status: string; actor_id: string; details_json: string | null }>();
  return (rows.results ?? []).map((r) => ({ status: r.status, actor_id: r.actor_id, details: r.details_json ? JSON.parse(r.details_json) : {} }));
}

const del = (req: Req, project: string, body: unknown = { confirmProject: project }) =>
  req(`/api/projects/${project}`, { method: "DELETE", body: JSON.stringify(body) });

/** An org (the owner's personal one) with a builder, an admin and a viewer, and a project holding state. */
async function world() {
  await ensureStudioD1Schema(db);
  const owner = await signIn("owner");
  const admin = await signIn("admin");
  const builder = await signIn("builder");
  const viewer = await signIn("viewer");
  const outsider = await signIn("outsider");
  await joinOrgDirectly(db, owner.orgId, admin.userId, "admin");
  await joinOrgDirectly(db, owner.orgId, builder.userId, "builder");
  await joinOrgDirectly(db, owner.orgId, viewer.userId, "viewer");
  const project = `doomed-${crypto.randomUUID().slice(0, 8)}`;
  const created = await owner.req(`/api/orgs/${owner.orgId}/projects`, { method: "POST", body: JSON.stringify({ project }) });
  expect(created.status, await created.clone().text()).toBe(201);
  return { owner, admin, builder, viewer, outsider, orgId: owner.orgId, project };
}

/** Gives the project a blueprint change, a secret, a pending approval, a hosted sandbox, retention, a name and an environment. */
async function fill(w: Awaited<ReturnType<typeof world>>, marker: string): Promise<string> {
  const { owner, project, orgId } = w;
  const ops = await owner.req(`/api/projects/${project}/ops`, {
    method: "POST",
    body: JSON.stringify({
      baseRevision: 0,
      summary: `${marker} summary`,
      ops: [
        {
          opId: `op-${marker}`,
          type: "add_entity",
          entity: { name: `${marker}_items`, workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] },
        },
      ],
    }),
  });
  expect(ops.status, await ops.clone().text()).toBe(200);
  const secret = await owner.req(`/api/projects/${project}/secrets`, {
    method: "POST",
    body: JSON.stringify({ ref: `${marker}_key`, label: `${marker} key`, value: "sk_test_delete_value" }),
  });
  expect(secret.status, await secret.clone().text()).toBeLessThan(300);
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO studio_approval_requests (id, org_id, project_id, action, env, target, blueprint_rev, plan_fingerprint, status,
         requested_by_token, summary_json, created_at, expires_at)
       VALUES (?, ?, ?, 'deploy', 'production', '', 1, '', 'pending', 'tok', '{}', ?, ?)`,
    )
    .bind(`apr-${marker}`, orgId, project, now, new Date(Date.now() + 3_600_000).toISOString())
    .run();
  const deploy = await owner.req(`/api/projects/${project}/sandbox/deploy`, { method: "POST", body: JSON.stringify({ orgId }) });
  expect(deploy.status, await deploy.clone().text()).toBe(200);
  const sandboxId = ((await deploy.json()) as { sandboxId: string }).sandboxId;
  const stub = sandboxNamespace.get(sandboxNamespace.idFromName(sandboxDurableObjectName(project, sandboxId))) as unknown as SandboxDoRpc;
  expect((await stub.call({ op: "ensureDatabase", sandboxId }, Date.now())).ok).toBe(true);
  await db.prepare("INSERT INTO project_retention_settings (project_id, org_id, env_name) VALUES (?, ?, 'default')").bind(project, orgId).run();
  await db
    .prepare(
      `INSERT INTO project_environments (project_id, org_id, env_name, account_id, account_name, token_ref, status, updated_at)
       VALUES (?, ?, 'production', 'acct-test', 'Test account', 'tokref-test', 'connected', ?)`,
    )
    .bind(project, orgId, now)
    .run();
  expect((await owner.req(`/api/projects/${project}`, { method: "PATCH", body: JSON.stringify({ displayName: `${marker} app` }) })).status).toBe(200);
  return sandboxId;
}

describe("Story 11.18: deleting a project", () => {
  test("the owner deletes it: blueprint, sandbox, secrets, approvals, tokens and settings go, the environments are kept, it is audited; the same slug starts empty", async () => {
    const w = await world();
    const marker = `gone${crypto.randomUUID().slice(0, 6)}`;
    const sandboxId = await fill(w, marker);
    const issued = await w.owner.req(`/api/orgs/${w.orgId}/mcp-tokens`, {
      method: "POST",
      body: JSON.stringify({ projectId: w.project, scopes: ["read", "edit"], clientName: "claude-code" }),
    });
    expect(issued.status, await issued.clone().text()).toBe(201);
    const agentToken = ((await issued.json()) as { token: string }).token;
    expect((await requester(agentToken)(`/api/projects/${w.project}`)).status).toBe(200);

    const res = await del(w.owner.req, w.project);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, deletedProject: w.project, orgId: w.orgId, pendingPurge: false });
    expect(body.environmentsKept).toEqual([{ envName: "production", accountName: "Test account" }]);

    // Studio's state for the slug is gone.
    for (const table of [
      "projects",
      "studio_secret_vault",
      "studio_approval_requests",
      "studio_sandboxes",
      "sandbox_deploys",
      "project_retention_settings",
      "project_environments",
      "studio_mcp_tokens",
      "studio_project_purges",
    ]) {
      expect(await countRows(table, w.project), table).toBe(0);
    }
    expect(getStudioSandboxPlatform().getWorker("px-sandboxes", sandboxId)).toBeNull();
    const sandboxStub = sandboxNamespace.get(sandboxNamespace.idFromName(sandboxDurableObjectName(w.project, sandboxId))) as unknown as SandboxDoRpc;
    expect(await sandboxStub.call({ op: "getDatabaseHandle", sandboxId }, Date.now())).toEqual({ ok: true, value: null });
    const blueprint = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(w.project));
    const dump = (await (await blueprint.fetch(`http://blueprint-do/sqlite-dump?project=${w.project}`)).json()) as Record<string, unknown[]>;
    expect(dump.revisions).toEqual([]);

    // The agent token bound to it no longer works; the project is not listed.
    expect((await requester(agentToken)(`/api/projects/${w.project}`)).status).toBe(401);
    expect((await w.owner.req(`/api/projects/${w.project}`)).status).toBe(404);
    const listed = (await (await w.owner.req("/api/projects")).json()) as { projects: Array<{ project: string }> };
    expect(listed.projects.map((p) => p.project)).not.toContain(w.project);

    // Audited: who, what, when.
    const audit = await deleteAudit(w.project);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ status: "succeeded", actor_id: w.owner.userId });
    expect(audit[0]!.details).toMatchObject({ project: w.project, displayName: `${marker} app`, role: "owner", pendingPurge: false });
    expect(typeof audit[0]!.details.deletedAt).toBe("string");

    // A new project with the same slug starts empty.
    const again = await w.owner.req(`/api/orgs/${w.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: w.project }) });
    expect(again.status, await again.clone().text()).toBe(201);
    for (const path of [`/api/projects/${w.project}`, `/api/projects/${w.project}/secrets`, `/api/projects/${w.project}/approvals`]) {
      const read = await w.owner.req(path);
      expect(read.status, path).toBe(200);
      expect(await read.text(), path).not.toContain(marker);
    }
    const sandbox = (await (await w.owner.req(`/api/projects/${w.project}/sandbox`)).json()) as { sandbox: unknown };
    expect(sandbox.sandbox).toBeNull();
    const renamed = (await (await w.owner.req("/api/projects")).json()) as { projects: Array<{ project: string; displayName: unknown }> };
    expect(renamed.projects.find((p) => p.project === w.project)?.displayName).toBeNull();
    expect(await countRows("project_retention_settings", w.project)).toBe(0);
  });

  test("an admin may delete a project", async () => {
    const w = await world();
    const res = await del(w.admin.req, w.project);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await countRows("projects", w.project)).toBe(0);
    expect((await deleteAudit(w.project))[0]).toMatchObject({ status: "succeeded", actor_id: w.admin.userId });
  });

  test("an agent, a builder, a viewer, another org and a signed-out caller are refused; agent and builder refusals are audited", async () => {
    const w = await world();
    const issued = await w.owner.req(`/api/orgs/${w.orgId}/mcp-tokens`, {
      method: "POST",
      body: JSON.stringify({ projectId: w.project, scopes: ["read", "edit", "deploy"], clientName: "claude-code" }),
    });
    expect(issued.status).toBe(201);
    const agent = requester(((await issued.json()) as { token: string }).token);

    const byAgent = await del(agent, w.project);
    expect(byAgent.status).toBe(403);
    expect(((await byAgent.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_TOKEN_CALLER");
    const byBuilder = await del(w.builder.req, w.project);
    expect(byBuilder.status).toBe(403);
    expect(((await byBuilder.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_ROLE");
    const byViewer = await del(w.viewer.req, w.project);
    expect(byViewer.status).toBe(403);
    expect(((await byViewer.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_ROLE");
    const byOutsider = await del(w.outsider.req, w.project);
    expect(byOutsider.status).toBe(403);
    expect(((await byOutsider.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_ORG");
    const signedOut = await studioApp.request(
      `/api/projects/${w.project}`,
      { method: "DELETE", body: JSON.stringify({ confirmProject: w.project }) },
      studioEnv,
    );
    expect(signedOut.status).toBe(401);

    expect(await countRows("projects", w.project)).toBe(1);
    const audit = await deleteAudit(w.project);
    expect(audit.filter((a) => a.status === "forbidden").map((a) => a.details.code)).toEqual(
      expect.arrayContaining(["FORBIDDEN_TOKEN_CALLER", "FORBIDDEN_ROLE"]),
    );
    expect(audit.some((a) => a.status === "succeeded")).toBe(false);
  });

  test("the server needs the slug typed exactly; a missing project is a 404 and is not claimed", async () => {
    const w = await world();
    for (const body of [{}, { confirmProject: w.project.toUpperCase() }, { confirmProject: ` ${w.project}` }, { confirmProject: w.project, extra: 1 }, null]) {
      const res = await del(w.owner.req, w.project, body);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("PROJECT_DELETE_CONFIRMATION_REQUIRED");
    }
    expect(await countRows("projects", w.project)).toBe(1);

    const missing = `never-${crypto.randomUUID().slice(0, 8)}`;
    expect((await del(w.owner.req, missing)).status).toBe(404);
    expect(await countRows("projects", missing)).toBe(0);
  });

  test("a running sandbox deploy or environment deploy refuses the delete and nothing changes; a finished or stale one does not", async () => {
    const w = await world();
    const now = Date.now();
    await db
      .prepare("INSERT INTO sandbox_deploys (deploy_id, project_id, sandbox_id, env_name, status, started_at) VALUES (?, ?, 'sbx-x', 'preview', 'running', ?)")
      .bind(`sbxdep_${crypto.randomUUID()}`, w.project, new Date(now - 10_000).toISOString())
      .run();
    const refused = await del(w.owner.req, w.project);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("DEPLOY_RUNNING");
    expect(await countRows("projects", w.project)).toBe(1);
    expect(await countRows("studio_project_purges", w.project)).toBe(0);
    expect((await deleteAudit(w.project)).map((a) => a.details.code)).toContain("DEPLOY_RUNNING");

    // The sandbox deploy finished; an environment deploy has written a step and no deployments row yet.
    await db.prepare("UPDATE sandbox_deploys SET status = 'succeeded' WHERE project_id = ?").bind(w.project).run();
    const deployId = `dep_${crypto.randomUUID()}`;
    await db
      .prepare(
        `INSERT INTO deployment_steps (step_id, deploy_id, project_id, env_name, step_order, step_name, resource_kind, resource_name, action, status, summary, created_at)
         VALUES (?, ?, ?, 'production', 1, 'database', 'd1', 'db', 'create', 'succeeded', 'Created', ?)`,
      )
      .bind(`dstep_${crypto.randomUUID()}`, deployId, w.project, new Date(now - 5_000).toISOString())
      .run();
    expect((await del(w.owner.req, w.project)).status).toBe(409);
    expect(await countRows("projects", w.project)).toBe(1);

    // That deploy stopped long ago (its step is older than the running window): the delete goes ahead.
    await db
      .prepare("UPDATE deployment_steps SET created_at = ? WHERE deploy_id = ?")
      .bind(new Date(now - 60 * 60_000).toISOString(), deployId)
      .run();
    const res = await del(w.owner.req, w.project);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await countRows("projects", w.project)).toBe(0);
    expect(await countRows("deployment_steps", w.project)).toBe(0);
  });

  test("a delete during a sandbox deploy is refused; a project deleted before the upload gets no Worker; an unstarted claim is given back", async () => {
    const w = await world();
    const platform = getStudioSandboxPlatform() as unknown as { ensureDatabase: (...args: unknown[]) => Promise<unknown> };
    const original = platform.ensureDatabase;
    const sandboxId = `sbx-${w.project}`;

    // While the deploy runs (its sandbox database is being made), the API refuses a delete: the deploy is recorded as
    // running from before it read any secret.
    let midDelete: Response | null = null;
    platform.ensureDatabase = async function (this: unknown, ...args: unknown[]) {
      midDelete ??= await del(w.owner.req, w.project);
      return original.apply(this, args);
    };
    try {
      const deploy = await w.owner.req(`/api/projects/${w.project}/sandbox/deploy`, { method: "POST", body: JSON.stringify({ orgId: w.orgId }) });
      expect(deploy.status, await deploy.clone().text()).toBe(200);
    } finally {
      platform.ensureDatabase = original;
    }
    expect(midDelete).not.toBeNull();
    expect(midDelete!.status).toBe(409);
    expect(((await midDelete!.json()) as { error: { code: string } }).error.code).toBe("DEPLOY_RUNNING");
    expect(await countRows("projects", w.project)).toBe(1);
    expect(getStudioSandboxPlatform().getWorker("px-sandboxes", sandboxId)).not.toBeNull();

    // A redeploy that outlives the running window meets a delete (simulated: the projects row goes while the database
    // step runs). Nothing is uploaded: the sandbox is destroyed and the deploy is refused.
    const w2 = await world();
    const sandbox2 = `sbx-${w2.project}`;
    platform.ensureDatabase = async function (this: unknown, ...args: unknown[]) {
      await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(w2.project).run();
      return original.apply(this, args);
    };
    let late: Response;
    try {
      late = await w2.owner.req(`/api/projects/${w2.project}/sandbox/deploy`, { method: "POST", body: JSON.stringify({ orgId: w2.orgId }) });
    } finally {
      platform.ensureDatabase = original;
    }
    expect(late.status, await late.clone().text()).toBe(404);
    expect(((await late.json()) as { error: { code: string } }).error.code).toBe("PROJECT_NOT_FOUND");
    expect(getStudioSandboxPlatform().getWorker("px-sandboxes", sandbox2)).toBeNull();
    expect(getStudioSandboxPlatform().getDatabase(sandbox2)).toBeNull();
    expect(await countRows("studio_sandboxes", w2.project)).toBe(0);

    // The slug is deleted and created again by another org while the deploy runs: nothing of the old org's is uploaded
    // into the new owner's sandbox slot, and the new owner's project and secret are untouched.
    const w4 = await world();
    const sandbox4 = `sbx-${w4.project}`;
    const other = await signIn("new-owner");
    platform.ensureDatabase = async function (this: unknown, ...args: unknown[]) {
      await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(w4.project).run();
      const created = await other.req(`/api/orgs/${other.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: w4.project }) });
      expect(created.status, await created.clone().text()).toBe(201);
      const secret = await other.req(`/api/projects/${w4.project}/secrets`, {
        method: "POST",
        body: JSON.stringify({ ref: "new_owner_key", label: "new owner key", value: "sk_test_new_owner" }),
      });
      expect(secret.status, await secret.clone().text()).toBeLessThan(300);
      return original.apply(this, args);
    };
    let stolen: Response;
    try {
      stolen = await w4.owner.req(`/api/projects/${w4.project}/sandbox/deploy`, { method: "POST", body: JSON.stringify({ orgId: w4.orgId }) });
    } finally {
      platform.ensureDatabase = original;
    }
    expect(stolen.status, await stolen.clone().text()).toBe(404);
    expect(getStudioSandboxPlatform().getWorker("px-sandboxes", sandbox4)).toBeNull();
    const owner4 = await db.prepare("SELECT org_id FROM projects WHERE project_id = ?").bind(w4.project).first<{ org_id: string }>();
    expect(owner4?.org_id).toBe(other.orgId);
    expect(await (await other.req(`/api/projects/${w4.project}/secrets`)).text()).toContain("new_owner_key");
    expect(await countRows("studio_sandboxes", w4.project)).toBe(0);

    // A deploy refused before it starts (a live payment key) gives its running claim back: a delete goes ahead at once.
    const w3 = await world();
    const refused = await w3.owner.req(`/api/projects/${w3.project}/sandbox/deploy`, {
      method: "POST",
      body: JSON.stringify({ orgId: w3.orgId, secrets: { STRIPE_SECRET_KEY: ["sk", "live", "canary_delete_claim"].join("_") } }),
    });
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect(await countRows("sandbox_deploys", w3.project)).toBe(0);
    expect((await del(w3.owner.req, w3.project)).status).toBe(200);
  });

  test("late writes of a deploy after the delete: the same org can't claim the slug by a write; create starts it empty", async () => {
    const w = await world();
    expect((await del(w.owner.req, w.project)).status).toBe(200);
    const marker = `late${crypto.randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();
    // A deploy that was running when the project went writes its rows afterwards. A Studio of now refuses them (story 16.8);
    // one from before kept no record of what it deleted, and its database may still have such rows.
    const late = () => db.prepare("INSERT INTO deployment_steps (step_id, deploy_id, project_id) VALUES ('late', 'late', ?)").bind(w.project).run();
    await expect(late()).rejects.toThrow(/OWNER_DELETED/);
    await db.prepare("DELETE FROM studio_deletions WHERE kind = 'project' AND id = ?").bind(w.project).run();
    await db
      .prepare(
        `INSERT INTO studio_secret_vault (id, org_id, project_id, ref, kind, label, app_or_brick, ciphertext_b64, iv_b64, key_hint, created_by, updated_at)
         VALUES (?, ?, ?, ?, 'api_key', ?, 'app', 'x', 'y', 'abcd', 'usr', ?)`,
      )
      .bind(`sec_${marker}`, w.orgId, w.project, `${marker}_key`, `${marker} key`, now)
      .run();
    await db
      .prepare(
        `INSERT INTO deployment_steps (step_id, deploy_id, project_id, env_name, step_order, step_name, resource_kind, resource_name, action, status, summary, created_at)
         VALUES (?, ?, ?, 'production', 1, 'database', 'd1', 'db', 'create', 'succeeded', ?, ?)`,
      )
      .bind(`dstep_${marker}`, `dep_${marker}`, w.project, `${marker} step`, now)
      .run();

    // A write from the same org would claim the slug onto those rows: refused.
    const write = await w.owner.req(`/api/projects/${w.project}/secrets`, {
      method: "POST",
      body: JSON.stringify({ ref: "fresh_key", label: "fresh key", value: "sk_test_fresh" }),
    });
    expect(write.status, await write.clone().text()).toBe(409);
    expect(((await write.json()) as { error: { code: string } }).error.code).toBe("PROJECT_NOT_CREATED");
    expect(await countRows("projects", w.project)).toBe(0);

    // Creating it purges first: it starts empty, with none of the late secrets or steps.
    const created = await w.owner.req(`/api/orgs/${w.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: w.project }) });
    expect(created.status, await created.clone().text()).toBe(201);
    expect(await (await w.owner.req(`/api/projects/${w.project}/secrets`)).text()).not.toContain(marker);
    expect(await countRows("studio_secret_vault", w.project)).toBe(0);
    expect(await countRows("deployment_steps", w.project)).toBe(0);
  });
});
