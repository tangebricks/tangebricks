import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import { accountPlanProbeCache, app as studioApp, getStudioFakeControlPlane } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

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

async function callStudio(path: string, options: CallOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);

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

describe("Story 5.3 — Pre-deploy Plan & Diff, Destructive-Migration Guard, and Stub-Identity Blocker (apps/studio-api)", () => {
  const VALID_CF_TOKEN = "cf_scoped_valid_token_story53_least_privilege";
  let ownerSessionToken = "";
  let orgId = "";
  let testCounter = 0;

  beforeEach(async () => {
    testCounter += 1;
    await applyMigration(studioDb, studioAuthOrgsSql);
    await applyMigration(studioDb, studioSecretVaultSql);
    await applyMigration(studioDb, cp5DeployTokensSql);
    await studioDb.batch([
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
        email: `owner-s53-${testCounter}@example.com`,
        password: "OwnerPassword123!",
        displayName: "Owner S53",
      },
    });
    const ownerData = (await ownerSignup.json()) as {
      token: string;
      user: { id: string };
    };
    ownerSessionToken = ownerData.token;

    const createOrgRes = await callStudio("/api/orgs", {
      token: ownerSessionToken,
      body: { name: "Acme Deploy Plan Org", slug: `acme-deploy-plan-${testCounter}` },
    });
    const orgData = (await createOrgRes.json()) as { id: string };
    orgId = orgData.id;
  });

  async function seedProjectAndConnectCloudflare(projectId: string, identity: "stub" | "core-auth" = "stub") {
    await callStudio(`/api/orgs/${orgId}/projects`, {
      token: ownerSessionToken,
      body: { project: projectId },
    });

    const connectRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      token: ownerSessionToken,
      body: {
        token: VALID_CF_TOKEN,
        projectId,
      },
    });
    expect(connectRes.status).toBe(201);

    const opsRes = await callStudio(`/api/projects/${projectId}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        summary: "Seed blueprint for Story 5.3",
        ops: [
          { opId: "op_brick_ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
          { opId: "op_brick_auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
          { opId: "op_brick_ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
          { opId: "op_id_mode", type: "set_identity", identity },
          {
            opId: "op_ent_invoices",
            type: "add_entity",
            entity: {
              name: "invoices",
              workspaceScoped: true,
              fields: [
                { name: "amount", type: "text", required: true },
                { name: "legacy_note", type: "text", required: false },
              ],
            },
          },
        ],
      },
    });
    expect(opsRes.status).toBe(200);

    for (const secName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
      const secretRes = await callStudio(`/api/projects/${projectId}/secrets`, {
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

  it("computes first-time deploy plan (action: 'create'), deploys to preview, computes repeat plan (action: 'noop'), and computes incremental update plan (action: 'update')", async () => {
    const projectId = "plan-diff-lifecycle";
    await seedProjectAndConnectCloudflare(projectId, "stub");

    // 1. First-time plan on preview -> action === "create"
    const plan1Res = await callStudio(`/api/projects/${projectId}/environments/preview/plan`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {},
    });
    expect(plan1Res.status).toBe(200);
    const plan1 = (await plan1Res.json()) as {
      action: string;
      worker: {
        currentBuildHash: string | null;
        nextBuildHash: string;
        changed: boolean;
      };
      d1: {
        createDatabase: boolean;
        pendingMigrations: string[];
        destructiveWarnings: unknown[];
      };
      blockers: unknown[];
    };
    expect(plan1.action).toBe("create");
    expect(plan1.worker.currentBuildHash).toBeNull();
    expect(plan1.worker.changed).toBe(true);
    expect(plan1.d1.createDatabase).toBe(true);
    expect(plan1.d1.pendingMigrations.length).toBeGreaterThan(0);
    expect(plan1.d1.destructiveWarnings).toEqual([]);
    expect(plan1.blockers).toEqual([]);

    // 2. Execute deploy on preview
    const deploy1Res = await callStudio(`/api/projects/${projectId}/environments/preview/deploy`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {},
    });
    expect(deploy1Res.status).toBe(200);
    const deploy1Body = (await deploy1Res.json()) as {
      ok: boolean;
      environment: { deployedRev: number; buildHash: string; status: string };
    };
    expect(deploy1Body.ok).toBe(true);
    expect(deploy1Body.environment.status).toBe("deployed");
    expect(deploy1Body.environment.buildHash).toBe(plan1.worker.nextBuildHash);

    // 3. Repeat plan on preview -> action === "noop"
    const planNoopRes = await callStudio(`/api/projects/${projectId}/environments/preview/plan`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {},
    });
    expect(planNoopRes.status).toBe(200);
    const planNoop = (await planNoopRes.json()) as {
      action: string;
      noChanges: boolean;
      worker: { changed: boolean };
      d1: { createDatabase: boolean; pendingMigrations: string[] };
    };
    expect(planNoop.action).toBe("noop");
    expect(planNoop.noChanges).toBe(true);
    expect(planNoop.worker.changed).toBe(false);
    expect(planNoop.d1.createDatabase).toBe(false);
    expect(planNoop.d1.pendingMigrations).toEqual([]);

    // 4. Add a brick (credit-wallet) and switch identity to core-auth -> action === "update"
    const addBrickRes = await callStudio(`/api/projects/${projectId}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        summary: "Enable core-auth identity and credit-wallet brick",
        ops: [
          {
            opId: "op_set_core_auth",
            type: "set_identity",
            identity: "core-auth",
          },
          {
            opId: "op_add_wallet",
            type: "enable_brick",
            brickId: "credit-wallet",
            config: { creditsPerUnit: 10, minOrderAmount: 100 },
          },
        ],
      },
    });
    expect(addBrickRes.status).toBe(200);

    const planUpdateRes = await callStudio(`/api/projects/${projectId}/environments/preview/plan`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {},
    });
    expect(planUpdateRes.status).toBe(200);
    const planUpdate = (await planUpdateRes.json()) as {
      action: string;
      worker: {
        currentBuildHash: string | null;
        nextBuildHash: string;
        changed: boolean;
      };
      d1: { createDatabase: boolean; pendingMigrations: string[] };
    };
    expect(planUpdate.action).toBe("update");
    expect(planUpdate.worker.changed).toBe(true);
    expect(planUpdate.worker.currentBuildHash).toBe(plan1.worker.nextBuildHash);
    expect(planUpdate.d1.createDatabase).toBe(false);
    expect(planUpdate.d1.pendingMigrations.some((m) => m.includes("credit-wallet"))).toBe(true);
  });

  it("unconditionally blocks identity: 'stub' on production with PRODUCTION_IDENTITY_STUB_FORBIDDEN in both /plan and /deploy (D8, AD-S12)", async () => {
    const projectId = "plan-diff-prod-stub";
    await seedProjectAndConnectCloudflare(projectId, "stub");

    const prodPlanRes = await callStudio(`/api/projects/${projectId}/environments/production/plan`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {},
    });
    expect(prodPlanRes.status).toBe(200);
    const prodPlan = (await prodPlanRes.json()) as {
      blockers: Array<{ code: string; message: string; remediation: string }>;
    };
    expect(prodPlan.blockers.some((b) => b.code === "PRODUCTION_IDENTITY_STUB_FORBIDDEN")).toBe(true);

    // Attempting to deploy to production while identity === "stub" returns HTTP 422
    const prodDeployRes = await callStudio(`/api/projects/${projectId}/environments/production/deploy`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {},
    });
    expect(prodDeployRes.status).toBe(422);
    const prodDeployErr = (await prodDeployRes.json()) as {
      ok: boolean;
      error: { code: string };
    };
    expect(prodDeployErr.ok).toBe(false);
    expect(prodDeployErr.error.code).toBe("PRODUCTION_IDENTITY_STUB_FORBIDDEN");
  });

  it("story 14.2: a bound PX_WEBHOOK_ALLOW_UNSIGNED blocks plan and deploy of a public preview, and not of a keyed one", async () => {
    const post = (projectId: string, path: string, body: unknown = {}) =>
      callStudio(`/api/projects/${projectId}/${path}`, { token: ownerSessionToken, headers: { "x-org-id": orgId }, body });
    for (const identity of ["core-auth", "stub"] as const) {
      const projectId = `plan-unsigned-${identity}`;
      await seedProjectAndConnectCloudflare(projectId, identity);
      const bound = await post(projectId, "secrets", {
        ref: "sec_allow_unsigned",
        kind: "brick_secret",
        label: "Allow unsigned",
        appOrBrick: "core-auth",
        value: "dev",
        bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: "PX_WEBHOOK_ALLOW_UNSIGNED" },
      });
      expect(bound.status).toBe(200);
      const plan = (await (await post(projectId, "environments/preview/plan")).json()) as { blockers: Array<{ code: string }> };
      const deploy = await post(projectId, "environments/preview/deploy");
      if (identity === "stub") {
        expect(plan.blockers).toEqual([]);
        expect(deploy.status).toBe(200);
        continue;
      }
      expect(plan.blockers.map((b) => b.code)).toEqual(["DEPLOY_UNSIGNED_WEBHOOKS_ON_PUBLIC_DEPLOY"]);
      expect(deploy.status).toBe(422);
      expect(await deploy.json()).toMatchObject({ ok: false, error: { code: "DEPLOY_UNSIGNED_WEBHOOKS_ON_PUBLIC_DEPLOY" } });
    }
  });

  it("flags destructive SQL migrations, blocks deploy without confirmDestructive: true (HTTP 422), and succeeds when confirmed", async () => {
    const projectId = "plan-diff-destructive";
    await seedProjectAndConnectCloudflare(projectId, "core-auth");

    // Deploy initial schema to preview
    const firstDeployRes = await callStudio(`/api/projects/${projectId}/environments/preview/deploy`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {},
    });
    expect(firstDeployRes.status).toBe(200);

    const updateInvoices = (type: string) =>
      callStudio(`/api/projects/${projectId}/ops`, {
        token: ownerSessionToken,
        headers: { "x-org-id": orgId },
        body: {
          summary: `Drop legacy_note, amount is ${type}`,
          ops: [
            {
              opId: `op_upd_invoices_${type}`,
              type: "update_entity",
              entity: {
                name: "invoices",
                workspaceScoped: true,
                fields: [{ name: "amount", type, required: true }],
              },
            },
          ],
        },
      });
    // A text field can't become a number in a table that exists (story 14.44): the plan says so instead of failing later.
    expect((await updateInvoices("number")).status).toBe(200);
    const typeChange = await callStudio(`/api/projects/${projectId}/environments/preview/plan`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {},
    });
    expect(typeChange.status).toBe(422);
    expect(((await typeChange.json()) as { error: { code: string } }).error.code).toBe("FIELD_TYPE_CHANGE_UNSUPPORTED");
    expect((await updateInvoices("text")).status).toBe(200);

    // Plan on preview, with a custom migration that rebuilds the table with amount as a number, now includes destructiveWarnings for drop_column and type_narrowing
    const destructivePlanRes = await callStudio(`/api/projects/${projectId}/environments/preview/plan`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        migrations: [
          {
            name: "9910_amount_is_a_number.sql",
            sql: "CREATE TABLE invoices_new (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, amount INTEGER, created_at TEXT, updated_at TEXT); DROP TABLE ent_invoices; ALTER TABLE invoices_new RENAME TO ent_invoices;",
          },
        ],
      },
    });
    expect(destructivePlanRes.status).toBe(200);
    const destructivePlan = (await destructivePlanRes.json()) as {
      d1: {
        destructiveWarnings: Array<{
          migrationName: string;
          kind: string;
          affectedTable: string;
          affectedColumn?: string;
        }>;
      };
    };
    expect(destructivePlan.d1.destructiveWarnings.length).toBeGreaterThanOrEqual(2);
    expect(
      destructivePlan.d1.destructiveWarnings.some((w) => w.kind === "drop_column" && w.affectedTable === "ent_invoices" && w.affectedColumn === "legacy_note"),
    ).toBe(true);
    expect(
      destructivePlan.d1.destructiveWarnings.some((w) => w.kind === "type_narrowing" && w.affectedTable === "ent_invoices" && w.affectedColumn === "amount"),
    ).toBe(true);

    // Deploy without confirmDestructive: true -> HTTP 422 DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED
    const unconfirmedDeployRes = await callStudio(`/api/projects/${projectId}/environments/preview/deploy`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {},
    });
    expect(unconfirmedDeployRes.status).toBe(422);
    const unconfirmedBody = (await unconfirmedDeployRes.json()) as {
      ok: boolean;
      error: {
        code: string;
        requiredMigrationNames: string[];
      };
    };
    expect(unconfirmedBody.ok).toBe(false);
    expect(unconfirmedBody.error.code).toBe("DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED");

    // Deploy with confirmDestructive: true and matching confirmedMigrationNames -> HTTP 200
    const confirmedDeployRes = await callStudio(`/api/projects/${projectId}/environments/preview/deploy`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        confirmDestructive: true,
        confirmedMigrationNames: unconfirmedBody.error.requiredMigrationNames,
      },
    });
    expect(confirmedDeployRes.status).toBe(200);
    const confirmedBody = (await confirmedDeployRes.json()) as { ok: boolean };
    expect(confirmedBody.ok).toBe(true);
  });
  // Story 11.4: the deploy plan sheet sends the confirm only when the person ticks it, naming every migration it showed.
  // The server is what enforces it: a flag without the names, a partial list, or names without the flag are each refused,
  // on deploy and on promote (production gets the same data loss later, from Preview's build).
  it("story 11.4: refuses a destructive deploy or promote unless confirmDestructive names every destructive migration", async () => {
    const projectId = "plan-diff-destructive-promote";
    await seedProjectAndConnectCloudflare(projectId, "core-auth");
    const call = (path: string, body: Record<string, unknown>) =>
      callStudio(`/api/projects/${projectId}${path}`, { token: ownerSessionToken, headers: { "x-org-id": orgId }, body });

    expect((await call("/environments/preview/deploy", {})).status).toBe(200);
    const firstPromote = await call("/environments/production/promote", {});
    expect(firstPromote.status).toBe(200);

    const mutate = await call("/ops", {
      summary: "Drop amount and legacy_note on invoices",
      ops: [
        {
          opId: "op_upd_invoices_11_4",
          type: "update_entity",
          entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "total", type: "number", required: true }] },
        },
      ],
    });
    expect(mutate.status).toBe(200);
    // A second migration that deletes data (registered by a plan with custom migrations), so a list can name one of two.
    const second = await call("/environments/preview/plan", {
      migrations: [{ name: "9911_drop_legacy_sessions.sql", sql: "DROP TABLE IF EXISTS legacy_sessions;" }],
    });
    expect(second.status).toBe(200);

    type Refusal = { ok: false; error: { code: string; requiredMigrationNames: string[] } };
    const refused = async (res: Response) => {
      expect(res.status).toBe(422);
      const body = (await res.json()) as Refusal;
      expect(body.error.code).toBe("DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED");
      return body.error.requiredMigrationNames;
    };

    const required = await refused(await call("/environments/preview/deploy", {}));
    expect(required.length).toBeGreaterThanOrEqual(2);
    expect(required).toContain("9911_drop_legacy_sessions.sql");
    // the flag without names
    await refused(await call("/environments/preview/deploy", { confirmDestructive: true }));
    // a wrong name
    await refused(await call("/environments/preview/deploy", { confirmDestructive: true, confirmedMigrationNames: ["0000_not_it.sql"] }));
    // a partial list: one of the names
    await refused(await call("/environments/preview/deploy", { confirmDestructive: true, confirmedMigrationNames: [required[0]] }));
    // the names without the flag
    await refused(await call("/environments/preview/deploy", { confirmedMigrationNames: required }));
    expect((await call("/environments/preview/deploy", { confirmDestructive: true, confirmedMigrationNames: required })).status).toBe(200);

    // Promoting that build to production deletes the same data there: refused the same ways, then let through.
    const promoteRequired = await refused(await call("/environments/production/promote", {}));
    // the build's own destructive migrations (the custom one was Preview's plan only, not part of the build)
    expect(promoteRequired.length).toBeGreaterThanOrEqual(2);
    for (const name of promoteRequired) expect(required).toContain(name);
    await refused(await call("/environments/production/promote", { confirmDestructive: true }));
    await refused(await call("/environments/production/promote", { confirmDestructive: true, confirmedMigrationNames: ["0000_not_it.sql"] }));
    await refused(await call("/environments/production/promote", { confirmDestructive: true, confirmedMigrationNames: [promoteRequired[0]] }));
    await refused(await call("/environments/production/promote", { confirmedMigrationNames: promoteRequired }));
    const promoted = await call("/environments/production/promote", { confirmDestructive: true, confirmedMigrationNames: promoteRequired });
    expect(promoted.status).toBe(200);
    expect(((await promoted.json()) as { ok: boolean }).ok).toBe(true);
  });
  // Story 11.4: Production is reached by promoting what Preview runs. After an edit that isn't deployed to Preview yet,
  // Production's plan is still of Preview's deployed build (the one a promote ships), not of the head revision's.
  it("story 11.4: plans Production with Preview's deployed build, which is what the promote ships and records", async () => {
    const projectId = "plan-production-is-preview-build";
    await seedProjectAndConnectCloudflare(projectId, "core-auth");
    const call = (path: string, body: Record<string, unknown>) =>
      callStudio(`/api/projects/${projectId}${path}`, { token: ownerSessionToken, headers: { "x-org-id": orgId }, body });
    type Plan = { revision: number; worker: { nextBuildHash: string }; promotedFromEnv?: string; reusedCachedBuild?: boolean };

    // Nothing on Preview yet: the plan is of the head revision, and doesn't claim to be Preview's build.
    const before = (await (await call("/environments/production/plan", {})).json()) as Plan;
    expect(before.promotedFromEnv).toBeUndefined();

    expect((await call("/environments/preview/deploy", {})).status).toBe(200);
    const envs = (await (await callStudio(`/api/projects/${projectId}/environments`, { token: ownerSessionToken, headers: { "x-org-id": orgId } })).json()) as {
      environments: Array<{ envName: string; buildHash?: string | null; deployedRev?: number | null }>;
    };
    const preview = envs.environments.find((e) => e.envName === "preview")!;
    expect(preview.buildHash).toBeTruthy();

    // An edit, not deployed: Preview's plan is of a new build; Production's is still of the build Preview runs.
    const edit = await call("/ops", {
      summary: "Add a field to invoices",
      ops: [
        {
          opId: "op_11_4_add_field",
          type: "update_entity",
          entity: {
            name: "invoices",
            workspaceScoped: true,
            fields: [
              { name: "amount", type: "text", required: true },
              { name: "legacy_note", type: "text" },
              { name: "memo", type: "text" },
            ],
          },
        },
      ],
    });
    expect(edit.status).toBe(200);
    const previewPlan = (await (await call("/environments/preview/plan", {})).json()) as Plan;
    expect(previewPlan.worker.nextBuildHash).not.toBe(preview.buildHash);
    const productionPlan = (await (await call("/environments/production/plan", {})).json()) as Plan;
    expect(productionPlan.worker.nextBuildHash).toBe(preview.buildHash);
    expect(productionPlan.promotedFromEnv).toBe("preview");
    // the revision Preview's build was made from, not the head's (the edit made a newer one)
    expect(previewPlan.revision).toBeGreaterThan(preview.deployedRev!);
    expect(productionPlan.revision).toBe(preview.deployedRev);
    expect(productionPlan.reusedCachedBuild).toBe(true);

    // The promote ships exactly that build, and records and answers the revision it was made from (Preview's), not
    // the head's.
    const promoted = await call("/environments/production/promote", {});
    expect(promoted.status).toBe(200);
    const body = (await promoted.json()) as { ok: boolean; revision: number; buildHash?: string; deployment: { buildHash: string } };
    expect(body.ok).toBe(true);
    expect(body.buildHash ?? body.deployment.buildHash).toBe(productionPlan.worker.nextBuildHash);
    expect(body.revision).toBe(preview.deployedRev);

    type Env = {
      envName: string;
      deployedRev?: number | null;
      currentRev: number;
      buildHash?: string | null;
      driftReport: { blueprintDrift: { deployedRev: number; currentRev: number; hasCodeDrift: boolean } };
      deployments: Array<{ deployId: string; revision: number; buildHash: string }>;
    };
    const environments = async () =>
      (
        (await (await callStudio(`/api/projects/${projectId}/environments`, { token: ownerSessionToken, headers: { "x-org-id": orgId } })).json()) as {
          environments: Env[];
        }
      ).environments;
    const productionAfter = (await environments()).find((e) => e.envName === "production")!;
    expect(productionAfter.deployedRev).toBe(preview.deployedRev);
    expect(productionAfter.deployments[0]!.revision).toBe(preview.deployedRev);
    // Drift tells the truth: Production runs Preview's revision, behind the head (the edit isn't deployed anywhere).
    expect(productionAfter.currentRev).toBeGreaterThan(preview.deployedRev!);
    expect(productionAfter.driftReport.blueprintDrift.deployedRev).toBe(preview.deployedRev);
    expect(productionAfter.driftReport.blueprintDrift.currentRev).toBe(productionAfter.currentRev);
    expect(productionAfter.driftReport.blueprintDrift.hasCodeDrift).toBe(true);
    const firstProductionDeploy = productionAfter.deployments[0]!;

    // The edit goes to Preview, another edit stays on the head, and Production promotes again: it records the second
    // Preview revision. A rollback from there targets the first promote's revision.
    expect((await call("/environments/preview/deploy", {})).status).toBe(200);
    const previewSecond = (await environments()).find((e) => e.envName === "preview")!;
    expect(previewSecond.deployedRev).toBeGreaterThan(preview.deployedRev!);
    const edit2 = await call("/ops", {
      summary: "Describe the app",
      ops: [{ opId: "op_11_4_meta", type: "set_metadata", metadata: { description: "a newer head" } }],
    });
    expect(edit2.status).toBe(200);
    const promotedAgain = (await (await call("/environments/production/promote", {})).json()) as { ok: boolean; revision: number };
    expect(promotedAgain.ok).toBe(true);
    expect(promotedAgain.revision).toBe(previewSecond.deployedRev);
    const productionSecond = (await environments()).find((e) => e.envName === "production")!;
    expect(productionSecond.deployedRev).toBe(previewSecond.deployedRev);
    expect(productionSecond.currentRev).toBeGreaterThan(previewSecond.deployedRev!);

    const dry = await call("/environments/production/rollback", { targetDeploymentId: firstProductionDeploy.deployId, dryRun: true });
    expect(dry.status).toBe(200);
    const review = (await dry.json()) as { currentRevision: number; targetRevision: number };
    expect(review.currentRevision).toBe(previewSecond.deployedRev);
    expect(review.targetRevision).toBe(preview.deployedRev);
  });
  // Story 6.18: plan detection. core-auth's authProfile left unset (a new app): the plan reads the account's subscriptions
  // with the deploy token (the fake control plane plays Cloudflare) and suggests authProfile paid on Workers Paid. Shown
  // only: never switched, never a blocker; without Billing Read (the fake's default 403) it says "plan unknown".
  it("story 6.18: suggests authProfile paid on a Workers Paid account when the blueprint leaves it unset; plan unknown without Billing Read; never blocks", async () => {
    const projectId = "plan-detect-auth";
    await callStudio(`/api/orgs/${orgId}/projects`, { token: ownerSessionToken, body: { project: projectId } });
    const connectRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      token: ownerSessionToken,
      body: { token: VALID_CF_TOKEN, projectId },
    });
    expect(connectRes.status).toBe(201);
    const ops = await callStudio(`/api/projects/${projectId}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: {
        summary: "core-auth with authProfile unset",
        ops: [
          { opId: "op_ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
          { opId: "op_mail", type: "enable_brick", brickId: "omnichannel-outbound", config: {} },
          { opId: "op_auth", type: "enable_brick", brickId: "core-auth", config: {} },
          { opId: "op_id", type: "set_identity", identity: "core-auth" },
        ],
      },
    });
    expect(ops.status).toBe(200);

    type Plan = {
      blockers: Array<{ code: string }>;
      accountPlan?: {
        plan: string;
        reason?: string;
        summary: string;
        suggestions: Array<{ brick: string; setting: string; suggest: unknown; message: string }>;
      };
      preflight: { tokenPermissions: { accountId: string } };
    };
    const plan = async () => {
      const res = await callStudio(`/api/projects/${projectId}/environments/preview/plan`, {
        token: ownerSessionToken,
        headers: { "x-org-id": orgId },
        body: {},
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Plan;
    };

    accountPlanProbeCache.clear();
    const unknown = await plan();
    expect(unknown.accountPlan).toEqual({
      plan: "unknown",
      reason: "no-billing-read",
      summary: "plan unknown: the deploy token has no Billing Read (nothing is blocked)",
      suggestions: [],
    });
    const fake = getStudioFakeControlPlane(unknown.preflight.tokenPermissions.accountId, TEST_ENV);
    const blockersWithoutProbe = unknown.blockers.map((b) => b.code);

    fake.subscriptionsAnswer = { status: 200, result: [{ id: "sub_1", state: "Paid", rate_plan: { id: "workers_paid", public_name: "Workers Paid" } }] };
    // The account's probe is kept for 5 minutes: a second plan view reads neither the token nor Cloudflare.
    const reads = () => fake.calls.filter((c) => c.path.endsWith("/subscriptions")).length;
    const before = reads();
    expect((await plan()).accountPlan).toMatchObject({ plan: "unknown", reason: "no-billing-read" });
    expect(reads()).toBe(before);
    accountPlanProbeCache.clear();
    const paid = await plan();
    expect(paid.accountPlan).toMatchObject({
      plan: "workers-paid",
      suggestions: [
        {
          brick: "core-auth",
          setting: "authProfile",
          suggest: "paid",
          message: "This account is on Workers Paid; you can set authProfile: paid to allow passwords",
        },
      ],
    });
    // Never applied, never a blocker.
    expect(paid.blockers.map((b) => b.code)).toEqual(blockersWithoutProbe);
    const state = (await (await callStudio(`/api/projects/${projectId}`, { token: ownerSessionToken, headers: { "x-org-id": orgId } })).json()) as {
      state?: { bricks?: Array<string | { id: string; config?: Record<string, unknown> }> };
    };
    const auth = (state.state?.bricks ?? []).find((b) => typeof b === "object" && b.id === "core-auth") as { config?: Record<string, unknown> } | undefined;
    expect(auth?.config?.authProfile).toBeUndefined();

    fake.subscriptionsAnswer = { status: 200, result: [{ id: "sub_2", state: "Paid", rate_plan: { id: "free", public_name: "Free Website" } }] };
    accountPlanProbeCache.clear();
    expect((await plan()).accountPlan).toMatchObject({ plan: "not-workers-paid", suggestions: [] });

    fake.subscriptionsAnswer = { status: 200, result: { unexpected: true } };
    accountPlanProbeCache.clear();
    expect((await plan()).accountPlan).toMatchObject({ plan: "unknown", reason: "unexpected-answer", suggestions: [] });

    // Set in the blueprint: nothing to suggest, the account is not read.
    fake.clearCalls();
    const setOps = await callStudio(`/api/projects/${projectId}/ops`, {
      token: ownerSessionToken,
      headers: { "x-org-id": orgId },
      body: { summary: "set authProfile", ops: [{ opId: "op_set", type: "configure_brick", brickId: "core-auth", config: { authProfile: "free" } }] },
    });
    expect(setOps.status).toBe(200);
    expect((await plan()).accountPlan).toBeUndefined();
    expect(fake.calls.filter((c) => c.path.endsWith("/subscriptions"))).toEqual([]);
    fake.subscriptionsAnswer = { status: 403 };
    accountPlanProbeCache.clear();
  });
});
