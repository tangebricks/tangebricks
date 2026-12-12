// Story 8.3 (AD-8): Inbox events over the project socket, from the one emit point (emitInboxEvent).
//
// The story's I/O matrix, with real sockets through the Blueprint DO:
//   proposal created      -> one `inbox` frame: kind proposal, event created, the plain title and the risk level
//   proposal decided      -> accept, partial accept and reject each send one `inbox` frame, event decided
//   approval requested    -> an agent's deploy that needs approval sends kind approval, event created (a reused request
//                            sends nothing new)
//   approval decided      -> approve and reject in Studio send event decided
//   approval consumed     -> the approved deploy runs: event updated
//   approval expires      -> the DO alarm sends event expired once; later reads say expired; it re-arms for the next
//                            pending one; no duplicate expired events
//   other project         -> a socket on project B gets nothing
//   payload rule          -> ids, event, plain title and risk level only: no diff, ops, SQL or secrets
//   delivery failure      -> never fails the write
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { decideApprovalRequest, releaseApproval } from "../src/approvals.ts";
import type { StudioCaller } from "../src/auth.ts";
import { alarmRetryDelayMs } from "../src/blueprint-do.ts";
import type { BlueprintDO } from "../src/blueprint-do.ts";
import { approvalInboxTitle, emitInboxEvent, inboxFrameOf } from "../src/inbox-events.ts";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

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

const VALID_CF_TOKEN = "cf_scoped_valid_token_story53_least_privilege";
const FRAME_KEYS = ["type", "project", "kind", "id", "event", "title", "risk", "at"];

async function call(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
    env?: StudioApiEnv;
    ctx?: { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void };
  } = {},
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
    options.env ?? TEST_ENV,
    // oxlint-disable-next-line no-explicit-any -- Hono's fetch takes the runtime's ExecutionContext
    options.ctx as any,
  );
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

let rpcId = 1;
async function tool(token: string, name: string, args: Record<string, unknown>) {
  const res = await call("/mcp", { token, body: { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } } });
  expect(res.status).toBe(200);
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
  owner: string;
  agent: string;
}

/** An org with a project that deploys (fake Cloudflare), its owner's session and an MCP token for an agent. */
async function world(label: string): Promise<World> {
  counter += 1;
  const tag = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const signup = await call("/api/auth/signup", { body: { email: `inbox-${label}-${tag}@example.com`, password: "OwnerPassword123!", displayName: "Inbox" } });
  expect(signup.status).toBe(201);
  const owner = signup.body.token as string;
  const org = await call("/api/orgs", { token: owner, body: { name: "Inbox Org", slug: `inbox-${tag}` } });
  const orgId = org.body.id as string;
  const project = `inbox-${label}-${tag}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token: owner, body: { project } })).status).toBe(201);
  expect(
    (await call(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: owner, body: { token: VALID_CF_TOKEN, projectId: project } })).status,
  ).toBe(201);
  const seeded = await call(`/api/projects/${project}/ops`, {
    token: owner,
    headers: { "x-org-id": orgId },
    body: {
      ops: [
        { opId: "s-ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "s-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
        { opId: "s-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        { opId: "s-id", type: "set_identity", identity: "stub" },
        { opId: "s-inv", type: "add_entity", entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "amount", type: "text", required: true }] } },
      ],
    },
  });
  expect(seeded.status).toBe(200);
  for (const secName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
    const secret = await call(`/api/projects/${project}/secrets`, {
      token: owner,
      headers: { "x-org-id": orgId },
      body: {
        ref: `sec_${project.replace(/-/g, "_")}_${secName.toLowerCase()}`,
        kind: "brick_secret",
        label: secName,
        appOrBrick: "core-auth",
        value: `test_only_${secName.toLowerCase()}_value_12345`,
        bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: secName },
      },
    });
    expect(secret.status).toBe(200);
  }
  const issued = await call(`/api/orgs/${orgId}/mcp-tokens`, {
    token: owner,
    body: { clientName: "claude-code", projectId: project, scopes: ["read", "edit", "deploy", "connect"] },
  });
  expect(issued.status).toBe(201);
  return { project, orgId, owner, agent: issued.body.token as string };
}

interface Socket {
  frames: Array<Record<string, any>>;
  inbox: () => Array<Record<string, any>>;
  close: () => void;
}

async function openSocket(w: World): Promise<Socket> {
  const res = await studioApp.fetch(
    new Request(`https://example.test/api/projects/${w.project}/ws`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${w.owner}`, "x-org-id": w.orgId },
    }),
    TEST_ENV,
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const frames: Array<Record<string, any>> = [];
  ws.addEventListener("message", (event: MessageEvent) => {
    const raw = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
    frames.push(JSON.parse(raw) as Record<string, any>);
  });
  ws.accept();
  return {
    frames,
    inbox: () => frames.filter((f) => f.type === "inbox"),
    close: () => {
      try {
        ws.close(1000, "done");
      } catch {
        // already closed
      }
    },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

const doStub = (project: string) => rawEnv.BLUEPRINT_DO.get(rawEnv.BLUEPRINT_DO.idFromName(project));

/** Every inbox frame carries only AD-8's fields, and nothing from a diff, ops, SQL or a secret. */
function expectPayloadRule(frames: Array<Record<string, any>>): void {
  for (const frame of frames) {
    for (const key of Object.keys(frame)) expect(FRAME_KEYS).toContain(key);
    const text = JSON.stringify(frame);
    expect(text).not.toMatch(/test_only_|"ops"|"diff"|sql|sha256/i);
  }
}

async function propose(w: World, ops: unknown[]): Promise<string> {
  const proposed = await tool(w.agent, "apply_ops", { project: w.project, ops });
  expect(proposed.isError, proposed.text).toBe(false);
  return proposed.json.proposalId as string;
}

async function requestDeploy(w: World): Promise<string> {
  const first = await tool(w.agent, "deploy_apply", { project: w.project, env: "preview" });
  expect(first.json.error.code).toBe("APPROVAL_REQUIRED");
  return first.json.error.approvalId as string;
}

beforeEach(async () => {
  await applyMigration(studioDb, studioAuthOrgsSql);
  await applyMigration(studioDb, studioSecretVaultSql);
  await applyMigration(studioDb, cp5DeployTokensSql);
  await applyMigration(studioDb, approvalsSql);
});

describe("Story 8.3: proposal writes send inbox frames", () => {
  it("created, then accepted: one frame each, with the plain title and the risk level, and nothing to project B", async () => {
    const w = await world("prop");
    const other = await world("other");
    const socket = await openSocket(w);
    const otherSocket = await openSocket(other);
    const proposalId = await propose(w, [{ opId: "p-name", type: "set_metadata", metadata: { displayName: "Proposed name" } }]);
    await settle();
    const listed = await call(`/api/projects/${w.project}/proposals?proposalId=${proposalId}`, { token: w.owner });
    const plainSummary = listed.body.proposal.plainSummary as string;
    expect(plainSummary).toMatch(/.+/);
    expect(socket.inbox()).toEqual([
      {
        type: "inbox",
        project: w.project,
        kind: "proposal",
        id: proposalId,
        event: "created",
        title: plainSummary,
        risk: listed.body.proposal.risk.level,
        at: expect.any(String),
      },
    ]);
    // the legacy frame still reaches the legacy store
    expect(socket.frames.filter((f) => f.type === "proposal").map((f) => f.action)).toEqual(["created"]);

    expect((await call(`/api/projects/${w.project}/proposals/${proposalId}/accept`, { token: w.owner, body: {} })).status).toBe(200);
    await settle();
    expect(socket.inbox().map((f) => [f.kind, f.id, f.event])).toEqual([
      ["proposal", proposalId, "created"],
      ["proposal", proposalId, "decided"],
    ]);
    expectPayloadRule(socket.inbox());
    expect(otherSocket.inbox()).toEqual([]);
    socket.close();
    otherSocket.close();
  });

  it("a partial accept and a reject each send one decided frame", async () => {
    const w = await world("partial");
    const socket = await openSocket(w);
    const partialId = await propose(w, [
      { opId: "pp-name", type: "set_metadata", metadata: { displayName: "Partly" } },
      { opId: "pp-flags", type: "enable_brick", brickId: "feature-flags", config: {} },
    ]);
    const partial = await call(`/api/projects/${w.project}/proposals/${partialId}/accept`, { token: w.owner, body: { opIds: ["pp-name"] } });
    expect(partial.status).toBe(200);
    expect(partial.body.status).toBe("partially_accepted");
    const rejectId = await propose(w, [{ opId: "rj-name", type: "set_metadata", metadata: { displayName: "No" } }]);
    expect((await call(`/api/projects/${w.project}/proposals/${rejectId}/reject`, { token: w.owner, body: {} })).status).toBe(200);
    await settle();
    expect(socket.inbox().map((f) => [f.id, f.event])).toEqual([
      [partialId, "created"],
      [partialId, "decided"],
      [rejectId, "created"],
      [rejectId, "decided"],
    ]);
    expectPayloadRule(socket.inbox());
    socket.close();
  });
});

describe("Story 8.3: approval writes send inbox frames", () => {
  it("requested (once, a reuse sends nothing), approved, consumed by the deploy; a second request rejected", async () => {
    const w = await world("appr");
    const other = await world("appr-other");
    const socket = await openSocket(w);
    const otherSocket = await openSocket(other);
    const approvalId = await requestDeploy(w);
    expect(await requestDeploy(w)).toBe(approvalId);
    await settle();
    expect(socket.inbox()).toEqual([
      {
        type: "inbox",
        project: w.project,
        kind: "approval",
        id: approvalId,
        event: "created",
        title: "Deploy to preview",
        risk: "normal",
        at: expect.any(String),
      },
    ]);

    expect((await call(`/api/projects/${w.project}/approvals/${approvalId}/approve`, { token: w.owner, body: {} })).status).toBe(200);
    const retried = await tool(w.agent, "deploy_apply", { project: w.project, env: "preview", approvalId });
    expect(retried.isError, retried.text).toBe(false);
    await settle();
    expect(socket.inbox().map((f) => [f.id, f.event])).toEqual([
      [approvalId, "created"],
      [approvalId, "decided"],
      [approvalId, "updated"],
    ]);

    // a new request (the blueprint moved on), rejected in Studio
    await call(`/api/projects/${w.project}/ops`, {
      token: w.owner,
      body: { ops: [{ opId: "bump", type: "set_metadata", metadata: { displayName: "Bumped" } }] },
    });
    const second = await requestDeploy(w);
    expect(second).not.toBe(approvalId);
    expect((await call(`/api/projects/${w.project}/approvals/${second}/reject`, { token: w.owner, body: {} })).status).toBe(200);
    await settle();
    expect(
      socket
        .inbox()
        .slice(3)
        .map((f) => [f.id, f.event]),
    ).toEqual([
      [second, "created"],
      [second, "decided"],
    ]);
    expectPayloadRule(socket.inbox());
    expect(otherSocket.inbox()).toEqual([]);
    socket.close();
    otherSocket.close();
  });

  it("the alarm sends expired once per approval, later reads say expired, and it re-arms for the next pending one", async () => {
    const w = await world("expiry");
    const socket = await openSocket(w);
    const first = await requestDeploy(w);
    await call(`/api/projects/${w.project}/ops`, {
      token: w.owner,
      body: { ops: [{ opId: "bump2", type: "set_metadata", metadata: { displayName: "Later" } }] },
    });
    const second = await requestDeploy(w);
    await settle();
    const stub = doStub(w.project);
    // the alarm is armed at the earliest open approval's expiry (24 h after it was asked)
    const firstRow = await studioDb.prepare("SELECT expires_at FROM studio_approval_requests WHERE id = ?").bind(first).first<{ expires_at: string }>();
    // (armed after the DO answers the broadcast, review fix 2)
    await expect.poll(() => runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(Date.parse(firstRow!.expires_at));

    // a short TTL: the first request's 24 h have passed
    const past = new Date(Date.now() - 1000).toISOString();
    await studioDb.prepare("UPDATE studio_approval_requests SET expires_at = ? WHERE id = ?").bind(past, first).run();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await settle();
    expect(socket.inbox().filter((f) => f.event === "expired")).toEqual([
      { type: "inbox", project: w.project, kind: "approval", id: first, event: "expired", title: "Deploy to preview", risk: "normal", at: expect.any(String) },
    ]);
    const read = await call(`/api/projects/${w.project}/approvals`, { token: w.owner });
    expect(read.body.approvals.find((a: { approvalId: string }) => a.approvalId === first).status).toBe("expired");
    // re-armed for the next pending one
    const secondRow = await studioDb.prepare("SELECT expires_at FROM studio_approval_requests WHERE id = ?").bind(second).first<{ expires_at: string }>();
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(Date.parse(secondRow!.expires_at));

    // no duplicate: the sweep runs again, and the first one is not announced a second time
    const again = await runInDurableObject(stub, (instance) => (instance as unknown as BlueprintDO).sweepExpiredApprovals());
    expect(again).toEqual([]);
    // the second expires: its own expired event, once
    await studioDb.prepare("UPDATE studio_approval_requests SET expires_at = ? WHERE id = ?").bind(past, second).run();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    await settle();
    expect(
      socket
        .inbox()
        .filter((f) => f.event === "expired")
        .map((f) => f.id),
    ).toEqual([first, second]);
    // nothing open is left, so no alarm stays set
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
    expectPayloadRule(socket.inbox());
    socket.close();
  });
});

describe("Story 8.3: the emit point itself", () => {
  it("keeps only AD-8's fields, and the DO route drops anything else a caller adds", async () => {
    const w = await world("payload");
    const socket = await openSocket(w);
    const res = await doStub(w.project).fetch(`http://blueprint-do/inbox-broadcast?project=${encodeURIComponent(w.project)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "proposal",
        id: "prop_x",
        event: "created",
        title: "Add a step",
        risk: "risky",
        diff: { secret: "test_only_leak" },
        sql: "DROP TABLE x",
      }),
    });
    expect(res.status).toBe(200);
    const bad = await doStub(w.project).fetch(`http://blueprint-do/inbox-broadcast?project=${encodeURIComponent(w.project)}`, {
      method: "POST",
      body: JSON.stringify({ kind: "nope", id: "x", event: "created" }),
    });
    expect(bad.status).toBe(400);
    await settle();
    expect(socket.inbox()).toEqual([
      { type: "inbox", project: w.project, kind: "proposal", id: "prop_x", event: "created", title: "Add a step", risk: "risky", at: expect.any(String) },
    ]);
    expectPayloadRule(socket.inbox());
    expect(inboxFrameOf("p", { kind: "approval", id: "a", event: "expired", risk: "high" })).toMatchObject({ kind: "approval", event: "expired" });
    expect(inboxFrameOf("p", { kind: "approval", id: "a", event: "expired", risk: "high" })).not.toHaveProperty("risk");
    expect(inboxFrameOf("p", { kind: "approval", id: "", event: "expired" })).toBeNull();
    socket.close();
  });

  it("a delivery failure never fails the write", async () => {
    const throwing = {
      BLUEPRINT_DO: {
        idFromName: () => {
          throw new Error("namespace down");
        },
      } as unknown as DurableObjectNamespace,
    };
    await expect(emitInboxEvent(throwing, "p", { kind: "proposal", id: "prop_1", event: "created" })).resolves.toBeUndefined();
    const w = await world("fail");
    const approvalId = await requestDeploy(w);
    const row = await studioDb.prepare("SELECT org_id FROM studio_approval_requests WHERE id = ?").bind(approvalId).first<{ org_id: string }>();
    const decided = await decideApprovalRequest(
      studioDb,
      { orgId: row!.org_id, projectId: w.project, approvalId, decision: "approved", userId: "user_x" },
      { inbox: throwing },
    );
    expect(decided.ok).toBe(true);
  });

  it("an approval's title is its one-line action", () => {
    expect(approvalInboxTitle("deploy", "production", null)).toBe("Deploy to production");
    expect(approvalInboxTitle("revert", null, "4")).toBe("Revert to revision 4");
    expect(approvalInboxTitle("sandbox_deploy", null, null)).toBe("Deploy the sandbox");
  });
});

describe("Story 8.3 review fixes", () => {
  /** The test env with a Blueprint DO namespace whose `/inbox-broadcast` calls wait `delayMs` first. */
  function slowInboxEnv(delayMs: number): StudioApiEnv {
    const ns = rawEnv.BLUEPRINT_DO;
    const slowStub = (stub: DurableObjectStub) =>
      new Proxy(stub, {
        get(target, key) {
          if (key === "fetch") {
            return async (input: Request | string | URL, init?: RequestInit) => {
              if (String(input).includes("/inbox-broadcast")) await new Promise((resolve) => setTimeout(resolve, delayMs));
              return target.fetch(input, init);
            };
          }
          const value = Reflect.get(target, key) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    const slowNs = new Proxy(ns, {
      get(target, key) {
        if (key === "get") return (id: DurableObjectId) => slowStub(target.get(id));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    return { ...TEST_ENV, BLUEPRINT_DO: slowNs };
  }

  function executionCtx() {
    const pending: Array<Promise<unknown>> = [];
    return { pending, ctx: { waitUntil: (promise: Promise<unknown>) => void pending.push(promise), passThroughOnException: () => undefined } };
  }

  it("fix 2: a slow DO never holds the deploy gate or the approve route; the frame still goes out after", async () => {
    const w = await world("slow");
    const socket = await openSocket(w);
    const env = slowInboxEnv(1500);
    const gate = executionCtx();
    const started = Date.now();
    const refused = await call(`/api/projects/${w.project}/environments/preview/deploy`, { token: w.agent, body: {}, env, ctx: gate.ctx });
    expect(Date.now() - started).toBeLessThan(1200);
    expect(refused.status).toBe(403);
    const approvalId = refused.body.error.approvalId as string;
    expect(gate.pending.length).toBeGreaterThan(0);
    const approve = executionCtx();
    const approveStarted = Date.now();
    const approved = await call(`/api/projects/${w.project}/approvals/${approvalId}/approve`, { token: w.owner, body: {}, env, ctx: approve.ctx });
    expect(approved.status).toBe(200);
    expect(Date.now() - approveStarted).toBeLessThan(1200);
    expect(socket.inbox()).toEqual([]);
    await Promise.all([...gate.pending, ...approve.pending]);
    await settle();
    expect(socket.inbox().map((f) => [f.id, f.event])).toEqual([
      [approvalId, "created"],
      [approvalId, "decided"],
    ]);
    socket.close();
  });

  it("fix 2: inside the DO, /inbox-broadcast answers before a slow STUDIO_DB arms the alarm", async () => {
    const w = await world("slowdb");
    const stub = doStub(w.project);
    const slowDb = new Proxy(studioDb, {
      get(target, key) {
        if (key === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            return new Proxy(statement, {
              get(inner, innerKey) {
                const value = Reflect.get(inner, innerKey) as unknown;
                if (typeof value !== "function") return value;
                if (innerKey === "first" || innerKey === "all") {
                  return async (...args: unknown[]) => {
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                    return (value as (...a: unknown[]) => unknown).apply(inner, args);
                  };
                }
                return (...args: unknown[]) => {
                  const result = (value as (...a: unknown[]) => unknown).apply(inner, args);
                  return result === inner ? new Proxy(inner, this) : result;
                };
              },
            });
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    await runInDurableObject(stub, (instance) => {
      const target = instance as unknown as { env: StudioApiEnv };
      target.env = { ...target.env, STUDIO_DB: slowDb as D1Like };
    });
    const started = Date.now();
    const res = await stub.fetch(`http://blueprint-do/inbox-broadcast?project=${encodeURIComponent(w.project)}`, {
      method: "POST",
      body: JSON.stringify({ kind: "approval", id: "apr_slow", event: "created" }),
    });
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1200);
    await runInDurableObject(stub, (instance) => {
      const target = instance as unknown as { env: StudioApiEnv };
      target.env = { ...target.env, STUDIO_DB: studioDb };
    });
  });

  it("fix 3: an approval given back after its time ran out ends with exactly one expired event", async () => {
    const w = await world("release");
    const socket = await openSocket(w);
    const approvalId = await requestDeploy(w);
    expect((await call(`/api/projects/${w.project}/approvals/${approvalId}/approve`, { token: w.owner, body: {} })).status).toBe(200);
    // the deploy consumed it, then ran past the 24 h, then failed: the approval is given back already expired
    const consumedAt = new Date(Date.now() - 2000).toISOString();
    const past = new Date(Date.now() - 1000).toISOString();
    await studioDb
      .prepare("UPDATE studio_approval_requests SET status = 'consumed', consumed_at = ?, expires_at = ? WHERE id = ?")
      .bind(consumedAt, past, approvalId)
      .run();
    const row = await studioDb.prepare("SELECT org_id FROM studio_approval_requests WHERE id = ?").bind(approvalId).first<{ org_id: string }>();
    const caller = { kind: "mcp_token", author: { type: "agent", id: "agent:test" } } as unknown as StudioCaller;
    const released = await releaseApproval(
      studioDb,
      caller,
      { orgId: row!.org_id, projectId: w.project, approvalId, consumedAt, reason: "the deploy failed" },
      { inbox: rawEnv },
    );
    expect(released).toBe(true);
    const stub = doStub(w.project);
    // the alarm is armed for now
    await expect
      .poll(async () => {
        const at = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
        return at !== null && at <= Date.now();
      })
      .toBe(true);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const again = await runInDurableObject(stub, (instance) => (instance as unknown as BlueprintDO).sweepExpiredApprovals());
    expect(again).toEqual([]);
    await settle();
    expect(
      socket
        .inbox()
        .filter((f) => f.id === approvalId)
        .map((f) => f.event),
    ).toEqual(["created", "decided", "updated", "expired"]);
    socket.close();
  });

  it("fix 4: a failing alarm backs off 1 min, 5 min, 15 min, then hourly, and a run that succeeds resets it", async () => {
    expect([1, 2, 3, 4, 5, 9].map(alarmRetryDelayMs)).toEqual([60_000, 300_000, 900_000, 3_600_000, 3_600_000, 3_600_000]);
    const w = await world("backoff");
    await requestDeploy(w);
    const stub = doStub(w.project);
    const brokenDb = {
      prepare: () => {
        throw new Error("STUDIO_DB unavailable");
      },
    } as unknown as D1Like;
    const runFailing = () =>
      runInDurableObject(stub, async (instance, state) => {
        const target = instance as unknown as { env: StudioApiEnv; alarm(): Promise<void> };
        const real = target.env;
        target.env = { ...real, STUDIO_DB: brokenDb };
        // as when the runtime runs the alarm: the one that fired is no longer set
        await state.storage.deleteAlarm();
        const before = Date.now();
        await target.alarm();
        target.env = real;
        return ((await state.storage.getAlarm()) ?? 0) - before;
      });
    const delays: number[] = [];
    for (let i = 0; i < 5; i += 1) delays.push(await runFailing());
    const expected = [60_000, 300_000, 900_000, 3_600_000, 3_600_000];
    delays.forEach((delay, i) => {
      expect(delay).toBeGreaterThanOrEqual(expected[i]! - 1000);
      expect(delay).toBeLessThanOrEqual(expected[i]! + 1000);
    });
    // a run that succeeds resets the count: the next failure waits a minute again
    await runInDurableObject(stub, (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm());
    const afterReset = await runFailing();
    expect(afterReset).toBeGreaterThanOrEqual(59_000);
    expect(afterReset).toBeLessThanOrEqual(61_000);
  });

  it("fix 5: on one DO, a frame for project A reaches only sockets tagged A", async () => {
    const w = await world("tags");
    const stub = doStub(w.project);
    const tagged = async (project: string) => {
      const res = await stub.fetch(`http://blueprint-do/ws?project=${encodeURIComponent(project)}`, { headers: { Upgrade: "websocket" } });
      expect(res.status).toBe(101);
      const ws = res.webSocket!;
      const frames: Array<Record<string, any>> = [];
      ws.addEventListener("message", (event: MessageEvent) => {
        frames.push(JSON.parse(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer)) as Record<string, any>);
      });
      ws.accept();
      return { inbox: () => frames.filter((f) => f.type === "inbox"), close: () => ws.close(1000, "done") };
    };
    const a = await tagged(w.project);
    const b = await tagged(`${w.project}-other`);
    const broadcast = (project: string, id: string) =>
      stub.fetch(`http://blueprint-do/inbox-broadcast?project=${encodeURIComponent(project)}`, {
        method: "POST",
        body: JSON.stringify({ kind: "proposal", id, event: "created" }),
      });
    expect((await broadcast(w.project, "prop_a")).status).toBe(200);
    expect((await broadcast(`${w.project}-other`, "prop_b")).status).toBe(200);
    await settle();
    expect(a.inbox().map((f) => f.id)).toEqual(["prop_a"]);
    expect(b.inbox().map((f) => f.id)).toEqual(["prop_b"]);
    a.close();
    b.close();
  });
});
