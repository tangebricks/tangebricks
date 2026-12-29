import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { connectPendingDeployToken, markDeployTokenVerificationStatus, sealDeployToken } from "../src/security/token-vault.ts";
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
  cookie?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

async function callStudio(path: string, options: CallOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.cookie) headers.set("cookie", options.cookie);
  // Story 0.14: a cookie-authenticated write must come from an allowed Origin (CSRF guard); this is the same origin.
  if (options.cookie && !headers.has("origin")) headers.set("origin", "https://example.test");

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

describe("Story 5.2 — Connect Cloudflare API, Per-Permission Verifier, Environment Provisioning & Funnel Telemetry", () => {
  let ownerSessionToken = "";
  let viewerSessionToken = "";
  let mcpAgentToken = "";
  let orgId = "";

  beforeEach(async () => {
    await applyMigration(studioDb, studioAuthOrgsSql);
    await applyMigration(studioDb, studioSecretVaultSql);
    await applyMigration(studioDb, cp5DeployTokensSql);
    // Story 0.15: the MCP token below is bound to "acme-billing", which must belong to this run's org, so a row left by
    // an earlier run (in an org deleted below) is cleared first.
    await studioDb
      .prepare("DELETE FROM projects WHERE project_id = 'acme-billing'")
      .run()
      .catch(() => {});
    await studioDb.batch([
      studioDb.prepare("DELETE FROM onboarding_funnel_events"),
      studioDb.prepare("DELETE FROM project_environments"),
      studioDb.prepare("DELETE FROM deploy_token_audit_log"),
      studioDb.prepare("DELETE FROM deploy_tokens"),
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
        email: "owner-s52@example.com",
        password: "OwnerPassword123!",
        displayName: "Owner S52",
      },
    });
    const ownerData = (await ownerSignup.json()) as {
      token: string;
      user: { id: string };
    };
    ownerSessionToken = ownerData.token;

    const viewerSignup = await callStudio("/api/auth/signup", {
      body: {
        email: "viewer-s52@example.com",
        password: "ViewerPassword123!",
        displayName: "Viewer S52",
      },
    });
    const viewerData = (await viewerSignup.json()) as {
      token: string;
      user: { id: string };
    };
    viewerSessionToken = viewerData.token;

    const createOrgRes = await callStudio("/api/orgs", {
      token: ownerSessionToken,
      body: { name: "Acme BYOC Lab", slug: "acme-byoc-lab" },
    });
    const orgData = (await createOrgRes.json()) as { id: string };
    orgId = orgData.id;

    await joinOrgDirectly(studioDb, orgId, viewerData.user.id, "viewer");

    const createProjRes = await callStudio(`/api/orgs/${orgId}/projects`, {
      token: ownerSessionToken,
      body: { project: "acme-billing" },
    });
    expect(createProjRes.status).toBe(201);

    const mcpTokenRes = await callStudio(`/api/orgs/${orgId}/mcp-tokens`, {
      token: ownerSessionToken,
      body: {
        userId: ownerData.user.id,
        clientName: "claude-desktop",
        projectId: "acme-billing",
        scopes: ["read", "edit", "connect"],
      },
    });
    expect(mcpTokenRes.status).toBe(201);
    const mcpData = (await mcpTokenRes.json()) as { token: string };
    mcpAgentToken = mcpData.token;
  });

  test("GET /api/orgs/:orgId/cloudflare-tokens/template-url returns pre-filled Cloudflare scoped token creation link and permission list", async () => {
    const res = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/template-url`, {
      method: "GET",
      token: ownerSessionToken,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      templateUrl: string;
      explanation: string;
      permissions: Array<{ id: string; label: string }>;
    };
    expect(body.templateUrl).toContain("https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=");
    expect(body.templateUrl).toContain("name=Tangebricks+Studio+Deploy");
    expect(body.explanation).toBe("Your backend runs in your own Cloudflare account. We never host it.");
    expect(body.permissions.map((p) => p.label)).toEqual(["Account Settings: Read", "Workers Scripts: Edit", "D1: Edit", "Queues: Edit"]);
  });

  test("rejects MCP agent bearer token on verify-and-save with HTTP 403 HUMAN_CONSENT_REQUIRED (AD-S12)", async () => {
    const res = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      method: "POST",
      token: mcpAgentToken,
      body: {
        token: "cf_valid_least_privilege_token_9988",
        projectId: "acme-billing",
      },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      error: { code: string; studioUrl?: string };
    };
    expect(body.error.code).toBe("HUMAN_CONSENT_REQUIRED");
    expect(body.error.studioUrl).toContain("connect-cloudflare");

    const countRow = await studioDb.prepare("SELECT COUNT(*) as cnt FROM deploy_tokens WHERE org_id = ?").bind(orgId).first<{ cnt: number }>();
    expect(Number(countRow?.cnt ?? 0)).toBe(0);
  });

  test("rejects token missing Workers Scripts: Edit or D1: Edit with HTTP 422, exact missing permission name, remediation URL, and 0 rows stored in deploy_tokens", async () => {
    const missingWorkersRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      method: "POST",
      token: ownerSessionToken,
      body: {
        token: "cf_missing_workers_edit_token_1234",
        projectId: "acme-billing",
      },
    });
    expect(missingWorkersRes.status).toBe(422);
    const missingWorkersBody = (await missingWorkersRes.json()) as {
      ok: boolean;
      missingPermissionLabels: string[];
      permissions: Array<{
        id: string;
        label: string;
        granted: boolean;
        remediationUrl: string;
        plainError?: string;
      }>;
      error: {
        code: string;
        remediationUrl: string;
      };
    };
    expect(missingWorkersBody.ok).toBe(false);
    expect(missingWorkersBody.error.code).toBe("MISSING_REQUIRED_PERMISSIONS");
    expect(missingWorkersBody.missingPermissionLabels).toContain("Workers Scripts: Edit");
    const workersRow = missingWorkersBody.permissions.find((p) => p.label === "Workers Scripts: Edit");
    expect(workersRow?.granted).toBe(false);
    expect(workersRow?.plainError).toContain("Workers Scripts: Edit missing ✕");
    expect(workersRow?.remediationUrl).toContain("https://dash.cloudflare.com/profile/api-tokens");

    const missingD1Res = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      method: "POST",
      token: ownerSessionToken,
      body: {
        token: "cf_missing_d1_edit_token_1234",
        projectId: "acme-billing",
      },
    });
    expect(missingD1Res.status).toBe(422);
    const missingD1Body = (await missingD1Res.json()) as {
      missingPermissionLabels: string[];
    };
    expect(missingD1Body.missingPermissionLabels).toContain("D1: Edit");

    // Revoked / invalid token -> returns clear "Token is invalid or expired — Reconnect" diagnostic
    const revokedRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      method: "POST",
      token: ownerSessionToken,
      body: {
        token: "cf_revoked_token_1234",
        projectId: "acme-billing",
      },
    });
    expect(revokedRes.status).toBe(422);
    const revokedBody = (await revokedRes.json()) as {
      summaryMessage: string;
      error: { code: string; message: string };
    };
    expect(revokedBody.summaryMessage).toContain("Token is invalid or expired — Reconnect");

    // Nothing stored in deploy_tokens
    const countRow = await studioDb.prepare("SELECT COUNT(*) as cnt FROM deploy_tokens WHERE org_id = ?").bind(orgId).first<{ cnt: number }>();
    expect(Number(countRow?.cnt ?? 0)).toBe(0);

    // Funnel telemetry recorded verification_failed with missing permission IDs
    const funnelRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/funnel-events?step=verification_failed`, {
      method: "GET",
      token: ownerSessionToken,
    });
    expect(funnelRes.status).toBe(200);
    const funnelBody = (await funnelRes.json()) as {
      events: Array<{
        step: string;
        metadata: { missingPermissionIds?: string[] };
      }>;
    };
    expect(funnelBody.events.length).toBeGreaterThanOrEqual(3);
    expect(funnelBody.events[0]?.metadata.missingPermissionIds).toContain("workers_scripts_edit");
    expect(funnelBody.events[1]?.metadata.missingPermissionIds).toContain("d1_edit");
  });

  test("valid least-privilege token -> all permissions green -> token sealed -> preview & production environments created -> recheck & funnel events recorded", async () => {
    // Record wizard_opened and template_link_clicked funnel events
    await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/funnel-event`, {
      token: ownerSessionToken,
      body: { step: "wizard_opened", projectId: "acme-billing" },
    });
    await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/funnel-event`, {
      token: ownerSessionToken,
      body: { step: "template_link_clicked", projectId: "acme-billing" },
    });

    const validToken = "cf_valid_least_privilege_token_5544";
    const verifySaveRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      token: ownerSessionToken,
      body: {
        token: validToken,
        accountId: "abcdef0123456789abcdef0123456789",
        accountName: "Acme BYOC Production",
        projectId: "acme-billing",
      },
    });
    expect(verifySaveRes.status).toBe(201);
    const savedBody = (await verifySaveRes.json()) as {
      ok: boolean;
      tokenRef: string;
      accountId: string;
      accountName: string;
      token: {
        tokenRef: string;
        tokenLast4: string;
        status: string;
      };
      verification: {
        ok: boolean;
        permissions: Array<{ id: string; granted: boolean }>;
      };
      environments: Array<{
        projectId: string;
        envName: string;
        target: {
          type: string;
          accountId: string;
          tokenRef: string;
          envName: string;
        };
      }>;
    };

    expect(savedBody.ok).toBe(true);
    expect(savedBody.tokenRef).toMatch(/^tok_/);
    expect(savedBody.token.tokenLast4).toBe("5544");
    expect(savedBody.verification.ok).toBe(true);
    expect(savedBody.verification.permissions.every((p) => p.granted)).toBe(true);
    expect(JSON.stringify(savedBody)).not.toContain(validToken);

    const billingEnvs = savedBody.environments.filter((e) => e.projectId === "acme-billing");
    expect(billingEnvs.map((e) => e.envName).sort()).toEqual(["preview", "production"]);
    expect(billingEnvs[0]?.target).toEqual({
      type: "byoc",
      accountId: "abcdef0123456789abcdef0123456789",
      tokenRef: savedBody.tokenRef,
      envName: billingEnvs[0]?.envName,
    });

    // Re-check endpoint updates lastVerifiedAt or marks expired when simulated
    const recheckOkRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${savedBody.tokenRef}/recheck`, {
      method: "POST",
      token: ownerSessionToken,
      body: {},
    });
    expect(recheckOkRes.status).toBe(200);
    const recheckOkBody = (await recheckOkRes.json()) as {
      ok: boolean;
      token: { status: string; lastVerifiedAt: string };
    };
    expect(recheckOkBody.ok).toBe(true);
    expect(recheckOkBody.token.status).toBe("active");
    const passedAt = recheckOkBody.token.lastVerifiedAt;

    // Story 11.3: a check that fails on permissions keeps the token active but never moves lastVerifiedAt, and the
    // token list returns the failed check (so a reopened deploy plan still shows it).
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The stored token now lacks a permission in Cloudflare: the fake reads that from its spelling, so the row gets the
    // sealed copy of one spelled that way.
    const lacking = await sealDeployToken(
      studioDb,
      { orgId, accountId: "abcdef0123456789abcdef0123456789", plaintextToken: "cf_missing_d1_edit_token_1234", createdBy: "test" },
      TEST_ENV,
    );
    await studioDb
      .prepare(
        "UPDATE deploy_tokens SET (ciphertext, iv, wrapped_dek, dek_iv) = (SELECT ciphertext, iv, wrapped_dek, dek_iv FROM deploy_tokens WHERE token_ref = ?) WHERE token_ref = ?",
      )
      .bind(lacking.tokenRef, savedBody.tokenRef)
      .run();
    const recheckMissingRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${savedBody.tokenRef}/recheck`, {
      method: "POST",
      token: ownerSessionToken,
      body: {},
    });
    expect(recheckMissingRes.status).toBe(200);
    const recheckMissingBody = (await recheckMissingRes.json()) as {
      ok: boolean;
      token: { status: string; lastVerifiedAt: string; lastCheck: { ok: boolean; at: string; missingPermissions: string[] } | null };
    };
    expect(recheckMissingBody.ok).toBe(false);
    expect(recheckMissingBody.token.status).toBe("active");
    expect(recheckMissingBody.token.lastVerifiedAt).toBe(passedAt);
    expect(recheckMissingBody.token.lastCheck?.ok).toBe(false);
    expect(recheckMissingBody.token.lastCheck?.missingPermissions.length).toBeGreaterThan(0);
    expect(recheckMissingBody.token.lastCheck?.at).not.toBe(passedAt);
    const listedRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens`, { method: "GET", token: ownerSessionToken });
    const listed = (await listedRes.json()) as { tokens: Array<{ tokenRef: string; lastVerifiedAt: string; lastCheck: { ok: boolean } | null }> };
    const listedToken = listed.tokens.find((t) => t.tokenRef === savedBody.tokenRef);
    expect(listedToken?.lastVerifiedAt).toBe(passedAt);
    expect(listedToken?.lastCheck?.ok).toBe(false);

    const recheckExpiredRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${savedBody.tokenRef}/recheck`, {
      method: "POST",
      token: ownerSessionToken,
      body: { simulatedStatus: "expired" },
    });
    expect(recheckExpiredRes.status).toBe(200);
    const recheckExpiredBody = (await recheckExpiredRes.json()) as {
      ok: boolean;
      token: { status: string };
      verification: { summaryMessage: string };
    };
    expect(recheckExpiredBody.ok).toBe(false);
    expect(recheckExpiredBody.token.status).toBe("expired");
    expect(recheckExpiredBody.verification.summaryMessage).toContain("Token is invalid or expired — Reconnect");

    // Disconnect token and verify full funnel sequence
    await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${savedBody.tokenRef}`, {
      method: "DELETE",
      token: ownerSessionToken,
    });

    const allFunnelRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/funnel-events`, {
      method: "GET",
      token: ownerSessionToken,
    });
    const allFunnelBody = (await allFunnelRes.json()) as {
      events: Array<{ step: string }>;
    };
    expect(allFunnelBody.events.map((e) => e.step)).toEqual([
      "wizard_opened",
      "template_link_clicked",
      "token_submitted",
      "verification_succeeded",
      "token_disconnected",
    ]);

    // Viewer cannot call verify-and-save
    const viewerRes = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      token: viewerSessionToken,
      body: { token: validToken, projectId: "acme-billing" },
    });
    expect(viewerRes.status).toBe(403);
  });

  test("story 11.11: keepPending saves a token that only lacks a permission, unlisted and deploying nothing; its Re-check uses the stored token and connects it when it passes", async () => {
    const PENDING_TOKEN = "cf_missing_d1_fixed_on_recheck_token_1111";
    const res = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      token: ownerSessionToken,
      body: { token: PENDING_TOKEN, projectId: "acme-billing", keepPending: true },
    });
    expect(res.status).toBe(422);
    const refused = (await res.json()) as { ok: boolean; pendingTokenRef?: string; error: { code: string; missingPermissionLabels: string[] } };
    expect(refused.ok).toBe(false);
    expect(refused.error.code).toBe("MISSING_REQUIRED_PERMISSIONS");
    expect(refused.error.missingPermissionLabels).toEqual(["D1: Edit"]);
    const pendingRef = refused.pendingTokenRef!;
    expect(pendingRef).toMatch(/.+/);
    expect(JSON.stringify(refused)).not.toContain(PENDING_TOKEN);

    // sealed, never listed, bound to nothing
    const row = await studioDb
      .prepare("SELECT status, pending_at, ciphertext, last_verified_at FROM deploy_tokens WHERE token_ref = ?")
      .bind(pendingRef)
      .first<{
        status: string;
        pending_at: string | null;
        ciphertext: string | null;
        last_verified_at: string | null;
      }>();
    expect(row).toMatchObject({ status: "active", last_verified_at: null });
    expect(row!.pending_at).toMatch(/.+/);
    expect(row!.ciphertext).not.toContain(PENDING_TOKEN);
    const listed = (await (await callStudio(`/api/orgs/${orgId}/cloudflare-tokens`, { token: ownerSessionToken })).json()) as {
      tokens: Array<{ tokenRef: string }>;
    };
    expect(listed.tokens.map((t) => t.tokenRef)).not.toContain(pendingRef);
    const bound = await studioDb.prepare("SELECT COUNT(*) AS n FROM project_environments WHERE token_ref = ?").bind(pendingRef).first<{ n: number }>();
    expect(Number(bound!.n)).toBe(0);

    // a viewer can't re-check it
    const viewerRecheck = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${pendingRef}/recheck`, { token: viewerSessionToken, body: {} });
    expect(viewerRecheck.status).toBe(403);

    // the Re-check sends no token: the stored one is checked (the fake reads "fixed_on_recheck" as fixed in Cloudflare)
    const recheck = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${pendingRef}/recheck`, {
      token: ownerSessionToken,
      body: { projectId: "acme-billing" },
    });
    expect(recheck.status).toBe(200);
    const passed = (await recheck.json()) as {
      ok: boolean;
      token: { tokenRef: string; pending?: boolean; lastVerifiedAt: string | null; lastCheck: { ok: boolean } };
      environments: Array<{ envName: string; tokenRef?: string; target?: { tokenRef?: string } }>;
    };
    expect(passed.ok).toBe(true);
    expect(passed.token.pending).toBeUndefined();
    expect(passed.token.lastVerifiedAt).toMatch(/.+/);
    expect(passed.token.lastCheck.ok).toBe(true);
    expect(JSON.stringify(passed)).not.toContain(PENDING_TOKEN);
    const nowBound = await studioDb
      .prepare("SELECT COUNT(*) AS n FROM project_environments WHERE token_ref = ? AND project_id = 'acme-billing'")
      .bind(pendingRef)
      .first<{ n: number }>();
    expect(Number(nowBound!.n)).toBe(2);
    const listedAfter = (await (await callStudio(`/api/orgs/${orgId}/cloudflare-tokens`, { token: ownerSessionToken })).json()) as {
      tokens: Array<{ tokenRef: string }>;
    };
    expect(listedAfter.tokens.map((t) => t.tokenRef)).toContain(pendingRef);

    // the sheet's clean-up (?pending=only) keeps a token its Re-check connected
    const cleanup = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${pendingRef}?pending=only`, { token: ownerSessionToken, method: "DELETE" });
    expect(cleanup.status).toBe(200);
    expect(((await cleanup.json()) as { kept?: boolean }).kept).toBe(true);
    const kept = await studioDb.prepare("SELECT status FROM deploy_tokens WHERE token_ref = ?").bind(pendingRef).first<{ status: string }>();
    expect(kept!.status).toBe("active");
    const envs = await studioDb
      .prepare("SELECT status FROM project_environments WHERE token_ref = ? AND project_id = 'acme-billing'")
      .bind(pendingRef)
      .all<{ status: string }>();
    expect(envs.results.map((r) => r.status)).not.toContain("token_revoked");
  });

  test("story 11.11: a pending token whose Re-check still fails stays pending; a new pending save deletes the person's older one; without keepPending nothing is stored", async () => {
    const first = (await (
      await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
        token: ownerSessionToken,
        body: { token: "cf_missing_queues_edit_token_2222", keepPending: true },
      })
    ).json()) as { pendingTokenRef: string };
    const still = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${first.pendingTokenRef}/recheck`, { token: ownerSessionToken, body: {} });
    expect(still.status).toBe(200);
    const failed = (await still.json()) as { ok: boolean; token: { pending?: boolean; lastCheck: { ok: boolean; missingPermissions: string[] } } };
    expect(failed.ok).toBe(false);
    expect(failed.token.pending).toBe(true);
    expect(failed.token.lastCheck).toMatchObject({ ok: false, missingPermissions: ["Queues: Edit"] });

    // a pending token is deleted by the sheet's clean-up; here a new pending save replaces it first

    const second = (await (
      await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
        token: ownerSessionToken,
        body: { token: "cf_missing_workers_edit_token_3333", keepPending: true },
      })
    ).json()) as { pendingTokenRef: string };
    const statuses = await studioDb
      .prepare("SELECT token_ref, status, ciphertext FROM deploy_tokens WHERE org_id = ? ORDER BY created_at ASC")
      .bind(orgId)
      .all<{ token_ref: string; status: string; ciphertext: string | null }>();
    expect(statuses.results.map((r) => [r.token_ref, r.status, r.ciphertext === null])).toEqual([
      [first.pendingTokenRef, "revoked", true],
      [second.pendingTokenRef, "active", false],
    ]);

    // the legacy answer (no keepPending): nothing stored
    const plain = (await (
      await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
        token: ownerSessionToken,
        body: { token: "cf_missing_d1_edit_token_4444" },
      })
    ).json()) as { pendingTokenRef?: string };
    expect(plain.pendingTokenRef).toBeUndefined();
    const count = await studioDb.prepare("SELECT COUNT(*) AS n FROM deploy_tokens WHERE org_id = ?").bind(orgId).first<{ n: number }>();
    expect(Number(count!.n)).toBe(2);
  });

  async function savePending(token: string, sessionToken = ownerSessionToken): Promise<string> {
    const res = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      token: sessionToken,
      body: { token, projectId: "acme-billing", keepPending: true },
    });
    expect(res.status).toBe(422);
    return ((await res.json()) as { pendingTokenRef: string }).pendingTokenRef;
  }

  async function tokenRow(ref: string) {
    return studioDb
      .prepare("SELECT status, ciphertext, pending_at FROM deploy_tokens WHERE token_ref = ?")
      .bind(ref)
      .first<{ status: string; ciphertext: string | null; pending_at: string | null }>();
  }

  async function boundCount(ref: string): Promise<number> {
    const r = await studioDb.prepare("SELECT COUNT(*) AS n FROM project_environments WHERE token_ref = ?").bind(ref).first<{ n: number }>();
    return Number(r!.n);
  }

  test("story 11.11: a Re-check after the sheet's clean-up deleted the token refuses, binds nothing and never revives it", async () => {
    const ref = await savePending("cf_missing_d1_fixed_on_recheck_token_5555");
    const cleanup = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${ref}?pending=only`, { token: ownerSessionToken, method: "DELETE" });
    expect(cleanup.status).toBe(200);
    expect(((await cleanup.json()) as { kept?: boolean; status?: string }).status).toBe("revoked");

    const recheck = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${ref}/recheck`, { token: ownerSessionToken, body: { projectId: "acme-billing" } });
    expect(recheck.status).toBe(409);
    expect(((await recheck.json()) as { error: { code: string } }).error.code).toBe("PENDING_TOKEN_DISCARDED");
    expect(await tokenRow(ref)).toMatchObject({ status: "revoked", ciphertext: null });
    expect(await boundCount(ref)).toBe(0);

    // the race itself: a check that passed after the row was revoked can neither connect nor revive it
    expect(
      await connectPendingDeployToken(studioDb, { orgId, projectIds: ["acme-billing"], accountId: "a".repeat(32), accountName: "A", tokenRef: ref }),
    ).toBeNull();
    expect(await boundCount(ref)).toBe(0);
    await markDeployTokenVerificationStatus(studioDb, ref, "active", undefined, { ok: true, status: "active", isGlobalApiKey: false, missingPermissions: [] });
    expect(await tokenRow(ref)).toMatchObject({ status: "revoked", ciphertext: null });
  });

  test("story 11.11: a pending token past its hour is swept (revoked) and its Re-check refused", async () => {
    const ref = await savePending("cf_missing_d1_fixed_on_recheck_token_6666");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await studioDb.prepare("UPDATE deploy_tokens SET pending_at = ? WHERE token_ref = ?").bind(twoHoursAgo, ref).run();
    const recheck = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${ref}/recheck`, { token: ownerSessionToken, body: { projectId: "acme-billing" } });
    expect(recheck.status).toBe(409);
    expect(((await recheck.json()) as { error: { code: string } }).error.code).toBe("PENDING_TOKEN_EXPIRED");
    expect(await tokenRow(ref)).toMatchObject({ status: "revoked", ciphertext: null });
    expect(await boundCount(ref)).toBe(0);

    // the token list sweeps too
    const other = await savePending("cf_missing_queues_edit_token_6667");
    await studioDb.prepare("UPDATE deploy_tokens SET pending_at = ? WHERE token_ref = ?").bind(twoHoursAgo, other).run();
    expect((await callStudio(`/api/orgs/${orgId}/cloudflare-tokens`, { token: ownerSessionToken })).status).toBe(200);
    expect(await tokenRow(other)).toMatchObject({ status: "revoked", ciphertext: null });
  });

  test("story 11.21: a pending token found invalid or expired loses its sealed copy, at the check and in the sweep", async () => {
    // at the check: a Re-check that ends non-active wipes the blob (an active one with missing permissions keeps it)
    const ref = await savePending("cf_missing_d1_edit_token_9191");
    await markDeployTokenVerificationStatus(studioDb, ref, "active", undefined, {
      ok: false,
      status: "active",
      isGlobalApiKey: false,
      missingPermissions: ["D1:Edit"],
    });
    expect(await tokenRow(ref)).toMatchObject({ status: "active", ciphertext: expect.any(String) });
    await markDeployTokenVerificationStatus(studioDb, ref, "expired", undefined, {
      ok: false,
      status: "expired",
      isGlobalApiKey: false,
      missingPermissions: [],
    });
    expect(await tokenRow(ref)).toMatchObject({ status: "expired", ciphertext: null });
    expect((await tokenRow(ref))!.pending_at).toMatch(/.+/);

    // in the sweep: a dead pending row left from before (any age, any non-active status) loses it on the next token call
    const old = await savePending("cf_missing_queues_edit_token_9292");
    await studioDb.prepare("UPDATE deploy_tokens SET status = 'revoked' WHERE token_ref = ?").bind(old).run();
    expect(await tokenRow(old)).toMatchObject({ status: "revoked", ciphertext: expect.any(String) });
    // a connected token of the org is never touched
    const kept = await savePending("cf_missing_d1_edit_token_9393");
    await studioDb.prepare("UPDATE deploy_tokens SET pending_at = NULL, status = 'expired' WHERE token_ref = ?").bind(kept).run();
    expect((await callStudio(`/api/orgs/${orgId}/cloudflare-tokens`, { token: ownerSessionToken })).status).toBe(200);
    expect(await tokenRow(old)).toMatchObject({ status: "revoked", ciphertext: null });
    expect(await tokenRow(kept)).toMatchObject({ status: "expired", ciphertext: expect.any(String) });
  });

  test("story 11.11: a pending token's Re-check checks the stored token only: a body token or test status gets 400", async () => {
    const ref = await savePending("cf_missing_d1_edit_token_7777");
    for (const body of [{ token: "cf_valid_token_swapped_in_7777" }, { simulatedStatus: "active" }]) {
      const res = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${ref}/recheck`, { token: ownerSessionToken, body });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("PENDING_RECHECK_TAKES_NO_TOKEN");
    }
    expect(await tokenRow(ref)).toMatchObject({ status: "active" });
    expect((await tokenRow(ref))!.pending_at).toMatch(/.+/);
    expect(await boundCount(ref)).toBe(0);
  });

  test("story 11.11: another editor of the org can neither re-check nor delete my pending token", async () => {
    const ref = await savePending("cf_missing_d1_fixed_on_recheck_token_8888");
    const editorSignup = (await (
      await callStudio("/api/auth/signup", { body: { email: "editor-s52@example.com", password: "EditorPassword123!", displayName: "Editor S52" } })
    ).json()) as { token: string; user: { id: string } };
    await joinOrgDirectly(studioDb, orgId, editorSignup.user.id, "editor");

    const recheck = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${ref}/recheck`, { token: editorSignup.token, body: {} });
    expect(recheck.status).toBe(404);
    for (const suffix of ["?pending=only", ""]) {
      const del = await callStudio(`/api/orgs/${orgId}/cloudflare-tokens/${ref}${suffix}`, { token: editorSignup.token, method: "DELETE" });
      expect(del.status).toBe(404);
    }
    expect(await tokenRow(ref)).toMatchObject({ status: "active" });
    expect((await tokenRow(ref))!.pending_at).toMatch(/.+/);
    expect(await boundCount(ref)).toBe(0);
  });
});
