import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration1 from "../migrations/0001_multi_workspace.sql?raw";
import migration2 from "../migrations/0002_invite_email_expiry.sql?raw";
import migration3 from "../migrations/0003_two_factor_rule.sql?raw";
import appTables from "../../../fixtures/adopt-existing-tables/app-tables.sql?raw";
import mwViews from "../../../fixtures/adopt-existing-tables/mw-views.sql?raw";
import { accountDeletionGuard, createWorkspaceRoutes, type WorkspaceEnv } from "../src/index.ts";

// Story 14.22: an open invite belongs to the membership of the person who made it.
const db = env.DB as D1Like;

const app = new Hono<WorkspaceEnv>();
app.use("*", async (c, next) => {
  const uid = c.req.header("x-test-user");
  if (uid) c.set("user", { uid, email: `${uid}@test.io` });
  await next();
});
app.route("/", createWorkspaceRoutes());

async function send(method: string, path: string, user: string, body?: unknown, DB: D1Like = db) {
  const res = await app.request(
    `http://localhost${path}`,
    { method, headers: { "x-test-user": user }, ...(body ? { body: JSON.stringify(body) } : {}) },
    { DB },
  );
  return { status: res.status, json: (await res.json()) as any };
}
const invite = async (by: string, body: Record<string, unknown> = {}, ws = "ws_1"): Promise<string> => {
  const made = await send("POST", `/workspaces/${ws}/invites`, by, body);
  expect(made.status).toBe(201);
  return made.json.token;
};
const accept = (token: string, user: string, DB?: D1Like) => send("POST", `/workspaces/invites/${token}/accept`, user, undefined, DB);
const usedOf = async (token: string) => (await db.prepare("SELECT used FROM mw_invites WHERE token = ?").bind(token).first<{ used: number }>())?.used;
const isMember = async (user: string) => (await db.prepare("SELECT 1 AS yes FROM mw_members WHERE user_id = ?").bind(user).first()) !== null;
const run = (sql: string) => db.prepare(sql).run();

const ENDED = [403, "INVITE_REVOKED"];
const answer = (res: { status: number; json: any }) => [res.status, res.json.error?.code];

async function dropAll() {
  const { results } = await db
    .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND (name LIKE 'mw!_%' ESCAPE '!' OR name LIKE 'team%') ORDER BY type DESC")
    .all<{ name: string; type: string }>();
  for (const { name, type } of results) await run(`DROP ${type} ${name}`);
}

describe("an invite belongs to its maker's membership", () => {
  beforeEach(async () => {
    expect.hasAssertions();
    await dropAll();
    for (const sql of [migration1, migration2, migration3]) await applyMigration(db, sql);
    await run("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_1', 'One', 'owner')");
    await run(
      "INSERT INTO mw_members (workspace_id, user_id, role, joined_at) VALUES ('ws_1', 'owner', 'owner', '2026-01-01 00:00:00'), ('ws_1', 'ada', 'admin', '2026-01-02 00:00:00')",
    );
  });

  /** Makes ada's invites an hour old, so that what follows is a later moment. */
  const anHourLater = () => run("UPDATE mw_invites SET created_at = datetime('now', '-1 hour')");

  const endings: Record<string, () => Promise<unknown>> = {
    "removed by the owner": () => send("DELETE", "/workspaces/ws_1/members/ada", "owner"),
    "left on their own": () => send("DELETE", "/workspaces/ws_1/members/ada", "ada"),
    "account deleted": () => db.batch(accountDeletionGuard.statements(db, "ada") as never),
    "row deleted by the app's own code": () => run("DELETE FROM mw_members WHERE user_id = 'ada'"),
  };
  for (const [how, end] of Object.entries(endings)) {
    it(`${how}: the invite ends, and stays ended when its maker joins again`, async () => {
      const token = await invite("ada");
      const emailed = await invite("ada", { email: "guest@test.io", role: "admin" });
      await anHourLater();
      await end();
      expect(await isMember("ada")).toBe(false);
      expect(answer(await accept(token, "guest"))).toEqual(ENDED);

      const back = await invite("owner", { role: "admin" });
      expect((await accept(back, "ada")).status).toBe(200);
      for (const old of [token, emailed]) {
        expect(answer(await accept(old, "guest"))).toEqual(ENDED);
        expect(await usedOf(old)).toBe(0);
      }
      expect(await isMember("guest")).toBe(false);
      // What the lists say, and a new invite of the same person.
      expect((await send("GET", "/workspaces/invites/mine", "guest")).json.invites).toEqual([]);
      const listed = (await send("GET", "/workspaces/ws_1/invites", "owner")).json.invites;
      expect(listed.map((row: any) => row.revoked)).toEqual([true, true]);
      const fresh = await invite("ada", { email: "guest@test.io" });
      expect((await send("GET", "/workspaces/invites/mine", "guest")).json.invites).toMatchObject([{ token: fresh }]);
      expect((await accept(fresh, "guest")).status).toBe(200);
    });
  }

  it("goes on while the membership lasts: another role and back, an invite from before this check", async () => {
    const token = await invite("ada", { role: "admin" });
    await run("UPDATE mw_invites SET created_at = '2026-01-02 00:00:00'");
    await send("PATCH", "/workspaces/ws_1/members/ada", "owner", { role: "member" });
    expect(answer(await accept(token, "guest"))).toEqual(ENDED);
    await send("PATCH", "/workspaces/ws_1/members/ada", "owner", { role: "admin" });
    expect((await send("GET", "/workspaces/ws_1/invites", "owner")).json.invites).toMatchObject([{ token, revoked: false }]);
    expect((await accept(token, "guest")).status).toBe(200);
  });

  it("follows its maker's role as the README says: an admin made a member keeps their open member invites", async () => {
    const [asMember, asAdmin] = [await invite("ada"), await invite("ada", { role: "admin" })];
    await send("PATCH", "/workspaces/ws_1/members/ada", "owner", { role: "member" });
    const listed = (await send("GET", "/workspaces/ws_1/invites", "owner")).json.invites;
    expect(Object.fromEntries(listed.map((row: any) => [row.token, row.revoked]))).toEqual({ [asMember]: false, [asAdmin]: true });
    expect(answer(await accept(asAdmin, "guest"))).toEqual(ENDED);
    // Joins as a member, never higher; and an owner can end such an invite.
    expect(await accept(asMember, "guest")).toMatchObject({ status: 200, json: { role: "member" } });
    const another = await invite("owner");
    expect((await send("DELETE", `/workspaces/ws_1/invites/${another}`, "owner")).status).toBe(200);
    expect((await accept(another, "other")).status).toBe(404);
  });

  it("works at once in a workspace made a moment ago", async () => {
    for (let i = 0; i < 5; i++) {
      const ws = (await send("POST", "/workspaces", "eve", { name: "New" })).json.workspace.id;
      expect((await accept(await invite("eve", {}, ws), "guest")).status).toBe(200);
    }
  });

  it("the maker's membership is part of the claim: one that ends at that moment gives no member", async () => {
    const token = await invite("ada");
    const ending = new Proxy(db as any, {
      get: (target, key) => {
        if (key !== "batch") return typeof target[key] === "function" ? target[key].bind(target) : target[key];
        return async (statements: unknown[]) => (await run("DELETE FROM mw_members WHERE user_id = 'ada'"), target.batch(statements));
      },
    });
    expect(answer(await accept(token, "guest", ending))).toEqual(ENDED);
    expect([await usedOf(token), await isMember("guest")]).toEqual([0, false]);
  });
});

describe("an invite belongs to its maker's membership: an app's own tables behind views", () => {
  const HOUR = 3_600_000;
  const moment = (form: string, ms: number): string | number =>
    form === "iso" ? new Date(ms).toISOString() : form === "seconds" ? Math.floor(ms / 1000) : form === "milliseconds" ? ms : "someday";

  /** The adopted app, with the times of its members and invites in one form each. */
  async function adopt(joinedForm: string, createdForm: string, view = mwViews) {
    await dropAll();
    const numeric = (sql: string) => sql.replace(/\b(added|created) TEXT[^,\n]*/g, "$1");
    await applyMigration(db, numeric(appTables));
    await applyMigration(db, view);
    const now = Date.now();
    await db.prepare("INSERT INTO teams (id, title, owner_user, created) VALUES ('t1', 'Team', 'lead', '2026-01-01')").run();
    const join = (user: string, access: string, ms: number) =>
      db.prepare("INSERT INTO team_users (team_id, user_ref, access, added) VALUES ('t1', ?, ?, ?)").bind(user, access, moment(joinedForm, ms)).run();
    await join("lead", "lead", now - 9 * HOUR);
    await join("ada", "manager", now - 5 * HOUR);
    await db
      .prepare(
        "INSERT INTO team_invites (id, team_id, invite_code, access, inviter, created) VALUES ('i1', 't1', 'one', 'staff', 'ada', ?), ('i2', 't1', 'two', 'staff', 'ada', ?)",
      )
      .bind(moment(createdForm, now - 3 * HOUR), moment(createdForm, now - 3 * HOUR))
      .run();
    expect((await accept("one", "guest")).status).toBe(200);
    await run("DELETE FROM team_users WHERE user_ref IN ('ada', 'guest')");
    await join("ada", "manager", now - HOUR);
    return answer(await accept("two", "guest"));
  }

  const forms = ["iso", "seconds", "milliseconds"];
  for (const joined of forms)
    for (const created of forms)
      it(`joined_at in ${joined}, created_at in ${created}`, async () => {
        expect(await adopt(joined, created)).toEqual(ENDED);
      });

  it("goes on as before where a time cannot be read or the view has none", async () => {
    expect(await adopt("text", "iso")).toEqual([200, undefined]);
    expect(await adopt("iso", "text")).toEqual([200, undefined]);
    // Only the view leaves it out; the app's table has one of its own.
    const undated = mwViews
      .replace("    created AS created_at,\n    sent_to", "    sent_to")
      .replace(/COALESCE\(NEW\.created_at, (datetime\('now'\))\)\);\nEND;(?=\n\nCREATE TRIGGER IF NOT EXISTS mw_invites_update)/, "$1);\nEND;");
    expect(await adopt("iso", "iso", undated)).toEqual([200, undefined]);
    await expect(run("SELECT created_at FROM mw_invites")).rejects.toThrow(/no such column/);
  });

  it("the invite lists answer where the members' view has no joined_at", async () => {
    await adopt("iso", "iso");
    await run("UPDATE team_invites SET sent_to = 'guest@test.io', accepted_at = NULL");
    await run("DROP VIEW mw_members");
    await applyMigration(
      db,
      "CREATE VIEW mw_members AS SELECT team_id AS workspace_id, user_ref AS user_id, CASE access WHEN 'lead' THEN 'owner' WHEN 'manager' THEN 'admin' ELSE 'member' END AS role FROM team_users;",
    );
    const listed = await send("GET", "/workspaces/t1/invites", "lead");
    expect([listed.status, listed.json.invites.map((row: any) => row.revoked)]).toEqual([200, [false, false]]);
    const mine = await send("GET", "/workspaces/invites/mine", "guest");
    expect([mine.status, mine.json.invites.length]).toEqual([200, 2]);
  });
});
