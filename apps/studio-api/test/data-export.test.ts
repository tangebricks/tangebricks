// Story 16.8: the files with what Studio keeps about a person and of an organization (src/data-export.ts, src/export-tables.ts).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { sha256Hex } from "@tangebricks/assembler";
import { EXPORT_LIMITS, exportStream } from "../src/data-export.ts";
import { EXPORT_BLUEPRINT_TABLES, EXPORT_OBJECTS, EXPORT_TABLES } from "../src/export-tables.ts";
import { app as studioApp, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { STORED_OBJECTS, STORED_TABLES } from "../src/stored-data.ts";
import { before } from "./before-statement.ts";

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB;
type Json = Record<string, any>;
type Column = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };

const columnsOf = async (table: string) => (await db.prepare(`PRAGMA table_info("${table}")`).all<Column>()).results ?? [];
const run = (sql: string, ...binds: unknown[]) =>
  db
    .prepare(sql)
    .bind(...binds)
    .run();
const short = () => crypto.randomUUID().slice(0, 8);

async function person(label: string) {
  const email = `export-${label}-${short()}@example.test`;
  const raw = (bearer: string | null, method: string, path: string, body?: unknown, withEnv = studioEnv) =>
    studioApp.request(
      path,
      {
        method,
        headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      withEnv,
    );
  const made = await raw(null, "POST", "/api/auth/signup", { email, password: "Password12345!", name: label });
  expect(made.status).toBe(201);
  const { token, user } = (await made.json()) as { token: string; user: { id: string } };
  const send = async (method: string, path: string, body?: unknown, withEnv = studioEnv, bearer: string | null = token) => {
    const res = await raw(bearer, method, path, body, withEnv);
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: (/^[[{]/.test(text) ? JSON.parse(text) : {}) as Json };
  };
  return { id: user.id, email, token, send, raw: (path: string, withEnv = studioEnv) => raw(token, "GET", path, undefined, withEnv) };
}
type Person = Awaited<ReturnType<typeof person>>;

async function organization(owner: Person, projects = 1, name = "Kept here") {
  const { org } = (await owner.send("POST", "/api/orgs", { name })).body;
  const slugs = Array.from({ length: projects }, (_, i) => `export-${i}-${short()}`);
  for (const project of slugs) expect((await owner.send("POST", `/api/orgs/${org.id}/projects`, { project })).status).toBe(201);
  return { id: org.id as string, project: slugs[0]!, slugs, url: `/api/orgs/${org.id}/export` };
}
const addMember = (orgId: string, who: Person, role: string) =>
  run("INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, '2026-01-01')", orgId, who.id, role);

const blueprintOf = (project: string) => studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(project));
const inBlueprint = <T>(project: string, look: (sql: SqlStorage, state: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(blueprintOf(project) as never, (_, state) => look(state.storage.sql as SqlStorage, state as unknown as DurableObjectState));
const describeProject = (owner: Person, project: string, text: string) =>
  owner.send("POST", `/api/projects/${project}/ops`, {
    summary: text,
    ops: [{ opId: crypto.randomUUID(), type: "set_metadata", metadata: { displayName: text } }],
  });

/** Writes a row with `values`; every other text column says where it is from, so that a file shows what it took. */
async function plant(table: string, mark: string, values: Record<string, string | number | null>): Promise<void> {
  const { sql } = (await db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(table).first<{ sql: string }>())!;
  const row: Record<string, unknown> = {};
  for (const { name, type, pk } of await columnsOf(table)) {
    const allowed = new RegExp(`"?${name}"? IN \\(\\s*'([^']+)'`).exec(sql)?.[1];
    const text = `${mark}:${table}.${name}:${short()}`;
    if (name in values) {
      row[name] = values[name];
      continue;
    }
    row[name] =
      allowed ?? (/int|real/i.test(type) ? (pk ? Math.floor(Math.random() * 1e9) : 1) : name.endsWith("_json") ? JSON.stringify({ [text]: text }) : text);
  }
  const names = Object.keys(row);
  await db
    .prepare(`INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
    .bind(...Object.values(row))
    .run();
}

beforeAll(async () => {
  await ensureStudioD1Schema(db);
  // Made on first use by a deploy (restore-points.ts).
  await run(
    "CREATE TABLE IF NOT EXISTS deploy_restore_points (project_id TEXT NOT NULL, env_name TEXT NOT NULL, deploy_id TEXT NOT NULL, database_id TEXT NOT NULL, bookmark TEXT NOT NULL, created_at TEXT NOT NULL, org_id TEXT)",
  );
});

describe("what goes into a file", () => {
  const partsOf = (table: string) => [EXPORT_TABLES[table]!.person, EXPORT_TABLES[table]!.organization, EXPORT_TABLES[table]!.project].flatMap((p) => p ?? []);

  test("is decided for every table, and a table that is left out has a reason", async () => {
    const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    const real = (results ?? []).map((row) => row.name).filter((name) => !/^(sqlite_|_cf_|d1_)/.test(name));
    const known = new Set([...real, ...Object.keys(STORED_TABLES)]);
    expect([...known].filter((table) => !(table in EXPORT_TABLES))).toEqual([]);
    expect(Object.keys(EXPORT_TABLES).filter((table) => !known.has(table))).toEqual([]);
    const undecided = Object.entries(EXPORT_TABLES).filter(([table, { leftOut }]) => (partsOf(table).length === 0) !== (leftOut?.trim().length ?? 0) > 10);
    expect(undecided.map(([table]) => table)).toEqual([]);
  });

  test("is decided for every column, by name, and none of them holds a secret", async () => {
    const wrong: string[] = [];
    for (const [table, { without = {}, leftOut }] of Object.entries(EXPORT_TABLES)) {
      if (leftOut) continue;
      const names = (await columnsOf(table)).map((column) => column.name);
      expect(names.length, table).toBeGreaterThan(0);
      const taken = partsOf(table).flatMap((part) => [...part.columns, ...Object.keys(part.also ?? {}).filter((name) => names.includes(name))]);
      const not = Object.entries(without).flatMap(([columns, why]) => {
        if (why.trim().length < 3) wrong.push(`${table}: ${columns} without a reason`);
        return columns.split(", ");
      });
      for (const name of names) if (!taken.includes(name) && !not.includes(name)) wrong.push(`${table}.${name} is not decided`);
      for (const name of [...taken, ...not]) if (!names.includes(name)) wrong.push(`${table}.${name} is not there`);
      for (const name of taken)
        if (/hash|cipher|_iv|^iv|dek|hint|last4|password|verifier|endpoint|p256|^auth$|secret|bookmark|accessToken|refreshToken|idToken|^token$/i.test(name))
          wrong.push(`${table}.${name} must not be in a file`);
    }
    expect(wrong).toEqual([]);
  });

  test("is decided for the Durable Objects and each table in a blueprint's", async () => {
    expect(Object.keys(EXPORT_OBJECTS).sort()).toEqual(Object.keys(STORED_OBJECTS).sort());
    const owner = await person("tables");
    const { project } = await organization(owner);
    // Makes the tables that are made on first use.
    await runInDurableObject(blueprintOf(project) as never, (instance) =>
      (instance as { armApprovalExpiry: (project: string) => Promise<unknown> }).armApprovalExpiry(project),
    );
    await inBlueprint(project, (sql) => {
      const real = sql.exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'",
      );
      const names = real.toArray().map((row) => row.name);
      expect(names).toContain("approval_expiry_watch");
      expect(names.filter((name) => !(name in EXPORT_BLUEPRINT_TABLES))).toEqual([]);
      for (const [name, { list, columns = [], without = {}, leftOut }] of Object.entries(EXPORT_BLUEPRINT_TABLES)) {
        expect(list === undefined, name).toBe((leftOut ?? "").length > 5);
        if (!list) continue;
        const there = sql.exec<{ name: string }>(`PRAGMA table_info(${name})`).toArray();
        const decided = [...columns, ...Object.keys(without).flatMap((names) => names.split(", "))];
        expect(decided.sort(), name).toEqual(there.map((row) => row.name).sort());
      }
    });
  });

  test("an organization's file has what the list says from each table, and nothing else: no secret, nobody else's", async () => {
    const owner = await person("owner");
    const other = await person("other");
    const org = await organization(owner);
    const theirs = await organization(other);
    const projectTables: string[] = [];
    for (const [table, stored] of Object.entries(STORED_TABLES)) {
      // Most of these are there already; a row in studio_switches would stop new accounts for the other tests.
      if (["studio_switches", "user", "session", "account", "projects", "studio_orgs", "studio_org_members", "connected_project_groups"].includes(table))
        continue;
      for (const [mark, orgId, project, who] of [
        ["OURS", org.id, org.project, owner.id],
        ["THEIRS", theirs.id, theirs.project, other.id],
      ] as const)
        await plant(table, mark, {
          ...(stored.org ? { [stored.org]: orgId } : {}),
          ...(stored.project ? { [stored.project]: project } : {}),
          ...(stored.person ? { [stored.person]: who } : {}),
          ...(table.startsWith("studio_audit_log") ? { org_id: orgId, project_id: project } : {}),
          ...(table === "deploy_tokens" ? { auth_kind: "oauth" } : {}),
          ...(table === "deploy_restore_points" ? { org_id: orgId } : {}),
        });
      if (EXPORT_TABLES[table]!.project) projectTables.push(table);
    }
    // A row of a project's name under another organization: left from an earlier project with that name.
    for (const table of ["deployments", "deploy_restore_points"]) await plant(table, "THEIRS", { project_id: org.project, org_id: theirs.id });
    // A Cloudflare account that somebody else in it has not finished connecting.
    await plant("deploy_tokens", "THEIRS", { org_id: org.id, auth_kind: "oauth", created_by: other.id, pending_at: "2026" });

    const file = await owner.send("GET", org.url);
    expect(file.status).toBe(200);
    expect(file.text).not.toContain("THEIRS");
    expect(file.text).not.toContain(theirs.project);
    expect(file.text).not.toContain(other.email);
    const shown = new Set([...file.text.matchAll(/OURS:([\w]+\.[\w]+):/g)].map((match) => match[1]!));
    const expected: string[] = [];
    for (const [table, { organization: ofOrg, project: ofProject }] of Object.entries(EXPORT_TABLES)) {
      if (["studio_orgs", "studio_org_members", "connected_project_groups", "projects"].includes(table)) continue;
      const types = new Map((await columnsOf(table)).map((column) => [column.name, column.type]));
      for (const column of [...(ofOrg?.columns ?? []), ...(ofProject?.columns ?? [])])
        if (!/int|real/i.test(types.get(column) ?? "")) expected.push(`${table}.${column}`);
    }
    expect([...shown].filter((column) => !expected.includes(column))).toEqual([]);
    // What is not there was given a real value above: an id of the person, the project, a word its CHECK allows.
    const given = /\.(user_id|project_id|created_by|actor_id|updated_by|invited_by|auth_kind|role|status|step|env_name|kind|partner_type|operation)$/;
    expect(expected.filter((column) => !shown.has(column) && !given.test(column))).toEqual([]);
    expect(projectTables.length).toBeGreaterThan(12);

    expect(file.body.organization).toMatchObject({ id: org.id, name: "Kept here" });
    expect(file.body.members).toEqual([{ userId: owner.id, role: "owner", createdAt: expect.any(String), name: "owner" }]);
    expect(file.body.projects.map((p: Json) => p.project.projectId)).toEqual([org.project]);
    expect(file.body.end).toEqual({ complete: true, missing: [] });
    expect(Object.keys(file.body).at(-1)).toBe("end");
    // Each list is explained, and what is left out has its reason in the file.
    for (const key of [...Object.keys(file.body), ...Object.keys(file.body.projects[0])])
      if (!["about", "end"].includes(key)) expect(file.body.about.whatEachPartIs[key], key).toBeTruthy();
    expect(file.body.about.notInThisFile.length).toBeGreaterThan(10);

    const own = await owner.send("GET", "/api/me/export");
    expect(own.text).not.toContain("THEIRS");
    expect(own.text).not.toContain(other.id);
    expect(own.body.end.complete).toBe(true);
    const inOwn = own.body.organizationsYouAreAloneIn.find((o: Json) => o.organization.id === org.id);
    expect(inOwn.projects).toEqual(file.body.projects);
  });

  test("takes addresses, network facts and key hints out of the log, and leaves a blueprint whole", async () => {
    const owner = await person("log");
    const org = await organization(owner);
    expect((await describeProject(owner, org.project, "Write to sales@shop.example")).status).toBe(200);
    const suggested = await owner.send("POST", `/api/projects/${org.project}/ops`, {
      mode: "propose",
      summary: "Another name",
      ops: [{ opId: crypto.randomUUID(), type: "set_metadata", metadata: { displayName: "Another" } }],
    });
    expect(suggested.status).toBeLessThan(300);
    const details = {
      email: "asked@example.test",
      keyHint: "sk_…9f2a",
      ref: "stripe",
      note: `by ${owner.email} for asked@example.test, npm@1.2.3`,
      deep: [{ ipHash: "sha256:1", workspaceId: "w", tokenId: "mcp_1", value: "x" }],
      bookmark: "b",
    };
    await plant("studio_audit_logs", "LOG", { org_id: org.id, ts: "2026-01-01T00:00:00.000Z", details_json: JSON.stringify(details) });
    await plant("deploy_tokens", "LOG", { org_id: org.id, account_name: "Asked@example.test's Account", auth_kind: "oauth", pending_at: null });
    const file = await owner.send("GET", org.url);
    const row = file.body.activity.find((r: Json) => r.details?.ref === "stripe");
    expect(row.details).toEqual({ ref: "stripe", note: `by ${owner.email} for (email address), npm@1.2.3`, deep: [{ tokenId: "mcp_1", value: "x" }] });
    expect(file.text.toLowerCase()).not.toContain("asked@example.test");
    expect(file.text).not.toMatch(/sha256:|9f2a/);
    expect(file.body.cloudflareAccounts[0].accountName).toBe("(email address)'s Account");
    expect(JSON.stringify(file.body.projects[0].blueprint)).toContain("sales@shop.example");
    expect(file.body.projects[0].proposals).toMatchObject([
      { summary: "Another name", status: "pending", actor: { type: "human", id: owner.id }, ops: [{ metadata: { displayName: "Another" } }], reviewedBy: null },
    ]);
    expect(file.body.projects[0].revisions[0]).toMatchObject({ summary: "Write to sales@shop.example", authorId: owner.id, ops: [{ type: "set_metadata" }] });
  });

  test("a person's file has their account and what they did, and little of an organization they left", async () => {
    const me = await person("me");
    const colleague = await person("colleague");
    const org = await organization(colleague, 1, "Together");
    await addMember(org.id, me, "builder");
    expect((await describeProject(me, org.project, "Mine")).status).toBe(200);
    await run(
      "INSERT INTO studio_mcp_tokens (id, org_id, user_id, client_name, token_hash, scopes, created_at, project_id) VALUES (?, ?, ?, 'My agent', ?, '[\"read\"]', '2026', ?)",
      `mcp_${short()}`,
      org.id,
      me.id,
      `hash-${short()}`,
      org.project,
    );
    const connected = { ref: "mine", accountId: "acc_1", accountName: "Somebody's Account" };
    await plant("studio_audit_logs", "MINE", { org_id: org.id, actor_id: me.id, ts: "2026-01-01T00:00:00.000Z", details_json: JSON.stringify(connected) });
    const during = await me.send("GET", "/api/me/export");
    expect(during.body.whatYouDid.find((row: Json) => row.details?.ref === "mine").details).toEqual({ ref: "mine", accountId: "acc_1" });
    expect(during.body.profile).toMatchObject({ id: me.id, email: me.email, name: "me" });
    expect(during.body.waysToSignIn).toMatchObject([{ providerId: "credential" }]);
    expect(during.body.sessions).toHaveLength(1);
    expect(during.body.memberships.map((m: Json) => m.orgName)).toContain("Together");
    expect(during.body.agentTokens).toMatchObject([{ clientName: "My agent", orgId: org.id, projectId: org.project }]);
    expect(during.body.whatYouDid.some((row: Json) => row.projectId === org.project && row.details)).toBe(true);
    // Their file names nobody else and has nothing of an organization with others in it.
    expect(during.text).not.toContain(colleague.id);
    expect(during.body.organizationsYouAreAloneIn.map((o: Json) => o.organization.id)).not.toContain(org.id);
    const { results } = await db
      .prepare(`SELECT "token" AS secret FROM "session" UNION SELECT "password" FROM "account" WHERE "password" IS NOT NULL`)
      .all<Json>();
    for (const { secret } of results ?? []) expect(during.text).not.toContain(secret);

    await run("DELETE FROM studio_org_members WHERE org_id = ? AND user_id = ?", org.id, me.id);
    const after = await me.send("GET", "/api/me/export");
    expect(after.body.whatYouDid.length).toBeGreaterThanOrEqual(during.body.whatYouDid.length);
    expect(after.body.agentTokens).toMatchObject([{ clientName: "My agent", orgId: null, projectId: null }]);
    expect(after.text).not.toContain(org.project);
    expect(after.text).not.toContain(org.id);
    expect(after.text).not.toContain("Together");
  });
});

describe("who gets a file", () => {
  test("an owner with a new sign-in, not another role, an agent, a stranger or an older session", async () => {
    const owner = await person("roles");
    const org = await organization(owner);
    for (const role of ["admin", "builder", "viewer"]) {
      const member = await person(role);
      await addMember(org.id, member, role);
      const answer = await member.send("GET", org.url);
      expect([answer.status, answer.body.error.code]).toEqual([403, "FORBIDDEN_ROLE"]);
    }
    const stranger = await person("stranger");
    for (const url of [org.url, "/api/orgs/org_nothing/export"]) {
      const answer = await stranger.send("GET", url);
      expect([answer.status, answer.body.error.code]).toEqual([403, "FORBIDDEN_ORG"]);
    }
    const secret = `px_mcp_${short()}`;
    await run(
      'INSERT INTO studio_mcp_tokens (id, org_id, user_id, client_name, token_hash, scopes, created_at, project_id) VALUES (?, ?, ?, \'a\', ?, \'["read","edit","deploy","connect"]\', \'2026\', ?)',
      `mcp_${short()}`,
      org.id,
      owner.id,
      await sha256Hex(secret),
      org.project,
    );
    for (const url of [org.url, "/api/me/export"]) {
      expect((await owner.send("GET", url, undefined, studioEnv, null)).status).toBe(401);
      const agent = await owner.send("GET", url, undefined, studioEnv, secret);
      expect([agent.status, agent.body.error.code]).toEqual([403, "FORBIDDEN_TOKEN_CALLER"]);
    }

    await run(`UPDATE "session" SET "createdAt" = ? WHERE "userId" = ?`, new Date(Date.now() - 11 * 60_000).toISOString(), owner.id);
    for (const url of [org.url, "/api/me/export"]) {
      const old = await owner.send("GET", url);
      expect([old.status, old.body.error.code]).toEqual([403, "EXPORT_SIGN_IN_AGAIN"]);
    }
  });

  test("an invitation names its organization, but not while that or the inviter is suspended", async () => {
    for (const stopped of ["nobody", "organization", "person"]) {
      const invited = await person("invited");
      const inviter = await person("inviter");
      const org = await organization(inviter);
      await plant("studio_org_invites", "INVITE", {
        org_id: org.id,
        email: invited.email,
        invited_by: inviter.id,
        status: "pending",
        expires_at: "2999-01-01T00:00:00.000Z",
      });
      if (stopped !== "nobody")
        await run(
          "INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES (?, ?, 'test', '2026', 'x')",
          stopped,
          stopped === "person" ? inviter.id : org.id,
        );
      const { body, text } = await invited.send("GET", "/api/me/export");
      expect(body.invitationsToYou, stopped).toMatchObject([{ status: "pending", orgName: stopped === "nobody" ? expect.any(String) : null }]);
      expect(text).not.toContain(inviter.email);
    }
  });

  test("not somebody who is suspended, and not a suspended organization", async () => {
    const owner = await person("stopped");
    const org = await organization(owner);
    const suspend = (kind: string, id: string) =>
      run("INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES (?, ?, 'test', '2026', 'x')", kind, id);
    await suspend("organization", org.id);
    expect((await owner.send("GET", org.url)).body.error.code).toBe("ORGANIZATION_SUSPENDED");
    const own = await owner.send("GET", "/api/me/export");
    expect(own.text).not.toContain(org.project);
    expect(own.body.end).toMatchObject({ complete: false, missing: [{ what: "Organization Kept here", why: expect.stringContaining("suspended") }] });
    await suspend("person", owner.id);
    expect((await owner.send("GET", "/api/me/export")).body.error.code).toBe("ACCOUNT_SUSPENDED");
  });

  test("only so many an hour, and each one is in the log first", async () => {
    const owner = await person("often");
    const org = await organization(owner);
    const logged = async () =>
      (
        await db
          .prepare("SELECT org_id, action, status, details_json FROM studio_audit_logs WHERE actor_id = ? AND action LIKE '%.export'")
          .bind(owner.id)
          .all<Json>()
      ).results;
    await owner.send("GET", `${org.url}?list=members`);
    expect(await logged()).toEqual([{ org_id: org.id, action: "org.export", status: "started", details_json: '{"list":"members"}' }]);
    await owner.send("GET", "/api/me/export");
    expect((await logged())!.map((row) => `${row.org_id} ${row.action}`).sort()).toEqual(
      [`${org.id} org.export`, `${org.id} org.export`, "studio-people person.export"].sort(),
    );

    const few = { ...studioEnv, PX_RATE_LIMITS: '{"export":{"limit":1,"windowSeconds":3600},"export-part":{"limit":2,"windowSeconds":3600}}' } as StudioApiEnv;
    const refused = await owner.send("GET", org.url, undefined, few);
    expect([refused.status, refused.body.error.code]).toEqual([429, "RATE_LIMITED"]);
    // The rest of a file that did not hold everything has a limit of its own.
    const part = async () => (await owner.send("GET", `${org.url}?list=members`, undefined, few)).status;
    expect([await part(), await part()]).toEqual([200, 429]);
    // All projects after a name are as good as the whole file, and count as one.
    expect((await owner.send("GET", `${org.url}?after=a`, undefined, few)).status).toBe(429);
    const noLog = before(/INSERT INTO studio_audit_logs/, () => Promise.reject(new Error("no log")));
    expect((await owner.send("GET", org.url, undefined, noLog)).status).toBe(500);
  });

  test("a part that is not there is refused", async () => {
    const owner = await person("parts");
    const org = await organization(owner);
    const foreign = await organization(await person("foreign"));
    for (const query of [
      "list=nothing",
      "list=blueprint",
      "before=3",
      "list=members&before=x",
      "list=members&before=1;",
      "after=A B",
      "list=deploys",
      "project=../x",
    ])
      expect((await owner.send("GET", `${org.url}?${query}`)).body.error?.code, query).toBe("EXPORT_PART_UNKNOWN");
    expect((await owner.send("GET", `/api/me/export?project=${org.project}`)).status).toBe(400);
    for (const query of [`project=${foreign.project}`, `project=${foreign.project}&list=revisions`, `project=nothing-here`])
      expect((await owner.send("GET", `${org.url}?${query}`)).status).toBe(404);
  });
});

describe("the download", () => {
  test("is a file no browser opens or keeps, and it comes while it is read, one project at a time", async () => {
    const owner = await person("stream");
    const org = await organization(owner, 3);
    const asked: string[] = [];
    const real = studioEnv.BLUEPRINT_DO;
    const watched = {
      ...studioEnv,
      BLUEPRINT_DO: {
        idFromName: (name: string) => (asked.push(name), real.idFromName(name)),
        get: (id: DurableObjectId) => real.get(id),
      },
    } as unknown as StudioApiEnv;
    const res = await owner.raw(org.url, watched);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "content-type": "application/json; charset=utf-8",
      "content-disposition": expect.stringMatching(/^attachment; filename="tangebricks-organization-\d{4}-\d\d-\d\d\.json"$/),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    const reader = res.body!.getReader();
    let text = "";
    const sorted = [...org.slugs].sort();
    for (const [i, project] of sorted.entries()) {
      while (!text.includes(`"project": {"projectId":"${project}"`)) text += new TextDecoder().decode((await reader.read()).value);
      expect(asked).toEqual(sorted.slice(0, i + 1));
    }
    await reader.cancel();
    expect(() => JSON.parse(text)).toThrow();
  });

  test("changes nothing: no row, no state of a project, no alarm", async () => {
    const owner = await person("reads");
    const org = await organization(owner);
    await describeProject(owner, org.project, "Before");
    const everything = async () => {
      const { results } = await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")
        .all<{ name: string }>();
      const rows: Json = {};
      for (const { name } of results ?? [])
        if (!/^studio_audit_log|^px_rate_limits|^sqlite_/.test(name)) rows[name] = (await db.prepare(`SELECT * FROM "${name}"`).all()).results;
      rows.blueprint = await inBlueprint(org.project, async (sql, state) => [
        sql.exec("SELECT name FROM sqlite_master").toArray(),
        ...["project_meta", "revisions", "snapshots", "proposals"].map((table) => sql.exec(`SELECT * FROM ${table}`).toArray()),
        await state.storage.getAlarm(),
      ]);
      return JSON.stringify(rows);
    };
    const was = await everything();
    expect((await owner.send("GET", org.url)).body.end.complete).toBe(true);
    expect((await owner.send("GET", "/api/me/export")).body.end.complete).toBe(true);
    expect(await everything()).toBe(was);
  });

  test("what does not fit is named with an address, and following those gives each entry once", async () => {
    const owner = await person("long");
    const org = await organization(owner, 2);
    const project = [...org.slugs].sort()[0]!;
    await describeProject(owner, project, "First");
    await inBlueprint(project, (sql) => {
      const big = JSON.stringify([{ type: "note", text: "x".repeat(60_000) }]);
      for (let i = 2; i <= 451; i += 1)
        sql.exec(
          "INSERT INTO revisions (revision, parent_revision, author_type, author_id, summary, ops_json, inverse_ops_json, semantic_hash, created_at) VALUES (?, ?, 'human', 'x', ?, ?, '[]', 'h', '2026')",
          i,
          i - 1,
          `r${i}`,
          i > 350 ? big : "[]",
        );
    });
    const rows = Array.from({ length: 5_300 }, (_, i) => ({
      id: `long-${owner.id}-${i}`,
      ts: new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 7) * 1000).toISOString(),
    }));
    await run(
      `INSERT INTO studio_audit_logs (id, ts, org_id, actor_type, actor_id, actor, action, target_ref, created_at)
       SELECT json_extract(value, '$.id'), json_extract(value, '$.ts'), ?1, 'human', ?2, ?2, 'planted', json_extract(value, '$.id'), '2026' FROM json_each(?3)`,
      org.id,
      owner.id,
      JSON.stringify(rows),
    );
    for (let i = 0; i < 230; i += 1)
      await run(
        "INSERT INTO sandbox_deploys (deploy_id, project_id, sandbox_id, status, started_at) VALUES (?, ?, 's', 'failed', '2026')",
        `d-${project}-${i}`,
        project,
      );

    const follow = async (first: Json, list: string, of: (file: Json) => Json[]) => {
      const all = of(first);
      let missing = first.end.missing as Json[];
      for (;;) {
        const next = missing.find((m) => new URLSearchParams(String(m.get).split("?")[1]).get("list") === list);
        if (!next) return all;
        const part = await owner.send("GET", next.get);
        expect(part.status, next.get).toBe(200);
        expect(Object.keys(part.body)).toEqual(["about", list, "end"]);
        expect(part.body[list].length).toBeGreaterThan(0);
        all.push(...part.body[list]);
        missing = part.body.end.missing;
      }
    };
    const file = (await owner.send("GET", org.url)).body;
    expect(file.end.complete).toBe(false);
    expect(file.projects).toHaveLength(2);
    const revisions = await follow(file, "revisions", (f) => f.projects[0].revisions);
    expect(revisions.map((r) => r.revision)).toEqual(Array.from({ length: 451 }, (_, i) => 451 - i));
    const deploys = await follow(file, "sandboxDeploys", (f) => f.projects[0].sandboxDeploys);
    expect(new Set(deploys.map((d) => d.deployId)).size).toBe(230);
    expect(deploys).toHaveLength(230);
    const activity = (await follow(file, "activity", (f) => f.activity)).filter((r) => r.action === "planted");
    expect(activity).toHaveLength(5_300);
    expect(new Set(activity.map((r) => r.targetRef)).size).toBe(5_300);
    const own = (await owner.send("GET", "/api/me/export")).body;
    const did = (await follow(own, "whatYouDid", (f) => f.whatYouDid)).filter((r) => r.action === "planted");
    expect(new Set(did.map((r) => r.targetRef)).size).toBe(5_300);
    expect(did).toHaveLength(5_300);
  }, 60_000);

  test("many projects go into more than one file", async () => {
    const owner = await person("many");
    const org = await organization(owner, 4);
    const was = EXPORT_LIMITS.projects;
    EXPORT_LIMITS.projects = 2;
    try {
      const file = (await owner.send("GET", org.url)).body;
      const [{ get }] = file.end.missing;
      const rest = (await owner.send("GET", get)).body;
      expect([...file.projects, ...rest.projects].map((p: Json) => p.project.projectId)).toEqual([...org.slugs].sort());
      expect([file.end.complete, rest.end.complete]).toEqual([false, true]);
    } finally {
      EXPORT_LIMITS.projects = was;
    }
  });
});

describe("something changes while the file is made", () => {
  /** The first read of a project's own lists. */
  const PROJECT = /FROM "projects" t/;
  const setUp = async () => {
    const owner = await person("meanwhile");
    const org = await organization(owner, 2);
    const [first, second] = [...org.slugs].sort() as [string, string];
    return { owner, org, first, second };
  };

  test("a role that is lost, a sign-out, a suspension: nothing more is read, and the file says so", async () => {
    for (const change of [
      (o: string, p: string) => run("UPDATE studio_org_members SET role = 'admin' WHERE org_id = ? AND user_id = ?", o, p),
      (_: string, p: string) => run(`DELETE FROM "session" WHERE "userId" = ?`, p),
      (o: string) => run("INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES ('organization', ?, 't', '2026', 'x')", o),
      (_: string, p: string) => run("INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES ('person', ?, 't', '2026', 'x')", p),
    ]) {
      const { owner, org, first, second } = await setUp();
      const file = await owner.send(
        "GET",
        org.url,
        undefined,
        before(PROJECT, () => change(org.id, owner.id), 1),
      );
      expect(file.body.projects.map((p: Json) => p.project.projectId)).toEqual([first]);
      expect(file.body.activity).toEqual([]);
      expect(file.body.end.complete).toBe(false);
      expect(file.body.end.missing[0]).toMatchObject({ what: `Project ${second} and all after it`, why: expect.stringContaining("your role changed") });
    }
  });

  test("before anything was read: no file", async () => {
    const { owner, org } = await setUp();
    const change = () => run("DELETE FROM studio_org_members WHERE org_id = ?", org.id);
    const answer = await owner.send("GET", org.url, undefined, before(/FROM "studio_orgs" t/, change));
    expect([answer.status, answer.body.error.code]).toEqual([403, "FORBIDDEN_ORG"]);
  });

  test("a deleted project is not in it, and no state is made for it", async () => {
    const { owner, org, first, second } = await setUp();
    const file = await owner.send(
      "GET",
      org.url,
      undefined,
      before(PROJECT, () => run("DELETE FROM projects WHERE project_id = ?", first)),
    );
    expect(file.body.projects.map((p: Json) => p.project.projectId)).toEqual([second]);
    expect(file.body.end).toEqual({ complete: true, missing: [], projectsDeletedMeanwhile: [first] });
  });

  test("a project's name that another organization took meanwhile gives nothing of it", async () => {
    const { owner, org, first } = await setUp();
    const file = await owner.send(
      "GET",
      org.url,
      undefined,
      before(
        PROJECT,
        async () => {
          await inBlueprint(first, (sql) => void sql.exec("UPDATE project_meta SET org_id = 'org_other', current_state = '{\"theirs\":1}'"));
          await run("UPDATE projects SET org_id = 'org_other' WHERE project_id = ?", first);
        },
        0,
        true,
      ),
    );
    expect(file.text).not.toContain("theirs");
    expect(file.body.end.projectsDeletedMeanwhile).toEqual([first]);

    // The project is still this organization's, but what is stored for it says something else: that is not "deleted".
    const { owner: other, org: its, first: odd } = await setUp();
    await inBlueprint(odd, (sql) => void sql.exec("UPDATE project_meta SET org_id = 'org_other', current_state = '{\"theirs\":1}'"));
    const answer = await other.send("GET", its.url);
    expect(answer.text).not.toContain("theirs");
    expect(answer.body.end).toMatchObject({ complete: false, missing: [{ what: `Project ${odd}` }] });
    const list = await other.send("GET", `${its.url}?project=${odd}&list=revisions`);
    expect(list.body).toMatchObject({ revisions: [], end: { complete: false } });
  });

  test("what is asked for by itself says when it is not all, or its project is gone", async () => {
    const { owner, org, first, second } = await setUp();
    await inBlueprint(first, (sql) =>
      sql.exec(
        "INSERT INTO revisions (revision, parent_revision, author_type, author_id, summary, ops_json, inverse_ops_json, semantic_hash, created_at) VALUES (1, 0, 'human', 'x', 's', '[{', '[]', 'h', '2026')",
      ),
    );
    for (const query of [`project=${first}`, `project=${first}&list=revisions`]) {
      const { body } = await owner.send("GET", `${org.url}?${query}`);
      expect((body.revisions ?? body.projects[0].revisions)[0].ops).toBeNull();
      expect(body.end).toMatchObject({ complete: false, missing: [{ what: `1 values of project ${first}` }] });
    }
    // Nobody has changed this one yet: it has no revisions, and that is all of them.
    const untouched = await owner.send("GET", `${org.url}?project=${second}&list=revisions`);
    expect(untouched.body).toMatchObject({ revisions: [], end: { complete: true } });
    for (const list of ["revisions", "deploys"]) {
      const gone = before(/FROM sqlite_master WHERE type = 'table' AND name IN/, () => run("DELETE FROM projects WHERE project_id = ?", second));
      await run("INSERT OR IGNORE INTO projects (project_id, org_id, semantic_hash) VALUES (?, ?, 'h')", second, org.id);
      const { body } = await owner.send("GET", `${org.url}?project=${second}&list=${list}`, undefined, gone);
      expect(body.end.projectsDeletedMeanwhile, list).toEqual([second]);
    }
  });

  test("what can't be checked at the end is an error, or is said at the end", async () => {
    const { owner, org, first } = await setUp();
    const away = () => before(/SELECT current_revision AS revision/, () => Promise.reject(new Error("D1 is away")));
    expect((await owner.send("GET", `${org.url}?project=${first}&list=revisions`, undefined, away())).status).toBe(500);
    const { status, body } = await owner.send("GET", `${org.url}?project=${first}&list=deploys`, undefined, away());
    expect([status, body.end.complete, body.end.missing.length]).toEqual([200, false, 1]);
  });

  test("a project that is not in the file has no older entries to ask for", async () => {
    const { owner, org, first } = await setUp();
    for (let i = 0; i < 201; i += 1) await plant("deployments", "MANY", { project_id: first, org_id: org.id });
    expect((await owner.send("GET", org.url)).body.end.missing).toMatchObject([{ what: `Older entries of deploys of project ${first}` }]);
    await inBlueprint(first, (sql) => void sql.exec("UPDATE project_meta SET org_id = 'org_other'"));
    expect((await owner.send("GET", org.url)).body.end.missing).toMatchObject([{ what: `Project ${first}` }]);
  });

  test("restore points that nobody can say the organization of are named as missing", async () => {
    const { owner, org } = await setUp();
    await run("ALTER TABLE deploy_restore_points DROP COLUMN org_id");
    try {
      const { body } = await owner.send("GET", org.url);
      expect(body.end).toMatchObject({ complete: false, missing: [{ what: STORED_TABLES.deploy_restore_points!.holds }] });
    } finally {
      await run("ALTER TABLE deploy_restore_points ADD COLUMN org_id TEXT");
    }
    expect((await owner.send("GET", org.url)).body.end.complete).toBe(true);
  });

  test("a file is sent as it is written, however its address is spelled", async () => {
    const { owner, org, first } = await setUp();
    expect((await describeProject(owner, first, "about secretHashes")).status).toBe(200);
    for (const url of [org.url, org.url.replace(/export$/, "%65xport")]) {
      const { status, text } = await owner.send("GET", url);
      expect(status).toBe(200);
      // Read and written again by the middleware, it would be one line.
      expect(text).toContain('\n"end": {\n');
      expect(text).toContain("about secretHashes");
    }
  });

  test("a project that can't be read is named, and can be asked for by itself", async () => {
    const { owner, org, first, second } = await setUp();
    const file = await owner.send(
      "GET",
      org.url,
      undefined,
      before(PROJECT, () => Promise.reject(new Error("D1 is away"))),
    );
    expect(file.body.projects.map((p: Json) => p.project.projectId)).toEqual([second]);
    expect(file.body.end).toMatchObject({ complete: false, missing: [{ what: `Project ${first}`, get: `${org.url}?project=${first}` }] });
    const rest = await owner.send("GET", file.body.end.missing[0].get);
    expect(rest.body.projects.map((p: Json) => p.project.projectId)).toEqual([first]);
    expect(rest.body.end.complete).toBe(true);
  });

  test("a file that is cut off has no end and is no JSON", async () => {
    const { owner, org } = await setUp();
    const caller = { id: owner.id, email: owner.email, sessionId: "", operator: false };
    const session = await db.prepare(`SELECT "id" AS id FROM "session" WHERE "userId" = ?`).bind(owner.id).first<{ id: string }>();
    const stream = await exportStream(studioEnv, { ...caller, sessionId: session!.id }, { kind: "organization", orgId: org.id });
    const reader = stream.getReader();
    const { value } = await reader.read();
    await reader.cancel();
    const text = new TextDecoder().decode(value);
    expect(text).not.toContain('"end": {');
    expect(() => JSON.parse(text)).toThrow();
  });
});
