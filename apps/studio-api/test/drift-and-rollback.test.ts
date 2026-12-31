import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import { app as studioApp, ensureStudioD1Schema, getProjectAssembleCount, getStudioFakeControlPlane, resetStudioDeployTestState } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { joinOrgDirectly } from "./org-member.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
  GITHUB_CLIENT_ID: "studio-gh-test-client-id",
  GITHUB_CLIENT_SECRET: "studio-gh-test-client-secret",
};

interface CallOptions {
  method?: string;
  token?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

let orgId = "";

async function callStudio(path: string, options: CallOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (orgId && !headers.has("x-org-id")) headers.set("x-org-id", orgId);

  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }

  return studioApp.fetch(
    new Request(`https://example.test${path}`, {
      method: options.method ?? (rawBody !== undefined ? "POST" : "GET"),
      headers,
      body: rawBody,
    }),
    TEST_ENV,
  );
}

describe("Story 5.5 — Studio API Drift Detection & One-Click Rollback", () => {
  const VALID_CF_TOKEN = "cf_scoped_valid_token_story55_least_privilege";
  let ownerSessionToken = "";
  let testCounter = 0;

  beforeEach(async () => {
    testCounter += 1;
    resetStudioDeployTestState();
    await applyMigration(studioDb, studioAuthOrgsSql);
    await applyMigration(studioDb, studioSecretVaultSql);
    await applyMigration(studioDb, cp5DeployTokensSql);
    await ensureStudioD1Schema(studioDb);
    await studioDb.batch([
      studioDb.prepare("DELETE FROM deployment_steps"),
      studioDb.prepare("DELETE FROM deployments"),
      studioDb.prepare("DELETE FROM builds"),
      studioDb.prepare("DELETE FROM project_deployments"),
      studioDb.prepare("DELETE FROM onboarding_funnel_events"),
      studioDb.prepare("DELETE FROM project_environments"),
      studioDb.prepare("DELETE FROM deploy_token_audit_log"),
      studioDb.prepare("DELETE FROM deploy_tokens"),
      studioDb.prepare("DELETE FROM studio_secret_vault"),
      studioDb.prepare("DELETE FROM studio_audit_log"),
      studioDb.prepare("DELETE FROM studio_mcp_tokens"),
      studioDb.prepare("DELETE FROM studio_org_members"),
      studioDb.prepare("DELETE FROM studio_orgs"),
      studioDb.prepare('DELETE FROM "session"'),
      studioDb.prepare('DELETE FROM "account"'),
      studioDb.prepare('DELETE FROM "verification"'),
      studioDb.prepare('DELETE FROM "user"'),
    ]);

    const ownerSignup = await callStudio("/api/auth/signup", {
      body: {
        email: `owner-s55-${testCounter}@example.com`,
        password: "OwnerPassword123!",
        displayName: "Owner S55",
      },
    });
    const ownerData = (await ownerSignup.json()) as {
      token: string;
      user: { id: string };
    };
    ownerSessionToken = ownerData.token;

    const createOrgRes = await callStudio("/api/orgs", {
      token: ownerSessionToken,
      body: {
        name: "Acme Drift & Rollback Org",
        slug: `acme-s55-${testCounter}`,
      },
    });
    const orgData = (await createOrgRes.json()) as { id: string };
    orgId = orgData.id;
  });

  async function seedProjectRevision1(project: string) {
    await callStudio(`/api/orgs/${orgId}/projects`, {
      token: ownerSessionToken,
      body: { project },
    });

    const opsRes = await callStudio(`/api/projects/${project}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        summary: "Seed r1 with core-auth, orders entity, and workflow v1",
        ops: [
          {
            opId: "op_brick_ws_55",
            type: "enable_brick",
            brickId: "multi-workspace",
            config: {},
          },
          {
            opId: "op_brick_auth_55",
            type: "enable_brick",
            brickId: "core-auth",
            config: { authProfile: "paid" },
          },
          {
            opId: "op_brick_ent_55",
            type: "enable_brick",
            brickId: "dynamic-entities",
            config: {},
          },
          {
            opId: "op_brick_wallet_55",
            type: "enable_brick",
            brickId: "credit-wallet",
            config: {},
          },
          {
            opId: "op_brick_notif_55",
            type: "enable_brick",
            brickId: "in-app-notifications",
            config: {},
          },
          {
            opId: "op_id_mode_55",
            type: "set_identity",
            identity: "core-auth",
          },
          {
            opId: "op_ent_orders_55",
            type: "add_entity",
            entity: {
              name: "orders",
              workspaceScoped: true,
              fields: [{ name: "total", type: "text", required: true }],
            },
          },
          {
            opId: "op_wf_orders_55",
            type: "add_workflow",
            workflow: {
              id: "wf_orders",
              name: "Order Sync v1",
              nodes: [
                {
                  id: "n_sched",
                  type: "core.webhook",
                  label: "Order Webhook",
                  data: { method: "post" },
                },
                {
                  id: "n_debit",
                  type: "credit-wallet.debit",
                  label: "Debit Order Wallet",
                  data: { amount: 15 },
                },
              ],
              edges: [
                {
                  id: "e_1",
                  source: "n_sched",
                  target: "n_debit",
                  sourceHandle: "out",
                  targetHandle: "in",
                },
              ],
            },
          },
        ],
      },
    });
    expect(opsRes.status).toBe(200);

    for (const secName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
      const secretRes = await callStudio(`/api/projects/${project}/secrets`, {
        token: ownerSessionToken,
        headers: { "x-org-id": orgId },
        body: {
          // Connection refs are per project, so every project can use the same default refs.
          ref: `sec_${secName.toLowerCase()}`,
          kind: "brick_secret",
          label: secName,
          appOrBrick: "core-auth",
          value: `super_secret_${secName.toLowerCase()}_value_12345`,
          bindTarget: {
            targetKind: "brick",
            targetId: "core-auth",
            secretName: secName,
          },
        },
      });
      expect(secretRes.status).toBe(200);
    }
  }

  async function connectCloudflareForOrg(project: string) {
    const res = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      token: ownerSessionToken,
      body: {
        token: VALID_CF_TOKEN,
        projectId: project,
      },
    });
    expect(res.status).toBe(201);
    return (await res.json()) as {
      ok: true;
      accountId: string;
      tokenRef: string;
    };
  }

  it("returns enriched environment states with driftReport & deployments history and detects blueprint + out-of-band drift", async () => {
    const project = `cp5-drift-api-${testCounter}`;
    await seedProjectRevision1(project);
    await connectCloudflareForOrg(project);

    // Deploy r1 (v1) to preview
    const depV1Res = await callStudio(`/api/projects/${project}/environments/preview/deploy`, {
      token: ownerSessionToken,
      body: {},
    });
    expect(depV1Res.status).toBe(200);
    const depV1 = (await depV1Res.json()) as {
      deployId: string;
      revision: number;
      buildHash: string;
      codeHash: string;
      graphHash: string;
    };

    // GET /api/projects/:project/environments should report inSync: true for preview
    const envRes1 = await callStudio(`/api/projects/${project}/environments`, {
      token: ownerSessionToken,
    });
    expect(envRes1.status).toBe(200);
    const envData1 = (await envRes1.json()) as {
      currentRevision: number;
      environments: Array<{
        envName: string;
        deployedRev: number | null;
        buildHash: string | null;
        deployedAt: string | null;
        deployedBy: string | null;
        driftReport: {
          inSync: boolean;
          blueprintDrift: {
            hasCodeDrift: boolean;
            hasGraphDrift: boolean;
            deployedRev: number | null;
            currentRev: number;
          };
          outOfBandDrift: Array<{ resource: string; message: string }>;
        };
        deployments: Array<{
          deployId: string;
          versionLabel: string;
          revision: number;
        }>;
      }>;
    };

    const preview1 = envData1.environments.find((e) => e.envName === "preview")!;
    expect(preview1.deployedRev).toBe(depV1.revision);
    expect(preview1.driftReport.inSync).toBe(true);
    expect(preview1.deployments).toHaveLength(1);
    expect(preview1.deployments[0]?.versionLabel).toBe("v1");

    // Mutate workflow in r2 -> blueprintDrift.hasGraphDrift === true
    const opsR2 = await callStudio(`/api/projects/${project}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        summary: "Update workflow debit node in r2",
        ops: [
          {
            opId: "op_wf_orders_update_r2",
            type: "update_node",
            workflowId: "wf_orders",
            nodeId: "n_debit",
            data: { amount: 25 },
          },
        ],
      },
    });
    expect(opsR2.status).toBe(200);

    // Check drift and simulate an out-of-band Worker script hash change
    const checkDriftRes = await callStudio(`/api/projects/${project}/environments/preview/check-drift`, {
      token: ownerSessionToken,
      body: {
        simulateOutOfBand: {
          workerHash: "tampered_cloudflare_script_hash",
        },
      },
    });
    expect(checkDriftRes.status).toBe(200);
    const checkDriftBody = (await checkDriftRes.json()) as {
      ok: boolean;
      driftReport: {
        inSync: boolean;
        blueprintDrift: {
          hasCodeDrift: boolean;
          hasGraphDrift: boolean;
          deployedRev: number;
          currentRev: number;
        };
        outOfBandDrift: Array<{
          resource: string;
          expected: string;
          actual: string | null;
        }>;
      };
    };

    expect(checkDriftBody.ok).toBe(true);
    expect(checkDriftBody.driftReport.inSync).toBe(false);
    expect(checkDriftBody.driftReport.blueprintDrift.hasCodeDrift).toBe(false);
    expect(checkDriftBody.driftReport.blueprintDrift.hasGraphDrift).toBe(true);
    expect(checkDriftBody.driftReport.blueprintDrift.deployedRev).toBe(depV1.revision);
    expect(checkDriftBody.driftReport.blueprintDrift.currentRev).toBe(depV1.revision + 1);
    expect(checkDriftBody.driftReport.outOfBandDrift).toEqual([
      expect.objectContaining({
        resource: "worker",
        expected: depV1.codeHash,
        actual: "tampered_cloudflare_script_hash",
      }),
    ]);
  });

  it("performs one-click rollback to historical v1 without rebuilding (reusedCachedBuild: true), restores D1 workflows & schedules, code only: the additive migration and the data are kept (story 6.4)", async () => {
    const project = `cp5-rollback-api-${testCounter}`;
    await seedProjectRevision1(project);
    const conn = await connectCloudflareForOrg(project);

    // Deploy r1 (v1) to preview
    const depV1Res = await callStudio(`/api/projects/${project}/environments/preview/deploy`, {
      token: ownerSessionToken,
      body: {},
    });
    expect(depV1Res.status).toBe(200);
    const depV1 = (await depV1Res.json()) as {
      deployId: string;
      revision: number;
      buildHash: string;
      codeHash: string;
      graphHash: string;
    };

    // Advance to next revision with a new entity `invoices` and updated workflow node
    const opsR2 = await callStudio(`/api/projects/${project}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        summary: "Add invoices entity and update workflow in r2",
        ops: [
          {
            opId: "op_add_invoices_r2",
            type: "add_entity",
            entity: {
              name: "invoices",
              workspaceScoped: true,
              fields: [{ name: "amount", type: "text", required: true }],
            },
          },
          {
            opId: "op_update_wf_orders_r2_rb",
            type: "update_node",
            workflowId: "wf_orders",
            nodeId: "n_debit",
            data: { amount: 30 },
          },
        ],
      },
    });
    expect(opsR2.status).toBe(200);

    // Deploy r2 (v2) to preview with a custom D1 migration
    const depV2Res = await callStudio(`/api/projects/${project}/environments/preview/deploy`, {
      token: ownerSessionToken,
      body: {
        migrations: [
          {
            name: "0002_create_invoices.sql",
            sql: "CREATE TABLE invoices (id TEXT PRIMARY KEY, amount REAL);",
          },
        ],
      },
    });
    expect(depV2Res.status).toBe(200);
    const depV2 = (await depV2Res.json()) as {
      deployId: string;
      buildHash: string;
      codeHash: string;
      graphHash: string;
    };
    expect(depV2.buildHash).not.toBe(depV1.buildHash);

    const assembleCountBeforeRollback = getProjectAssembleCount(project);

    // Story 6.4: the plan says what the rollback does to the data: code only, the data kept, the additive migration noted
    const dryRes = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, dryRun: true },
    });
    expect(dryRes.status).toBe(200);
    const dry = (await dryRes.json()) as {
      plan: { d1: { pendingMigrations: string[]; destructiveWarnings: unknown[] } };
      rollback: {
        kind: string;
        dataKept: boolean;
        summary: string;
        schema: { codeOnlyAllowed: boolean; migrationsSinceTarget: Array<{ name: string; additive: boolean }>; note: string };
        dataRestore: { available: boolean; lossWindow?: string };
      };
    };
    expect(dry.rollback).toMatchObject({
      kind: "code",
      dataKept: true,
      schema: { codeOnlyAllowed: true },
      dataRestore: { available: true },
    });
    // the invoices entity's table and the custom migration: both newer, both additive
    expect(dry.rollback.schema.migrationsSinceTarget.map((m) => m.name)).toEqual(expect.arrayContaining(["0002_create_invoices.sql"]));
    expect(dry.rollback.schema.migrationsSinceTarget.every((m) => m.additive)).toBe(true);
    expect(dry.rollback.summary).toMatch(/^Code only: the data is kept\./);
    expect(dry.rollback.schema.note).toContain("older code runs on the current schema");
    expect(dry.rollback.dataRestore.lossWindow).toMatch(/^Restoring data loses every write made since \d\d:\d\d UTC on \d{4}-\d\d-\d\d \(/);
    // no generated "down" SQL anywhere in the plan
    expect(dry.plan.d1.pendingMigrations).toEqual([]);
    expect(dry.plan.d1.destructiveWarnings).toEqual([]);
    expect(JSON.stringify(dry)).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);

    // The code rollback needs no destructive confirmation: nothing is dropped
    const rollbackRes = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: {
        targetDeploymentId: depV1.deployId,
      },
    });
    expect(rollbackRes.status).toBe(200);
    const rollbackBody = (await rollbackRes.json()) as {
      ok: true;
      deployId: string;
      rollbackFromDeploymentId: string;
      targetDeploymentId: string;
      revision: number;
      buildHash: string;
      codeHash: string;
      graphHash: string;
      action: string;
      reusedCachedBuild: boolean;
      environment: {
        deployedRev: number;
        buildHash: string;
        deployments: Array<{
          deployId: string;
          versionLabel: string;
          revision: number;
          buildHash: string;
          rollbackFromDeploymentId: string | null;
        }>;
      };
    };

    expect(rollbackBody.ok).toBe(true);
    expect(rollbackBody.action).toBe("rollback");
    expect(rollbackBody.reusedCachedBuild).toBe(true);
    expect(getProjectAssembleCount(project)).toBe(assembleCountBeforeRollback);
    expect(rollbackBody.revision).toBe(depV1.revision);
    expect(rollbackBody.buildHash).toBe(depV1.buildHash);
    expect(rollbackBody.rollbackFromDeploymentId).toBe(depV2.deployId);

    // Deployment history now has v3 (rolled back from v2), v2, v1
    expect(rollbackBody.environment.deployments).toHaveLength(3);
    expect(rollbackBody.environment.deployments[0]).toMatchObject({
      deployId: rollbackBody.deployId,
      versionLabel: "v3",
      revision: depV1.revision,
      buildHash: depV1.buildHash,
      rollbackFromDeploymentId: depV2.deployId,
    });

    // Verify D1 workflows & worker hash in MockCloudflareControlPlane were restored to v1
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const dbMeta = cp.inspectDatabase(conn.accountId, `px-${project}-preview`)!;
    const wfOrdersEntry = dbMeta.graphs.wf_orders!;
    const wfOrdersGraph = typeof wfOrdersEntry === "string" ? wfOrdersEntry : wfOrdersEntry.graph;
    expect(wfOrdersGraph).toContain('"amount":15');
    const workerMeta = cp.inspectWorker(conn.accountId, `px-${project}-preview`)!;
    expect(workerMeta.sha256).toBe(depV1.codeHash);
    // the data is untouched: the migration stays applied in D1 and on record, and nothing was restored
    expect(dbMeta.appliedMigrations.map((m) => m.name)).toContain("0002_create_invoices.sql");
    expect(cp.calls.some((call) => call.action === "restore_d1")).toBe(false);
    const envRow = await studioDb
      .prepare("SELECT deployed_state_json FROM project_environments WHERE project_id = ? AND env_name = 'preview'")
      .bind(project)
      .first<{ deployed_state_json: string }>();
    expect((JSON.parse(envRow!.deployed_state_json) as { appliedMigrations: string[] }).appliedMigrations).toContain("0002_create_invoices.sql");
  });

  // Story 1.3: a deploy that applies a migration to an existing D1 records a Time Travel bookmark first; a rollback with
  // restoreData: true restores D1 to it and answers with previous_bookmark (the undo token).
  async function deployTwiceWithMigration(project: string) {
    await seedProjectRevision1(project);
    const conn = await connectCloudflareForOrg(project);
    const depV1Res = await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} });
    expect(depV1Res.status).toBe(200);
    const depV1 = (await depV1Res.json()) as { deployId: string; revision: number; buildHash: string };
    const opsR2 = await callStudio(`/api/projects/${project}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        summary: "Change the workflow in r2",
        ops: [{ opId: "op_update_wf_orders_r2_restore", type: "update_node", workflowId: "wf_orders", nodeId: "n_debit", data: { amount: 45 } }],
      },
    });
    expect(opsR2.status).toBe(200);
    const depV2Res = await callStudio(`/api/projects/${project}/environments/preview/deploy`, {
      token: ownerSessionToken,
      body: { migrations: [{ name: "0002_create_invoices.sql", sql: "CREATE TABLE invoices (id TEXT PRIMARY KEY, amount REAL);" }] },
    });
    expect(depV2Res.status).toBe(200);
    const depV2 = (await depV2Res.json()) as { deployId: string };
    // data written after the migration (a customer workspace's own row, which a code rollback keeps)
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    await cp.putStoredGraph(
      conn.accountId,
      cp.findActiveTokenForAccount(conn.accountId)!,
      cp.inspectDatabase(conn.accountId, `px-${project}-preview`)!.uuid,
      "ws_customer",
      "written_after_v2",
      "{}",
    );
    expect(Object.keys(cp.inspectDatabase(conn.accountId, `px-${project}-preview`)!.graphs)).toContain("ws_customer:written_after_v2");
    return { conn, depV1, depV2 };
  }

  async function deploymentState(deployId: string): Promise<Record<string, unknown>> {
    const row = await studioDb.prepare("SELECT state_json FROM deployments WHERE deploy_id = ?").bind(deployId).first<{ state_json: string }>();
    return JSON.parse(row!.state_json) as Record<string, unknown>;
  }

  it("says the cached build is reused only when the target's stored build is found: without it no reuse is claimed (story 11.20)", async () => {
    const project = `cp5-rollback-reuse-${testCounter}`;
    await seedProjectRevision1(project);
    await connectCloudflareForOrg(project);
    const depV1 = (await (await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} })).json()) as {
      deployId: string;
      buildHash: string;
    };
    const opsR2 = await callStudio(`/api/projects/${project}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        summary: "r2 for the reuse check",
        ops: [{ opId: "op_reuse_r2", type: "update_node", workflowId: "wf_orders", nodeId: "n_debit", data: { amount: 31 } }],
      },
    });
    expect(opsR2.status).toBe(200);
    const depV2Res = await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} });
    expect(depV2Res.status).toBe(200);

    // The target's stored build is there: the plan says it is reused.
    const stored = await studioDb
      .prepare("SELECT build_hash FROM builds WHERE build_hash = ? AND project_id = ?")
      .bind(depV1.buildHash, project)
      .first<{ build_hash: string }>();
    expect(stored?.build_hash).toBe(depV1.buildHash);
    const dry = (await (
      await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
        token: ownerSessionToken,
        body: { targetDeploymentId: depV1.deployId, dryRun: true },
      })
    ).json()) as { reusedCachedBuild?: boolean };
    expect(dry.reusedCachedBuild).toBe(true);

    // Without it there is nothing to reuse: the rollback is refused and no reuse is claimed, in the plan or the rollback.
    await studioDb.prepare("DELETE FROM builds WHERE build_hash = ? AND project_id = ?").bind(depV1.buildHash, project).run();
    for (const body of [{ targetDeploymentId: depV1.deployId, dryRun: true }, { targetDeploymentId: depV1.deployId }]) {
      const res = await callStudio(`/api/projects/${project}/environments/preview/rollback`, { token: ownerSessionToken, body });
      expect(res.status).toBe(409);
      const answer = (await res.json()) as { error: { code: string }; reusedCachedBuild?: unknown };
      expect(answer.error.code).toBe("BUILD_NOT_FOUND");
      expect(answer.reusedCachedBuild).toBeUndefined();
    }
  });

  it("records a bookmark before a migration on an existing D1, none on a first deploy, and rollback with restoreData restores D1 to it", async () => {
    const project = `cp5-restore-data-${testCounter}`;
    const { conn, depV1, depV2 } = await deployTwiceWithMigration(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const dbName = `px-${project}-preview`;

    // first deploy created the database: no restore point; the second applied 0002 to the existing one: a bookmark
    expect((await deploymentState(depV1.deployId)).preMigrationBookmark).toBeUndefined();
    const bookmark = (await deploymentState(depV2.deployId)).preMigrationBookmark;
    expect(typeof bookmark).toBe("string");
    expect(cp.inspectDatabase(conn.accountId, dbName)!.appliedMigrations.map((m) => m.name)).toContain("0002_create_invoices.sql");

    const dry = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, restoreData: true, dryRun: true },
    });
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as {
      restoreData?: { fromDeploymentId: string; lossWindow: string };
      rollback: { kind: string; dataKept: boolean; summary: string; dataRestore: { available: boolean; lossWindow: string; takenAt: string } };
    };
    expect(dryBody.restoreData?.fromDeploymentId).toBe(depV2.deployId);
    // Story 6.4: the plan shows the loss window: the bookmark's time, how long ago, and the plain sentence
    expect(dryBody.rollback).toMatchObject({ kind: "code_and_data", dataKept: false, dataRestore: { available: true } });
    expect(dryBody.rollback.dataRestore.lossWindow).toMatch(
      /^Restoring data loses every write made since .+ \((less than a minute|about \d+ minutes?) ago\)\.$/,
    );
    expect(dryBody.rollback.summary).toContain(dryBody.rollback.dataRestore.lossWindow);

    // the owner must type the environment's name: without it (or with another word) nothing runs
    for (const confirmDataLoss of [undefined, "production", "yes"]) {
      const unconfirmed = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
        token: ownerSessionToken,
        body: { targetDeploymentId: depV1.deployId, restoreData: true, ...(confirmDataLoss ? { confirmDataLoss } : {}) },
      });
      expect(unconfirmed.status).toBe(422);
      const refused = (await unconfirmed.json()) as { error: { code: string; message: string; lossWindow: string } };
      expect(refused.error.code).toBe("DATA_RESTORE_CONFIRMATION_REQUIRED");
      expect(refused.error.message).toContain("Restoring data loses every write made since");
    }
    expect(cp.calls.some((call) => call.action === "restore_d1")).toBe(false);
    expect(Object.keys(cp.inspectDatabase(conn.accountId, dbName)!.graphs)).toContain("ws_customer:written_after_v2");

    const res = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      buildHash: string;
      previous_bookmark?: string;
      restoreData?: { restored: boolean; fromDeploymentId: string; bookmark: string };
    };
    expect(body.ok).toBe(true);
    expect(body.buildHash).toBe(depV1.buildHash);
    expect(body.restoreData).toEqual({ restored: true, fromDeploymentId: depV2.deployId, bookmark });
    expect(typeof body.previous_bookmark).toBe("string");
    expect(body.previous_bookmark).not.toBe(bookmark);

    // the fake D1 is back at the pre-migration bookmark: the row written after it is gone
    expect(Object.keys(cp.inspectDatabase(conn.accountId, dbName)!.graphs)).not.toContain("ws_customer:written_after_v2");
    expect(cp.calls.some((call) => call.action === "restore_d1")).toBe(true);

    // the audit log names the restore, with the bookmark and the undo token
    const audit = await studioDb
      .prepare("SELECT details_json, metadata_json FROM studio_audit_logs WHERE project_id = ? AND action = 'environment.rollback' AND status = 'succeeded'")
      .bind(project)
      .all<{ details_json: string | null; metadata_json: string }>();
    const auditText = (audit.results ?? []).map((r) => `${r.details_json ?? ""} ${r.metadata_json}`).join("\n");
    expect(auditText).toContain('"restoreData":true');
    expect(auditText).toContain(String(bookmark));
    expect(auditText).toContain(String(body.previous_bookmark));
  });

  it("rollback without restoreData leaves D1 alone; restoreData with no later bookmark is 409 NO_RESTORE_POINT and changes nothing", async () => {
    const project = `cp5-restore-none-${testCounter}`;
    const { conn, depV1, depV2 } = await deployTwiceWithMigration(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const dbName = `px-${project}-preview`;

    // no deployment after depV2 took a bookmark: nothing to restore to
    const refused = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV2.deployId, restoreData: true },
    });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("NO_RESTORE_POINT");
    const countRow = await studioDb.prepare("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ?").bind(project).first<{ n: number }>();
    expect(Number(countRow!.n)).toBe(2);

    // code only: D1 keeps the migration and the rows written after it, no undo token
    const res = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { previous_bookmark?: string; restoreData?: unknown };
    expect(body.previous_bookmark).toBeUndefined();
    expect(body.restoreData).toBeUndefined();
    expect(Object.keys(cp.inspectDatabase(conn.accountId, dbName)!.graphs)).toContain("ws_customer:written_after_v2");
    expect(cp.calls.some((call) => call.action === "restore_d1")).toBe(false);
  });

  it("story 11.5: a rollback bound to the deploy its dry run showed is refused (409 ROLLBACK_LIVE_CHANGED) when another is live, and changes nothing", async () => {
    const project = `cp5-live-changed-${testCounter}`;
    const { depV1, depV2 } = await deployTwiceWithMigration(project);
    const dry = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, dryRun: true },
    });
    expect(dry.status).toBe(200);
    expect(((await dry.json()) as { rollbackFromDeploymentId: string }).rollbackFromDeploymentId).toBe(depV2.deployId);

    // reviewed against another deploy than the live one: refused, nothing recorded
    const stale = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, expectedCurrentDeploymentId: "dep_reviewed_before" },
    });
    expect(stale.status).toBe(409);
    const refused = (await stale.json()) as { ok: boolean; error: { code: string; currentDeploymentId: string; expectedCurrentDeploymentId: string } };
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatchObject({
      code: "ROLLBACK_LIVE_CHANGED",
      currentDeploymentId: depV2.deployId,
      expectedCurrentDeploymentId: "dep_reviewed_before",
    });
    const countRow = await studioDb.prepare("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ?").bind(project).first<{ n: number }>();
    expect(Number(countRow!.n)).toBe(2);

    // the dry run's own live deploy: the rollback runs (and without the field, as before)
    const bound = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, expectedCurrentDeploymentId: depV2.deployId },
    });
    expect(bound.status).toBe(200);
    expect(((await bound.json()) as { rollbackFromDeploymentId: string }).rollbackFromDeploymentId).toBe(depV2.deployId);
  });

  it("story 13.4: when the newest deploy failed, the live one is the newest that succeeded, and a failed target is refused (422 ROLLBACK_TARGET_NOT_SUCCEEDED)", async () => {
    const project = `cp5-newest-failed-${testCounter}`;
    const { depV1, depV2 } = await deployTwiceWithMigration(project);
    // a newer deploy that failed: a copy of v2's row with its own id, a later time and status "failed"
    const columns = ((await studioDb.prepare("PRAGMA table_info(deployments)").all<{ name: string }>()).results ?? []).map((c) => c.name);
    const copied = columns.map((name) => (name === "deploy_id" ? "?" : name === "status" ? "'failed'" : name === "created_at" ? "?" : name));
    const failedId = `dep_failed_newest_${testCounter}`;
    await studioDb
      .prepare(`INSERT INTO deployments (${columns.join(", ")}) SELECT ${copied.join(", ")} FROM deployments WHERE deploy_id = ?`)
      .bind(failedId, new Date(Date.now() + 60_000).toISOString(), depV2.deployId)
      .run();
    const listed = await callStudio(`/api/projects/${project}/environments/preview/deployments`, { token: ownerSessionToken });
    expect(listed.status).toBe(200);
    const list = (await listed.json()) as { deployments: Array<{ deployId: string; status: string }> };
    expect(list.deployments.map((d) => [d.deployId, d.status])).toEqual([
      [failedId, "failed"],
      [depV2.deployId, "succeeded"],
      [depV1.deployId, "succeeded"],
    ]);

    // the failed deploy is no rollback target, and nothing is recorded
    const refused = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: failedId, dryRun: true },
    });
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("ROLLBACK_TARGET_NOT_SUCCEEDED");
    const countRow = await studioDb.prepare("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ?").bind(project).first<{ n: number }>();
    expect(Number(countRow!.n)).toBe(3);

    // rolling back to v1 starts from v2, the newest deploy that succeeded, not from the failed one
    const dry = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, dryRun: true, expectedCurrentDeploymentId: depV2.deployId },
    });
    expect(dry.status).toBe(200);
    expect(((await dry.json()) as { rollbackFromDeploymentId: string }).rollbackFromDeploymentId).toBe(depV2.deployId);
    const bound = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, expectedCurrentDeploymentId: depV2.deployId },
    });
    expect(bound.status).toBe(200);
    expect(((await bound.json()) as { rollbackFromDeploymentId: string }).rollbackFromDeploymentId).toBe(depV2.deployId);
  });

  it("story 13.4: a running, empty-status or unknown-status target is refused (422) and the refusal is audited; a caller who may not roll back gets 403, not 422", async () => {
    const project = `cp5-target-statuses-${testCounter}`;
    const { depV2 } = await deployTwiceWithMigration(project);
    const columns = ((await studioDb.prepare("PRAGMA table_info(deployments)").all<{ name: string }>()).results ?? []).map((c) => c.name);
    // a copy of v2's row with its own id, an earlier time and the given status
    const insertWithStatus = async (deployId: string, status: string) => {
      const copied = columns.map((name) => (name === "deploy_id" ? "?" : name === "status" ? "?" : name === "created_at" ? "?" : name));
      const binds = columns.flatMap((name) =>
        name === "deploy_id" ? [deployId] : name === "status" ? [status] : name === "created_at" ? [new Date(Date.now() - 3_600_000).toISOString()] : [],
      );
      await studioDb
        .prepare(`INSERT INTO deployments (${columns.join(", ")}) SELECT ${copied.join(", ")} FROM deployments WHERE deploy_id = ?`)
        .bind(...binds, depV2.deployId)
        .run();
    };
    const targets: Array<[string, string]> = [
      [`dep_running_${testCounter}`, "running"],
      [`dep_empty_${testCounter}`, ""],
      [`dep_unknown_${testCounter}`, "paused_by_magic"],
    ];
    for (const [deployId, status] of targets) await insertWithStatus(deployId, status);

    for (const [deployId, status] of targets) {
      for (const dryRun of [true, false]) {
        const refused = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
          token: ownerSessionToken,
          body: { targetDeploymentId: deployId, dryRun },
        });
        expect(refused.status, `${status || "(empty)"} dryRun ${dryRun}`).toBe(422);
        expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("ROLLBACK_TARGET_NOT_SUCCEEDED");
      }
    }
    // each refusal is in the audit log as validation_failed, naming its target
    const audited = (
      (
        await studioDb
          .prepare("SELECT status, details_json FROM studio_audit_logs WHERE project_id = ? AND action = 'environment.rollback' ORDER BY created_at")
          .bind(project)
          .all<{ status: string; details_json: string }>()
      ).results ?? []
    ).map((row) => ({ status: row.status, ...(JSON.parse(row.details_json) as { targetDeploymentId: string; code: string }) }));
    expect(audited.filter((row) => row.code === "ROLLBACK_TARGET_NOT_SUCCEEDED")).toHaveLength(targets.length * 2);
    for (const [deployId] of targets) {
      expect(audited.filter((row) => row.targetDeploymentId === deployId).map((row) => row.status)).toEqual(["validation_failed", "validation_failed"]);
    }
    // nothing was rolled back
    const countRow = await studioDb.prepare("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ?").bind(project).first<{ n: number }>();
    expect(Number(countRow!.n)).toBe(2 + targets.length);

    // a viewer naming a failed target is told it may not roll back (403), before the target is looked at
    const failedId = `dep_failed_${testCounter}`;
    await insertWithStatus(failedId, "failed");
    const viewerSignup = await callStudio("/api/auth/signup", {
      body: { email: `viewer-s134-${testCounter}@example.com`, password: "ViewerPassword123!", displayName: "Viewer" },
    });
    const viewer = (await viewerSignup.json()) as { token: string; user: { id: string } };
    await joinOrgDirectly(studioDb, orgId, viewer.user.id, "viewer");
    for (const dryRun of [true, false]) {
      const forbidden = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
        token: viewer.token,
        body: { targetDeploymentId: failedId, dryRun },
      });
      expect(forbidden.status, `dryRun ${dryRun}`).toBe(403);
      expect(((await forbidden.json()) as { error: { code: string } }).error.code).not.toBe("ROLLBACK_TARGET_NOT_SUCCEEDED");
    }
    const viewerAudit = await studioDb
      .prepare("SELECT status FROM studio_audit_logs WHERE project_id = ? AND action = 'environment.rollback' AND actor_id LIKE ?")
      .bind(project, `%${viewer.user.id}`)
      .all<{ status: string }>();
    expect((viewerAudit.results ?? []).map((row) => row.status)).toEqual(["forbidden", "forbidden"]);
  });

  it("a deploy that migrates and then fails still leaves its restore point, and a later restoreData rollback uses it", async () => {
    const project = `cp5-restore-failed-${testCounter}`;
    await seedProjectRevision1(project);
    const conn = await connectCloudflareForOrg(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const dbName = `px-${project}-preview`;
    const depV1Res = await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} });
    expect(depV1Res.status).toBe(200);
    const depV1 = (await depV1Res.json()) as { deployId: string };
    const opsR2 = await callStudio(`/api/projects/${project}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: { summary: "r2", ops: [{ opId: "op_r2_failing", type: "update_node", workflowId: "wf_orders", nodeId: "n_debit", data: { amount: 60 } }] },
    });
    expect(opsR2.status).toBe(200);

    // every step after the migrations fails
    const patched = cp as unknown as Record<string, unknown>;
    const boom = async () => {
      throw new Error("simulated failure after the migration");
    };
    patched.putScript = boom;
    patched.putStoredGraph = boom;
    patched.putCronTriggers = boom;
    let failed: Response;
    try {
      failed = await callStudio(`/api/projects/${project}/environments/preview/deploy`, {
        token: ownerSessionToken,
        body: { migrations: [{ name: "0002_create_invoices.sql", sql: "CREATE TABLE invoices (id TEXT PRIMARY KEY, amount REAL);" }] },
      }).catch((e: unknown) => new Response(String(e), { status: 599 }));
    } finally {
      delete patched.putScript;
      delete patched.putStoredGraph;
      delete patched.putCronTriggers;
    }
    expect(failed.status).not.toBe(200);
    expect(cp.inspectDatabase(conn.accountId, dbName)!.appliedMigrations.map((m) => m.name)).toContain("0002_create_invoices.sql");
    // the failed deploy recorded no deployment, but its restore point is kept
    const points = await studioDb.prepare("SELECT deploy_id FROM deploy_restore_points WHERE project_id = ?").bind(project).all<{ deploy_id: string }>();
    expect(points.results).toHaveLength(1);
    const failedDeployId = points.results![0]!.deploy_id;
    expect(failedDeployId).not.toBe(depV1.deployId);

    await cp.putStoredGraph(
      conn.accountId,
      cp.findActiveTokenForAccount(conn.accountId)!,
      cp.inspectDatabase(conn.accountId, dbName)!.uuid,
      "ws_customer",
      "written_after_failed",
      "{}",
    );
    const res = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { previous_bookmark?: string; restoreData?: { fromDeploymentId: string } };
    expect(body.restoreData?.fromDeploymentId).toBe(failedDeployId);
    expect(typeof body.previous_bookmark).toBe("string");
    expect(Object.keys(cp.inspectDatabase(conn.accountId, dbName)!.graphs)).not.toContain("ws_customer:written_after_failed");
  });

  it("when the restore fails after the code rollback, the code stays rolled back and the answer says the data was not restored", async () => {
    const project = `cp5-restore-fails-${testCounter}`;
    const { conn, depV1 } = await deployTwiceWithMigration(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const dbName = `px-${project}-preview`;
    const patched = cp as unknown as Record<string, unknown>;
    patched.restoreD1 = async () => {
      throw new Error("time travel unavailable");
    };
    let res: Response;
    try {
      res = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
        token: ownerSessionToken,
        body: { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" },
      });
    } finally {
      delete patched.restoreD1;
    }
    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      ok: boolean;
      error: { code: string; codeRolledBack: boolean; dataRestored: boolean; message: string; deployId: string };
    };
    expect(body.ok).toBe(false);
    expect(body.error).toMatchObject({ code: "DATA_RESTORE_FAILED", codeRolledBack: true, dataRestored: false });
    expect(body.error.message).toMatch(/code was rolled back.*data was not restored/);

    // the code rollback happened and is recorded; the data is untouched
    const latest = await studioDb
      .prepare("SELECT deploy_id, action, build_hash FROM deployments WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .bind(project)
      .first<{ deploy_id: string; action: string; build_hash: string }>();
    expect(latest).toMatchObject({ deploy_id: body.error.deployId, action: "rollback", build_hash: depV1.buildHash });
    expect(Object.keys(cp.inspectDatabase(conn.accountId, dbName)!.graphs)).toContain("ws_customer:written_after_v2");
    const audit = await studioDb
      .prepare("SELECT status FROM studio_audit_logs WHERE project_id = ? AND action = 'environment.rollback.restore_data'")
      .bind(project)
      .all<{ status: string }>();
    expect((audit.results ?? []).map((r) => r.status)).toEqual(["failed"]);
  });
  // Story 6.4: a migration since the target that is not purely additive: the older code would run on a schema it does not
  // know, so the code-only rollback is refused; with the data restore (to before that migration) it runs.
  it("refuses a code-only rollback across a non-additive migration, with the reason; the data restore rolls it back", async () => {
    const project = `cp5-restore-nonadd-${testCounter}`;
    await seedProjectRevision1(project);
    const conn = await connectCloudflareForOrg(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const depV1Res = await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} });
    expect(depV1Res.status).toBe(200);
    const depV1 = (await depV1Res.json()) as { deployId: string; buildHash: string };
    await callStudio(`/api/projects/${project}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: { summary: "r2", ops: [{ opId: "op_r2_nonadd", type: "update_node", workflowId: "wf_orders", nodeId: "n_debit", data: { amount: 70 } }] },
    });
    const destructive = { name: "0002_drop_legacy.sql", sql: "DROP TABLE IF EXISTS legacy_notes;" };
    const depV2Res = await callStudio(`/api/projects/${project}/environments/preview/deploy`, {
      token: ownerSessionToken,
      body: { migrations: [destructive], confirmDestructive: true, confirmedMigrationNames: [destructive.name] },
    });
    expect(depV2Res.status).toBe(200);
    const deploymentsBefore = await studioDb.prepare("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ?").bind(project).first<{ n: number }>();

    const codeOnly = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId },
    });
    expect(codeOnly.status).toBe(422);
    const refused = (await codeOnly.json()) as {
      error: { code: string; message: string };
      rollback: { schema: { codeOnlyAllowed: boolean; migrationsSinceTarget: Array<{ name: string; additive: boolean; reason: string }> } };
    };
    expect(refused.error.code).toBe("ROLLBACK_NEEDS_DATA_RESTORE");
    expect(refused.rollback.schema.migrationsSinceTarget).toEqual([
      { name: destructive.name, additive: false, reason: expect.stringContaining("statement not recognised as additive: DROP TABLE IF EXISTS legacy_notes") },
    ]);
    expect(refused.error.message).toMatch(/not purely additive/);
    expect(refused.error.message).toContain("Restoring data loses every write made since");
    expect(refused.rollback.schema.codeOnlyAllowed).toBe(false);
    const deploymentsAfter = await studioDb.prepare("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ?").bind(project).first<{ n: number }>();
    expect(Number(deploymentsAfter!.n)).toBe(Number(deploymentsBefore!.n));

    const withRestore = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" },
    });
    expect(withRestore.status).toBe(200);
    const restored = (await withRestore.json()) as { buildHash: string; restoreData: { restored: boolean }; rollback: { kind: string } };
    expect(restored).toMatchObject({ buildHash: depV1.buildHash, restoreData: { restored: true }, rollback: { kind: "code_and_data" } });
    expect(cp.inspectDatabase(conn.accountId, `px-${project}-preview`)!.appliedMigrations.map((m) => m.name)).not.toContain(destructive.name);
  });

  it("a restore point past D1 Time Travel's retention is unavailable, with the reason; the code-only rollback is offered", async () => {
    const project = `cp5-restore-expired-${testCounter}`;
    const { conn, depV1, depV2 } = await deployTwiceWithMigration(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    // the whole history moved 31 days back: v1, then the bookmark, then v2
    const at = (minutes: number) => new Date(Date.now() - 31 * 24 * 60 * 60 * 1000 + minutes * 60_000).toISOString();
    await studioDb.prepare("UPDATE deployments SET created_at = ? WHERE deploy_id = ?").bind(at(-2), depV1.deployId).run();
    await studioDb.prepare("UPDATE deploy_restore_points SET created_at = ? WHERE project_id = ?").bind(at(-1), project).run();
    await studioDb.prepare("UPDATE deployments SET created_at = ? WHERE deploy_id = ?").bind(at(0), depV2.deployId).run();

    const dry = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, dryRun: true },
    });
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as { rollback: { kind: string; dataRestore: { available: boolean; code: string; reason: string } } };
    expect(dryBody.rollback).toMatchObject({ kind: "code", dataRestore: { available: false, code: "RESTORE_POINT_EXPIRED" } });
    expect(dryBody.rollback.dataRestore.reason).toMatch(/30 days on the Workers Paid plan, less a one-hour margin; 7 on the Free plan/);

    const refused = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" },
    });
    expect(refused.status).toBe(409);
    const refusedBody = (await refused.json()) as { error: { code: string; message: string } };
    expect(refusedBody.error.code).toBe("RESTORE_POINT_EXPIRED");
    expect(refusedBody.error.message).toMatch(/roll back without restoreData to revert the code only/);
    expect(cp.calls.some((call) => call.action === "restore_d1")).toBe(false);

    const codeOnly = await callStudio(`/api/projects/${project}/environments/preview/rollback`, {
      token: ownerSessionToken,
      body: { targetDeploymentId: depV1.deployId },
    });
    expect(codeOnly.status).toBe(200);
    expect(Object.keys(cp.inspectDatabase(conn.accountId, `px-${project}-preview`)!.graphs)).toContain("ws_customer:written_after_v2");
  });
  // ---- Story 6.4 review

  const rollbackTo = (project: string, body: Record<string, unknown>) =>
    callStudio(`/api/projects/${project}/environments/preview/rollback`, { token: ownerSessionToken, body });
  const deploymentCount = async (project: string) =>
    Number((await studioDb.prepare("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ?").bind(project).first<{ n: number }>())!.n);
  const envState = async (project: string) => {
    const row = await studioDb
      .prepare("SELECT build_hash, deployed_state_json FROM project_environments WHERE project_id = ? AND env_name = 'preview'")
      .bind(project)
      .first<{ build_hash: string; deployed_state_json: string }>();
    return { buildHash: row!.build_hash, state: JSON.parse(row!.deployed_state_json) as { appliedMigrations?: string[]; dataStateUnknown?: unknown } };
  };

  /** v1, then r2 adds an entity (its table is a migration in the build) and is deployed: the bookmark before it is taken. */
  async function deployEntityUpgrade(project: string) {
    await seedProjectRevision1(project);
    const conn = await connectCloudflareForOrg(project);
    const v1 = await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} });
    expect(v1.status).toBe(200);
    const depV1 = (await v1.json()) as { deployId: string; buildHash: string; codeHash: string };
    const ops = await callStudio(`/api/projects/${project}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        summary: "r2 adds an entity",
        ops: [{ opId: "op_r2_entity_64", type: "add_entity", entity: { name: "receipts", workspaceScoped: true, fields: [{ name: "memo", type: "text" }] } }],
      },
    });
    expect(ops.status).toBe(200);
    const v2 = await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} });
    expect(v2.status).toBe(200);
    const depV2 = (await v2.json()) as { deployId: string; buildHash: string; codeHash: string };
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const dbName = `px-${project}-preview`;
    const entityMigration = cp
      .inspectDatabase(conn.accountId, dbName)!
      .appliedMigrations.map((m) => m.name)
      .find((n) => n.includes("receipts"));
    expect(entityMigration).toBeDefined();
    return { conn, cp, dbName, depV1, depV2, entityMigration: entityMigration! };
  }

  it("a forward deploy after a code rollback does not run the migration again; after a data restore it does, and a rollback back to the newer deployment is refused", async () => {
    const project = `cp5-forward-${testCounter}`;
    const { conn, cp, dbName, depV1, depV2, entityMigration } = await deployEntityUpgrade(project);
    const applied = () => cp.inspectDatabase(conn.accountId, dbName)!.appliedMigrations.map((m) => m.name);

    // code rollback: the migration stays applied and on record; the forward deploy runs it no second time
    expect((await rollbackTo(project, { targetDeploymentId: depV1.deployId })).status).toBe(200);
    expect((await envState(project)).state.appliedMigrations).toContain(entityMigration);
    const forward1 = await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} });
    expect(forward1.status).toBe(200);
    expect(applied().filter((n) => n === entityMigration)).toHaveLength(1);

    // data restore to before the migration: D1 and the record lose it
    const restored = await rollbackTo(project, { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" });
    expect(restored.status).toBe(200);
    expect(applied()).not.toContain(entityMigration);
    expect((await envState(project)).state.appliedMigrations).not.toContain(entityMigration);

    // a rollback back to v2 would run v2's code without its migration: refused, nothing changes (deploy forward instead)
    const before = await deploymentCount(project);
    for (const body of [{ targetDeploymentId: depV2.deployId }, { targetDeploymentId: depV2.deployId, restoreData: true, confirmDataLoss: "preview" }]) {
      const refused = await rollbackTo(project, body);
      expect(refused.status).toBe(422);
      const refusal = (await refused.json()) as { error: { code: string; message: string; targetMigrationsMissing: string[] } };
      expect(refusal.error.code).toBe("ROLLBACK_TARGET_NEEDS_MIGRATIONS");
      expect(refusal.error.targetMigrationsMissing).toEqual([entityMigration]);
      expect(refusal.error.message).toMatch(/Deploy that revision forward instead/);
    }
    const dry = await rollbackTo(project, { targetDeploymentId: depV2.deployId, dryRun: true });
    expect(((await dry.json()) as { rollback: { schema: { rollbackAllowed: boolean } } }).rollback.schema.rollbackAllowed).toBe(false);
    expect(await deploymentCount(project)).toBe(before);

    // the forward deploy runs the migration again, and records it
    const forward2 = await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} });
    expect(forward2.status).toBe(200);
    expect(applied()).toContain(entityMigration);
    expect((await envState(project)).state.appliedMigrations).toContain(entityMigration);
  });

  it("a restore whose answer is lost but which happened is verified from the database and recorded as restored", async () => {
    const project = `cp5-restore-lost-${testCounter}`;
    const { conn, depV1 } = await deployTwiceWithMigration(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const patched = cp as unknown as Record<string, unknown>;
    const original = cp.restoreD1.bind(cp);
    patched.restoreD1 = async (...args: Parameters<typeof cp.restoreD1>) => {
      await original(...args);
      throw new Error("network error: the answer was lost");
    };
    let res: Response;
    try {
      res = await rollbackTo(project, { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" });
    } finally {
      delete patched.restoreD1;
    }
    expect(res.status).toBe(200);
    const body = (await res.json()) as { restoreData: { restored: boolean; answerLost?: boolean }; previous_bookmark?: string };
    expect(body.restoreData).toMatchObject({ restored: true, answerLost: true });
    expect(body.previous_bookmark).toEqual(expect.any(String)); // the bookmark Studio took just before
    expect(Object.keys(cp.inspectDatabase(conn.accountId, `px-${project}-preview`)!.graphs)).not.toContain("ws_customer:written_after_v2");
    expect((await envState(project)).state.appliedMigrations).not.toContain("0002_create_invoices.sql");
  });

  it("a required data restore that fails puts back the code it replaced: the older code never stays on a schema it was refused on", async () => {
    const project = `cp5-restore-revert-${testCounter}`;
    await seedProjectRevision1(project);
    const conn = await connectCloudflareForOrg(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const depV1 = (await (await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} })).json()) as {
      deployId: string;
    };
    await callStudio(`/api/projects/${project}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: { summary: "r2", ops: [{ opId: "op_r2_revert", type: "update_node", workflowId: "wf_orders", nodeId: "n_debit", data: { amount: 80 } }] },
    });
    const destructive = { name: "0002_drop_legacy.sql", sql: "DROP TABLE IF EXISTS legacy_notes;" };
    const v2 = await callStudio(`/api/projects/${project}/environments/preview/deploy`, {
      token: ownerSessionToken,
      body: { migrations: [destructive], confirmDestructive: true, confirmedMigrationNames: [destructive.name] },
    });
    expect(v2.status).toBe(200);
    const depV2 = (await v2.json()) as { deployId: string; buildHash: string; codeHash: string };
    const before = await deploymentCount(project);
    const patched = cp as unknown as Record<string, unknown>;
    patched.restoreD1 = async () => {
      throw new Error("time travel unavailable");
    };
    let res: Response;
    try {
      res = await rollbackTo(project, { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" });
    } finally {
      delete patched.restoreD1;
    }
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string; codeRolledBack: boolean; codeRevertedTo: string; dataRestored: boolean; message: string } };
    expect(body.error).toMatchObject({ code: "DATA_RESTORE_FAILED", codeRolledBack: false, codeRevertedTo: depV2.deployId, dataRestored: false });
    expect(body.error.message).toMatch(/the code it replaced was put back/);
    // the environment is on v2, as before: no rollback deployment is recorded, and v2's code runs
    expect(await deploymentCount(project)).toBe(before);
    expect((await envState(project)).buildHash).toBe(depV2.buildHash);
    expect(cp.inspectWorker(conn.accountId, `px-${project}-preview`)!.sha256).toBe(depV2.codeHash);
  });

  it("a restore whose outcome cannot be verified marks the environment unknown: deploys are refused until a rollback review reconciles", async () => {
    const project = `cp5-restore-unknown-${testCounter}`;
    const { conn, depV1 } = await deployTwiceWithMigration(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const patched = cp as unknown as Record<string, unknown>;
    patched.restoreD1 = async () => {
      // the database cannot be read back either
      patched.getDatabase = async () => {
        throw new Error("Cloudflare unreachable");
      };
      throw new Error("Cloudflare unreachable");
    };
    let res: Response;
    try {
      res = await rollbackTo(project, { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" });
    } finally {
      delete patched.restoreD1;
      delete patched.getDatabase;
    }
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string; dataRestored: unknown } }).error).toMatchObject({
      code: "DATA_RESTORE_STATE_UNKNOWN",
      dataRestored: "unknown",
    });
    expect((await envState(project)).state.dataStateUnknown).toBeDefined();

    const blocked = await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} });
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("ENVIRONMENT_STATE_UNKNOWN");

    // the rollback review reads the database back and reconciles; deploys run again
    const review = await rollbackTo(project, { targetDeploymentId: depV1.deployId, dryRun: true });
    expect(review.status).toBe(200);
    const reconciled = await envState(project);
    expect(reconciled.state.dataStateUnknown).toBeUndefined();
    expect(reconciled.state.appliedMigrations).toEqual(cp.inspectDatabase(conn.accountId, `px-${project}-preview`)!.appliedMigrations.map((m) => m.name));
    expect((await callStudio(`/api/projects/${project}/environments/preview/deploy`, { token: ownerSessionToken, body: {} })).status).toBe(200);
  });

  it("a restore point Cloudflare no longer confirms (past retention) changes nothing, the code included", async () => {
    const project = `cp5-restore-unverified-${testCounter}`;
    const { conn, depV1 } = await deployTwiceWithMigration(project);
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
    await studioDb.prepare("UPDATE deployments SET created_at = ? WHERE deploy_id = ?").bind(daysAgo(9), depV1.deployId).run();
    await studioDb.prepare("UPDATE deploy_restore_points SET created_at = ? WHERE project_id = ?").bind(daysAgo(8), project).run();
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const workerBefore = cp.inspectWorker(conn.accountId, `px-${project}-preview`)!.sha256;
    const before = await deploymentCount(project);
    const patched = cp as unknown as Record<string, unknown>;
    const original = cp.getD1Bookmark.bind(cp);
    patched.getD1Bookmark = async (accountId: string, token: string, databaseId: string, timestamp?: string) => {
      if (timestamp !== undefined) throw new Error("timestamp is outside the Time Travel retention window");
      return original(accountId, token, databaseId);
    };
    let res: Response;
    try {
      res = await rollbackTo(project, { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" });
    } finally {
      delete patched.getD1Bookmark;
    }
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string; message: string } }).error).toMatchObject({
      code: "RESTORE_POINT_UNVERIFIED",
      message: expect.stringContaining("Nothing was changed"),
    });
    expect(cp.calls.some((call) => call.action === "restore_d1")).toBe(false);
    expect(await deploymentCount(project)).toBe(before);
    expect(cp.inspectWorker(conn.accountId, `px-${project}-preview`)!.sha256).toBe(workerBefore);
  });

  // Cloudflare refuses a time in the first moments of a database ("Requested time is before this database existed"), although
  // it gave the bookmark itself: seen in the live rollback drill, on a database half a minute old.
  it("the data of a database that was just made goes back, although Cloudflare does not look up times that early", async () => {
    const project = `cp5-restore-young-${testCounter}`;
    const { conn, depV1 } = await deployTwiceWithMigration(project);
    const cp = getStudioFakeControlPlane(conn.accountId, TEST_ENV);
    const patched = cp as unknown as Record<string, unknown>;
    const original = cp.getD1Bookmark.bind(cp);
    const goBack = () => rollbackTo(project, { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" });

    // A database whose history does not answer is left alone, and nothing is said about the age of the point.
    patched.getD1Bookmark = () => Promise.reject(new Error("no answer"));
    const refused = await goBack();
    expect(refused.status).toBe(409);
    const { error } = (await refused.json()) as { error: { code: string; message: string } };
    expect(error.code).toBe("RESTORE_POINT_UNVERIFIED");
    expect(error.message).toContain("Nothing was changed");
    expect(error.message).not.toContain("retention");
    expect(cp.calls.some((call) => call.action === "restore_d1")).toBe(false);

    let asked = 0;
    patched.getD1Bookmark = async (accountId: string, token: string, databaseId: string, timestamp?: string) => {
      if (timestamp !== undefined) throw new Error("HTTP 400, code 7400: Requested time is before this database existed.");
      asked += 1;
      return original(accountId, token, databaseId);
    };
    try {
      const res = await goBack();
      expect(res.status, await res.clone().text()).toBe(200);
      expect(asked).toBe(2); // whether its history answers, and the bookmark from just before the restore
      expect(cp.calls.some((call) => call.action === "restore_d1")).toBe(true);
    } finally {
      delete patched.getD1Bookmark;
    }
  });

  it("a restore point of another database (the environment's was recreated) is no restore point", async () => {
    const project = `cp5-restore-otherdb-${testCounter}`;
    const { depV1 } = await deployTwiceWithMigration(project);
    await studioDb.prepare("UPDATE deploy_restore_points SET database_id = 'db-recreated-since' WHERE project_id = ?").bind(project).run();
    const dry = await rollbackTo(project, { targetDeploymentId: depV1.deployId, dryRun: true });
    const review = ((await dry.json()) as { rollback: { dataRestore: { available: boolean; code: string; reason: string } } }).rollback;
    expect(review.dataRestore).toMatchObject({ available: false, code: "NO_RESTORE_POINT" });
    expect(review.dataRestore.reason).toMatch(/recreated/);
    const refused = await rollbackTo(project, { targetDeploymentId: depV1.deployId, restoreData: true, confirmDataLoss: "preview" });
    expect(refused.status).toBe(409);
  });
});
