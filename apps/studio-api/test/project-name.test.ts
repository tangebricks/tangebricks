// Story 11.17: a project's display name. PATCH /api/projects/:project sets it on STUDIO_DB's projects row (builder or
// higher, human-only, audited); the slug never changes. The project lists carry it (null when there is none). An agent's
// MCP token is refused with 403 FORBIDDEN_TOKEN_CALLER and the refusal is audited; a viewer, a non-member and another
// org's member are refused; a name with control or direction characters, an over-long name, a non-string and any other
// key (the slug is read-only) are refused with 400 INVALID_PROJECT_NAME.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { joinOrgDirectly } from "./org-member.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;
const TEST_ENV: StudioApiEnv = { ...rawEnv, BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef" };

async function call(path: string, options: { method?: string; token?: string; body?: unknown } = {}) {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }
  const res = await studioApp.fetch(
    new Request(`https://example.test${path}`, { method: options.method ?? (rawBody !== undefined ? "POST" : "GET"), headers, body: rawBody }),
    TEST_ENV,
  );
  const text = await res.text();
  return { status: res.status, text, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

let counter = 0;
async function signUp(label: string): Promise<{ token: string; userId: string }> {
  counter += 1;
  const email = `${label}-${counter}-${crypto.randomUUID().slice(0, 6)}@example.com`;
  const res = await call("/api/auth/signup", { body: { email, password: "ProjectNamePassword123!", displayName: label } });
  expect(res.status, res.text).toBe(201);
  return { token: res.body.token as string, userId: (res.body.user as { id: string }).id };
}

async function world() {
  const owner = await signUp("owner");
  const builder = await signUp("builder");
  const viewer = await signUp("viewer");
  const outsider = await signUp("outsider");
  const suffix = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const org = await call("/api/orgs", { token: owner.token, body: { name: "Name Org", slug: `name-org-${suffix}` } });
  expect(org.status, org.text).toBe(201);
  const orgId = org.body.id as string;
  const project = `named-${suffix}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token: owner.token, body: { project } })).status).toBe(201);
  await joinOrgDirectly(studioDb, orgId, builder.userId, "builder");
  await joinOrgDirectly(studioDb, orgId, viewer.userId, "viewer");
  return { owner, builder, viewer, outsider, orgId, project };
}

const rename = (token: string, project: string, body: unknown) => call(`/api/projects/${project}`, { method: "PATCH", token, body });

async function renameAudit(project: string): Promise<Array<{ status: string; actor_type: string; details: Record<string, unknown> }>> {
  const rows = await studioDb
    .prepare("SELECT status, actor_type, details_json FROM studio_audit_log WHERE project_id = ? AND action = 'project.rename' ORDER BY created_at ASC")
    .bind(project)
    .all<{ status: string; actor_type: string; details_json: string | null }>();
  return (rows.results ?? []).map((r) => ({ status: r.status, actor_type: r.actor_type, details: r.details_json ? JSON.parse(r.details_json) : {} }));
}

async function listedName(token: string, project: string): Promise<unknown> {
  const res = await call("/api/projects", { token });
  expect(res.status).toBe(200);
  return (res.body.projects as Array<{ project: string; displayName: unknown }>).find((p) => p.project === project)?.displayName;
}

describe("Story 11.17: the project's display name", () => {
  it("a builder renames the project: trimmed, listed with the slug unchanged, audited; an empty name clears it", async () => {
    const w = await world();
    expect(await listedName(w.owner.token, w.project)).toBeNull();

    const res = await rename(w.builder.token, w.project, { displayName: "  Billing   app  " });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toEqual({ project: w.project, orgId: w.orgId, displayName: "Billing   app" });
    expect(await listedName(w.owner.token, w.project)).toBe("Billing   app");
    const org = await call(`/api/orgs/${w.orgId}`, { token: w.owner.token });
    expect((org.body.projects as Array<{ project: string; displayName: unknown }>).find((p) => p.project === w.project)?.displayName).toBe("Billing   app");
    // The slug is the same everywhere: the project still opens under it.
    expect((await call(`/api/projects/${w.project}`, { token: w.owner.token })).status).toBe(200);

    expect((await rename(w.owner.token, w.project, { displayName: "Billing · 請求 🚀" })).body.displayName).toBe("Billing · 請求 🚀");
    const cleared = await rename(w.owner.token, w.project, { displayName: "   " });
    expect(cleared.status).toBe(200);
    expect(cleared.body.displayName).toBeNull();
    expect(await listedName(w.owner.token, w.project)).toBeNull();

    const audit = await renameAudit(w.project);
    expect(audit.filter((a) => a.status === "succeeded").map((a) => a.details)).toEqual([
      { from: null, to: "Billing   app" },
      { from: "Billing   app", to: "Billing · 請求 🚀" },
      { from: "Billing · 請求 🚀", to: null },
    ]);
  });

  it("an agent's MCP token is refused with 403 and the refusal is audited; the name is unchanged", async () => {
    const w = await world();
    await rename(w.owner.token, w.project, { displayName: "Before" });
    const issued = await call(`/api/orgs/${w.orgId}/mcp-tokens`, {
      token: w.owner.token,
      body: { projectId: w.project, scopes: ["read", "edit", "deploy"], clientName: "claude-code" },
    });
    expect(issued.status, issued.text).toBe(201);
    const refused = await rename(issued.body.token as string, w.project, { displayName: "Renamed by an agent" });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("FORBIDDEN_TOKEN_CALLER");
    expect(await listedName(w.owner.token, w.project)).toBe("Before");
    const forbidden = (await renameAudit(w.project)).filter((a) => a.status === "forbidden");
    expect(forbidden).toHaveLength(1);
    expect(forbidden[0]).toMatchObject({ actor_type: "agent", details: { code: "FORBIDDEN_TOKEN_CALLER", tokenId: issued.body.id } });
  });

  it("a viewer, a non-member and a signed-out caller are refused; a viewer's refusal is audited", async () => {
    const w = await world();
    const viewer = await rename(w.viewer.token, w.project, { displayName: "Viewer name" });
    expect(viewer.status).toBe(403);
    expect(viewer.body.error.code).toBe("FORBIDDEN_ROLE");
    const outsider = await rename(w.outsider.token, w.project, { displayName: "Outsider name" });
    expect(outsider.status).toBe(403);
    expect(outsider.body.error.code).toBe("FORBIDDEN_ORG");
    const anonymous = await call(`/api/projects/${w.project}`, { method: "PATCH", body: { displayName: "Anyone" } });
    expect(anonymous.status).toBe(401);
    expect(await listedName(w.owner.token, w.project)).toBeNull();
    expect((await renameAudit(w.project)).map((a) => [a.status, a.details.code])).toEqual([
      ["forbidden", "FORBIDDEN_ROLE"],
      ["forbidden", "FORBIDDEN_ORG"],
    ]);
  });

  it("refuses control and direction characters, an over-long name, a non-string and any other key (the slug is read-only)", async () => {
    const w = await world();
    for (const body of [
      { displayName: "Bad\u0000name" },
      { displayName: "Line\nbreak" },
      { displayName: "Tab\tname" },
      { displayName: "C1\u0085name" },
      { displayName: "evil\u202Egnp.exe" },
      { displayName: "iso\u2066late" },
      { displayName: "x".repeat(65) },
      { displayName: 42 },
      {},
      { displayName: "Fine", project: "other-slug" },
      { displayName: "Fine", slug: "other-slug" },
      null,
    ]) {
      const res = await rename(w.owner.token, w.project, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("INVALID_PROJECT_NAME");
    }
    expect((await rename(w.owner.token, w.project, { displayName: "x".repeat(64) })).status).toBe(200);
    expect((await rename(w.owner.token, "Not_A_Slug!", { displayName: "x" })).status).toBe(400);
    const missing = `missing-${counter}-${crypto.randomUUID().slice(0, 6)}`;
    expect((await rename(w.owner.token, missing, { displayName: "x" })).status).toBe(404);
    // ...and is not created by the attempt.
    expect(await studioDb.prepare("SELECT 1 AS n FROM projects WHERE project_id = ?").bind(missing).first()).toBeNull();
    // The slug did not move.
    const row = await studioDb.prepare("SELECT project_id, display_name FROM projects WHERE project_id = ?").bind(w.project).first<{ display_name: string }>();
    expect(row).toEqual({ project_id: w.project, display_name: "x".repeat(64) });
  });
});
