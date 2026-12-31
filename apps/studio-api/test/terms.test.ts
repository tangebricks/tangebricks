import { env as workerEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "../src/blueprint-do.ts";
import { app as studioApp } from "../src/index.ts";
import { WITHOUT_TERMS, termsSettings } from "../src/terms.ts";
import { before } from "./before-statement.ts";

// Story 16.9: the terms of a Studio that is run for others are accepted before anything is changed, whichever way the account
// was made, and that is recorded. Without the settings nothing is asked.

const ORIGIN = "https://studio.example.com";
const PASSWORD = "correct-horse-battery";
const db = (workerEnv as unknown as { STUDIO_DB: D1Like }).STUDIO_DB;
const PLAIN = {
  ...(workerEnv as unknown as StudioApiEnv),
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  GITHUB_CLIENT_ID: "gh",
  GITHUB_CLIENT_SECRET: "gh-secret",
} as StudioApiEnv;
const outbox: Array<{ to: string; text: string }> = [];
const V1 = {
  ...PLAIN,
  PX_TERMS_URL: "https://example.com/terms",
  PX_TERMS_VERSION: "2027-01",
  PX_PRIVACY_URL: "https://example.com/privacy",
  PX_LEAST_AGE: "16",
};
const V2 = { ...V1, PX_TERMS_VERSION: "2027-02" };
const WRONG = { ...V1, PX_TERMS_VERSION: "" };
const TERMS = { url: V1.PX_TERMS_URL, version: "2027-01", leastAge: 16, privacyUrl: V1.PX_PRIVACY_URL };

let n = 0;
let github = { id: 5000, email: "", verified: true };
const fresh = (who: string) => `${who}-${++n}@terms.example.com`;

class Browser {
  jar = new Map<string, string>();
  ip = `198.51.100.${++n % 250}`;
  settings: StudioApiEnv;
  constructor(settings: StudioApiEnv) {
    this.settings = settings;
  }
  async send(method: string, path: string, body?: unknown, more: Record<string, string> = {}) {
    const cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const headers = {
      origin: ORIGIN,
      "cf-connecting-ip": this.ip,
      ...(cookie ? { cookie } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
      ...more,
    };
    const res = await studioApp.fetch(
      new Request(ORIGIN + path, { method, headers, redirect: "manual", ...(body ? { body: JSON.stringify(body) } : {}) }),
      this.settings,
    );
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (value) this.jar.set(name, value);
      else this.jar.delete(name);
    }
    const text = await res.text();
    return { status: res.status, json: /^[[{]/.test(text) ? JSON.parse(text) : null, location: res.headers.get("location") };
  }
  signUp = (email: string, version?: string, path = "/api/auth/sign-up/email", more = {}) =>
    this.send("POST", path, { email, password: PASSWORD, name: "Someone" }, { ...(version ? { "x-terms-accepted": version } : {}), ...more });
  signIn = (email: string) => this.send("POST", "/api/auth/sign-in/email", { email, password: PASSWORD });
  async github(email: string, verified = true) {
    github = { id: github.id + 1, email, verified };
    const begin = await this.send("POST", "/api/auth/sign-in/social", { provider: "github", callbackURL: "/home", errorCallbackURL: "/sign-in" });
    return this.send("GET", `/api/auth/callback/github?code=abc&state=${new URL(begin.json.url).searchParams.get("state")}`);
  }
  me = async () => (await this.send("GET", "/api/auth/me")).json?.user ?? null;
  newOrg = () => this.send("POST", "/api/orgs", { name: `Acme ${++n}` });
  accept = (version: unknown) => this.send("POST", "/api/me/terms", { version });
}
const rows = async (userId: string) =>
  (
    await db
      .prepare("SELECT version, accepted_at AS at FROM studio_terms_acceptances WHERE user_id = ? ORDER BY version")
      .bind(userId)
      .all<{ version: string; at: string }>()
  ).results ?? [];
const users = async (email: string) => (await db.prepare('SELECT count(*) AS n FROM "user" WHERE "email" = ?').bind(email).first<{ n: number }>())!.n;

/** Somebody whose account is older than the setting. */
async function older(settings: StudioApiEnv = V1) {
  const browser = new Browser(PLAIN);
  const email = fresh("older");
  expect((await browser.signUp(email)).status).toBe(200);
  const id = (await browser.me()).id as string;
  browser.settings = settings;
  return { browser, email, id };
}

beforeEach(() => {
  outbox.length = 0;
  vi.stubGlobal("fetch", async (input: Request | string | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("login/oauth/access_token")) return Response.json({ access_token: "gho_x", token_type: "bearer", scope: "user:email" });
    if (url.endsWith("api.github.com/user")) return Response.json({ id: github.id, login: "x", name: "X", email: github.email });
    if (url.endsWith("api.github.com/user/emails")) return Response.json([{ email: github.email, primary: true, verified: github.verified }]);
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("the settings", () => {
  it("ask for nothing when none is set", async () => {
    const browser = new Browser(PLAIN);
    expect((await browser.send("GET", "/api/auth/methods")).json).toEqual({ social: ["github"] });
    expect((await browser.signUp(fresh("plain"))).status).toBe(200);
    const me = await browser.me();
    expect(me.acceptTerms).toBeUndefined();
    expect((await browser.newOrg()).status).toBe(201);
    expect((await browser.accept("x")).json).toEqual({ ok: true, needed: false });
    expect(await rows(me.id)).toEqual([]);
  });

  it("only link the privacy policy when that is all there is", async () => {
    const browser = new Browser({ ...PLAIN, PX_PRIVACY_URL: V1.PX_PRIVACY_URL });
    expect((await browser.send("GET", "/api/auth/methods")).json).toEqual({ social: ["github"], privacyUrl: V1.PX_PRIVACY_URL });
    expect((await browser.signUp(fresh("policy"))).status).toBe(200);
    expect((await browser.newOrg()).status).toBe(201);
  });

  it("are wrong when half is missing or a value cannot be used", () => {
    for (const change of [
      { PX_TERMS_VERSION: " " },
      { PX_TERMS_URL: undefined },
      { PX_TERMS_URL: "javascript:alert(1)" },
      { PX_TERMS_URL: "http://example.com/terms" },
      { PX_TERMS_URL: "https:example.com/terms" },
      { PX_PRIVACY_URL: "example.com" },
      { PX_LEAST_AGE: "sixteen" },
      { PX_LEAST_AGE: "0" },
      { PX_TERMS_VERSION: "über" },
    ])
      expect(termsSettings({ ...V1, ...change }), JSON.stringify(change)).toMatchObject({ state: "wrong" });
    expect(termsSettings({ PX_LEAST_AGE: "16" }).state).toBe("wrong");
    expect(termsSettings({ PX_TERMS_URL: "", PX_TERMS_VERSION: " " }).state).toBe("off");
    expect(termsSettings(V1)).toMatchObject({ state: "on", terms: TERMS });
  });

  it("let nobody new in while they are wrong, and leave the others alone", async () => {
    const email = fresh("wrong");
    for (const path of ["/api/auth/sign-up/email", "/api/auth/signup"])
      expect(JSON.stringify((await new Browser(WRONG).signUp(email, "2027-01", path)).json), path).toContain("TERMS_NOT_SET_UP");
    expect((await new Browser(WRONG).github(email)).location).toMatch(/^\/sign-in\?error=TERMS_NOT_SET_UP(&|$)/);
    expect(await users(email)).toBe(0);
    const { browser } = await older(WRONG);
    expect((await browser.me()).acceptTerms).toBeUndefined();
    expect((await browser.newOrg()).status).toBe(201);
  });
});

it("wrong settings answer the same for a GitHub address nobody confirmed, with an account or without", async () => {
  const { email } = await older();
  const settings = { ...WRONG, PX_VERIFIED_EMAIL: "required" };
  const answers = [];
  for (const address of [email, fresh("nobody")]) answers.push((await new Browser(settings).github(address, false)).location);
  expect(answers[0]).toMatch(/^\/sign-in\?error=account_not_linked(&|$)/);
  expect(answers[1]).toBe(answers[0]);
});

describe("a sign-up", () => {
  it("is refused without the version the page showed, and recorded with it", async () => {
    expect((await new Browser(V1).send("GET", "/api/auth/methods")).json).toEqual({ social: ["github"], terms: TERMS, privacyUrl: V1.PX_PRIVACY_URL });
    for (const path of ["/api/auth/sign-up/email", "/api/auth/signup"]) {
      const email = fresh("new");
      for (const version of [undefined, "2026-12", "true"])
        expect(JSON.stringify((await new Browser(V1).signUp(email, version, path)).json), `${path} ${version}`).toContain("TERMS_NOT_ACCEPTED");
      expect(await users(email)).toBe(0);
      const browser = new Browser(V1);
      const since = new Date().toISOString();
      expect((await browser.signUp(email, "2027-01", path)).status).toBeLessThan(300);
      const me = await browser.me();
      expect(me.acceptTerms).toBeUndefined();
      const [row, ...more] = await rows(me.id);
      expect(more).toEqual([]);
      expect(row!.version).toBe("2027-01");
      expect(row!.at >= since && row!.at <= new Date().toISOString()).toBe(true);
      expect((await browser.newOrg()).status).toBe(201);
    }
  });

  it("answers the same for an address that has an account, and records nothing for it", async () => {
    const { email, id } = await older();
    expect((await new Browser(V1).signUp(email)).json).toEqual((await new Browser(V1).signUp(fresh("nobody"))).json);
    expect((await new Browser(V1).signUp(email, "2027-01")).status).toBe(422);
    expect(await rows(id)).toEqual([]);
  });

  it("does not use up the emailed code when the box was not ticked", async () => {
    const settings = {
      ...V1,
      PX_VERIFIED_EMAIL: "required",
      PX_EMAIL_FROM: "studio@example.com",
      EMAIL: { send: async (mail: { to: string; text: string }) => void outbox.push(mail) },
    } as StudioApiEnv;
    const browser = new Browser(settings);
    const email = fresh("code");
    await browser.send("POST", "/api/sign-up/start", { email });
    const code = { "x-sign-up-code": /\b\d{8}\b/.exec(outbox.at(-1)!.text)![0] };
    expect((await browser.signUp(email, undefined, undefined, code)).json.code).toBe("TERMS_NOT_ACCEPTED");
    expect((await browser.signUp(email, "2027-01", undefined, code)).status).toBe(200);
    expect(await rows((await browser.me()).id)).toHaveLength(1);
  });

  it("goes through when the row cannot be written, and asks once more", async () => {
    const failing = before(/^INSERT OR IGNORE INTO studio_terms_acceptances/, async () => {
      throw new Error("the database is away");
    });
    const browser = new Browser({ ...V1, STUDIO_DB: failing.STUDIO_DB });
    expect((await browser.signUp(fresh("late"), "2027-01")).status).toBe(200);
    browser.settings = V1;
    expect((await browser.me()).acceptTerms).toEqual(TERMS);
  });

  it("with GitHub makes an account that can do nothing until its person accepts", async () => {
    const browser = new Browser(V1);
    expect((await browser.github(fresh("gh"))).location).toBe("/home");
    const me = await browser.me();
    expect(me.acceptTerms).toEqual(TERMS);
    expect(await rows(me.id)).toEqual([]);
    expect((await browser.newOrg()).json.error.code).toBe("TERMS_NOT_ACCEPTED");
    expect((await browser.accept("2027-01")).json).toEqual({ ok: true });
    expect((await browser.me()).acceptTerms).toBeUndefined();
    expect((await browser.newOrg()).status).toBe(201);
  });
});

describe("somebody who has an account", () => {
  it("is asked at the next visit, and once more for a new version", async () => {
    const { browser, id, email } = await older();
    expect((await browser.me()).acceptTerms).toEqual(TERMS);
    expect((await browser.accept("2027-01")).status).toBe(200);
    const [first] = await rows(id);
    expect((await browser.accept("2027-01")).status).toBe(200);
    expect(await rows(id)).toEqual([first]);
    expect((await browser.newOrg()).status).toBe(201);

    browser.settings = V2;
    expect((await browser.me()).acceptTerms.version).toBe("2027-02");
    expect((await browser.newOrg()).json.error.code).toBe("TERMS_NOT_ACCEPTED");
    // A page that still shows the old ones cannot accept the new ones.
    expect((await browser.accept("2027-01")).status).toBe(409);
    expect((await browser.accept(undefined)).status).toBe(400);
    expect((await browser.accept("2027-02")).status).toBe(200);
    expect((await rows(id)).map((row) => row.version)).toEqual(["2027-01", "2027-02"]);
    // Signing in again asks nothing.
    const again = new Browser(V2);
    expect((await again.signIn(email)).status).toBe(200);
    expect((await again.me()).acceptTerms).toBeUndefined();
  });

  it("changes nothing without accepting, on any route, and can read, download, take away and leave", async () => {
    const { browser, id } = await older(PLAIN);
    const org = (await browser.newOrg()).json.id as string;
    const project = `terms-${n}`;
    expect((await browser.send("POST", `/api/orgs/${org}/projects`, { project })).status).toBe(201);
    browser.settings = V1;

    for (const [method, path] of [
      ["POST", `/api/projects/${project}/ops`],
      ["PATCH", `/api/projects/${project}`],
      ["POST", `/api/projects/${project}/sandbox/deploy`],
      ["POST", `/api/orgs/${org}/mcp-tokens`],
      ["POST", `/api/orgs/${org}/members`],
      ["PUT", `/api/projects/${project}/settings/retention`],
      ["DELETE", `/api/projects/${project}/secrets/x`],
      ["GET", `/api/connections/oauth/slack/start`],
      ["POST", "/mcp"],
      ["POST", "/api/auth/update-user"],
      ["POST", "/api/auth/link-social"],
    ] as const)
      expect((await browser.send(method, path, method === "GET" ? undefined : { a: 1 })).json?.error?.code, `${method} ${path}`).toBe("TERMS_NOT_ACCEPTED");

    expect((await browser.send("GET", `/api/projects/${project}`)).status).toBe(200);
    expect((await browser.send("GET", "/api/me/export")).status).toBe(200);
    expect((await browser.send("DELETE", `/api/projects/${project}`, { confirmProject: project })).status).toBeLessThan(300);
    expect((await browser.send("DELETE", `/api/orgs/${org}`)).status).toBeLessThan(300);
    expect((await browser.send("POST", "/api/auth/logout")).status).toBe(200);
    expect(await browser.me()).toBeNull();
    expect(await rows(id)).toEqual([]);
  });

  it("can delete the account without accepting, and what was accepted goes with it", async () => {
    const { browser, id } = await older();
    await browser.accept("2027-01");
    const file = (await browser.send("GET", "/api/me/export")).json;
    expect(JSON.stringify(file)).toContain('"2027-01"');
    browser.settings = V2;
    expect((await browser.send("POST", "/api/me/delete", { password: PASSWORD })).status).toBeLessThan(300);
    expect(await rows(id)).toEqual([]);
  });

  it("can hand over an organization, and then delete the account, without accepting", async () => {
    const { browser, id } = await older(PLAIN);
    const other = await older(PLAIN);
    const org = (await browser.newOrg()).json.id as string;
    const { invite } = (await browser.send("POST", `/api/orgs/${org}/members`, { email: other.email, role: "admin" })).json;
    expect((await other.browser.send("POST", `/api/me/invites/${invite.id}/accept`, { expectedRole: "admin" })).status).toBe(200);
    browser.settings = V1;
    const leave = () => browser.send("POST", "/api/me/delete", { password: PASSWORD });
    expect((await leave()).status).toBe(409);
    expect((await browser.send("PATCH", `/api/orgs/${org}/members/${other.id}`, { role: "owner" })).status).toBe(200);
    expect((await leave()).status).toBeLessThan(300);
    expect(await db.prepare('SELECT 1 AS n FROM "user" WHERE "id" = ?').bind(id).first()).toBeNull();
  });

  it("keeps their agents working, and an agent accepts nothing", async () => {
    const { browser } = await older(PLAIN);
    const org = (await browser.newOrg()).json.id as string;
    const project = `agents-${n}`;
    expect((await browser.send("POST", `/api/orgs/${org}/projects`, { project })).status).toBe(201);
    const made = await browser.send("POST", `/api/orgs/${org}/mcp-tokens`, { clientName: "agent", projectId: project, scopes: ["read", "edit"] });
    expect(made.status).toBe(201);
    const agent = new Browser(V1);
    const bearer = { authorization: `Bearer ${made.json.token}` };
    browser.settings = V1;
    expect((await browser.newOrg()).json.error.code).toBe("TERMS_NOT_ACCEPTED");
    expect((await agent.send("GET", `/api/projects/${project}`, undefined, bearer)).status).toBe(200);
    // Refused by the route itself, for what was sent, and so past the terms.
    expect((await agent.send("POST", `/api/projects/${project}/ops`, { ops: "none" }, bearer)).json.error.code).toBe("VALIDATION_FAILED");
    expect((await agent.send("POST", "/api/me/terms", { version: "2027-01" }, bearer)).status).toBe(403);
    expect((await new Browser(V1).accept("2027-01")).status).toBe(401);
  });

  it("is never asked as an operator", async () => {
    const { browser, id } = await older();
    browser.settings = { ...V1, PX_PLATFORM_OPERATORS: id };
    expect((await browser.me()).acceptTerms).toBeUndefined();
    expect((await browser.newOrg()).status).toBe(201);
    expect((await browser.send("GET", "/api/admin/sign-up")).json.settings.terms).toBe("on");
    browser.settings = { ...WRONG, PX_PLATFORM_OPERATORS: id };
    expect((await browser.send("GET", "/api/admin/sign-up")).json.settings.terms).toBe("wrong");
  });
});

it("names each route that needs no acceptance, and none that looks like one", () => {
  for (const open of [
    "POST /api/me/delete",
    "POST /api/me/email/start",
    "POST /api/me/invites/i/decline",
    "POST /api/auth/logout",
    "POST /api/auth/sign-out",
    "POST /api/auth/sign-in/social",
    "POST /api/auth/change-password",
    "POST /api/auth/revoke-other-sessions",
    "DELETE /api/orgs/o1",
    "DELETE /api/orgs/o1/mcp-tokens/t",
    "PATCH /api/orgs/o1/members/u",
  ])
    expect(WITHOUT_TERMS.test(open), open).toBe(true);
  for (const closed of [
    "POST /api/auth/update-user",
    "POST /api/auth/unlink-account",
    "POST /api/orgs",
    "POST /api/orgs/o1/members",
    "PATCH /api/orgs/o1/mcp-tokens/t",
    "POST /api/projects/api/me/delete",
    "DELETE /api/projects/p/secrets/s",
    "POST /api/me/invites/i/accept",
  ])
    expect(WITHOUT_TERMS.test(closed), closed).toBe(false);
});
