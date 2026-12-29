// Issue #218: connecting an organization's Cloudflare token, moved from index.ts: verify and save, and Re-check. Nothing is
// connected before Cloudflare answered for the token. The stored tokens' other routes: cloudflare-tokens.ts.
import { Hono } from "hono";
import { z } from "zod";
import type { D1Like } from "@tangebricks/sdk";
import { authorizeOrgTokenCustody } from "../org-token-custody.ts";
import { verifyDeployTokenForRoute } from "../deploy-token-verification.ts";
import { recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { studioDeployClientMode } from "../deploy-client.ts";
import type { StudioDeployOptions } from "../deploy-client.ts";
import { simulationHookRefusal } from "../security/simulation-hooks.ts";
import {
  clearDeployTokenPending,
  decryptToken,
  getDeployTokenMetadata,
  isExpiredPendingDeployToken,
  listPendingDeployTokenRefs,
  markDeployTokenVerificationStatus,
  recordOnboardingFunnelEvent,
  revokeDeployToken,
  sealDeployToken,
  sweepExpiredPendingDeployTokens,
  upsertProjectDeployEnvironments,
} from "../security/token-vault.ts";
import type { DeployTokenStatus } from "../security/token-vault.ts";
import { inactiveTokenReport } from "../../../../packages/deploy/src/target.ts";

export interface CloudflareTokenConnectRoutesOptions {
  /** How the real Cloudflare client reaches Cloudflare (StudioApiAppOptions.deploy). */
  readonly deploy?: StudioDeployOptions;
}

const VerifyAndSaveBodySchema = z.object({
  token: z.string().min(1).max(512).optional(),
  apiToken: z.string().min(1).max(512).optional(),
  accountId: z.string().max(128).optional(),
  accountName: z.string().max(120).optional(),
  projectId: z.string().max(128).optional(),
  project: z.string().max(128).optional(),
  replaceTokenRef: z.string().max(128).optional(),
  /**
   * Story 11.11: the connect sheet's choice. A working token that only lacks a permission is saved pending (sealed, it
   * deploys nothing and no list shows it) and its ref returned, so Re-check asks Cloudflare again with the stored token
   * after the person fixes the token in Cloudflare: the browser never sends or holds the token again.
   */
  keepPending: z.boolean().optional(),
});

/**
 * Story 11.11: what connecting a verified token does, for a first save and for a pending token whose Re-check passed:
 * the replaced token is revoked, the org's projects deploy with this one, and the funnel and the audit log record it.
 */
async function completeTokenConnection(
  db: D1Like,
  input: {
    orgId: string;
    actor: { type: Parameters<typeof recordStudioAuditLog>[1]["actorType"]; id: string };
    metadata: { tokenRef: string; accountId: string; accountName: string; tokenLast4: string };
    requestedProject: string | null;
    replaceTokenRef: string | undefined;
  },
) {
  const { orgId, metadata, requestedProject } = input;
  if (input.replaceTokenRef && input.replaceTokenRef !== metadata.tokenRef) {
    await revokeDeployToken(db, input.replaceTokenRef, {
      orgId,
      actor: input.actor.id,
      deployId: "replace",
    }).catch(() => {});
  }

  const orgProjectRows = await db.prepare("SELECT project_id FROM projects WHERE org_id = ? ORDER BY project_id ASC").bind(orgId).all<{ project_id: string }>();

  const projectSet = new Set<string>();
  if (requestedProject) {
    projectSet.add(requestedProject);
  }
  for (const r of orgProjectRows.results ?? []) {
    projectSet.add(r.project_id);
  }
  if (projectSet.size === 0) {
    projectSet.add("default-project");
  }

  const environments = await upsertProjectDeployEnvironments(db, {
    orgId,
    projectIds: [...projectSet],
    accountId: metadata.accountId,
    accountName: metadata.accountName,
    tokenRef: metadata.tokenRef,
  });

  await recordOnboardingFunnelEvent(db, {
    orgId,
    projectId: requestedProject,
    actorId: input.actor.id,
    step: "verification_succeeded",
    metadata: {
      tokenRef: metadata.tokenRef,
      accountId: metadata.accountId,
      accountName: metadata.accountName,
      environments: ["preview", "production"],
    },
  });

  await recordStudioAuditLog(db, {
    orgId,
    projectId: requestedProject,
    actorType: input.actor.type,
    actorId: input.actor.id,
    action: "cloudflare_token.verify_and_save",
    status: "succeeded",
    details: {
      tokenRef: metadata.tokenRef,
      accountId: metadata.accountId,
      accountName: metadata.accountName,
      tokenLast4: metadata.tokenLast4,
    },
  });
  return environments;
}

export function createCloudflareTokenConnectRoutes(appOptions: CloudflareTokenConnectRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/orgs/:orgId/cloudflare-tokens/verify-and-save", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    // Architecture AD-S12: Reject MCP agent bearer tokens — interactive human consent required
    if (resolved.caller.kind === "mcp_token") {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "cloudflare_token.verify_and_save",
        status: "forbidden",
        details: { code: "HUMAN_CONSENT_REQUIRED" },
      });
      return c.json(
        {
          error: {
            code: "HUMAN_CONSENT_REQUIRED",
            message: "Connecting a Cloudflare deploy target requires interactive human consent in Tangebricks Studio.",
            studioUrl: "/?nav=connections&wizard=connect-cloudflare",
          },
        },
        403,
      );
    }

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "connect");
    if (!authz.ok) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "cloudflare_token.verify_and_save",
        status: "forbidden",
        details: { code: authz.error.code },
      });
      return c.json({ error: authz.error }, authz.status);
    }

    const parsed = VerifyAndSaveBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "INVALID_VERIFY_BODY",
            issues: parsed.error.issues,
          },
        },
        400,
      );
    }

    const plaintextToken = (parsed.data.token ?? parsed.data.apiToken ?? "").trim();
    const requestedProject = parsed.data.projectId?.trim() || parsed.data.project?.trim() || null;

    await recordOnboardingFunnelEvent(db, {
      orgId,
      projectId: requestedProject,
      actorId: resolved.caller.author.id,
      step: "token_submitted",
      metadata: {
        hasRequestedAccountId: Boolean(parsed.data.accountId?.trim()),
      },
    });

    const verified = await verifyDeployTokenForRoute(c.env, plaintextToken, parsed.data.accountId, appOptions.deploy);
    if (!verified.ok) return verified.response;
    const verification = verified.report;

    if (!verification.ok || !verification.accountId) {
      await recordOnboardingFunnelEvent(db, {
        orgId,
        projectId: requestedProject,
        actorId: resolved.caller.author.id,
        step: "verification_failed",
        metadata: {
          status: verification.status,
          isGlobalApiKey: verification.isGlobalApiKey,
          missingPermissionIds: verification.missingPermissionIds,
          missingPermissionLabels: verification.missingPermissionLabels,
        },
      });

      const errorCode = verification.isGlobalApiKey
        ? "GLOBAL_API_KEY_REJECTED"
        : verification.status !== "active"
          ? "INVALID_OR_EXPIRED_TOKEN"
          : "MISSING_REQUIRED_PERMISSIONS";

      // Story 11.11: a working token that only lacks a permission is kept pending for the sheet's Re-check. An earlier
      // pending token of this person (a sheet never finished) is deleted first.
      let pendingTokenRef: string | undefined;
      if (parsed.data.keepPending === true && errorCode === "MISSING_REQUIRED_PERMISSIONS" && verification.accountId) {
        await sweepExpiredPendingDeployTokens(db, orgId);
        for (const stale of await listPendingDeployTokenRefs(db, orgId, resolved.caller.author.id)) {
          await revokeDeployToken(db, stale, { orgId, actor: resolved.caller.author.id, deployId: "pending_replaced" }).catch(() => {});
        }
        const pending = await sealDeployToken(
          db,
          {
            orgId,
            accountId: verification.accountId,
            accountName: parsed.data.accountName?.trim() || verification.accountName || "Cloudflare Account",
            plaintextToken,
            scopes: verification.permissions.filter((p) => p.granted).map((p) => p.label),
            createdBy: resolved.caller.author.id,
            pending: true,
          },
          c.env,
        );
        await markDeployTokenVerificationStatus(db, pending.tokenRef, "active", undefined, {
          ok: false,
          status: verification.status,
          isGlobalApiKey: verification.isGlobalApiKey,
          missingPermissions: [...verification.missingPermissionLabels],
        });
        pendingTokenRef = pending.tokenRef;
      }

      return c.json(
        {
          ...verification,
          ok: false,
          verification,
          ...(pendingTokenRef ? { pendingTokenRef } : {}),
          error: {
            code: errorCode,
            message: verification.summaryMessage,
            missingPermissionIds: verification.missingPermissionIds,
            missingPermissionLabels: verification.missingPermissionLabels,
            remediationUrl: verification.remediationUrl,
            permissions: verification.permissions,
          },
        },
        422,
      );
    }

    const resolvedAccountName = parsed.data.accountName?.trim() || verification.accountName || "Cloudflare Account";

    const metadata = await sealDeployToken(
      db,
      {
        orgId,
        accountId: verification.accountId,
        accountName: resolvedAccountName,
        plaintextToken,
        scopes: verification.permissions.filter((p) => p.granted).map((p) => p.label),
        createdBy: resolved.caller.author.id,
      },
      c.env,
    );

    // Story 11.11: this check is the token's last check, as a Re-check's would be (the account card shows it).
    await markDeployTokenVerificationStatus(db, metadata.tokenRef, "active", metadata.lastVerifiedAt ?? undefined, {
      ok: true,
      status: verification.status,
      isGlobalApiKey: verification.isGlobalApiKey,
      missingPermissions: [],
    });
    const environments = await completeTokenConnection(db, {
      orgId,
      actor: resolved.caller.author,
      metadata,
      requestedProject,
      replaceTokenRef: parsed.data.replaceTokenRef,
    });

    return c.json(
      {
        ok: true,
        token: metadata,
        tokenRef: metadata.tokenRef,
        accountId: metadata.accountId,
        accountName: metadata.accountName,
        verification,
        environments,
      },
      201,
    );
  });

  router.post("/api/orgs/:orgId/cloudflare-tokens/:tokenRef/recheck", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const tokenRef = c.req.param("tokenRef");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "connect");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    await sweepExpiredPendingDeployTokens(db, orgId);
    const existingMeta = await getDeployTokenMetadata(db, tokenRef, orgId);
    // Story 11.11: a pending token is its creator's own until its Re-check passes: another editor cannot recheck it.
    if (!existingMeta || (existingMeta.pending && existingMeta.createdBy !== resolved.caller.author.id)) {
      return c.json(
        {
          error: {
            code: "TOKEN_NOT_FOUND",
            message: `Deploy token "${tokenRef}" not found`,
          },
        },
        404,
      );
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      token?: string;
      simulatedStatus?: "active" | "expired" | "revoked" | "disabled";
      /** Story 11.11: for a pending token whose check passes: the project the sheet was opened on, and the token it replaces. */
      projectId?: string;
      replaceTokenRef?: string;
    };

    // Story 11.20: the made-up answer is the fake client's alone; a Studio on the real client refuses it.
    const hookRefused = simulationHookRefusal(c.env, body);
    if (hookRefused) return c.json(hookRefused, 400);

    if (existingMeta.pending) {
      // Story 11.11: only the stored token is checked: a pending token's Re-check takes no token and no test status.
      if (body.token !== undefined || body.simulatedStatus !== undefined) {
        return c.json(
          { error: { code: "PENDING_RECHECK_TAKES_NO_TOKEN", message: "A pending token's Re-check checks the stored token only: send no token" } },
          400,
        );
      }
      // Swept above when it was past its TTL (revoked); refused here too in case the clock lands on the boundary.
      if (isExpiredPendingDeployToken(existingMeta)) {
        return c.json(
          { error: { code: "PENDING_TOKEN_EXPIRED", message: "This token waited too long for its Re-check and was removed. Paste it again." } },
          409,
        );
      }
      if (existingMeta.status !== "active") {
        return c.json({ error: { code: "PENDING_TOKEN_DISCARDED", message: "This token was removed before its Re-check. Paste it again." } }, 409);
      }
    }

    if (existingMeta.status === "revoked" && !body.token) {
      // Revoked in Studio: nothing to ask Cloudflare. The report is made locally.
      const revokedReport = inactiveTokenReport("disabled");
      return c.json(
        {
          ok: false,
          token: existingMeta,
          verification: revokedReport,
        },
        200,
      );
    }

    // simulatedStatus reaches here only with the fake client (refused above otherwise); the real one checks the stored token.
    const simulatedStatus = body.simulatedStatus;
    let tokenToVerify: string;
    if (simulatedStatus === "expired") {
      tokenToVerify = "cf_expired_token";
    } else if (simulatedStatus === "revoked" || simulatedStatus === "disabled") {
      tokenToVerify = "cf_revoked_token";
    } else if (body.token && body.token.trim().length > 0) {
      tokenToVerify = body.token.trim();
    } else {
      tokenToVerify = await decryptToken(
        db,
        tokenRef,
        {
          actor: resolved.caller.author.id,
          deployId: "recheck",
          action: "recheck",
        },
        c.env,
        { allowPending: true },
      );
      // Story 11.11, TEST-ONLY: the fake classifies a token by its spelling, so a token spelled "..._fixed_on_recheck" stands
      // for one whose permissions the person fixed in Cloudflare after the first check: its Re-check finds them granted.
      if (studioDeployClientMode(c.env) === "fake" && /fixed_on_recheck/i.test(tokenToVerify)) {
        tokenToVerify = tokenToVerify.replace(/(missing|no)_(workers|d1|queues|account)/gi, "granted_$2");
      }
    }

    const recheckVerified = await verifyDeployTokenForRoute(c.env, tokenToVerify, existingMeta.accountId, appOptions.deploy);
    if (!recheckVerified.ok) return recheckVerified.response;
    const verification = recheckVerified.report;

    let nextStatus: DeployTokenStatus = "active";
    if (!verification.ok) {
      if (verification.status === "expired") {
        nextStatus = "expired";
      } else if (verification.status === "disabled" || verification.status === "invalid") {
        nextStatus = "revoked";
      }
    }

    // Story 11.3: the check's result is kept, passed or not, and a failed check never moves lastVerifiedAt.
    const updatedMeta = await markDeployTokenVerificationStatus(db, tokenRef, nextStatus, undefined, {
      ok: verification.ok,
      status: verification.status,
      isGlobalApiKey: verification.isGlobalApiKey,
      missingPermissions: [...verification.missingPermissionLabels],
    });

    // Story 11.11: a pending token whose check passed is connected now, as a first save that passed would be.
    if (existingMeta.pending && verification.ok && verification.accountId === existingMeta.accountId) {
      // Atomic: only a row still pending, active and sealed is connected. A token the sheet's close (or a second tab's
      // save) revoked while this check ran is not revived, and nothing is bound.
      if (!(await clearDeployTokenPending(db, tokenRef, orgId))) {
        return c.json({ error: { code: "PENDING_TOKEN_DISCARDED", message: "This token was removed while it was being checked. Paste it again." } }, 409);
      }
      const environments = await completeTokenConnection(db, {
        orgId,
        actor: resolved.caller.author,
        metadata: existingMeta,
        requestedProject: body.projectId?.trim() || null,
        replaceTokenRef: body.replaceTokenRef?.trim() || undefined,
      });
      return c.json({ ok: true, token: (await getDeployTokenMetadata(db, tokenRef, orgId)) ?? updatedMeta ?? existingMeta, verification, environments }, 200);
    }

    return c.json(
      {
        ok: verification.ok,
        token: updatedMeta ?? existingMeta,
        verification,
      },
      200,
    );
  });

  return router;
}
