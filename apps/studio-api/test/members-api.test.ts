// Story 11.15 (R13): the Members API. Any member lists the org's members with names and roles; only owners and admins
// see emails. An owner or admin removes a member (human-only, audited); the removed member's session loses the org and
// the MCP tokens they hold or issued in it are revoked. Removing or demoting the last owner is refused, on DELETE, PATCH
// and POST alike, and only an owner may change or remove an owner.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { removeMember, writeMemberRole } from "../src/auth.ts";
import { MEMBER_REMOVED_CLOSE_CODE } from "../src/blueprint-do.ts";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
};

/** Every response text this file sees, so the last test can check that no secret ever left the server. */
const seenResponses: string[] = [];
const secrets: string[] = [];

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
  seenResponses.push(text);
  return { status: res.status, text, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

interface Person {
  token: string;
  userId: string;
  email: string;
  name: string;
}

let counter = 0;

async function signUp(label: string): Promise<Person> {
  counter += 1;
  return signUpAs(`${label}-${counter}-${crypto.randomUUID().slice(0, 6)}@example.com`, label);
}

async function signUpAs(email: string, label: string): Promise<Person> {
  counter += 1;
  const name = `${label} ${counter}`;
  const res = await call("/api/auth/signup", { body: { email, password: "MemberPassword123!", displayName: name } });
  expect(res.status).toBe(201);
  secrets.push(res.body.token as string);
  return { token: res.body.token as string, userId: (res.body.user as { id: string }).id, email, name };
}

async function orgOf(owner: Person, project: string): Promise<string> {
  const org = await call("/api/orgs", { token: owner.token, body: { name: "Members Org", slug: `members-${counter}-${crypto.randomUUID().slice(0, 6)}` } });
  expect(org.status).toBe(201);
  const orgId = org.body.id as string;
  expect((await call(`/api/orgs/${orgId}/projects`, { token: owner.token, body: { project } })).status).toBe(201);
  return orgId;
}

/** Story 11.16: a person joins by accepting an invite (an existing member's role changes in place, 201). */
async function add(owner: Person, orgId: string, person: Person, role: string): Promise<void> {
  const res = await call(`/api/orgs/${orgId}/members`, { token: owner.token, body: { email: person.email, role } });
  if (res.status === 201) return;
  expect(res.status, res.text).toBe(202);
  const accepted = await call(`/api/me/invites/${res.body.invite.id as string}/accept`, { token: person.token, body: { expectedRole: res.body.invite.role } });
  expect(accepted.status, accepted.text).toBe(200);
}

async function issue(issuer: Person, orgId: string, projectId: string, forUserId?: string): Promise<{ token: string; id: string }> {
  const res = await call(`/api/orgs/${orgId}/mcp-tokens`, {
    token: issuer.token,
    body: { projectId, scopes: ["read", "edit"], clientName: "claude-code", ...(forUserId ? { userId: forUserId } : {}) },
  });
  expect(res.status, res.text).toBe(201);
  secrets.push(res.body.token as string);
  return { token: res.body.token as string, id: res.body.id as string };
}

async function revokedAt(tokenId: string): Promise<string | null> {
  const row = await studioDb.prepare("SELECT revoked_at FROM studio_mcp_tokens WHERE id = ?").bind(tokenId).first<{ revoked_at: string | null }>();
  return row?.revoked_at ?? null;
}

async function role(orgId: string, userId: string): Promise<string | null> {
  const row = await studioDb.prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ?").bind(orgId, userId).first<{ role: string }>();
  return row?.role ?? null;
}

async function owners(orgId: string): Promise<number> {
  const row = await studioDb.prepare("SELECT COUNT(*) AS n FROM studio_org_members WHERE org_id = ? AND role = 'owner'").bind(orgId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function auditEntries(owner: Person, orgId: string, action: string): Promise<Array<Record<string, any>>> {
  const res = await call(`/api/orgs/${orgId}/audit-log?action=${encodeURIComponent(action)}`, { token: owner.token });
  expect(res.status).toBe(200);
  return res.body.entries as Array<Record<string, any>>;
}

interface World {
  orgA: string;
  orgB: string;
  ownerA: Person;
  ownerB: Person;
  admin: Person;
  builder: Person;
  viewer: Person;
  pA: string;
  pB: string;
}

async function world(): Promise<World> {
  const suffix = crypto.randomUUID().slice(0, 6);
  const ownerA = await signUp("owner-a");
  const ownerB = await signUp("owner-b");
  const admin = await signUp("admin");
  const builder = await signUp("builder");
  const viewer = await signUp("viewer");
  const pA = `members-pa-${suffix}`;
  const pB = `members-pb-${suffix}`;
  const orgA = await orgOf(ownerA, pA);
  const orgB = await orgOf(ownerB, pB);
  await add(ownerA, orgA, admin, "admin");
  await add(ownerA, orgA, builder, "builder");
  await add(ownerA, orgA, viewer, "viewer");
  return { orgA, orgB, ownerA, ownerB, admin, builder, viewer, pA, pB };
}

const remove = (caller: Person | { token: string }, orgId: string, userId: string) =>
  call(`/api/orgs/${orgId}/members/${userId}`, { method: "DELETE", token: caller.token });
const setRole = (caller: Person | { token: string }, orgId: string, userId: string, newRole: string) =>
  call(`/api/orgs/${orgId}/members/${userId}`, { method: "PATCH", token: caller.token, body: { role: newRole } });

/** Opens a project socket as `caller` and records its close. */
async function openSocket(caller: { token: string }, project: string) {
  const res = await studioApp.fetch(
    new Request(`https://example.test/api/projects/${project}/ws`, { headers: { Upgrade: "websocket", authorization: `Bearer ${caller.token}` } }),
    TEST_ENV,
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) throw new Error("Expected a WebSocket on the 101 response");
  const messages: Array<Record<string, unknown>> = [];
  let closedState: { code: number; reason: string } | null = null;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (event: CloseEvent) => {
      closedState = { code: event.code, reason: event.reason };
      resolve(closedState);
    });
  });
  ws.addEventListener("message", (event: MessageEvent) => {
    messages.push(JSON.parse(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer)) as Record<string, unknown>);
  });
  ws.accept();
  const nextMessageOfType = async (type: string, timeoutMs = 2000): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const index = messages.findIndex((m) => m.type === type);
      if (index !== -1) return messages.splice(index, 1)[0]!;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`No ${type} frame within ${timeoutMs}ms`);
  };
  return { ws, closed, isClosed: () => closedState !== null, nextMessageOfType };
}

describe("Story 11.15: Members API", () => {
  it("lists the org's members with names and roles, none of another org's, and emails only for owners and admins", async () => {
    const w = await world();

    for (const caller of [w.ownerA, w.admin]) {
      const res = await call(`/api/orgs/${w.orgA}/members`, { token: caller.token });
      expect(res.status, res.text).toBe(200);
      const members = res.body.members as Array<Record<string, any>>;
      expect(members.map((m) => m.userId).sort()).toEqual([w.ownerA, w.admin, w.builder, w.viewer].map((p) => p.userId).sort());
      expect(members.some((m) => m.userId === w.ownerB.userId)).toBe(false);
      const builder = members.find((m) => m.userId === w.builder.userId)!;
      expect(builder).toEqual({ userId: w.builder.userId, name: w.builder.name, email: w.builder.email, role: "builder", joinedAt: expect.any(String) });
      expect(members.find((m) => m.userId === w.ownerA.userId)).toMatchObject({ name: w.ownerA.name, email: w.ownerA.email, role: "owner" });
    }

    for (const caller of [w.builder, w.viewer]) {
      const res = await call(`/api/orgs/${w.orgA}/members`, { token: caller.token });
      expect(res.status).toBe(200);
      const members = res.body.members as Array<Record<string, any>>;
      expect(members).toHaveLength(4);
      for (const m of members) expect(Object.keys(m).sort()).toEqual(["joinedAt", "name", "role", "userId"]);
      expect(members.find((m) => m.userId === w.admin.userId)).toMatchObject({ name: w.admin.name, role: "admin" });
      // No email of anyone, anywhere in the answer.
      for (const p of [w.ownerA, w.admin, w.builder, w.viewer]) expect(res.text.includes(p.email)).toBe(false);
    }

    // Org B's list holds only B's owner.
    const listB = await call(`/api/orgs/${w.orgB}/members`, { token: w.ownerB.token });
    expect((listB.body.members as Array<{ userId: string }>).map((m) => m.userId)).toEqual([w.ownerB.userId]);
  });

  it("refuses the list to another org's owner and to an agent token, and audits both", async () => {
    const w = await world();
    const agent = await issue(w.ownerA, w.orgA, w.pA);

    const cross = await call(`/api/orgs/${w.orgA}/members`, { token: w.ownerB.token });
    expect(cross.status).toBe(403);
    expect(cross.body.error.code).toBe("FORBIDDEN_ORG");
    const byToken = await call(`/api/orgs/${w.orgA}/members`, { token: agent.token });
    expect(byToken.status).toBe(403);
    expect(byToken.body.error.code).toBe("FORBIDDEN_TOKEN_CALLER");
    // A malformed org id is refused without writing an audit row for it.
    const badOrg = "o".repeat(300);
    expect((await call(`/api/orgs/${badOrg}/members`, { token: w.ownerA.token })).status).toBe(403);
    const badOrgRows = await studioDb
      .prepare("SELECT COUNT(*) AS n FROM studio_audit_logs WHERE org_id = ? OR (action = 'org.member.list' AND actor_id = ?)")
      .bind(badOrg, w.ownerA.userId)
      .first<{ n: number }>();
    expect(Number(badOrgRows?.n)).toBe(0);

    const refusals = (await auditEntries(w.ownerA, w.orgA, "org.member.list")).filter((e) => e.status === "forbidden");
    expect(refusals.map((e) => (e.details as { code: string }).code).sort()).toEqual(["FORBIDDEN_ORG", "FORBIDDEN_TOKEN_CALLER"]);
    expect(refusals.find((e) => (e.details as { code: string }).code === "FORBIDDEN_ORG")).toMatchObject({ actorId: w.ownerB.userId });
  });

  it("removes a builder: their session loses the org, their tokens are revoked, and the removal is audited", async () => {
    const w = await world();
    // A token acting for the builder (issued by the owner), and one of the owner's own that must stay.
    const buildersToken = await issue(w.ownerA, w.orgA, w.pA, w.builder.userId);
    const ownersToken = await issue(w.ownerA, w.orgA, w.pA);
    expect((await call(`/api/projects/${w.pA}`, { token: w.builder.token })).status).toBe(200);
    expect((await call(`/api/projects/${w.pA}`, { token: buildersToken.token })).status).toBe(200);

    const res = await remove(w.ownerA, w.orgA, w.builder.userId);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toEqual({ ok: true, userId: w.builder.userId, role: "builder", revokedTokenIds: [buildersToken.id], closedSocketCount: 0 });
    expect(await role(w.orgA, w.builder.userId)).toBeNull();

    // The session still signs the person in, but org A is gone from it.
    const orgs = await call("/api/orgs", { token: w.builder.token });
    expect(orgs.status).toBe(200);
    expect((orgs.body.orgs as Array<{ id: string }>).some((o) => o.id === w.orgA)).toBe(false);
    expect((await call(`/api/orgs/${w.orgA}`, { token: w.builder.token })).status).toBe(403);
    expect((await call(`/api/orgs/${w.orgA}/members`, { token: w.builder.token })).status).toBe(403);
    expect((await call(`/api/projects/${w.pA}`, { token: w.builder.token })).status).toBe(403);

    // Their token is revoked and stays revoked if they are added back; the owner's token is untouched.
    expect(await revokedAt(buildersToken.id)).not.toBeNull();
    const revokedCall = await call(`/api/projects/${w.pA}`, { token: buildersToken.token });
    expect(revokedCall.status).toBe(401);
    expect(revokedCall.body.error.code).toBe("REVOKED_MCP_TOKEN");
    expect(await revokedAt(ownersToken.id)).toBeNull();
    expect((await call(`/api/projects/${w.pA}`, { token: ownersToken.token })).status).toBe(200);
    await add(w.ownerA, w.orgA, w.builder, "builder");
    expect((await call(`/api/projects/${w.pA}`, { token: buildersToken.token })).status).toBe(401);

    const entries = (await auditEntries(w.ownerA, w.orgA, "org.member.remove")).filter((e) => e.status === "succeeded");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actorId: w.ownerA.userId,
      targetRef: w.builder.userId,
      details: { targetUserId: w.builder.userId, role: "builder", self: false, revokedTokenIds: [buildersToken.id] },
    });

    // Removed again after being re-added (their old token stays revoked, nothing new to revoke), then: not a member.
    const second = await remove(w.ownerA, w.orgA, w.builder.userId);
    expect(second.status, second.text).toBe(200);
    expect(second.body).toMatchObject({ ok: true, userId: w.builder.userId, role: "builder", revokedTokenIds: [] });
    const again = await remove(w.ownerA, w.orgA, w.builder.userId);
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe("MEMBER_NOT_FOUND");
  });

  it("removing an admin also revokes the tokens they issued for other members, but nobody else's", async () => {
    const w = await world();
    // Story 11.13 review: an admin can no longer issue a token that acts for an owner ("only an owner touches an owner").
    const forOwner = await call(`/api/orgs/${w.orgA}/mcp-tokens`, {
      token: w.admin.token,
      body: { projectId: w.pA, scopes: ["read", "edit"], userId: w.ownerA.userId },
    });
    expect(forOwner.status).toBe(403);
    expect(forOwner.body.error.code).toBe("FORBIDDEN_ROLE");
    // The admin holds the secret of a token acting for a builder; removing the admin must not leave it working.
    const issuedForBuilder = await issue(w.admin, w.orgA, w.pA, w.builder.userId);
    const adminsOwn = await issue(w.admin, w.orgA, w.pA);
    const ownerIssued = await issue(w.ownerA, w.orgA, w.pA, w.builder.userId);
    // The same admin in another org: that org's tokens are not touched.
    await add(w.ownerB, w.orgB, w.admin, "admin");
    const inOrgB = await issue(w.admin, w.orgB, w.pB);

    const res = await remove(w.ownerA, w.orgA, w.admin.userId);
    expect(res.status, res.text).toBe(200);
    expect(res.body.revokedTokenIds).toEqual([issuedForBuilder.id, adminsOwn.id].sort());
    for (const t of [issuedForBuilder, adminsOwn]) {
      expect((await call(`/api/projects/${w.pA}`, { token: t.token })).status).toBe(401);
    }
    expect(await revokedAt(ownerIssued.id)).toBeNull();
    expect(await revokedAt(inOrgB.id)).toBeNull();
    expect((await call(`/api/projects/${w.pB}`, { token: inOrgB.token })).status).toBe(200);
  });

  it("refuses removing or demoting the last owner with ORG_LAST_OWNER on DELETE, PATCH and POST, and audits it", async () => {
    const w = await world();

    const selfRemove = await remove(w.ownerA, w.orgA, w.ownerA.userId);
    expect(selfRemove.status).toBe(409);
    expect(selfRemove.body.error.code).toBe("ORG_LAST_OWNER");
    for (const newRole of ["admin", "builder", "viewer", "editor"]) {
      const res = await setRole(w.ownerA, w.orgA, w.ownerA.userId, newRole);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("ORG_LAST_OWNER");
    }
    // POST is an upsert: re-adding the last owner with a lower role is the same demotion.
    const upsert = await call(`/api/orgs/${w.orgA}/members`, { token: w.ownerA.token, body: { userId: w.ownerA.userId, role: "admin" } });
    expect(upsert.status).toBe(409);
    expect(upsert.body.error.code).toBe("ORG_LAST_OWNER");
    expect(await role(w.orgA, w.ownerA.userId)).toBe("owner");

    // Re-adding the owner as owner changes nothing and is fine.
    expect((await call(`/api/orgs/${w.orgA}/members`, { token: w.ownerA.token, body: { userId: w.ownerA.userId, role: "owner" } })).status).toBe(201);

    const refused = [
      ...(await auditEntries(w.ownerA, w.orgA, "org.member.remove")),
      ...(await auditEntries(w.ownerA, w.orgA, "org.member.update_role")),
      ...(await auditEntries(w.ownerA, w.orgA, "org.member.add")),
    ].filter((e) => e.status === "refused");
    expect(refused).toHaveLength(6);
    for (const e of refused) expect(e).toMatchObject({ targetRef: w.ownerA.userId, details: { code: "ORG_LAST_OWNER", currentRole: "owner" } });

    // With a second owner, the first may step down and then leave.
    await add(w.ownerA, w.orgA, w.admin, "owner");
    const stepDown = await setRole(w.ownerA, w.orgA, w.ownerA.userId, "admin");
    expect(stepDown.status, stepDown.text).toBe(200);
    expect(stepDown.body.member).toEqual({ orgId: w.orgA, userId: w.ownerA.userId, role: "admin" });
    const leave = await remove(w.ownerA, w.orgA, w.ownerA.userId);
    expect(leave.status, leave.text).toBe(200);
    expect(await owners(w.orgA)).toBe(1);
    const lastNow = await remove(w.admin, w.orgA, w.admin.userId);
    expect(lastNow.body.error.code).toBe("ORG_LAST_OWNER");
  });

  it("the guarded writes change no row against stale state: last owner, and a caller who lost their role", async () => {
    // Each case: the route's checks passed on a state that has since changed (applied here directly), then the guarded
    // statement runs. It must change nothing and explain why.
    {
      // Owners A and B each step down at once; A's demotion landed first. B's own demotion would leave no owner.
      const w = await world();
      await add(w.ownerA, w.orgA, w.admin, "owner");
      await studioDb.prepare("UPDATE studio_org_members SET role = 'admin' WHERE org_id = ? AND user_id = ?").bind(w.orgA, w.ownerA.userId).run();
      const res = await writeMemberRole(studioDb, {
        orgId: w.orgA,
        userId: w.admin.userId,
        expectedRole: "owner",
        newRole: "admin",
        callerUserId: w.admin.userId,
      });
      expect(res.changes).toBe(0);
      expect(res.refusal?.code).toBe("ORG_LAST_OWNER");
      const removal = await removeMember(studioDb, { orgId: w.orgA, userId: w.admin.userId, expectedRole: "owner", callerUserId: w.admin.userId });
      expect(removal).toMatchObject({ changes: 0, revokedTokenIds: [] });
      expect(removal.refusal?.code).toBe("ORG_LAST_OWNER");
      expect(await owners(w.orgA)).toBe(1);
    }
    {
      // Owners A and B remove each other at once; B was removed first, so B's removal of A must not run.
      const w = await world();
      await add(w.ownerA, w.orgA, w.admin, "owner");
      const aToken = await issue(w.ownerA, w.orgA, w.pA);
      await studioDb.prepare("DELETE FROM studio_org_members WHERE org_id = ? AND user_id = ?").bind(w.orgA, w.admin.userId).run();
      const removal = await removeMember(studioDb, { orgId: w.orgA, userId: w.ownerA.userId, expectedRole: "owner", callerUserId: w.admin.userId });
      expect(removal.changes).toBe(0);
      expect(removal.refusal?.code).toBe("FORBIDDEN_ROLE");
      expect(await role(w.orgA, w.ownerA.userId)).toBe("owner");
      // The refused removal revoked nothing in the same batch.
      expect(await revokedAt(aToken.id)).toBeNull();
    }
    {
      // An admin about to demote a builder was demoted to viewer meanwhile.
      const w = await world();
      await studioDb.prepare("UPDATE studio_org_members SET role = 'viewer' WHERE org_id = ? AND user_id = ?").bind(w.orgA, w.admin.userId).run();
      const res = await writeMemberRole(studioDb, {
        orgId: w.orgA,
        userId: w.builder.userId,
        expectedRole: "builder",
        newRole: "viewer",
        callerUserId: w.admin.userId,
      });
      expect(res.changes).toBe(0);
      expect(res.refusal?.code).toBe("FORBIDDEN_ROLE");
      expect(await role(w.orgA, w.builder.userId)).toBe("builder");
      // An admin cannot change an owner even at write time: the owner-only rule is in the statement too.
      await studioDb.prepare("UPDATE studio_org_members SET role = 'admin' WHERE org_id = ? AND user_id = ?").bind(w.orgA, w.admin.userId).run();
      await add(w.ownerA, w.orgA, w.viewer, "owner");
      const onOwner = await writeMemberRole(studioDb, {
        orgId: w.orgA,
        userId: w.viewer.userId,
        expectedRole: "owner",
        newRole: "builder",
        callerUserId: w.admin.userId,
      });
      expect(onOwner.changes).toBe(0);
      expect(onOwner.refusal?.code).toBe("FORBIDDEN_ROLE");
    }
    {
      // The member's role changed between the check and the write.
      const w = await world();
      await studioDb.prepare("UPDATE studio_org_members SET role = 'viewer' WHERE org_id = ? AND user_id = ?").bind(w.orgA, w.builder.userId).run();
      const res = await writeMemberRole(studioDb, {
        orgId: w.orgA,
        userId: w.builder.userId,
        expectedRole: "builder",
        newRole: "admin",
        callerUserId: w.ownerA.userId,
      });
      expect(res.changes).toBe(0);
      expect(res.refusal?.code).toBe("MEMBER_CHANGED");
      // And the guard lets the right write through.
      const ok = await writeMemberRole(studioDb, {
        orgId: w.orgA,
        userId: w.builder.userId,
        expectedRole: "viewer",
        newRole: "admin",
        callerUserId: w.ownerA.userId,
      });
      expect(ok).toEqual({ changes: 1, refusal: null });
    }
  });

  it("an admin may demote or remove another admin, never an owner", async () => {
    const w = await world();
    const second = await signUp("admin-two");
    await add(w.ownerA, w.orgA, second, "admin");
    expect((await setRole(w.admin, w.orgA, second.userId, "builder")).status).toBe(200);
    await add(w.ownerA, w.orgA, second, "admin");
    expect((await remove(w.admin, w.orgA, second.userId)).status).toBe(200);
    expect((await setRole(w.admin, w.orgA, w.ownerA.userId, "admin")).status).toBe(403);
    expect((await remove(w.admin, w.orgA, w.ownerA.userId)).status).toBe(403);
  });

  it("closes a removed member's open project socket and leaves other members' sockets open", async () => {
    const w = await world();
    const builderSocket = await openSocket(w.builder, w.pA);
    const viewerSocket = await openSocket(w.viewer, w.pA);
    // A socket opened by a token acting for the builder closes too.
    const buildersToken = await issue(w.ownerA, w.orgA, w.pA, w.builder.userId);
    const tokenSocket = await openSocket({ token: buildersToken.token }, w.pA);

    const res = await remove(w.ownerA, w.orgA, w.builder.userId);
    expect(res.status, res.text).toBe(200);
    expect(res.body.closedSocketCount).toBe(2);
    expect(await builderSocket.closed).toEqual({ code: MEMBER_REMOVED_CLOSE_CODE, reason: "membership removed" });
    expect(await tokenSocket.closed).toEqual({ code: MEMBER_REMOVED_CLOSE_CODE, reason: "membership removed" });

    // The viewer's socket is still open and still answers.
    expect(viewerSocket.isClosed()).toBe(false);
    viewerSocket.ws.send(JSON.stringify({ type: "ping" }));
    expect(await viewerSocket.nextMessageOfType("pong")).toMatchObject({ type: "pong" });
    expect(viewerSocket.isClosed()).toBe(false);
    viewerSocket.ws.close(1000, "test complete");

    // Reconnecting is refused.
    const again = await call(`/api/projects/${w.pA}/ws`, { token: w.builder.token });
    expect(again.status).toBe(403);
    const entry = (await auditEntries(w.ownerA, w.orgA, "org.member.remove")).find((e) => e.status === "succeeded");
    expect(entry?.details).toMatchObject({ closedSocketCount: 2 });
  });

  it("only an owner changes or removes an owner; nobody grants a role above their own; admins manage the rest", async () => {
    const w = await world();

    for (const attempt of [
      remove(w.admin, w.orgA, w.ownerA.userId),
      setRole(w.admin, w.orgA, w.ownerA.userId, "viewer"),
      setRole(w.admin, w.orgA, w.builder.userId, "owner"),
    ]) {
      const res = await attempt;
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN_ROLE");
    }
    const upsertDemote = await call(`/api/orgs/${w.orgA}/members`, { token: w.admin.token, body: { email: w.ownerA.email, role: "builder" } });
    expect(upsertDemote.status).toBe(403);
    expect(upsertDemote.body.error.code).toBe("FORBIDDEN_ROLE");
    expect(await role(w.orgA, w.ownerA.userId)).toBe("owner");

    // An admin changes a builder's role and removes a viewer; an admin may also leave.
    const changed = await setRole(w.admin, w.orgA, w.builder.userId, "viewer");
    expect(changed.status).toBe(200);
    expect((await remove(w.admin, w.orgA, w.viewer.userId)).status).toBe(200);
    const leave = await remove(w.admin, w.orgA, w.admin.userId);
    expect(leave.status).toBe(200);
    expect((await call(`/api/orgs/${w.orgA}/members`, { token: w.admin.token })).status).toBe(403);
    const self = (await auditEntries(w.ownerA, w.orgA, "org.member.remove")).find((e) => e.targetRef === w.admin.userId && e.status === "succeeded");
    expect(self?.details).toMatchObject({ self: true, role: "admin" });

    const forbidden = (await auditEntries(w.ownerA, w.orgA, "org.member.remove")).filter((e) => e.status === "forbidden");
    expect(forbidden).toHaveLength(1);
    expect(forbidden[0]).toMatchObject({
      actorId: w.admin.userId,
      targetRef: w.ownerA.userId,
      details: { code: "FORBIDDEN_ROLE", currentRole: "owner", callerRole: "admin" },
    });
  });

  it("refuses builders, viewers, other orgs and agent tokens, audits each refusal, and changes nothing", async () => {
    const w = await world();
    const agent = await issue(w.ownerA, w.orgA, w.pA);

    for (const caller of [w.builder, w.viewer]) {
      const del = await remove(caller, w.orgA, w.admin.userId);
      expect(del.status).toBe(403);
      expect(del.body.error.code).toBe("FORBIDDEN_ROLE");
      const patch = await setRole(caller, w.orgA, w.admin.userId, "viewer");
      expect(patch.status).toBe(403);
      expect(patch.body.error.code).toBe("FORBIDDEN_ROLE");
    }
    // A builder cannot even remove themselves: removal is an owner or admin action.
    expect((await remove(w.builder, w.orgA, w.builder.userId)).status).toBe(403);

    const cross = await remove(w.ownerB, w.orgA, w.builder.userId);
    expect(cross.status).toBe(403);
    expect(cross.body.error.code).toBe("FORBIDDEN_ORG");
    expect((await setRole(w.ownerB, w.orgA, w.builder.userId, "viewer")).status).toBe(403);

    // Org A's owner naming org B's owner on A's path: the same 404 as a missing member, and B is untouched.
    for (const res of [await remove(w.ownerA, w.orgA, w.ownerB.userId), await setRole(w.ownerA, w.orgA, w.ownerB.userId, "viewer")]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("MEMBER_NOT_FOUND");
    }
    expect(await role(w.orgB, w.ownerB.userId)).toBe("owner");

    for (const res of [
      await remove(agent, w.orgA, w.builder.userId),
      await setRole(agent, w.orgA, w.builder.userId, "viewer"),
      await call(`/api/orgs/${w.orgA}/members`, { token: agent.token, body: { email: w.ownerB.email, role: "viewer" } }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN_TOKEN_CALLER");
    }

    expect(await role(w.orgA, w.admin.userId)).toBe("admin");
    expect(await role(w.orgA, w.builder.userId)).toBe("builder");
    expect(await role(w.orgA, w.ownerB.userId)).toBeNull();

    const removeRefusals = (await auditEntries(w.ownerA, w.orgA, "org.member.remove")).filter((e) => e.status === "forbidden");
    expect(removeRefusals.map((e) => (e.details as { code: string }).code).sort()).toEqual([
      "FORBIDDEN_ORG",
      "FORBIDDEN_ROLE",
      "FORBIDDEN_ROLE",
      "FORBIDDEN_ROLE",
      "FORBIDDEN_TOKEN_CALLER",
    ]);
    const tokenRefusal = removeRefusals.find((e) => (e.details as { code: string }).code === "FORBIDDEN_TOKEN_CALLER")!;
    expect(tokenRefusal).toMatchObject({
      actorType: "agent",
      actorId: agent.id,
      details: { tokenId: agent.id, requestedOrgId: w.orgA, targetUserId: w.builder.userId },
    });
    const patchRefusals = (await auditEntries(w.ownerA, w.orgA, "org.member.update_role")).filter((e) => e.status === "forbidden");
    expect(patchRefusals.length).toBeGreaterThanOrEqual(4);
    expect(patchRefusals.some((e) => (e.details as { code?: string }).code === "FORBIDDEN_TOKEN_CALLER")).toBe(true);
    const addRefusals = (await auditEntries(w.ownerA, w.orgA, "org.member.add")).filter((e) => e.status === "forbidden");
    expect(addRefusals.some((e) => (e.details as { code?: string }).code === "FORBIDDEN_TOKEN_CALLER")).toBe(true);

    // A builder adding someone is refused and the row names the target by user id (never by email).
    expect((await call(`/api/orgs/${w.orgA}/members`, { token: w.builder.token, body: { userId: w.ownerB.userId, role: "viewer" } })).status).toBe(403);
    expect((await call(`/api/orgs/${w.orgA}/members`, { token: w.builder.token, body: { email: w.ownerB.email, role: "viewer" } })).status).toBe(403);
    const builderAdds = (await auditEntries(w.ownerA, w.orgA, "org.member.add")).filter((e) => e.status === "forbidden" && e.actorId === w.builder.userId);
    expect(builderAdds.map((e) => e.targetRef).sort()).toEqual([w.ownerB.userId, w.orgA].sort());
    expect(JSON.stringify(builderAdds).includes(w.ownerB.email)).toBe(false);
    for (const e of builderAdds) expect(e.details).toMatchObject({ code: "FORBIDDEN_ROLE", callerRole: "builder" });

    // Bodies that are not valid are refused 400 and audited as validation failures, without the body.
    const badAdd = await call(`/api/orgs/${w.orgA}/members`, { token: w.ownerA.token, body: { email: "not-an-email", role: "boss" } });
    expect(badAdd.status).toBe(400);
    expect(badAdd.body.error.code).toBe("INVALID_MEMBER");
    const badPatch = await call(`/api/orgs/${w.orgA}/members/${w.builder.userId}`, { method: "PATCH", token: w.ownerA.token, body: { role: "boss" } });
    expect(badPatch.status).toBe(400);
    expect(badPatch.body.error.code).toBe("INVALID_ROLE");
    const invalid = [...(await auditEntries(w.ownerA, w.orgA, "org.member.add")), ...(await auditEntries(w.ownerA, w.orgA, "org.member.update_role"))].filter(
      (e) => e.status === "validation_failed",
    );
    expect(invalid.map((e) => (e.details as { code: string }).code).sort()).toEqual(["INVALID_MEMBER", "INVALID_ROLE"]);
    expect(invalid.find((e) => (e.details as { code: string }).code === "INVALID_ROLE")).toMatchObject({ targetRef: w.builder.userId });
    expect(JSON.stringify(invalid).includes("not-an-email")).toBe(false);
  });

  it("answers a malformed member id with 404 for an allowed caller and keeps it out of the audit log", async () => {
    const w = await world();
    const agent = await issue(w.ownerA, w.orgA, w.pA);
    const badIds = ["x".repeat(300), "a%20b", "a.b", "%3Cscript%3E"];
    for (const bad of badIds) {
      const del = await call(`/api/orgs/${w.orgA}/members/${bad}`, { method: "DELETE", token: w.ownerA.token });
      expect(del.status).toBe(404);
      expect(del.body.error.code).toBe("MEMBER_NOT_FOUND");
      const patch = await call(`/api/orgs/${w.orgA}/members/${bad}`, { method: "PATCH", token: w.ownerA.token, body: { role: "viewer" } });
      expect(patch.status).toBe(404);
      expect((await call(`/api/orgs/${w.orgA}/members/${bad}`, { method: "DELETE", token: w.builder.token })).status).toBe(403);
      expect((await call(`/api/orgs/${w.orgA}/members/${bad}`, { method: "DELETE", token: agent.token })).status).toBe(403);
    }
    const refusals = (await auditEntries(w.ownerA, w.orgA, "org.member.remove")).filter((e) => e.status === "forbidden");
    expect(refusals).toHaveLength(badIds.length * 2);
    const auditText = JSON.stringify(refusals);
    for (const bad of badIds) expect(auditText.includes(decodeURIComponent(bad))).toBe(false);
    for (const e of refusals) expect((e.details as { targetUserId: unknown }).targetUserId).toBeNull();
  });

  it("never sent a session token, an MCP token or its hash in a members response", async () => {
    // This check reads what the earlier tests collected; it must not pass vacuously when run alone.
    expect(secrets.length).toBeGreaterThan(0);
    const memberAnswers = seenResponses.filter((text) => text.includes('"members"') || text.includes('"revokedTokenIds"') || text.includes('"member"'));
    expect(memberAnswers.length).toBeGreaterThan(5);
    for (const text of memberAnswers) {
      for (const secret of secrets) expect(text.includes(secret)).toBe(false);
      expect(/token_?hash|password/i.test(text)).toBe(false);
    }
  });
});

// Story 11.16: adding someone who is not a member is an invite they accept. The answer is the same whether or not the
// email has an account, nobody's name or personal org is touched before they accept, and the 11.15 guards still hold.
describe("Story 11.16: invites", () => {
  const invite = (caller: Person, orgId: string, email: string, inviteRole: string) =>
    call(`/api/orgs/${orgId}/members`, { token: caller.token, body: { email, role: inviteRole } });
  const myInvites = async (person: Person) => {
    const res = await call("/api/me/invites", { token: person.token });
    expect(res.status, res.text).toBe(200);
    return res.body.invites as Array<Record<string, any>>;
  };
  // An accept names the role the person saw; by default the invite's current role.
  const answer = async (person: Person, inviteId: string, verb: "accept" | "decline", expectedRole?: string) => {
    if (verb === "decline") return call(`/api/me/invites/${inviteId}/decline`, { method: "POST", token: person.token });
    const current = await studioDb.prepare("SELECT role FROM studio_org_invites WHERE id = ?").bind(inviteId).first<{ role: string }>();
    return call(`/api/me/invites/${inviteId}/accept`, { token: person.token, body: { expectedRole: expectedRole ?? current?.role ?? "viewer" } });
  };
  const personalOrg = async (userId: string) =>
    (await studioDb.prepare("SELECT id FROM studio_orgs WHERE id = ?").bind(`org_personal_${userId}`).first<{ id: string }>())?.id ?? null;
  const listOf = async (caller: Person, orgId: string) => (await call(`/api/orgs/${orgId}/members`, { token: caller.token })).body;

  it("answers the same for a registered and an unregistered email, adds nobody, and audits the email only", async () => {
    const w = await world();
    const known = await signUp("known");
    const hadPersonalOrg = await personalOrg(known.userId);
    const unknownEmail = `nobody-${crypto.randomUUID().slice(0, 8)}@example.com`;

    const a = await invite(w.admin, w.orgA, known.email, "builder");
    const b = await invite(w.admin, w.orgA, unknownEmail, "builder");
    expect([a.status, b.status]).toEqual([202, 202]);
    const shape = (body: Record<string, any>) => Object.keys(body.invite as object).sort();
    expect(shape(a.body)).toEqual(shape(b.body));
    expect(a.body.invite).toMatchObject({ email: known.email, role: "builder", status: "pending" });
    expect(a.text.includes(known.userId) || a.text.includes(known.name)).toBe(false);

    expect(await role(w.orgA, known.userId)).toBeNull();
    expect(await personalOrg(known.userId)).toBe(hadPersonalOrg);
    const list = await listOf(w.admin, w.orgA);
    expect(JSON.stringify(list.members).includes(known.name)).toBe(false);
    expect((list.invites as Array<{ email: string }>).map((i) => i.email).sort()).toEqual([known.email, unknownEmail].sort());

    const audited = (await auditEntries(w.ownerA, w.orgA, "org.member.invite")).filter(
      (e) => e.status === "succeeded" && [known.email, unknownEmail].includes(e.details.email as string),
    );
    expect(audited.map((e) => e.details.email).sort()).toEqual([known.email, unknownEmail].sort());
    expect(JSON.stringify(audited).includes(known.userId)).toBe(false);
  });

  it("the invited person sees the invite and accepts it: a member with that role, their unused personal org cleaned up", async () => {
    const w = await world();
    const joiner = await signUp("joiner");
    const stranger = await signUp("stranger");
    expect(await personalOrg(joiner.userId)).not.toBeNull();
    const sent = await invite(w.ownerA, w.orgA, joiner.email.toUpperCase(), "viewer");
    expect(sent.status).toBe(202);
    const inviteId = sent.body.invite.id as string;

    const mine = await myInvites(joiner);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id: inviteId, orgId: w.orgA, orgName: "Members Org", role: "viewer", invitedByName: w.ownerA.name });
    expect(await myInvites(stranger)).toEqual([]);
    expect((await answer(stranger, inviteId, "accept")).status).toBe(404);
    expect(await role(w.orgA, stranger.userId)).toBeNull();

    const accepted = await answer(joiner, inviteId, "accept");
    expect(accepted.status, accepted.text).toBe(200);
    expect(accepted.body.member).toMatchObject({ orgId: w.orgA, userId: joiner.userId, role: "viewer" });
    expect(await role(w.orgA, joiner.userId)).toBe("viewer");
    expect(await personalOrg(joiner.userId)).toBeNull();
    expect(await myInvites(joiner)).toEqual([]);
    expect((await listOf(w.ownerA, w.orgA)).invites).toEqual([]);
    const again = await answer(joiner, inviteId, "accept");
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("INVITE_CLOSED");
    const accepts = await auditEntries(w.ownerA, w.orgA, "org.member.invite_accept");
    expect(accepts.some((e) => e.details.inviteId === inviteId && e.details.userId === joiner.userId)).toBe(true);
  });

  it("declined, cancelled, expired and withdrawn invites add nobody", async () => {
    const w = await world();
    const decliner = await signUp("decliner");
    const cancelled = await signUp("cancelled");
    const late = await signUp("late");
    const orphan = await signUp("orphan");

    const d = (await invite(w.ownerA, w.orgA, decliner.email, "builder")).body.invite.id as string;
    expect((await answer(decliner, d, "decline")).status).toBe(200);
    expect((await answer(decliner, d, "accept")).body.error.code).toBe("INVITE_CLOSED");

    const c = (await invite(w.admin, w.orgA, cancelled.email, "builder")).body.invite.id as string;
    expect((await call(`/api/orgs/${w.orgA}/invites/${c}`, { method: "DELETE", token: w.builder.token })).status).toBe(403);
    expect((await call(`/api/orgs/${w.orgA}/invites/${c}`, { method: "DELETE", token: w.admin.token })).status).toBe(200);
    expect((await call(`/api/orgs/${w.orgA}/invites/${c}`, { method: "DELETE", token: w.admin.token })).status).toBe(200);
    expect(await myInvites(cancelled)).toEqual([]);
    expect((await answer(cancelled, c, "accept")).status).toBe(404);

    const e = (await invite(w.ownerA, w.orgA, late.email, "viewer")).body.invite.id as string;
    await studioDb.prepare("UPDATE studio_org_invites SET expires_at = ? WHERE id = ?").bind("2000-01-01T00:00:00.000Z", e).run();
    expect(await myInvites(late)).toEqual([]);
    expect((await answer(late, e, "accept")).body.error.code).toBe("INVITE_EXPIRED");

    // The admin who invited is demoted before the person accepts: the invite no longer holds.
    const o = (await invite(w.admin, w.orgA, orphan.email, "builder")).body.invite.id as string;
    expect((await setRole(w.ownerA, w.orgA, w.admin.userId, "viewer")).status).toBe(200);
    expect((await answer(orphan, o, "accept")).body.error.code).toBe("INVITE_WITHDRAWN");

    for (const person of [decliner, cancelled, late, orphan]) expect(await role(w.orgA, person.userId)).toBeNull();
  });

  it("only an owner invites an owner or cancels an owner's invite; re-inviting updates the one open invite", async () => {
    const w = await world();
    const next = await signUp("next");
    const asAdmin = await invite(w.admin, w.orgA, next.email, "owner");
    expect(asAdmin.status).toBe(403);
    expect(asAdmin.body.error.code).toBe("FORBIDDEN_ROLE");
    const refused = (await auditEntries(w.ownerA, w.orgA, "org.member.invite")).filter((e) => e.status === "forbidden");
    expect(refused.some((e) => e.details.email === next.email && e.details.callerRole === "admin")).toBe(true);

    const asOwner = await invite(w.ownerA, w.orgA, next.email, "owner");
    expect(asOwner.status).toBe(202);
    const id = asOwner.body.invite.id as string;
    // An admin can neither cancel it nor turn it into a lesser invite.
    expect((await call(`/api/orgs/${w.orgA}/invites/${id}`, { method: "DELETE", token: w.admin.token })).status).toBe(403);
    expect((await invite(w.admin, w.orgA, next.email, "viewer")).status).toBe(403);

    const again = await invite(w.ownerA, w.orgA, next.email, "admin");
    expect(again.body.invite.id).toBe(id);
    const open = (await listOf(w.ownerA, w.orgA)).invites as Array<{ id: string; role: string }>;
    expect(open).toEqual([expect.objectContaining({ id, role: "admin" })]);
    expect((await answer(next, id, "accept")).status).toBe(200);
    expect(await role(w.orgA, next.userId)).toBe("admin");
  });

  it("an existing member's email changes their role; a non-member's id is not found; builders see no invites; tokens are refused", async () => {
    const w = await world();
    const byEmail = await invite(w.ownerA, w.orgA, w.viewer.email, "builder");
    expect(byEmail.status).toBe(201);
    expect(await role(w.orgA, w.viewer.userId)).toBe("builder");

    const outsider = await signUp("outsider");
    const byId = await call(`/api/orgs/${w.orgA}/members`, { token: w.ownerA.token, body: { userId: outsider.userId, role: "viewer" } });
    expect(byId.status).toBe(404);
    expect(byId.body.error.code).toBe("MEMBER_NOT_FOUND");
    expect(await role(w.orgA, outsider.userId)).toBeNull();

    await invite(w.ownerA, w.orgA, outsider.email, "viewer");
    const asBuilder = await listOf(w.builder, w.orgA);
    expect(asBuilder.invites).toBeUndefined();

    const agent = await issue(w.ownerA, w.orgA, w.pA, w.builder.userId);
    expect((await call("/api/me/invites", { token: agent.token })).status).toBe(403);
    expect((await call(`/api/me/invites/inv_x/accept`, { method: "POST", token: agent.token })).status).toBe(403);
    expect((await call(`/api/me/invites/not-an-id/accept`, { method: "POST", token: outsider.token })).status).toBe(404);
  });

  // Review fix (MEDIUM): accepting elsewhere removes a personal org only when it is truly empty.
  it("a personal org someone else joined survives its owner accepting an invite elsewhere, and they keep access", async () => {
    const w = await world();
    const a = await signUp("a-personal");
    const b = await signUp("b-guest");
    const aOrg = `org_personal_${a.userId}`;
    const toA = await invite(a, aOrg, b.email, "builder");
    expect(toA.status, toA.text).toBe(202);
    expect((await answer(b, toA.body.invite.id as string, "accept")).status).toBe(200);

    const elsewhere = await invite(w.ownerA, w.orgA, a.email, "viewer");
    expect((await answer(a, elsewhere.body.invite.id as string, "accept")).status).toBe(200);
    expect(await personalOrg(a.userId)).toBe(aOrg);
    expect(await role(aOrg, a.userId)).toBe("owner");
    expect(await role(aOrg, b.userId)).toBe("builder");
    expect((await call(`/api/orgs/${aOrg}/members`, { token: b.token })).status).toBe(200);
  });

  it("anything held by a personal org keeps it: a pending invite, project, agent token, secret, Cloudflare token, connection or connected project", async () => {
    const w = await world();
    const now = new Date().toISOString();
    const blockers: Record<string, (orgId: string, person: Person) => Promise<void>> = {
      pendingInvite: async (orgId, person) => {
        expect((await invite(person, orgId, `pending-${crypto.randomUUID().slice(0, 6)}@example.com`, "viewer")).status).toBe(202);
      },
      project: async (orgId) => {
        await studioDb
          .prepare("INSERT INTO projects (project_id, org_id, semantic_hash) VALUES (?, ?, 'h')")
          .bind(`p-${crypto.randomUUID().slice(0, 8)}`, orgId)
          .run();
      },
      agentToken: async (orgId, person) => {
        await studioDb
          .prepare("INSERT INTO studio_mcp_tokens (id, org_id, user_id, client_name, token_hash, scopes, created_at) VALUES (?, ?, ?, 'x', ?, '[]', ?)")
          .bind(`mcp_${crypto.randomUUID()}`, orgId, person.userId, crypto.randomUUID(), now)
          .run();
      },
      vaultSecret: async (orgId, person) => {
        await studioDb
          .prepare(
            "INSERT INTO studio_secret_vault (id, org_id, project_id, ref, kind, label, app_or_brick, ciphertext_b64, iv_b64, key_hint, created_by, updated_at) VALUES (?, ?, 'gone', 'r', 'api_key', 'l', 'a', 'c', 'i', 'h', ?, ?)",
          )
          .bind(crypto.randomUUID(), orgId, person.userId, now)
          .run();
      },
      cloudflareToken: async (orgId, person) => {
        await studioDb
          .prepare(
            "INSERT INTO deploy_tokens (token_ref, org_id, account_id, account_name, token_last4, scopes, created_by, created_at) VALUES (?, ?, 'acc', 'n', 'abcd', '[]', ?, ?)",
          )
          .bind(crypto.randomUUID(), orgId, person.userId, now)
          .run();
      },
      connection: async (orgId, person) => {
        await studioDb
          .prepare(
            "INSERT INTO studio_connections_metadata (id, org_id, project_id, ref, app, auth_type, label, key_hint, created_by, updated_at) VALUES (?, ?, 'gone', 'r', 'app', 'api_key', 'l', 'h', ?, ?)",
          )
          .bind(crypto.randomUUID(), orgId, person.userId, now)
          .run();
      },
      connectedProject: async (orgId, person) => {
        await studioDb
          .prepare(
            "INSERT INTO connected_projects (id, org_id, name, base_url, status_key_ciphertext, status_key_iv, status_key_hint, token_ref, dataset, created_by, created_at) VALUES (?, ?, 'n', 'https://x.test', 'c', 'i', 'h', 't', 'd', ?, ?)",
          )
          .bind(crypto.randomUUID(), orgId, person.userId, now)
          .run();
      },
    };
    for (const [name, hold] of Object.entries(blockers)) {
      const person = await signUp(`held-${name}`);
      const own = `org_personal_${person.userId}`;
      await hold(own, person);
      const sent = await invite(w.ownerA, w.orgA, person.email, "viewer");
      expect((await answer(person, sent.body.invite.id as string, "accept")).status, name).toBe(200);
      expect(await personalOrg(person.userId), name).toBe(own);
      expect(await role(own, person.userId), name).toBe("owner");
    }
  });

  // Review fix (LOW): sign-up does not verify email ownership, so an owner or admin seat needs a verified email or an
  // account older than the invite.
  it("an owner or admin invite needs a verified email or an account older than the invite; the accept audit says which", async () => {
    const w = await world();
    const older = await signUp("older");
    const toOlder = await invite(w.ownerA, w.orgA, older.email, "admin");

    const laterEmail = `later-${crypto.randomUUID().slice(0, 6)}@example.com`;
    const toLater = await invite(w.ownerA, w.orgA, laterEmail, "admin");
    const viewerEmail = `later-viewer-${crypto.randomUUID().slice(0, 6)}@example.com`;
    const toViewer = await invite(w.ownerA, w.orgA, viewerEmail, "viewer");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = await signUpAs(laterEmail, "later");
    const laterViewer = await signUpAs(viewerEmail, "later-viewer");

    const refused = await answer(later, toLater.body.invite.id as string, "accept");
    expect(refused.status, refused.text).toBe(403);
    expect(refused.body.error.code).toBe("INVITE_NEEDS_VERIFIED_EMAIL");
    expect(await role(w.orgA, later.userId)).toBeNull();
    expect(await personalOrg(later.userId)).not.toBeNull();

    // A lesser role is fine without a verified email; an older account is fine for admin.
    expect((await answer(laterViewer, toViewer.body.invite.id as string, "accept")).status).toBe(200);
    expect((await answer(older, toOlder.body.invite.id as string, "accept")).status).toBe(200);
    expect(await role(w.orgA, older.userId)).toBe("admin");

    await studioDb.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(later.userId).run();
    expect((await answer(later, toLater.body.invite.id as string, "accept")).status).toBe(200);
    expect(await role(w.orgA, later.userId)).toBe("admin");

    const accepts = await auditEntries(w.ownerA, w.orgA, "org.member.invite_accept");
    const detailsFor = (userId: string) => accepts.find((e) => e.details.userId === userId)?.details;
    expect(detailsFor(older.userId)).toMatchObject({ emailVerified: false, accountCreatedAfterInvite: false });
    expect(detailsFor(laterViewer.userId)).toMatchObject({ emailVerified: false, accountCreatedAfterInvite: true });
    expect(detailsFor(later.userId)).toMatchObject({ emailVerified: true, accountCreatedAfterInvite: true });
  });

  it("creating an org removes an empty personal org in the same write, and keeps one that holds anything", async () => {
    const empty = await signUp("creator-empty");
    const holding = await signUp("creator-holding");
    expect((await invite(holding, `org_personal_${holding.userId}`, `kept-${crypto.randomUUID().slice(0, 6)}@example.com`, "viewer")).status).toBe(202);
    for (const person of [empty, holding]) {
      const made = await call("/api/orgs", { token: person.token, body: { name: "Made", slug: `made-${crypto.randomUUID().slice(0, 8)}` } });
      expect(made.status, made.text).toBe(201);
    }
    expect(await personalOrg(empty.userId)).toBeNull();
    expect(await personalOrg(holding.userId)).toBe(`org_personal_${holding.userId}`);
  });

  // Review fix (LOW): the account-age check compares against when the invite was first issued, so re-sending it or
  // raising its role does not make an account made in between "older than the invite".
  it("an account made after the first invite cannot take an owner or admin seat after a re-send or a raised role", async () => {
    const w = await world();
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    const raisedEmail = `raised-${crypto.randomUUID().slice(0, 6)}@example.com`;
    const resentEmail = `resent-${crypto.randomUUID().slice(0, 6)}@example.com`;
    const older = await signUp("older-first");
    await pause();
    const raised = await invite(w.ownerA, w.orgA, raisedEmail, "viewer");
    const resent = await invite(w.ownerA, w.orgA, resentEmail, "admin");
    const forOlder = await invite(w.ownerA, w.orgA, older.email, "viewer");
    await pause();
    const squatRaised = await signUpAs(raisedEmail, "squat-raised");
    const squatResent = await signUpAs(resentEmail, "squat-resent");
    await pause();
    // The admin re-sends: one raises the role, one is the same invite again; the older account's invite is raised too.
    expect((await invite(w.ownerA, w.orgA, raisedEmail, "admin")).body.invite.id).toBe(raised.body.invite.id);
    expect((await invite(w.ownerA, w.orgA, resentEmail, "admin")).body.invite.id).toBe(resent.body.invite.id);
    expect((await invite(w.ownerA, w.orgA, older.email, "owner")).body.invite.id).toBe(forOlder.body.invite.id);

    for (const [person, id] of [
      [squatRaised, raised.body.invite.id],
      [squatResent, resent.body.invite.id],
    ] as const) {
      const refused = await answer(person, id as string, "accept", "admin");
      expect(refused.status, refused.text).toBe(403);
      expect(refused.body.error.code).toBe("INVITE_NEEDS_VERIFIED_EMAIL");
      expect(await role(w.orgA, person.userId)).toBeNull();
    }
    expect((await answer(older, forOlder.body.invite.id as string, "accept", "owner")).status).toBe(200);
    expect(await role(w.orgA, older.userId)).toBe("owner");
  });

  // Review fix (LOW): an invite refreshed to another role while the person looks at it is not accepted blind.
  it("an accept for a role the invite no longer has answers INVITE_CHANGED and adds nobody", async () => {
    const w = await world();
    const person = await signUp("changing");
    const first = await invite(w.ownerA, w.orgA, person.email, "viewer");
    const id = first.body.invite.id as string;
    expect((await invite(w.ownerA, w.orgA, person.email, "builder")).body.invite.id).toBe(id);

    const stale = await answer(person, id, "accept", "viewer");
    expect(stale.status, stale.text).toBe(409);
    expect(stale.body.error.code).toBe("INVITE_CHANGED");
    expect(await role(w.orgA, person.userId)).toBeNull();
    expect((await myInvites(person))[0]).toMatchObject({ id, role: "builder" });

    const missing = await call(`/api/me/invites/${id}/accept`, { method: "POST", token: person.token });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe("INVALID_INVITE_ANSWER");

    expect((await answer(person, id, "accept", "builder")).status).toBe(200);
    expect(await role(w.orgA, person.userId)).toBe("builder");
  });
});
