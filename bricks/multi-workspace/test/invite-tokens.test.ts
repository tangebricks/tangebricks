import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSION_RESOLVER_VAR, applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration1 from "../migrations/0001_multi_workspace.sql?raw";
import migration2 from "../migrations/0002_invite_email_expiry.sql?raw";
import migration3 from "../migrations/0003_two_factor_rule.sql?raw";
import appTables from "../../../fixtures/adopt-existing-tables/app-tables.sql?raw";
import mwViews from "../../../fixtures/adopt-existing-tables/mw-views.sql?raw";
import { createWorkspaceRoutes, type WorkspaceEnv } from "../src/index.ts";

// Story 14.46: the invite list gives a token to people at or above the invite's role; everyone who may read the list gets an
// `id` that revokes it.
const db = env.DB as D1Like;

/** `x-grants: all` stands in for a custom role that was given every permission. */
const app = new Hono<WorkspaceEnv>();
app.use("*", async (c, next) => {
  const uid = c.req.header("x-test-user");
  if (uid) c.set("user", { uid, email: `${uid}@test.io` });
  if (c.req.header("x-grants") === "all") c.set(PERMISSION_RESOLVER_VAR as never, (() => true) as never);
  await next();
});
app.route("/", createWorkspaceRoutes());

async function send(method: string, path: string, user: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(
    `http://localhost${path}`,
    { method, headers: { "x-test-user": user, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) },
    { DB: db },
  );
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as any };
}
const run = (sql: string) => db.prepare(sql).run();
const invite = async (by: string, body: Record<string, unknown>): Promise<string> => {
  const made = await send("POST", "/workspaces/ws_1/invites", by, body);
  expect(made.status).toBe(201);
  return made.json.token;
};
const list = (user: string, headers?: Record<string, string>) => send("GET", "/workspaces/ws_1/invites", user, undefined, headers);
const revoke = (named: string, user: string, headers?: Record<string, string>) => send("DELETE", `/workspaces/ws_1/invites/${named}`, user, undefined, headers);
const accept = (token: string, user: string) => send("POST", `/workspaces/invites/${token}/accept`, user);

async function dropAll() {
  const { results } = await db
    .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND (name LIKE 'mw!_%' ESCAPE '!' OR name LIKE 'team%') ORDER BY type DESC")
    .all<{ name: string; type: string }>();
  for (const { name, type } of results) await run(`DROP ${type} ${name}`);
}

const TABLES: Record<string, string[]> = {
  "the brick's own tables": [migration1, migration2, migration3],
  "an app's own tables behind views": [appTables, mwViews],
};

for (const [where, sql] of Object.entries(TABLES)) {
  describe(`who gets an invite's token, on ${where}`, () => {
    beforeEach(async () => {
      expect.hasAssertions();
      await dropAll();
      for (const part of sql) await applyMigration(db, part);
      await run("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_1', 'One', 'owner')");
      for (const [user, role] of [
        ["owner", "owner"],
        ["ada", "admin"],
        ["mel", "member"],
      ])
        await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws_1', ?, ?)").bind(user, role).run();
    });

    it("an admin sees that an owner invite is open, without its token, whatever permissions they were given", async () => {
      const token = await invite("owner", { role: "owner", expiresInSeconds: 3600 });
      const emailed = await invite("owner", { role: "owner", email: "partner@test.io" });
      for (const headers of [undefined, { "x-grants": "all" }]) {
        const seen = await list("ada", headers);
        expect(seen.status).toBe(200);
        expect(seen.text).not.toContain(token);
        expect(seen.text).not.toContain(emailed);
        expect(seen.json.invites).toHaveLength(2);
        const entry = seen.json.invites.find((row: any) => row.email === null);
        expect(entry).toMatchObject({ token: null, role: "owner", createdBy: "owner", expired: false, revoked: false });
        expect(entry.expiresAt).toMatch(/^\d{4}-/);
        // The id names the entry only: it joins nobody.
        expect(entry.id).toMatch(/^invite_[0-9a-f]{32}$/);
        expect((await accept(entry.id, "guest")).status).toBe(404);
      }
    });

    it("an owner gets the token of an owner invite, and it works; an admin gets those of admin and member invites", async () => {
      const [asOwner, asAdmin, asMember] = [await invite("owner", { role: "owner" }), await invite("owner", { role: "admin" }), await invite("ada", {})];
      const tokens = (res: { json: any }) => Object.fromEntries(res.json.invites.map((row: any) => [row.role, row.token]));
      expect(tokens(await list("owner"))).toEqual({ owner: asOwner, admin: asAdmin, member: asMember });
      expect(tokens(await list("ada"))).toEqual({ owner: null, admin: asAdmin, member: asMember });
      expect((await accept(tokens(await list("owner")).owner, "guest")).json).toEqual({ workspaceId: "ws_1", role: "owner" });
    });

    it("an admin revokes an owner invite by its id, and the answer holds no token", async () => {
      const token = await invite("owner", { role: "owner" });
      const kept = await invite("owner", { role: "admin" });
      const { id } = (await list("ada")).json.invites.find((row: any) => row.role === "owner");
      expect((await revoke(id, "mel")).status).toBe(403);
      const revoked = await revoke(id, "ada");
      expect([revoked.status, revoked.json]).toEqual([200, { revoked: true, id }]);
      expect((await accept(token, "guest")).status).toBe(404);
      expect((await revoke(id, "ada")).status).toBe(404);
      expect((await list("owner")).json.invites.map((row: any) => row.token)).toEqual([kept]);
    });

    it("the person an invite is addressed to gets its token from their own list, also when they are an admin", async () => {
      const token = await invite("owner", { role: "owner", email: "ada@test.io" });
      expect((await send("GET", "/workspaces/invites/mine", "ada")).json.invites).toMatchObject([{ token, role: "owner" }]);
      expect((await list("ada")).json.invites).toMatchObject([{ token: null, email: "ada@test.io" }]);
    });

    it("lists the newest first, and those of one moment by id", async () => {
      for (const role of ["owner", "admin", "member"]) await invite("owner", { role });
      const column = sql.includes(mwViews) ? "team_invites SET created" : "mw_invites SET created_at";
      await run(`UPDATE ${column} = '2026-01-01 00:00:00'`);
      const newest = await invite("owner", { role: "member" });
      const [first, ...rest] = (await list("owner")).json.invites;
      expect(first.token).toBe(newest);
      const ids = rest.map((row: any) => row.id);
      expect(ids).toEqual([...ids].sort());
    });

    it("an app that revokes by token goes on as before", async () => {
      const token = await invite("owner", { role: "member" });
      const revoked = await revoke(token, "ada");
      expect([revoked.status, revoked.json]).toEqual([200, { revoked: true, token }]);
      expect((await accept(token, "guest")).status).toBe(404);
    });

    it("an owner who became an admin sees their own owner invite as revoked and without its token", async () => {
      const token = await invite("owner", { role: "owner" });
      await run("UPDATE mw_members SET role = 'admin' WHERE workspace_id = 'ws_1' AND user_id = 'owner'");
      expect((await list("owner")).json.invites).toMatchObject([{ token: null, role: "owner", revoked: true }]);
      expect((await accept(token, "guest")).status).toBe(403);
      expect((await revoke(token, "owner")).status).toBe(200);
    });

    it("an id names one workspace's invites only, and a used invite no longer", async () => {
      const token = await invite("owner", { role: "owner" });
      const { id } = (await list("ada")).json.invites[0];
      await run("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_2', 'Two', 'zed')");
      await run("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws_2', 'zed', 'owner')");
      expect((await send("DELETE", `/workspaces/ws_2/invites/${id}`, "zed")).status).toBe(404);
      expect((await accept(token, "guest")).status).toBe(200);
      expect((await revoke(id, "ada")).status).toBe(404);
    });

    it("two invites that are alike share an id, and each revoke takes one", async () => {
      await invite("owner", { role: "owner" });
      await invite("owner", { role: "owner" });
      // A view has the times under the app's own name; both forms give the same moment.
      await run(sql.includes(mwViews) ? "UPDATE team_invites SET created = '2026-01-01 00:00:00'" : "UPDATE mw_invites SET created_at = '2026-01-01 00:00:00'");
      const [first, second] = (await list("ada")).json.invites;
      expect(first.id).toBe(second.id);
      expect((await revoke(first.id, "ada")).status).toBe(200);
      expect((await list("ada")).json.invites).toHaveLength(1);
      expect((await revoke(first.id, "ada")).status).toBe(200);
      expect((await list("ada")).json.invites).toEqual([]);
    });
  });
}

it("no log line of the invite routes holds a token, also when the database fails", async () => {
  await dropAll();
  for (const part of [migration1, migration2, migration3]) await applyMigration(db, part);
  await run("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_1', 'One', 'owner')");
  await run("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws_1', 'owner', 'owner'), ('ws_1', 'ada', 'admin')");
  const token = await invite("owner", { role: "owner" });
  await run("ALTER TABLE mw_invites RENAME TO mw_invites_away");
  const lines: string[] = [];
  const log = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => void lines.push(parts.map(String).join(" ")));
  try {
    for (const res of [await list("ada"), await accept(token, "guest"), await revoke(token, "ada")]) {
      expect(res.status).toBe(500);
      expect(res.text).not.toContain(token);
    }
  } finally {
    log.mockRestore();
    await run("DROP TABLE mw_invites_away");
  }
  expect(lines).toHaveLength(3);
  expect(lines.join("\n")).not.toContain(token);
});
