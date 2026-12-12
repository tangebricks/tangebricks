// Story 11.24: a project token's first use sends one agent-connected frame to that project's WebSocket, carrying only the
// token id, the agent name and the Agents list's invalidation key. A later call sends none, another project's socket gets
// nothing, and an org-wide token (refused) sends nothing. Two racing first calls send one frame.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "@tangebricks/assembler";
import type { D1Like } from "@tangebricks/sdk";
import { agentConnectedFrameOf } from "../src/agent-events.ts";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
};

const FRAME_KEYS = ["type", "project", "id", "name", "invalidate"];

async function call(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string; body: Record<string, any> }> {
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

interface World {
  owner: { token: string; userId: string };
  orgId: string;
  p1: string;
  p2: string;
}

async function world(): Promise<World> {
  counter += 1;
  const suffix = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const signup = await call("/api/auth/signup", { body: { email: `agent-frame-${suffix}@example.com`, password: "OwnerPassword123!", displayName: "owner" } });
  expect(signup.status).toBe(201);
  const owner = { token: signup.body.token as string, userId: (signup.body.user as { id: string }).id };
  const org = await call("/api/orgs", { token: owner.token, body: { name: "Agent Frame Org", slug: `agent-frame-${suffix}` } });
  expect(org.status).toBe(201);
  const orgId = org.body.id as string;
  const p1 = `agent-frame-p1-${suffix}`;
  const p2 = `agent-frame-p2-${suffix}`;
  for (const project of [p1, p2]) {
    expect((await call(`/api/orgs/${orgId}/projects`, { token: owner.token, body: { project } })).status).toBe(201);
  }
  return { owner, orgId, p1, p2 };
}

async function issue(w: World, projectId: string, clientName: string): Promise<{ token: string; id: string }> {
  const res = await call(`/api/orgs/${w.orgId}/mcp-tokens`, { token: w.owner.token, body: { projectId, scopes: ["read", "edit"], clientName } });
  expect(res.status).toBe(201);
  return { token: res.body.token as string, id: res.body.id as string };
}

interface Socket {
  frames: Array<Record<string, any>>;
  agent: () => Array<Record<string, any>>;
  close: () => void;
}

async function openSocket(w: World, project: string): Promise<Socket> {
  const res = await studioApp.fetch(
    new Request(`https://example.test/api/projects/${project}/ws`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${w.owner.token}`, "x-org-id": w.orgId },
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
    agent: () => frames.filter((f) => f.type === "agent-connected"),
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

describe("Story 11.24: agent-connected frame on a token's first use", () => {
  it("the first call sends one frame to the project's socket with only the id and name; a second call sends none; another project gets nothing", async () => {
    const w = await world();
    const s1 = await openSocket(w, w.p1);
    const s2 = await openSocket(w, w.p2);
    const agent = await issue(w, w.p1, "claude-code");
    await settle();
    expect(s1.agent()).toEqual([]);

    expect((await call(`/api/projects/${w.p1}`, { token: agent.token })).status).toBe(200);
    await settle();
    expect(s1.agent()).toEqual([{ type: "agent-connected", project: w.p1, id: agent.id, name: "claude-code", invalidate: [["o", w.orgId, "agents", w.p1]] }]);
    for (const frame of s1.agent()) {
      expect(Object.keys(frame).sort()).toEqual([...FRAME_KEYS].sort());
      expect(JSON.stringify(frame)).not.toContain(agent.token);
      expect(JSON.stringify(frame)).not.toMatch(/scope|read|edit|hash|px_mcp_/i);
    }

    expect((await call(`/api/projects/${w.p1}`, { token: agent.token })).status).toBe(200);
    // Even past the last-used throttle window, a later use is not a first use.
    const earlier = new Date(Date.now() - 120_000).toISOString();
    await studioDb.prepare("UPDATE studio_mcp_tokens SET last_used_at = ? WHERE id = ?").bind(earlier, agent.id).run();
    expect((await call(`/api/projects/${w.p1}`, { token: agent.token })).status).toBe(200);
    await settle();
    expect(s1.agent()).toHaveLength(1);
    expect(s2.agent()).toEqual([]);
    s1.close();
    s2.close();
  });

  it("two racing first calls send exactly one frame", async () => {
    const w = await world();
    const s1 = await openSocket(w, w.p1);
    const agent = await issue(w, w.p1, "race-agent");
    const results = await Promise.all([1, 2, 3].map(() => call(`/api/projects/${w.p1}`, { token: agent.token })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    await settle();
    expect(s1.agent().map((f) => f.id)).toEqual([agent.id]);
    s1.close();
  });

  it("an org-wide token sends nothing and its last use stays unset", async () => {
    const w = await world();
    const s1 = await openSocket(w, w.p1);
    const s2 = await openSocket(w, w.p2);
    const token = `px_mcp_orgwide_${crypto.randomUUID().replace(/-/g, "")}`;
    const id = `mcp_orgwide_${crypto.randomUUID().slice(0, 8)}`;
    await studioDb
      .prepare(
        "INSERT INTO studio_mcp_tokens (id, org_id, user_id, client_name, token_hash, scopes, revoked_at, created_at, project_id, last_used_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)",
      )
      .bind(id, w.orgId, w.owner.userId, "org-wide-agent", await sha256Hex(token), JSON.stringify(["read"]), new Date().toISOString())
      .run();
    const res = await call(`/api/projects/${w.p1}`, { token });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("LEGACY_MCP_TOKEN");
    await settle();
    expect(s1.agent()).toEqual([]);
    expect(s2.agent()).toEqual([]);
    const row = await studioDb.prepare("SELECT last_used_at FROM studio_mcp_tokens WHERE id = ?").bind(id).first<{ last_used_at: string | null }>();
    expect(row?.last_used_at ?? null).toBeNull();
    s1.close();
    s2.close();
  });

  it("delivery never fails the call: with no DO, a DO that throws, or one that never answers, the first call answers and is recorded", async () => {
    const w = await world();
    const throwing = {
      ...rawEnv.BLUEPRINT_DO,
      idFromName: rawEnv.BLUEPRINT_DO.idFromName.bind(rawEnv.BLUEPRINT_DO),
      get: () => ({
        fetch: async () => {
          throw new Error("DO down");
        },
      }),
    };
    const hanging = { ...throwing, get: () => ({ fetch: () => new Promise<Response>(() => {}) }) };
    const envs: Array<[string, StudioApiEnv]> = [
      ["no DO", { ...TEST_ENV, BLUEPRINT_DO: undefined as unknown as DurableObjectNamespace }],
      ["throws", { ...TEST_ENV, BLUEPRINT_DO: throwing as unknown as DurableObjectNamespace }],
      ["hangs", { ...TEST_ENV, BLUEPRINT_DO: hanging as unknown as DurableObjectNamespace }],
    ];
    for (const [label, broken] of envs) {
      const agent = await issue(w, w.p1, `agent-${label.replace(/\s/g, "-")}`);
      const started = Date.now();
      const res = await studioApp.fetch(new Request(`https://example.test/api/auth/me`, { headers: { authorization: `Bearer ${agent.token}` } }), broken);
      expect(res.status, label).toBeLessThan(500);
      expect(Date.now() - started, label).toBeLessThan(5_000);
      const row = await studioDb.prepare("SELECT last_used_at FROM studio_mcp_tokens WHERE id = ?").bind(agent.id).first<{ last_used_at: string | null }>();
      expect(row?.last_used_at, label).not.toBeNull();
    }
  });

  it("the DO route rebuilds the frame from its allowed fields only and refuses an incomplete one", async () => {
    const w = await world();
    const s1 = await openSocket(w, w.p1);
    const stub = doStub(w.p1);
    const post = (body: unknown) =>
      stub.fetch(`http://blueprint-do/agent-broadcast?project=${encodeURIComponent(w.p1)}`, { method: "POST", body: JSON.stringify(body) });
    expect((await post({ id: "tok_1", orgId: w.orgId })).status).toBe(400);
    const ok = await post({ id: "tok_1", orgId: w.orgId, name: "  an\nagent  ", scopes: ["deploy"], token: "px_mcp_secret", project: "elsewhere" });
    expect(ok.status).toBe(200);
    await settle();
    expect(s1.agent()).toEqual([{ type: "agent-connected", project: w.p1, id: "tok_1", name: "an agent", invalidate: [["o", w.orgId, "agents", w.p1]] }]);
    s1.close();
  });
});

describe("agentConnectedFrameOf", () => {
  it("keeps only the allowed fields, makes the name one capped line and needs every field", () => {
    expect(agentConnectedFrameOf("p", { orgId: "o1", id: "t1", name: "x".repeat(500) })!.name).toHaveLength(120);
    expect(agentConnectedFrameOf("p", { orgId: "o1", id: "t1", name: "   " })).toBeNull();
    expect(agentConnectedFrameOf("p", { orgId: "o1", name: "n" })).toBeNull();
    expect(agentConnectedFrameOf("", { orgId: "o1", id: "t1", name: "n" })).toBeNull();
  });
});
