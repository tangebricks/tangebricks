// Issue #218: connecting an organization's Cloudflare token, moved from index.ts: verify and save, and Re-check. Nothing is
// connected before Cloudflare answered for the token. The stored tokens' other routes: cloudflare-tokens.ts.
import { Hono } from "hono";
import { z } from "zod";
import type { D1Like } from "@tangebricks/sdk";
import { authorizeOrgTokenCustody } from "../org-token-custody.ts";
import { verifyDeployTokenForRoute, verifySignInForRoute } from "../deploy-token-verification.ts";
import { accountAsSeen, seesPrivateDetails } from "../audit-details.ts";
import { recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { refuseConnectingProject } from "../project-org.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { studioDeployClientMode } from "../deploy-client.ts";
import type { StudioDeployOptions } from "../deploy-client.ts";
import { simulationHookRefusal } from "../security/simulation-hooks.ts";
import {
  DeployTokenVaultError,
  connectPendingDeployToken,
  decryptToken,
  getDeployTokenMetadata,
  isExpiredPendingDeployToken,
  listPendingDeployTokenRefs,
  markDeployTokenVerificationStatus,
  recordOnboardingFunnelEvent,
  revokePendingDeployToken,
  sealDeployToken,
  sweepExpiredPendingDeployTokens,
} from "../security/token-vault.ts";
import type { DeployTokenStatus } from "../security/token-vault.ts";
import { disconnectDeployToken } from "../security/cloudflare-sign-in.ts";
import { inactiveTokenReport } from "../../../../packages/deploy/src/target.ts";
import type { CloudflareTokenVerificationReport } from "../../../../packages/deploy/src/target.ts";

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

const RecheckBodySchema = z.object({
  token: z.unknown().optional(),
  simulatedStatus: z.enum(["active", "expired", "revoked", "disabled"]).optional(),
  /** Story 11.11: for a pending token whose check passes: the project the sheet was opened on, and the token it replaces. */
  projectId: z.string().max(128).optional(),
  replaceTokenRef: z.string().max(128).optional(),
});

const DISCARDED_WHILE_CHECKED = {
  error: { code: "PENDING_TOKEN_DISCARDED", message: "This token was removed while it was being checked. Paste it again." },
};

/** The parsed body; {} when the request has none, undefined when it is not JSON. */
async function optionalJsonBody(request: { text(): Promise<string> }): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Revokes the token a new one replaces, trying twice. Null when it is revoked; otherwise why not, for the answer and the
 * audit log: the old token then still works, and its owner has to disconnect it. Another member's pending token is that
 * member's own (as in the revoke route), so it reads as not found.
 */
async function revokeReplacedToken(env: StudioApiEnv, tokenRef: string, orgId: string, actorId: string): Promise<{ tokenRef: string; code: string } | null> {
  const db = env.STUDIO_DB;
  let code = "REVOKE_FAILED";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const meta = await getDeployTokenMetadata(db, tokenRef, orgId);
      if (!meta || (meta.pending && meta.createdBy !== actorId)) return { tokenRef, code: "TOKEN_NOT_FOUND" };
      // A sign-in marked as ended may still have to be ended at Cloudflare, when an earlier attempt stopped halfway.
      if (meta.status !== "revoked" || (meta.signedIn && !meta.revokedAt)) {
        const ended = await disconnectDeployToken(env, meta, { orgId, actor: actorId, deployId: "replace" });
        if (ended?.revokedAtCloudflare === false) return { tokenRef, code: "CLOUDFLARE_NOT_TOLD" };
      }
      return null;
    } catch (error) {
      code = error instanceof DeployTokenVaultError ? error.code : "REVOKE_FAILED";
      console.error("revoking the replaced Cloudflare token failed:", error instanceof Error ? error.message : error);
    }
  }
  return { tokenRef, code };
}

/**
 * Story 11.11: what connecting a verified (still pending) token does, for a first save and for a Re-check that passed:
 * the org's projects deploy with this one, the replaced token is revoked, and the funnel and the audit log record it.
 * `requestedProject` has passed refuseConnectingProject. An org with no project yet gets no environment: a project's
 * own are made from the org's token when it is first opened. `notConnected` names the projects whose environments were
 * not (both) written, and `replacedTokenNotRevoked` a replaced token that was not revoked. Null when the token was
 * revoked meanwhile: nothing was connected.
 */
export async function completeTokenConnection(
  env: StudioApiEnv,
  input: {
    orgId: string;
    actor: { type: Parameters<typeof recordStudioAuditLog>[1]["actorType"]; id: string };
    metadata: { tokenRef: string; accountId: string; accountName: string; tokenLast4: string };
    requestedProject: string | null;
    replaceTokenRef: string | undefined;
  },
) {
  const { orgId, metadata, requestedProject } = input;
  const db = env.STUDIO_DB;
  const orgProjectRows = await db.prepare("SELECT project_id FROM projects WHERE org_id = ? ORDER BY project_id ASC").bind(orgId).all<{ project_id: string }>();

  const projectSet = new Set<string>();
  if (requestedProject) {
    projectSet.add(requestedProject);
  }
  for (const r of orgProjectRows.results ?? []) {
    projectSet.add(r.project_id);
  }

  const environments = await connectPendingDeployToken(db, {
    orgId,
    projectIds: [...projectSet],
    accountId: metadata.accountId,
    accountName: metadata.accountName,
    tokenRef: metadata.tokenRef,
  });
  if (!environments) return null;
  const notConnected = [...projectSet].filter((project) => environments.filter((e) => e.projectId === project).length < 2);

  const replacedTokenNotRevoked =
    input.replaceTokenRef && input.replaceTokenRef !== metadata.tokenRef ? await revokeReplacedToken(env, input.replaceTokenRef, orgId, input.actor.id) : null;
  const problems = {
    ...(notConnected.length > 0 ? { notConnected } : {}),
    ...(replacedTokenNotRevoked ? { replacedTokenNotRevoked } : {}),
  };
  // The events are filed under the project only when it was connected.
  const connectedProject = requestedProject && !notConnected.includes(requestedProject) ? requestedProject : null;

  // The token is connected from here on, so a record that cannot be written does not turn the answer into a failure.
  const recorded = await Promise.allSettled([
    recordOnboardingFunnelEvent(db, {
      orgId,
      projectId: connectedProject,
      actorId: input.actor.id,
      step: "verification_succeeded",
      metadata: {
        tokenRef: metadata.tokenRef,
        accountId: metadata.accountId,
        accountName: metadata.accountName,
        environments: [...new Set(environments.map((e) => e.envName))],
      },
    }),
    recordStudioAuditLog(db, {
      orgId,
      projectId: connectedProject,
      actorType: input.actor.type,
      actorId: input.actor.id,
      action: "cloudflare_token.verify_and_save",
      status: "succeeded",
      details: {
        tokenRef: metadata.tokenRef,
        accountId: metadata.accountId,
        accountName: metadata.accountName,
        tokenLast4: metadata.tokenLast4,
        ...problems,
      },
    }),
  ]);
  for (const write of recorded) if (write.status === "rejected") console.error("recording a connected Cloudflare token failed:", write.reason);
  return { environments, ...problems, ...(recorded.some((write) => write.status === "rejected") ? { notRecorded: true } : {}) };
}

/** The answer when the token was revoked while Cloudflare was asked about it, with its audit row. */
async function discardedWhileChecked(
  db: D1Like,
  orgId: string,
  actor: { type: Parameters<typeof recordStudioAuditLog>[1]["actorType"]; id: string },
  tokenRef: string,
) {
  await recordStudioAuditLog(db, {
    orgId,
    actorType: actor.type,
    actorId: actor.id,
    action: "cloudflare_token.verify_and_save",
    status: "failed",
    details: { tokenRef, code: DISCARDED_WHILE_CHECKED.error.code },
  });
  return DISCARDED_WHILE_CHECKED;
}

/** A check's report for somebody who may not see the account's name: its sentence says it too, and it can list other accounts. */
function withoutAccountNames({ accounts: _accounts, ...report }: CloudflareTokenVerificationReport): CloudflareTokenVerificationReport {
  const seen = accountAsSeen(report, false);
  return {
    ...seen,
    summaryMessage: report.accountName ? report.summaryMessage.replaceAll(report.accountName, () => seen.accountName!) : report.summaryMessage,
  };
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
    if (!plaintextToken) {
      return c.json({ error: { code: "MISSING_TOKEN", message: "Provide a Cloudflare API token" } }, 400);
    }
    const requestedProject = parsed.data.projectId?.trim() || parsed.data.project?.trim() || null;
    if (requestedProject) {
      const refusal = await refuseConnectingProject(db, orgId, requestedProject);
      if (refusal) {
        await recordStudioAuditLog(db, {
          orgId,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "cloudflare_token.verify_and_save",
          status: "forbidden",
          details: { code: refusal.error.code },
        });
        return c.json({ error: refusal.error }, refusal.status);
      }
    }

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
          // Only while it is still pending: another tab may be connecting it right now.
          await revokePendingDeployToken(db, stale, { orgId, actor: resolved.caller.author.id, deployId: "pending_replaced" }).catch(() => {});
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
        // Pending until its environments are written with it, so a failure in between leaves no usable token behind.
        pending: true,
      },
      c.env,
    );

    // Story 11.11: this check is the token's last check, as a Re-check's would be (the account card shows it).
    await markDeployTokenVerificationStatus(db, metadata.tokenRef, "active", undefined, {
      ok: true,
      status: verification.status,
      isGlobalApiKey: verification.isGlobalApiKey,
      missingPermissions: [],
    });
    const connected = await completeTokenConnection(c.env, {
      orgId,
      actor: resolved.caller.author,
      metadata,
      requestedProject,
      replaceTokenRef: parsed.data.replaceTokenRef?.trim() || undefined,
    });
    if (!connected) return c.json(await discardedWhileChecked(db, orgId, resolved.caller.author, metadata.tokenRef), 409);

    return c.json(
      {
        ok: true,
        token: (await getDeployTokenMetadata(db, metadata.tokenRef, orgId)) ?? metadata,
        tokenRef: metadata.tokenRef,
        accountId: metadata.accountId,
        accountName: metadata.accountName,
        verification,
        ...connected,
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

    const rawBody = await optionalJsonBody(c.req);
    // Story 11.20: the made-up answer is the fake client's alone; a Studio on the real client refuses it.
    const hookRefused = simulationHookRefusal(c.env, rawBody);
    if (hookRefused) return c.json(hookRefused, 400);
    const parsed = RecheckBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_RECHECK_BODY", message: "The Re-check body is not valid", issues: parsed.error.issues } }, 400);
    }
    const body = parsed.data;

    await sweepExpiredPendingDeployTokens(db, orgId);
    const existingMeta = await getDeployTokenMetadata(db, tokenRef, orgId);
    // Story 11.11: a pending token is its creator's own until its Re-check passes: another editor cannot recheck it. An
    // unfinished Cloudflare sign-in has no account to check yet (routes/cloudflare-sign-in.ts).
    if (!existingMeta || (existingMeta.pending && existingMeta.signedIn) || (existingMeta.pending && existingMeta.createdBy !== resolved.caller.author.id)) {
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

    const requestedProject = body.projectId?.trim() || null;
    if (requestedProject) {
      const refusal = await refuseConnectingProject(db, orgId, requestedProject);
      if (refusal) {
        await recordStudioAuditLog(db, {
          orgId,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "cloudflare_token.verify_and_save",
          status: "forbidden",
          details: { tokenRef, code: refusal.error.code },
        });
        return c.json({ error: refusal.error }, refusal.status);
      }
    }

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

    // Whoever saved a token knows its account. Story 14.15: another member who checks it again does not get the name.
    const details = seesPrivateDetails(resolved.caller, authz.role) || existingMeta.createdBy === resolved.caller.author.id;

    // The result is recorded on the stored token, so only the stored token is checked.
    if (body.token !== undefined) {
      return c.json({ error: { code: "RECHECK_TAKES_NO_TOKEN", message: "A Re-check checks the stored token only: send no token" } }, 400);
    }

    if (existingMeta.status === "revoked") {
      // Revoked in Studio: nothing to ask Cloudflare. The report is made locally.
      const revokedReport = inactiveTokenReport("disabled");
      return c.json(
        {
          ok: false,
          token: accountAsSeen(existingMeta, details),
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
    } else {
      try {
        tokenToVerify = await decryptToken(
          db,
          tokenRef,
          {
            actor: resolved.caller.author.id,
            deployId: "recheck",
            action: "recheck",
          },
          c.env,
          { allowPending: true, allowExpired: true },
        );
      } catch (error) {
        // Revoked since it was read above, or its sealed copy can no longer be opened: the person connects a new one.
        if (!(error instanceof DeployTokenVaultError)) throw error;
        return c.json(
          { error: { code: error.code, message: "The stored token can no longer be read, so it was not checked. Connect Cloudflare again." } },
          409,
        );
      }
      // Story 11.11, TEST-ONLY: the fake classifies a token by its spelling, so a token spelled "..._fixed_on_recheck" stands
      // for one whose permissions the person fixed in Cloudflare after the first check: its Re-check finds them granted.
      if (studioDeployClientMode(c.env) === "fake" && /fixed_on_recheck/i.test(tokenToVerify)) {
        tokenToVerify = tokenToVerify.replace(/(missing|no)_(workers|d1|queues|account)/gi, "granted_$2");
      }
    }

    const recheckVerified = existingMeta.signedIn
      ? await verifySignInForRoute(
          c.env,
          tokenToVerify,
          { id: existingMeta.accountId, name: existingMeta.accountName, rights: existingMeta.scopes },
          appOptions.deploy,
        )
      : await verifyDeployTokenForRoute(c.env, tokenToVerify, existingMeta.accountId, appOptions.deploy);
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
      const connected = await completeTokenConnection(c.env, {
        orgId,
        actor: resolved.caller.author,
        metadata: existingMeta,
        requestedProject,
        replaceTokenRef: body.replaceTokenRef?.trim() || undefined,
      });
      if (!connected) return c.json(await discardedWhileChecked(db, orgId, resolved.caller.author, tokenRef), 409);
      return c.json({ ok: true, token: (await getDeployTokenMetadata(db, tokenRef, orgId)) ?? updatedMeta ?? existingMeta, verification, ...connected }, 200);
    }

    return c.json(
      {
        ok: verification.ok,
        token: accountAsSeen(updatedMeta ?? existingMeta, details),
        verification: details ? verification : withoutAccountNames(verification),
      },
      200,
    );
  });

  return router;
}
