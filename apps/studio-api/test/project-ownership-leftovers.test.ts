// Story 14.26: projects, environments, deployment history and audit rows stay with the organization they belong to.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app, recordStudioAuditLog } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { sealDeployToken, listProjectDeployEnvironments, markDeployTokenVerificationStatus } from "../src/security/token-vault.ts";
import { joinOrgDirectly } from "./org-member.ts";

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB as D1Like;
const GOOD_TOKEN = "cf_valid_least_privilege_token_5544";
const tag = () => crypto.randomUUID().slice(0, 8);
type Person = { token: string; id: string };

async function call(path: string, token?: string, body?: unknown, settings: StudioApiEnv = studioEnv, headers: Record<string, string> = {}) {
  const res = await app.request(
    path,
    {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    settings,
  );
  const text = await res.text();
  return { status: res.status, text, body: (/^[[{]/.test(text) ? JSON.parse(text) : {}) as Record<string, any> };
}
async function person(): Promise<Person> {
  const res = await call("/api/auth/signup", undefined, { email: `p-${tag()}@example.test`, password: "Password12345!", name: "P" });
  expect(res.status, res.text).toBe(201);
  return { token: res.body.token, id: res.body.user.id };
}
async function org(): Promise<{ id: string; owner: Person }> {
  const owner = await person();
  const res = await call("/api/orgs", owner.token, { name: "Org", slug: `org-${tag()}` });
  expect(res.status, res.text).toBe(201);
  return { id: res.body.id, owner };
}
async function world() {
  const [a, b] = [await org(), await org()];
  const project = `b-app-${tag()}`;
  expect((await call(`/api/orgs/${b.id}/projects`, b.owner.token, { project })).status).toBe(201);
  return { a, b, project };
}
const connect = async (o: { id: string; owner: Person }, project?: string, settings?: StudioApiEnv) =>
  call(`/api/orgs/${o.id}/cloudflare-tokens/verify-and-save`, o.owner.token, { token: GOOD_TOKEN, ...(project ? { projectId: project } : {}) }, settings);
const all = async (sql: string, ...binds: unknown[]) =>
  (
    await db
      .prepare(sql)
      .bind(...binds)
      .all<Record<string, any>>()
  ).results ?? [];
const audit = (orgId: string) => all("SELECT * FROM studio_audit_logs WHERE org_id = ? ORDER BY rowid", orgId);
const envRows = (project: string) => all("SELECT * FROM project_environments WHERE project_id = ? ORDER BY env_name", project);
/** The Studio with `then` run just before the first statement whose SQL matches. */
function before(match: RegExp, then: () => Promise<unknown>): StudioApiEnv {
  let done = false;
  const wrap = (statement: any, sql: string): any =>
    new Proxy(statement, {
      get(target, key) {
        const value = target[key];
        if (typeof value !== "function") return value;
        if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args), sql);
        return async (...args: unknown[]) => {
          if (!done && match.test(sql) && ["run", "all", "first"].includes(String(key))) {
            done = true;
            await then();
          }
          return value.apply(target, args);
        };
      },
    });
  const wrapped = new Proxy(db as any, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => (match.test(sql) ? wrap(target.prepare(sql), sql) : target.prepare(sql));
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...studioEnv, STUDIO_DB: wrapped };
}

/** The database with `then` run just before the batch that deletes environments. */
function beforeRepair(then: () => Promise<unknown>): StudioApiEnv["STUDIO_DB"] {
  let repairing = false;
  return new Proxy(db as any, {
    get(target, key) {
      const value = target[key];
      if (key === "prepare")
        return (sql: string) => {
          repairing ||= sql.startsWith("DELETE FROM project_environments");
          return target.prepare(sql);
        };
      if (key === "batch")
        return async (statements: unknown[]) => {
          if (repairing) await then();
          return target.batch(statements);
        };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("project create", () => {
  test.each(["claimed by another organization", "removed"])("a name that was %s during the request is not set up", async (what) => {
    const [a, b] = [await org(), await org()];
    const project = `app-${tag()}`;
    const meanwhile = async () => {
      await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(project).run();
      if (what !== "removed")
        await db
          .prepare("INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES (?, ?, 5, 'theirs', '2026-01-01')")
          .bind(project, b.id)
          .run();
    };
    const settings = before(/UPDATE projects SET current_revision = \?, semantic_hash|DO UPDATE SET\s+org_id/, meanwhile);
    const res = await call(`/api/orgs/${a.id}/projects`, a.owner.token, { project }, settings);
    expect([res.status, res.body.error?.code], res.text).toEqual([409, what === "removed" ? "PROJECT_NOT_CREATED" : "PROJECT_ALREADY_EXISTS"]);
    expect(await all("SELECT org_id, current_revision, semantic_hash FROM projects WHERE project_id = ?", project)).toEqual(
      what === "removed" ? [] : [{ org_id: b.id, current_revision: 5, semantic_hash: "theirs" }],
    );
  });
});

describe("environments recorded under another organization", () => {
  async function mismatched() {
    const w = await world();
    expect((await connect(w.b, w.project)).status).toBe(201);
    await db
      .prepare(
        "UPDATE project_environments SET org_id = ?, account_name = 'A account', token_ref = 'cf_tok_a', deployed_rev = 3, deployed_state_json = '{\"workerUrl\":\"https://a.example.test\"}' WHERE project_id = ?",
      )
      .bind(w.a.id, w.project)
      .run();
    return { ...w, path: `/api/projects/${w.project}/environment-repair` };
  }
  const CONFIRM = { confirm: true, environments: ["preview", "production"] };

  test("the owner is told what is lost, removes them, and connects again from nothing", async () => {
    const w = await mismatched();
    const refused = await connect(w.b, w.project);
    expect([refused.status, refused.body.error.message]).toEqual([409, expect.stringContaining(w.path)]);
    const told = await call(w.path, w.b.owner.token);
    expect([told.status, told.body.needed, told.body.confirmWith, told.body.lost.length]).toEqual([200, true, CONFIRM, 2]);
    for (const theirs of [w.a.id, "A account", "cf_tok_a", "a.example.test"]) expect(told.text).not.toContain(theirs);
    expect(await envRows(w.project)).toHaveLength(2);
    const listed = async () => {
      const answer = await call(`/api/projects/${w.project}/environments`, w.b.owner.token);
      for (const theirs of [w.a.id, "A account", "cf_tok_a", "a.example.test"]) expect(answer.text).not.toContain(theirs);
      return answer.body.environmentsToRepair;
    };
    expect(await listed()).toEqual(["preview", "production"]);

    const done = await call(w.path, w.b.owner.token, told.body.confirmWith);
    expect([done.status, done.body.removed], done.text).toEqual([200, ["preview", "production"]]);
    expect(await envRows(w.project)).toEqual([]);
    const row = (await audit(w.b.id)).filter((r) => r.action === "environment.repair_organization");
    expect(row.map((r) => [r.status, r.actor_id, r.project_id])).toEqual([["succeeded", w.b.owner.id, w.project]]);
    expect(JSON.stringify(row)).not.toContain(w.a.id);
    expect((await audit(w.a.id)).filter((r) => r.action === "environment.repair_organization")).toEqual([]);

    expect((await connect(w.b, w.project)).status).toBe(201);
    const fresh = await listProjectDeployEnvironments(db, { projectId: w.project });
    expect(fresh.map((e) => [e.orgId, e.deployedRev, e.status])).toEqual([
      [w.b.id, null, "connected"],
      [w.b.id, null, "connected"],
    ]);
    expect((await call(w.path, w.b.owner.token)).body.needed).toBe(false);
    expect(await listed()).toBeUndefined();
    expect((await call(w.path, w.b.owner.token, CONFIRM)).status).toBe(409);
    expect(await envRows(w.project)).toHaveLength(2);
  });

  test("nobody else can, at any role, nor an agent, and nothing happens without the confirmation", async () => {
    const w = await mismatched();
    const rows = await envRows(w.project);
    const callers: Array<[string, string | undefined, number]> = [["no session", undefined, 401]];
    for (const role of ["admin", "builder", "viewer"] as const) {
      for (const o of [w.a, w.b]) {
        const member = await person();
        await joinOrgDirectly(db, o.id, member.id, role);
        callers.push([`${role} of ${o === w.a ? "the other" : "its own"} organization`, member.token, 403]);
      }
    }
    callers.push(["owner of the other organization", w.a.owner.token, 403]);
    const agent = await call(`/api/orgs/${w.b.id}/mcp-tokens`, w.b.owner.token, {
      userId: w.b.owner.id,
      clientName: "agent",
      projectId: w.project,
      scopes: ["read", "edit", "connect"],
    });
    expect(agent.status, agent.text).toBe(201);
    callers.push(["an agent of the owner", agent.body.token, 403]);
    for (const [who, token, status] of callers) {
      expect((await call(w.path, token)).status, who).toBe(status);
      expect((await call(w.path, token, CONFIRM)).status, who).toBe(status);
    }
    for (const body of [{}, { confirm: true }, { confirm: false, environments: ["preview"] }, { ...CONFIRM, org: w.a.id }])
      expect((await call(w.path, w.b.owner.token, body)).status, JSON.stringify(body)).toBe(400);
    expect((await call(w.path, w.b.owner.token, { confirm: true, environments: ["preview"] })).status).toBe(409);
    expect((await call("/api/projects/no-such-project/environment-repair", w.b.owner.token, CONFIRM)).status).toBe(404);
    expect(await envRows(w.project)).toEqual(rows);
    expect(await all("SELECT 1 FROM projects WHERE project_id = 'no-such-project'")).toEqual([]);
  });

  test("only the confirmed environments are removed: one that needs it since then stops the repair", async () => {
    const w = await mismatched();
    await db.prepare("UPDATE project_environments SET org_id = ? WHERE project_id = ? AND env_name = 'production'").bind(w.b.id, w.project).run();
    const production = () => db.prepare("UPDATE project_environments SET org_id = ? WHERE project_id = ?").bind(w.a.id, w.project).run();
    const only = { confirm: true, environments: ["preview"] };
    const raced = await call(w.path, w.b.owner.token, only, { ...studioEnv, STUDIO_DB: beforeRepair(production) });
    expect(raced.status, raced.text).toBe(409);
    expect(await envRows(w.project)).toHaveLength(2);
    expect((await audit(w.b.id)).filter((r) => r.action === "environment.repair_organization")).toEqual([]);
    await db.prepare("UPDATE project_environments SET org_id = ? WHERE project_id = ? AND env_name = 'production'").bind(w.b.id, w.project).run();
    expect((await call(w.path, w.b.owner.token, only)).body.removed).toEqual(["preview"]);
    expect((await envRows(w.project)).map((r) => [r.env_name, r.org_id])).toEqual([["production", w.b.id]]);
  });

  test("someone who stops being an owner during the request removes nothing and leaves no row that says so", async () => {
    const w = await mismatched();
    const demote = () => db.prepare("UPDATE studio_org_members SET role = 'admin' WHERE org_id = ? AND user_id = ?").bind(w.b.id, w.b.owner.id).run();
    const res = await call(w.path, w.b.owner.token, CONFIRM, before(/^SELECT env_name FROM project_environments/, demote));
    expect(res.status, res.text).toBe(409);
    expect(await envRows(w.project)).toHaveLength(2);
    expect((await audit(w.b.id)).filter((r) => r.action === "environment.repair_organization")).toEqual([]);
  });
});

describe("deployment history", () => {
  test("a restore point of another organization's deployment is not used", async () => {
    const w = await world();
    expect((await connect(w.b, w.project)).status).toBe(201);
    const path = `/api/projects/${w.project}`;
    const ops = [{ opId: "op-1", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } }];
    expect((await call(`${path}/ops`, w.b.owner.token, { ops })).status).toBe(200);
    const deploy = async () => (await call(`${path}/environments/preview/deploy`, w.b.owner.token, {})).body.deployId as string;
    const [target] = [await deploy(), await deploy()];
    const back = { targetDeploymentId: target, dryRun: true };
    await call(`${path}/environments/preview/rollback`, w.b.owner.token, back);
    const theirs = `dep-other-${w.project}`;
    await db
      .prepare(
        `INSERT INTO deployments (deploy_id, project_id, org_id, env_name, revision, build_hash, code_hash, graph_hash, action, status, worker_url, version_id, database_id, actor_id, state_json, created_at)
         VALUES (?, ?, ?, 'preview', 1, 'b', 'c', 'g', 'deploy', 'succeeded', 'https://x.example.test', 'v', 'their-database', 'u', '{}', '2026-01-01')`,
      )
      .bind(theirs, w.project, w.a.id)
      .run();
    await db
      .prepare(
        "INSERT INTO deploy_restore_points (project_id, env_name, deploy_id, database_id, bookmark, created_at) VALUES (?, 'preview', ?, 'their-database', 'bm', '2999-01-01')",
      )
      .bind(w.project, theirs)
      .run();
    const review = await call(`${path}/environments/preview/rollback`, w.b.owner.token, back);
    expect([review.status, review.text], review.text).toEqual([200, expect.stringContaining("NO_RESTORE_POINT")]);
    expect(review.text).not.toContain("their-database");
  });

  test("a row of another organization is not listed and cannot be rolled back to", async () => {
    const w = await world();
    expect((await connect(w.b, w.project)).status).toBe(201);
    for (const [id, orgId] of [
      [`dep-own-${w.project}`, w.b.id],
      [`dep-other-${w.project}`, w.a.id],
    ])
      await db
        .prepare(
          `INSERT INTO deployments (deploy_id, project_id, org_id, env_name, revision, build_hash, code_hash, graph_hash, action, status, worker_url, version_id, database_id, actor_id, state_json, created_at)
           VALUES (?, ?, ?, 'preview', 1, 'b', 'c', 'g', 'deploy', 'succeeded', 'https://x.example.test', 'v', 'd', 'u', '{}', '2026-01-01')`,
        )
        .bind(id, w.project, orgId)
        .run();
    const listed = await call(`/api/projects/${w.project}/environments/preview/deployments`, w.b.owner.token);
    expect(listed.status, listed.text).toBe(200);
    expect(listed.text).toContain(`dep-own-${w.project}`);
    expect(listed.text).not.toContain(`dep-other-${w.project}`);
    const back = await call(`/api/projects/${w.project}/environments/preview/rollback`, w.b.owner.token, {
      targetDeploymentId: `dep-other-${w.project}`,
      dryRun: true,
    });
    expect(back.status, back.text).toBe(404);
  });

  test("a deploy or rollback whose environment was removed meanwhile does not answer success", async () => {
    const w = await world();
    expect((await connect(w.b, w.project)).status).toBe(201);
    const path = `/api/projects/${w.project}`;
    const ops = [{ opId: "op-1", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } }];
    const applied = await call(`${path}/ops`, w.b.owner.token, { ops });
    expect(applied.status, applied.text).toBe(200);
    const deploy = `${path}/environments/preview/deploy`;
    const [one, two] = [await call(deploy, w.b.owner.token, {}), await call(deploy, w.b.owner.token, {})];
    expect([one.status, two.status], one.text + two.text).toEqual([200, 200]);
    const saved = await envRows(w.project);
    const history = await all("SELECT deploy_id FROM deployments WHERE project_id = ?", w.project);

    for (const [url, body, action] of [
      [deploy, {}, "environment.deploy"],
      [`${path}/environments/preview/rollback`, { targetDeploymentId: one.body.deployId, confirmDestructive: true }, "environment.rollback"],
    ] as const) {
      const remove = () => db.prepare("DELETE FROM project_environments WHERE project_id = ?").bind(w.project).run();
      const res = await call(url, w.b.owner.token, body, before(/UPDATE project_environments\s+SET deployed_rev/, remove));
      expect([res.status, res.body.error?.code], res.text).toEqual([409, "DEPLOYMENT_NOT_RECORDED"]);
      expect(await all("SELECT deploy_id FROM deployments WHERE project_id = ?", w.project)).toEqual(history);
      expect((await audit(w.b.id)).filter((r) => r.action === action).at(-1)).toMatchObject({ status: "failed", project_id: w.project });
      for (const row of saved)
        await db
          .prepare(
            `INSERT INTO project_environments (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
              .map(() => "?")
              .join(", ")})`,
          )
          .bind(...Object.values(row))
          .run();
    }
  });
});

describe("connecting a token", () => {
  test("a record that cannot be written does not turn a connected token into a failure", async () => {
    const w = await world();
    for (const match of [/INTO onboarding_funnel_events/, /INTO studio_audit_logs/]) {
      let count = 0;
      const settings = before(/.^/, async () => {});
      const inner = settings.STUDIO_DB as any;
      const failing = new Proxy(inner, {
        get(target, key) {
          const value = target[key];
          if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value;
          return (sql: string) => {
            // The first funnel event says that a token was sent; the second is the one after the connect.
            if (match.test(sql) && ++count === (match.source.includes("funnel") ? 2 : 1)) throw new Error("no room");
            return target.prepare(sql);
          };
        },
      });
      const res = await connect(w.b, w.project, { ...studioEnv, STUDIO_DB: failing });
      expect([res.status, res.body.ok, res.body.notRecorded], res.text).toEqual([201, true, true]);
    }
  });

  test("a token removed while it was checked leaves an audit row", async () => {
    const w = await world();
    const revoke = () => db.prepare("UPDATE deploy_tokens SET status = 'revoked' WHERE org_id = ?").bind(w.b.id).run();
    const res = await connect(w.b, w.project, before(/SELECT project_id FROM projects WHERE org_id = \? ORDER BY/, revoke));
    expect([res.status, res.body.error?.code], res.text).toEqual([409, "PENDING_TOKEN_DISCARDED"]);
    expect((await audit(w.b.id)).at(-1)).toMatchObject({ action: "cloudflare_token.verify_and_save", status: "failed" });
  });

  test("a check time without a check does not make a token deploy by itself", async () => {
    const { b, project } = await world();
    const sealed = await sealDeployToken(
      db,
      { orgId: b.id, accountId: "b".repeat(32), accountName: "B", plaintextToken: GOOD_TOKEN, scopes: [], createdBy: b.owner.id },
      studioEnv,
    );
    expect(sealed.lastVerifiedAt).not.toBeNull();
    const environments = async () => (await call(`/api/projects/${project}/environments`, b.owner.token)).body.environments;
    expect(await environments()).toEqual([]);
    await markDeployTokenVerificationStatus(db, sealed.tokenRef, "active", undefined, {
      ok: true,
      status: "active",
      isGlobalApiKey: false,
      missingPermissions: [],
    });
    expect(await environments()).toHaveLength(2);
  });
});

describe("refused callers in the audit log", () => {
  const refused = (orgId: string, actorId: string, action = "x.y", more: object = {}) =>
    recordStudioAuditLog(db, {
      orgId,
      actorType: "human",
      actorId,
      action,
      status: "forbidden",
      details: { code: "FORBIDDEN_ORG", note: "their words" },
      ...more,
    });

  test("someone outside is recorded once a day per action, without what they wrote, and all of them up to a limit", async () => {
    const w = await world();
    const start = (await audit(w.b.id)).length;
    for (let i = 0; i < 3; i++) expect((await connect({ id: w.b.id, owner: w.a.owner }, "their-words")).status).toBe(403);
    const rows = (await audit(w.b.id)).slice(start);
    expect(rows.map((r) => [r.actor_id, r.status, r.project_id, JSON.parse(r.details_json)])).toEqual([
      [w.a.owner.id, "forbidden", null, { code: "FORBIDDEN_ORG", outsider: true }],
    ]);
    await refused(w.b.id, w.a.owner.id, "x.project", { projectId: w.project });
    expect((await audit(w.b.id)).at(-1)).toMatchObject({ project_id: w.project });
    // One person takes three rows at most, whatever they try, so the next person is still seen.
    for (let i = 0; i < 25; i++) await refused(w.b.id, w.a.owner.id, `x.${i}`);
    expect((await audit(w.b.id)).length - start).toBe(3);
    for (let i = 0; i < 30; i++) await refused(w.b.id, `usr_${i}`);
    const listed = (await audit(w.b.id)).slice(start);
    expect(listed.map((r) => r.actor_id).slice(3)).toEqual([...Array.from({ length: 17 }, (_, i) => `usr_${i}`), "studio"]);
    expect(listed.at(-1)).toMatchObject({ action: "audit.outsiders_limited", status: "limited" });
    expect(await all("SELECT id FROM studio_audit_log WHERE org_id = ?", w.b.id)).toHaveLength(start + 21);
  });

  test("a member's refusals are all recorded in full, whatever outsiders did", async () => {
    const w = await world();
    const viewer = await person();
    await joinOrgDirectly(db, w.b.id, viewer.id, "viewer");
    for (let i = 0; i < 21; i++) await refused(w.b.id, `usr_${i}`);
    const start = (await audit(w.b.id)).length;
    for (let i = 0; i < 2; i++) await refused(w.b.id, viewer.id);
    expect((await audit(w.b.id)).slice(start).map((r) => JSON.parse(r.details_json).note)).toEqual(["their words", "their words"]);
  });

  test("naming an organization in a header or one that does not exist writes nothing more", async () => {
    const w = await world();
    const start = (await audit(w.b.id)).length;
    for (let i = 0; i < 3; i++)
      expect((await call(`/api/projects/new-${tag()}/import`, w.a.owner.token, {}, studioEnv, { "x-org-id": w.b.id })).status).toBeGreaterThanOrEqual(400);
    expect((await audit(w.b.id)).length - start).toBeLessThanOrEqual(1);
    await refused("org_none", w.a.owner.id);
    expect(await audit("org_none")).toEqual([]);
  });
});
