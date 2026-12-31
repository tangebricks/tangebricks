// Story 16.7, part C: an operator suspends a person or an organization and undoes it. Each way in is tried while the
// suspension holds and again after its undo, and what must not be touched is looked at too.
import { env as workerEnv } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { requireApproval } from "../src/approvals.ts";
import type { ApprovalBinding } from "../src/approvals.ts";
import { resolveStudioCaller } from "../src/auth.ts";
import type { StudioApiEnv } from "../src/blueprint-do.ts";
import { app as studioApp } from "../src/index.ts";
import { reporterOf } from "../src/project-signing.ts";
import { guardSandboxUpload } from "../src/sandbox-deploy-guard.ts";
import { DurableSandboxPlatform, sandboxDurableObjectName } from "../src/sandbox-do.ts";
import type { SandboxDoNamespace } from "../src/sandbox-do.ts";
import { isInvited, signUpGate } from "../src/sign-up-controls.ts";
import { mayHoldSocket } from "../src/socket-access.ts";
import { sandboxOrigin } from "../../../packages/deploy/src/sandbox-host.ts";

const ORIGIN = "https://studio.example.com";
const PASSWORD = "correct-horse-battery";
const CONTACT = "help@studio.example.com";
const raw = workerEnv as unknown as StudioApiEnv;
const db = raw.STUDIO_DB as D1Like;
let settings = {
  ...raw,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TELEMETRY_SECRET: "studio-test-telemetry-root-secret-0123456789",
  PX_RATE_LIMITS: JSON.stringify({ "auth-signup-ip": { limit: 1000 } }),
} as StudioApiEnv;

interface Person {
  id: string;
  email: string;
  token: string;
}
let ip = 0;
async function call(token: string | null, method: string, path: string, body?: unknown, env = settings) {
  const res = await studioApp.fetch(
    new Request(ORIGIN + path, {
      method,
      headers: {
        "cf-connecting-ip": `198.51.100.${(ip = (ip + 1) % 250)}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
  const text = await res.text();
  return { status: res.status, text, body: (/^[[{]/.test(text) ? JSON.parse(text) : {}) as Record<string, any> };
}
const code = (res: { body: Record<string, any> }) => res.body.error?.data?.code ?? res.body.error?.code ?? null;

let n = 0;
async function person(name: string): Promise<Person> {
  const email = `${name}-${++n}-${crypto.randomUUID().slice(0, 6)}@example.com`;
  const res = await call(null, "POST", "/api/auth/signup", { email, password: PASSWORD, displayName: name });
  expect(res.status, res.text).toBe(201);
  return { id: res.body.user.id, email, token: res.body.token };
}
async function join(orgId: string, by: Person, who: Person, role: string) {
  const invited = await call(by.token, "POST", `/api/orgs/${orgId}/members`, { email: who.email, role });
  const answer = await call(who.token, "POST", `/api/me/invites/${invited.body.invite.id}/accept`, { expectedRole: role });
  expect(answer.status, answer.text).toBe(200);
}
async function organization(owner: Person) {
  const slug = `sus-${crypto.randomUUID().slice(0, 8)}`;
  const org = await call(owner.token, "POST", "/api/orgs", { name: slug, slug });
  expect((await call(owner.token, "POST", `/api/orgs/${org.body.id}/projects`, { project: slug })).status).toBe(201);
  return { id: org.body.id as string, project: slug };
}
const agent = async (by: Person, org: { id: string; project: string }, more = {}) => {
  const res = await call(by.token, "POST", `/api/orgs/${org.id}/mcp-tokens`, {
    clientName: "agent",
    projectId: org.project,
    scopes: ["read", "edit"],
    ...more,
  });
  expect(res.status, res.text).toBe(201);
  return { id: res.body.id as string, token: res.body.token as string };
};
const sandboxes = (project: string) => new DurableSandboxPlatform(raw.SANDBOX_DO as unknown as SandboxDoNamespace, project);
async function sandbox(org: { id: string; project: string }) {
  const sandboxId = `sbx-${org.project}`;
  const now = new Date();
  await sandboxes(org.project).putWorker({
    dispatchNamespace: "px-sandboxes",
    sandboxId,
    projectId: org.project,
    code: "export default {}",
    buildHash: "b".repeat(16),
    codeHash: "c".repeat(16),
    graphHash: "g".repeat(16),
  });
  await db
    .prepare(
      `INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, build_hash, code_hash, graph_hash, preview_url, created_at, expires_at)
       VALUES (?, ?, ?, 'b', 'c', 'g', 'https://x', ?, ?)`,
    )
    .bind(sandboxId, org.project, org.id, now.toISOString(), new Date(now.getTime() + 7 * 86_400_000).toISOString())
    .run();
  return sandboxId;
}
const visit = async (project: string, sandboxId: string) => {
  const res = await sandboxes(project).dispatchRequest(new Request(`${sandboxOrigin(sandboxId)}/healthz`));
  return { status: res.status, code: ((await res.json().catch(() => ({}))) as { error?: { code?: string } }).error?.code ?? null };
};
async function socket(token: string, project: string) {
  const res = await studioApp.fetch(
    new Request(`${ORIGIN}/api/projects/${project}/ws`, { headers: { Upgrade: "websocket", authorization: `Bearer ${token}` } }),
    settings,
  );
  if (!res.webSocket) return { status: res.status, closed: () => null as number | null };
  let closed: number | null = null;
  res.webSocket.addEventListener("close", (event) => void (closed = event.code));
  res.webSocket.accept();
  return { status: res.status, closed: () => closed };
}

let operator: Person;
let other: Person;
const suspend = (target: object, reason = "phishing") => call(operator.token, "POST", "/api/admin/suspensions", { ...target, reason });
const undo = (target: object) => call(operator.token, "POST", "/api/admin/suspensions/undo", target);
const rows = async () => (await db.prepare("SELECT COUNT(*) AS n FROM studio_suspensions").first<{ n: number }>())!.n;

beforeAll(async () => {
  operator = await person("operator");
  other = await person("second-operator");
  settings = { ...settings, PX_PLATFORM_OPERATORS: `${operator.id},${other.id}`, PX_STUDIO_CONTACT: CONTACT };
});

/** Every route the app has, with real ids in its address. */
function everyRoute(ids: { orgId: string; project: string; userId: string }): Array<[method: string, path: string]> {
  const seen = new Set<string>();
  for (const { method, path } of studioApp.routes) {
    if (method === "ALL" || path.includes("*")) continue;
    seen.add(
      `${method} ${path
        .replace(":orgId", ids.orgId)
        .replace(":project", ids.project)
        .replace(":userId", ids.userId)
        .replace(":envName", "preview")
        .replace(":app", "slack")
        .replace(/:\w+(\{[^}]*\})?/g, "x1")}`,
    );
  }
  return [...seen].map((route) => route.split(" ") as [string, string]);
}

/**
 * What answers everybody the same, signed in or not, and what is refused for everybody. The two sign-in callbacks do so for a
 * state they do not know; that a suspended person's own one connects nothing is tested in cloudflare-sign-in.test.ts.
 */
const SAME_FOR_ALL =
  /^(GET \/api\/(catalog|templates) 200|(GET|POST) \/api\/connections\/oauth\/slack\/callback 400 .*OAUTH_STATE_MISMATCH|GET \/api\/cloudflare\/sign-in\/callback 303 $|\w+ \S+\/ledger 403 .*LEDGER_IMMUTABLE)/;

describe("a suspended person", () => {
  it("gets nothing from any route but who they are and signing out, in every session, and all of it back after the undo", async () => {
    const owner = await person("owner");
    const org = await organization(owner);
    const again = await call(null, "POST", "/api/auth/login", { email: owner.email, password: PASSWORD });
    const agentToken = await agent(owner, org);
    expect((await call(owner.token, "GET", `/api/projects/${org.project}`)).status).toBe(200);

    const done = await suspend({ person: { email: owner.email.toUpperCase() } });
    expect(done.status, done.text).toBe(200);
    expect(done.body.organizations).toContainEqual(expect.objectContaining({ id: org.id, onlyOwner: true, otherMembers: 0, stopped: true }));

    // A forgotten password asks for no session; what a suspended person gets there is in password.test.ts.
    const open = /^\/api\/(auth\/|sign-up\/|password\/|projects\/[^/]+\/telemetry\/webhook$)/;
    const routes = everyRoute({ orgId: org.id, project: org.project, userId: owner.id }).filter(([, path]) => path.startsWith("/api/") && !open.test(path));
    expect(routes.length).toBeGreaterThan(140);
    const answered: string[] = [];
    for (const [method, path] of routes) {
      for (const token of [owner.token, agentToken.token]) {
        const res = await call(token, method, path, ["GET", "HEAD", "DELETE"].includes(method) ? undefined : {});
        const line = `${method} ${path} ${res.status} ${res.text.slice(0, 80)}`;
        if (!res.text.includes("ACCOUNT_SUSPENDED") && !SAME_FOR_ALL.test(line)) answered.push(line);
      }
    }
    expect(answered).toEqual([]);

    const me = await call(owner.token, "GET", "/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ user: { id: owner.id, suspended: { contact: CONTACT } }, orgs: [] });
    expect(me.text).not.toContain("phishing");
    expect((await call(owner.token, "GET", "/api/orgs")).body.error.message).toContain(CONTACT);
    // Their account stays as it is.
    for (const [path, body] of [
      ["/api/auth/update-user", { name: "New" }],
      ["/api/auth/change-password", { currentPassword: PASSWORD, newPassword: "another-password-1" }],
      ["/api/auth/link-social", { provider: "github" }],
    ] as const) {
      expect(code(await call(owner.token, "POST", path, body)), path).toBe("ACCOUNT_SUSPENDED");
    }
    for (const path of ["/api/auth/list-sessions", "/api/auth/list-accounts", "/api/%61uth/list-accounts"]) {
      expect(code(await call(owner.token, "GET", path)), path).toBe("ACCOUNT_SUSPENDED");
    }
    // Signing in again leads to the same sentence, not around it.
    const later = await call(null, "POST", "/api/auth/sign-in/email", { email: owner.email, password: PASSWORD });
    expect(later.status).toBe(200);
    expect(code(await call(later.body.token, "GET", "/api/projects"))).toBe("ACCOUNT_SUSPENDED");
    expect((await call(again.body.token, "POST", "/api/auth/logout", {})).status).toBe(200);
    expect((await call(again.body.token, "GET", "/api/auth/me")).status).toBe(401);
    expect((await call(later.body.token, "POST", "/api/auth/sign-out", {})).status).toBe(200);

    expect((await undo({ person: { id: owner.id } })).body).toMatchObject({ suspended: false, changed: true });
    expect((await call(owner.token, "GET", `/api/projects/${org.project}`)).status).toBe(200);
    expect((await call(agentToken.token, "GET", `/api/projects/${org.project}`)).status).toBe(200);
    expect((await call(owner.token, "GET", "/api/auth/me")).body.user.suspended).toBeUndefined();
  });

  it("leaves a shared organization to its other members, but not through a token they made or an invitation or approval they gave", async () => {
    const [owner, bad, friend, helper] = [await person("owner"), await person("bad"), await person("friend"), await person("helper")];
    const org = await organization(owner);
    await join(org.id, owner, bad, "admin");
    await join(org.id, owner, helper, "builder");
    const sandboxId = await sandbox(org);
    const ownersAgent = await agent(owner, org);
    // Made by the suspended person, acting for a member: they may still know its secret.
    const planted = await agent(bad, org, { userId: helper.id });
    const heldBy = await db.prepare("SELECT user_id FROM studio_mcp_tokens WHERE id = ?").bind(planted.id).first<{ user_id: string }>();
    const invited = await call(bad.token, "POST", `/api/orgs/${org.id}/members`, { email: friend.email, role: "builder" });
    const accept = () => call(friend.token, "POST", `/api/me/invites/${invited.body.invite.id}/accept`, { expectedRole: "builder" });

    // The owner's agent asked, the suspended person said yes.
    const asking = await resolveStudioCaller(settings, new Request(ORIGIN, { headers: { authorization: `Bearer ${ownersAgent.token}` } }));
    if (!asking.ok) throw new Error("the agent is refused");
    const binding: ApprovalBinding = { orgId: org.id, projectId: org.project, action: "revert", blueprintRev: 0, summary: {} } as never;
    const request = await requireApproval(db, asking.caller, binding, undefined);
    const approvalId = (request as { body: { error: { approvalId: string } } }).body.error.approvalId;
    expect((await call(bad.token, "POST", `/api/projects/${org.project}/approvals/${approvalId}/approve`, {})).status).toBe(200);

    const live = {
      bad: await socket(bad.token, org.project),
      owner: await socket(owner.token, org.project),
      planted: await socket(planted.token, org.project),
    };
    expect(live.bad.status).toBe(101);

    const done = await suspend({ person: { id: bad.id } });
    expect(done.body.organizations).toContainEqual(expect.objectContaining({ id: org.id, onlyOwner: false, stopped: false }));
    await vi.waitFor(() => expect([live.bad.closed(), live.planted.closed()]).toEqual([4403, 4403]));
    expect(live.owner.closed()).toBeNull();
    expect((await socket(bad.token, org.project)).status).not.toBe(101);
    // As the project's own object asks right before it accepts one.
    expect((await mayHoldSocket(db, org.project, { userId: bad.id, tokenId: null })).ok).toBe(false);
    expect((await mayHoldSocket(db, org.project, { userId: null, tokenId: planted.id })).ok).toBe(false);
    expect((await mayHoldSocket(db, org.project, { userId: owner.id, tokenId: null })).ok).toBe(true);

    expect(heldBy?.user_id).toBe(helper.id);
    expect(code(await call(planted.token, "GET", `/api/projects/${org.project}`))).toBe("ACCOUNT_SUSPENDED");
    expect(await isInvited(db, friend.email)).toBe(false);
    expect((await call(friend.token, "GET", "/api/me/invites")).body.invites).toEqual([]);
    expect(code(await accept())).toBe("INVITE_WITHDRAWN");
    expect(await requireApproval(db, asking.caller, binding, approvalId)).toMatchObject({
      ok: false,
      status: 403,
      body: { error: { code: "APPROVAL_REJECTED" } },
    });

    expect((await call(owner.token, "GET", `/api/projects/${org.project}`)).status).toBe(200);
    expect((await call(ownersAgent.token, "GET", `/api/projects/${org.project}`)).status).toBe(200);
    expect((await visit(org.project, sandboxId)).code).not.toBe("SANDBOX_STOPPED");

    await undo({ person: { id: bad.id } });
    expect((await call(planted.token, "GET", `/api/projects/${org.project}`)).status).toBe(200);
    expect((await accept()).status).toBe(200);
    expect(await requireApproval(db, asking.caller, binding, approvalId)).toMatchObject({ ok: true });
  });

  it("gets no working token out of a request that began before the suspension", async () => {
    const [bad, helper] = [await person("bad"), await person("helper")];
    const org = await organization(bad);
    await join(org.id, bad, helper, "builder");
    // The suspension lands between the new token's row and the record of who made it.
    let landed = false;
    const late = new Proxy(settings.STUDIO_DB, {
      get(real, name) {
        const value = Reflect.get(real, name) as unknown;
        if (name !== "prepare") return typeof value === "function" ? value.bind(real) : value;
        return (sql: string) => {
          const statement = real.prepare(sql);
          if (!sql.includes("INSERT INTO studio_mcp_tokens")) return statement;
          return {
            bind: (...binds: unknown[]) => ({
              run: async () => {
                const written = await statement.bind(...binds).run();
                expect((await suspend({ person: { id: bad.id } })).status).toBe(200);
                landed = true;
                return written;
              },
            }),
          };
        };
      },
    });
    const body = { clientName: "agent", projectId: org.project, scopes: ["read"], userId: helper.id };
    const made = await call(bad.token, "POST", `/api/orgs/${org.id}/mcp-tokens`, body, { ...settings, STUDIO_DB: late });
    expect([made.status, landed]).toEqual([201, true]);
    expect(code(await call(made.body.token, "GET", `/api/projects/${org.project}`))).toBe("ACCOUNT_SUSPENDED");
    await undo({ person: { id: bad.id } });
    expect((await call(made.body.token, "GET", `/api/projects/${org.project}`)).status).toBe(200);
  });

  it("cannot finish linking a GitHub sign-in that would outlive the suspension", async () => {
    const someone = await person("someone");
    const gate = signUpGate(settings as never, ORIGIN).init().options.databaseHooks.account.create.before;
    const link = () => gate({ userId: someone.id, providerId: "github" });
    await expect(link()).resolves.toBeUndefined();
    await suspend({ person: { id: someone.id } });
    await expect(link()).rejects.toMatchObject({ body: { code: "ACCOUNT_SUSPENDED" } });
  });

  it("stays out with a new account for the same address, and with no row nobody is kept out", async () => {
    const gone = await person("gone");
    await suspend({ person: { id: gone.id } });
    await db.batch([
      db.prepare('DELETE FROM "session" WHERE "userId" = ?').bind(gone.id),
      db.prepare('DELETE FROM "account" WHERE "userId" = ?').bind(gone.id),
      db.prepare('DELETE FROM "user" WHERE "id" = ?').bind(gone.id),
    ]);
    const signUp = () => call(null, "POST", "/api/auth/signup", { email: gone.email, password: PASSWORD, displayName: "x" });
    const refused = await signUp();
    expect([refused.status, code(refused)]).toEqual([400, "ADDRESS_NOT_ACCEPTED"]);
    // Whoever types an address may not own it: they are not told that somebody was suspended.
    expect(refused.text).not.toContain("suspended");
    expect((await db.prepare("SELECT * FROM studio_suspensions WHERE id = ?").bind(gone.id).all()).results).not.toContainEqual(
      expect.objectContaining({ address_digest: expect.stringContaining("@") }),
    );
    expect((await undo({ person: { id: gone.id } })).body.changed).toBe(true);
    expect((await signUp()).status).toBe(201);
  });
});

describe("a suspended organization", () => {
  it("refuses every route of its own and its projects to members and agents, and leaves their other organizations alone", async () => {
    const [owner, member] = [await person("owner"), await person("member")];
    const [org, second] = [await organization(owner), await organization(owner)];
    await join(org.id, owner, member, "admin");
    const [agentToken, secondAgent] = [await agent(owner, org), await agent(owner, second)];
    const live = await socket(member.token, org.project);
    const before = (await db.prepare("SELECT COUNT(*) AS n FROM projects WHERE org_id = ?").bind(org.id).first<{ n: number }>())!.n;
    expect((await suspend({ organization: { id: org.id } })).body).toMatchObject({
      kind: "organization",
      suspended: true,
      connections: { closed: 1, failedProjects: 0 },
    });
    await vi.waitFor(() => expect(live.closed()).toBe(4403));

    const routes = everyRoute({ orgId: org.id, project: org.project, userId: member.id }).filter(
      ([, path]) => (path.startsWith("/api/orgs/") || path.startsWith("/api/projects/")) && !path.endsWith("/telemetry/webhook"),
    );
    expect(routes.length).toBeGreaterThan(110);
    const answered: string[] = [];
    for (const [method, path] of routes) {
      const body = ["GET", "HEAD", "DELETE"].includes(method) ? undefined : {};
      const res = await call(owner.token, method, path, body);
      const line = `${method} ${path} ${res.status} ${res.text.slice(0, 100)}`;
      if (SAME_FOR_ALL.test(line)) continue;
      // The router decodes an address before it reads it, so another spelling of it is no way around.
      if (path.startsWith("/api/orgs/") && res.text.includes("ORGANIZATION_SUSPENDED")) {
        const spelled = await call(owner.token, method, path.replace("/orgs/", "/%6Frgs/"), body);
        if (!spelled.text.includes("ORGANIZATION_SUSPENDED")) answered.push(`spelled another way: ${line}`);
      }
      // A request that is refused for its form got no further either.
      if (res.status < 400 || (res.status !== 400 && res.status !== 422 && !res.text.includes("ORGANIZATION_SUSPENDED"))) {
        answered.push(line);
      }
    }
    expect(answered).toEqual([]);
    expect(code(await call(owner.token, "GET", `/api/orgs/%6Frg${org.id.slice(3)}`))).toBe("ORGANIZATION_SUSPENDED");
    expect(code(await call(agentToken.token, "GET", `/api/projects/${org.project}`))).toBe("ORGANIZATION_SUSPENDED");
    expect(code(await call(owner.token, "POST", "/api/projects", { project: "new-one", orgId: org.id }))).toBe("ORGANIZATION_SUSPENDED");
    expect(code(await call(owner.token, "GET", `/api/projects?orgId=${org.id}`))).toBe("ORGANIZATION_SUSPENDED");
    const mcp = await call(owner.token, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_history", arguments: { project: org.project } },
    });
    expect(code(mcp)).toBe("ORGANIZATION_SUSPENDED");
    // Somebody outside learns nothing about it.
    expect(code(await call(other.token, "GET", `/api/projects/${org.project}`))).toBe("FORBIDDEN_ORG");

    expect((await call(owner.token, "GET", `/api/projects/${second.project}`)).status).toBe(200);
    expect((await call(secondAgent.token, "GET", `/api/projects/${second.project}`)).status).toBe(200);
    const me = (await call(owner.token, "GET", "/api/auth/me")).body;
    expect(me.orgs.map((o: { id: string }) => o.id)).toEqual([second.id]);
    expect(me.suspendedOrgs).toEqual([{ id: org.id, name: org.project }]);
    expect((await call(owner.token, "GET", "/api/projects")).body.projects.map((p: { project: string }) => p.project)).toEqual([second.project]);
    // Somebody who is in no other organization gets their personal one, so they are not locked out of Studio.
    const theirs = (await call(member.token, "GET", "/api/auth/me")).body;
    expect(theirs.orgs.map((o: { id: string }) => o.id)).toEqual([`org_personal_${member.id}`]);

    // A person whose only organization is suspended can still make or join another; the suspended one is kept.
    const alone = await person("alone");
    await call(alone.token, "GET", "/api/auth/me");
    const own = `org_personal_${alone.id}`;
    await suspend({ organization: { id: own } });
    expect((await call(alone.token, "GET", "/api/auth/me")).body).toMatchObject({ orgs: [], suspendedOrgs: [{ id: own }], contact: CONTACT });
    expect((await call(alone.token, "POST", "/api/orgs", { name: "Next", slug: `next-${crypto.randomUUID().slice(0, 8)}` })).status).toBe(201);
    expect(await db.prepare("SELECT 1 AS n FROM studio_orgs WHERE id = ?").bind(own).first()).not.toBeNull();

    expect(await reporterOf(settings, org.project, async () => true)).toBe("suspended");
    expect(await reporterOf(settings, org.project, async () => false)).toBeNull();

    await undo({ organization: { id: org.id } });
    expect((await call(member.token, "GET", `/api/projects/${org.project}`)).status).toBe(200);
    expect((await call(agentToken.token, "GET", `/api/projects/${org.project}`)).status).toBe(200);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM projects WHERE org_id = ?").bind(org.id).first<{ n: number }>())!.n).toBe(before);
    expect(
      (await db.prepare("SELECT revoked_at FROM studio_mcp_tokens WHERE id = ?").bind(agentToken.id).first<{ revoked_at: string | null }>())!.revoked_at,
    ).toBeNull();
  });
});

describe("sandboxes", () => {
  const inside = <T>(project: string, sandboxId: string, run: (state: DurableObjectState, object: any) => Promise<T>) => {
    const ns = raw.SANDBOX_DO as unknown as DurableObjectNamespace;
    return runInDurableObject(ns.get(ns.idFromName(sandboxDurableObjectName(project, sandboxId))), (object, state) => run(state as never, object));
  };

  it("stop answering, keep what they hold and their end, and answer again after the undo", async () => {
    const owner = await person("owner");
    const org = await organization(owner);
    const sandboxId = await sandbox(org);
    const end = () => inside(org.project, sandboxId, (state) => state.storage.getAlarm());
    const ends = await end();
    const answer = await visit(org.project, sandboxId);
    expect(answer.code).not.toBe("SANDBOX_STOPPED");

    for (const target of [{ person: { id: owner.id } }, { organization: { id: org.id } }]) {
      expect((await suspend(target)).body.sandboxes).toEqual({ stopped: 1, failed: 0 });
      expect(await visit(org.project, sandboxId)).toEqual({ status: 403, code: "SANDBOX_STOPPED" });
      expect(await end()).toBe(ends);
      expect(await sandboxes(org.project).getWorker("px-sandboxes", sandboxId)).not.toBeNull();
      expect((await undo(target)).body.sandboxes).toEqual({ stopped: 0, failed: 0 });
      expect(await visit(org.project, sandboxId)).toEqual(answer);
    }
  });

  it("find out about an undo by themselves when they could not be told", async () => {
    const owner = await person("owner");
    const org = await organization(owner);
    const sandboxId = await sandbox(org);
    await suspend({ organization: { id: org.id } });
    await db.prepare("DELETE FROM studio_suspensions WHERE id = ?").bind(org.id).run();
    expect((await visit(org.project, sandboxId)).code).toBe("SANDBOX_STOPPED");
    await inside(org.project, sandboxId, async (_state, object) => void (object.lookedAt = 0));
    expect((await visit(org.project, sandboxId)).code).not.toBe("SANDBOX_STOPPED");
  });

  it("stop too when the last other member leaves a suspended person's organization", async () => {
    const [owner, bad] = [await person("owner"), await person("bad")];
    const org = await organization(owner);
    await join(org.id, owner, bad, "owner");
    const sandboxId = await sandbox(org);
    await suspend({ person: { id: bad.id } });
    expect((await visit(org.project, sandboxId)).code).not.toBe("SANDBOX_STOPPED");
    const left = await call(owner.token, "DELETE", `/api/orgs/${org.id}/members/${owner.id}`);
    expect(left.status, left.text).toBe(200);
    expect((await visit(org.project, sandboxId)).code).toBe("SANDBOX_STOPPED");
  });

  it("are not uploaded when the suspension comes while they deploy, and nothing that was there is removed", async () => {
    const owner = await person("owner");
    const org = await organization(owner);
    const sandboxId = await sandbox(org);
    const destroySandbox = vi.fn();
    const upload = vi.fn(async () => undefined);
    const step = guardSandboxUpload(
      {
        env: settings,
        project: org.project,
        orgId: org.id,
        userId: owner.id,
        target: { dispatchNamespace: "px-sandboxes", sandboxId },
        platform: { destroySandbox },
      },
      upload as never,
    );
    const start = () => step({ stepName: "worker_bundle" } as never);
    await suspend({ person: { id: owner.id } });
    await expect(start()).rejects.toMatchObject({ code: "DEPLOY_SUSPENDED" });
    expect(upload).not.toHaveBeenCalled();
    expect(destroySandbox).not.toHaveBeenCalled();
    await undo({ person: { id: owner.id } });
    await start();
    expect(upload).toHaveBeenCalled();
  });

  it("are stopped before their first upload arrives, when the deploy had begun", async () => {
    const owner = await person("owner");
    const org = await organization(owner);
    const sandboxId = `sbx-${org.project}`;
    await db
      .prepare("INSERT INTO sandbox_deploys (deploy_id, project_id, sandbox_id, status, started_at) VALUES (?, ?, ?, 'running', ?)")
      .bind(`sbxdep_${org.project}`, org.project, sandboxId, new Date().toISOString())
      .run();
    expect((await suspend({ organization: { id: org.id } })).body.sandboxes).toEqual({ stopped: 1, failed: 0 });
    await sandbox(org);
    expect((await visit(org.project, sandboxId)).code).toBe("SANDBOX_STOPPED");
  });
});

describe("the operator routes", () => {
  it("write both actions to the operator log with the reason, and show them to operators only", async () => {
    const [someone] = [await person("someone")];
    await suspend({ person: { email: someone.email } }, "sent spam");
    const list = await call(operator.token, "GET", "/api/admin/suspensions");
    expect(list.body.suspended).toContainEqual(
      expect.objectContaining({ kind: "person", id: someone.id, name: someone.email, reason: "sent spam", suspendedBy: operator.id }),
    );
    await undo({ person: { email: someone.email } });
    const { log } = (await call(other.token, "GET", "/api/admin/suspensions")).body;
    const about = log.filter((line: { about: string }) => line.about === `person:${someone.id}`);
    expect(about.map((line: { action: string }) => line.action)).toEqual(["operator.undo_suspension", "operator.suspend"]);
    expect(about[1]).toMatchObject({ by: operator.id, reason: "sent spam" });
    expect(JSON.stringify(log)).not.toContain(someone.email);
    for (const [method, path] of [
      ["GET", "/api/admin/suspensions"],
      ["POST", "/api/admin/suspensions"],
      ["POST", "/api/admin/suspensions/undo"],
    ] as const) {
      const body = method === "GET" ? undefined : { person: { id: someone.id }, reason: "x" };
      expect(code(await call(someone.token, method, path, body))).toBe("FORBIDDEN_PLATFORM_OPERATOR");
      expect((await call(null, method, path, body)).status).toBe(401);
    }
  });

  it("never lock out an operator", async () => {
    for (const id of [operator.id, other.id]) {
      expect(code(await suspend({ person: { id } }))).toBe("OPERATOR_NOT_SUSPENDED");
    }
    expect(code(await suspend({ person: { email: other.email } }))).toBe("OPERATOR_NOT_SUSPENDED");
    // Somebody who became an operator after they were suspended can work, and undo it.
    const late = await person("late");
    await suspend({ person: { id: late.id } });
    const asOperator = { ...settings, PX_PLATFORM_OPERATORS: late.id };
    expect((await call(late.token, "POST", "/api/admin/suspensions/undo", { person: { id: late.id } }, asOperator)).status).toBe(200);
  });

  it("refuse what they cannot read or find", async () => {
    const had = await rows();
    for (const body of [null, {}, { person: { id: "x" } }, { person: { id: "" }, reason: "r" }, { person: { id: "a", email: "a@b.co" }, reason: "r" }]) {
      expect((await call(operator.token, "POST", "/api/admin/suspensions", body)).status).toBe(400);
    }
    expect((await suspend({ person: { id: "nobody" } })).status).toBe(404);
    expect((await suspend({ organization: { id: "nothing" } })).status).toBe(404);
    expect(await rows()).toBe(had);
  });
});
