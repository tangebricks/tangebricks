import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import key1 from "../migrations/0001_public_api_keys.sql?raw";
import key2 from "../migrations/0002_key_role_and_creator.sql?raw";
import key3 from "../migrations/0003_key_idempotency.sql?raw";
import key4 from "../migrations/0004_key_membership.sql?raw";
import workspaces1 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import workspaces3 from "../../multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import { ApiKeyService, apiKeyRuleImpact } from "../src/index.ts";

// Story 14.32: a key gives no more than its creator has now. The rule and the membership, at the service; the assembled app's
// routes and /mcp are in packages/assembler/test/api-key-creator.attack.test.ts.

const db = env.DB as D1Like;
const service = new ApiKeyService(db);
const WS = "ws_creator";
const ADAM = { userId: "adam", role: "admin" };
const run = (sql: string, ...params: unknown[]) =>
  db
    .prepare(sql)
    .bind(...params)
    .run();
const join = (user: string, role: string, at: string) =>
  run("INSERT INTO mw_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)", WS, user, role, at);
const leave = (user: string) => run("DELETE FROM mw_members WHERE user_id = ?", user);
const setRule = (rule: string) => run("UPDATE mw_workspaces SET two_factor_rule = ?", rule);
const enrol = (user: string) => run('INSERT INTO "two_factor" ("userId", "enabledAt") VALUES (?, ?)', user, "2026-01-01");
const reasons = async () => Object.fromEntries((await service.listKeys(WS)).map((k) => [k.name, k.stopped_reason]));

async function mint(name: string, creator = ADAM, more: Partial<Parameters<ApiKeyService["createKey"]>[1]> = {}) {
  const made = await service.createKey(WS, { name, creator, ...more });
  if (!made.ok || made.replayed) throw new Error(`not created: ${JSON.stringify(made)}`);
  return made.rawKey;
}
/** A key as versions before migration 0004 stored it. */
async function older(name: string, createdAt: string) {
  const key = await mint(name);
  await run("UPDATE key_api_keys SET member_since = NULL, created_at = ? WHERE name = ?", createdAt, name);
  return key;
}
async function dropAll() {
  await run("DROP VIEW IF EXISTS mw_members").catch(() => undefined); // it is a table, unless a test made it a view
  for (const table of ["key_api_keys", "mw_members", "host_members", "mw_invites", "mw_workspaces", "two_factor"]) await run(`DROP TABLE IF EXISTS "${table}"`);
}

beforeEach(async () => {
  expect.hasAssertions();
  await dropAll();
  for (const sql of [key1, key2, key3, key4, workspaces1, workspaces3]) await applyMigration(db, sql);
  await run('CREATE TABLE "two_factor" ("userId" text PRIMARY KEY, "enabledAt" date)');
  await run("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'Acme', 'alice')", WS);
  await join("alice", "owner", "2026-01-01 00:00:00.000");
  await join("adam", "admin", "2026-06-01 12:00:00.500");
});

describe("a key ends with its creator's membership", () => {
  it("does not work in a later membership, and the list says why", async () => {
    const key = await mint("ci");
    expect((await service.validateKey(key))?.name).toBe("ci");
    await leave("adam");
    expect(await reasons()).toEqual({ ci: "membership_ended" });
    await join("adam", "owner", "2026-06-01 12:00:00.501");
    expect(await service.checkKey(key)).toEqual({ ok: false, reason: "invalid" });
    expect(await service.validateKey(key)).toBeNull();
    expect(await reasons()).toEqual({ ci: "membership_ended" });
  });

  it("keys from before the migration: those made in the current membership go on, earlier ones have ended", async () => {
    const now = await older("now", "2026-06-01T12:00:03.000Z");
    const clock = await older("clock a little behind", "2026-06-01T12:00:00.100Z");
    const earlier = await older("earlier", "2026-05-31T09:00:00.000Z");
    expect(await reasons()).toEqual({ now: null, "clock a little behind": null, earlier: "membership_ended" });
    expect([await service.validateKey(now), await service.validateKey(clock)].map((k) => k?.name)).toEqual(["now", "clock a little behind"]);
    expect(await service.validateKey(earlier)).toBeNull();
    await leave("adam");
    await join("adam", "admin", "2026-07-01 00:00:00.000");
    expect(await service.validateKey(now)).toBeNull();
  });

  it("a membership that ends while the key is being made: the key has ended too", async () => {
    // The first statement after the creator's membership was read is where it ends and begins again.
    let armed = true;
    const racing = new Proxy(db, {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown;
        if (name !== "prepare") return typeof value === "function" ? value.bind(target) : value;
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!armed || !/^INSERT INTO "?key_api_keys/i.test(sql)) return statement;
          armed = false;
          return {
            bind: (...params: unknown[]) => ({
              run: async () => {
                await leave("adam");
                await join("adam", "admin", "2026-08-01 00:00:00.000");
                return statement.bind(...params).run();
              },
            }),
          };
        };
      },
    });
    const made = await new ApiKeyService(racing).createKey(WS, { name: "raced", creator: ADAM });
    expect(armed).toBe(false);
    expect(made.ok).toBe(true);
    expect(await service.validateKey((made as { rawKey: string }).rawKey)).toBeNull();
  });

  it("someone who is not a member makes no key", async () => {
    expect(await service.createKey(WS, { name: "k", creator: { userId: "stranger", role: "owner" } })).toMatchObject({
      ok: false,
      code: 403,
      errorCode: "FORBIDDEN",
    });
  });

  it("a retried create after rejoining is not answered with the ended key", async () => {
    await mint("ci", ADAM, { idempotencyKey: "one" });
    expect(await service.createKey(WS, { name: "ci", creator: ADAM, idempotencyKey: "one" })).toMatchObject({ ok: true, replayed: true });
    await leave("adam");
    await join("adam", "admin", "2026-08-01 00:00:00.000");
    expect(await service.createKey(WS, { name: "ci", creator: ADAM, idempotencyKey: "one" })).toMatchObject({
      ok: false,
      code: 409,
      errorCode: "IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY",
    });
  });

  it("an app whose own member view has no joined_at keeps its keys as before", async () => {
    const before = await older("before", "2026-05-31T09:00:00.000Z");
    await run("ALTER TABLE mw_members RENAME TO host_members");
    await run("CREATE VIEW mw_members AS SELECT workspace_id, user_id, role, NULL AS joined_at FROM host_members");
    const after = await mint("after");
    for (const key of [before, after]) expect(await service.validateKey(key)).not.toBeNull();
    await run("DELETE FROM host_members WHERE user_id = 'adam'");
    for (const key of [before, after]) expect(await service.validateKey(key)).toBeNull();
  });

  /** Puts the members behind a view that gives this for `joined_at`, as an app with its own tables does. */
  async function behindView(joinedAt: string) {
    await run("ALTER TABLE mw_members RENAME TO host_members");
    await run(`CREATE VIEW mw_members AS SELECT workspace_id, user_id, role${joinedAt} FROM host_members`);
  }
  const rejoinHost = (at: string) => run("UPDATE host_members SET joined_at = ? WHERE user_id = 'adam'", at);

  it("a view without the column: keys go on, are listed and can be made", async () => {
    const before = await older("before", "2026-05-31T09:00:00.000Z");
    await behindView("");
    const after = await mint("after");
    for (const key of [before, after]) expect(await service.validateKey(key)).not.toBeNull();
    expect(await reasons()).toEqual({ before: null, after: null });
    await run("ALTER TABLE mw_workspaces DROP COLUMN two_factor_rule");
    expect(await service.validateKey(after)).not.toBeNull();
  });

  it.each([
    ["seconds", "CAST(strftime('%s', joined_at) AS INTEGER) + 0"],
    ["milliseconds", "CAST(round((julianday(joined_at) - 2440587.5) * 86400000.0) AS INTEGER)"],
    ["real milliseconds", "round((julianday(joined_at) - 2440587.5) * 86400000.0)"],
    ["a Julian day", "julianday(joined_at)"],
    ["ISO text", "strftime('%Y-%m-%dT%H:%M:%fZ', joined_at)"],
  ])("a view that gives %s: new and older keys work, and end with the membership", async (_format, expression) => {
    const current = await older("current", "2026-06-01T12:00:03.000Z");
    const earlier = await older("earlier", "2026-05-31T09:00:00.000Z");
    await behindView(`, ${expression} AS joined_at`);
    const made = await mint("made");
    expect(await reasons()).toEqual({ made: null, current: null, earlier: "membership_ended" });
    await rejoinHost("2099-07-01 00:00:00.000");
    for (const key of [current, earlier, made]) expect(await service.validateKey(key)).toBeNull();
  });

  it("someone whose role was lowered during the request makes no key", async () => {
    await run("UPDATE mw_members SET role = 'member' WHERE user_id = 'adam'");
    expect(await service.createKey(WS, { name: "k", creator: ADAM })).toMatchObject({ ok: false, code: 403, errorCode: "FORBIDDEN" });
  });

  it("an app without workspace tables still makes, repeats and lists keys", async () => {
    await run("DROP TABLE mw_members");
    await run("DROP TABLE mw_workspaces");
    await mint("own guard", ADAM, { idempotencyKey: "one" });
    expect(await service.createKey(WS, { name: "own guard", creator: ADAM, idempotencyKey: "one" })).toMatchObject({ ok: true, replayed: true });
    expect(await reasons()).toEqual({ "own guard": null });
  });
});

describe("the workspace's two-factor rule", () => {
  it("covers the same members as for people, and lifts once the creator has it on", async () => {
    const [adams, alices] = [await mint("adam's"), await mint("alice's", { userId: "alice", role: "owner" })];
    await enrol("alice");
    for (const rule of ["admins", "everyone"]) {
      await setRule(rule);
      expect(await service.checkKey(adams), rule).toEqual({ ok: false, reason: "creator_two_factor" });
      expect(await service.authenticate(adams), rule).toBeNull();
      expect(await service.validateKey(alices), rule).not.toBeNull();
      expect(await reasons(), rule).toEqual({ "adam's": "creator_two_factor", "alice's": null });
    }
    await run("UPDATE mw_members SET role = 'member' WHERE user_id = 'adam'");
    expect((await service.checkKey(adams)).ok).toBe(false);
    await setRule("admins");
    expect((await service.checkKey(adams)).ok).toBe(true);
    await setRule("everyone");
    await enrol("adam");
    expect((await service.checkKey(adams)).ok).toBe(true);
  });

  it("nobody who does not meet it makes a key", async () => {
    await setRule("admins");
    expect(await service.createKey(WS, { name: "k", creator: ADAM })).toMatchObject({ ok: false, code: 403, errorCode: "TWO_FACTOR_SETUP_REQUIRED" });
    await enrol("adam");
    expect((await service.createKey(WS, { name: "k", creator: ADAM })).ok).toBe(true);
  });

  it("names the keys another rule would stop, and only those that work now", async () => {
    await mint("adam's");
    await mint("revoked");
    await mint("expired", ADAM, { expiresDays: 1 });
    await mint("alice's", { userId: "alice", role: "owner" });
    await run("UPDATE key_api_keys SET revoked = 1 WHERE name = 'revoked'");
    await run("UPDATE key_api_keys SET expires_at = '2026-01-01T00:00:00.000Z' WHERE name = 'expired'");
    await enrol("alice");
    const stopped = async (rule: "off" | "admins" | "everyone") => (await apiKeyRuleImpact.stoppedBy(db, WS, rule)).map((k) => `${k.name} by ${k.createdBy}`);
    expect(await stopped("admins")).toEqual(["adam's by adam"]);
    expect(await stopped("off")).toEqual([]);
    expect(await apiKeyRuleImpact.stoppedBy(db, "ws_other", "everyone")).toEqual([]);
    await setRule("admins");
    expect(await stopped("everyone")).toEqual([]);
  });

  it("without core-auth's table a covered creator does not meet it; another database error is thrown", async () => {
    const key = await mint("k");
    await setRule("everyone");
    await run('DROP TABLE "two_factor"');
    expect(await service.checkKey(key)).toEqual({ ok: false, reason: "creator_two_factor" });
    await run('CREATE TABLE "two_factor" ("userId" text)');
    await expect(service.checkKey(key)).rejects.toThrow();
  });

  it("asks one query, two under a rule, and works before multi-workspace has the rule", async () => {
    let queries = 0;
    const counting = new Proxy(db, {
      get(target, name) {
        if (name === "prepare") queries += 1;
        const value = Reflect.get(target, name) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const key = await mint("k");
    const ask = async () => {
      queries = 0;
      await new ApiKeyService(counting).checkKey(key);
      return queries;
    };
    expect(await ask()).toBe(1);
    await setRule("admins");
    expect(await ask()).toBe(2);
    await run("ALTER TABLE mw_workspaces DROP COLUMN two_factor_rule").catch(() => run("DROP TABLE mw_workspaces"));
    await applyMigration(db, workspaces1);
    await run("INSERT OR IGNORE INTO mw_workspaces (id, name, owner_id) VALUES (?, 'Acme', 'alice')", WS);
    expect((await service.checkKey(key)).ok).toBe(true);
  });
});
