// Story 14.30: what a deploy, promotion, rollback or move did is recorded on the environment it was made in.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { getStudioFakeControlPlane } from "../src/deploy-client.ts";
import { sealDeployToken, upsertProjectDeployEnvironments } from "../src/security/token-vault.ts";

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB as D1Like;
const OTHER_ACCOUNT = "0f0e0d0c0b0a09080706050403020100";
const NEW_RECORD = /UPDATE project_environments\s+SET deployed_rev/;
const STATE_ONLY = /UPDATE project_environments\s+SET deployed_state_json/;
const tag = () => crypto.randomUUID().slice(0, 8);

async function call(path: string, token?: string, body?: unknown, settings: StudioApiEnv = studioEnv) {
  const res = await app.request(
    path,
    {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    settings,
  );
  const text = await res.text();
  return { status: res.status, text, body: (/^[[{]/.test(text) ? JSON.parse(text) : {}) as Record<string, any> };
}
const all = async (sql: string, ...binds: unknown[]) =>
  (
    await db
      .prepare(sql)
      .bind(...binds)
      .all<Record<string, any>>()
  ).results ?? [];

/** The Studio with `then` run just before the first statement whose SQL matches is run. */
function before(match: RegExp, then: () => Promise<unknown>, skip = 0): StudioApiEnv {
  let left = skip;
  let done = false;
  const wrap = (statement: any): any =>
    new Proxy(statement, {
      get(target, key) {
        const value = target[key];
        if (typeof value !== "function") return value;
        if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args));
        return async (...args: unknown[]) => {
          if (!done && ["run", "all", "first"].includes(String(key)) && left-- === 0) {
            done = true;
            await then();
          }
          return value.apply(target, args);
        };
      },
    });
  const wrapped = new Proxy(db as any, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => (match.test(sql) ? wrap(target.prepare(sql)) : target.prepare(sql));
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...studioEnv, STUDIO_DB: wrapped };
}

/** A project with one brick, connected to a first Cloudflare account and deployed to preview twice. */
async function world() {
  const signup = await call("/api/auth/signup", undefined, { email: `p-${tag()}@example.test`, password: "Password12345!", name: "P" });
  const owner = signup.body.token as string;
  const orgId = (await call("/api/orgs", owner, { name: "Org", slug: `org-${tag()}` })).body.id as string;
  const project = `rec-${tag()}`;
  expect((await call(`/api/orgs/${orgId}/projects`, owner, { project })).status).toBe(201);
  const path = `/api/projects/${project}`;
  const ops = [
    { opId: "op-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
    { opId: "op-2", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
    { opId: "op-3", type: "set_identity", identity: "core-auth" },
  ];
  expect((await call(`${path}/ops`, owner, { ops })).status).toBe(200);
  for (const secretName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
    const secret = {
      ref: `sec_${tag()}`,
      kind: "brick_secret",
      label: secretName,
      appOrBrick: "core-auth",
      value: `made-up-value-of-${secretName.toLowerCase()}`,
      bindTarget: { targetKind: "brick", targetId: "core-auth", secretName },
    };
    expect((await call(`${path}/secrets`, owner, secret)).status).toBe(200);
  }
  const connect = async (accountId?: string) => {
    if (!accountId) {
      const res = await call(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, owner, {
        token: "cf_valid_least_privilege_token_5544",
        projectId: project,
      });
      expect(res.status, res.text).toBe(201);
      return;
    }
    const token = await sealDeployToken(
      db,
      { orgId, accountId, accountName: "Second account", plaintextToken: `cf_valid_${tag()}`, scopes: [], createdBy: "u" },
      studioEnv,
    );
    await upsertProjectDeployEnvironments(db, { orgId, projectIds: [project], accountId, accountName: "Second account", tokenRef: token.tokenRef });
  };
  await connect();
  const deploy = (body: unknown = {}, settings?: StudioApiEnv) => call(`${path}/environments/preview/deploy`, owner, body, settings);
  const [one, two] = [await deploy(), await deploy()];
  expect([one.status, two.status], one.text + two.text).toEqual([200, 200]);
  const [first] = await all("SELECT account_id, account_name FROM project_environments WHERE project_id = ?", project);
  const records = (envName: string) =>
    all(
      "SELECT deployed_rev, build_hash, code_hash, deployed_state_json, status FROM project_environments WHERE project_id = ? AND env_name = ?",
      project,
      envName,
    );
  const history = () =>
    all("SELECT deploy_id FROM deployments WHERE project_id = ? UNION ALL SELECT deploy_id FROM project_deployments WHERE project_id = ?", project, project);
  const audits = (action: string) => all("SELECT * FROM studio_audit_logs WHERE org_id = ? AND action = ? ORDER BY rowid", orgId, action);
  return { owner, orgId, project, path, connect, deploy, one, two, first: first!, records, history, audits };
}

describe("an environment connected to another account while a deploy runs", () => {
  test.each([
    ["deploy", "preview", "environment.deploy", () => ({})],
    ["promote", "production", "environment.promote", () => ({})],
    ["rollback", "preview", "environment.rollback", (deployId: string) => ({ targetDeploymentId: deployId })],
  ] as const)("%s: is not given its record, and the answer names what was made and where", async (kind, envName, action, body) => {
    const w = await world();
    const history = await w.history();
    let connected: unknown;
    const settings = before(NEW_RECORD, async () => {
      await w.connect(OTHER_ACCOUNT);
      connected = await w.records(envName);
    });
    const res = await call(`${w.path}/environments/${envName}/${kind}`, w.owner, body(w.one.body.deployId), settings);
    expect(connected, res.text).toBeDefined();
    expect(await w.records(envName)).toEqual(connected);
    expect(await w.history()).toEqual(history);
    expect([res.status, res.body.error?.code], res.text).toEqual([409, "DEPLOYMENT_ACCOUNT_CHANGED"]);
    const { error } = res.body;
    expect(error).toMatchObject({ accountId: w.first.account_id, accountName: w.first.account_name, worker: `px-${w.project}-${envName}` });
    for (const said of [error.workerUrl, error.worker, error.database, w.first.account_name, w.first.account_id, error.deployId])
      expect(error.message).toContain(said);
    const row = (await w.audits(action)).at(-1)!;
    expect(row).toMatchObject({ status: "failed", project_id: w.project });
    expect(JSON.parse(row.details_json)).toMatchObject({ code: error.code, deployId: error.deployId, accountId: w.first.account_id, worker: error.worker });
  });

  test("one that was removed and connected again counts by its account, not by its row", async () => {
    const w = await world();
    const again = (accountId?: string) => async () => {
      await db.prepare("DELETE FROM project_environments WHERE project_id = ?").bind(w.project).run();
      await w.connect(accountId);
    };
    expect((await w.deploy({}, before(NEW_RECORD, again(OTHER_ACCOUNT)))).body.error?.code).toBe("DEPLOYMENT_ACCOUNT_CHANGED");
    expect(await w.records("preview")).toMatchObject([{ deployed_rev: null, status: "connected" }]);
    await again()();
    const same = await w.deploy({}, before(NEW_RECORD, again()));
    expect(same.status, same.text).toBe(200);
    expect(await w.records("preview")).toMatchObject([{ status: "deployed" }]);
  });

  test("an environment that is gone: the answer names what was made and where", async () => {
    const w = await world();
    const remove = () => db.prepare("DELETE FROM project_environments WHERE project_id = ?").bind(w.project).run();
    const { status, body } = await w.deploy({}, before(NEW_RECORD, remove));
    expect([status, body.error.code]).toEqual([409, "DEPLOYMENT_NOT_RECORDED"]);
    for (const said of [body.error.workerUrl, `px-${w.project}-preview`, w.first.account_id]) expect(body.error.message).toContain(said);
  });

  test("an agent's approval stays used: the app was changed", async () => {
    const w = await world();
    const issued = await call(`/api/orgs/${w.orgId}/mcp-tokens`, w.owner, {
      clientName: "agent",
      projectId: w.project,
      scopes: ["read", "edit", "deploy", "connect"],
    });
    const url = `${w.path}/environments/production/promote`;
    const asked = await call(url, issued.body.token, {});
    const approvalId = asked.body.error?.approvalId as string;
    expect(approvalId, asked.text).toBeTruthy();
    expect((await call(`${w.path}/approvals/${approvalId}/approve`, w.owner, {})).status).toBe(200);
    const res = await call(
      url,
      issued.body.token,
      { approvalId },
      before(NEW_RECORD, () => w.connect(OTHER_ACCOUNT)),
    );
    expect(res.body.error?.code, res.text).toBe("DEPLOYMENT_ACCOUNT_CHANGED");
    expect(await all("SELECT status FROM studio_approval_requests WHERE id = ?", approvalId)).toEqual([{ status: "consumed" }]);
  });
});

describe("a move from the sandbox to an account", () => {
  const MOVED_TO = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const move = (w: Awaited<ReturnType<typeof world>>, settings: StudioApiEnv) =>
    call(`${w.path}/sandbox/promote-to-byoc`, w.owner, { token: "cf_valid_token_move_0123456789", accountId: MOVED_TO, deployProduction: true }, settings);

  test.each([
    ["preview", 0],
    ["production", 1],
  ])("%s connected elsewhere while it is deployed is not given the record, and the sandbox stays", async (envName, skip) => {
    const w = await world();
    expect((await call(`${w.path}/sandbox/deploy`, w.owner, {})).status).toBe(200);
    let connected: unknown;
    const settings = before(
      NEW_RECORD,
      async () => {
        await w.connect(OTHER_ACCOUNT);
        connected = await w.records(envName);
      },
      skip,
    );
    const res = await move(w, settings);
    expect([res.status, res.body.error?.code, res.body.error?.accountId], res.text).toEqual([409, "DEPLOYMENT_ACCOUNT_CHANGED", MOVED_TO]);
    expect(await w.records(envName)).toEqual(connected);
    expect(await all("SELECT status FROM studio_sandboxes WHERE project_id = ? AND destroyed_at IS NULL", w.project)).toHaveLength(1);
  });

  test("production goes only to the account the move named", async () => {
    const w = await world();
    expect((await call(`${w.path}/sandbox/deploy`, w.owner, {})).status).toBe(200);
    const res = await move(
      w,
      before(/INSERT INTO deployments \(/, () => w.connect(OTHER_ACCOUNT)),
    );
    expect([res.status, res.body.error?.code], res.text).toEqual([409, "CONFLICT"]);
    expect(getStudioFakeControlPlane(OTHER_ACCOUNT, studioEnv).inspectWorker(OTHER_ACCOUNT, `px-${w.project}-production`)).toBeFalsy();
  });
});

describe("the data of a rollback", () => {
  /** Two deploys, the second with a migration, and the account's control plane to break. */
  async function migrated(migration: { name: string; sql: string }) {
    const w = await world();
    const ops = [{ opId: "op-9", type: "set_metadata", metadata: { displayName: "Two" } }];
    expect((await call(`${w.path}/ops`, w.owner, { ops })).status).toBe(200);
    const last = await w.deploy({ migrations: [migration], confirmDestructive: true, confirmedMigrationNames: [migration.name] });
    expect(last.status, last.text).toBe(200);
    const cp = getStudioFakeControlPlane(w.first.account_id, studioEnv) as unknown as Record<string, unknown>;
    const rollback = (body: object, settings?: StudioApiEnv) =>
      call(`${w.path}/environments/preview/rollback`, w.owner, { targetDeploymentId: w.two.body.deployId, ...body }, settings);
    return { ...w, cp, rollback };
  }
  const ADDS = { name: "0002_create_invoices.sql", sql: "CREATE TABLE invoices (id TEXT PRIMARY KEY, amount REAL);" };
  const DROPS = { name: "0002_drop_legacy.sql", sql: "DROP TABLE IF EXISTS legacy_notes;" };
  const RESTORE = { restoreData: true, confirmDataLoss: "preview" };

  test("restored in an account the environment left: the answer and the log keep the way back", async () => {
    const w = await migrated(ADDS);
    const res = await w.rollback(
      RESTORE,
      before(NEW_RECORD, () => w.connect(OTHER_ACCOUNT)),
    );
    expect([res.status, res.body.error?.code], res.text).toEqual([409, "DEPLOYMENT_ACCOUNT_CHANGED"]);
    expect(res.body.error).toMatchObject({ dataRestored: true, previous_bookmark: expect.any(String) });
    expect(res.body.error.message).toContain(res.body.error.previous_bookmark);
    expect(JSON.parse((await w.audits("environment.rollback")).at(-1)!.details_json).previous_bookmark).toBe(res.body.error.previous_bookmark);
  });

  test("a reading of the database is saved only on the environment it was read for", async () => {
    const w = await migrated(ADDS);
    await db
      .prepare(
        `UPDATE project_environments SET deployed_state_json = json_set(deployed_state_json, '$.dataStateUnknown', json('{"since":"now","reason":"test"}')) WHERE project_id = ?`,
      )
      .bind(w.project)
      .run();
    const saved = (await w.records("preview"))[0]!.deployed_state_json;
    const res = await w.rollback(
      { dryRun: true },
      before(STATE_ONLY, () => w.connect(OTHER_ACCOUNT)),
    );
    expect([res.status, res.body.error?.code], res.text).toEqual([409, "ENVIRONMENT_CHANGED"]);
    expect((await w.records("preview"))[0]!.deployed_state_json).toBe(saved);
  });

  test("code put back after a failed restore is saved only on its own environment, and the answer says so", async () => {
    const w = await migrated(DROPS);
    const saved = (await w.records("preview"))[0]!.deployed_state_json;
    w.cp.restoreD1 = async () => {
      throw new Error("time travel unavailable");
    };
    try {
      const res = await w.rollback(
        RESTORE,
        before(STATE_ONLY, () => w.connect(OTHER_ACCOUNT)),
      );
      expect([res.status, res.body.error?.code], res.text).toEqual([502, "DATA_RESTORE_FAILED"]);
      expect(res.body.error.message).toContain(w.first.account_id);
      expect((await w.records("preview"))[0]!.deployed_state_json).toBe(saved);
      const row = (await w.audits("environment.rollback.restore_data")).at(-1)!;
      expect(JSON.parse(row.details_json)).toMatchObject({ notRecorded: true, accountId: w.first.account_id });
    } finally {
      delete w.cp.restoreD1;
    }
  });
});
