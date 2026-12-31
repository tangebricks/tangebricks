import { env as workerEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { ensureStudioD1Schema, type StudioApiEnv } from "../src/blueprint-do.ts";
import { dailyCleanUp, runDailyCleanUp } from "../src/daily-clean-up.ts";
import { app as studioApp } from "../src/index.ts";
import entry from "../src/worker.ts";
import { sealDeployToken } from "../src/security/token-vault.ts";

// Story 16.10: the daily clean-up. What is over goes; what somebody still uses stays, however close to its end it is.

const env = workerEnv as unknown as StudioApiEnv;
const db: D1Like = env.STUDIO_DB;
const NOW = Date.parse("2026-12-31T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(NOW + ms).toISOString();

/** Puts rows in and gives the names (first column) that are left. */
async function put(table: string, rows: Array<Record<string, unknown>>) {
  for (const row of rows) {
    const names = Object.keys(row);
    await db
      .prepare(`INSERT INTO ${table} (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .bind(...Object.values(row))
      .run();
  }
}
const left = async (table: string, column: string) =>
  (await db.prepare(`SELECT "${column}" AS v FROM ${table} ORDER BY 1`).all<{ v: string }>()).results!.map((r) => r.v);

const TABLES = [
  "studio_sign_up_codes",
  "studio_sign_up_list",
  "studio_limit_uses",
  "px_rate_limits",
  '"session"',
  '"verification"',
  '"user"',
  "studio_oauth_states",
  "cloudflare_sign_ins",
  "environment_deploy_claims",
  "studio_push_sends",
  "studio_push_subscriptions",
  "studio_project_purges",
  "deploy_tokens",
  "studio_orgs",
  "studio_org_invites",
];

beforeEach(async () => {
  await ensureStudioD1Schema(db);
  for (const table of TABLES) await db.prepare(`DELETE FROM ${table}`).run();
});
afterEach(() => vi.restoreAllMocks());

describe("daily clean-up", () => {
  it("deletes sign-up codes and list entries at their end, not before", async () => {
    const code = (address_hash: string, expires_at: string) => ({ address_hash, code_hash: "x", expires_at });
    await put("studio_sign_up_codes", [code("over", at(-1)), code("valid", at(1))]);
    const entryOf = (email: string, state: string, expires_at: string) => ({ email, state, created_at: at(-DAY), expires_at });
    await put("studio_sign_up_list", [
      entryOf("a-over@example.com", "waiting", at(-1)),
      entryOf("b-over@example.com", "invited", at(-1)),
      entryOf("c-valid@example.com", "waiting", at(1)),
      entryOf("d-valid@example.com", "invited", at(1)),
    ]);
    const report = await dailyCleanUp(env, NOW);
    expect(await left("studio_sign_up_codes", "address_hash")).toEqual(["valid"]);
    expect(await left("studio_sign_up_list", "email")).toEqual(["c-valid@example.com", "d-valid@example.com"]);
    expect(report).toEqual({ deleted: { signUpCodes: 1, signUpList: 2 }, failed: [], unfinished: [] });
  });

  it("deletes the counts of old days and of things that are gone", async () => {
    await put("studio_orgs", [{ id: "org-here", slug: "here", name: "Here", created_at: at(-90 * DAY) }]);
    const use = (kind: string, ref: string, ms: number) => ({ kind, ref, person: "p", org: "org-here", at: at(ms) });
    await put("studio_limit_uses", [
      use("sandbox_deploy", "a-old", -2 * DAY - 1),
      use("sandbox_deploy", "b-of-yesterday", -DAY),
      use("invitation", "c-old", -3 * DAY),
      use("organization", "org-gone", -90 * DAY),
      use("organization", "org-here", -90 * DAY),
      use("project", "z-gone", -90 * DAY),
    ]);
    await dailyCleanUp(env, NOW);
    expect(await left("studio_limit_uses", "ref")).toEqual(["b-of-yesterday", "org-here"]);
  });

  it("deletes request counters only when the longest window is over", async () => {
    const window = (key: string, ms: number) => ({ key, window_start: Math.floor((NOW + ms) / 1000), count: 1 });
    await put("px_rate_limits", [window("a-over", -3 * DAY), window("b-counts-still", -DAY + HOUR)]);
    await dailyCleanUp(env, NOW);
    expect(await left("px_rate_limits", "key")).toEqual(["b-counts-still"]);
  });

  it("deletes sessions and verifications a day after their end, and none whose date it cannot read", async () => {
    const dates = { createdAt: at(-9 * DAY), updatedAt: at(-9 * DAY) };
    await put('"user"', [{ id: "u", name: "U", email: "u@example.com", ...dates }]);
    const session = (id: string, expiresAt: unknown) => ({ id, token: id, userId: "u", expiresAt, ...dates });
    await put('"session"', [session("a-over", at(-DAY - 1)), session("b-just-over", at(-HOUR)), session("c-valid", at(HOUR)), session("d-number", NOW + DAY)]);
    const verification = (id: string, expiresAt: unknown) => ({ id, identifier: id, value: "v", expiresAt, ...dates });
    await put('"verification"', [verification("a-over", at(-DAY - 1)), verification("b-valid", at(HOUR))]);
    await dailyCleanUp(env, NOW);
    expect(await left('"session"', "id")).toEqual(["b-just-over", "c-valid", "d-number"]);
    expect(await left('"verification"', "id")).toEqual(["b-valid"]);
  });

  it("knows the dates Better Auth writes: a person who is signed in stays so, and an ended session goes", async () => {
    const res = await studioApp.request(
      "https://studio.example.com/api/auth/sign-up/email",
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://studio.example.com" },
        body: JSON.stringify({ email: "stays@example.com", password: "correct-horse-battery", name: "Stays" }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const row = await db.prepare('SELECT "expiresAt" AS v, typeof("expiresAt") AS t FROM "session"').first<{ v: string; t: string }>();
    expect(row!.t).toBe("text");
    const end = Date.parse(row!.v);
    await dailyCleanUp(env, end - 1);
    expect(await left('"session"', "id")).toHaveLength(1);
    await dailyCleanUp(env, end + DAY + 1);
    expect(await left('"session"', "id")).toHaveLength(0);
  });

  it("deletes sign-ins at other services that nobody finished", async () => {
    const state = (name: string, expires_at: string) => ({
      state: name,
      org_id: "o",
      project_id: "p",
      app: "slack",
      ref: "r",
      label: "l",
      code_verifier: "v",
      code_challenge: "c",
      redirect_uri: "https://studio.example.com",
      created_by: "u",
      created_at: at(-9 * DAY),
      expires_at,
    });
    await put("studio_oauth_states", [state("a-over", at(-DAY - 1)), state("b-just-over", at(-HOUR)), state("c-valid", at(HOUR))]);
    await dailyCleanUp(env, NOW);
    expect(await left("studio_oauth_states", "state")).toEqual(["b-just-over", "c-valid"]);
  });

  it("keeps a deploy's claim while it runs, and for as long as the state of the app is not known", async () => {
    const claim = (project_id: string, lease_until: string | null, changed_since: string | null) => ({
      project_id,
      env_name: "preview",
      account_id: "a",
      org_id: "o",
      deploy_id: project_id,
      lease_until,
      changed_since,
    });
    await put("environment_deploy_claims", [
      claim("a-over", at(-DAY - 1), null),
      claim("b-just-over", at(-1), null),
      claim("c-runs", at(HOUR), null),
      claim("d-unknown", at(-30 * DAY), at(-31 * DAY)),
      claim("e-unknown", null, at(-31 * DAY)),
    ]);
    await dailyCleanUp(env, NOW);
    expect(await left("environment_deploy_claims", "project_id")).toEqual(["b-just-over", "c-runs", "d-unknown", "e-unknown"]);
  });

  it("deletes devices past the browser's end and old push marks", async () => {
    const device = (id: string, expires_at: string | null) => ({
      id,
      user_id: "u",
      org_id: "o",
      endpoint: id,
      endpoint_hash: id,
      p256dh: "x",
      auth: "x",
      vapid_key_id: "k",
      created_at: at(-DAY),
      last_seen_at: at(-DAY),
      expires_at,
    });
    await put("studio_push_subscriptions", [device("a-over", at(-1)), device("b-valid", at(1)), device("c-no-end", null)]);
    const mark = (project_id: string, ms: number) => ({ subscription_id: "s", project_id, sent_at: at(ms) });
    await put("studio_push_sends", [mark("a-old", -DAY - 1), mark("b-new", -1000)]);
    await dailyCleanUp(env, NOW);
    expect(await left("studio_push_subscriptions", "id")).toEqual(["b-valid", "c-no-end"]);
    expect(await left("studio_push_sends", "project_id")).toEqual(["b-new"]);
  });

  it("wipes a Cloudflare token whose connection was never finished, in every organization, and no other", async () => {
    const store = (orgId: string) =>
      sealDeployToken(
        db,
        { orgId, accountId: `acc-${orgId}`, accountName: "A", plaintextToken: `cf-token-of-${orgId}-0123456789`, scopes: [], createdBy: "u" },
        env,
      );
    const refs: string[] = [];
    for (const org of ["org-1", "org-2", "org-3", "org-4"]) refs.push((await store(org)).tokenRef);
    const pend = (ref: string, ms: number) => db.prepare("UPDATE deploy_tokens SET pending_at = ? WHERE token_ref = ?").bind(at(ms), ref).run();
    await pend(refs[0]!, -2 * HOUR);
    await pend(refs[1]!, -2 * HOUR);
    await pend(refs[2]!, -HOUR / 2); // somebody is connecting it now
    const report = await dailyCleanUp(env, NOW);
    expect(report.deleted.unfinishedConnections).toBe(2);
    const sealed = await db.prepare("SELECT org_id AS v FROM deploy_tokens WHERE ciphertext IS NOT NULL ORDER BY 1").all<{ v: string }>();
    expect(sealed.results!.map((r) => r.v)).toEqual(["org-3", "org-4"]);
  });

  it("ends Cloudflare sign-ins nobody finished, tells Cloudflare, and leaves one somebody is finishing", async () => {
    const told: string[] = [];
    const cloudflare = (async (_url: unknown, init?: RequestInit) => {
      told.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
      return new Response("{}");
    }) as unknown as typeof fetch;
    const signIns = { ...env, PX_CLOUDFLARE_OAUTH_CLIENT_ID: "id", PX_CLOUDFLARE_OAUTH_CLIENT_SECRET: "secret", __OAUTH_FETCHER: cloudflare } as StudioApiEnv;
    const begin = async (name: string, ms: number) => {
      const plaintextToken = JSON.stringify({ accessToken: `access-${name}`, refreshToken: `refresh-${name}` });
      const { tokenRef } = await sealDeployToken(
        db,
        { orgId: "org-1", accountId: `acc-${name}`, accountName: "A", plaintextToken, scopes: [], createdBy: "u" },
        env,
      );
      await db.prepare("UPDATE deploy_tokens SET pending_at = ?, auth_kind = 'oauth', oauth_client_id = 'id' WHERE token_ref = ?").bind(at(ms), tokenRef).run();
      return tokenRef;
    };
    for (let i = 0; i < 21; i++) await begin(`old${i}`, -2 * HOUR - i);
    const connected = await begin("connected", -9 * DAY);
    await db.prepare("UPDATE deploy_tokens SET pending_at = NULL WHERE token_ref = ?").bind(connected).run();
    const current = await begin("now", -HOUR / 2);
    const state = (state_hash: string, ms: number) => ({
      state_hash,
      org_id: "org-1",
      user_id: "u",
      session_id: "s",
      code_verifier: "v",
      redirect_uri: "x",
      client_id: "id",
      expires_at: at(ms),
    });
    await put("cloudflare_sign_ins", [state("over", -1), state("valid", 1)]);

    const first = await dailyCleanUp(signIns, NOW);
    expect(await left("cloudflare_sign_ins", "state_hash")).toEqual(["valid"]);
    expect(first).toEqual({ deleted: { cloudflareSignIns: 1, unfinishedConnections: 20 }, failed: [], unfinished: ["unfinishedConnections"] });
    const second = await dailyCleanUp(signIns, NOW);
    expect(second).toEqual({ deleted: { unfinishedConnections: 1 }, failed: [], unfinished: [] });
    expect(told.sort()).toEqual(Array.from({ length: 21 }, (_, i) => `refresh-old${i}`).sort());
    const sealed = await db.prepare("SELECT token_ref AS v FROM deploy_tokens WHERE ciphertext IS NOT NULL ORDER BY 1").all<{ v: string }>();
    expect(sealed.results!.map((r) => r.v)).toEqual([connected, current].sort());

    // Cloudflare does not confirm: Studio's copy is gone all the same, so the run says that it failed.
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    await begin("unheard", -2 * HOUR);
    const down = { ...signIns, __OAUTH_FETCHER: (async () => new Response("", { status: 503 })) as unknown as typeof fetch };
    expect(await dailyCleanUp(down, NOW)).toEqual({ deleted: { unfinishedConnections: 1 }, failed: ["unfinishedConnections"], unfinished: [] });
    expect(said).toHaveBeenCalledWith("daily clean-up: Cloudflare did not confirm the end of unfinished sign-ins:", 1);
  });

  it("finishes the delete of a project that failed before", async () => {
    await put("studio_project_purges", [{ project_id: "clean-up-gone", org_id: "o", requested_at: at(-DAY), attempts: 2 }]);
    const report = await dailyCleanUp(env, NOW);
    expect(report).toEqual({ deleted: { deletedProjects: 1 }, failed: [], unfinished: [] });
    expect(await left("studio_project_purges", "project_id")).toEqual([]);
  });

  it("counts as failed when a deleted project still cannot be wiped, and keeps it for the next day", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await put("studio_project_purges", [{ project_id: "clean-up-stuck", org_id: "o", requested_at: at(-DAY), attempts: 2 }]);
    const stuck = {
      ...env,
      BLUEPRINT_DO: {
        idFromName: () => {
          throw new Error("no object");
        },
      },
    } as unknown as StudioApiEnv;
    await expect(runDailyCleanUp(stuck)).rejects.toThrow("The daily clean-up failed for: deletedProjects");
    expect(await left("studio_project_purges", "project_id")).toEqual(["clean-up-stuck"]);
  });

  it("does not wipe a project whose name was taken again", async () => {
    await put("projects", [{ project_id: "clean-up-again", org_id: "o", semantic_hash: "h", updated_at: at(0) }]);
    await put("studio_project_purges", [{ project_id: "clean-up-again", org_id: "o", requested_at: at(-DAY), attempts: 2 }]);
    await dailyCleanUp(env, NOW);
    expect(await left("studio_project_purges", "project_id")).toEqual([]);
    expect(await left("projects", "project_id")).toContain("clean-up-again");
  });

  it("keeps who made a sandbox while it runs or a deploy to it does", async () => {
    const sandbox = (name: string, status: string, ms: number) => ({
      sandbox_id: `s-${name}`,
      project_id: name,
      org_id: "o",
      build_hash: "b",
      code_hash: "c",
      graph_hash: "g",
      preview_url: "x",
      status,
      created_at: at(-9 * DAY),
      expires_at: at(ms),
    });
    await put("studio_sandboxes", [sandbox("a-gone", "active", -1), sandbox("b-runs", "active", HOUR), sandbox("c-deploys", "active", -1)]);
    await put("sandbox_deploys", [{ deploy_id: "sbxdep_1", project_id: "c-deploys", sandbox_id: "s-c-deploys", status: "running", started_at: at(-1000) }]);
    const names = ["a-gone", "b-runs", "c-deploys"];
    await put(
      "studio_limit_uses",
      names.map((n) => ({ kind: "sandbox", ref: `${n}/s-${n}`, person: "p", org: "o", at: at(-8 * DAY) })),
    );
    await dailyCleanUp(env, NOW);
    expect(await left("studio_limit_uses", "ref")).toEqual(["b-runs/s-b-runs", "c-deploys/s-c-deploys"]);
  });

  it("does no harm when two run at the same time", async () => {
    await put("studio_sign_up_codes", [
      { address_hash: "over", code_hash: "x", expires_at: at(-1) },
      { address_hash: "valid", code_hash: "x", expires_at: at(1) },
    ]);
    const both = await Promise.all([dailyCleanUp(env, NOW), dailyCleanUp(env, NOW)]);
    expect(both.map((r) => r.deleted.signUpCodes ?? 0).sort()).toEqual([0, 1]);
    expect(await left("studio_sign_up_codes", "address_hash")).toEqual(["valid"]);
  });

  it("deletes an invitation to an organization 30 days after its end, however it ended", async () => {
    const invite = (id: string, status: string, expires: number, answered: number | null) => ({
      id,
      org_id: "o",
      email: `${id}@example.com`,
      role: "viewer",
      invited_by: "u",
      status,
      created_at: at(-90 * DAY),
      expires_at: at(expires),
      responded_at: answered === null ? null : at(answered),
      issued_at: at(-90 * DAY),
    });
    const over = -30 * DAY - 1;
    const notYet = -30 * DAY + HOUR;
    await put("studio_org_invites", [
      ...["accepted", "declined", "cancelled"].flatMap((status) => [invite(`a-${status}`, status, notYet, over), invite(`k-${status}`, status, over, notYet)]),
      invite("a-ran-out", "pending", over, null),
      invite("k-ran-out", "pending", notYet, null),
      invite("k-open", "pending", DAY, null),
    ]);
    expect((await dailyCleanUp(env, NOW)).deleted.invitations).toBe(4);
    expect(await left("studio_org_invites", "id")).toEqual(["k-accepted", "k-cancelled", "k-declined", "k-open", "k-ran-out"]);
  });

  it("leaves what is kept on purpose", async () => {
    await put("studio_audit_logs", [
      { id: "l", ts: at(-900 * DAY), org_id: "o", actor_type: "user", actor_id: "u", actor: "u", action: "x", created_at: at(-900 * DAY) },
    ]);
    await put("studio_suspensions", [{ kind: "person", id: "clean-up-s", reason: "x", suspended_at: at(-900 * DAY), suspended_by: "op" }]);
    await dailyCleanUp(env, NOW);
    expect(await left("studio_suspensions", "id")).toContain("clean-up-s");
    expect(await left("studio_audit_logs", "id")).toContain("l");
  });

  it("deletes more than one step holds, and nothing more the second time", async () => {
    await db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
         INSERT INTO studio_sign_up_codes (address_hash, code_hash, expires_at) SELECT 'a' || i, 'x', ? FROM n`,
      )
      .bind(at(-1))
      .run();
    expect(await dailyCleanUp(env, NOW)).toEqual({ deleted: { signUpCodes: 1200 }, failed: [], unfinished: [] });
    expect(await dailyCleanUp(env, NOW)).toEqual({ deleted: {}, failed: [], unfinished: [] });
  });

  it("does the other parts when one fails, and then fails as a whole so that an alert sees it", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await put("studio_sign_up_codes", [{ address_hash: "over", code_hash: "x", expires_at: "2020-01-01T00:00:00.000Z" }]);
    const broken = {
      prepare: (sql: string) => {
        if (sql.startsWith("DELETE FROM studio_sign_up_list")) throw new Error("D1_ERROR: busy");
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
    } as unknown as D1Like;
    await expect(runDailyCleanUp({ ...env, STUDIO_DB: broken })).rejects.toThrow("The daily clean-up failed for: signUpList");
    expect(said).toHaveBeenCalledWith("daily clean-up failed:", "signUpList", "D1_ERROR: busy");
    expect(await left("studio_sign_up_codes", "address_hash")).toEqual([]);
  });

  it("runs from the Worker's cron trigger", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await put("studio_sign_up_codes", [{ address_hash: "over", code_hash: "x", expires_at: "2020-01-01T00:00:00.000Z" }]);
    await entry.scheduled({}, env);
    expect(await left("studio_sign_up_codes", "address_hash")).toEqual([]);
  });
});
