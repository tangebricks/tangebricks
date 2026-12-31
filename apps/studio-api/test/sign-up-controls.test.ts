import { env as workerEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "../src/blueprint-do.ts";
import { app as studioApp } from "../src/index.ts";

// Story 16.7: sign-up controls. With no setting everything is as before; with them, an uninvited person can only join the
// waiting list, whichever way they come in.

const ORIGIN = "https://studio.example.com";
const PASSWORD = "correct-horse-battery";
const db = (workerEnv as unknown as { STUDIO_DB: D1Like }).STUDIO_DB;
const PLAIN = {
  ...(workerEnv as unknown as StudioApiEnv),
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  GITHUB_CLIENT_ID: "gh",
  GITHUB_CLIENT_SECRET: "gh-secret",
} as StudioApiEnv;
const outbox: Array<{ to: string; subject: string; text: string }> = [];
const EMAIL = { send: async (mail: { to: string; subject: string; text: string }) => void outbox.push(mail) };
const INVITE_ONLY = { ...PLAIN, PX_SIGN_UP_MODE: "invite-only", PX_EMAIL_FROM: "studio@example.com", EMAIL } as StudioApiEnv;
const VERIFIED = { ...PLAIN, PX_VERIFIED_EMAIL: "required", PX_EMAIL_FROM: "studio@example.com", EMAIL } as StudioApiEnv;

let ip = 0;
class Browser {
  jar = new Map<string, string>();
  ip = `203.0.113.${++ip}`;
  settings: StudioApiEnv;
  constructor(settings: StudioApiEnv) {
    this.settings = settings;
  }
  async send(method: string, path: string, body?: unknown, more: Record<string, string> = {}, settings = this.settings) {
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
      settings,
    );
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (value) this.jar.set(name, value);
      else this.jar.delete(name);
    }
    const text = await res.text();
    return { status: res.status, text, json: /^[[{]/.test(text) ? JSON.parse(text) : null, location: res.headers.get("location") };
  }
  start = (email: string, more = {}) => this.send("POST", "/api/sign-up/start", { email }, more);
  signUp = (email: string, code?: string, path = "/api/auth/sign-up/email") =>
    this.send("POST", path, { email, password: PASSWORD, name: "Someone" }, code ? { "x-sign-up-code": code } : {});
  async github(email: string) {
    github = { id: github.id + 1, email };
    const begin = await this.send("POST", "/api/auth/sign-in/social", { provider: "github", callbackURL: "/home", errorCallbackURL: "/sign-in" });
    return this.send("GET", `/api/auth/callback/github?code=abc&state=${new URL(begin.json.url).searchParams.get("state")}`);
  }
  me = async () => (await this.send("GET", "/api/auth/me")).json?.user ?? null;
}

let github = { id: 100, email: "" };
let botAnswer: object = {};
let n = 0;
const fresh = (who: string) => `${who}-${++n}@example.com`;
const codeFor = (email: string) => /\b\d{8}\b/.exec(outbox.filter((m) => m.to === email).at(-1)?.text ?? "")?.[0];
const users = async (email: string) => (await db.prepare('SELECT count(*) AS n FROM "user" WHERE "email" = ?').bind(email).first<{ n: number }>())!.n;
const listed = async (email: string) =>
  (await db.prepare("SELECT state FROM studio_sign_up_list WHERE email = ?").bind(email).first<{ state: string }>())?.state ?? null;

async function account(email = fresh("person"), settings = PLAIN) {
  const browser = new Browser(PLAIN);
  expect((await browser.signUp(email)).status).toBe(200);
  const id = (await browser.me()).id as string;
  browser.settings = settings;
  return { browser, email, id };
}
async function operator(settings = INVITE_ONLY) {
  const made = await account(fresh("operator"));
  await db.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(made.id).run();
  made.browser.settings = { ...settings, PX_PLATFORM_OPERATORS: made.id };
  return made;
}

beforeEach(() => {
  outbox.length = 0;
  vi.stubGlobal("fetch", async (input: Request | string | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("login/oauth/access_token")) return Response.json({ access_token: "gho_x", token_type: "bearer", scope: "user:email" });
    if (url.endsWith("api.github.com/user")) return Response.json({ id: github.id, login: "x", name: "X", email: github.email });
    if (url.endsWith("api.github.com/user/emails"))
      return Response.json([{ email: github.email, primary: true, verified: !github.email.startsWith("unverified") }]);
    if (url.includes("turnstile/v0/siteverify")) return Response.json(botAnswer);
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await db.prepare("DELETE FROM studio_switches").run();
});

describe("with no setting", () => {
  it("signs up as before: at once, with no code, no email and nothing in the new tables", async () => {
    const { browser, id } = await account();
    expect((await browser.send("GET", "/api/auth/methods")).json).toEqual({ social: ["github"] });
    expect(Object.keys(await browser.me()).toSorted()).toEqual(["displayName", "email", "id", "name"]);
    expect((await browser.send("POST", "/api/orgs", { name: "Acme" })).status).toBe(201);
    expect((await browser.start(fresh("x"))).status).toBe(404);
    const github = new Browser(PLAIN);
    expect((await github.github(fresh("gh"))).location).toBe("/home");
    const row = await db.prepare('SELECT "emailVerified" AS v FROM "user" WHERE "id" = ?').bind(id).first<{ v: number }>();
    expect(Boolean(row!.v)).toBe(false);
    for (const table of ["studio_sign_up_list", "studio_sign_up_codes", "studio_switches"])
      expect((await db.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())!.n, table).toBe(0);
    expect(outbox).toEqual([]);
  });

  it("adds the tables to a database that was made without them, and keeps what is in it", async () => {
    const { browser, email } = await account();
    for (const table of ["studio_sign_up_list", "studio_sign_up_codes", "studio_switches"]) await db.prepare(`DROP TABLE ${table}`).run();
    expect((await browser.me()).email).toBe(email);
    expect(await listed(email)).toBeNull();
    expect(await db.prepare("SELECT count(*) AS n FROM studio_switches").first()).toEqual({ n: 0 });
  });
});

describe("invite-only", () => {
  it("puts an uninvited person on the waiting list, whichever way they come in", async () => {
    const browser = new Browser(INVITE_ONLY);
    const email = fresh("uninvited");
    expect((await browser.start(email.toUpperCase())).status).toBe(202);
    expect(await listed(email)).toBe("waiting");
    expect(outbox).toEqual([]);
    for (const path of ["/api/auth/sign-up/email", "/api/auth/signup"])
      for (const code of [undefined, "12345678"])
        expect((await browser.signUp(email, code, path)).json, path).toMatchObject(
          path.endsWith("up") ? { error: { code: "SIGN_UP_CODE_WRONG" } } : { code: "SIGN_UP_CODE_WRONG" },
        );

    const viaGitHub = fresh("gh-uninvited");
    expect((await browser.github(viaGitHub)).location).toMatch(/^\/sign-in\?error=ON_THE_WAITING_LIST(&|$)/);
    expect(await listed(viaGitHub)).toBe("waiting");
    expect(await browser.me()).toBeNull();
    expect((await users(email)) + (await users(viaGitHub))).toBe(0);
  });

  it("answers the same for an invited, an unknown and a known address", async () => {
    const op = await operator();
    const { email: known } = await account();
    const invited = fresh("invited");
    await op.browser.send("POST", "/api/admin/sign-up/invite", { email: invited });
    outbox.length = 0;
    const answers = await Promise.all([known, invited, fresh("unknown")].map(async (email) => new Browser(INVITE_ONLY).start(email)));
    expect(new Set(answers.map((a) => `${a.status} ${a.text}`))).toEqual(new Set(['202 {"ok":true}']));
    // The sign-up routes do not say that an address has an account either.
    expect((await new Browser(INVITE_ONLY).signUp(known, "12345678")).text).toBe((await new Browser(INVITE_ONLY).signUp(fresh("no"), "12345678")).text);
    expect(await listed(known)).toBeNull();
    expect(outbox.find((m) => m.to === known)?.text).toContain("You already have one");
    expect(outbox.map((m) => m.to).toSorted()).toEqual([known, invited].toSorted());
  });

  it("lets an operator's invitation in with the emailed code, and forgets the address in the list", async () => {
    const op = await operator();
    const email = fresh("invited");
    const answer = await op.browser.send("POST", "/api/admin/sign-up/invite", { email });
    expect(answer.json).toMatchObject({ email, emailed: true });
    const browser = new Browser(INVITE_ONLY);
    // A password that cannot work does not use up the code.
    await db.prepare("DELETE FROM studio_sign_up_codes").run();
    await browser.start(email);
    const short = await new Browser(INVITE_ONLY).send(
      "POST",
      "/api/auth/sign-up/email",
      { email, password: "short", name: "S" },
      { "x-sign-up-code": codeFor(email)! },
    );
    expect(short.json.code).toBe("SIGN_UP_PASSWORD_LENGTH");
    expect(await db.prepare("SELECT attempts FROM studio_sign_up_codes").first()).toEqual({ attempts: 0 });
    // Knowing an invited address is not enough.
    expect((await browser.signUp(email)).status).toBe(403);
    await browser.start(email);
    expect((await browser.signUp(fresh("other"), codeFor(email))).status).toBe(403);
    expect((await browser.signUp(email, codeFor(email))).status).toBe(200);
    expect(await listed(email)).toBeNull();
    expect((await browser.send("POST", "/api/orgs", { name: "Acme" })).status).toBe(201);
    // The code was used up.
    expect((await new Browser(INVITE_ONLY).signUp(email, codeFor(email))).json.code).toBe("SIGN_UP_CODE_WRONG");
  });

  it("lets an invitation to an organization in, by code and by GitHub, until it ends or its giver may not give it", async () => {
    const owner = await account();
    const org = (await owner.browser.send("POST", "/api/orgs", { name: "Acme" })).json.org.id as string;
    const invite = (email: string) => owner.browser.send("POST", `/api/orgs/${org}/members`, { email, role: "builder" });
    const [byCode, byGitHub, late, orphan] = [fresh("a"), fresh("b"), fresh("c"), fresh("d")];
    for (const email of [byCode, byGitHub, late, orphan]) expect((await invite(email)).status, email).toBeLessThan(300);
    const browser = new Browser(INVITE_ONLY);
    await browser.start(byCode);
    expect((await browser.signUp(byCode, codeFor(byCode), "/api/auth/signup")).status).toBe(201);
    expect((await new Browser(INVITE_ONLY).github(byGitHub)).location).toBe("/home");
    await db.prepare("UPDATE studio_org_invites SET expires_at = '2020-01-01T00:00:00.000Z' WHERE email = ?").bind(late).run();
    expect((await new Browser(INVITE_ONLY).github(late)).location).toContain("ON_THE_WAITING_LIST");
    await db.prepare("DELETE FROM studio_org_members WHERE org_id = ?").bind(org).run();
    expect((await new Browser(INVITE_ONLY).github(orphan)).location).toContain("ON_THE_WAITING_LIST");
  });

  it("refuses GitHub when GitHub has not confirmed the address, invited or not", async () => {
    const op = await operator();
    const email = fresh("unverified");
    await op.browser.send("POST", "/api/admin/sign-up/invite", { email });
    const browser = new Browser(INVITE_ONLY);
    const answer = (await browser.github(email)).location;
    expect(answer).toContain("error=");
    // The same address with an account gets the same answer, also while new accounts are stopped.
    const known = fresh("unverified");
    await account(known);
    expect((await new Browser(INVITE_ONLY).github(known)).location).toBe(answer);
    await op.browser.send("PUT", "/api/admin/switches/sign_ups", { stopped: true });
    expect((await new Browser(INVITE_ONLY).github(email)).location).toBe(answer);
    expect(await users(email)).toBe(0);
  });

  it("reads a mode it does not know as invite-only", async () => {
    const browser = new Browser({ ...INVITE_ONLY, PX_SIGN_UP_MODE: "invite_only" } as StudioApiEnv);
    expect((await browser.github(fresh("typo"))).location).toContain("ON_THE_WAITING_LIST");
  });

  it("counts wrong codes: five guesses at the same time and the right one is refused too", async () => {
    const op = await operator();
    const email = fresh("guessed");
    await op.browser.send("POST", "/api/admin/sign-up/invite", { email });
    await new Browser(INVITE_ONLY).start(email);
    const right = codeFor(email)!;
    const wrong = right === "00000000" ? "00000001" : "00000000";
    await Promise.all(Array.from({ length: 5 }, () => new Browser(INVITE_ONLY).signUp(email, wrong)));
    expect((await new Browser(INVITE_ONLY).signUp(email, right)).status).toBe(403);
    // A new code works, once, for one of two requests at the same time.
    await new Browser(INVITE_ONLY).start(email);
    const both = await Promise.all([1, 2].map(() => new Browser(INVITE_ONLY).signUp(email, codeFor(email))));
    expect(both.map((r) => r.status).toSorted()).toEqual([200, 403]);
  });

  it("deletes addresses and codes when their time is over", async () => {
    const op = await operator();
    const [old, gone] = [fresh("old"), fresh("gone")];
    await new Browser(INVITE_ONLY).start(old);
    await op.browser.send("POST", "/api/admin/sign-up/invite", { email: gone });
    await new Browser(INVITE_ONLY).start(gone);
    await db.prepare("UPDATE studio_sign_up_list SET expires_at = '2020-01-01T00:00:00.000Z' WHERE email IN (?, ?)").bind(old, gone).run();
    await db.prepare("UPDATE studio_sign_up_codes SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    expect((await new Browser(INVITE_ONLY).signUp(gone, codeFor(gone))).status).toBe(403);
    await new Browser(INVITE_ONLY).start(fresh("next"));
    expect([await listed(old), await listed(gone)]).toEqual([null, null]);
    expect(await db.prepare("SELECT count(*) AS n FROM studio_sign_up_codes WHERE expires_at < '2021'").first()).toEqual({ n: 0 });
  });

  it("says so when it cannot send email, and limits how often one address is asked for", async () => {
    const mute = new Browser({ ...INVITE_ONLY, EMAIL: undefined } as StudioApiEnv);
    expect((await mute.start(fresh("x"))).json.error.code).toBe("SIGN_UP_EMAIL_NOT_SET");
    const email = fresh("often");
    const answers = await Promise.all(Array.from({ length: 7 }, () => new Browser(INVITE_ONLY).start(email)));
    expect(answers.map((a) => a.status).toSorted()).toEqual([202, 202, 202, 202, 202, 429, 429]);
  });
});

describe("a confirmed address", () => {
  it("is needed before an older account changes anything, for its agents too", async () => {
    const { browser, email, id } = await account();
    const org = (await browser.send("POST", "/api/orgs", { name: "Acme" })).json.org.id as string;
    const project = `p-${id
      .slice(0, 8)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "x")}`;
    expect((await browser.send("POST", `/api/orgs/${org}/projects`, { name: project, project })).status).toBeLessThan(300);
    const token = (await browser.send("POST", `/api/orgs/${org}/mcp-tokens`, { projectId: project, clientName: "agent", scopes: ["read", "edit", "deploy"] }))
      .json;
    const bearer = { authorization: `Bearer ${token.token ?? token.plaintextToken ?? token.mcpToken?.token}` };
    const agent = new Browser(PLAIN);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await agent.send("POST", "/mcp", ping, bearer)).status).toBe(200);
    // Deploys an agent starts go through the same switch.
    await db.prepare("INSERT INTO studio_switches (name, stopped_at, stopped_by) VALUES ('deploys', 'now', 'op')").run();
    const deploy = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "deploy_apply", arguments: { project, env: "production" } },
    };
    expect((await agent.send("POST", "/mcp", deploy, bearer)).text).toContain("DEPLOYS_STOPPED");
    await db.prepare("DELETE FROM studio_switches").run();
    browser.settings = agent.settings = VERIFIED;

    expect((await agent.send("POST", "/mcp", ping, bearer)).json.error.code).toBe("EMAIL_NOT_VERIFIED");
    for (const [method, path] of [
      ["POST", "/api/orgs"],
      ["POST", `/api/orgs/${org}/mcp-tokens`],
      ["POST", `/api/projects/${project}/sandbox/deploy`],
      ["PATCH", `/api/projects/${project}`],
    ] as const)
      expect((await browser.send(method, path, { name: "x" })).json.error.code, path).toBe("EMAIL_NOT_VERIFIED");
    for (const path of [`/api/connections/oauth/slack/start?project=${project}&ref=r`, "/api/connections/oauth/slack/callback?code=a&state=b"])
      expect((await browser.send("GET", path)).json.error.code, path).toBe("EMAIL_NOT_VERIFIED");
    expect((await browser.me()).confirmEmail).toBe(true);

    expect((await browser.send("POST", "/api/me/email/start", {})).status).toBe(202);
    // A stranger who asks for a code with this address, and guesses, does not end the code of the account.
    const own = codeFor(email);
    await new Browser(VERIFIED).start(email);
    for (let i = 0; i < 5; i++) await new Browser(VERIFIED).signUp(email, "00000000");
    expect((await browser.send("POST", "/api/me/email/confirm", { code: "1" })).json.error.code).toBe("SIGN_UP_CODE_WRONG");
    expect((await browser.send("POST", "/api/me/email/confirm", { code: own })).status).toBe(200);
    expect((await browser.me()).confirmEmail).toBeUndefined();
    expect((await browser.send("POST", "/api/me/email/start", {})).json).toEqual({ ok: true, needed: false });
    expect((await browser.send("POST", "/api/orgs", { name: "Second" })).status).toBe(201);
    expect((await agent.send("POST", "/mcp", ping, bearer)).status).toBe(200);
    expect((await new Browser(VERIFIED).send("POST", "/api/me/email/confirm", { code: "12345678" })).status).toBe(401);
    expect((await agent.send("POST", "/api/me/email/start", {}, bearer)).status).toBe(403);
  });
});

describe("the bot check", () => {
  const KEYS = { TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET_KEY: "secret" };
  it("stands before the code, and before sign-up where there is no code", async () => {
    const good = { success: true, action: "studio-sign-up", hostname: "studio.example.com" };
    const pass = { "x-captcha-response": "tok" };
    for (const bad of [{ success: false }, { ...good, action: "auth-email" }, { ...good, hostname: "evil.example.com" }]) {
      botAnswer = bad;
      expect((await new Browser({ ...INVITE_ONLY, ...KEYS }).start(fresh("bot"), pass)).json.error.code).toBe("BOT_CHECK_FAILED");
    }
    botAnswer = good;
    const invite = new Browser({ ...INVITE_ONLY, ...KEYS });
    expect((await invite.start(fresh("bot"))).json.error.code).toBe("BOT_CHECK_FAILED");
    expect((await invite.start(fresh("person"), pass)).status).toBe(202);
    const open = new Browser({ ...PLAIN, ...KEYS });
    const email = fresh("open");
    for (const path of ["/api/auth/sign-up/email", "/api/auth/signup"]) expect((await open.signUp(email, undefined, path)).text).toContain("BOT_CHECK_FAILED");
    expect((await open.send("POST", "/api/auth/signup", { email, password: PASSWORD }, pass)).status).toBe(201);
    expect((await open.send("GET", "/api/auth/methods")).json.botCheck).toEqual({ siteKey: "site", action: "studio-sign-up" });
  });
});

describe("operators", () => {
  it("reach the switches before their own address is confirmed, and without email", async () => {
    const { browser, id } = await account();
    browser.settings = { ...INVITE_ONLY, EMAIL: undefined, PX_PLATFORM_OPERATORS: id } as StudioApiEnv;
    expect((await browser.send("PUT", "/api/admin/switches/deploys", { stopped: true })).status).toBe(200);
    expect((await browser.send("POST", "/api/admin/sign-up/invite", { email: fresh("i") })).json.emailed).toBe(false);
    expect((await browser.send("POST", "/api/orgs", { name: "Acme" })).json.error.code).toBe("EMAIL_NOT_VERIFIED");
  });

  it("are the only ones who may use the operator routes", async () => {
    const { browser } = await account();
    for (const [method, path] of [
      ["GET", "/api/admin/sign-up"],
      ["POST", "/api/admin/sign-up/invite"],
      ["POST", "/api/admin/sign-up/remove"],
      ["PUT", "/api/admin/switches/deploys"],
    ] as const) {
      const sent = method === "GET" ? undefined : { email: "x@example.com", stopped: true };
      expect((await browser.send(method, path, sent)).status, path).toBe(403);
      expect((await new Browser(PLAIN).send(method, path, sent)).status, path).toBe(401);
    }
    expect(await listed("x@example.com")).toBeNull();
  });

  it("stop and start new accounts in every mode; people with an account still sign in", async () => {
    const op = await operator(PLAIN);
    const { email } = await account();
    expect((await op.browser.send("PUT", "/api/admin/switches/sign_ups", { stopped: true })).json).toEqual({ name: "sign_ups", stopped: true });
    const person = new Browser(PLAIN);
    expect((await person.signUp(fresh("new"))).json.code).toBe("SIGN_UPS_STOPPED");
    expect((await person.signUp(fresh("new"), undefined, "/api/auth/signup")).json.error.code).toBe("SIGN_UPS_STOPPED");
    expect((await person.github(fresh("new"))).location).toMatch(/^\/sign-in\?error=SIGN_UPS_STOPPED(&|$)/);
    expect((await new Browser(INVITE_ONLY).start(fresh("new"))).json.error.code).toBe("SIGN_UPS_STOPPED");
    expect((await person.send("POST", "/api/auth/login", { email, password: PASSWORD })).status).toBe(200);
    await op.browser.send("PUT", "/api/admin/switches/sign_ups", { stopped: false });
    expect((await new Browser(PLAIN).signUp(fresh("new"))).status).toBe(200);
    expect((await op.browser.send("PUT", "/api/admin/switches/other", { stopped: true })).status).toBe(404);
  });

  it("stop sandboxes and deploys on every route that starts one, and nothing else", async () => {
    const op = await operator(PLAIN);
    const { browser } = await account();
    await op.browser.send("PUT", "/api/admin/switches/deploys", { stopped: true });
    // From the app itself, so a new route that deploys is asked about here.
    const paths = studioApp.routes.filter((r) => r.method === "POST" && /deploy|promote|rollback/.test(r.path)).map((r) => r.path);
    const routes = [...new Set(paths)].map((path) => path.replace("/api/projects/:project/", "").replace(":envName", "production"));
    expect(routes).toHaveLength(5);
    for (const route of routes) expect((await browser.send("POST", `/api/projects/none/${route}`, {})).json.error.code, route).toBe("DEPLOYS_STOPPED");
    expect((await browser.send("POST", "/api/projects/none/sandbox/%64eploy", {})).json.error.code).toBe("DEPLOYS_STOPPED");
    expect((await browser.send("POST", "/api/orgs", { name: "Acme" })).status).toBe(201);
    await op.browser.send("PUT", "/api/admin/switches/deploys", { stopped: false });
    expect((await browser.send("POST", "/api/projects/none/sandbox/deploy", {})).json.error.code).toBe("PROJECT_NOT_FOUND");
  });

  it("see the list, clear it, and leave a line in the log that names no address", async () => {
    const op = await operator();
    const [waiting, invited] = [fresh("waiting"), fresh("invited")];
    await new Browser(INVITE_ONLY).start(waiting);
    await op.browser.send("POST", "/api/admin/sign-up/invite", { email: invited });
    const seen = (await op.browser.send("GET", "/api/admin/sign-up")).json;
    expect(seen.settings).toEqual({ inviteOnly: true, verifiedEmail: true, botCheck: false, canSendEmail: true, terms: "off" });
    expect(seen.waiting.map((p: { email: string }) => p.email)).toContain(waiting);
    expect(seen.invited.map((p: { email: string }) => p.email)).toContain(invited);
    expect((await op.browser.send("POST", "/api/admin/sign-up/remove", { email: waiting })).json).toEqual({ removed: true });
    expect(await listed(waiting)).toBeNull();
    const log = await db.prepare("SELECT * FROM studio_audit_logs WHERE org_id = 'studio-operators' AND actor_id = ?").bind(op.id).all<{ action: string }>();
    expect(log.results!.map((row) => row.action).toSorted()).toEqual(["operator.invite", "operator.remove_from_list"]);
    expect(JSON.stringify(log.results)).not.toContain("@example.com");
  });
});
