import { env as workerEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "../src/blueprint-do.ts";
import { app as studioApp } from "../src/index.ts";
import { answerForgotten } from "../src/password.ts";
import { WITHOUT_TERMS } from "../src/terms.ts";

// Story 16.9: a new password for somebody who forgot theirs, and changing it while signed in.

const ORIGIN = "https://studio.example.com";
const OLD = "correct-horse-battery";
const NEW = "a-brand-new-password";
const db = (workerEnv as unknown as { STUDIO_DB: D1Like }).STUDIO_DB;
const outbox: Array<{ to: string; subject: string; text: string }> = [];
const EMAIL = { send: async (mail: { to: string; subject: string; text: string }) => void outbox.push(mail) };
const NO_EMAIL = {
  ...(workerEnv as unknown as StudioApiEnv),
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  GITHUB_CLIENT_ID: "gh",
  GITHUB_CLIENT_SECRET: "gh-secret",
} as StudioApiEnv;
const STUDIO = { ...NO_EMAIL, PX_EMAIL_FROM: "studio@example.com", EMAIL } as StudioApiEnv;

let ip = 0;
class Browser {
  jar = new Map<string, string>();
  settings: StudioApiEnv;
  ip = `198.51.100.${++ip}`;
  constructor(settings = STUDIO) {
    this.settings = settings;
  }
  async send(method: string, path: string, body?: unknown, more: Record<string, string> = {}) {
    const res = await studioApp.fetch(
      new Request(ORIGIN + path, {
        method,
        redirect: "manual",
        headers: {
          origin: ORIGIN,
          "cf-connecting-ip": this.ip,
          cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "),
          ...(body ? { "content-type": "application/json" } : {}),
          ...more,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      this.settings,
    );
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (value) this.jar.set(name, value);
      else this.jar.delete(name);
    }
    const text = await res.text();
    return { status: res.status, text, json: /^[[{]/.test(text) ? JSON.parse(text) : null, location: res.headers.get("location") };
  }
  signUp = (email: string) => this.send("POST", "/api/auth/sign-up/email", { email, password: OLD, name: "Someone" });
  signIn = async (email: string, password: string) => (await this.send("POST", "/api/auth/sign-in/email", { email, password })).status;
  forgot = async (email: string, more = {}) => {
    const answer = await this.send("POST", "/api/password/forgot", { email }, more);
    if (answer.json?.request) lastRequest = answer.json.request;
    return answer;
  };
  reset = (email: string, code: string, newPassword = NEW, request = lastRequest) =>
    this.send("POST", "/api/password/reset", { email, request, code, newPassword });
  change = (currentPassword: string, newPassword = NEW, more = {}, headers = {}) =>
    this.send("POST", "/api/auth/change-password", { currentPassword, newPassword, ...more }, headers);
  me = async () => (await this.send("GET", "/api/auth/me")).json?.user ?? null;
  startGithub = async (path = "sign-in/social") => {
    const begin = await this.send("POST", `/api/auth/${path}`, { provider: "github", callbackURL: "/home", errorCallbackURL: "/sign-in" });
    return `/api/auth/callback/github?code=abc&state=${new URL(begin.json.url).searchParams.get("state")}`;
  };
  async github(email: string) {
    github = { id: github.id + 1, email };
    return this.send("GET", await this.startGithub());
  }
}
let lastRequest = "";
let github = { id: 5000, email: "" };
let onGithub: () => Promise<unknown> = async () => undefined;
let n = 0;
const fresh = (who: string) => `${who}-${++n}@example.com`;
const mails = (email: string) => outbox.filter((mail) => mail.to === email);
const codeFor = (email: string) => /\b\d{8}\b/.exec(mails(email).at(-1)?.text ?? "")?.[0] ?? "none";
const count = async (table: string, id: string) =>
  (await db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE "userId" = ?`).bind(id).first<{ n: number }>())!.n;
const confirmed = (id: string) => db.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(id).run();
const isConfirmed = async (id: string) =>
  Boolean((await db.prepare('SELECT "emailVerified" AS v FROM "user" WHERE "id" = ?').bind(id).first<{ v: number }>())!.v);
const suspend = (id: string) =>
  db.prepare("INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES ('person', ?, '', '2026-01-01', 'op')").bind(id).run();

async function account({ email = fresh("person"), confirm = true } = {}) {
  const browser = new Browser();
  expect((await browser.signUp(email)).status).toBe(200);
  const id = (await browser.me()).id as string;
  if (confirm) await confirmed(id);
  return { browser, email, id };
}
async function withToken(made: { browser: Browser }) {
  const org = (await made.browser.send("GET", "/api/auth/me")).json.orgs[0].id as string;
  const projectId = `password-${++n}`;
  expect((await made.browser.send("POST", `/api/orgs/${org}/projects`, { project: projectId })).status).toBe(201);
  const token = await made.browser.send("POST", `/api/orgs/${org}/mcp-tokens`, { clientName: "Agent", projectId, scopes: ["read"] });
  expect(token.status, token.text).toBe(201);
  const works = async () =>
    (await new Browser().send("GET", "/api/auth/me", undefined, { cookie: "", authorization: `Bearer ${token.json.token}` })).status === 200;
  expect(await works()).toBe(true);
  return { org, projectId, works, bearer: { cookie: "", authorization: `Bearer ${token.json.token}` } };
}

beforeEach(() => {
  outbox.length = 0;
  onGithub = async () => undefined;
  vi.stubGlobal("fetch", async (input: Request | string | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("login/oauth/access_token")) return Response.json({ access_token: "gho_x", token_type: "bearer", scope: "user:email" });
    if (url.endsWith("api.github.com/user")) {
      await onGithub();
      return Response.json({ id: github.id, login: "x", name: "X", email: github.email });
    }
    if (url.endsWith("api.github.com/user/emails")) return Response.json([{ email: github.email, primary: true, verified: true }]);
    if (url.includes("turnstile/v0/siteverify")) return Response.json({ success: false });
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("a forgotten password", () => {
  it("sets a new one with the code, and signs every browser out", async () => {
    const { browser, email, id } = await account();
    const { works } = await withToken({ browser });
    const second = new Browser();
    expect(await second.signIn(email, OLD)).toBe(200);
    const stranger = new Browser();
    expect((await stranger.forgot(` ${email.toUpperCase()} `)).status).toBe(202);
    expect(mails(email)).toHaveLength(1);
    expect(mails(email)[0]!.text).not.toMatch(/https?:/);
    expect((await stranger.reset(email, codeFor(email))).json).toEqual({ ok: true });
    expect(stranger.jar.size).toBe(0);
    expect([await browser.me(), await second.me(), await count("session", id)]).toEqual([null, null, 0]);
    expect(await second.signIn(email, OLD)).toBe(401);
    expect(await second.signIn(email, NEW)).toBe(200);
    expect(mails(email).at(-1)!.subject).toContain("password was changed");
    // An account with a confirmed address keeps its agents.
    expect(await works()).toBe(true);
  });

  it("answers the same for an address with no account, a suspended one and one that has only GitHub", async () => {
    const known = await account();
    const suspended = await account();
    await suspend(suspended.id);
    const onlyGithub = fresh("gh");
    const gh = new Browser();
    expect((await gh.github(onlyGithub)).location).toBe("/home");
    const nobody = fresh("nobody");
    const answers = [];
    for (const email of [known.email, suspended.email, onlyGithub, nobody]) {
      const asker = new Browser();
      const asked = await asker.forgot(email);
      const wrong = await asker.reset(email, "00000000");
      answers.push([asked.status, asked.text.replace(lastRequest, "id"), wrong.status, wrong.text]);
      expect(mails(email)).toHaveLength(email === nobody ? 0 : 1);
    }
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(mails(suspended.email)[0]!.text).toContain("suspended");
    expect(mails(onlyGithub)[0]!.text).toContain("sign in with GitHub");
    for (const email of [suspended.email, onlyGithub, nobody]) expect(codeFor(email)).toBe("none");
    const { id } = await gh.me();
    expect(await db.prepare(`SELECT count(*) AS n FROM "account" WHERE "userId" = ? AND "password" IS NOT NULL`).bind(id).first()).toEqual({ n: 0 });
  });

  it("takes a code once, only for its account, and five wrong tries end it", async () => {
    const one = await account();
    const two = await account();
    const asker = new Browser();
    await asker.forgot(one.email);
    const code = codeFor(one.email);
    expect((await asker.reset(two.email, code)).json.error.code).toBe("SIGN_UP_CODE_WRONG");
    expect((await asker.reset(one.email, code, "short")).json.error.code).toBe("SIGN_UP_PASSWORD_LENGTH");
    expect((await asker.reset(one.email, code)).status).toBe(200);
    expect((await asker.reset(one.email, code, "yet-another-password")).status).toBe(403);
    expect(await new Browser().signIn(two.email, OLD)).toBe(200);

    await asker.forgot(two.email);
    for (let i = 0; i < 5; i++) expect((await asker.reset(two.email, codeFor(two.email) === "11111111" ? "22222222" : "11111111")).status).toBe(403);
    expect((await asker.reset(two.email, codeFor(two.email))).status).toBe(403);
  });

  it("sets one password when a code is sent twice at the same moment", async () => {
    const { email } = await account();
    await new Browser().forgot(email);
    const both = await Promise.all(["first-new-password", "second-new-password"].map((password) => new Browser().reset(email, codeFor(email), password)));
    expect(both.map((answer) => answer.status).toSorted()).toEqual([200, 403]);
  });

  it("does not take a code of another purpose, nor is its own taken there", async () => {
    const settings = { ...STUDIO, PX_VERIFIED_EMAIL: "required" } as StudioApiEnv;
    const { browser, email, id } = await account({ confirm: false });
    browser.settings = settings;
    await browser.send("POST", "/api/me/email/start");
    expect((await browser.reset(email, codeFor(email))).status).toBe(403);
    await browser.forgot(email);
    expect((await browser.send("POST", "/api/me/email/confirm", { code: codeFor(email) })).status).toBe(403);
    expect(await isConfirmed(id)).toBe(false);

    const newcomer = new Browser(settings);
    const free = fresh("free");
    await newcomer.send("POST", "/api/sign-up/start", { email: free });
    expect((await newcomer.reset(free, codeFor(free))).status).toBe(403);
    expect((await browser.reset(email, codeFor(email))).status).toBe(200);
  });

  it("ends the code when the password or the address changed, the person was suspended, or the account is gone", async () => {
    const ends: Array<(made: Awaited<ReturnType<typeof account>>) => Promise<unknown>> = [
      ({ browser }) => browser.change(OLD, "changed-meanwhile"),
      ({ id }) => db.prepare('UPDATE "user" SET "email" = ? WHERE "id" = ?').bind(fresh("moved"), id).run(),
      ({ id }) => suspend(id),
      ({ browser }) => browser.send("POST", "/api/me/delete", { password: OLD }),
    ];
    for (const end of ends) {
      const made = await account();
      await new Browser().forgot(made.email);
      const code = codeFor(made.email);
      await end(made);
      expect((await new Browser().reset(made.email, code)).status).toBe(403);
    }
  });

  it("works no longer than 15 minutes, and leaves no code behind", async () => {
    const { email } = await account();
    await new Browser().forgot(email);
    await db.prepare("UPDATE studio_sign_up_codes SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    expect((await new Browser().reset(email, codeFor(email))).status).toBe(403);
    await answerForgotten(STUDIO, fresh("other"), "r");
    expect((await db.prepare("SELECT count(*) AS n FROM studio_sign_up_codes WHERE expires_at < '2021'").first<{ n: number }>())!.n).toBe(0);
  });

  it("sends at most six emails an hour to an address, three of them for one asker", async () => {
    const { email } = await account();
    const asked = async (browser: Browser) => (await browser.forgot(email)).status;
    const one = new Browser();
    expect([await asked(one), await asked(one), await asked(one), await asked(one)]).toEqual([202, 202, 202, 429]);
    expect([await asked(new Browser()), await asked(new Browser()), await asked(new Browser()), await asked(new Browser())]).toEqual([202, 202, 202, 429]);
    expect(mails(email)).toHaveLength(6);
  });

  it("counts nothing for an address that is none", async () => {
    const settings = { ...STUDIO, PX_RATE_LIMITS: '{"forgot-password-all":{"limit":1,"windowSeconds":3600}}' } as StudioApiEnv;
    await db.prepare("DELETE FROM px_rate_limits").run();
    for (let i = 0; i < 3; i++) expect((await new Browser(settings).forgot(`junk${i}`)).status).toBe(400);
    expect((await new Browser(settings).forgot(fresh("real"))).status).toBe(202);
    expect((await new Browser(settings).forgot(fresh("real"))).status).toBe(429);
  });

  it("counts addresses under a key made with Studio's own secret", async () => {
    await db.prepare("DELETE FROM px_rate_limits").run();
    const browser = new Browser();
    const email = fresh("counted");
    expect((await browser.forgot(email)).status).toBe(202);
    browser.settings = { ...STUDIO, BETTER_AUTH_SECRET: "another-better-auth-secret-0123456789abcdef" } as StudioApiEnv;
    expect((await browser.forgot(email)).status).toBe(202);
    // The same person and address: with another secret, every counter is another one.
    for (const bucket of ["ip", "asker", "address", "address-day"]) {
      const { results } = await db.prepare("SELECT key FROM px_rate_limits WHERE key LIKE ?").bind(`forgot-password-${bucket}:%`).all();
      expect(results, bucket).toHaveLength(2);
    }
  });

  it("keeps the owner's code good, whatever a stranger asks for and tries", async () => {
    const { email } = await account();
    await new Browser().forgot(email);
    const [code, request] = [codeFor(email), lastRequest];
    const stranger = new Browser();
    await stranger.forgot(email);
    expect((await stranger.reset(email, code)).status).toBe(403);
    for (let i = 0; i < 6; i++) await stranger.reset(email, "00000000");
    expect((await new Browser().reset(email, code, NEW, request)).status).toBe(200);
  });

  it("tells the person also when something after the change fails", async () => {
    const { browser, email } = await account();
    await withToken({ browser });
    await new Browser().forgot(email);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failing = new Proxy(db, {
      get: (target, key) =>
        key === "prepare"
          ? (sql: string) => {
              if (sql.startsWith("SELECT p.project_id FROM projects p JOIN")) throw new Error("no answer");
              return target.prepare(sql);
            }
          : (Reflect.get(target, key) as () => unknown).bind(target),
    });
    expect((await new Browser({ ...STUDIO, STUDIO_DB: failing } as unknown as StudioApiEnv).reset(email, codeFor(email))).status).toBe(200);
    vi.restoreAllMocks();
    expect(mails(email).at(-1)!.subject).toContain("password was changed");
  });

  it("asks for the bot check where it is on, before an address is counted", async () => {
    const { email } = await account();
    const settings = { ...STUDIO, TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET_KEY: "secret" } as StudioApiEnv;
    for (let i = 0; i < 4; i++) expect((await new Browser(settings).forgot(email, { "x-captcha-response": "x" })).json.error.code).toBe("BOT_CHECK_FAILED");
    expect((await new Browser().forgot(email)).status).toBe(202);
  });

  it("is a reset and no sign-up: stopped sign-ups don't stop it, a closed Studio does", async () => {
    const { email } = await account();
    await db.prepare("INSERT INTO studio_switches (name, stopped_at, stopped_by) VALUES ('sign_ups', '2026-01-01', 'op')").run();
    expect((await new Browser().forgot(email)).status).toBe(202);
    const closed = new Browser({ ...STUDIO, PX_STUDIO_CLOSED: "on" } as StudioApiEnv);
    expect([(await closed.forgot(email)).status, (await closed.reset(email, codeFor(email))).status]).toEqual([503, 503]);
    expect((await new Browser().reset(email, codeFor(email))).status).toBe(200);
    await db.prepare("DELETE FROM studio_switches").run();
  });

  it("is offered only where this Studio can send email; elsewhere the page can say whom to ask", async () => {
    const methods = async (settings: StudioApiEnv) => (await new Browser(settings).send("GET", "/api/auth/methods")).json;
    expect(await methods(NO_EMAIL)).toEqual({ social: ["github"] });
    expect(await methods({ ...NO_EMAIL, PX_STUDIO_CONTACT: "help@example.com" } as StudioApiEnv)).toEqual({ social: ["github"], contact: "help@example.com" });
    expect(await methods(STUDIO)).toEqual({ social: ["github"], passwordReset: true });
    expect((await new Browser(NO_EMAIL).forgot(fresh("x"))).json.error.code).toBe("PASSWORD_EMAIL_NOT_SET");
  });

  it("works for somebody who has not accepted the terms, who is asked after the sign-in", async () => {
    const { browser, email } = await account();
    const terms = { ...STUDIO, PX_TERMS_URL: "https://example.com/terms", PX_TERMS_VERSION: "1" } as StudioApiEnv;
    browser.settings = terms;
    expect((await browser.me()).acceptTerms).toBeDefined();
    expect((await browser.forgot(email)).status).toBe(202);
    expect((await browser.reset(email, codeFor(email))).status).toBe(200);
    expect(await browser.signIn(email, NEW)).toBe(200);
    expect((await browser.me()).acceptTerms).toBeDefined();
    expect(["forgot", "reset", "other"].map((path) => WITHOUT_TERMS.test(`POST /api/password/${path}`))).toEqual([true, true, false]);
  });

  it("puts no address and no code in a log", async () => {
    const { email } = await account();
    const lines: unknown[] = [];
    for (const kind of ["log", "info", "warn", "error"] as const) vi.spyOn(console, kind).mockImplementation((...line) => void lines.push(...line));
    const broken = { ...STUDIO, EMAIL: { send: () => Promise.reject(new Error(`no ${email}`)) } } as unknown as StudioApiEnv;
    await new Browser(broken).forgot(email);
    await new Browser().forgot(email);
    await new Browser().reset(email, codeFor(email));
    vi.restoreAllMocks();
    expect(JSON.stringify(lines)).not.toContain(email);
    expect(JSON.stringify(lines)).not.toMatch(/\b\d{8}\b/);
  });
});

describe("an account whose address was never confirmed", () => {
  it("leaves nothing to whoever made it: sessions, agents, GitHub, invitations, sign-ins that have begun", async () => {
    const made = await account({ confirm: false });
    const { org, works } = await withToken(made);
    const invited = await made.browser.send("POST", `/api/orgs/${org}/members`, { email: fresh("friend"), role: "admin" });
    expect(invited.status, invited.text).toBeLessThan(300);
    const now = new Date().toISOString();
    await db
      .prepare(`INSERT INTO "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, '77', 'github', ?, ?, ?)`)
      .bind(crypto.randomUUID(), made.id, now, now)
      .run();
    github = { id: github.id + 1, email: made.email };
    const link = await made.browser.startGithub("link-social");

    const owner = new Browser();
    await owner.forgot(made.email);
    expect(mails(made.email).at(-1)!.text).toContain("never confirmed");
    expect((await owner.reset(made.email, codeFor(made.email))).status).toBe(200);

    expect(await made.browser.me()).toBeNull();
    expect(await works()).toBe(false);
    expect(await isConfirmed(made.id)).toBe(true);
    await made.browser.send("GET", link);
    expect(await count("account", made.id)).toBe(1);
    expect(await db.prepare("SELECT count(*) AS n FROM studio_org_invites WHERE invited_by = ? AND status = 'pending'").bind(made.id).first()).toEqual({
      n: 0,
    });
    const log = await db.prepare("SELECT action, details_json FROM studio_audit_logs WHERE org_id = ? AND action = 'org.mcp_token.revoke'").bind(org).all();
    expect(log.results).toHaveLength(1);
    expect(await owner.signIn(made.email, NEW)).toBe(200);
  });

  it("does not let a link to GitHub that is under way finish after the new password", async () => {
    const made = await account({ confirm: false });
    github = { id: github.id + 1, email: made.email };
    const link = await made.browser.startGithub("link-social");
    const owner = new Browser();
    await owner.forgot(made.email);
    onGithub = async () => {
      onGithub = async () => undefined;
      expect((await owner.reset(made.email, codeFor(made.email))).status).toBe(200);
    };
    await made.browser.send("GET", link);
    expect(await isConfirmed(made.id)).toBe(true);
    expect(await count("account", made.id)).toBe(1);
  });
});

describe("a sign-in with the old password that is under way", () => {
  it("ends without a session", async () => {
    const { email, id } = await account();
    await new Browser().forgot(email);
    const code = codeFor(email);
    // The new password arrives after Better Auth has checked the old one and before it writes the session.
    const { settings, happened } = before(/^insert into "session"/i, async () => expect((await new Browser().reset(email, code)).status).toBe(200));
    expect(await new Browser(settings).signIn(email, OLD)).toBe(401);
    expect(happened()).toBe(true);
    expect(await count("session", id)).toBe(0);
  });
});

/** The database, where `meanwhile` happens once, right before the first statement like `what` runs. */
function before(what: RegExp, meanwhile: () => Promise<unknown>) {
  let waiting = true;
  const statement = (inner: object, sql: string): object =>
    new Proxy(inner, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        if (key === "bind") return (...values: unknown[]) => statement(value.apply(target, values) as object, sql);
        return async (...values: unknown[]) => {
          if (waiting && what.test(sql)) {
            waiting = false;
            await meanwhile();
          }
          return value.apply(target, values);
        };
      },
    });
  const slow = new Proxy(db, {
    get: (target, key) =>
      key === "prepare"
        ? (sql: string) => (what.test(sql) ? statement(target.prepare(sql), sql) : target.prepare(sql))
        : (Reflect.get(target, key) as () => unknown).bind(target),
  });
  return { settings: { ...STUDIO, STUDIO_DB: slow } as unknown as StudioApiEnv, happened: () => !waiting };
}

describe("a request that began before the new password", () => {
  for (const confirm of [true, false])
    it(`can't write another password over it (${confirm ? "confirmed" : "unconfirmed"} address)`, async () => {
      const { browser, email, id } = await account({ confirm });
      await new Browser().forgot(email);
      const { settings, happened } = before(/^update "account"/i, async () => expect((await new Browser().reset(email, codeFor(email))).status).toBe(200));
      browser.settings = settings;
      expect((await browser.change(OLD, "the-strangers-password")).json.code).toBe("PASSWORD_CHANGED");
      expect(happened()).toBe(true);
      expect(await count("session", id)).toBe(0);
      expect(await new Browser().signIn(email, "the-strangers-password")).toBe(401);
      expect(await new Browser().signIn(email, NEW)).toBe(200);
    });

  it("leaves no agent token, invitation or device behind when its body comes late", async () => {
    const made = await account({ confirm: false });
    const { org } = await withToken(made);
    const project = (await db.prepare("SELECT project_id AS p FROM projects WHERE org_id = ?").bind(org).first<{ p: string }>())!.p;
    const { browser: accomplice, id: accompliceId } = await account();
    await db.prepare("INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, 'viewer', '2026-01-01')").bind(org, accompliceId).run();
    expect((await accomplice.send("GET", `/api/orgs/${org}`)).status).toBe(200);
    const late: Array<[string, unknown, string?]> = [
      [`members/${accompliceId}`, { role: "owner" }, "PATCH"],
      ["push/subscriptions", {}],
      ["oauth-clients/google", { clientId: "x", clientSecret: "y" }, "PUT"],
      ["mcp-tokens", { clientName: "Late", projectId: project, scopes: ["read"] }],
      ["members", { email: fresh("late"), role: "admin" }],
    ];
    const cookie = [...made.browser.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const open = late.map(([path, body, method = "POST"]) => {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const answer = Promise.resolve(
        studioApp.fetch(
          new Request(`${ORIGIN}/api/orgs/${org}/${path}`, {
            method,
            headers: { origin: ORIGIN, cookie, "content-type": "application/json", "cf-connecting-ip": "198.51.100.250" },
            body: readable,
            duplex: "half",
          } as RequestInit),
          STUDIO,
        ),
      );
      return {
        answer,
        finish: async () => {
          const writer = writable.getWriter();
          await writer.write(new TextEncoder().encode(JSON.stringify(body)));
          await writer.close();
        },
      };
    });
    // Long enough for both to have asked for the session.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await new Browser().forgot(made.email);
    expect((await new Browser().reset(made.email, codeFor(made.email))).status).toBe(200);
    const statuses = [];
    for (const { answer, finish } of open) statuses.push((await Promise.all([answer, finish()]))[0].status);
    expect(statuses).toEqual([401, 401, 401, 401, 401]);
    expect(await db.prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ?").bind(org, accompliceId).first()).toEqual({
      role: "viewer",
    });
    const left = await db
      .prepare(
        `SELECT (SELECT count(*) FROM studio_mcp_tokens WHERE org_id = ?1 AND revoked_at IS NULL) AS tokens,
           (SELECT count(*) FROM studio_org_invites WHERE org_id = ?1 AND status = 'pending') AS invites`,
      )
      .bind(org)
      .first();
    expect(left).toEqual({ tokens: 0, invites: 0 });
  });
});

describe("a request that is being written while the new password comes", () => {
  it("gives no token, no invitation and no role", async () => {
    const late = async (what: RegExp, send: (browser: Browser, org: string, project: string, other: string) => Promise<{ status: number }>) => {
      const made = await account({ confirm: false });
      const { org } = await withToken(made);
      const other = await account();
      await db.prepare("INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, 'viewer', '2026-01-01')").bind(org, other.id).run();
      const project = (await db.prepare("SELECT project_id AS p FROM projects WHERE org_id = ?").bind(org).first<{ p: string }>())!.p;
      await new Browser().forgot(made.email);
      const { settings, happened } = before(what, async () => expect((await new Browser().reset(made.email, codeFor(made.email))).status).toBe(200));
      made.browser.settings = settings;
      const { status } = await send(made.browser, org, project, other.id);
      expect(happened(), String(what)).toBe(true);
      const left = await db
        .prepare(
          `SELECT (SELECT count(*) FROM studio_mcp_tokens WHERE org_id = ?1 AND revoked_at IS NULL) AS tokens,
             (SELECT count(*) FROM studio_org_invites WHERE org_id = ?1 AND status = 'pending') AS invites,
             (SELECT role FROM studio_org_members WHERE org_id = ?1 AND user_id = ?2) AS role`,
        )
        .bind(org, other.id)
        .first();
      expect(left).toEqual({ tokens: 0, invites: 0, role: "viewer" });
      return status;
    };
    const token = await late(/select org_id from projects where project_id/i, (browser, org, projectId) =>
      browser.send("POST", `/api/orgs/${org}/mcp-tokens`, { clientName: "Late", projectId, scopes: ["read"] }),
    );
    const invite = await late(/update studio_org_invites set role/i, (browser, org) =>
      browser.send("POST", `/api/orgs/${org}/members`, { email: fresh("late"), role: "admin" }),
    );
    const role = await late(/update studio_org_members set role/i, (browser, org, _, other) =>
      browser.send("PATCH", `/api/orgs/${org}/members/${other}`, { role: "owner" }),
    );
    expect([token, invite].every((status) => status === 403)).toBe(true);
    expect(role).toBeGreaterThanOrEqual(400);
  });
});

describe("a request with a large body", () => {
  /** Sends up to `mib` MiB, one at a time, and counts what was taken. */
  const upload = async (mib: number, headers: Record<string, string>, path = "/api/orgs") => {
    const part = new Uint8Array(1024 * 1024).fill(32);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === mib) return controller.close();
        sent += 1;
        controller.enqueue(part);
      },
    });
    const request = new Request(ORIGIN + path, { method: "POST", headers: { origin: ORIGIN, ...headers }, body, duplex: "half" } as RequestInit);
    const res = await studioApp.fetch(request, STUDIO);
    const answer = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
    return { status: res.status, code: answer?.error?.code, sent };
  };
  const IMPORT = "/api/projects/some-project/import";
  const cookieOf = (browser: Browser) => [...browser.jar].map(([k, v]) => `${k}=${v}`).join("; ");

  it("is read for 1 MiB when nobody known sends it", async () => {
    const strangers: Array<Record<string, string>> = [
      { cookie: "a=b" },
      { cookie: "better-auth.session_token=made-up.sig" },
      { authorization: "Bearer pxmcp_made_up" },
    ];
    for (const headers of strangers) {
      for (const [path, ...refusal] of [
        ["/api/orgs", 413, "REQUEST_TOO_LARGE"],
        [IMPORT, 401, "UNAUTHORIZED"],
        [IMPORT.replace("/api", "/%61pi"), 401, "UNAUTHORIZED"],
        ["/mcp", 401, "UNAUTHORIZED"],
      ] as const) {
        const answer = await upload(64, headers, path);
        expect([answer.status, answer.code], `${path} ${JSON.stringify(headers)}`).toEqual(refusal);
        expect(answer.sent).toBeLessThan(5);
      }
    }
  });

  it("is read for 1 MiB on a route that needs no more, also when somebody signed in sends it", async () => {
    const { browser } = await account();
    const cookie = cookieOf(browser);
    for (const path of ["/api/orgs", "/%61pi/orgs", `${IMPORT}/more`, "/api/projects/some-project/revert"]) {
      const tooMuch = await upload(64, { cookie }, path);
      expect([tooMuch.status, tooMuch.code], path).toEqual([413, "REQUEST_TOO_LARGE"]);
      expect(tooMuch.sent, path).toBeLessThan(5);
    }
    const name = `Big ${crypto.randomUUID().slice(0, 8)}`;
    const made = await browser.send("POST", "/api/orgs", { name, padding: "x".repeat(1000 * 1024) });
    expect([made.status, made.json.name]).toEqual([201, name]);
  });

  it("is read for 32 MiB where a project or an API is imported, from somebody signed in, and arrives whole below that", async () => {
    const made = await account();
    const { browser } = made;
    const { org, projectId, bearer } = await withToken(made);
    const cookie = cookieOf(browser);
    const tooMuch = await upload(64, { cookie }, IMPORT);
    expect([tooMuch.status, tooMuch.code]).toEqual([413, "REQUEST_TOO_LARGE"]);
    expect(tooMuch.sent).toBeLessThan(40);
    for (const start of ["/api", "/%61pi"]) {
      const project = `${start}/projects/${projectId}`;
      // The route reads it and finds no JSON: only spaces.
      const read = await upload(3, { cookie, "content-type": "application/json", "x-org-id": org }, `${project}/import`);
      expect([read.status, read.code, read.sent], start).toEqual([422, "VALIDATION_FAILED", 3]);
      const file = (await browser.send("GET", `${project}/export`)).json;
      const body = JSON.stringify({ mode: "replace", bundle: file }) + " ".repeat(3 * 1024 * 1024);
      const headers = { origin: ORIGIN, cookie, "content-type": "application/json", "x-org-id": org };
      const imported = await studioApp.fetch(new Request(`${ORIGIN}${project}/import`, { method: "POST", headers, body }), STUDIO);
      expect([imported.status, await imported.json()], start).toEqual([200, expect.objectContaining({ mode: "apply", project: projectId })]);
    }
    const steps = `/api/projects/${projectId}/workflows/wf`;
    for (const path of [
      `${steps}/runs`,
      `${steps}/run`,
      `/api/projects/${projectId}/runs/r/rerun`,
      `${steps}/nodes/n/test-step`,
      `${steps}/nodes/n/pin`,
      `/api/projects/${projectId}/environments/preview/data/seed`,
      `/api/projects/${projectId}/environments/preview/plan`,
      `/api/projects/${projectId}/environments/preview/deploy`,
      `/api/projects/${projectId}/environments/preview/promote`,
    ]) {
      const answer = await upload(3, { cookie, "content-type": "application/json", "x-org-id": org }, path);
      expect([answer.sent, answer.code === "REQUEST_TOO_LARGE"], path).toEqual([3, false]);
    }
    const viaMcp = { jsonrpc: "2.0", id: 1, method: "tools/list", padding: "x".repeat(3 * 1024 * 1024) };
    const listed = await new Browser().send("POST", "/mcp", viaMcp, bearer);
    expect([listed.status, listed.json.result.tools.length > 0]).toEqual([200, true]);
  });

  it("goes to a webhook's own check, whatever its Authorization says", async () => {
    for (const start of ["/api", "/%61pi"]) {
      const answer = await upload(3, { authorization: "Basic c29tZWJvZHk6ZWxzZQ==" }, `${start}/projects/no-such-project/telemetry/webhook`);
      expect(answer.status, start).toBeGreaterThanOrEqual(400);
      expect(["UNAUTHORIZED", "REQUEST_TOO_LARGE"], start).not.toContain(answer.code);
    }
  });

  it("from another site is refused however the address is written", async () => {
    const { browser } = await account();
    const headers = { cookie: cookieOf(browser), origin: "https://elsewhere.example" };
    for (const path of ["/api/orgs", "/%61pi/orgs", "/%61pi/projects/some-project/import"]) {
      const answer = await upload(0, headers, path);
      expect([answer.status, answer.code], path).toEqual([403, "CSRF_ORIGIN_MISMATCH"]);
    }
  });
});

describe("changing the password", () => {
  it("tells the person also when the clean-up after it fails", async () => {
    const { browser, email } = await account();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    browser.settings = before(/^delete from studio_push_sends/i, () => Promise.reject(new Error("no answer"))).settings;
    expect((await browser.change(OLD)).status).toBe(200);
    vi.restoreAllMocks();
    expect(mails(email)).toHaveLength(1);
    expect(await new Browser().signIn(email, NEW)).toBe(200);
  });

  it("needs the present one, ends the other sessions whatever the page sends, and tells the person", async () => {
    const { browser, email, id } = await account();
    const other = new Browser();
    await other.signIn(email, OLD);
    expect((await browser.change("not-the-password")).json.code).toBe("INVALID_PASSWORD");
    expect(await other.me()).not.toBeNull();
    expect(mails(email)).toHaveLength(0);
    const before = new Map(browser.jar);
    expect((await browser.change(OLD, NEW, { revokeOtherSessions: false })).status).toBe(200);
    expect(await browser.me()).not.toBeNull();
    expect(await other.me()).toBeNull();
    // This browser got a new session: a copy of the old one is worth nothing either.
    const copy = new Browser();
    copy.jar = before;
    expect(await copy.me()).toBeNull();
    expect(await count("session", id)).toBe(1);
    expect(mails(email).map((mail) => mail.subject)).toEqual(["Your Tangebricks Studio password was changed"]);
    expect(await other.signIn(email, OLD)).toBe(401);
    expect(await other.signIn(email, NEW)).toBe(200);
  });

  it("gives no password to an account without one", async () => {
    const browser = new Browser();
    await browser.github(fresh("gh"));
    expect((await browser.send("GET", "/api/me/account")).json.hasPassword).toBe(false);
    expect((await browser.change(OLD)).status).toBe(400);
  });

  it("is refused to a suspended person, to nobody in particular, and after too many tries", async () => {
    const { browser, id } = await account();
    const limited = { ...STUDIO, PX_RATE_LIMITS: '{"change-password":{"limit":2,"windowSeconds":3600}}' } as StudioApiEnv;
    browser.settings = limited;
    const tries = [];
    for (let i = 0; i < 3; i++) tries.push((await browser.change("not-the-password")).status);
    expect(tries.slice(0, 2)).toEqual([400, 400]);
    expect(tries[2]).toBe(429);
    await suspend(id);
    expect((await browser.change(OLD)).status).toBe(401);
    expect((await new Browser().change(OLD)).status).toBe(401);
  });

  it("is refused to an agent", async () => {
    const { browser } = await account();
    const { bearer } = await withToken({ browser });
    expect((await new Browser().change(OLD, NEW, {}, bearer)).status).toBe(401);
  });
});
