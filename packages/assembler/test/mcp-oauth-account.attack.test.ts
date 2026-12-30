// Story 14.10: what a person does to their account ends the apps they connected, through core-auth's and Better Auth's real
// routes on the assembled app (mcp-oauth.attack.test.ts changes the rows directly), and the step-up with a real second factor.
import { beforeEach, expect, test } from "vitest";
import { totpCode, totpStep } from "../../../bricks/core-auth/src/totp.ts";
import {
  ORIGIN,
  PASSWORD,
  answer,
  as,
  authorizeParams,
  connect,
  count,
  db,
  freshApp,
  hiddenFields,
  join,
  newClient,
  openConsent,
  pkce,
  refresh,
  run,
  send,
  signIn,
  signUp,
  testEnv,
  works,
} from "./support/mcp-oauth-app.ts";
import type { Connected, Json, Person } from "./support/mcp-oauth-app.ts";

let alice: Person;
let wsA = "";
beforeEach(async () => {
  expect.hasAssertions();
  ({ alice, wsA } = await freshApp());
});

const over = async (c: Connected) => {
  expect(await works(c.access)).toBe(401);
  expect((await refresh(c.refresh, c.clientId)).status).toBe(400);
};
const post = async (who: Person, path: string, body: unknown = {}) => {
  const res = await as(who, path, { method: "POST", body });
  expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
  return (await res.json()) as Json;
};
async function twoFactorOn(who: Person): Promise<string> {
  const { secret } = await post(who, "/api/auth/two-factor/setup");
  await post(who, "/api/auth/two-factor/enable", { code: await totpCode(secret, totpStep(Date.now())) });
  return secret as string;
}

test("a changed password ends it, whether or not the other sessions are ended with it", async () => {
  const c = await connect(alice, wsA);
  await post(alice, "/api/auth/change-password", { currentPassword: PASSWORD, newPassword: "another-long-password-1" });
  await over(c);
});

test("a password reset by email ends it", async () => {
  const c = await connect(alice, wsA);
  const asked = await send("/api/auth/request-password-reset", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email: alice.email }),
  });
  expect(asked.status).toBe(200);
  const row = await db.prepare("SELECT identifier FROM verification WHERE identifier LIKE 'reset-password:%'").first<{ identifier: string }>();
  const reset = await send("/api/auth/reset-password", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ token: row!.identifier.slice("reset-password:".length), newPassword: "another-long-password-2" }),
  });
  expect(reset.status, await reset.clone().text()).toBe(200);
  await over(c);
});

test("two-factor turned on, and turned off, ends what was connected before", async () => {
  const before = await connect(alice, wsA);
  const secret = await twoFactorOn(alice);
  await over(before);
  const during = await connect(alice, wsA);
  expect(await works(during.access)).toBe(200);
  // The code of the current step is used up by turning it on; a code of the next step is accepted a little early.
  await post(alice, "/api/auth/two-factor/disable", { code: await totpCode(secret, totpStep(Date.now()) + 1) });
  await over(during);
});

test("a person with two-factor needs the second factor from the last 10 minutes to connect an app", async () => {
  const secret = await twoFactorOn(alice);
  const params = authorizeParams(await newClient(), (await pkce()).challenge);
  const form = { ...hiddenFields(await (await openConsent(alice, params)).text()), workspace: wsA, access: "read", decision: "allow" };
  await run('UPDATE "session" SET "secondFactorAt" = ? WHERE "id" = ?', new Date(Date.now() - 11 * 60_000).toISOString(), alice.sessionId);
  expect((await openConsent(alice, params)).status).toBe(403);
  expect((await answer(alice, form)).status).toBe(403);
  expect(await count()).toBe(0);
  // Signing in again: the password alone opens no session, the code does, and that session may connect.
  const login = await send("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email: alice.email, password: PASSWORD }),
  });
  expect(login.headers.getSetCookie().filter((cookie) => /session_token=[^;]/.test(cookie))).toEqual([]);
  const challenge = JSON.stringify(await login.json()).match(/"challenge":"([^"]+)"/)![1]!;
  const verified = await send("/api/auth/two-factor/verify", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ challenge, code: await totpCode(secret, totpStep(Date.now()) + 1) }),
  });
  expect(verified.status, await verified.clone().text()).toBe(200);
  const cookie = verified.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const again = await openConsent({ ...alice, cookie }, params);
  expect(again.status).toBe(200);
  const made = await answer({ ...alice, cookie }, { ...hiddenFields(await again.text()), workspace: wsA, access: "read", decision: "allow" });
  expect(made.status).toBe(200);
  expect(await count()).toBe(1);
});

test("a deleted account takes its connections with it", async () => {
  const carol = await signUp("carol");
  await join(wsA, alice, carol);
  const c = await connect(carol, wsA);
  const stays = await connect(alice, wsA);
  await post(carol, "/api/auth/account/delete");
  await over(c);
  expect(await count("user_id = ?", carol.id)).toBe(0);
  expect(await works(stays.access)).toBe(200);
});

test("when the connections cannot be ended with their sessions, Better Auth's own routes say so", async () => {
  for (const [path, body] of [
    ["/api/auth/revoke-other-sessions", {}],
    ["/api/auth/revoke-sessions", {}],
  ] as const) {
    const me = await signIn(alice.email);
    await signIn(alice.email);
    const real = db;
    // The database refuses the one statement that ends connections, and nothing else.
    const broken = new Proxy(real, {
      get(target, name) {
        if (name === "prepare")
          return (sql: string) => {
            if (/DELETE FROM mcpo_grants/.test(sql)) throw new Error("not now");
            return target.prepare(sql);
          };
        const value = Reflect.get(target, name) as unknown;
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      },
    });
    const res = await send(
      path,
      { method: "POST", headers: { cookie: me.cookie, origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) },
      { ...testEnv, DB: broken },
    );
    expect(res.status, path).toBe(503);
    expect(((await res.json()) as Json).code, path).toBe("CONNECTED_APPS_NOT_ENDED");
  }
});
