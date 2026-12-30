// Story 12.5 (AD-9, AD-12, AD-13): a risky Inbox item is reject-only in the phone UI, and studio-api backs that up. An
// accept or approve marked as the phone UI's (`x-studio-client: phone`) of a risky item is refused with 403
// RISKY_NEEDS_DESKTOP and an audit row. An unmarked call is treated as coming from a computer and goes through: the mark
// is a client header, so this guards the phone UI against its own bugs, not the signed-in person (who may approve on a
// computer). Reject is never refused for risk; a normal item is accepted from the phone; an unknown risk fails closed;
// no session and an MCP token are refused on the marked path.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { phoneAcceptRefusal, phoneApproveRefusal } from "../src/phone-decisions.ts";
import { joinOrgDirectly } from "./org-member.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
  GITHUB_CLIENT_ID: "studio-gh-test-client-id",
  GITHUB_CLIENT_SECRET: "studio-gh-test-client-secret",
};

const PHONE = { "x-studio-client": "phone" };

async function call(
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: Record<string, any> }> {
  const headers = new Headers(options.headers);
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
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

let counter = 0;
interface World {
  project: string;
  orgId: string;
  owner: string;
  agent: string;
}

/** An org with a project holding an `invoices` table, and an MCP token bound to the project. */
async function world(): Promise<World> {
  counter += 1;
  const id = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const signup = await call("/api/auth/signup", { body: { email: `phone-decide-${id}@example.com`, password: "OwnerPassword123!", displayName: "Owner" } });
  expect(signup.status).toBe(201);
  const owner = signup.body.token as string;
  const org = await call("/api/orgs", { token: owner, body: { name: "Phone Decide Org", slug: `phone-decide-${id}` } });
  const orgId = org.body.id as string;
  const project = `phone-decide-${id}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token: owner, body: { project } })).status).toBe(201);
  const seeded = await call(`/api/projects/${project}/ops`, {
    token: owner,
    headers: { "x-org-id": orgId },
    body: {
      ops: [
        { opId: "s-ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "s-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        { opId: "s-inv", type: "add_entity", entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] } },
      ],
    },
  });
  expect(seeded.status, JSON.stringify(seeded.body)).toBe(200);
  const issued = await call(`/api/orgs/${orgId}/mcp-tokens`, {
    token: owner,
    body: { clientName: "claude-code", projectId: project, scopes: ["read", "edit", "deploy"] },
  });
  expect(issued.status).toBe(201);
  return { project, orgId, owner, agent: issued.body.token as string };
}

/** A suggested change from the owner: risky (deletes the table) or normal (a display name). */
async function suggest(w: World, kind: "risky" | "normal"): Promise<string> {
  const ops =
    kind === "risky"
      ? [{ opId: `r-${crypto.randomUUID().slice(0, 6)}`, type: "remove_entity", name: "invoices" }]
      : [{ opId: `n-${crypto.randomUUID().slice(0, 6)}`, type: "set_metadata", metadata: { displayName: "Phone Decide" } }];
  const created = await call(`/api/projects/${w.project}/proposals`, { token: w.owner, headers: { "x-org-id": w.orgId }, body: { ops } });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  expect(created.body.proposal.risk.level).toBe(kind);
  return created.body.proposal.proposalId as string;
}

/** A pending approval request: risky (deploy to production) or normal (a sandbox deploy). */
async function request(w: World, kind: "risky" | "normal"): Promise<string> {
  const id = `apr_phone_${kind}_${crypto.randomUUID().slice(0, 8)}`;
  const now = Date.now();
  await studioDb
    .prepare(
      `INSERT INTO studio_approval_requests (id, org_id, project_id, action, env, target, blueprint_rev, plan_fingerprint, status,
         requested_by_token, summary_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, '', 1, 'fp', 'pending', 'x', '{}', ?, ?)`,
    )
    .bind(
      id,
      w.orgId,
      w.project,
      kind === "risky" ? "deploy" : "sandbox_deploy",
      kind === "risky" ? "production" : "",
      new Date(now).toISOString(),
      new Date(now + 86_400_000).toISOString(),
    )
    .run();
  const listed = (await call(`/api/projects/${w.project}/approvals`, { token: w.owner })).body.approvals as Array<Record<string, any>>;
  expect(listed.find((a) => a.approvalId === id)?.risk.level).toBe(kind);
  return id;
}

async function auditRows(project: string, action: string): Promise<Array<{ status: string; details: Record<string, unknown> }>> {
  const rows = await studioDb
    .prepare("SELECT status, details_json FROM studio_audit_log WHERE project_id = ? AND action = ?")
    .bind(project, action)
    .all<{ status: string; details_json: string | null }>();
  return (rows.results ?? []).map((r) => ({ status: r.status, details: r.details_json ? (JSON.parse(r.details_json) as Record<string, unknown>) : {} }));
}

beforeEach(async () => {
  await applyMigration(studioDb, studioAuthOrgsSql);
  await applyMigration(studioDb, studioSecretVaultSql);
  await applyMigration(studioDb, cp5DeployTokensSql);
  await applyMigration(studioDb, approvalsSql);
});

describe("Story 12.5: risky items are reject-only on the phone (RISKY_NEEDS_DESKTOP)", () => {
  it("refuses a phone-marked accept of a risky suggestion, audited; the same accept from a computer goes through", async () => {
    const w = await world();
    const proposalId = await suggest(w, "risky");
    const path = `/api/projects/${w.project}/proposals/${proposalId}/accept`;

    const refused = await call(path, { token: w.owner, headers: PHONE, body: {} });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: "RISKY_NEEDS_DESKTOP", reasons: ["Deletes the table Invoices"] });
    const audited = await auditRows(w.project, "project.proposal.accept");
    expect(audited).toContainEqual({ status: "forbidden", details: { code: "RISKY_NEEDS_DESKTOP", client: "phone", proposalId } });
    // Nothing changed: the suggestion is still pending.
    const still = await call(`/api/projects/${w.project}/proposals?proposalId=${proposalId}`, { token: w.owner });
    expect(still.body.proposal.status).toBe("pending");

    const desktop = await call(path, { token: w.owner, body: {} });
    expect(desktop.status, JSON.stringify(desktop.body)).toBe(200);
    expect(desktop.body.proposal.status).toBe("accepted");
  });

  it("refuses a phone-marked approve of a risky request, audited; the same approve from a computer goes through", async () => {
    const w = await world();
    const approvalId = await request(w, "risky");
    const path = `/api/projects/${w.project}/approvals/${approvalId}/approve`;

    const refused = await call(path, { token: w.owner, headers: PHONE, body: {} });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: "RISKY_NEEDS_DESKTOP", reasons: ["Deploys to production"] });
    const audited = await auditRows(w.project, "project.approval.approve");
    expect(audited).toContainEqual({ status: "forbidden", details: { code: "RISKY_NEEDS_DESKTOP", client: "phone", approvalId } });
    const pending = (await call(`/api/projects/${w.project}/approvals`, { token: w.owner })).body.approvals as Array<Record<string, any>>;
    expect(pending.find((a) => a.approvalId === approvalId)?.status).toBe("pending");

    const desktop = await call(path, { token: w.owner, body: {} });
    expect(desktop.status, JSON.stringify(desktop.body)).toBe(200);
    expect(desktop.body.approval.status).toBe("approved");
  });

  it("a risky item is rejected from the phone, a suggestion and a request alike", async () => {
    const w = await world();
    const proposalId = await suggest(w, "risky");
    const rejected = await call(`/api/projects/${w.project}/proposals/${proposalId}/reject`, { token: w.owner, headers: PHONE, body: {} });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.proposal.status).toBe("rejected");
    const approvalId = await request(w, "risky");
    const denied = await call(`/api/projects/${w.project}/approvals/${approvalId}/reject`, { token: w.owner, headers: PHONE, body: {} });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect(denied.body.approval.status).toBe("rejected");
  });

  it("a normal suggestion is accepted and a normal request approved from the phone", async () => {
    const w = await world();
    const proposalId = await suggest(w, "normal");
    const accepted = await call(`/api/projects/${w.project}/proposals/${proposalId}/accept`, { token: w.owner, headers: PHONE, body: {} });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.proposal.status).toBe("accepted");
    const approvalId = await request(w, "normal");
    const approved = await call(`/api/projects/${w.project}/approvals/${approvalId}/approve`, { token: w.owner, headers: PHONE, body: {} });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.approval.status).toBe("approved");
    expect((await auditRows(w.project, "project.proposal.accept")).some((r) => r.details.code === "RISKY_NEEDS_DESKTOP")).toBe(false);
  });

  it("refuses no session and an MCP token on the marked path", async () => {
    const w = await world();
    const proposalId = await suggest(w, "risky");
    const approvalId = await request(w, "risky");
    const accept = `/api/projects/${w.project}/proposals/${proposalId}/accept`;
    const approve = `/api/projects/${w.project}/approvals/${approvalId}/approve`;

    expect((await call(accept, { headers: PHONE, body: {} })).status).toBe(401);
    expect((await call(approve, { headers: PHONE, body: {} })).status).toBe(401);

    const agentAccept = await call(accept, { token: w.agent, headers: PHONE, body: {} });
    expect(agentAccept.status).toBe(403);
    expect(agentAccept.body.error.code).toBe("APPROVAL_SESSION_REQUIRED");
    const agentApprove = await call(approve, { token: w.agent, headers: PHONE, body: {} });
    expect(agentApprove.status).toBe(403);
    expect(agentApprove.body.error.code).toBe("APPROVAL_SESSION_REQUIRED");
    // Still pending: nobody without a session decided anything.
    const still = await call(`/api/projects/${w.project}/proposals?proposalId=${proposalId}`, { token: w.owner });
    expect(still.body.proposal.status).toBe("pending");
  });
});

describe("Story 12.5: an unknown risk fails closed on the phone path", () => {
  const marked = new Request("https://example.test/x", { method: "POST", headers: PHONE });
  const actor = { type: "human" as const, id: "user:usr_phone_check" };
  const blueprintAnswering = (answer: () => Response | Promise<Response>, seen: string[] = []) => ({
    fetch: async (input: string) => {
      seen.push(input);
      return answer();
    },
  });

  it("refuses a marked accept when the suggestion can't be read, has no risk, or the read throws; a missing one is left to the accept", async () => {
    const w = await world();
    await joinOrgDirectly(studioDb, w.orgId, "usr_phone_check", "owner");
    const base = { db: studioDb, request: marked, orgId: w.orgId, project: w.project, actor, proposalId: "prop_unknown" };
    for (const blueprint of [
      blueprintAnswering(() => Response.json({ error: { code: "INTERNAL" } }, { status: 500 })),
      blueprintAnswering(() => Response.json({ proposal: { proposalId: "prop_unknown" } })),
      blueprintAnswering(() => Response.json({ proposal: { risk: { level: "odd", reasons: [] } } })),
      blueprintAnswering(() => Promise.reject(new Error("do down"))),
    ]) {
      const refused = await phoneAcceptRefusal({ ...base, blueprint });
      expect(refused?.error).toMatchObject({ code: "RISKY_NEEDS_DESKTOP", reasons: ["Studio couldn't check how risky this is"] });
    }
    const audited = await auditRows(w.project, "project.proposal.accept");
    expect(audited.filter((r) => r.details.riskUnknown === true)).toHaveLength(4);
    expect(await phoneAcceptRefusal({ ...base, blueprint: blueprintAnswering(() => Response.json({ error: {} }, { status: 404 })) })).toBeNull();
  });

  it("reads the suggestion as the Inbox listing does, with the live-production answer", async () => {
    const w = await world();
    await joinOrgDirectly(studioDb, w.orgId, "usr_phone_check", "owner");
    const seen: string[] = [];
    const normal = blueprintAnswering(() => Response.json({ proposal: { risk: { level: "normal", reasons: [] } } }), seen);
    expect(
      await phoneAcceptRefusal({ db: studioDb, request: marked, orgId: w.orgId, project: w.project, actor, proposalId: "prop_x", blueprint: normal }),
    ).toBeNull();
    expect(new URL(seen[0]!).searchParams.get("liveProduction")).toBe("0");
  });

  it("refuses a marked approve when the request can't be read", async () => {
    const w = await world();
    await joinOrgDirectly(studioDb, w.orgId, "usr_phone_check", "owner");
    const approvalId = await request(w, "normal");
    // The approval requests table can't be read; everything else (the audit log) works.
    const broken = new Proxy(studioDb as object, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== "prepare" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
        return (sql: string) => {
          if (/SELECT[\s\S]*FROM studio_approval_requests/.test(sql)) throw new Error("d1 down");
          return (value as (q: string) => unknown).call(target, sql);
        };
      },
    }) as D1Like;
    const refused = await phoneApproveRefusal({ db: broken, request: marked, orgId: w.orgId, project: w.project, actor, approvalId });
    expect(refused?.error.code).toBe("RISKY_NEEDS_DESKTOP");
    expect((await auditRows(w.project, "project.approval.approve")).some((r) => r.details.riskUnknown === true)).toBe(true);
    // Readable and normal: allowed.
    expect(await phoneApproveRefusal({ db: studioDb, request: marked, orgId: w.orgId, project: w.project, actor, approvalId })).toBeNull();
  });
});
