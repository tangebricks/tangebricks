// Story 14.15: approving an app, redeeming its code and refreshing its tokens, against what ends a connection, in every order
// of their database steps, through the real routes of the assembled app. And what one approval makes: one connection, recorded.
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { ordersOf } from "@tangebricks/harness/orders";
import type { Step as StepOn } from "@tangebricks/harness/orders";
import {
  ORIGIN,
  PASSWORD,
  REDIRECT,
  answer,
  authenticatorCode,
  authorizeParams,
  codeFrom,
  consent,
  count,
  db,
  freshApp,
  hiddenFields,
  join,
  newClient,
  openConsent,
  pkce,
  recordedEndings,
  redeem,
  refresh,
  run,
  send,
  signIn,
  signUp,
  testEnv,
  works,
} from "./support/mcp-oauth-app.ts";
import type { Json, Person } from "./support/mcp-oauth-app.ts";

type Step = StepOn<typeof db>;

// A real hash takes most of a second, and these tests store hundreds. The renewal of an old format is tested with real ones.
const fast = vi.hoisted(() => ({ on: true }));
vi.mock("../../../bricks/core-auth/src/password.ts", async (original) => {
  const real = (await original()) as {
    hashPassword: (password: string, renewed?: string) => Promise<string>;
    verifyPasswordHash: (stored: string, password: string) => Promise<unknown>;
  };
  return {
    ...real,
    hashPassword: async (password: string, renewed?: string) => (fast.on ? `v2$test$${crypto.randomUUID()}$${password}` : real.hashPassword(password, renewed)),
    verifyPasswordHash: async (stored: string, password: string) =>
      stored.startsWith("v2$test$") ? { ok: stored.slice(45) === password, needsRehash: false } : real.verifyPasswordHash(stored, password),
  };
});

const NEXT = "another-long-password-1";
const RESET = "reset-token-for-this-test";
const TABLES = ["user", "account", "session", "verification", "mw_members"];
const saved = new Map<string, Json[]>();
let alice: Person;
let carol: Person;
/** Carol's second sign-in. */
let laptop: Person;
let ws = "";

async function restore(): Promise<void> {
  const rows = TABLES.flatMap((table) =>
    saved.get(table)!.map((row) => {
      const names = Object.keys(row);
      return db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join()}) VALUES (${names.map(() => "?").join()})`).bind(...Object.values(row));
    }),
  );
  const clear = ["mcpo_grants", "px_rate_limits", ...[...TABLES].reverse()].map((table) => db.prepare(`DELETE FROM "${table}"`));
  await db.batch([...clear, ...rows]);
}
const { everyOrder, holding, stepping } = ordersOf(db, restore);

beforeAll(async () => {
  let bob: Person;
  ({ alice, bob, wsA: ws } = await freshApp());
  expect(bob.id).not.toBe(alice.id);
  carol = await signUp("carol");
  await join(ws, alice, carol);
  laptop = await signIn(carol.email);
  await run(
    `INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES ('r', ?, ?, ?, ?, ?)`,
    `reset-password:${RESET}`,
    carol.id,
    ...[3_600_000, 0, 0].map((ms) => new Date(Date.now() + ms).toISOString()),
  );
  for (const table of TABLES) saved.set(table, (await db.prepare(`SELECT * FROM "${table}"`).all<Json>()).results ?? []);
}, 120_000);
beforeEach(async () => {
  expect.hasAssertions();
  fast.on = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  await restore();
});
afterEach(() => vi.restoreAllMocks());

const step =
  (who: Person | null, method: string, path: string, body: unknown = {}): Step =>
  async (DB) => {
    const headers = { origin: ORIGIN, "content-type": "application/json", ...(who ? { cookie: who.cookie } : {}) };
    const res = await send(path, { method, headers, body: JSON.stringify(body) }, { ...testEnv, DB });
    return { status: res.status, text: await res.text() };
  };
const form =
  (path: string, fields: Record<string, string>, who?: Person): Step =>
  async (DB) => {
    const headers = { "content-type": "application/x-www-form-urlencoded", ...(who ? { cookie: who.cookie, origin: ORIGIN } : {}) };
    const res = await send(path, { method: "POST", headers, body: new URLSearchParams(fields).toString() }, { ...testEnv, DB });
    return { status: res.status, text: await res.text() };
  };

/** What ends every connection that `carol` approved on her first sign-in; asked on her laptop where a sign-in is needed. */
const ENDINGS: Record<string, () => Step> = {
  "a password change that signs the others out": () =>
    step(laptop, "POST", "/api/auth/change-password", { currentPassword: PASSWORD, newPassword: NEXT, revokeOtherSessions: true }),
  "a password change alone": () => step(laptop, "POST", "/api/auth/change-password", { currentPassword: PASSWORD, newPassword: NEXT }),
  "a password reset": () => step(null, "POST", "/api/auth/reset-password", { token: RESET, newPassword: NEXT }),
  "signing out everywhere else": () => step(laptop, "POST", "/api/auth/sessions/revoke-others"),
  "signing out everywhere else, by Better Auth's own route": () => step(laptop, "POST", "/api/auth/revoke-other-sessions"),
  "signing everything out, by Better Auth's own route": () => step(laptop, "POST", "/api/auth/revoke-sessions"),
  "signing that session out": () => step(laptop, "DELETE", `/api/auth/sessions/${carol.sessionId}`),
  "leaving the workspace": () => step(alice, "DELETE", `/api/workspaces/${ws}/members/${carol.id}`),
};

interface UnderWay {
  request: Step;
  /** Fails when the client can still use what it was given. */
  nothingWorks: () => Promise<void>;
}
const deadTokens = async (clientId: string, texts: string[]) => {
  for (const text of texts) {
    const given = JSON.parse(text) as Json;
    if (!given.access_token) continue;
    expect(await works(given.access_token as string)).toBe(401);
    expect((await refresh(given.refresh_token as string, clientId)).status).toBe(400);
  }
};
const keeping = (request: Step): { request: Step; texts: string[] } => {
  const texts: string[] = [];
  return { texts, request: async (DB) => ((r) => (texts.push(r.text), r))(await request(DB)) };
};
const UNDER_WAY: Record<string, () => Promise<UnderWay>> = {
  "an approval": async () => {
    const [clientId, { verifier, challenge }] = [await newClient(), await pkce()];
    const page = await (await openConsent(carol, authorizeParams(clientId, challenge))).text();
    const { request, texts } = keeping(form("/api/mcp-oauth/authorize", { ...hiddenFields(page), workspace: ws, access: "write", decision: "allow" }, carol));
    return {
      request,
      nothingWorks: async () => {
        const code = /mcpac_[A-Za-z0-9_.-]+/.exec(texts.join())?.[0];
        if (code) expect((await redeem(code, clientId, verifier)).status).toBe(400);
      },
    };
  },
  "a code": async () => {
    const [clientId, { verifier, challenge }] = [await newClient(), await pkce()];
    const code = await codeFrom(await consent(carol, ws, clientId, challenge));
    const fields = { grant_type: "authorization_code", code, client_id: clientId, code_verifier: verifier, redirect_uri: REDIRECT };
    const { request, texts } = keeping(form("/api/mcp-oauth/token", fields));
    return { request, nothingWorks: () => deadTokens(clientId, texts) };
  },
  "a refresh": async () => {
    const [clientId, { verifier, challenge }] = [await newClient(), await pkce()];
    const { json } = await redeem(await codeFrom(await consent(carol, ws, clientId, challenge)), clientId, verifier);
    const { request, texts } = keeping(form("/api/mcp-oauth/token", { grant_type: "refresh_token", refresh_token: json.refresh_token, client_id: clientId }));
    return { request, nothingWorks: () => deadTokens(clientId, [JSON.stringify(json), ...texts]) };
  },
};

describe("whatever the order, nothing a client was given works afterwards", () => {
  for (const [under, prepare] of Object.entries(UNDER_WAY))
    for (const [name, ending] of Object.entries(ENDINGS)) {
      // This change leaves the approving session signed in, and what that approves afterwards is a new connection.
      if (under === "an approval" && name === "a password change alone") continue;
      test(`${under} against ${name}`, { timeout: 120_000 }, async () => {
        const orders = await everyOrder(async () => {
          const { request, nothingWorks } = await prepare();
          return {
            one: request,
            two: ending(),
            check: async (_status, ended) => {
              expect(ended).toBe(200);
              await nothingWorks();
            },
          };
        });
        expect(orders).toBeGreaterThan(10);
      });
    }
});

describe("an exchange rests on the account as it is when the tokens are written", () => {
  for (const [name, ending] of Object.entries(ENDINGS))
    for (const under of ["a code", "a refresh"])
      test(`${under} judged before ${name} and written after it gets no tokens`, async () => {
        const { request } = await UNDER_WAY[under]!();
        const held = holding(/^UPDATE mcpo_grants SET access_hash/, async () => expect((await ending()(db)).status).toBe(200));
        const res = await request(held.DB);
        expect(held.ran()).toBe(true);
        expect([res.status, (JSON.parse(res.text) as Json).error]).toEqual([400, "invalid_grant"]);
        expect(await count()).toBe(0);
      });

  test("an approval judged before a password change is not stored after it, also in the session that stays", async () => {
    const { request } = await UNDER_WAY["an approval"]!();
    const change = step(carol, "POST", "/api/auth/change-password", { currentPassword: PASSWORD, newPassword: NEXT });
    const held = holding(/^INSERT INTO mcpo_grants/, async () => expect((await change(db)).status).toBe(200));
    expect([(await request(held.DB)).status, held.ran()]).toEqual([409, true]);
    expect(await count()).toBe(0);
  });
});

describe("the change of the account and the end of its connections are one write", () => {
  const connected = async () => {
    const [clientId, { verifier, challenge }] = [await newClient(), await pkce()];
    const { json } = await redeem(await codeFrom(await consent(carol, ws, clientId, challenge)), clientId, verifier);
    return { access: json.access_token as string, refresh: json.refresh_token as string, clientId };
  };
  test("the rows are gone with the change", async () => {
    for (const name of ["a password change that signs the others out", "a password reset", "signing out everywhere else"]) {
      await restore();
      await connected();
      expect((await ENDINGS[name]!()(db)).status).toBe(200);
      expect(await count(), name).toBe(0);
    }
  });

  test("a refused change ends nothing", async () => {
    const c = await connected();
    const wrong = { currentPassword: "not-the-password-at-all", newPassword: NEXT, revokeOtherSessions: true };
    expect((await step(laptop, "POST", "/api/auth/change-password", wrong)(db)).status).toBe(400);
    expect((await step(null, "POST", "/api/auth/reset-password", { token: "made-up", newPassword: NEXT })(db)).status).toBe(400);
    expect(await works(c.access)).toBe(200);
    // Refused by the write itself: another email since the password was checked.
    const change = step(laptop, "POST", "/api/auth/change-password", { currentPassword: PASSWORD, newPassword: NEXT, revokeOtherSessions: true });
    const held = holding(/^UPDATE "account" SET "password"|^batch$/, () => run(`UPDATE "user" SET "email" = 'x@example.com' WHERE "id" = ?`, carol.id));
    expect((await change(held.DB)).status).toBe(409);
    expect(held.ran()).toBe(true);
    await run(`UPDATE "user" SET "email" = ? WHERE "id" = ?`, carol.email, carol.id);
    expect(await works(c.access)).toBe(200);
  });

  test("a sign-in that renews the stored format of the password ends nothing, also during a refresh; a change still does", async () => {
    fast.on = false;
    const { scrypt } = await import("node:crypto");
    const salt = "0123456789abcdef0123456789abcdef";
    const key = await new Promise<string>((resolve, reject) =>
      scrypt(PASSWORD, salt, 64, { N: 16384, r: 16, p: 1, maxmem: 2 ** 27 }, (error, bytes) => (error ? reject(error) : resolve(bytes.toString("hex")))),
    );
    const old = `${salt}:${key}`;
    const stored = async () => (await db.prepare(`SELECT "password" AS p FROM "account" WHERE "userId" = ?`).bind(carol.id).first<{ p: string }>())!.p;
    const setOld = () => run(`UPDATE "account" SET "password" = ? WHERE "userId" = ?`, old, carol.id);
    await setOld();
    const c = await connected();
    await signIn(carol.email);
    await vi.waitFor(async () => expect(await stored()).toMatch(/^v2\$scrypt\$/), { timeout: 10_000 });
    expect((await stored()).split("$")[3]).toBe(salt);
    expect(await works(c.access)).toBe(200);
    const renewed = await stored();
    await setOld();
    const held = holding(/^UPDATE mcpo_grants SET access_hash/, () => run(`UPDATE "account" SET "password" = ? WHERE "userId" = ?`, renewed, carol.id));
    const res = await form("/api/mcp-oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId })(held.DB);
    expect([res.status, held.ran()]).toEqual([200, true]);
    const { access_token: next } = JSON.parse(res.text) as { access_token: string };
    expect(await works(next)).toBe(200);
    // The same password set again is a change: it gets a new salt.
    await ENDINGS["a password reset"]!()(db);
    expect((await stored()).split("$")[3]).not.toBe(salt);
    expect(await works(next)).toBe(401);
  });
});

describe("Better Auth's own revoke routes end sessions and connections together, or neither", () => {
  for (const path of ["/api/auth/revoke-other-sessions", "/api/auth/revoke-sessions", "/api/auth/revoke-session"])
    test(path, async () => {
      const sessions = async () =>
        Number((await db.prepare(`SELECT COUNT(*) AS n FROM "session" WHERE "id" = ?`).bind(carol.sessionId).first<{ n: number }>())!.n);
      const bearer = /session_token=([^;.]+)/.exec(decodeURIComponent(carol.cookie))![1]!;
      const [clientId, { challenge }] = [await newClient(), await pkce()];
      // Every step fails once in turn, until the request gets through without a failure.
      let failures = 0;
      for (let nth = 1; ; nth++) {
        await restore();
        await codeFrom(await consent(carol, ws, clientId, challenge));
        let steps = 0;
        const DB = stepping(async () => {
          if (++steps === nth) throw new Error("not now");
        });
        const res = await step(laptop, "POST", path, path.endsWith("session") ? { token: bearer } : {})(DB);
        // Better Auth deletes several sessions at once and answers at the first error: let the others finish.
        for (let seen = -1; seen !== steps;) {
          seen = steps;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(await count(), `step ${nth}: ${res.status} ${res.text}`).toBe(await sessions());
        if (res.status === 200) expect(await count(), `step ${nth}`).toBe(0);
        else failures++;
        if (steps < nth) break;
      }
      expect(failures).toBeGreaterThan(1);
    });
});

describe("a revoke request and a session that ends by itself", () => {
  const sessions = async () => Number((await db.prepare(`SELECT COUNT(*) AS n FROM "session" WHERE "userId" = ?`).bind(carol.id).first<{ n: number }>())!.n);
  const connectAs = async (who: Person) => {
    const [clientId, { challenge }] = [await newClient(), await pkce()];
    await codeFrom(await consent(who, ws, clientId, challenge));
  };
  test("a request refused because its own session just expired ends nothing else", async () => {
    let refusals = 0;
    for (const path of ["/api/auth/revoke-other-sessions", "/api/auth/revoke-sessions"])
      for (let nth = 1, more = true; more; nth++) {
        await restore();
        await connectAs(carol);
        let steps = 0;
        const DB = stepping(async () => {
          if (++steps === nth) await run(`UPDATE "session" SET "expiresAt" = ? WHERE "id" = ?`, new Date(Date.now() - 1000).toISOString(), laptop.sessionId);
        });
        const res = await step(laptop, "POST", path)(DB);
        more = steps >= nth;
        if (res.status !== 401) continue;
        refusals++;
        expect([await count(), await sessions()], `${path} step ${nth}`).toEqual([1, expect.any(Number)]);
        expect(await db.prepare(`SELECT 1 AS n FROM "session" WHERE "id" = ?`).bind(carol.sessionId).first(), `${path} step ${nth}`).not.toBeNull();
      }
    expect(refusals).toBeGreaterThan(1);
  });

  test("a session that signs out while it is being revoked still loses its connections", async () => {
    const token = decodeURIComponent(/session_token=([^;]+)/.exec(carol.cookie)![1]!).split(".")[0]!;
    let found = 0;
    for (let nth = 1, more = true; more; nth++) {
      await restore();
      await connectAs(carol);
      let [steps, looked] = [0, false];
      const DB = stepping(
        async () => {
          if (++steps === nth) await run(`DELETE FROM "session" WHERE "id" = ?`, carol.sessionId);
        },
        async () => {
          if (steps < nth) looked = true;
        },
      );
      expect((await step(laptop, "POST", "/api/auth/revoke-session", { token })(DB)).status).toBe(200);
      more = steps >= nth;
      if (looked && (await count()) === 0) found++;
    }
    expect(found).toBeGreaterThan(2);
  });
});

describe("a new password that fails partway", () => {
  test.each(["a password change that signs the others out", "a password reset"])("%s: no connection stays when the sessions ended", async (ending) => {
    // The database stops answering at the nth step, for good; what was written until then stays.
    const seen = new Set<string>();
    for (let nth = 1, more = true; more; nth++) {
      await restore();
      const [clientId, { verifier, challenge }] = [await newClient(), await pkce()];
      const { json } = await redeem(await codeFrom(await consent(carol, ws, clientId, challenge)), clientId, verifier);
      let steps = 0;
      const DB = stepping(async () => {
        if (++steps >= nth) throw new Error("D1_ERROR: the database is not there");
      });
      await ENDINGS[ending]!()(DB).catch(() => {});
      more = steps >= nth;
      const sessions = Number((await db.prepare('SELECT COUNT(*) AS n FROM "session" WHERE "id" = ?').bind(carol.sessionId).first<{ n: number }>())!.n);
      const connected = [await count(), await works(json.access_token as string)];
      seen.add(`${sessions} session, ${connected.join(" ")}`);
      expect(connected, `stopped at step ${nth}`).toEqual(sessions === 1 ? [1, 200] : [0, 401]);
    }
    expect([...seen].sort()).toEqual(["0 session, 0 401", "1 session, 1 200"]);
  });
});

describe("two-factor turned on and off again", () => {
  test("does not bring an idle connection back, and a password change with it on removes the rows", async () => {
    const connected = async () => {
      const [clientId, { verifier, challenge }] = [await newClient(), await pkce()];
      return (await redeem(await codeFrom(await consent(carol, ws, clientId, challenge)), clientId, verifier)).json.access_token as string;
    };
    const post = async (path: string, body: unknown = {}) => {
      const res = await step(carol, "POST", path, body)(db);
      expect(res.status, `${path} ${res.text}`).toBe(200);
      return JSON.parse(res.text) as Json;
    };
    await run("DELETE FROM two_factor");
    const access = await connected();
    const { secret } = await post("/api/auth/two-factor/setup");
    await post("/api/auth/two-factor/enable", { code: await authenticatorCode(secret as string) });
    expect(await count()).toBe(0);
    await connected();
    await post("/api/auth/change-password", { currentPassword: PASSWORD, newPassword: NEXT, revokeOtherSessions: true });
    expect(await count()).toBe(0);
    await connected();
    await post("/api/auth/two-factor/disable", { code: await authenticatorCode(secret as string, 1) });
    expect([await count(), await works(access)]).toEqual([0, 401]);
  });
});

describe("one approval, one recorded connection", () => {
  const connectedRows = async () =>
    Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'mcp.app_connected'").first<{ n: number }>())!.n);
  const openForm = async () => {
    const [clientId, { challenge }] = [await newClient(), await pkce()];
    const page = await (await openConsent(carol, authorizeParams(clientId, challenge))).text();
    return { ...hiddenFields(page), workspace: ws, access: "read", decision: "allow" } as Record<string, string>;
  };
  beforeEach(() => run("DELETE FROM audit_events"));

  test("the form counts once: sent twice, at once or later, also when its connection has ended", async () => {
    const sent = await openForm();
    const both = await Promise.all([answer(carol, sent), answer(carol, sent)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect([await count(), await connectedRows()]).toEqual([1, 1]);
    await run("DELETE FROM mcpo_grants");
    const later = await answer(carol, sent);
    expect([later.status, (await later.text()).includes("answered already")]).toEqual([409, true]);
    expect([await count(), await connectedRows()]).toEqual([0, 1]);
    // Another page is another approval; not allowing does not use a page up.
    const next = await openForm();
    expect((await answer(carol, { ...next, decision: "deny" })).status).toBe(200);
    expect((await answer(carol, next)).status).toBe(200);
  });

  test("the form counts once across the end of a counting window, and not after ten minutes", async () => {
    const hour = Math.ceil(Date.now() / 3_600_000) * 3_600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(hour - 2000);
    await run(`UPDATE "session" SET "createdAt" = ?, "expiresAt" = ?`, new Date(hour - 60_000).toISOString(), new Date(hour + 86_400_000).toISOString());
    const [sent, late] = [await openForm(), await openForm()];
    expect((await answer(carol, sent)).status).toBe(200);
    clock.mockReturnValue(hour + 2000);
    expect((await answer(carol, sent)).status).toBe(409);
    clock.mockReturnValue(hour + 599_000);
    await run(`UPDATE "session" SET "createdAt" = ?`, new Date(hour + 500_000).toISOString());
    expect((await answer(carol, late)).status).toBe(400);
    expect((await answer(carol, { ...late, made: String(hour + 590_000) })).status).toBe(403);
    expect((await answer(carol, { ...late, form: sent.form! })).status).toBe(403);
    expect(await count()).toBe(1);
  });

  test("what was not connected is not recorded, and what cannot be recorded is not connected", async () => {
    const refused = await openForm();
    const held = holding(/^INSERT INTO mcpo_grants/, () => run(`DELETE FROM "session" WHERE "id" = ?`, carol.sessionId));
    expect((await form("/api/mcp-oauth/authorize", refused, carol)(held.DB)).status).toBe(409);
    expect([held.ran(), await count(), await connectedRows()]).toEqual([true, 0, 0]);
    await restore();
    const sent = await openForm();
    await run("ALTER TABLE audit_events RENAME TO audit_away");
    try {
      const res = await answer(carol, sent);
      expect([res.status, (await res.text()).includes("mcpac_")]).toEqual([503, false]);
    } finally {
      await run("ALTER TABLE audit_away RENAME TO audit_events");
    }
    expect([await count(), await connectedRows()]).toEqual([0, 0]);
    // Recorded, but the answer was lost: the connection is taken back, and that is recorded too.
    let lost = false;
    const DB = stepping(
      async () => {},
      async (sql) => {
        if (lost || !/^\s*INSERT INTO "?audit_events/i.test(sql)) return;
        lost = true;
        throw new Error("the answer was lost");
      },
    );
    expect((await form("/api/mcp-oauth/authorize", await openForm(), carol)(DB)).status).toBe(503);
    expect([lost, await count(), await connectedRows()]).toEqual([true, 0, 1]);
    expect((await recordedEndings()).map(([, reason]) => reason)).toEqual(["not_recorded"]);
  });
});

test("client ids are free, so a genuine token of another connection counts for the address, and never for its own client", async () => {
  await run("DELETE FROM audit_events");
  const [clientId, { verifier, challenge }] = [await newClient(), await pkce()];
  const { json } = await redeem(await codeFrom(await consent(carol, ws, clientId, challenge)), clientId, verifier);
  const vars = { ...testEnv, PX_RATE_LIMITS: JSON.stringify({ "mcp-oauth-unknown-ip": { limit: 3, windowSeconds: 600 } }) };
  const post = async (path: string, fields: Record<string, string>) =>
    (await send(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }, vars))
      .status;
  const stranger = async () => newClient({ client_name: `Tool ${crypto.randomUUID().slice(0, 8)}` });
  const tries = [];
  for (let i = 0; i < 2; i++) {
    tries.push(await post("/api/mcp-oauth/token", { grant_type: "refresh_token", refresh_token: json.refresh_token, client_id: await stranger() }));
    tries.push(await post("/api/mcp-oauth/revoke", { token: json.refresh_token, client_id: await stranger() }));
  }
  expect(tries).toEqual([400, 200, 400, 429]);
  // The address is used up, so these are refused by it too, whatever else is wrong with them.
  const wrong = { grant_type: "refresh_token", refresh_token: json.refresh_token as string, resource: "https://other.example/mcp" };
  expect(await post("/api/mcp-oauth/token", { ...wrong, client_id: await stranger() })).toBe(429);
  await run("UPDATE mw_workspaces SET suspended = 1 WHERE id = ?", ws);
  const [other, proof] = [await stranger(), { grant_type: "refresh_token", refresh_token: json.refresh_token as string }];
  expect(await post("/api/mcp-oauth/token", { ...proof, client_id: other })).toBe(429);
  await run("UPDATE mw_workspaces SET suspended = 0 WHERE id = ?", ws);
  expect(await post("/api/mcp-oauth/token", { grant_type: "refresh_token", refresh_token: json.refresh_token, client_id: clientId })).toBe(200);
  expect(await recordedEndings()).toEqual([]);
});
