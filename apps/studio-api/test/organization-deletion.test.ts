// Story 16.8: deleting an organization while other things go on, and finishing a deletion that could not be finished at once.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { claimEnvironment } from "../src/deploy/environment-claim.ts";

import { app as studioApp, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { deleteOrganization } from "../src/organization-deletion.ts";
import { DurableSandboxPlatform, sandboxDurableObjectName } from "../src/sandbox-do.ts";
import type { SandboxDoNamespace } from "../src/sandbox-do.ts";
import { before } from "./before-statement.ts";

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB;
const sandboxes = studioEnv.SANDBOX_DO as unknown as SandboxDoNamespace;
/** The first statement of the batch that ends access. */
const DELETION = /INSERT OR REPLACE INTO studio_deletions .*'organization'/s;

type Json = Record<string, any>;
async function person(label: string) {
  const email = `orgdel-${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const send = async (bearer: string | null, method: string, path: string, body?: unknown, withEnv = studioEnv) => {
    const res = await studioApp.request(
      path,
      {
        method,
        headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      withEnv,
    );
    const text = await res.text();
    return { status: res.status, body: (/^[[{]/.test(text) ? JSON.parse(text) : { text }) as Json };
  };
  const made = await send(null, "POST", "/api/auth/signup", { email, password: "Password12345!", name: label });
  expect(made.status).toBe(201);
  const token = made.body.token as string;
  return {
    id: made.body.user.id as string,
    email,
    send: (method: string, path: string, body?: unknown, withEnv = studioEnv) => send(token, method, path, body, withEnv),
    as: (bearer: string, method: string, path: string, body?: unknown) => send(bearer, method, path, body),
  };
}
type Person = Awaited<ReturnType<typeof person>>;

async function organization(owner: Person, projects = 1) {
  const { org } = (await owner.send("POST", "/api/orgs", { name: "Goes" })).body;
  const slugs = Array.from({ length: projects }, () => `orgdel-${crypto.randomUUID().slice(0, 8)}`);
  for (const project of slugs) expect((await owner.send("POST", `/api/orgs/${org.id}/projects`, { project })).status).toBe(201);
  return { id: org.id as string, project: slugs[0]!, slugs };
}
async function join(owner: Person, orgId: string, who: Person, role: string) {
  const { invite } = (await owner.send("POST", `/api/orgs/${orgId}/members`, { email: who.email, role })).body;
  expect((await who.send("POST", `/api/me/invites/${invite.id}/accept`, { expectedRole: role })).status).toBe(200);
}
const one = (sql: string, ...binds: unknown[]) =>
  db
    .prepare(sql)
    .bind(...binds)
    .first<Json>();
const isThere = async (orgId: string) => (await one("SELECT 1 AS n FROM studio_orgs WHERE id = ?", orgId)) !== null;

const environmentOf = (org: { id: string; project: string }) =>
  ({
    projectId: org.project,
    orgId: org.id,
    envName: "preview",
    target: { accountId: "a".repeat(32) },
    buildHash: null,
    deployedState: null,
  }) as unknown as Parameters<typeof claimEnvironment>[1];
const failingPurge = () => {
  const real = studioEnv.BLUEPRINT_DO;
  return {
    ...studioEnv,
    BLUEPRINT_DO: {
      idFromName: (name: string) => real.idFromName(name),
      get: (id: DurableObjectId) => ({
        fetch: (url: string, init?: RequestInit) => (String(url).includes("/purge") ? Promise.reject(new Error("no answer")) : real.get(id).fetch(url, init)),
      }),
    },
  } as unknown as StudioApiEnv;
};

beforeAll(() => ensureStudioD1Schema(db));

describe("a deploy and the deletion of its organization", () => {
  test("a deploy that begins right before the deletion stops it, and nothing is deleted", async () => {
    const owner = await person("before");
    const org = await organization(owner);
    let claim: Awaited<ReturnType<typeof claimEnvironment>> | undefined;
    const deploying = before(DELETION, async () => (claim = await claimEnvironment(db, environmentOf(org), "dep_before", false)));
    const answer = await owner.send("DELETE", `/api/orgs/${org.id}`, undefined, deploying);
    expect([answer.status, answer.body.error.code]).toEqual([409, "ORG_DEPLOY_RUNNING"]);
    expect(await isThere(org.id)).toBe(true);
    expect((await owner.send("GET", `/api/projects/${org.project}/secrets`)).status).toBe(200);
    await claim!.release();
    await db
      .prepare(
        "INSERT INTO project_environments (project_id, org_id, env_name, account_id, account_name, token_ref, updated_at) VALUES (?, ?, 'preview', 'acc', 'Our account', 't', '2026')",
      )
      .bind(org.project, org.id)
      .run();
    const deleted = await owner.send("DELETE", `/api/orgs/${org.id}`);
    expect(deleted.body).toMatchObject({ finished: true, environmentsKept: [{ project: org.project, envName: "preview", accountName: "Our account" }] });
  });

  test("a deploy or rollback that begins right after it is refused before it touches the app, also for a deleted project", async () => {
    const owner = await person("after");
    const org = await organization(owner, 2);
    const refusals: unknown[] = [];
    const begin = () => claimEnvironment(db, environmentOf(org), "dep_after", false).catch((error: unknown) => refusals.push(error));
    expect((await owner.send("DELETE", `/api/orgs/${org.id}`, undefined, before(DELETION, begin, 0, true))).body).toMatchObject({ finished: true });
    expect(refusals).toEqual([expect.objectContaining({ code: "OWNER_DELETED", status: 410 })]);
    expect(await one("SELECT 1 AS n FROM environment_deploy_claims WHERE project_id = ?", org.project)).toBeNull();

    const other = await organization(owner);
    expect((await owner.send("DELETE", `/api/projects/${other.project}`, { confirmProject: other.project })).status).toBe(200);
    await expect(claimEnvironment(db, environmentOf(other), "dep_late", false)).rejects.toMatchObject({ code: "OWNER_DELETED" });
  });
});

describe("who may delete it, asked again in the write", () => {
  test("an owner who lost the role meanwhile deletes nothing", async () => {
    const owner = await person("lost");
    const org = await organization(owner);
    for (const [change, code] of [
      ["UPDATE studio_org_members SET role = 'admin' WHERE org_id = ? AND user_id = ?", "FORBIDDEN_ROLE"],
      ["DELETE FROM studio_org_members WHERE org_id = ? AND user_id = ?", "FORBIDDEN_ORG"],
    ] as const) {
      await db.prepare("UPDATE studio_org_members SET role = 'owner' WHERE org_id = ?").bind(org.id).run();
      const meanwhile = before(DELETION, () => db.prepare(change).bind(org.id, owner.id).run());
      const answer = await owner.send("DELETE", `/api/orgs/${org.id}`, undefined, meanwhile);
      expect([answer.status, answer.body.error?.code]).toEqual([403, code]);
      expect(await isThere(org.id)).toBe(true);
      expect(await one("SELECT 1 AS n FROM projects WHERE project_id = ?", org.project)).not.toBeNull();
    }
  });

  test("a suspended organization stays, also when it is suspended meanwhile", async () => {
    const owner = await person("suspended");
    const org = await organization(owner);
    const suspend = () =>
      db
        .prepare("INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES ('organization', ?, 'x', '2026', 'op')")
        .bind(org.id)
        .run();
    const answer = await owner.send("DELETE", `/api/orgs/${org.id}`, undefined, before(DELETION, suspend));
    expect([answer.status, answer.body.error.code]).toEqual([401, "ORGANIZATION_SUSPENDED"]);
    expect((await owner.send("DELETE", `/api/orgs/${org.id}`)).body.error.code).toBe("ORGANIZATION_SUSPENDED");
    expect(await isThere(org.id)).toBe(true);
  });

  test("with other members: they lose access, keep their sign-in and get a personal organization", async () => {
    const [owner, member] = [await person("owner"), await person("member")];
    const org = await organization(owner);
    await join(owner, org.id, member, "admin");
    const { token } = (
      await member.send("POST", `/api/orgs/${org.id}/mcp-tokens`, {
        clientName: "agent",
        projectId: org.project,
        scopes: ["read"],
      })
    ).body;
    expect(token, "a token was made").toMatch(/^px_mcp_/);
    expect((await member.send("DELETE", `/api/orgs/${org.id}`)).body.error.code).toBe("FORBIDDEN_ROLE");
    await db.prepare("DELETE FROM studio_org_members WHERE user_id = ? AND org_id <> ?").bind(member.id, org.id).run();

    const answer = await owner.send("DELETE", `/api/orgs/${org.id}`);
    expect(answer.body).toMatchObject({ finished: true, membersWithoutAccess: 1, environmentsKept: [] });
    expect(answer.body.message).toContain("Cloudflare account keep running and are not deleted");
    expect((await member.as(token, "GET", `/api/projects/${org.project}/secrets`)).status).toBe(401);
    expect((await member.send("GET", `/api/projects/${org.project}/secrets`)).status).toBe(404);
    expect((await member.send("GET", "/api/auth/me")).status).toBe(200);
    expect(await one("SELECT org_id FROM studio_org_members WHERE user_id = ?", member.id)).toEqual({ org_id: `org_personal_${member.id}` });
    // Only the person who deleted it is told more than somebody who was never in it.
    expect((await member.send("DELETE", `/api/orgs/${org.id}`)).body.error.code).toBe("FORBIDDEN_ORG");
  });
});

describe("a deletion that is not finished at once", () => {
  test("says so, keeps everybody out, and the same owner finishes it", async () => {
    const [owner, other] = [await person("unfinished"), await person("bystander")];
    const org = await organization(owner);
    const first = await owner.send("DELETE", `/api/orgs/${org.id}`, undefined, failingPurge());
    expect(first).toMatchObject({ status: 202, body: { finished: false, pendingPurges: [org.project], deletedProjects: [] } });
    expect(first.body).not.toHaveProperty("deletedOrgId");
    expect((await owner.send("GET", `/api/projects/${org.project}/secrets`)).status).toBe(404);
    expect((await other.send("DELETE", `/api/orgs/${org.id}`)).status).toBe(403);
    expect(await one("SELECT 1 AS n FROM studio_project_purges WHERE project_id = ?", org.project)).not.toBeNull();
    expect((await owner.send("DELETE", `/api/orgs/${org.id}`)).body).toMatchObject({ finished: true, deletedProjects: [org.project] });
    expect(await one("SELECT 1 AS n FROM studio_project_purges WHERE project_id = ?", org.project)).toBeNull();
    // And once more: there is nothing left, and nothing else happens.
    expect(await owner.send("DELETE", `/api/orgs/${org.id}`)).toMatchObject({ status: 200, body: { finished: true, deletedProjects: [] } });
  });

  test("a personal organization that is made again is a new one: nothing of the old one is in it", async () => {
    const owner = await person("personal");
    const id = `org_personal_${owner.id}`;
    const slug = `orgdel-${crypto.randomUUID().slice(0, 8)}`;
    expect((await owner.send("POST", `/api/orgs/${id}/projects`, { project: slug })).status).toBe(201);
    // An invitation is under way while the organization is deleted and the person's next one is made.
    let next = "";
    const meanwhile = before(/INSERT OR IGNORE INTO studio_org_invites/, async () => {
      expect((await owner.send("DELETE", `/api/orgs/${id}`, undefined, failingPurge())).status).toBe(202);
      next = (await owner.send("GET", "/api/orgs")).body.orgs[0].id;
    });
    const late = await owner.send("POST", `/api/orgs/${id}/members`, { email: "late@example.test", role: "viewer" }, meanwhile);
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect(late.status).toBeLessThan(500);
    expect(next).toBe(`${id}_1`);
    expect(await one("SELECT 1 AS n FROM studio_org_invites WHERE email = 'late@example.test'")).toBeNull();
    expect(JSON.stringify((await owner.send("GET", `/api/orgs/${next}/audit-logs`)).body)).not.toContain(slug);
    // The same request goes on with the old one and leaves the new one alone.
    expect((await owner.send("POST", `/api/orgs/${next}/projects`, { project: `${slug}-new` })).status).toBe(201);
    expect((await owner.send("DELETE", `/api/orgs/${id}`)).body).toMatchObject({ finished: true, deletedProjects: [slug] });
    expect((await owner.send("GET", `/api/projects/${slug}-new/secrets`)).status).toBe(200);
    expect((await owner.send("DELETE", `/api/orgs/${next}`)).body).toMatchObject({ finished: true });
    expect((await owner.send("GET", "/api/orgs")).body.orgs.map((o: Json) => o.id)).toEqual([`${id}_2`]);
  });

  test("the answer of the write got lost: it is still told as it is", async () => {
    const owner = await person("lost-answer");
    const org = await organization(owner);
    const lost = before(DELETION, () => Promise.reject(new Error("the connection broke")), 0, true);
    expect(await owner.send("DELETE", `/api/orgs/${org.id}`, undefined, lost)).toMatchObject({
      status: 200,
      body: { finished: true, deletedProjects: [org.project] },
    });
    const none = before(DELETION, () => Promise.reject(new Error("the connection broke")));
    const other = await organization(owner);
    expect((await owner.send("DELETE", `/api/orgs/${other.id}`, undefined, none)).status).toBe(500);
    expect(await isThere(other.id)).toBe(true);
  });

  test("two owners at once: one deletes it, the other is told that it is gone", async () => {
    const [owner, second] = [await person("first"), await person("second")];
    const org = await organization(owner);
    await join(owner, org.id, second, "owner");
    let theirs: Json = {};
    const meanwhile = before(DELETION, async () => (theirs = await second.send("DELETE", `/api/orgs/${org.id}`)));
    expect((await owner.send("DELETE", `/api/orgs/${org.id}`, undefined, meanwhile)).body.error.code).toBe("FORBIDDEN_ORG");
    expect(theirs).toMatchObject({ status: 200, body: { finished: true, membersWithoutAccess: 1 } });
  });

  test("one request does as much as it has time for, and an operator goes on", async () => {
    const [owner, operator] = [await person("large"), await person("operator")];
    const org = await organization(owner, 3);
    const caller = { kind: "session", userId: owner.id, author: { type: "human", id: owner.id } } as unknown as Parameters<
      typeof deleteOrganization
    >[0]["caller"];
    const request = new Request("https://studio.example/api/orgs/x");
    const round = (budget: { projects: number; ms: number }) => deleteOrganization({ env: studioEnv, request, caller, orgId: org.id, options: {}, budget });
    expect((await round({ projects: 2, ms: 60_000 })).body.pendingPurges).toHaveLength(1);
    expect(await round({ projects: 2, ms: 0 })).toMatchObject({ status: 202, body: { deletedProjects: [] } });

    const asOperator = { ...studioEnv, PX_PLATFORM_OPERATORS: operator.id };
    expect((await owner.send("POST", "/api/admin/deletions/finish", {}, asOperator)).status).toBe(403);
    expect((await operator.send("GET", "/api/admin/sign-up", undefined, asOperator)).body.openDeletions).toBeGreaterThanOrEqual(1);
    expect(await operator.send("POST", "/api/admin/deletions/finish", {}, asOperator)).toMatchObject({ status: 200, body: { finished: true, left: 0 } });
    expect((await owner.send("DELETE", `/api/orgs/${org.id}`)).body).toMatchObject({ finished: true, deletedProjects: [] });
  });
});

describe("a request that was under way", () => {
  test("is told that its organization was deleted, and leaves no agent token", async () => {
    const owner = await person("token");
    const org = await organization(owner);
    const meanwhile = before(/INSERT (OR IGNORE )?INTO studio_mcp_tokens/, () => owner.send("DELETE", `/api/orgs/${org.id}`));
    const answer = await owner.send("POST", `/api/orgs/${org.id}/mcp-tokens`, { clientName: "late", projectId: org.project, scopes: ["read"] }, meanwhile);
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(answer.status).toBeLessThan(500);
    expect(await one("SELECT 1 AS n FROM studio_mcp_tokens WHERE org_id = ?", org.id)).toBeNull();
  });

  test("an address that is logged late is not kept, and a log row that is no JSON does not stop the deletion", async () => {
    const owner = await person("log");
    const org = await organization(owner);
    await db
      .prepare(
        "INSERT INTO studio_audit_logs (id, ts, org_id, actor_type, actor_id, actor, action, status, target_ref, metadata_json, details_json, ip_hash, created_at) VALUES (?, '2020', ?, 'human', 'x', 'x', 'old', 'succeeded', 'x', 'not json', '{\"email\":\"old@example.test\"}', 'x', '2020')",
      )
      .bind(`audit_${crypto.randomUUID()}`, org.id)
      .run();
    const meanwhile = before(/INSERT INTO studio_audit_logs/, async () => expect((await owner.send("DELETE", `/api/orgs/${org.id}`)).status).toBe(200));
    expect((await owner.send("POST", `/api/orgs/${org.id}/members`, { email: "late-log@example.test", role: "viewer" }, meanwhile)).status).toBe(202);
    for (const table of ["studio_audit_logs", "studio_audit_log"]) {
      const { results } = await db.prepare(`SELECT * FROM ${table} WHERE org_id = ?`).bind(org.id).all();
      expect(results!.length).toBeGreaterThan(1);
      expect(JSON.stringify(results)).not.toContain("@example.test");
    }
  });

  test("a setting saved right after it: 410, and it is not there when the name is used again", async () => {
    const [owner, next] = [await person("secret"), await person("next")];
    const org = await organization(owner);
    const meanwhile = before(/INSERT INTO project_retention_settings/, () => owner.send("DELETE", `/api/orgs/${org.id}`));
    const late = await owner.send("PUT", `/api/projects/${org.project}/settings/retention`, { runRetentionDays: 3 }, meanwhile);
    expect(late).toMatchObject({ status: 410, body: { error: { code: "OWNER_DELETED" } } });
    expect((await next.send("POST", `/api/orgs/org_personal_${next.id}/projects`, { project: org.project })).status).toBe(201);
    expect(await one("SELECT 1 AS n FROM project_retention_settings WHERE project_id = ?", org.project)).toBeNull();
  });
});

describe("the objects of a deleted project", () => {
  const storageOf = async (stub: unknown) =>
    runInDurableObject(stub as never, async (_: unknown, { storage }: any) => {
      const tables: { name: string }[] = storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'")
        .toArray();
      const rows = tables.filter(({ name }) => storage.sql.exec(`SELECT 1 FROM "${name}" LIMIT 1`).toArray().length > 0).map(({ name }) => name);
      return { rows, keys: [...(await storage.list()).keys()], alarm: await storage.getAlarm() };
    });
  const EMPTY = { rows: [], keys: [], alarm: null };
  const worker = (sandboxId: string) =>
    ({
      dispatchNamespace: "px-sandboxes",
      sandboxId,
      code: "export default {}",
      buildHash: "b",
      codeHash: "c",
      secrets: {},
      cronTriggers: [],
      queues: [],
      workflows: [],
    }) as never;

  test("a sandbox takes nothing more: not from a new request, nor from one that began before", async () => {
    const owner = await person("sandbox");
    const org = await organization(owner);
    const platform = new DurableSandboxPlatform(sandboxes, org.project);
    const id = `sbx-${org.project}`;
    await platform.ensureDatabase(id);
    await platform.putWorker(worker(id));
    const bindings = (await platform.getDatabaseBindings(id))!;
    const stub = sandboxes.get(sandboxes.idFromName(sandboxDurableObjectName(org.project, id)));
    const held = await runInDurableObject(stub as never, (object: any) => object.platform.getDatabase(id).rawD1);
    expect((await storageOf(stub)).alarm).not.toBeNull();
    await db
      .prepare(
        "INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, build_hash, code_hash, graph_hash, preview_url, created_at, expires_at) VALUES (?, ?, ?, 'b', 'c', 'g', 'u', '2026', '2099')",
      )
      .bind(id, org.project, org.id)
      .run();

    expect((await owner.send("DELETE", `/api/orgs/${org.id}`)).body).toMatchObject({ finished: true });
    expect(await storageOf(stub)).toEqual(EMPTY);
    await expect(platform.ensureDatabase(id)).rejects.toThrow(/was deleted/);
    await expect(platform.putWorker(worker(id))).rejects.toThrow(/was deleted/);
    await expect(platform.applyMigration(id, { name: "m", sql: "CREATE TABLE late (a)", sha256: "x" })).rejects.toThrow(/was deleted/);
    await expect(platform.ensureTestStore(["CREATE TABLE late (a)"])).rejects.toThrow(/is gone/);
    await expect(bindings.rawD1.prepare("CREATE TABLE late (a)").run()).rejects.toThrow(/is gone/);
    const inside = await runInDurableObject(stub as never, () => held.prepare("CREATE TABLE late (a)").run().then(String, String));
    expect(inside).toMatch(/is gone/);
    await platform.refreshStopped(id);
    expect(await storageOf(stub)).toEqual(EMPTY);
  });

  test("a sandbox under an id of its own goes too, when its deploy failed before Studio had a row for it", async () => {
    const owner = await person("own-id");
    const org = await organization(owner);
    const platform = new DurableSandboxPlatform(sandboxes, org.project);
    await platform.ensureDatabase("my-own-id");
    await platform.putWorker(worker("my-own-id"));
    await db
      .prepare(
        "INSERT INTO sandbox_deploys (deploy_id, project_id, sandbox_id, env_name, status, started_at) VALUES (?, ?, 'my-own-id', 'preview', 'failed', '2026')",
      )
      .bind(`sbxdep_${crypto.randomUUID()}`, org.project)
      .run();
    // Another project has a sandbox with the same id by now: that one is not this project's, and keeps its row.
    const other = await organization(owner);
    await db
      .prepare(
        "INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, build_hash, code_hash, graph_hash, preview_url, created_at, expires_at) VALUES ('my-own-id', ?, ?, 'b', 'c', 'g', 'u', '2026', '2099')",
      )
      .bind(other.project, other.id)
      .run();
    expect((await owner.send("DELETE", `/api/orgs/${org.id}`)).body).toMatchObject({ finished: true });
    expect(await storageOf(sandboxes.get(sandboxes.idFromName(sandboxDurableObjectName(org.project, "my-own-id"))))).toEqual(EMPTY);
    expect(await db.prepare("SELECT status FROM studio_sandboxes WHERE sandbox_id = 'my-own-id'").first()).toEqual({ status: "active" });
  });

  test("a sandbox that can't be stopped is said to answer still, and an operator stops it", async () => {
    const [owner, operator] = [await person("no-answer"), await person("operator-2")];
    const org = await organization(owner);
    const id = `sbx-${org.project}`;
    const platform = new DurableSandboxPlatform(sandboxes, org.project);
    await platform.putWorker(worker(id));
    await db
      .prepare(
        "INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, build_hash, code_hash, graph_hash, preview_url, created_at, expires_at) VALUES (?, ?, ?, 'b', 'c', 'g', 'u', '2026', '2099')",
      )
      .bind(id, org.project, org.id)
      .run();
    const deaf = {
      ...studioEnv,
      SANDBOX_DO: { idFromName: () => "x", get: () => ({ call: () => Promise.reject(new Error("no answer")) }) },
    } as unknown as StudioApiEnv;
    const answer = await owner.send("DELETE", `/api/orgs/${org.id}`, undefined, deaf);
    expect(answer.status).toBe(202);
    expect(answer.body.message).toContain("1 preview could not be stopped");
    // The operator's request can't purge it either, but stops it.
    const asOperator = { ...failingPurge(), PX_PLATFORM_OPERATORS: operator.id };
    expect((await operator.send("POST", "/api/admin/deletions/finish", {}, asOperator)).status).toBe(202);
    const visit = await platform.dispatchRequest(new Request("https://x.example/", { headers: { "x-px-sandbox-id": id } }));
    expect(visit.status).not.toBe(200);
    expect((await operator.send("POST", "/api/admin/deletions/finish", {}, { ...studioEnv, PX_PLATFORM_OPERATORS: operator.id })).status).toBe(200);
  });

  test("an empty blueprint that is setting its alarm while it is emptied sets none", async () => {
    const owner = await person("arming");
    const org = await organization(owner);
    const stub = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(org.project));
    const armed = await runInDurableObject(stub as never, async (object: any) => {
      await object.purgeAllState();
      const real = object.env.STUDIO_DB;
      let purge: Promise<unknown> | undefined;
      const due = { bind: () => ({ all: async () => ({ results: [] }), first: async () => ({ next: "2099-01-01T00:00:00.000Z" }) }) };
      object.env = {
        ...object.env,
        STUDIO_DB: {
          prepare: (sql: string) => {
            if (purge || !/MIN\(expires_at\)/.test(sql)) return purge ? real.prepare(sql) : due;
            return {
              bind: () => ({
                first: async () => {
                  purge = object.fetch(new Request(`http://blueprint-do/purge?project=${org.project}`, { method: "POST", body: "{}" }));
                  await purge;
                  return { next: "2099-01-01T00:00:00.000Z" };
                },
              }),
            };
          },
        },
      };
      try {
        return await object.armApprovalExpiry(org.project);
      } finally {
        object.env = { ...object.env, STUDIO_DB: real };
      }
    });
    expect(armed).toBeNull();
    expect(await storageOf(stub)).toEqual(EMPTY);
  });

  test("a sandbox whose contents are not removed yet stops answering at once", async () => {
    const owner = await person("stopped");
    const org = await organization(owner);
    const platform = new DurableSandboxPlatform(sandboxes, org.project);
    const id = `sbx-${org.project}`;
    await platform.putWorker(worker(id));
    await db
      .prepare(
        "INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, build_hash, code_hash, graph_hash, preview_url, created_at, expires_at) VALUES (?, ?, ?, 'b', 'c', 'g', 'u', '2026', '2099')",
      )
      .bind(id, org.project, org.id)
      .run();
    const caller = { kind: "session", userId: owner.id, author: { type: "human", id: owner.id } } as never;
    const request = new Request("https://studio.example/api/orgs/x");
    const none = { env: studioEnv, request, caller, orgId: org.id, options: {}, budget: { projects: 0, ms: 1000 } };
    expect((await deleteOrganization(none)).status).toBe(202);
    const visit = await platform.dispatchRequest(new Request("https://x.example/", { headers: { "x-px-sandbox-id": id } }));
    expect(visit.status).toBe(403);
  });

  test("the blueprint takes no change, no first write and no alarm", async () => {
    const owner = await person("blueprint");
    const org = await organization(owner);
    const stub = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(org.project));
    expect((await owner.send("DELETE", `/api/orgs/${org.id}`)).body).toMatchObject({ finished: true });
    const post = (path: string, body: Json) =>
      stub.fetch(`http://blueprint-do${path}?project=${org.project}`, {
        method: "POST",
        body: JSON.stringify({ project: org.project, orgId: org.id, ...body }),
      });
    expect((await post("/init", {})).status).toBe(404);
    const frame = { type: "inbox", kind: "approval", id: "x", event: "created", title: "x", risk: "low" };
    await post("/inbox-broadcast", frame);
    // A first write would take the free name for the deleted organization.
    const create = await post("/init", { create: true }).then(
      (res) => res.status,
      (error: unknown) => String(error),
    );
    expect(create === 404 || /OWNER_DELETED/.test(String(create)), String(create)).toBe(true);
    expect(await one("SELECT 1 AS n FROM projects WHERE project_id = ?", org.project)).toBeNull();
    expect(await storageOf(stub)).toEqual(EMPTY);
  });
});
