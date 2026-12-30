// Story 14.30: what a deploy, promotion, rollback or move did is recorded on the environment it was made in.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { getStudioFakeControlPlane } from "../src/deploy-client.ts";
import { sealDeployToken, upsertProjectDeployEnvironments } from "../src/security/token-vault.ts";
import { before } from "./before-statement.ts";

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
  const agent = async () => {
    const issued = await call(`/api/orgs/${orgId}/mcp-tokens`, owner, {
      clientName: "agent",
      projectId: project,
      scopes: ["read", "edit", "deploy", "connect"],
    });
    const token = issued.body.token as string;
    /** The id of an approval for this request, given by the owner. */
    const approved = async (url: string, body: object) => {
      const asked = await call(url, token, body);
      const approvalId = asked.body.error?.approvalId as string;
      expect(approvalId, asked.text).toBeTruthy();
      expect((await call(`${path}/approvals/${approvalId}/approve`, owner, {})).status).toBe(200);
      return approvalId;
    };
    return { token, approved };
  };
  return { owner, orgId, project, path, connect, deploy, one, two, first: first!, records, history, audits, agent };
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
    const agent = await w.agent();
    const url = `${w.path}/environments/production/promote`;
    const approvalId = await agent.approved(url, {});
    const res = await call(
      url,
      agent.token,
      { approvalId },
      before(NEW_RECORD, () => w.connect(OTHER_ACCOUNT)),
    );
    expect(res.body.error?.code, res.text).toBe("DEPLOYMENT_ACCOUNT_CHANGED");
    expect(await all("SELECT status FROM studio_approval_requests WHERE id = ?", approvalId)).toEqual([{ status: "consumed" }]);
  });
});

test.each([
  ["deploy", "preview"],
  ["promote", "production"],
  ["rollback", "preview"],
] as const)("an approval for %s holds for the account it was given for", async (kind, envName) => {
  const w = await world();
  const agent = await w.agent();
  const url = `${w.path}/environments/${envName}/${kind}`;
  const body = kind === "rollback" ? { targetDeploymentId: w.one.body.deployId } : {};
  const approvalId = await agent.approved(url, body);
  await db.prepare("UPDATE project_environments SET account_id = ? WHERE project_id = ?").bind(OTHER_ACCOUNT, w.project).run();
  // The other account has the same database, so that only the approval stands in the way of a rollback.
  if (kind === "rollback") {
    const name = `px-${w.project}-${envName}-db`;
    const [here, there] = [w.first.account_id as string, OTHER_ACCOUNT].map((id) => getStudioFakeControlPlane(id, studioEnv));
    const { appliedMigrations } = here!.inspectDatabase(w.first.account_id, name)!;
    there!.registerToken({ token: "cf_valid_t", accountId: OTHER_ACCOUNT });
    const { uuid } = await there!.ensureDatabase(OTHER_ACCOUNT, "cf_valid_t", name);
    for (const m of appliedMigrations) await there!.applyDatabaseMigration(OTHER_ACCOUNT, "cf_valid_t", uuid, { ...m, sql: "SELECT 1" });
  }
  const res = await call(url, agent.token, { ...body, approvalId });
  expect(res.status, res.text).toBe(409);
  expect(res.body.error.code).toMatch(/^APPROVAL_/);
  expect(getStudioFakeControlPlane(OTHER_ACCOUNT, studioEnv).inspectWorker(OTHER_ACCOUNT, `px-${w.project}-${envName}`)).toBeFalsy();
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
    const { error } = res.body;
    // Production stops after the preview was deployed: the answer has both.
    const stopped = envName === "production" ? error.production : error;
    expect([res.status, stopped?.code, stopped?.accountId, error.accountId], res.text).toEqual([409, "DEPLOYMENT_ACCOUNT_CHANGED", MOVED_TO, MOVED_TO]);
    expect(await w.records(envName)).toEqual(connected);
    expect(await all("SELECT status FROM studio_sandboxes WHERE project_id = ? AND destroyed_at IS NULL", w.project)).toHaveLength(1);
  });

  test("production that cannot be planned: the move says so, and the sandbox stays", async () => {
    const w = await world();
    expect((await call(`${w.path}/sandbox/deploy`, w.owner, {})).status).toBe(200);
    const remove = () => db.prepare("DELETE FROM project_environments WHERE project_id = ? AND env_name = 'production'").bind(w.project).run();
    const res = await move(w, before(NEW_RECORD, remove, 0, true));
    expect([res.status, res.body.error?.code], res.text).toEqual([409, "MOVE_STOPPED_AT_PRODUCTION"]);
    expect(await all("SELECT status FROM studio_sandboxes WHERE project_id = ? AND destroyed_at IS NULL", w.project)).toHaveLength(1);
  });

  test("a production deploy that is refused: the answer and the log say where the preview is, and the approval stays used", async () => {
    const w = await world();
    expect((await call(`${w.path}/sandbox/deploy`, w.owner, {})).status).toBe(200);
    const agent = await w.agent();
    const url = `${w.path}/sandbox/promote-to-byoc`;
    const body = { token: "cf_valid_token_move_0123456789", accountId: MOVED_TO, deployProduction: true };
    const approvalId = await agent.approved(url, body);
    const unknown = () =>
      db
        .prepare(
          `UPDATE project_environments SET deployed_state_json = '{"dataStateUnknown":{"since":"now","reason":"test"}}' WHERE project_id = ? AND env_name = 'production'`,
        )
        .bind(w.project)
        .run();
    const res = await call(url, agent.token, { ...body, approvalId }, before(NEW_RECORD, unknown, 0, true));
    expect([res.status, res.body.error?.code, res.body.error?.reason], res.text).toEqual([409, "MOVE_STOPPED_AT_PRODUCTION", "ENVIRONMENT_STATE_UNKNOWN"]);
    expect(res.body.error.message).toContain(res.body.error.workerUrl);
    expect((await w.audits("sandbox.promote_to_byoc")).at(-1)).toMatchObject({ status: "failed" });
    expect(await all("SELECT status FROM studio_approval_requests WHERE id = ?", approvalId)).toEqual([{ status: "consumed" }]);
  });

  test("production goes only to the account the move named", async () => {
    const w = await world();
    expect((await call(`${w.path}/sandbox/deploy`, w.owner, {})).status).toBe(200);
    const res = await move(
      w,
      before(NEW_RECORD, () => w.connect(OTHER_ACCOUNT), 0, true),
    );
    expect([res.status, res.body.error?.code, res.body.error?.reason], res.text).toEqual([409, "MOVE_STOPPED_AT_PRODUCTION", "CONFLICT"]);
    expect(res.body.error.message).toContain(MOVED_TO);
    expect(res.body.error.message).toContain(res.body.error.workerUrl);
    expect(getStudioFakeControlPlane(OTHER_ACCOUNT, studioEnv).inspectWorker(OTHER_ACCOUNT, `px-${w.project}-production`)).toBeFalsy();
  });
});

/** The write that records a deploy: its environment, two history rows and the end of its claim. */
const isRecord = (statements: unknown[]) => statements.length === 4;

describe("a record that cannot be written", () => {
  const broken = async () => {
    throw new Error("D1_ERROR: made up");
  };

  test("the answer and the log say what was made, nothing is half written, and an approval stays used", async () => {
    const w = await world();
    const [saved, history] = [await w.records("production"), await w.history()];
    const agent = await w.agent();
    const url = `${w.path}/environments/production/promote`;
    const approvalId = await agent.approved(url, {});
    const res = await call(url, agent.token, { approvalId }, before(NEW_RECORD, broken));
    expect([res.status, res.body.error?.code], res.text).toEqual([500, "DEPLOYMENT_SAVE_FAILED"]);
    for (const said of [res.body.error.workerUrl, `px-${w.project}-production`, w.first.account_id]) expect(res.body.error.message).toContain(said);
    expect(res.text).not.toContain("made up");
    expect(await w.records("production")).toEqual(saved);
    expect(await w.history()).toEqual(history);
    expect(JSON.parse((await w.audits("environment.promote")).at(-1)!.details_json)).toMatchObject({
      code: "DEPLOYMENT_SAVE_FAILED",
      worker: res.body.error.worker,
    });
    expect(await all("SELECT status FROM studio_approval_requests WHERE id = ?", approvalId)).toEqual([{ status: "consumed" }]);
  });

  test("the history is written with the environment or not at all", async () => {
    const w = await world();
    const [saved, history] = [await w.records("preview"), await w.history()];
    await db
      .prepare(`CREATE TRIGGER no_history_${tag()} BEFORE INSERT ON deployments WHEN NEW.project_id = '${w.project}' BEGIN SELECT RAISE(ABORT, 'no'); END`)
      .run();
    expect((await w.deploy()).body.error?.code).toBe("DEPLOYMENT_SAVE_FAILED");
    expect(await w.records("preview")).toEqual(saved);
    expect(await w.history()).toEqual(history);
  });

  test("a log that cannot be written after a recorded deploy: still a success, and the approval stays used", async () => {
    const w = await world();
    const agent = await w.agent();
    const url = `${w.path}/environments/production/promote`;
    const approvalId = await agent.approved(url, {});
    const name = `no_log_${tag()}`;
    await db
      .prepare(
        `CREATE TRIGGER ${name} BEFORE INSERT ON studio_audit_logs WHEN NEW.project_id = '${w.project}' AND NEW.action = 'environment.promote' BEGIN SELECT RAISE(ABORT, 'no'); END`,
      )
      .run();
    const res = await call(url, agent.token, { approvalId });
    expect([res.status, res.body.notRecorded], res.text).toEqual([200, true]);
    expect(await w.records("production")).toMatchObject([{ status: "deployed" }]);
    expect(await all("SELECT status FROM studio_approval_requests WHERE id = ?", approvalId)).toEqual([{ status: "consumed" }]);
  });

  test("when it cannot be read back either, the answer does not say what the record is", async () => {
    const w = await world();
    const both = new Proxy(db as any, {
      get(target, key) {
        if (key === "batch")
          return async (statements: unknown[]) => {
            const answer = await target.batch(statements);
            if (isRecord(statements)) throw new Error("connection lost");
            return answer;
          };
        if (key === "prepare")
          return (sql: string) => {
            if (sql.startsWith("SELECT 1 AS hit FROM deployments")) return { bind: () => ({ first: broken }) };
            return target.prepare(sql);
          };
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const res = await w.deploy({}, { ...studioEnv, STUDIO_DB: both });
    expect(res.body.error?.code, res.text).toBe("DEPLOYMENT_SAVE_FAILED");
    expect(res.body.error.message).toContain("couldn't check whether this was saved");
    expect(res.body.error.message).not.toContain("still shows");
  });

  test("when only the answer of the write was lost, the deploy is recorded and succeeds", async () => {
    const w = await world();
    const lost = new Proxy(db as any, {
      get(target, key) {
        if (key === "batch")
          return async (statements: unknown[]) => {
            const answer = await target.batch(statements);
            if (isRecord(statements)) throw new Error("connection lost");
            return answer;
          };
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const res = await w.deploy({}, { ...studioEnv, STUDIO_DB: lost });
    expect(res.status, res.text).toBe(200);
    expect((await w.history()).filter((h) => h.deploy_id === res.body.deployId)).toHaveLength(2);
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

  test("restored, and the log cannot be written: the way back is in the answer and on the environment", async () => {
    const w = await migrated(ADDS);
    await db
      .prepare(
        `CREATE TRIGGER no_log_${tag()} BEFORE INSERT ON studio_audit_logs WHEN NEW.project_id = '${w.project}' AND NEW.action = 'environment.rollback' BEGIN SELECT RAISE(ABORT, 'no'); END`,
      )
      .run();
    const res = await w.rollback(RESTORE);
    expect([res.status, res.body.notRecorded], res.text).toEqual([200, true]);
    const { lastDataRestore } = JSON.parse((await w.records("preview"))[0]!.deployed_state_json);
    expect(lastDataRestore).toMatchObject({ deployId: res.body.deployId, previousBookmark: expect.any(String) });
    expect(res.text).toContain(lastDataRestore.previousBookmark);
  });

  test("the replaced build cannot be read after a failed restore: the rollback is recorded and says so", async () => {
    const w = await migrated(DROPS);
    w.cp.restoreD1 = async () => {
      throw new Error("time travel unavailable");
    };
    try {
      const res = await w.rollback(
        RESTORE,
        before(/SELECT bundle_code FROM builds WHERE build_hash = \? AND project_id = \? LIMIT 1/, async () => {
          throw new Error("D1_ERROR: made up");
        }),
      );
      expect([res.status, res.body.error?.code, res.body.error?.revertFailed], res.text).toEqual([502, "DATA_RESTORE_FAILED", true]);
      expect((await w.audits("environment.rollback")).at(-1)).toMatchObject({ status: "succeeded" });
    } finally {
      delete w.cp.restoreD1;
    }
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

  test("code put back that cannot be saved is still reported as put back", async () => {
    const w = await migrated(DROPS);
    w.cp.restoreD1 = async () => {
      throw new Error("time travel unavailable");
    };
    try {
      const res = await w.rollback(
        RESTORE,
        before(STATE_ONLY, async () => {
          throw new Error("D1_ERROR: made up");
        }),
      );
      expect([res.status, res.body.error?.code, res.body.error?.codeRolledBack], res.text).toEqual([502, "DATA_RESTORE_FAILED", false]);
      expect(res.body.error.message).toContain("couldn't save");
      expect((await w.records("preview"))[0]!.build_hash).toBeTruthy();
      expect(await w.audits("environment.rollback")).toEqual([]);
    } finally {
      delete w.cp.restoreD1;
    }
  });
});

const refused = async () => {
  throw new Error("this write fails in the test");
};
const approvalStatus = (id: string) => all("SELECT status FROM studio_approval_requests WHERE id = ?", id);

describe("a record that fails once the app was changed", () => {
  test.each([
    ["deploy", "preview"],
    ["promote", "production"],
    ["rollback", "preview"],
  ] as const)("%s: a step that cannot be listed does not stop the work, and the approval stays used", async (kind, envName) => {
    const w = await world();
    const agent = await w.agent();
    const url = `${w.path}/environments/${envName}/${kind}`;
    if (kind === "deploy")
      expect((await call(`${w.path}/ops`, w.owner, { ops: [{ opId: "op-4", type: "enable_brick", brickId: "dynamic-entities", config: {} }] })).status).toBe(
        200,
      );
    const body = kind === "rollback" ? { targetDeploymentId: w.one.body.deployId } : {};
    const approvalId = await agent.approved(url, body);
    const res = await call(url, agent.token, { ...body, approvalId }, before(/INSERT INTO deployment_steps/, refused));
    expect([res.status, res.body.notRecorded], res.text).toEqual([200, true]);
    expect(await approvalStatus(approvalId)).toEqual([{ status: "consumed" }]);
  });

  test.each([
    ["its log", /INSERT INTO studio_audit_logs/, 1, 200],
    ["its sandbox row", /INSERT INTO studio_sandboxes/, 0, 500],
  ] as const)("sandbox deploy: %s cannot be written, and the approval stays used", async (_what, write, skip, status) => {
    const w = await world();
    const agent = await w.agent();
    const url = `${w.path}/sandbox/deploy`;
    const approvalId = await agent.approved(url, {});
    // The first audit row of the request is the approval's own.
    const res = await call(url, agent.token, { approvalId }, before(write, refused, skip));
    expect(res.status, res.text).toBe(status);
    if (status === 200) expect(res.body.notRecorded).toBe(true);
    else expect(res.body.error).toMatchObject({ code: "DEPLOYMENT_SAVE_FAILED", workerUrl: expect.stringContaining("http") });
    expect(await approvalStatus(approvalId)).toEqual([{ status: "consumed" }]);
  });

  test.each([
    ["the sandbox's row", /UPDATE studio_sandboxes\s+SET status = 'promoted'/, true],
    ["the log", /INSERT INTO studio_audit_logs/, true],
  ])("a move whose last write to %s fails is answered as made", async (what, write, destroyed) => {
    const w = await world();
    expect((await call(`${w.path}/sandbox/deploy`, w.owner, {})).status).toBe(200);
    const body = { token: "cf_valid_token_move_0123456789", accountId: "a1b2c3d4e5f60718293a4b5c6d7e8f90" };
    const name = `no_move_log_${tag()}`;
    if (what === "the log")
      await db
        .prepare(
          `CREATE TRIGGER ${name} BEFORE INSERT ON studio_audit_logs WHEN NEW.project_id = '${w.project}' AND NEW.action = 'sandbox.promote_to_byoc' BEGIN SELECT RAISE(ABORT, 'no'); END`,
        )
        .run();
    const res = await call(`${w.path}/sandbox/promote-to-byoc`, w.owner, body, what === "the log" ? studioEnv : before(write, refused));
    expect([res.status, res.body.notRecorded, res.body.sandboxDestroyed], res.text).toEqual([200, true, destroyed]);
  });
});

describe("a rollback goes back from the deployment it was reviewed against", () => {
  test.each(["a person", "an agent"])("a deploy that lands after the check: nothing is changed for %s", async (who) => {
    const w = await world();
    const agent = await w.agent();
    const url = `${w.path}/environments/preview/rollback`;
    const body = { targetDeploymentId: w.one.body.deployId };
    const approvalId = who === "an agent" ? await agent.approved(url, body) : undefined;
    let landed: string | undefined;
    // Which deployment is live is read when the rollback is planned, and once more when it holds the environment: from then on
    // no deploy can start (story 14.45), so the last moment one can land is right before.
    const settings = before(/INSERT INTO environment_deploy_claims/, async () => void (landed = (await w.deploy()).body.deployId));
    const res = await call(url, approvalId ? agent.token : w.owner, { ...body, ...(approvalId ? { approvalId } : {}) }, settings);
    expect(landed).toBeTruthy();
    expect([res.status, res.body.error?.code], res.text).toEqual([409, "ROLLBACK_LIVE_CHANGED"]);
    expect((await w.history()).map((row) => row.deploy_id)).toContain(landed);
    expect(await all("SELECT 1 FROM deployments WHERE project_id = ? AND action = 'rollback'", w.project)).toEqual([]);
    if (approvalId) expect((await call(url, agent.token, { ...body, approvalId })).body.error?.code).toBe("APPROVAL_STALE");
  });
});
