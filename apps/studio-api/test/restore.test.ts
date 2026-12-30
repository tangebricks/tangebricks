// Story 16.10: the drill of docs/bad-days.md without Cloudflare. Studio's database is filled and copied; then people lose
// access and things are deleted and deployed; then the copy is put back, and the operator's steps are taken. What somebody had
// lost must stay lost, and the check must name each thing that does not fit.
import { env as workerEnv } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "../src/blueprint-do.ts";
import { isClosed } from "../src/closed.ts";
import { app as studioApp } from "../src/index.ts";
import { defaultSandboxIdFor } from "../src/project-purge.ts";
import { checkStep } from "../src/restore-check.ts";
import type { Finding } from "../src/restore-check.ts";
import { DurableSandboxPlatform } from "../src/sandbox-do.ts";
import type { SandboxDoNamespace } from "../src/sandbox-do.ts";
import { sealDeployToken } from "../src/security/token-vault.ts";
import entry from "../src/worker.ts";

const ORIGIN = "https://studio.example.com";
const PASSWORD = "correct-horse-battery";
const raw = workerEnv as unknown as StudioApiEnv;
const db = raw.STUDIO_DB as D1Like;
let settings = {
  ...raw,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-test-token-kek-0123456789abcdef0123456789",
  PX_TELEMETRY_SECRET: "studio-test-telemetry-root-secret-0123456789",
  PX_RATE_LIMITS: JSON.stringify({ "auth-signup-ip": { limit: 1000 } }),
} as StudioApiEnv;
const close = (on: boolean) => void (settings = { ...settings, PX_STUDIO_CLOSED: on ? "on" : "" });

interface Person {
  id: string;
  email: string;
  token: string;
}
let ip = 0;
async function call(token: string | null, method: string, path: string, body?: unknown) {
  const res = await studioApp.fetch(
    new Request(ORIGIN + path, {
      method,
      headers: {
        "cf-connecting-ip": `198.51.100.${(ip = (ip + 1) % 250)}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    settings,
  );
  const text = await res.text();
  return { status: res.status, text, body: (/^[[{]/.test(text) ? JSON.parse(text) : {}) as Record<string, any> };
}
const ok = async (...args: Parameters<typeof call>) => {
  const res = await call(...args);
  expect(res.status, `${args[1]} ${args[2]}: ${res.text}`).toBeLessThan(300);
  return res.body;
};
async function person(name: string): Promise<Person> {
  const email = `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const body = await ok(null, "POST", "/api/auth/signup", { email, password: PASSWORD, displayName: name });
  return { id: body.user.id, email, token: body.token };
}
const signIn = (who: Person, password = PASSWORD) => call(null, "POST", "/api/auth/login", { email: who.email, password });
async function join(orgId: string, by: Person, who: Person, role: string) {
  const invited = await ok(by.token, "POST", `/api/orgs/${orgId}/members`, { email: who.email, role });
  await ok(who.token, "POST", `/api/me/invites/${invited.invite.id}/accept`, { expectedRole: role });
}
const organization = async (owner: Person, slug: string) => (await ok(owner.token, "POST", "/api/orgs", { name: slug, slug })).id as string;
const project = (by: Person, orgId: string, name: string) => ok(by.token, "POST", `/api/orgs/${orgId}/projects`, { project: name });
let edits = 0;
const edit = (by: Person, name: string) =>
  ok(by.token, "POST", `/api/projects/${name}/ops`, { ops: [{ opId: `e-${++edits}`, type: "set_metadata", metadata: { displayName: `Name ${edits}` } }] });
const agent = async (by: Person, orgId: string, projectId: string) =>
  (await ok(by.token, "POST", `/api/orgs/${orgId}/mcp-tokens`, { clientName: "agent", projectId, scopes: ["read", "edit"] })) as { id: string; token: string };
const platform = (name: string) => new DurableSandboxPlatform(raw.SANDBOX_DO as unknown as SandboxDoNamespace, name);
const putWorker = (name: string, buildHash: string) =>
  platform(name).putWorker({
    dispatchNamespace: "px-sandboxes",
    sandboxId: defaultSandboxIdFor(name),
    projectId: name,
    code: "export default {}",
    buildHash,
    codeHash: "c",
    graphHash: "g",
  });
const sandboxRow = (name: string, orgId: string, buildHash: string) =>
  db
    .prepare(
      `INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, build_hash, code_hash, graph_hash, preview_url, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'c', 'g', 'https://x', ?, ?)`,
    )
    .bind(defaultSandboxIdFor(name), name, orgId, buildHash, new Date().toISOString(), new Date(Date.now() + 6 * 86_400_000).toISOString())
    .run();
const one = async (sql: string, ...binds: unknown[]) =>
  db
    .prepare(sql)
    .bind(...binds)
    .first<Record<string, any>>();

/** Every row of every table, and back again as Time Travel does it: below the triggers. */
async function copyOfDatabase() {
  const named = async (type: string) =>
    (
      await db
        .prepare(
          `SELECT name, sql FROM sqlite_master WHERE type = '${type}' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND sql IS NOT NULL`,
        )
        .all<{ name: string; sql: string }>()
    ).results ?? [];
  const tables = (await named("table")).map((t) => t.name);
  const rows = new Map<string, Array<Record<string, unknown>>>();
  for (const table of tables) rows.set(table, (await db.prepare(`SELECT * FROM "${table}"`).all<Record<string, unknown>>()).results ?? []);
  return async () => {
    const triggers = await named("trigger");
    await db.batch([
      db.prepare("PRAGMA defer_foreign_keys = on"),
      ...triggers.map((t) => db.prepare(`DROP TRIGGER "${t.name}"`)),
      ...(await named("table")).map((t) => db.prepare(`DELETE FROM "${t.name}"`)),
      ...[...rows].flatMap(([table, all]) =>
        all.map((row) =>
          db
            .prepare(
              `INSERT INTO "${table}" (${Object.keys(row)
                .map((c) => `"${c}"`)
                .join(", ")}) VALUES (${Object.keys(row)
                .map(() => "?")
                .join(", ")})`,
            )
            .bind(...Object.values(row)),
        ),
      ),
      ...triggers.map((t) => db.prepare(t.sql)),
    ]);
  };
}

async function checkAll(token: string, first: object = {}) {
  const findings: Finding[] = [];
  let step = await ok(token, "POST", "/api/admin/restore/check", first);
  findings.push(...step.findings);
  while (!step.finished) {
    step = await ok(token, "POST", "/api/admin/restore/check", { after: step.next });
    findings.push(...step.findings);
  }
  return findings;
}
const about = (findings: Finding[], name: string) =>
  findings
    .filter((f) => f.project === name)
    .map((f) => f.kind)
    .sort();

let operator: Person;
beforeAll(async () => {
  operator = await person("operator");
  settings = { ...settings, PX_PLATFORM_OPERATORS: operator.id };
});

afterEach(async () => {
  close(false);
  await db.prepare("DELETE FROM studio_switches").run();
});

describe("the drill: back to an earlier moment", () => {
  it("keeps out everybody who had lost access, and names what does not fit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const [alice, bob, carol, dave, eve, gina, hugo, ida, jan] = [
      await person("alice"),
      await person("bob"),
      await person("carol"),
      await person("dave"),
      await person("eve"),
      await person("gina"),
      await person("hugo"),
      await person("ida"),
      await person("jan"),
    ];
    const u = crypto.randomUUID().slice(0, 6);
    const name = (what: string) => `${what}-${u}`;
    const main = await organization(alice, name("main"));
    const gone = await organization(gina, name("gone"));
    await join(main, alice, bob, "admin");
    await join(main, alice, carol, "admin");
    for (const p of ["stays", "edited", "dropped", "sandboxed", "reused", "lagging"]) {
      await project(alice, main, name(p));
      await edit(alice, name(p));
    }
    await project(gina, gone, name("theirs"));
    await edit(gina, name("theirs"));
    await project(gina, gone, name("taken")); // its name is used again after the organization is deleted
    await edit(gina, name("taken"));
    // Hugo lets Ida into the personal organization, and she takes it over.
    const hugos = (await one("SELECT org_id FROM studio_org_members WHERE user_id = ?", hugo.id))!.org_id as string;
    expect(hugos).toContain("org_personal_");
    await join(hugos, hugo, ida, "owner");
    await join(main, alice, hugo, "viewer");
    await sandboxRow(name("taken"), gone, "old");
    const token = await agent(alice, main, name("stays"));
    const liveToken = await agent(alice, main, name("stays"));
    const invite = await ok(alice.token, "POST", `/api/orgs/${main}/members`, { email: eve.email, role: "admin" });
    const cloudflare = await sealDeployToken(
      db,
      { orgId: main, accountId: "acc-1", accountName: "Account", plaintextToken: "raw-cloudflare-token-0001", scopes: [], createdBy: alice.id },
      settings,
    );
    await db
      .prepare(
        `INSERT INTO project_environments (project_id, org_id, env_name, account_id, account_name, token_ref, deployed_rev, build_hash, deployed_state_json, updated_at)
         VALUES (?1, ?2, 'preview', 'acc-1', 'Account', ?3, 1, 'b1', '{"secretHashes":{"OLD_KEY":"h"}}', '2026-01-01T00:00:00Z'),
                (?4, ?2, 'production', 'acc-1', 'Account', ?3, 9, 'b9', NULL, '2026-01-01T00:00:00Z'),
                (?5, ?2, 'preview', 'acc-1', 'Account', ?3, 1, 'b1', NULL, '2026-01-01T00:00:00Z')`,
      )
      .bind(name("edited"), main, cloudflare.tokenRef, name("stays"), name("dropped"))
      .run();
    await sandboxRow(name("sandboxed"), main, "b1"); // its sandbox ends before the restore
    await db
      .prepare(
        `INSERT INTO studio_approval_requests (id, org_id, project_id, action, blueprint_rev, status, requested_by_token, created_at, expires_at)
         VALUES (?, ?, ?, 'deploy', 1, 'approved', ?, ?, ?)`,
      )
      .bind(name("approval"), main, name("stays"), token.id, new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString())
      .run();
    // The mirror in the database is ahead of the contents.
    await db.prepare("UPDATE projects SET current_revision = 5 WHERE project_id = ?").bind(name("lagging")).run();
    const since = new Date().toISOString();
    const putBack = await copyOfDatabase();

    // --- What happens after that moment ---
    await ok(alice.token, "DELETE", `/api/orgs/${main}/members/${bob.id}`);
    await ok(alice.token, "PATCH", `/api/orgs/${main}/members/${carol.id}`, { role: "viewer" });
    await ok(alice.token, "DELETE", `/api/orgs/${main}/mcp-tokens/${token.id}`);
    await ok(alice.token, "DELETE", `/api/orgs/${main}/invites/${invite.invite.id}`);
    await ok(operator.token, "POST", "/api/admin/suspensions", { person: { id: dave.id }, reason: "phishing" });
    await ok(operator.token, "PUT", "/api/admin/switches/sign_ups", { stopped: true });
    await ok(eve.token, "POST", "/api/auth/change-password", { currentPassword: PASSWORD, newPassword: "eve-has-a-new-one-1" });
    await ok(alice.token, "POST", "/api/auth/logout", {});
    const aliceAgain = (await signIn(alice)).body.token as string;
    await ok(gina.token, "DELETE", `/api/orgs/${gone}`);
    await ok(ida.token, "DELETE", `/api/orgs/${hugos}/members/${hugo.id}`);
    await ok(hugo.token, "POST", "/api/me/delete", { password: PASSWORD });
    // Jan's own organization is dropped, unused, when they join another; then they go too.
    await join(main, { ...alice, token: aliceAgain }, jan, "viewer");
    expect(await one("SELECT 1 AS n FROM studio_orgs WHERE id = ?", `org_personal_${jan.id}`)).toBeNull();
    await ok(jan.token, "POST", "/api/me/delete", { password: PASSWORD });
    for (const p of ["dropped", "reused"]) await ok(aliceAgain, "DELETE", `/api/projects/${name(p)}`, { confirmProject: name(p) });
    const newer = await organization(eve, name("newer"));
    await project(eve, newer, name("reused"));
    await edit(eve, name("reused"));
    await project(eve, newer, name("taken"));
    await edit(eve, name("taken"));
    // Of a deploy whose project went meanwhile, before its rows were all removed.
    await db.batch([
      db.prepare("DROP TRIGGER trg_not_deleted_project_environments"),
      db
        .prepare(
          `INSERT INTO project_environments (project_id, org_id, env_name, account_id, account_name, token_ref, deployed_rev, updated_at) VALUES (?, ?, 'preview', 'acc-1', 'A', 'x', 2, 'later')`,
        )
        .bind(name("dropped"), main),
    ]);
    await project({ ...alice, token: aliceAgain }, main, name("born"));
    await edit({ ...alice, token: aliceAgain }, name("born"));
    await edit({ ...alice, token: aliceAgain }, name("edited"));
    await db
      .prepare(
        `UPDATE project_environments SET deployed_rev = 2, build_hash = 'b2', updated_at = '2026-02-01T00:00:00Z', deployed_state_json = '{"secretHashes":{"NEW_KEY":"h"}}' WHERE project_id = ?`,
      )
      .bind(name("edited"))
      .run();
    await putWorker(name("edited"), "b2");
    await db.prepare("UPDATE deploy_tokens SET status = 'revoked', ciphertext = NULL WHERE token_ref = ?").bind(cloudflare.tokenRef).run();

    // --- The operator closes Studio, takes the list, and the copy is put back ---
    expect((await call(operator.token, "GET", `/api/admin/restore/access-list?since=${since}`)).body.error.code).toBe("STUDIO_NOT_CLOSED");
    // A live connection that somebody still has open when Studio closes.
    const live = await studioApp.fetch(
      new Request(`${ORIGIN}/api/projects/${name("stays")}/ws`, { headers: { Upgrade: "websocket", authorization: `Bearer ${liveToken.token}` } }),
      settings,
    );
    let closedWith: number | null = null;
    live.webSocket!.addEventListener("close", (event) => void (closedWith = event.code));
    live.webSocket!.accept();
    close(true);
    const list = await ok(operator.token, "GET", `/api/admin/restore/access-list?since=${since}`);
    expect(JSON.stringify(list)).not.toContain("@example.com");
    expect(list.passwords.length).toBeGreaterThanOrEqual(1);
    await putBack();

    // What makes the steps necessary: it is all back.
    expect((await one("SELECT revoked_at FROM studio_mcp_tokens WHERE id = ?", token.id))!.revoked_at).toBeNull();
    expect(await one("SELECT 1 AS n FROM studio_org_members WHERE org_id = ? AND user_id = ?", main, bob.id)).not.toBeNull();
    expect(await one("SELECT 1 AS n FROM studio_orgs WHERE id = ?", gone)).not.toBeNull();

    // Closed: nobody gets further than signing in, whoever they are.
    for (const who of [alice.token, bob.token, token.token, null]) {
      const res = await call(who, "GET", "/api/orgs");
      expect([res.status, res.body.error.code]).toEqual([503, "STUDIO_CLOSED"]);
    }

    // A look first: nothing is done, and more than half (here the one Cloudflare connection) has to be confirmed.
    const send = (body: object) => call(operator.token, "POST", "/api/admin/restore/end-access", { list, ...body });
    const look = await send({});
    expect([look.status, look.body.would.peopleDeleted.sort()]).toEqual([422, [hugo.id, jan.id].sort()]);
    expect(look.body.would.cloudflareDisconnected).toEqual([{ organization: main, account: "acc-1" }]);
    const doubt = await send({ confirm: "end all access" });
    expect(doubt.body.error.code).toBe("ACCESS_LIST_DOUBTFUL");
    // A list for a later moment than the one restored to, and an old one, are refused.
    for (const wrong of [
      { ...list, passwords: [] },
      { ...list, takenAt: "2026-01-01T00:00:00.000Z" },
    ]) {
      expect((await send({ confirm: "end all access", list: wrong, removals: doubt.body.error.removals })).body.error.code).toBe("ACCESS_LIST_NOT_FITTING");
    }
    expect(await one("SELECT 1 AS n FROM studio_orgs WHERE id = ?", gone)).not.toBeNull();
    const done = await send({ confirm: "end all access", removals: doubt.body.error.removals });
    expect(done.status, done.text).toBe(200);
    const ended = done.body;
    expect(ended).toMatchObject({
      finished: true,
      rolesChanged: 1,
      suspendedAgain: 1,
      organizationsDeleted: [gone],
      projectsDeleted: [name("dropped")],
      deployedSince: [{ project: name("edited"), environment: "preview" }],
    });
    const removedMembers = ended.membersRemoved.map((m: { organization: string; person: string }) => `${m.organization} ${m.person}`);
    expect(removedMembers).toEqual(expect.arrayContaining([`${main} ${bob.id}`, `${hugos} ${hugo.id}`]));
    expect(await one("SELECT 1 AS n FROM studio_orgs WHERE id = ?", `org_personal_${jan.id}`)).toBeNull();
    expect(ended.projectNamesUsedAgain.sort()).toEqual([name("reused"), name("taken")]);
    expect(ended.look.projectsMadeSince.map((p: { project: string }) => p.project).sort()).toEqual([name("born"), name("reused"), name("taken")]);
    expect(ended.look.organizationsMadeSince).toContain(newer);
    expect(ended.look.organizationsWithoutOwner).toEqual([]);
    expect(await one(`SELECT 1 AS n FROM "user" WHERE "id" = ? OR "email" = ?`, hugo.id, hugo.email)).toBeNull();

    // The operator is out too, and gets in again.
    expect((await call(operator.token, "POST", "/api/admin/restore/check", {})).status).toBe(401);
    operator = { ...operator, token: (await signIn(operator)).body.token };
    expect(await ok(operator.token, "POST", "/api/admin/restore/close-connections", {})).toMatchObject({ closed: 1, failedProjects: 0, finished: true });
    await vi.waitFor(() => expect(closedWith).toBe(4403));
    const findings = await checkAll(operator.token);
    expect(about(findings, name("stays"))).toEqual(["APP_NEWER_THAN_CONTENTS"]);
    expect(about(findings, name("edited"))).toEqual(["CONTENTS_NEWER", "DEPLOY_AGAIN", "SANDBOX_NOT_ON_RECORD"]);
    expect(about(findings, name("reused"))).toEqual([]); // taken out: no row, so nobody reaches the later contents through it
    expect(await one("SELECT 1 AS n FROM studio_sandboxes WHERE project_id = ?", name("taken"))).toBeNull();
    expect(about(findings, name("sandboxed"))).toEqual(["SANDBOX_GONE"]);
    expect(about(findings, name("lagging"))).toEqual(["CONTENTS_OLDER"]);
    expect(findings.filter((f) => f.kind === "DELETIONS_LEFT")).toHaveLength(1);
    expect(JSON.stringify(findings)).not.toMatch(/Name \d|secretHashes|pxConnKey/);

    // A project made since is put back with the statement of docs/bad-days.md, before the deletions are finished.
    const born = ended.look.projectsMadeSince.find((p: { project: string }) => p.project === name("born"));
    await db
      .prepare(
        "INSERT INTO projects (project_id, org_id, unique_id, current_revision, semantic_hash, updated_at) VALUES (?, ?, ?, 0, '', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
      )
      .bind(born.project, born.organization, born.uniqueId)
      .run();
    let finish = await call(operator.token, "POST", "/api/admin/deletions/finish", {});
    for (let i = 0; finish.status === 202 && i < 5; i++) finish = await call(operator.token, "POST", "/api/admin/deletions/finish", {});
    expect(finish.status, finish.text).toBe(200);
    // The contents of the later projects are not deleted with the earlier ones of their name.
    for (const p of ["reused", "taken"]) {
      const head = await raw.BLUEPRINT_DO.get(raw.BLUEPRINT_DO.idFromName(name(p))).fetch("http://blueprint-do/head");
      expect(await head.json()).toMatchObject({ holds: true, orgId: newer, revision: 1 });
    }

    // --- Open again: each way in that was lost stays lost ---
    close(false);
    for (const who of [alice, bob, carol, dave, eve, gina]) expect((await call(who.token, "GET", "/api/orgs")).status).toBe(401);
    for (const t of [token, liveToken]) expect((await call(t.token, "GET", `/api/projects/${name("stays")}/revisions`)).status).toBe(401);
    const back = async (who: Person, password = PASSWORD) => (await signIn(who, password)).body.token as string;
    expect((await call(await back(bob), "GET", `/api/projects/${name("stays")}/revisions`)).status).toBeGreaterThanOrEqual(403);
    const viewer = await call(await back(carol), "POST", `/api/projects/${name("stays")}/ops`, {
      ops: [{ opId: "x1", type: "set_metadata", metadata: { displayName: "no" } }],
    });
    expect(viewer.status).toBe(403);
    expect((await call(await back(dave), "GET", "/api/orgs")).body.error.code).toBe("ACCOUNT_SUSPENDED");
    expect((await signIn(eve)).status).toBe(401); // the old password
    const eveToken = await back(eve, "eve-has-a-new-one-1");
    expect((await call(eveToken, "POST", `/api/me/invites/${invite.invite.id}/accept`, { expectedRole: "admin" })).status).toBeGreaterThanOrEqual(400);
    expect((await call(await back(gina), "GET", `/api/projects/${name("theirs")}/revisions`)).status).toBeGreaterThanOrEqual(403);
    expect(await one("SELECT 1 AS n FROM studio_orgs WHERE id = ?", gone)).toBeNull();
    expect((await one("SELECT expires_at < ? AS over FROM studio_approval_requests WHERE id = ?", new Date().toISOString(), name("approval")))!.over).toBe(1);
    expect(await one("SELECT status, ciphertext FROM deploy_tokens WHERE token_ref = ?", cloudflare.tokenRef)).toEqual({ status: "revoked", ciphertext: null });
    expect(await one("SELECT 1 AS n FROM studio_switches WHERE name = 'sign_ups'")).not.toBeNull();
    expect(JSON.parse((await one("SELECT secret_names_json AS n FROM environment_deploy_claims WHERE project_id = ?", name("edited")))!.n).sort()).toEqual([
      "NEW_KEY",
      "OLD_KEY",
    ]);

    // And who had access works on, in the project made since too.
    const aliceNow = await back(alice);
    expect((await ok(aliceNow, "GET", `/api/projects/${name("born")}/revisions`)).revisions).toHaveLength(1);
    await edit({ ...alice, token: aliceNow }, name("born"));
    const log = (await db.prepare("SELECT action FROM studio_audit_logs WHERE org_id = 'studio-operators'").all<{ action: string }>()).results!;
    expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(["operator.end_all_access", "operator.restore_check"]));
    await ok(operator.token, "PUT", "/api/admin/switches/sign_ups", { stopped: false });
  }, 120_000);
});

describe("the check", () => {
  it("names contents that belong to another organization", async () => {
    const [a, b] = [await organization(operator, `own-${crypto.randomUUID().slice(0, 6)}`), "org_of_somebody_else"];
    const p = `yy-${crypto.randomUUID().slice(0, 6)}`;
    await project(operator, a, p);
    await edit(operator, p);
    await db.prepare("UPDATE projects SET org_id = ? WHERE project_id = ?").bind(b, p).run();
    expect((await checkStep(settings, "yy-", 1)).findings.map((f) => f.kind)).toEqual(["PROJECT_OF_ANOTHER_ORGANIZATION"]);
  });

  it("names contents that are gone, goes on where it stopped, and says nothing of a project that fits", async () => {
    const org = await organization(operator, `check-${crypto.randomUUID().slice(0, 6)}`);
    const names = ["a", "b", "c"].map((n) => `zz-${n}-${crypto.randomUUID().slice(0, 6)}`);
    for (const n of names) {
      await project(operator, org, n);
      await edit(operator, n);
    }
    const stub = raw.BLUEPRINT_DO.get(raw.BLUEPRINT_DO.idFromName(names[1]!));
    await runInDurableObject(stub, (instance) => (instance as unknown as { purgeAllState(): Promise<void> }).purgeAllState());
    const first = await checkStep(settings, "zz-", 2);
    expect(first).toMatchObject({ checked: 2, next: names[1] });
    expect(first.findings.map((f) => [f.project, f.kind])).toEqual([[names[1], "PROJECT_EMPTY"]]);
    expect(await checkStep(settings, first.next, 2)).toEqual({ checked: 1, findings: [], next: null });
  });

  it("makes nothing in a Durable Object that was never used, and sets no alarm", async () => {
    const org = await organization(operator, `never-${crypto.randomUUID().slice(0, 6)}`);
    const never = `zzz-never-${crypto.randomUUID().slice(0, 6)}`;
    await db
      .prepare("INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES (?, ?, 3, 'x', '2026-01-01')")
      .bind(never, org)
      .run();
    const step = await checkStep(settings, "zzz-never", 5);
    expect(step.findings.map((f) => f.kind)).toEqual(["PROJECT_EMPTY"]);
    for (const stub of [
      raw.BLUEPRINT_DO.get(raw.BLUEPRINT_DO.idFromName(never)),
      raw.SANDBOX_DO!.get(raw.SANDBOX_DO!.idFromName(`${never}/${defaultSandboxIdFor(never)}`)),
    ]) {
      await runInDurableObject(stub as DurableObjectStub, async (_instance, ctx) => {
        const state = ctx as unknown as DurableObjectState;
        const tables = state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_cf%' ESCAPE '\\'").toArray();
        expect(tables).toEqual([]);
        expect((await (state.storage as unknown as { list(): Promise<Map<string, unknown>> }).list()).size).toBe(0);
        expect(await state.storage.getAlarm()).toBeNull();
      });
    }
  });

  it("does not say that a project fits when it did not answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const org = await organization(operator, `mute-${crypto.randomUUID().slice(0, 6)}`);
    const mute = `zzzz-mute-${crypto.randomUUID().slice(0, 6)}`;
    await project(operator, org, mute);
    const broken = { ...settings, BLUEPRINT_DO: { idFromName: (n: string) => n, get: () => ({ fetch: () => Promise.reject(new Error("down")) }) } };
    const step = await checkStep(broken as unknown as StudioApiEnv, "zzzz-mute", 5);
    expect(step.findings.map((f) => f.kind)).toEqual(["COULD_NOT_LOOK"]);
  });
});

describe("ending all access", () => {
  const routes: Array<[string, string, unknown?]> = [
    ["GET", "/api/admin/restore/access-list?since=2026-01-01T00:00:00Z"],
    ["POST", "/api/admin/restore/end-access", { confirm: "end all access" }],
    ["POST", "/api/admin/restore/check", {}],
    ["POST", "/api/admin/restore/close-connections", {}],
  ];

  it("is for operators only, also while Studio is closed", async () => {
    const someone = await person("someone");
    const org = await organization(operator, `op-${crypto.randomUUID().slice(0, 6)}`);
    const p = `op-${crypto.randomUUID().slice(0, 6)}`;
    await project(operator, org, p);
    const token = await agent(operator, org, p); // of an operator, and still a token
    for (const closed of [true, false]) {
      close(closed);
      for (const [method, path, body] of routes) {
        expect((await call(null, method, path, body)).status).toBe(401);
        expect((await call(someone.token, method, path, body)).status).toBe(403);
        expect((await call(token.token, method, path, body)).status).toBe(403);
      }
    }
    expect((await call(someone.token, "GET", "/api/orgs")).status).toBe(200);
  });

  it("does nothing without the confirmation, or with a list that puts most people out", async () => {
    const before = (await one('SELECT COUNT(*) AS n FROM "session"'))!.n;
    for (const body of [{}, { confirm: "yes" }, { confirm: "end all access", lst: {} }]) {
      const res = await call(operator.token, "POST", "/api/admin/restore/end-access", body);
      expect([400, 422]).toContain(res.status);
    }
    close(true);
    for (let i = 0; i < 6; i++) await person(`crowd${i}`);
    const list = await ok(operator.token, "GET", "/api/admin/restore/access-list?since=2026-01-01T00:00:00Z");
    const res = await call(operator.token, "POST", "/api/admin/restore/end-access", { confirm: "end all access", list: { ...list, members: [] } });
    expect([res.status, res.body.error.code]).toEqual([409, "ACCESS_LIST_DOUBTFUL"]);
    close(false);
    expect((await call(operator.token, "POST", "/api/admin/restore/end-access", { confirm: "end all access", list })).body.error.code).toBe(
      "STUDIO_NOT_CLOSED",
    );
    expect((await one('SELECT COUNT(*) AS n FROM "session"'))!.n).toBe(before + 6);
  });

  it("goes on with the same request when many organizations had been deleted", async () => {
    close(true);
    const list = await ok(operator.token, "GET", "/api/admin/restore/access-list?since=2026-01-01T00:00:00Z");
    const orgs = Array.from({ length: 14 }, (_, i) => `org_many_${i}_${crypto.randomUUID().slice(0, 6)}`);
    for (const org of orgs) {
      await db.prepare("INSERT INTO studio_orgs (id, name, slug, created_at) VALUES (?1, ?1, ?1, '2026-01-01')").bind(org).run();
      await db.prepare("INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, 'somebody', 'owner', '2026-01-01')").bind(org).run();
      list.deletions.push({ kind: "organization", id: org, at: "2026-06-01T00:00:00.000Z", by_person: "somebody", cloudflare_not_confirmed: 0 });
    }
    const send = () => call(operator.token, "POST", "/api/admin/restore/end-access", { confirm: "end all access", list });
    const first = await send();
    expect([first.status, first.body.finished]).toEqual([202, false]);
    const second = await send();
    expect([second.status, second.body.finished], second.text).toEqual([200, true]);
    expect((await one("SELECT COUNT(*) AS n FROM studio_orgs WHERE id LIKE 'org_many_%'"))!.n).toBe(0);
    operator = { ...operator, token: (await signIn(operator)).body.token };
  });

  it("never suspends an operator, and lets one sign in again", async () => {
    close(true);
    const list = await ok(operator.token, "GET", "/api/admin/restore/access-list?since=2026-01-01T00:00:00Z");
    list.suspensions.push({ kind: "person", id: operator.id, reason: "", suspended_at: "x", suspended_by: "x", address_digest: null, person: null });
    await ok(operator.token, "POST", "/api/admin/restore/end-access", { confirm: "end all access", list });
    operator = { ...operator, token: (await signIn(operator)).body.token };
    await ok(operator.token, "GET", "/api/admin/sign-up");
    close(false);
  });
});

describe("a closed Studio", () => {
  it("is closed by any text but a clear no, and leaves the daily clean-up out", async () => {
    for (const value of ["on", "1", "true", "yes", " ON ", "of"]) expect(isClosed({ PX_STUDIO_CLOSED: value })).toBe(true);
    for (const value of [undefined, "", " ", "off", "False", "0", "no"]) expect(isClosed({ PX_STUDIO_CLOSED: value })).toBe(false);
    const marker = `closed-${crypto.randomUUID().slice(0, 6)}`;
    await db.prepare("INSERT INTO studio_project_purges (project_id, org_id, requested_at) VALUES (?, 'o', '2026-01-01')").bind(marker).run();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await entry.scheduled({}, { ...settings, PX_STUDIO_CLOSED: "on" });
    expect(await one("SELECT 1 AS n FROM studio_project_purges WHERE project_id = ?", marker)).not.toBeNull();
  });

  it("answers /healthz and signing in, and nothing else", async () => {
    close(true);
    expect((await call(null, "GET", "/healthz")).status).toBe(200);
    expect((await call(null, "GET", "/api/auth/methods")).status).toBe(200);
    for (const [method, path] of [
      ["GET", "/api/projects"],
      ["POST", "/mcp"],
      ["POST", "/api/sign-up/start"],
      ["POST", "/api/auth/change-password"],
      ["POST", "/api/auth/link-social"],
      ["POST", "/api/me/delete"],
      ["GET", "/api/openapi.json"],
    ] as const) {
      expect((await call(operator.token, method, path)).status, path).toBe(503);
    }
    close(false);
  });
});
