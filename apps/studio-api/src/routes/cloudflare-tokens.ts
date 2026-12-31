// Issue #218: an organization's stored Cloudflare tokens, moved from index.ts: save, list, audit log, revoke, the token
// template link and the connect funnel. Verifying a token before it is saved, and Re-check: cloudflare-token-connect.ts.
import { Hono } from "hono";
import { looksLikeSignInStandIn } from "../security/cloudflare-stand-in.ts";
import { cloudflareSignInClient, disconnectDeployToken, endUnfinishedSignIns } from "../security/cloudflare-sign-in.ts";
import { z } from "zod";
import { authorizeOrgTokenCustody } from "../org-token-custody.ts";
import { accountAsSeen, seesPrivateDetails, withoutPrivateDetails } from "../audit-details.ts";
import { recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ENVIRONMENT_OF_PROJECT_ORG, refuseOtherOrgProject } from "../project-org.ts";
import { FunnelMetadataSchema } from "../security/funnel-metadata.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import {
  DeployTokenVaultError,
  getDeployTokenMetadata,
  listDeployTokenAuditLog,
  listOnboardingFunnelEvents,
  listOrgDeployTokens,
  recordOnboardingFunnelEvent,
  revokePendingDeployToken,
  sealDeployToken,
  sweepExpiredPendingDeployTokens,
} from "../security/token-vault.ts";
import type { OnboardingFunnelStep } from "../security/token-vault.ts";
import { buildCloudflareTokenTemplateUrl } from "../../../../packages/deploy/src/target.ts";

const CreateCloudflareTokenBodySchema = z.object({
  accountId: z.string().regex(/^[a-fA-F0-9]{32}$/),
  accountName: z.string().min(1).max(120).optional(),
  token: z.string().min(8).max(512).optional(),
  apiToken: z.string().min(8).max(512).optional(),
  scopes: z.array(z.string().min(1)).optional(),
});

const FunnelEventBodySchema = z.object({
  step: z.enum(["wizard_opened", "template_link_clicked", "token_submitted", "verification_failed", "verification_succeeded", "token_disconnected"]),
  projectId: z.string().min(1).max(128).optional(),
  metadata: FunnelMetadataSchema.optional(),
});

export function createCloudflareTokenRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/orgs/:orgId/cloudflare-tokens", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "connect");
    if (!authz.ok) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "cloudflare_token.create",
        status: "forbidden",
        details: { code: authz.error.code },
      });
      return c.json({ error: authz.error }, authz.status);
    }

    const parsed = CreateCloudflareTokenBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "INVALID_CLOUDFLARE_TOKEN_BODY",
            issues: parsed.error.issues,
          },
        },
        400,
      );
    }

    const plaintextToken = (parsed.data.token ?? parsed.data.apiToken ?? "").trim();
    if (!plaintextToken) {
      return c.json(
        {
          error: {
            code: "MISSING_TOKEN",
            message: "Provide a Cloudflare API token",
          },
        },
        400,
      );
    }

    if (looksLikeSignInStandIn(plaintextToken)) {
      return c.json({ error: { code: "INVALID_CLOUDFLARE_TOKEN", message: "This is not a Cloudflare API token" } }, 422);
    }

    const metadata = await sealDeployToken(
      db,
      {
        orgId,
        accountId: parsed.data.accountId,
        accountName: parsed.data.accountName,
        plaintextToken,
        // This route asks Cloudflare nothing, so it claims nothing: only the scopes the caller named, and no check time.
        // Such a token is never picked for a deploy by itself (isDeployFallbackToken) until a Re-check of it passes.
        scopes: parsed.data.scopes ?? [],
        lastVerifiedAt: null,
        createdBy: resolved.caller.author.id,
      },
      c.env,
    );

    await recordStudioAuditLog(db, {
      orgId,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "cloudflare_token.create",
      status: "succeeded",
      details: {
        tokenRef: metadata.tokenRef,
        accountId: metadata.accountId,
        tokenLast4: metadata.tokenLast4,
      },
    });

    return c.json(
      {
        ...metadata,
        token: metadata,
      },
      201,
    );
  });

  router.get("/api/orgs/:orgId/cloudflare-tokens", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    await sweepExpiredPendingDeployTokens(db, orgId);
    await endUnfinishedSignIns(c.env, orgId);
    const details = seesPrivateDetails(resolved.caller, authz.role);
    const tokens = (await listOrgDeployTokens(db, orgId)).map((token) => accountAsSeen(token, details));
    return c.json({ orgId, tokens, ...(cloudflareSignInClient(c.env) ? { signIn: true } : {}) }, 200);
  });

  router.get("/api/orgs/:orgId/cloudflare-tokens/:tokenRef/audit", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const tokenRef = c.req.param("tokenRef");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const entries = await listDeployTokenAuditLog(db, { orgId, tokenRef });
    return c.json({ orgId, tokenRef, entries }, 200);
  });

  router.delete("/api/orgs/:orgId/cloudflare-tokens/:tokenRef", async (c) => {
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
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "cloudflare_token.revoke",
        status: "forbidden",
        details: { tokenRef, code: authz.error.code },
      });
      return c.json({ error: authz.error }, authz.status);
    }

    // Story 11.11: a pending token is its creator's own until its Re-check passes: another editor cannot delete it.
    const deleteMeta = await getDeployTokenMetadata(db, tokenRef, orgId);
    if (deleteMeta?.pending && deleteMeta.createdBy !== resolved.caller.author.id) {
      return c.json({ error: { code: "TOKEN_NOT_FOUND", message: `Deploy token "${tokenRef}" not found` } }, 404);
    }
    // Story 11.11: the connect sheet deletes the pending token it leaves unfinished with ?pending=only. Atomic: the row is
    // revoked only while it is still pending, so a token whose Re-check connected it a moment earlier (the sheet closed
    // while it ran) is kept, and nothing else (its environments) is touched.
    if (c.req.query("pending") === "only") {
      const discard = { orgId, actor: resolved.caller.author.id, deployId: "pending_discarded" };
      const revokedPending = deleteMeta?.signedIn
        ? await disconnectDeployToken(c.env, deleteMeta, { ...discard, onlyPending: true })
        : await revokePendingDeployToken(db, tokenRef, discard);
      if (!revokedPending) return c.json({ ok: true, tokenRef, kept: true }, 200);
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "cloudflare_token.revoke",
        status: "succeeded",
        details: { tokenRef, revokedAt: revokedPending.revokedAt, pending: true },
      });
      return c.json({ ok: true, ...revokedPending }, 200);
    }

    try {
      const revoked = (await disconnectDeployToken(c.env, deleteMeta ?? { tokenRef }, {
        orgId,
        actor: resolved.caller.author.id,
        deployId: "revoke",
      }))!;

      await db
        .prepare(
          `UPDATE project_environments SET status = 'token_revoked', updated_at = ? WHERE org_id = ? AND token_ref = ? AND ${ENVIRONMENT_OF_PROJECT_ORG}`,
        )
        .bind(revoked.revokedAt, orgId, tokenRef)
        .run();

      await recordOnboardingFunnelEvent(db, {
        orgId,
        actorId: resolved.caller.author.id,
        step: "token_disconnected",
        metadata: { tokenRef },
      });

      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "cloudflare_token.revoke",
        status: "succeeded",
        details: {
          tokenRef: revoked.tokenRef,
          revokedAt: revoked.revokedAt,
          ...(revoked.revokedAtCloudflare === undefined ? {} : { revokedAtCloudflare: revoked.revokedAtCloudflare }),
        },
      });

      return c.json(
        {
          ok: true,
          ...revoked,
          workersKeepRunningMessage:
            "Disconnected from Tangebricks Studio. Your already-deployed Cloudflare Workers and D1 databases continue running in your Cloudflare account.",
        },
        200,
      );
    } catch (err) {
      if (err instanceof DeployTokenVaultError && err.code === "TOKEN_NOT_FOUND") {
        return c.json(
          {
            error: {
              code: "TOKEN_NOT_FOUND",
              message: err.message,
            },
          },
          404,
        );
      }
      throw err;
    }
  });

  router.get("/api/orgs/:orgId/cloudflare-tokens/template-url", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const template = buildCloudflareTokenTemplateUrl();
    return c.json({ orgId, ...template }, 200);
  });

  router.post("/api/orgs/:orgId/cloudflare-tokens/funnel-event", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const parsed = FunnelEventBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "INVALID_FUNNEL_EVENT",
            issues: parsed.error.issues,
          },
        },
        400,
      );
    }

    if (parsed.data.projectId) {
      const refusal = await refuseOtherOrgProject(db, orgId, parsed.data.projectId);
      if (refusal) return c.json({ error: refusal.error }, refusal.status);
    }

    const event = await recordOnboardingFunnelEvent(db, {
      orgId,
      projectId: parsed.data.projectId ?? null,
      actorId: resolved.caller.author.id,
      step: parsed.data.step,
      metadata: parsed.data.metadata ?? null,
    });

    return c.json({ ok: true, event }, 201);
  });

  router.get("/api/orgs/:orgId/cloudflare-tokens/funnel-events", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const stepParam = c.req.query("step") as OnboardingFunnelStep | undefined;
    const projectIdParam = c.req.query("projectId") ?? undefined;
    const events = await listOnboardingFunnelEvents(db, {
      orgId,
      step: stepParam,
      projectId: projectIdParam,
    });

    return c.json({ orgId, events: seesPrivateDetails(resolved.caller, authz.role) ? events : withoutPrivateDetails(events) }, 200);
  });

  return router;
}
