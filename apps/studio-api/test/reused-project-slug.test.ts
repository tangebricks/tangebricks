import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { app as studioApp, ensureStudioD1Schema, getStudioSandboxPlatform } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { splitStatements } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import backfillMigrationSql from "../migrations/0009_backfill_project_purges.sql?raw";
import { ProjectStillExistsError, purgeProjectState } from "../src/project-purge.ts";
import { sandboxDurableObjectName } from "../src/sandbox-do.ts";
import type { SandboxDoNamespace, SandboxDoRpc } from "../src/sandbox-do.ts";

// Project slugs are global (`projects.project_id` is the primary key). When an org is deleted its projects rows go, and
// another org may later create a project with the same slug. Everything Studio keeps per project is keyed by that slug:
// the Blueprint DO (named by the slug), the sandbox DO (`<slug>/<sandboxId>`) and many STUDIO_DB tables. The new
// project must start empty: none of the deleted org's blueprint, revisions, proposals, approvals, secrets, sandbox or
// history may reach it.

const studioEnv = env as unknown as StudioApiEnv;
const sandboxNamespace = studioEnv.SANDBOX_DO as unknown as SandboxDoNamespace;

async function signIn(label: string): Promise<{
  orgId: string;
  req: (path: string, init?: RequestInit, envOverride?: StudioApiEnv) => Promise<Response>;
}> {
  const email = `reuse-${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const res = await studioApp.request(
    "/api/auth/signup",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "Password12345!", name: `Reuse ${label}` }),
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

async function countRows(table: string, column: string, project: string, db = studioEnv.STUDIO_DB): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).bind(project).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** STUDIO_DB, except that `beforeClaim` runs right before project create's claim insert (once). */
function dbRacingTheClaim(real: D1Like, beforeClaim: () => Promise<void>): D1Like {
  let fired = false;
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          const statement = target.prepare(query);
          if (fired || !query.includes("ON CONFLICT(project_id) DO NOTHING")) return statement;
          return {
            bind: (...values: unknown[]) => {
              const bound = statement.bind(...values);
              return {
                bind: (...more: unknown[]) => bound.bind(...more),
                first: <Row>() => bound.first<Row>(),
                all: <Row>() => bound.all<Row>(),
                run: async () => {
                  if (!fired) {
                    fired = true;
                    await beforeClaim();
                  }
                  return bound.run();
                },
              };
            },
          };
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** A Blueprint DO namespace whose `/purge` fails (500); every other request reaches the real object. */
function blueprintWithFailingPurge(): StudioApiEnv["BLUEPRINT_DO"] {
  const real = studioEnv.BLUEPRINT_DO;
  return {
    idFromName: (name: string) => real.idFromName(name),
    idFromString: (id: string) => real.idFromString(id),
    newUniqueId: () => real.newUniqueId(),
    get: (id: DurableObjectId) => {
      const stub = real.get(id);
      return {
        id: stub.id,
        fetch: (input: Request | string | URL, init?: RequestInit) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
          if (url.pathname === "/purge") return Promise.resolve(new Response("purge unavailable", { status: 500 }));
          return stub.fetch(input, init);
        },
      };
    },
  } as unknown as StudioApiEnv["BLUEPRINT_DO"];
}

/** Writes what a project of `org.orgId` holds: a template blueprint, a secret and a hosted sandbox (with its DO database). */
async function buildProject(org: { orgId: string; req: (path: string, init?: RequestInit) => Promise<Response> }, slug: string, marker: string): Promise<void> {
  const created = await org.req(`/api/orgs/${org.orgId}/projects`, {
    method: "POST",
    body: JSON.stringify({ project: slug, templateId: "ai-credits-saas" }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const secret = await org.req(`/api/projects/${slug}/secrets`, {
    method: "POST",
    body: JSON.stringify({ ref: `${marker}_key`, label: `${marker} key`, value: "sk_test_reuse_value" }),
  });
  expect(secret.status, await secret.clone().text()).toBeLessThan(300);
  const deploy = await org.req(`/api/projects/${slug}/sandbox/deploy`, { method: "POST", body: JSON.stringify({ orgId: org.orgId }) });
  expect(deploy.status, await deploy.clone().text()).toBe(200);
  const sandboxId = `sbx-${slug}`;
  const stub = sandboxNamespace.get(sandboxNamespace.idFromName(sandboxDurableObjectName(slug, sandboxId))) as unknown as SandboxDoRpc;
  expect((await stub.call({ op: "ensureDatabase", sandboxId }, Date.now())).ok).toBe(true);
}

/** Asserts the slug holds nothing of a deleted project: no secret, sandbox or blueprint rows or objects. */
async function expectSlugEmpty(slug: string): Promise<void> {
  const sandboxId = `sbx-${slug}`;
  for (const table of [
    "studio_secret_vault",
    "studio_connections_metadata",
    "studio_sandboxes",
    "sandbox_deploys",
    "deployment_steps",
    "studio_builds",
    "builds",
  ]) {
    expect(await countRows(table, "project_id", slug), table).toBe(0);
  }
  expect(getStudioSandboxPlatform().getWorker("px-sandboxes", sandboxId)).toBeNull();
  const stub = sandboxNamespace.get(sandboxNamespace.idFromName(sandboxDurableObjectName(slug, sandboxId))) as unknown as SandboxDoRpc;
  expect(await stub.call({ op: "getDatabaseHandle", sandboxId }, Date.now())).toEqual({ ok: true, value: null });
  const blueprint = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(slug));
  const dump = (await (await blueprint.fetch(`http://blueprint-do/sqlite-dump?project=${slug}`)).json()) as Record<string, unknown[]>;
  expect(dump.revisions).toEqual([]);
}

/** What an org delete did before purges existed: only the projects row went (and no marker was written). */
async function deleteLikeBeforeTheFix(slug: string): Promise<void> {
  await studioEnv.STUDIO_DB.batch([
    studioEnv.STUDIO_DB.prepare("DELETE FROM projects WHERE project_id = ?").bind(slug),
    studioEnv.STUDIO_DB.prepare("DELETE FROM studio_project_purges WHERE project_id = ?").bind(slug),
  ]);
}

describe("a project slug reused after its org was deleted starts empty", () => {
  test("org B's blank project sees none of org A's blueprint, history, proposals, approvals, secrets or sandbox", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const slug = `reuse-${crypto.randomUUID().slice(0, 8)}`;
    const marker = `leakmarker${crypto.randomUUID().slice(0, 6)}`;
    const sandboxId = `sbx-${slug}`;

    // --- Org A builds a project with content ---
    const a = await signIn("a");
    const createA = await a.req(`/api/orgs/${a.orgId}/projects`, {
      method: "POST",
      body: JSON.stringify({ project: slug, templateId: "ai-credits-saas" }),
    });
    expect(createA.status, await createA.clone().text()).toBe(201);

    const opsA = await a.req(`/api/projects/${slug}/ops`, {
      method: "POST",
      body: JSON.stringify({
        baseRevision: 1,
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
    expect(opsA.status, await opsA.clone().text()).toBe(200);

    // A pending proposal, written straight to the project's Blueprint DO.
    const blueprint = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(slug));
    const proposalRes = await blueprint.fetch(`http://blueprint-do/proposals?project=${slug}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project: slug,
        orgId: a.orgId,
        baseRevision: 2,
        author: { type: "agent", id: `agent-${marker}` },
        summary: `${marker} proposal`,
        ops: [
          {
            opId: `op-prop-${marker}`,
            type: "add_entity",
            entity: { name: `${marker}_proposed`, workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] },
          },
        ],
      }),
    });
    expect(proposalRes.status, await proposalRes.clone().text()).toBe(200);

    const secretA = await a.req(`/api/projects/${slug}/secrets`, {
      method: "POST",
      body: JSON.stringify({ ref: `${marker}_key`, label: `${marker} key`, value: "sk_test_reuse_value" }),
    });
    expect(secretA.status).toBeLessThan(300);

    const nowIso = new Date().toISOString();
    await studioEnv.STUDIO_DB.prepare(
      `INSERT INTO studio_approval_requests (id, org_id, project_id, action, env, target, blueprint_rev, plan_fingerprint, status,
         requested_by_token, summary_json, created_at, expires_at)
       VALUES (?, ?, ?, 'deploy', 'production', '', 1, '', 'pending', 'tok', ?, ?, ?)`,
    )
      .bind(`apr-${marker}`, a.orgId, slug, JSON.stringify({ note: marker }), nowIso, new Date(Date.now() + 3_600_000).toISOString())
      .run();

    // A hosted sandbox (in-memory platform in this suite), and the sandbox Durable Object a deployed Studio would use.
    const deployA = await a.req(`/api/projects/${slug}/sandbox/deploy`, { method: "POST", body: JSON.stringify({ orgId: a.orgId }) });
    expect(deployA.status, await deployA.clone().text()).toBe(200);
    expect(((await deployA.json()) as { sandboxId: string }).sandboxId).toBe(sandboxId);
    const sandboxStub = sandboxNamespace.get(sandboxNamespace.idFromName(sandboxDurableObjectName(slug, sandboxId))) as unknown as SandboxDoRpc;
    const ensured = await sandboxStub.call({ op: "ensureDatabase", sandboxId }, Date.now());
    expect(ensured.ok).toBe(true);

    expect(await countRows("studio_sandboxes", "project_id", slug)).toBe(1);
    expect(await countRows("studio_secret_vault", "project_id", slug)).toBe(1);

    // --- Org A is deleted ---
    const deleteA = await a.req(`/api/orgs/${a.orgId}`, { method: "DELETE" });
    expect(deleteA.status, await deleteA.clone().text()).toBe(200);
    expect(await deleteA.json()).toMatchObject({ ok: true, deletedProjects: [slug], pendingPurges: [] });
    expect(await countRows("studio_project_purges", "project_id", slug)).toBe(0);
    // The delete itself removed the project's state; the create below would also purge any leftover.
    expect(await countRows("studio_secret_vault", "project_id", slug)).toBe(0);
    expect(await countRows("studio_sandboxes", "project_id", slug)).toBe(0);

    // --- Org B creates a blank project with the same slug ---
    const b = await signIn("b");
    const createB = await b.req(`/api/orgs/${b.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: slug }) });
    expect(createB.status, await createB.clone().text()).toBe(201);
    const createdB = (await createB.json()) as { revision: number; orgId: string };
    expect(createdB.orgId).toBe(b.orgId);
    expect(createdB.revision).toBe(0);

    const projectB = await b.req(`/api/projects/${slug}`);
    expect(projectB.status, await projectB.clone().text()).toBe(200);
    const projectBody = (await projectB.json()) as { revision: number; state: { entities?: unknown[] } };
    expect(projectBody.revision).toBe(0);
    expect(projectBody.state.entities ?? []).toEqual([]);

    for (const path of [
      `/api/projects/${slug}`,
      `/api/projects/${slug}/revisions`,
      `/api/projects/${slug}/snapshots`,
      `/api/projects/${slug}/proposals`,
      `/api/projects/${slug}/approvals`,
      `/api/projects/${slug}/activity`,
      `/api/projects/${slug}/secrets`,
      `/api/projects/${slug}/sandbox`,
      `/api/projects/${slug}/export`,
      `/api/projects/${slug}/audit-logs`,
    ]) {
      const res = await b.req(path);
      expect(res.status, path).toBeLessThan(500);
      const text = await res.text();
      expect(text, `${path} leaks org A's data`).not.toContain(marker);
      expect(text, `${path} leaks org A's id`).not.toContain(a.orgId);
    }

    const sandboxB = (await (await b.req(`/api/projects/${slug}/sandbox`)).json()) as { sandbox: unknown };
    expect(sandboxB.sandbox).toBeNull();
    expect(getStudioSandboxPlatform().getWorker("px-sandboxes", sandboxId)).toBeNull();
    expect(getStudioSandboxPlatform().getDatabase(sandboxId)).toBeNull();
    const sandboxDo = await sandboxStub.call({ op: "getDatabaseHandle", sandboxId }, Date.now());
    expect(sandboxDo).toEqual({ ok: true, value: null });

    // Nothing of org A's is left under the slug in STUDIO_DB's per-project tables.
    for (const table of [
      "studio_sandboxes",
      "sandbox_deploys",
      "studio_secret_vault",
      "studio_connections_metadata",
      "studio_approval_requests",
      "deployments",
      "deployment_steps",
      "builds",
      "studio_builds",
    ]) {
      expect(await countRows(table, "project_id", slug), table).toBe(0);
    }
  });

  test("a slug left with state by a delete made before the fix: a write from another org is refused, the backfill marks it, create purges it", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const slug = `legacy-${crypto.randomUUID().slice(0, 8)}`;
    const marker = `legacymark${crypto.randomUUID().slice(0, 6)}`;
    const a = await signIn("legacy-a");
    await buildProject(a, slug, marker);
    await deleteLikeBeforeTheFix(slug);

    // A write from another org cannot claim the slug and land on the old state; nothing of A's is readable.
    const b = await signIn("legacy-b");
    const write = await b.req(`/api/projects/${slug}/ops`, {
      method: "POST",
      body: JSON.stringify({
        baseRevision: 1,
        ops: [{ opId: "op-legacy", type: "add_entity", entity: { name: "legacy_items", workspaceScoped: true, fields: [{ name: "title", type: "text" }] } }],
      }),
    });
    expect(write.status, await write.clone().text()).toBe(409);
    expect(((await write.json()) as { error: { code: string } }).error.code).toBe("PROJECT_NOT_CREATED");
    const secretWrite = await b.req(`/api/projects/${slug}/secrets`, {
      method: "POST",
      body: JSON.stringify({ ref: "other_key", label: "other", value: "sk_test_other" }),
    });
    expect(secretWrite.status, await secretWrite.clone().text()).toBe(409);
    expect(await studioEnv.STUDIO_DB.prepare("SELECT 1 AS x FROM projects WHERE project_id = ?").bind(slug).first()).toBeNull();
    for (const path of [`/api/projects/${slug}`, `/api/projects/${slug}/revisions`, `/api/projects/${slug}/secrets`, `/api/projects/${slug}/sandbox`]) {
      const res = await b.req(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain(marker);
    }

    // The one-time backfill (migration 0009) writes the slug's purge marker.
    for (const statement of splitStatements(backfillMigrationSql)) await studioEnv.STUDIO_DB.prepare(statement).run();
    expect(await countRows("studio_project_purges", "project_id", slug)).toBe(1);

    // Project create purges the leftover state and clears the marker.
    const createB = await b.req(`/api/orgs/${b.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: slug }) });
    expect(createB.status, await createB.clone().text()).toBe(201);
    expect(await countRows("studio_project_purges", "project_id", slug)).toBe(0);
    await expectSlugEmpty(slug);
    const state = (await (await b.req(`/api/projects/${slug}`)).json()) as { revision: number; state: { bricks?: unknown[]; entities?: unknown[] } };
    expect(state.revision).toBe(0);
    expect(state.state.bricks ?? []).toEqual([]);
    const secrets = await (await b.req(`/api/projects/${slug}/secrets`)).text();
    expect(secrets).not.toContain(marker);
  });

  test("a create whose purge fails keeps the marker, gives the claim back (503), and succeeds on retry", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const slug = `retry-${crypto.randomUUID().slice(0, 8)}`;
    const a = await signIn("retry-a");
    await buildProject(a, slug, `retrymark${crypto.randomUUID().slice(0, 6)}`);
    await deleteLikeBeforeTheFix(slug);

    const b = await signIn("retry-b");
    const failing = { ...studioEnv, BLUEPRINT_DO: blueprintWithFailingPurge() };
    const first = await b.req(`/api/orgs/${b.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: slug }) }, failing);
    expect(first.status, await first.clone().text()).toBe(503);
    expect(((await first.json()) as { error: { code: string } }).error.code).toBe("PROJECT_PURGE_FAILED");
    expect(await studioEnv.STUDIO_DB.prepare("SELECT 1 AS x FROM projects WHERE project_id = ?").bind(slug).first()).toBeNull();
    const markerRow = await studioEnv.STUDIO_DB.prepare("SELECT attempts, last_error FROM studio_project_purges WHERE project_id = ?")
      .bind(slug)
      .first<{ attempts: number; last_error: string | null }>();
    expect(markerRow?.attempts).toBeGreaterThanOrEqual(1);
    expect(markerRow?.last_error).toBeTruthy();

    const retry = await b.req(`/api/orgs/${b.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: slug }) });
    expect(retry.status, await retry.clone().text()).toBe(201);
    expect(await countRows("studio_project_purges", "project_id", slug)).toBe(0);
    await expectSlugEmpty(slug);
  });

  test("an org delete whose purge fails reports the project as pending and counts the attempt", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const slug = `orgfail-${crypto.randomUUID().slice(0, 8)}`;
    const a = await signIn("orgfail-a");
    await buildProject(a, slug, `orgfailmark${crypto.randomUUID().slice(0, 6)}`);

    const failing = { ...studioEnv, BLUEPRINT_DO: blueprintWithFailingPurge() };
    const deleted = await a.req(`/api/orgs/${a.orgId}`, { method: "DELETE" }, failing);
    expect(deleted.status, await deleted.clone().text()).toBe(202);
    expect(await deleted.json()).toMatchObject({ finished: false, deletedProjects: [], pendingPurges: [slug] });
    const markerRow = await studioEnv.STUDIO_DB.prepare("SELECT attempts FROM studio_project_purges WHERE project_id = ?")
      .bind(slug)
      .first<{ attempts: number }>();
    expect(markerRow?.attempts).toBeGreaterThanOrEqual(1);

    const b = await signIn("orgfail-b");
    const createB = await b.req(`/api/orgs/${b.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: slug }) });
    expect(createB.status, await createB.clone().text()).toBe(201);
    await expectSlugEmpty(slug);
  });

  test("a second create of the same slug that loses the race never wipes the first one's project", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const slug = `double-${crypto.randomUUID().slice(0, 8)}`;
    const a = await signIn("double-a");
    // The first create claims the slug and writes content between this request's existence check and its claim.
    const firstCreate = async () => {
      await studioEnv.STUDIO_DB.prepare("INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES (?, ?, 0, 'h', ?)")
        .bind(slug, a.orgId, new Date().toISOString())
        .run();
      const blueprint = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(slug));
      await blueprint.fetch(`http://blueprint-do/init?project=${slug}`, { method: "POST", body: JSON.stringify({ project: slug, orgId: a.orgId }) });
      const ops = await blueprint.fetch(`http://blueprint-do/ops?project=${slug}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project: slug,
          orgId: a.orgId,
          baseRevision: 0,
          author: { type: "human", id: "first-create" },
          ops: [{ opId: "op-first", type: "add_entity", entity: { name: "first_items", workspaceScoped: true, fields: [{ name: "title", type: "text" }] } }],
        }),
      });
      expect(ops.status, await ops.clone().text()).toBe(200);
    };
    const racing = { ...studioEnv, STUDIO_DB: dbRacingTheClaim(studioEnv.STUDIO_DB, firstCreate) };

    const second = await a.req(`/api/orgs/${a.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: slug }) }, racing);
    expect(second.status, await second.clone().text()).toBe(409);
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe("PROJECT_ALREADY_EXISTS");
    const blueprint = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(slug));
    const dump = (await (await blueprint.fetch(`http://blueprint-do/sqlite-dump?project=${slug}`)).json()) as Record<string, unknown[]>;
    expect(dump.revisions).toHaveLength(1);
    expect(await studioEnv.STUDIO_DB.prepare("SELECT org_id FROM projects WHERE project_id = ?").bind(slug).first()).toEqual({ org_id: a.orgId });
  });

  test("a sandbox purge is refused once the slug belongs to a project again, mid-purge included", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const slug = `sbxguard-${crypto.randomUUID().slice(0, 8)}`;
    const sandboxId = `sbx-${slug}`;
    const stub = sandboxNamespace.get(sandboxNamespace.idFromName(sandboxDurableObjectName(slug, sandboxId))) as unknown as SandboxDoRpc;
    expect((await stub.call({ op: "ensureDatabase", sandboxId }, Date.now())).ok).toBe(true);

    // Another org claims the slug after the purge's first check, just before the sandbox step.
    const reclaim = () =>
      studioEnv.STUDIO_DB.prepare(
        "INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES (?, 'org_reclaimer', 0, 'h', ?)",
      )
        .bind(slug, new Date().toISOString())
        .run();
    let reclaimed = false;
    const namespace = {
      idFromName: (name: string) => sandboxNamespace.idFromName(name),
      get: (id: DurableObjectId) => {
        const real = sandboxNamespace.get(id) as SandboxDoRpc;
        return {
          call: async (op: Parameters<SandboxDoRpc["call"]>[0], nowMs: number) => {
            if (!reclaimed) {
              reclaimed = true;
              await reclaim();
            }
            return real.call(op, nowMs);
          },
        };
      },
    };
    await expect(purgeProjectState({ ...studioEnv, SANDBOX_DO: namespace as unknown as StudioApiEnv["SANDBOX_DO"] }, slug)).rejects.toBeInstanceOf(
      ProjectStillExistsError,
    );
    expect(await stub.call({ op: "getDatabaseHandle", sandboxId }, Date.now())).toMatchObject({ ok: true, value: { sandboxId } });
    // The project's own fresh claim may purge it.
    expect(await stub.call({ op: "purge", project: slug, claimedByOrgId: "org_reclaimer" }, Date.now())).toEqual({ ok: true, value: null });
    expect(await stub.call({ op: "getDatabaseHandle", sandboxId }, Date.now())).toEqual({ ok: true, value: null });
  });

  test("while a deleted project's purge is pending, a write cannot claim its slug; project create purges and clears it", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const slug = `pending-${crypto.randomUUID().slice(0, 8)}`;
    const a = await signIn("pending-a");
    const createA = await a.req(`/api/orgs/${a.orgId}/projects`, {
      method: "POST",
      body: JSON.stringify({ project: slug, templateId: "ai-credits-saas" }),
    });
    expect(createA.status, await createA.clone().text()).toBe(201);
    // A delete whose purge did not finish: the project row is gone and its marker stays.
    await studioEnv.STUDIO_DB.batch([
      studioEnv.STUDIO_DB.prepare("INSERT INTO studio_project_purges (project_id, org_id, requested_at) VALUES (?, ?, ?)").bind(
        slug,
        a.orgId,
        new Date().toISOString(),
      ),
      studioEnv.STUDIO_DB.prepare("DELETE FROM projects WHERE project_id = ?").bind(slug),
    ]);

    const b = await signIn("pending-b");
    const write = await b.req(`/api/projects/${slug}/ops`, {
      method: "POST",
      body: JSON.stringify({
        baseRevision: 0,
        ops: [{ opId: "op-pending", type: "add_entity", entity: { name: "pending_items", workspaceScoped: true, fields: [{ name: "title", type: "text" }] } }],
      }),
    });
    expect(write.status, await write.clone().text()).toBe(409);
    expect(((await write.json()) as { error: { code: string } }).error.code).toBe("PROJECT_NOT_CREATED");
    expect(await studioEnv.STUDIO_DB.prepare("SELECT 1 AS x FROM projects WHERE project_id = ?").bind(slug).first()).toBeNull();

    const createB = await b.req(`/api/orgs/${b.orgId}/projects`, { method: "POST", body: JSON.stringify({ project: slug }) });
    expect(createB.status, await createB.clone().text()).toBe(201);
    expect(await countRows("studio_project_purges", "project_id", slug)).toBe(0);
    const state = (await (await b.req(`/api/projects/${slug}`)).json()) as { revision: number; state: { bricks?: unknown[] } };
    expect(state.revision).toBe(0);
    expect(state.state.bricks ?? []).toEqual([]);
  });

  test("a purge never touches a project that exists, and a repeated purge is a no-op", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const slug = `live-${crypto.randomUUID().slice(0, 8)}`;
    const a = await signIn("live-a");
    const createA = await a.req(`/api/orgs/${a.orgId}/projects`, {
      method: "POST",
      body: JSON.stringify({ project: slug, templateId: "ai-credits-saas" }),
    });
    expect(createA.status, await createA.clone().text()).toBe(201);

    await expect(purgeProjectState(studioEnv, slug)).rejects.toBeInstanceOf(ProjectStillExistsError);
    // Another org's claim does not count as this project's own.
    await expect(purgeProjectState(studioEnv, slug, { claimedByOrgId: "org_someone_else" })).rejects.toBeInstanceOf(ProjectStillExistsError);
    const blueprint = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(slug));
    const refused = await blueprint.fetch(`http://blueprint-do/purge?project=${slug}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: slug }),
    });
    expect(refused.status).toBe(409);
    const state = (await (await a.req(`/api/projects/${slug}`)).json()) as { revision: number; state: { bricks?: unknown[] } };
    expect(state.revision).toBe(1);
    expect((state.state.bricks ?? []).length).toBeGreaterThan(0);

    // Once the project is gone the purge runs, and running it again changes nothing.
    await studioEnv.STUDIO_DB.prepare("DELETE FROM projects WHERE project_id = ?").bind(slug).run();
    await purgeProjectState(studioEnv, slug);
    await purgeProjectState(studioEnv, slug);
    const dump = (await (await blueprint.fetch(`http://blueprint-do/sqlite-dump?project=${slug}`)).json()) as Record<string, unknown[]>;
    expect(dump.project_meta).toEqual([]);
    expect(dump.revisions).toEqual([]);
    expect(dump.snapshots).toEqual([]);
  });
});
