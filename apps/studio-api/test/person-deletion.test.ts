// Story 16.8: a person deletes their own account, alone and while other things go on.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { dailyCleanUp } from "../src/daily-clean-up.ts";
import { claimEnvironment } from "../src/deploy/environment-claim.ts";
import { app as studioApp, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { completeTokenConnection } from "../src/routes/cloudflare-token-connect.ts";
import { sealDeployToken } from "../src/security/token-vault.ts";
import { before } from "./before-statement.ts";

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB;
const PASSWORD = "Password12345!";
/** The first statement of the batch that ends everything. */
const DELETION = /INSERT INTO studio_deletions .*'person'/s;

type Json = Record<string, any>;
async function send(bearer: string | null, method: string, path: string, body?: unknown, withEnv = studioEnv, headers: Record<string, string> = {}) {
  const res = await studioApp.request(
    path,
    {
      method,
      headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    withEnv,
  );
  const text = await res.text();
  return { status: res.status, headers: res.headers, ws: res.webSocket, body: (/^[[{]/.test(text) ? JSON.parse(text) : { text }) as Json };
}
const signUp = (email: string, name: string, withEnv = studioEnv) => send(null, "POST", "/api/auth/signup", { email, password: PASSWORD, name }, withEnv);
async function person(label: string, email = `pdel-${label}-${crypto.randomUUID().slice(0, 8)}@example.test`, withEnv = studioEnv) {
  const name = `${label} ${crypto.randomUUID().slice(0, 8)}`;
  const made = await signUp(email, name, withEnv);
  expect(made.status).toBe(201);
  const token = made.body.token as string;
  return {
    id: made.body.user.id as string,
    email,
    name,
    token,
    send: (method: string, path: string, body?: unknown, using = withEnv) => send(token, method, path, body, using),
    leave: (using = withEnv, password: string | undefined = PASSWORD) => send(token, "POST", "/api/me/delete", { password }, using),
  };
}
type Person = Awaited<ReturnType<typeof person>>;

async function organization(owner: Person, name = "Team") {
  const { org } = (await owner.send("POST", "/api/orgs", { name })).body;
  const project = `pdel-${crypto.randomUUID().slice(0, 8)}`;
  expect((await owner.send("POST", `/api/orgs/${org.id}/projects`, { project })).status).toBe(201);
  return { id: org.id as string, project };
}
async function join(owner: Person, orgId: string, who: Person, role: string) {
  const { invite } = (await owner.send("POST", `/api/orgs/${orgId}/members`, { email: who.email, role })).body;
  expect((await who.send("POST", `/api/me/invites/${invite.id}/accept`, { expectedRole: role })).status).toBe(200);
}
const agentToken = async (maker: Person, org: { id: string; project: string }, forWhom: Person) => {
  const made = await maker.send("POST", `/api/orgs/${org.id}/mcp-tokens`, {
    projectId: org.project,
    clientName: "Agent",
    scopes: ["read"],
    userId: forWhom.id,
  });
  expect(made.status).toBe(201);
  return made.body.token as string;
};
const one = (sql: string, ...binds: unknown[]) =>
  db
    .prepare(sql)
    .bind(...binds)
    .first<Json>();
const isThere = async (who: Person) => (await one('SELECT 1 AS n FROM "user" WHERE "id" = ?', who.id)) !== null;
const hasOrg = async (id: string) => (await one("SELECT 1 AS n FROM studio_orgs WHERE id = ?", id)) !== null;
const codeOf = (answer: { status: number; body: Json }) => [answer.status, answer.body.error?.code];

/** The tables in which `text` is, whatever the column. */
async function tablesWith(text: string): Promise<string[]> {
  const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{
    name: string;
  }>();
  const found: string[] = [];
  for (const { name } of results ?? []) {
    const rows = (await db.prepare(`SELECT * FROM "${name}"`).all()).results ?? [];
    if (JSON.stringify(rows).toLowerCase().includes(text.toLowerCase())) found.push(name);
  }
  return found.sort();
}
const failing = (path: string, only?: string) => {
  const real = studioEnv.BLUEPRINT_DO;
  return {
    ...studioEnv,
    BLUEPRINT_DO: {
      idFromName: (name: string) => Object.assign(real.idFromName(name), { asked: name }),
      get: (id: DurableObjectId & { asked?: string }) => ({
        fetch: (url: string, init?: RequestInit) =>
          String(url).includes(path) && (only === undefined || String(url).includes(only))
            ? Promise.reject(new Error("no answer"))
            : real.get(id).fetch(url, init),
      }),
    },
  } as unknown as StudioApiEnv;
};
const environmentOf = (org: { id: string; project: string }) =>
  ({
    projectId: org.project,
    orgId: org.id,
    envName: "preview",
    target: { accountId: "a".repeat(32) },
    buildHash: null,
    deployedState: null,
  }) as unknown as Parameters<typeof claimEnvironment>[1];

beforeAll(() => ensureStudioD1Schema(db));

describe("deleting an account", () => {
  test("takes the person out of everything, and leaves the others what is theirs", async () => {
    const [leaver, friend] = [await person("leaver"), await person("friend")];
    const alone = await organization(leaver, "Mine alone");
    const team = await organization(friend);
    await join(friend, team.id, leaver, "owner");
    const elsewhere = await organization(await person("stranger"));
    // Asked in capitals, by somebody of another organization.
    const inviter = await person("inviter");
    const third = await organization(inviter);
    expect((await inviter.send("POST", `/api/orgs/${third.id}/members`, { email: leaver.email.toUpperCase(), role: "viewer" })).status).toBe(202);

    const ofLeaver = await agentToken(leaver, team, leaver);
    const madeForFriend = await agentToken(leaver, team, friend);
    const ofFriend = await agentToken(friend, team, friend);
    const account = (created: Person, orgId: string) =>
      sealDeployToken(
        db,
        { orgId, plaintextToken: `cf-${crypto.randomUUID()}`, accountId: "b".repeat(32), accountName: `${leaver.email}'s Account`, createdBy: created.id },
        studioEnv,
      );
    await account(leaver, team.id);
    await db
      .prepare(
        "INSERT INTO project_environments (project_id, org_id, env_name, account_id, account_name, token_ref, updated_at) VALUES (?1, ?2, 'preview', 'acc', ?3, 't', '2026'), (?4, ?5, 'preview', 'acc', 'Own account', 't', '2026')",
      )
      .bind(team.project, team.id, `${leaver.email}'s Account`, alone.project, alone.id)
      .run();
    await db
      .prepare(
        "INSERT INTO studio_beta_cohort_partners (org_id, org_name, org_slug, partner_type, owner_email, owner_user_id, invite_token, created_at, updated_at) VALUES (?, 'Team', 'team', 'agency', ?, ?, 'x', '2026', '2026')",
      )
      .bind(team.id, leaver.email, leaver.id)
      .run();
    await db.prepare("INSERT INTO studio_sign_up_list (email, state, created_at, expires_at) VALUES (?, 'invited', '2026', '9999')").bind(leaver.email).run();
    await db
      .prepare(`INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES (?, 'state', ?, '9999', '2026', '2026')`)
      .bind(crypto.randomUUID(), JSON.stringify({ link: { userId: leaver.id, email: leaver.email } }))
      .run();
    const second = (await send(null, "POST", "/api/auth/login", { email: leaver.email, password: PASSWORD })).body.token as string;
    const live = await send(leaver.token, "GET", `/api/projects/${team.project}/ws`, undefined, studioEnv, { Upgrade: "websocket" });
    expect(live.status).toBe(101);
    const closed = new Promise<number>((resolve) => live.ws!.addEventListener("close", (event) => resolve(event.code)));
    live.ws!.accept();
    expect((await tablesWith(leaver.email)).length).toBeGreaterThan(8);

    const answer = await leaver.leave();
    expect(answer).toMatchObject({
      status: 200,
      body: {
        finished: true,
        leftOrganizations: [{ id: team.id, name: "Team" }],
        cloudflareAccountsKept: [{ orgId: team.id }],
        deletedProjects: [alone.project],
        pendingPurges: [],
        environmentsKept: [{ project: alone.project, accountName: "Own account" }],
      },
    });
    expect(answer.body.deletedOrganizations).toContainEqual({ id: alone.id, name: "Mine alone" });
    expect(answer.body.message).toContain("keep running");
    expect(answer.headers.get("set-cookie") ?? "").toMatch(/Max-Age=0/i);
    expect(await closed).toBe(4403);

    // Nobody can use it.
    for (const token of [leaver.token, second]) expect((await send(token, "GET", "/api/auth/me")).status).toBe(401);
    for (const token of [ofLeaver, madeForFriend]) expect((await send(token, "GET", `/api/projects/${team.project}`)).status).toBe(401);
    expect((await send(null, "POST", "/api/auth/login", { email: leaver.email, password: PASSWORD })).status).toBe(401);
    // Nothing says who it was.
    expect(await tablesWith(leaver.email)).toEqual([]);
    expect(await tablesWith(leaver.name)).toEqual([]);
    for (const table of ["user", "session", "account", "studio_org_members", "studio_mcp_tokens", "verification", "studio_person_closings"])
      expect(await tablesWith(leaver.id), table).not.toContain(table);
    // The others go on.
    expect(await hasOrg(alone.id)).toBe(false);
    expect((await friend.send("GET", `/api/orgs/${team.id}`)).body.members).toMatchObject([{ userId: friend.id, role: "owner" }]);
    expect((await send(ofFriend, "GET", `/api/projects/${team.project}`)).status).toBe(200);
    expect(await one("SELECT status, account_name FROM deploy_tokens WHERE org_id = ?", team.id)).toMatchObject({
      status: "active",
      account_name: "(deleted account)'s Account",
    });
    for (const org of [third, elsewhere]) expect(await hasOrg(org.id)).toBe(true);
    const { entries, logs, auditLogs } = (await friend.send("GET", `/api/orgs/${team.id}/audit-logs`)).body;
    expect(JSON.stringify(entries ?? logs ?? auditLogs)).toContain("account_deleted");

    // The address can be used again, by somebody who is new here.
    const again = await person("again", leaver.email);
    expect(again.id).not.toBe(leaver.id);
    expect((await again.send("GET", "/api/orgs")).body.orgs).toHaveLength(1);
    expect((await again.send("GET", "/api/me/invites")).body.invites).toEqual([]);
  });

  test("the page learns what to ask for, and only about the person themselves", async () => {
    const asker = await person("facts");
    const org = await organization(asker);
    expect(codeOf(await send(null, "GET", "/api/me/account"))).toEqual([401, "UNAUTHORIZED"]);
    expect(codeOf(await send(await agentToken(asker, org, asker), "GET", "/api/me/account"))).toEqual([403, "FORBIDDEN_TOKEN_CALLER"]);
    expect((await asker.send("GET", "/api/me/account")).body).toMatchObject({
      hasPassword: true,
      justSignedIn: true,
      contact: null,
      passwordReset: false,
      onlyMemberOf: expect.arrayContaining([{ id: org.id, name: "Team" }]),
    });
    await db.prepare(`UPDATE "account" SET "password" = NULL WHERE "userId" = ?`).bind(asker.id).run();
    await db
      .prepare(`UPDATE "session" SET "createdAt" = ? WHERE "userId" = ?`)
      .bind(new Date(Date.now() - 11 * 60_000).toISOString(), asker.id)
      .run();
    const contact = "help@example.test";
    expect((await asker.send("GET", "/api/me/account", undefined, { ...studioEnv, PX_STUDIO_CONTACT: contact } as StudioApiEnv)).body).toMatchObject({
      hasPassword: false,
      justSignedIn: false,
      contact,
    });
  });

  test("a page that shows another account than the signed-in one deletes nothing", async () => {
    const [shown, signedIn] = [await person("shown"), await person("signed-in")];
    const ask = (account: string) => signedIn.send("POST", "/api/me/delete", { password: PASSWORD, account });
    expect(codeOf(await ask(shown.id))).toEqual([409, "ACCOUNT_OTHER"]);
    expect([await isThere(shown), await isThere(signedIn)]).toEqual([true, true]);
    expect((await ask(signedIn.id)).status).toBe(200);
    expect([await isThere(shown), await isThere(signedIn)]).toEqual([true, false]);
  });

  test("an organization the page did not name is not deleted with the account", async () => {
    const leaver = await person("told");
    const [named, unnamed] = [await organization(leaver, "Named"), await organization(leaver, "Unnamed")];
    const { onlyMemberOf } = (await leaver.send("GET", "/api/me/account")).body as { onlyMemberOf: { id: string }[] };
    const all = onlyMemberOf.map((org) => org.id);
    expect(all).toEqual(expect.arrayContaining([named.id, unnamed.id]));
    const ask = (organizations: string[]) => leaver.send("POST", "/api/me/delete", { password: PASSWORD, organizations });
    const refused = await ask(all.filter((id) => id !== unnamed.id));
    expect(codeOf(refused)).toEqual([409, "ACCOUNT_ORGANIZATIONS_CHANGED"]);
    expect(refused.body.error.organizations.map((org: { id: string }) => org.id)).toEqual([unnamed.id]);
    expect(await isThere(leaver)).toBe(true);
    expect((await ask(all)).status).toBe(200);
  });

  test("only the person themselves, with the proof", async () => {
    const leaver = await person("proof");
    const org = await organization(leaver);
    expect(codeOf(await send(null, "POST", "/api/me/delete", {}))).toEqual([401, "UNAUTHORIZED"]);
    expect(codeOf(await send(await agentToken(leaver, org, leaver), "POST", "/api/me/delete", { password: PASSWORD }))).toEqual([
      403,
      "FORBIDDEN_TOKEN_CALLER",
    ]);
    expect(codeOf(await leaver.send("POST", "/api/me/delete", {}))).toEqual([400, "ACCOUNT_PASSWORD_NEEDED"]);
    expect(codeOf(await leaver.send("POST", "/api/me/delete", { password: PASSWORD, person: "x" }))).toEqual([400, "INVALID_ACCOUNT_DELETION"]);
    for (let i = 0; i < 9; i += 1) expect(codeOf(await leaver.leave(studioEnv, "not the password"))).toEqual([403, "ACCOUNT_PASSWORD_WRONG"]);
    // Also the right one, once the tries are used up.
    expect(codeOf(await leaver.leave())).toEqual([429, "RATE_LIMITED"]);
    expect(await isThere(leaver)).toBe(true);
    expect(await hasOrg(org.id)).toBe(true);
  });

  test("without a password, a sign-in of the last ten minutes stands for it", async () => {
    const leaver = await person("github");
    await db.prepare(`UPDATE "account" SET "providerId" = 'github', "password" = NULL WHERE "userId" = ?`).bind(leaver.id).run();
    const signedIn = (minutes: number) =>
      db
        .prepare(`UPDATE "session" SET "createdAt" = ? WHERE "userId" = ?`)
        .bind(new Date(Date.now() - minutes * 60_000).toISOString(), leaver.id)
        .run();
    await signedIn(11);
    expect(codeOf(await leaver.send("POST", "/api/me/delete", {}))).toEqual([403, "ACCOUNT_SIGN_IN_AGAIN"]);
    await signedIn(9);
    expect((await leaver.send("POST", "/api/me/delete", {})).status).toBe(200);
    expect(await isThere(leaver)).toBe(false);
  });
});

describe("what speaks against it, and nothing is changed", () => {
  test("others would be left without an owner, also when the second owner leaves at the same moment", async () => {
    const [leaver, member] = [await person("owner"), await person("member")];
    const org = await organization(leaver);
    await join(leaver, org.id, member, "admin");
    const refused = await leaver.leave();
    expect(codeOf(refused)).toEqual([409, "ACCOUNT_ONLY_OWNER"]);
    expect(refused.body.error.organizations).toEqual([{ id: org.id, name: "Team", otherMembers: 1 }]);
    expect((await leaver.send("GET", `/api/orgs/${org.id}`)).body.members).toHaveLength(2);

    expect((await leaver.send("PATCH", `/api/orgs/${org.id}/members/${member.id}`, { role: "owner" })).status).toBe(200);
    let first: Json = {};
    const meanwhile = before(DELETION, async () => (first = await member.leave()));
    expect(codeOf(await leaver.leave(meanwhile))).toEqual([200, undefined]);
    // The member went first and only left; then the last one took the organization along.
    expect(first).toMatchObject({ status: 200, body: { leftOrganizations: [{ id: org.id }] } });
    expect(await hasOrg(org.id)).toBe(false);
  });

  test("somebody joins an organization they were alone in, at the same moment", async () => {
    const [leaver, joiner] = [await person("alone"), await person("joiner")];
    const org = await organization(leaver);
    const { invite } = (await leaver.send("POST", `/api/orgs/${org.id}/members`, { email: joiner.email, role: "viewer" })).body;
    const accept = () => joiner.send("POST", `/api/me/invites/${invite.id}/accept`, { expectedRole: "viewer" });
    expect(codeOf(await leaver.leave(before(DELETION, accept)))).toEqual([409, "ACCOUNT_ONLY_OWNER"]);
    expect(await isThere(leaver)).toBe(true);
    expect((await joiner.send("GET", `/api/projects/${org.project}`)).status).toBe(200);
  });

  test("a deploy runs in an organization that would go too, but not one of an organization that goes on", async () => {
    const [leaver, friend] = [await person("deploys"), await person("keeps")];
    const own = await organization(leaver);
    const team = await organization(friend);
    await join(friend, team.id, leaver, "builder");
    const elsewhere = await claimEnvironment(db, environmentOf(team), "dep_team", false);
    let claim: Awaited<ReturnType<typeof claimEnvironment>> | undefined;
    const refused = await leaver.leave(before(DELETION, async () => (claim = await claimEnvironment(db, environmentOf(own), "dep_own", false))));
    expect(codeOf(refused)).toEqual([409, "ACCOUNT_DEPLOY_RUNNING"]);
    expect(refused.body.error.organizations).toMatchObject([{ id: own.id }]);
    expect((await friend.send("GET", `/api/orgs/${team.id}`)).body.members).toHaveLength(2);
    await claim!.release();
    expect((await leaver.leave()).status).toBe(200);
    await elsewhere.release();
  });

  test("a suspension of the person, before or at the same moment, and one of an organization of theirs", async () => {
    const [leaver, operator] = [await person("suspended"), await person("operator")];
    const asOperator = { ...studioEnv, PX_PLATFORM_OPERATORS: operator.id };
    const org = await organization(leaver);
    const target = { organization: { id: org.id } };
    expect((await operator.send("POST", "/api/admin/suspensions", { ...target, reason: "x" }, asOperator)).status).toBeLessThan(300);
    expect(codeOf(await leaver.leave())).toEqual([409, "ACCOUNT_ORGANIZATION_SUSPENDED"]);
    expect((await operator.send("POST", "/api/admin/suspensions/undo", target, asOperator)).status).toBe(200);

    const suspend = () => operator.send("POST", "/api/admin/suspensions", { person: { id: leaver.id }, reason: "x" }, asOperator);
    expect(codeOf(await leaver.leave(before(DELETION, suspend)))).toEqual([401, "ACCOUNT_SUSPENDED"]);
    expect(codeOf(await leaver.leave())).toEqual([401, "ACCOUNT_SUSPENDED"]);
    expect(await isThere(leaver)).toBe(true);
    expect((await signUp(leaver.email, "Again")).status).toBeGreaterThanOrEqual(400);
  });
});

describe("a request that was under way", () => {
  test("adds nothing to a deleted account", async () => {
    const [leaver, friend] = [await person("late"), await person("late-friend")];
    const team = await organization(friend);
    const { invite } = (await friend.send("POST", `/api/orgs/${team.id}/members`, { email: leaver.email, role: "viewer" })).body;
    const gone = async () => expect((await leaver.leave()).status).toBe(200);
    // Each request has passed its checks when the account goes.
    const made = await leaver.send("POST", "/api/orgs", { name: "Too late" }, before(/INSERT INTO studio_orgs|INSERT OR IGNORE INTO studio_orgs/, gone));
    expect(made.status).toBeGreaterThanOrEqual(400);
    expect((await leaver.send("POST", `/api/me/invites/${invite.id}/accept`, { expectedRole: "viewer" })).status).toBe(401);
    expect(await one("SELECT 1 AS n FROM studio_orgs WHERE name = 'Too late'")).toBeNull();
    expect(await one("SELECT 1 AS n FROM studio_org_members WHERE user_id = ?", leaver.id)).toBeNull();

    const other = await person("late-sign-in");
    const signIn = await send(
      null,
      "POST",
      "/api/auth/login",
      { email: other.email, password: PASSWORD },
      before(/insert into "session"/i, async () => expect((await other.leave()).status).toBe(200)),
    ).catch(() => ({ status: 500 }));
    expect(signIn.status).toBeGreaterThanOrEqual(400);
    expect(await tablesWith(other.id)).not.toContain("session");
  });
});

describe("the name of a Cloudflare account, which is mostly the address of its owner", () => {
  const connect = async (who: Person, org: { id: string; project: string }, accountName: string, using = studioEnv) => {
    const metadata = await sealDeployToken(
      db,
      { orgId: org.id, plaintextToken: `cf-${crypto.randomUUID()}`, accountId: crypto.randomUUID(), accountName, createdBy: who.id, pending: true },
      studioEnv,
    );
    const connected = await completeTokenConnection(using, {
      orgId: org.id,
      actor: { type: "human", id: who.id },
      metadata,
      requestedProject: org.project,
      replaceTokenRef: undefined,
    });
    expect(connected).not.toBeNull();
    await db
      .prepare(
        "INSERT OR REPLACE INTO studio_approval_requests (id, requested_by_token, org_id, project_id, action, env, target, blueprint_rev, plan_fingerprint, status, summary_json, created_at, expires_at) VALUES (?, 'mcp_x', ?, ?, 'deploy', 'preview', 'byoc', 1, 'x', 'approved', ?, '2026', '2026')",
      )
      .bind(crypto.randomUUID(), org.id, org.project, JSON.stringify({ accountName, planAction: "update" }))
      .run();
  };

  test("holds the address nowhere afterwards, and a longer address of somebody else stays as it is", async () => {
    const [friend, stranger] = [await person("names"), await person("names-stranger")];
    const id = crypto.randomUUID().slice(0, 8);
    const leaver = await person("n", `n@${id}.co`);
    const longer = `john@${id}.com's Account, not n@${id}.community`;
    const own = await organization(leaver);
    const team = await organization(friend);
    const other = await organization(stranger, `Team john@${id}.com`);
    await join(friend, team.id, leaver, "owner");
    await connect(leaver, own, `N@${id}.co's Account`);
    await connect(leaver, team, `N@${id}.co's Account`);
    await connect(friend, team, longer);
    await connect(stranger, other, `n@${id}.co's Account`);
    const holds = async (sql: string, org: string) =>
      JSON.stringify(
        (
          await db
            .prepare(`SELECT * FROM ${sql} WHERE ${sql === "studio_orgs" ? "id" : "org_id"} = ?`)
            .bind(org)
            .all()
        ).results,
      ).toLowerCase();
    for (const table of ["studio_audit_logs", "studio_audit_log", "onboarding_funnel_events", "deploy_tokens"])
      expect(await holds(table, team.id), table).toContain(`"n@${id}.co'`);
    expect((await leaver.leave()).body).toMatchObject({ finished: true });
    for (const table of [
      "studio_audit_logs",
      "studio_audit_log",
      "onboarding_funnel_events",
      "deploy_tokens",
      "studio_approval_requests",
      "studio_onboarding_events",
    ]) {
      for (const org of [own, team]) expect(await holds(table, org.id), table).not.toContain(`"n@${id}.co'`);
      if (table !== "studio_onboarding_events") {
        expect(await holds(table, team.id), table).toContain(longer.toLowerCase());
        expect(await holds(table, other.id), `${table} of others`).toContain(`n@${id}.co's account`);
      }
    }
    expect(await holds("studio_orgs", other.id)).toContain(`team john@${id}.com`);
  });

  test("stays out of the log when it was being connected, and out of an organization they had left", async () => {
    const [leaver, friend] = [await person("connects"), await person("connects-friend")];
    const team = await organization(friend);
    await join(friend, team.id, leaver, "owner");
    const meanwhile = before(/INSERT INTO studio_audit_logs/, async () => expect((await leaver.leave()).status).toBe(200));
    await connect(friend, team, `${leaver.email}'s Account`, meanwhile);
    for (const table of ["studio_audit_logs", "studio_audit_log", "deploy_tokens"]) expect(await tablesWith(leaver.email), table).not.toContain(table);

    const earlier = await person("left-before");
    const { orgs } = (await earlier.send("GET", "/api/orgs")).body as { orgs: Array<{ id: string; name: string }> };
    const personal = orgs.find((org) => org.id.startsWith("org_personal_"))!;
    await join(earlier, personal.id, friend, "owner");
    await join(friend, team.id, earlier, "owner");
    await connect(earlier, team, `${earlier.email}'s Account`);
    for (const org of [team.id, personal.id]) expect((await friend.send("DELETE", `/api/orgs/${org}/members/${earlier.id}`)).status).toBe(200);
    expect((await earlier.leave()).status).toBe(200);
    expect(await tablesWith(earlier.email)).toEqual([]);
    expect(await tablesWith(earlier.name)).toEqual([]);
  });
});

test("a personal organization that goes on no longer has the person's name", async () => {
  const [leaver, friend] = [await person("personal"), await person("personal-friend")];
  const { orgs } = (await leaver.send("GET", "/api/orgs")).body;
  expect(orgs[0].name).toContain(leaver.name);
  await join(leaver, orgs[0].id, friend, "owner");
  expect((await leaver.leave()).status).toBe(200);
  expect((await friend.send("GET", `/api/orgs/${orgs[0].id}`)).body.org).toMatchObject({ name: "Shared organization" });
  expect(await tablesWith(leaver.name)).toEqual([]);
  expect(await tablesWith(leaver.name.replaceAll(" ", "-"))).toEqual([]);
});

describe("something about somebody else that was under way", () => {
  test("a token for a colleague is refused when its maker deletes their account meanwhile", async () => {
    for (const moment of [/INSERT INTO studio_mcp_tokens/, /INSERT INTO studio_audit_logs/]) {
      const [leaver, friend] = [await person("maker"), await person("maker-friend")];
      const team = await organization(friend);
      await join(friend, team.id, leaver, "owner");
      const made = await leaver.send(
        "POST",
        `/api/orgs/${team.id}/mcp-tokens`,
        { projectId: team.project, clientName: "Agent", scopes: ["read"], userId: friend.id },
        before(moment, async () => expect((await leaver.leave()).status).toBe(200)),
      );
      expect(codeOf(made), String(moment)).toEqual([403, "FORBIDDEN_ORG"]);
      expect(await one("SELECT COUNT(*) AS n FROM studio_mcp_tokens WHERE org_id = ? AND revoked_at IS NULL", team.id)).toEqual({ n: 0 });
    }
  });

  // Story 14.15: the same when its maker is only removed from the organization. Before the token is stored, before its entry
  // in the log, which the removal finds it by, and after the check at its start.
  test("a token for a colleague is refused when its maker is removed meanwhile", async () => {
    for (const moment of [/SELECT org_id FROM projects WHERE project_id/, /INSERT INTO studio_mcp_tokens/, /INSERT INTO studio_audit_logs/]) {
      const [maker, friend] = [await person("removed-maker"), await person("removed-friend")];
      const team = await organization(friend);
      await join(friend, team.id, maker, "admin");
      const colleague = await person("removed-colleague");
      await join(friend, team.id, colleague, "builder");
      const made = await maker.send(
        "POST",
        `/api/orgs/${team.id}/mcp-tokens`,
        { projectId: team.project, clientName: "Agent", scopes: ["read"], userId: colleague.id },
        before(moment, async () => expect((await friend.send("DELETE", `/api/orgs/${team.id}/members/${maker.id}`)).status).toBe(200)),
      );
      expect(codeOf(made), String(moment)).toEqual([403, "FORBIDDEN_ORG"]);
      expect(made.body, String(moment)).not.toHaveProperty("token");
      expect(await one("SELECT COUNT(*) AS n FROM studio_mcp_tokens WHERE org_id = ? AND revoked_at IS NULL", team.id)).toEqual({ n: 0 });
    }
  });

  test("an invitation to them leaves no address in the log", async () => {
    const [leaver, friend] = [await person("asked"), await person("asks")];
    const team = await organization(friend);
    const meanwhile = before(/INSERT INTO studio_audit_logs/, async () => expect((await leaver.leave()).status).toBe(200));
    expect((await friend.send("POST", `/api/orgs/${team.id}/members`, { email: leaver.email, role: "viewer" }, meanwhile)).status).toBe(202);
    expect(await tablesWith(leaver.email)).toEqual([]);
    expect((await friend.send("POST", `/api/orgs/${team.id}/members`, { email: "stays@example.test", role: "viewer" })).status).toBe(202);
    expect(await tablesWith("stays@example.test")).toContain("studio_audit_logs");
  });
});

test("the addresses in the logs are found without reading the logs", async () => {
  const { loggedAccount, loggedEmail, LOGS_WITH_ADDRESSES } = await import("../src/stored-data.ts");
  for (const [table, [column]] of Object.entries(LOGS_WITH_ADDRESSES))
    for (const where of [`${loggedEmail(column)} = (SELECT lower("email") FROM "user" WHERE "id" = 'x')`, loggedAccount(column)]) {
      const plan = await db.prepare(`EXPLAIN QUERY PLAN UPDATE ${table} SET ${column} = ${column} WHERE ${where}`).all<{ detail: string }>();
      expect(plan.results![0]!.detail).toMatch(/_idx/);
    }
});

describe("a deletion that could not be finished at once", () => {
  test("ends the access all the same, and the daily clean-up does the rest", async () => {
    const [leaver, friend] = [await person("unfinished"), await person("unfinished-friend")];
    const own = await organization(leaver);
    const team = await organization(friend);
    await join(friend, team.id, leaver, "builder");
    const answer = await leaver.leave(failing("/purge"));
    expect(answer).toMatchObject({ status: 202, body: { finished: false, pendingPurges: [own.project] } });
    expect(answer.body.message).not.toContain("Send this request again");
    expect(await isThere(leaver)).toBe(false);
    expect(await tablesWith(leaver.email)).toEqual([]);
    expect(codeOf(await leaver.leave())).toEqual([401, "UNAUTHORIZED"]);

    const quiet = await person("sockets");
    await join(friend, team.id, quiet, "builder");
    expect(await quiet.leave(failing("/close-sockets"))).toMatchObject({ status: 202, body: { finished: false } });
    expect(await one("SELECT org_id FROM studio_person_closings WHERE person = ?", quiet.id)).toEqual({ org_id: team.id });

    const report = await dailyCleanUp(studioEnv);
    expect([report.failed, report.unfinished, report.deleted.deletedProjects]).toEqual([[], [], 1]);
    expect(await tablesWith(own.project)).not.toContain("studio_project_purges");
    expect(await tablesWith(quiet.id)).not.toContain("studio_person_closings");
  });

  test("an operator can finish it too, with a connection to Cloudflare that was not finished", async () => {
    const [leaver, friend, operator] = [await person("cf"), await person("cf-friend"), await person("cf-operator")];
    const team = await organization(friend);
    await join(friend, team.id, leaver, "admin");
    const token = async (createdBy: string, pending: boolean, signedIn: boolean) => {
      const meta = await sealDeployToken(
        db,
        {
          orgId: team.id,
          plaintextToken: JSON.stringify({ accessToken: "a", refreshToken: "r" }),
          accountId: crypto.randomUUID(),
          accountName: "Account",
          createdBy,
        },
        studioEnv,
      );
      await db
        .prepare("UPDATE deploy_tokens SET pending_at = ?, auth_kind = ? WHERE token_ref = ?")
        .bind(pending ? new Date().toISOString() : null, signedIn ? "oauth" : null, meta.tokenRef)
        .run();
      return meta.tokenRef;
    };
    const [pasted, unfinished] = [await token(leaver.id, true, false), await token(leaver.id, true, true)];
    const kept = [await token(leaver.id, false, true), await token(friend.id, true, true), await token(friend.id, true, false)];
    const rows = async () =>
      ((await db.prepare("SELECT token_ref FROM deploy_tokens WHERE org_id = ?").bind(team.id).all<{ token_ref: string }>()).results ?? []).map(
        (r) => r.token_ref,
      );

    const stopped = before(/UPDATE deploy_tokens SET status = 'revoked' WHERE token_ref/, () => Promise.reject(new Error("the Worker stopped")));
    expect((await leaver.leave(stopped)).status).toBe(202);
    expect((await rows()).sort()).toEqual([unfinished, ...kept].sort());
    expect(await one("SELECT status FROM deploy_tokens WHERE token_ref = ?", unfinished)).toEqual({ status: "revoked" });
    expect(await rows()).not.toContain(pasted);

    const asOperator = { ...studioEnv, PX_PLATFORM_OPERATORS: operator.id };
    expect((await operator.send("GET", "/api/admin/sign-up", undefined, asOperator)).body.openDeletions).toBe(1);
    // No sign-in with Cloudflare is set up here, so nobody could be told: the answer says so.
    expect(await operator.send("POST", "/api/admin/deletions/finish", {}, asOperator)).toMatchObject({
      status: 200,
      body: { left: 0, cloudflareNotConfirmed: 1 },
    });
    expect((await rows()).sort()).toEqual(kept.sort());
  });
});

test("signing up again does not give back what was used today", async () => {
  const limited = { ...studioEnv, PX_STUDIO_LIMITS: JSON.stringify({ invitationsPerPersonPerDay: 1 }) } as StudioApiEnv;
  const leaver = await person("limit", undefined, limited);
  const invite = async (who: Person) => {
    const { org } = (await who.send("POST", "/api/orgs", { name: "Limits" })).body;
    return (await who.send("POST", `/api/orgs/${org.id}/members`, { email: `x-${crypto.randomUUID()}@example.test`, role: "viewer" })).status;
  };
  expect(await invite(leaver)).toBe(202);
  expect((await leaver.leave()).status).toBe(200);
  expect(await one("SELECT 1 AS n FROM studio_limit_uses WHERE kind = 'invitation' AND person = ?", leaver.id)).toBeNull();
  expect(await invite(await person("limit-again", leaver.email, limited))).toBe(429);
  expect(await invite(await person("limit-other", undefined, limited))).toBe(202);
});

test("signing up again does not free the place of an organization that goes on", async () => {
  const limited = { ...studioEnv, PX_STUDIO_LIMITS: JSON.stringify({ organizationsPerPerson: 1 }) } as StudioApiEnv;
  const [leaver, friend] = [await person("places", undefined, limited), await person("places-friend")];
  const { org } = (await leaver.send("POST", "/api/orgs", { name: "Goes on" })).body;
  await join(leaver, org.id, friend, "owner");
  expect((await leaver.leave()).status).toBe(200);
  const again = await person("places-again", leaver.email, limited);
  expect((await again.send("POST", "/api/orgs", { name: "One more" })).status).toBeGreaterThanOrEqual(400);
});
