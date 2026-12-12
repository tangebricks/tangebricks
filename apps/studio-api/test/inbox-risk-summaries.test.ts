// Story 8.2 (AD-9): every proposal carries a plain summary of its semantic diff and a risk (risky or normal, with plain
// reasons), stored when it is created; every approval request carries a risk. The API and the MCP tools give the same
// answer, the AD-V8 gate still refuses what it refused before, and a proposal stored before this story is described when
// read. One test per row of the story's I/O matrix:
//   money op proposal    -> risky, reason names the money setting; plainSummary one sentence
//   plain edit           -> normal, no reasons; "Changes <step> in <workflow>"
//   destructive          -> risky, "Deletes the table ..."
//   approval prod deploy -> risky, "Deploys to production"
//   approval sandbox     -> normal
//   old proposal         -> read returns a computed risk and summary, never a 500
//   MCP                  -> apply_ops propose returns the same plainSummary and risk as the API
//   gate unchanged       -> an agent apply refused before is still refused with the same code and reasons
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;
const blueprintDo = (env as unknown as { BLUEPRINT_DO: { idFromName(name: string): unknown; get(id: unknown): unknown } }).BLUEPRINT_DO;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
  GITHUB_CLIENT_ID: "studio-gh-test-client-id",
  GITHUB_CLIENT_SECRET: "studio-gh-test-client-secret",
};

const VALID_CF_TOKEN = "cf_scoped_valid_token_story82_least_privilege";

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

let rpcId = 1;
async function tool(token: string, name: string, args: Record<string, unknown>) {
  const res = await call("/mcp", { token, body: { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const result = res.body.result as { isError?: boolean; content: Array<{ text: string }> };
  const text = result.content[0]?.text ?? "";
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    json = {};
  }
  return { isError: result.isError === true, text, json };
}

let counter = 0;
interface World {
  project: string;
  orgId: string;
  owner: { token: string };
  agent: { token: string };
}

/** An org with a project (bricks, an `invoices` table and the Invoice Billing Flow workflow), a connected (fake)
 * Cloudflare target and an MCP token bound to the project with every scope. */
async function world(): Promise<World> {
  counter += 1;
  const signup = await call("/api/auth/signup", {
    body: { email: `risk-${counter}-${crypto.randomUUID().slice(0, 6)}@example.com`, password: "OwnerPassword123!", displayName: "Owner" },
  });
  expect(signup.status).toBe(201);
  const owner = { token: signup.body.token as string };
  const org = await call("/api/orgs", { token: owner.token, body: { name: "Risk Org", slug: `risk-${counter}-${crypto.randomUUID().slice(0, 6)}` } });
  const orgId = org.body.id as string;
  const project = `risk-${counter}-${crypto.randomUUID().slice(0, 6)}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token: owner.token, body: { project } })).status).toBe(201);
  expect(
    (await call(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: owner.token, body: { token: VALID_CF_TOKEN, projectId: project } })).status,
  ).toBe(201);
  const seeded = await call(`/api/projects/${project}/ops`, {
    token: owner.token,
    headers: { "x-org-id": orgId },
    body: {
      ops: [
        { opId: "s-ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "s-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
        { opId: "s-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        { opId: "s-id", type: "set_identity", identity: "core-auth" },
        { opId: "s-inv", type: "add_entity", entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "amount", type: "text", required: true }] } },
        {
          opId: "s-wf",
          type: "add_workflow",
          workflow: {
            id: "wf-billing",
            name: "Invoice Billing Flow",
            nodes: [
              { id: "t1", type: "trigger.manual", data: {} },
              { id: "n1", type: "transform.pick", label: "Pick Invoice Title", data: { path: "title" } },
            ],
            edges: [{ id: "e1", source: "t1", target: "n1", sourceHandle: "out", targetHandle: "in" }],
          },
        },
      ],
    },
  });
  expect(seeded.status, JSON.stringify(seeded.body)).toBe(200);
  for (const secName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
    const secret = await call(`/api/projects/${project}/secrets`, {
      token: owner.token,
      headers: { "x-org-id": orgId },
      body: {
        ref: `sec_${project.replace(/-/g, "_")}_${secName.toLowerCase()}`,
        kind: "brick_secret",
        label: secName,
        appOrBrick: "core-auth",
        value: `super_secret_${secName.toLowerCase()}_value_12345`,
        bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: secName },
      },
    });
    expect(secret.status).toBe(200);
  }
  const issued = await call(`/api/orgs/${orgId}/mcp-tokens`, {
    token: owner.token,
    body: { clientName: "claude-code", projectId: project, scopes: ["read", "edit", "deploy", "connect"] },
  });
  expect(issued.status).toBe(201);
  return { project, orgId, owner, agent: { token: issued.body.token as string } };
}

async function proposalById(w: World, proposalId: string): Promise<Record<string, any>> {
  const res = await call(`/api/projects/${w.project}/proposals?proposalId=${proposalId}`, { token: w.owner.token });
  expect(res.status).toBe(200);
  return res.body.proposal as Record<string, any>;
}

async function listed(w: World): Promise<Array<Record<string, any>>> {
  const res = await call(`/api/projects/${w.project}/proposals`, { token: w.owner.token });
  expect(res.status).toBe(200);
  return res.body.proposals as Array<Record<string, any>>;
}

/** No op type names, ids or codes in what a reviewer reads. */
function expectPlainWords(text: string): void {
  expect(text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
  expect(text).not.toMatch(/\b(wf-|prop_|apr_)/);
}

beforeEach(async () => {
  await applyMigration(studioDb, studioAuthOrgsSql);
  await applyMigration(studioDb, studioSecretVaultSql);
  await applyMigration(studioDb, cp5DeployTokensSql);
  await applyMigration(studioDb, approvalsSql);
});

describe("Story 8.2: risk and plain summaries on proposals (AD-9)", () => {
  it("a money op proposal is risky with its reason and a plain summary sentence, on create, list, get and from MCP", async () => {
    const w = await world();
    const created = await call(`/api/projects/${w.project}/proposals`, {
      token: w.owner.token,
      headers: { "x-org-id": w.orgId },
      body: { summary: "turn on the wallet", ops: [{ opId: "m1", type: "enable_brick", brickId: "credit-wallet", config: {} }] },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const proposal = created.body.proposal as Record<string, any>;
    expect(proposal.summary).toBe("turn on the wallet");
    expect(proposal.plainSummary).toBe("Adds the brick Credit wallet");
    expect(proposal.risk).toEqual({ level: "risky", reasons: ["Turns on a money brick: Credit wallet"] });
    expectPlainWords(proposal.plainSummary as string);
    for (const reason of proposal.risk.reasons as string[]) expectPlainWords(reason);

    const read = await proposalById(w, proposal.proposalId as string);
    expect(read).toMatchObject({ plainSummary: proposal.plainSummary, risk: proposal.risk, summary: "turn on the wallet" });
    expect((await listed(w)).find((p) => p.proposalId === proposal.proposalId)).toMatchObject({ plainSummary: proposal.plainSummary, risk: proposal.risk });

    // The same proposal from an agent over MCP gets the same answer.
    const viaMcp = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      ops: [{ opId: "m2", type: "enable_brick", brickId: "credit-wallet", config: {} }],
    });
    expect(viaMcp.isError, viaMcp.text).toBe(false);
    expect(viaMcp.json.proposal).toMatchObject({ plainSummary: "Adds the brick Credit wallet", risk: proposal.risk });
    const mcpRead = await proposalById(w, viaMcp.json.proposalId as string);
    expect(mcpRead).toMatchObject({ plainSummary: viaMcp.json.proposal.plainSummary, risk: viaMcp.json.proposal.risk });
  });

  it("a plain edit is normal with no reasons and reads as the step in its workflow; accept and reject return the fields", async () => {
    const w = await world();
    const proposed = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      ops: [{ opId: "u1", type: "update_node", workflowId: "wf-billing", nodeId: "n1", data: { path: "name" } }],
    });
    expect(proposed.isError, proposed.text).toBe(false);
    expect(proposed.json.proposal.plainSummary).toBe("Changes Pick Invoice Title in Invoice Billing Flow");
    // MCP leaves a normal risk out (absent means normal); the API always returns it.
    expect(proposed.json.proposal).not.toHaveProperty("risk");
    const api = await proposalById(w, proposed.json.proposalId as string);
    expect(api).toMatchObject({ plainSummary: proposed.json.proposal.plainSummary, risk: { level: "normal", reasons: [] }, plainSummaryDetails: [] });

    const accepted = await call(`/api/projects/${w.project}/proposals/${proposed.json.proposalId}/accept`, { token: w.owner.token, body: {} });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.proposal).toMatchObject({ status: "accepted", plainSummary: api.plainSummary, risk: api.risk });

    const another = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      ops: [{ opId: "u2", type: "update_node", workflowId: "wf-billing", nodeId: "n1", data: { path: "other" } }],
    });
    const rejected = await call(`/api/projects/${w.project}/proposals/${another.json.proposalId}/reject`, { token: w.owner.token, body: { reason: "no" } });
    expect(rejected.status).toBe(200);
    expect(rejected.body.proposal).toMatchObject({
      status: "rejected",
      plainSummary: "Changes Pick Invoice Title in Invoice Billing Flow",
      risk: { level: "normal" },
    });
  });

  it("story 8.14 review: an agent's suggestion through /mcp writes the project.proposal.create audit row, as the proposals route does", async () => {
    const w = await world();
    const rows = async () =>
      (
        await studioDb
          .prepare("SELECT actor_type, actor_id, status, details_json FROM studio_audit_log WHERE project_id = ? AND action = 'project.proposal.create'")
          .bind(w.project)
          .all<{ actor_type: string; actor_id: string; status: string; details_json: string }>()
      ).results ?? [];
    // A call that fails (an op on a workflow that is not there) suggests nothing and writes no row.
    const refused = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      ops: [{ opId: "x1", type: "update_node", workflowId: "wf-missing", nodeId: "n1", data: { path: "name" } }],
    });
    expect(refused.isError).toBe(true);
    expect(await rows()).toEqual([]);

    const proposed = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      ops: [{ opId: "p1", type: "update_node", workflowId: "wf-billing", nodeId: "n1", data: { path: "name" } }],
    });
    expect(proposed.isError, proposed.text).toBe(false);
    const written = await rows();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ actor_type: "agent", status: "succeeded" });
    // the agent (its MCP token), as on the call's own mcp.apply_ops row
    const call_ = await studioDb
      .prepare("SELECT actor_type, actor_id FROM studio_audit_log WHERE project_id = ? AND action = 'mcp.apply_ops' AND status = 'succeeded'")
      .bind(w.project)
      .first<{ actor_type: string; actor_id: string }>();
    expect(written[0]!.actor_id).toBe(call_?.actor_id);
    expect(written[0]!.actor_id).toMatch(/^mcp_/);
    expect(JSON.parse(written[0]!.details_json)).toEqual({
      httpStatus: 200,
      proposalId: proposed.json.proposalId,
      baseRevision: proposed.json.revision,
      client: "claude-code",
    });
  });

  it("a destructive proposal is risky: Deletes the table", async () => {
    const w = await world();
    const proposed = await tool(w.agent.token, "apply_ops", { project: w.project, ops: [{ opId: "d1", type: "remove_entity", name: "invoices" }] });
    expect(proposed.isError, proposed.text).toBe(false);
    const api = await proposalById(w, proposed.json.proposalId as string);
    expect(api.plainSummary).toBe("Deletes the table Invoices");
    expect(api.risk).toEqual({ level: "risky", reasons: ["Deletes the table Invoices"] });
    expect(proposed.json.proposal).toMatchObject({ plainSummary: api.plainSummary, risk: api.risk });
  });

  it("once production is live, a new proposal's stored risk says so", async () => {
    const w = await world();
    const deployed = await call(`/api/projects/${w.project}/environments/production/deploy`, {
      token: w.owner.token,
      headers: { "x-org-id": w.orgId },
      body: {},
    });
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    const proposed = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      ops: [{ opId: "p1", type: "update_node", workflowId: "wf-billing", nodeId: "n1", data: { path: "name" } }],
    });
    expect(proposed.isError, proposed.text).toBe(false);
    const api = await proposalById(w, proposed.json.proposalId as string);
    expect(api.risk).toEqual({ level: "risky", reasons: ["Your app is live in production, so this change reaches it"] });
    const viaApi = await call(`/api/projects/${w.project}/proposals`, {
      token: w.owner.token,
      headers: { "x-org-id": w.orgId },
      body: { ops: [{ opId: "p2", type: "update_node", workflowId: "wf-billing", nodeId: "n1", data: { path: "x" } }] },
    });
    expect(viaApi.body.proposal.risk).toEqual(api.risk);
  });

  it("a proposal stored before this story is described when read, and never errors", async () => {
    const w = await world();
    const proposed = await tool(w.agent.token, "apply_ops", { project: w.project, ops: [{ opId: "o1", type: "remove_entity", name: "invoices" }] });
    const proposalId = proposed.json.proposalId as string;
    // Make the row look like one written before story 8.2: no stored summary or risk.
    await runInDurableObject(blueprintDo.get(blueprintDo.idFromName(w.project)), (_instance, state) => {
      state.storage.sql.exec("UPDATE proposals SET plain_summary_json = NULL, risk_json = NULL WHERE proposal_id = ?", proposalId);
    });
    const read = await proposalById(w, proposalId);
    expect(read.plainSummary).toBe("Deletes the table Invoices");
    expect(read.risk).toEqual({ level: "risky", reasons: ["Deletes the table Invoices"] });
    // A row whose stored values do not parse is described too.
    await runInDurableObject(blueprintDo.get(blueprintDo.idFromName(w.project)), (_instance, state) => {
      state.storage.sql.exec("UPDATE proposals SET plain_summary_json = 'not json', risk_json = '{\"level\":\"odd\"}' WHERE proposal_id = ?", proposalId);
    });
    const list = await call(`/api/projects/${w.project}/proposals`, { token: w.owner.token });
    expect(list.status).toBe(200);
    expect((list.body.proposals as Array<Record<string, any>>).find((p) => p.proposalId === proposalId)).toMatchObject({
      plainSummary: "Deletes the table Invoices",
      risk: { level: "risky" },
    });
  });

  it("the AD-V8 gate is unchanged: an agent's risky direct apply is refused with the same code and machine reasons", async () => {
    const w = await world();
    const refused = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      mode: "apply",
      ops: [{ opId: "g1", type: "remove_entity", name: "invoices" }],
    });
    expect(refused.isError).toBe(true);
    expect(refused.json.error.code).toBe("PROPOSAL_REQUIRED");
    expect(refused.json.error.reasons).toEqual(["destructive: remove_entity:g1"]);
    const http = await call(`/api/projects/${w.project}/ops`, {
      token: w.agent.token,
      body: { mode: "apply", ops: [{ opId: "g2", type: "enable_brick", brickId: "credit-wallet" }] },
    });
    expect(http.status).toBe(403);
    expect(http.body.error.code).toBe("PROPOSAL_REQUIRED");
    expect(http.body.error.reasons).toEqual(["money setting: enable_brick:credit-wallet"]);
    // A preview-safe apply still applies.
    const safe = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      mode: "apply",
      ops: [{ opId: "g3", type: "set_metadata", metadata: { displayName: "Fine" } }],
    });
    expect(safe.isError, safe.text).toBe(false);
  });
});

describe("Story 8.2: risk on approval requests (AD-9)", () => {
  it("an approval to deploy production is risky; a sandbox deploy approval is normal", async () => {
    const w = await world();
    const prod = await call(`/api/projects/${w.project}/environments/production/deploy`, { token: w.agent.token, body: {} });
    expect(prod.status, JSON.stringify(prod.body)).toBe(403);
    expect(prod.body.error.code).toBe("APPROVAL_REQUIRED");
    const sandbox = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.agent.token, body: {} });
    expect(sandbox.body.error.code).toBe("APPROVAL_REQUIRED");

    const approvals = (await call(`/api/projects/${w.project}/approvals`, { token: w.owner.token })).body.approvals as Array<Record<string, any>>;
    const prodApproval = approvals.find((a) => a.approvalId === prod.body.error.approvalId);
    const sandboxApproval = approvals.find((a) => a.approvalId === sandbox.body.error.approvalId);
    expect(prodApproval).toMatchObject({ action: "deploy", env: "production", risk: { level: "risky", reasons: ["Deploys to production"] } });
    expect(sandboxApproval).toMatchObject({ action: "sandbox_deploy", risk: { level: "normal", reasons: [] } });

    // The decision answer carries the risk too.
    const approved = await call(`/api/projects/${w.project}/approvals/${prod.body.error.approvalId}/approve`, { token: w.owner.token, body: {} });
    expect(approved.status).toBe(200);
    expect(approved.body.approval.risk).toEqual({ level: "risky", reasons: ["Deploys to production"] });
  });

  it("an approval whose bound plan has a destructive migration is risky, from what the request recorded", async () => {
    const w = await world();
    const now = Date.now();
    await studioDb
      .prepare(
        `INSERT INTO studio_approval_requests (id, org_id, project_id, action, env, target, blueprint_rev, plan_fingerprint, status,
           requested_by_token, summary_json, created_at, expires_at)
         VALUES (?, ?, ?, 'deploy', 'preview', '', 1, 'fp', 'pending', 'x', ?, ?, ?)`,
      )
      .bind(
        `apr_destructive_${w.project}`,
        w.orgId,
        w.project,
        JSON.stringify({ migrations: [{ name: "0004_drop_notes.sql", sha256: "0".repeat(64), bytes: 10, destructive: true }], destructiveWarnings: 1 }),
        new Date(now).toISOString(),
        new Date(now + 86_400_000).toISOString(),
      )
      .run();
    const approvals = (await call(`/api/projects/${w.project}/approvals`, { token: w.owner.token })).body.approvals as Array<Record<string, any>>;
    expect(approvals.find((a) => a.approvalId === `apr_destructive_${w.project}`)?.risk).toEqual({
      level: "risky",
      reasons: ["Runs a migration that can delete data"],
    });
  });
});

// Review fixes for story 8.2.
type DoSql = { exec(query: string, ...bindings: unknown[]): { toArray(): Array<Record<string, unknown>> } };
type DoFlags = { tablesInitialized: boolean; proposalColumnsReady: boolean };

function doStub(project: string): unknown {
  return blueprintDo.get(blueprintDo.idFromName(project));
}

async function inDo<R>(project: string, fn: (instance: DoFlags, sql: DoSql) => R): Promise<R> {
  return runInDurableObject(doStub(project), (instance: unknown, state) => fn(instance as DoFlags, state.storage.sql as unknown as DoSql));
}

/** The proposals table as it was before story 8.2: same rows, no plain_summary_json or risk_json. */
const OLD_PROPOSAL_COLUMNS =
  "proposal_id, project, base_rev, actor_json, ops_json, summary, status, diff_json, proposed_state_json, proposed_readiness_json, created_at, reviewed_at, reviewed_by, rejection_reason, accepted_rev, accepted_op_ids_json";

/** A STUDIO_DB whose reads of project_environments fail, to stand in for a D1 error in the live-production lookup. */
function failingEnvironmentsEnv(): StudioApiEnv {
  const db = TEST_ENV.STUDIO_DB as unknown as Record<string | symbol, unknown> & { prepare(sql: string): unknown };
  const wrapped = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          if (/from\s+project_environments/i.test(sql)) throw new Error("D1_ERROR: simulated failure for story 8.2");
          return target.prepare(sql);
        };
      }
      const value = target[key];
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { ...TEST_ENV, STUDIO_DB: wrapped as unknown as StudioApiEnv["STUDIO_DB"] };
}

async function callWith(targetEnv: StudioApiEnv, path: string, options: { token: string; body?: unknown; headers?: Record<string, string> }) {
  const headers = new Headers(options.headers);
  headers.set("authorization", `Bearer ${options.token}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const res = await studioApp.fetch(
    new Request(`https://example.test${path}`, {
      method: options.body !== undefined ? "POST" : "GET",
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }),
    targetEnv,
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("Story 8.2 review fixes", () => {
  it("fix 2 + 8: a pre-8.2 proposals table gets its columns through the real ALTER, and an old row is described with live production and backfilled", async () => {
    const w = await world();
    const proposed = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      ops: [{ opId: "old-1", type: "update_node", workflowId: "wf-billing", nodeId: "n1", data: { path: "name" } }],
    });
    const proposalId = proposed.json.proposalId as string;
    // Production goes live after the proposal was made.
    const deployed = await call(`/api/projects/${w.project}/environments/production/deploy`, {
      token: w.owner.token,
      headers: { "x-org-id": w.orgId },
      body: {},
    });
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);

    // Rebuild the table with the old schema and make the DO forget it checked its columns.
    await inDo(w.project, (instance, sql) => {
      sql.exec(`CREATE TABLE proposals_before_82 AS SELECT ${OLD_PROPOSAL_COLUMNS} FROM proposals`);
      sql.exec("DROP TABLE proposals");
      sql.exec("ALTER TABLE proposals_before_82 RENAME TO proposals");
      instance.tablesInitialized = false;
      instance.proposalColumnsReady = false;
    });
    expect(
      await inDo(w.project, (_i, sql) =>
        sql
          .exec("PRAGMA table_info(proposals)")
          .toArray()
          .map((c) => c.name),
      ),
    ).not.toContain("risk_json");

    const read = await proposalById(w, proposalId);
    expect(read.plainSummary).toBe("Changes Pick Invoice Title in Invoice Billing Flow");
    expect(read.risk).toEqual({ level: "risky", reasons: ["Your app is live in production, so this change reaches it"] });

    // The ALTERs ran (the columns exist, the DO is marked done) and the description was written back.
    const after = await inDo(w.project, (instance, sql) => ({
      columns: sql
        .exec("PRAGMA table_info(proposals)")
        .toArray()
        .map((c) => c.name),
      flags: { tablesInitialized: instance.tablesInitialized, proposalColumnsReady: instance.proposalColumnsReady },
      row: sql.exec("SELECT plain_summary_json, risk_json FROM proposals WHERE proposal_id = ?", proposalId).toArray()[0],
    }));
    expect(after.columns).toEqual(expect.arrayContaining(["plain_summary_json", "risk_json"]));
    expect(after.flags).toEqual({ tablesInitialized: true, proposalColumnsReady: true });
    expect(JSON.parse(String(after.row?.risk_json))).toEqual(read.risk);
    expect(JSON.parse(String(after.row?.plain_summary_json))).toEqual({ sentence: read.plainSummary, details: [] });
    // Stable afterwards: the list gives the same stored answer.
    expect((await listed(w)).find((p) => p.proposalId === proposalId)).toMatchObject({ plainSummary: read.plainSummary, risk: read.risk });
  });

  it("fix 5 + 8: when the ALTER fails for another reason the DO is not marked done, and list and get still answer (described on read)", async () => {
    const w = await world();
    const proposed = await tool(w.agent.token, "apply_ops", { project: w.project, ops: [{ opId: "v-1", type: "remove_entity", name: "invoices" }] });
    const proposalId = proposed.json.proposalId as string;
    // The old schema, and an ALTER that fails with an error that is not a duplicate column (a stand-in for a busy or
    // broken database): the DO's own SQL handle refuses the two story 8.2 ALTERs until the test puts it back.
    await inDo(w.project, (instance, sql) => {
      sql.exec(`CREATE TABLE proposals_before_82 AS SELECT ${OLD_PROPOSAL_COLUMNS} FROM proposals`);
      sql.exec("DROP TABLE proposals");
      sql.exec("ALTER TABLE proposals_before_82 RENAME TO proposals");
      const handle = sql as unknown as { exec: (query: string, ...bindings: unknown[]) => unknown; __realExec?: unknown };
      const real = handle.exec.bind(sql);
      handle.__realExec = real;
      handle.exec = (query: string, ...bindings: unknown[]) => {
        if (query.startsWith("ALTER TABLE proposals ADD COLUMN")) throw new Error("SQLITE_BUSY: simulated failure for story 8.2");
        return real(query, ...bindings);
      };
      instance.tablesInitialized = false;
      instance.proposalColumnsReady = false;
    });
    const list = await call(`/api/projects/${w.project}/proposals`, { token: w.owner.token });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect((list.body.proposals as Array<Record<string, any>>).find((p) => p.proposalId === proposalId)).toMatchObject({
      plainSummary: "Deletes the table Invoices",
      risk: { level: "risky", reasons: ["Deletes the table Invoices"] },
    });
    const one = await call(`/api/projects/${w.project}/proposals?proposalId=${proposalId}`, { token: w.owner.token });
    expect(one.status).toBe(200);
    expect(one.body.proposal.plainSummary).toBe("Deletes the table Invoices");
    expect(
      await inDo(w.project, (instance) => ({ tablesInitialized: instance.tablesInitialized, proposalColumnsReady: instance.proposalColumnsReady })),
    ).toEqual({
      tablesInitialized: false,
      proposalColumnsReady: false,
    });
    // A new proposal is still created (without the columns) and described on read.
    const more = await tool(w.agent.token, "apply_ops", {
      project: w.project,
      ops: [{ opId: "v-2", type: "set_metadata", metadata: { displayName: "Later" } }],
    });
    expect(more.isError, more.text).toBe(false);
    expect((await proposalById(w, more.json.proposalId as string)).risk).toEqual({ level: "normal", reasons: [] });
    // Once the ALTERs succeed, the next call adds the columns and marks the DO done.
    await inDo(w.project, (_instance, sql) => {
      const handle = sql as unknown as { exec: unknown; __realExec?: unknown };
      handle.exec = handle.__realExec;
    });
    expect((await call(`/api/projects/${w.project}/proposals`, { token: w.owner.token })).status).toBe(200);
    expect(
      await inDo(w.project, (instance) => ({ tablesInitialized: instance.tablesInitialized, proposalColumnsReady: instance.proposalColumnsReady })),
    ).toEqual({
      tablesInitialized: true,
      proposalColumnsReady: true,
    });
  });

  it("fix 4: a failed live-production lookup never fails proposal creation; the risk counts production as live", async () => {
    const w = await world();
    const failing = failingEnvironmentsEnv();
    const created = await callWith(failing, `/api/projects/${w.project}/proposals`, {
      token: w.owner.token,
      headers: { "x-org-id": w.orgId },
      body: { ops: [{ opId: "f-1", type: "update_node", workflowId: "wf-billing", nodeId: "n1", data: { path: "x" } }] },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.proposal.risk).toEqual({ level: "risky", reasons: ["Your app is live in production, so this change reaches it"] });
    // Reads stay up too.
    const list = await callWith(failing, `/api/projects/${w.project}/proposals`, { token: w.owner.token });
    expect(list.status).toBe(200);
  });

  it("fix 3 + 8: a real deploy approval with a destructive migration is risky, without the migration's file name", async () => {
    const w = await world();
    const migrations = [{ name: "9002_drop_extra.sql", sql: "CREATE TABLE IF NOT EXISTS extra_drop (id TEXT PRIMARY KEY);\nDROP TABLE extra_drop;" }];
    const res = await call(`/api/projects/${w.project}/environments/preview/deploy`, {
      token: w.agent.token,
      body: { migrations, confirmDestructive: true, confirmedMigrationNames: ["9002_drop_extra.sql"] },
    });
    expect(res.body.error?.code, JSON.stringify(res.body)).toBe("APPROVAL_REQUIRED");
    const approvals = (await call(`/api/projects/${w.project}/approvals`, { token: w.owner.token })).body.approvals as Array<Record<string, any>>;
    const approval = approvals.find((a) => a.approvalId === res.body.error.approvalId)!;
    // The shape the risk rule reads: summary.migrations[].{ name, destructive }.
    expect(approval.summary.migrations).toEqual(expect.arrayContaining([expect.objectContaining({ name: "9002_drop_extra.sql", destructive: true })]));
    expect(approval.risk).toEqual({ level: "risky", reasons: ["Runs a migration that can delete data"] });
    expect(JSON.stringify(approval.risk)).not.toContain(".sql");
  });
});
